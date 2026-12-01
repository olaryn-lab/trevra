import { observeCampaign } from '../campaign-trace.js';
import { createHash } from 'node:crypto';
import { id, type Db } from '../db.js';
import { createHunterProvider } from '../enrichment/hunter.js';
import { readWorkspaceSecretPlaintext } from '../secrets/store.js';
import { enrichmentUsage } from '../enrichment/settings.js';
import { createSuppression, withSuppressionBoundary } from '../suppressions.js';
import { emailEventBranchKeys, type CampaignEmailEventKind } from './email-event-kind.js';
import { projectCampaignEmailDelivery, projectCampaignEmailReply } from '../conversations.js';
import {
  CampaignEmailSendRefusal,
  executeConnectedAction,
  readConnectedEmailThreadEvents
} from '../integration-service.js';
import { evaluateEmailLawfulBasis } from '../compliance/lawful-basis.js';
import { JURISDICTION_RULES_DISCLAIMER } from '../compliance/jurisdiction-rules.js';
import { campaignSnapshotSteps } from './managed-campaigns.js';
import { delayMilliseconds } from './workflows.js';
import { filterExcluded } from './exclusions.js';
import { publicEmailOrigin } from '../email/public-origin.js';
import { emailComplianceProvider, OUTREACH_OPT_OUT_SENTENCE } from '../email/compliance.js';
import { emailDomainOf } from '../email/deliverability.js';
import { listSendingMailboxes, resolveMailboxAddress } from '../email/mailbox-address.js';
import { getSenderDeliverability } from '../email/sender-deliverability.js';
import { unsubscribeConfigured } from '../email/unsubscribe.js';
import { campaignEmailPolicyGate } from './campaign-email-approval.js';
import { payloadAttachmentViolation } from '../../shared/rich-content.js';
import {
  campaignTrackableUrls,
  escapeCampaignHtml,
  renderCampaignTrackedContent
} from './campaign-email-html.js';
import { assertNotSuppressed, findSuppression, SuppressionError } from '../suppressions.js';
import { normalizeContactEmail } from '../lead-capture/people.js';
export type CampaignChannelKind = 'email' | 'find_email';
export type CampaignChannelStatus =
  'planned' | 'claimed' | 'sent' | 'failed' | 'unknown' | 'skipped';

export interface CampaignChannelRunResult {
  claimed: number;
  sent: number;
  failed: number;
  unknown: number;
}

interface ChannelRow {
  id: string;
  workspace_id: string;
  campaign_id: string;
  member_id: string;
  contact_id: string;
  workflow_step_id: string;
  kind: CampaignChannelKind;
  payload_json: unknown;
  variant_id: string | null;
  idempotency_key: string;
  connection_id: string | null;
  attempt_count: number;
  credits_used: number;
  tracking_token?: string | null;
}

function objectOf(value: unknown): Record<string, unknown> {
  const raw =
    typeof value === 'string'
      ? (() => {
          try {
            return JSON.parse(value) as unknown;
          } catch {
            return {};
          }
        })()
      : value;
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function trackedHtmlBody(
  db: Db,
  row: ChannelRow,
  body: string,
  policy: 'off' | 'opens' | 'opens_clicks',
  now: Date
): Promise<string | null> {
  if (policy === 'off') return null;
  const origin = publicEmailOrigin();
  if (!origin) {
    throw new Error(
      'Email tracking requires a public HTTPS PUBLIC_SITE_URL (or equivalent app origin); tracking was requested but no recipient-reachable tracking origin is configured.'
    );
  }

  let token = row.tracking_token?.trim() || '';
  if (!token) {
    token = id('lietrk');
    const written = await db
      .prepare(
        `UPDATE linkedin_campaign_channel_actions SET tracking_token=?,updated_at=?::timestamptz
         WHERE workspace_id=? AND id=? AND tracking_token IS NULL RETURNING tracking_token`
      )
      .get<{ tracking_token: string }>(token, now.toISOString(), row.workspace_id, row.id);
    if (written?.tracking_token) token = written.tracking_token;
    else {
      token =
        (
          await db
            .prepare(
              `SELECT tracking_token FROM linkedin_campaign_channel_actions WHERE workspace_id=? AND id=?`
            )
            .get<{ tracking_token: string | null }>(row.workspace_id, row.id)
        )?.tracking_token ?? '';
    }
  }
  if (!token) throw new Error('Email tracking token could not be allocated.');

  const replacements = new Map<string, string>();
  if (policy === 'opens_clicks') {
    for (const target of campaignTrackableUrls(body)) {
      let link = await db
        .prepare(
          `SELECT token FROM linkedin_campaign_email_tracking_links
           WHERE workspace_id=? AND channel_action_id=? AND target_url=?`
        )
        .get<{ token: string }>(row.workspace_id, row.id, target);
      if (!link) {
        const linkToken = id('lietl');
        link = await db
          .prepare(
            `INSERT INTO linkedin_campaign_email_tracking_links
             (token,workspace_id,channel_action_id,target_url,created_at)
             VALUES (?,?,?,?,?::timestamptz)
             ON CONFLICT (workspace_id,channel_action_id,target_url)
             DO UPDATE SET target_url=excluded.target_url
             RETURNING token`
          )
          .get<{ token: string }>(linkToken, row.workspace_id, row.id, target, now.toISOString());
      }
      if (link?.token) {
        replacements.set(
          target,
          `${origin}/t/e/${encodeURIComponent(token)}/c/${encodeURIComponent(link.token)}`
        );
      }
    }
  }

  return renderCampaignTrackedContent(body, origin, token, replacements);
}

/**
 * Reserve channel work under one short workspace lock. A claimed email consumes
 * its mailbox's daily capacity until it settles: counting only confirmed sends
 * lets two workers both pass the cap before either provider call returns.
 * Unknown outcomes also reserve today's slot until explicitly reconciled.
 * This lock covers only the database claim, never the external provider call.
 */
async function claimNext(db: Db, workspaceId: string, now: Date): Promise<ChannelRow | null> {
  const timestamp = now.toISOString();
  const dayStart = new Date(now.getTime() - 86_400_000).toISOString();
  return db.transaction(async (tx) => {
    await tx
      .prepare('SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))')
      .get(`${workspaceId}:campaign-mailbox-cap`);
    return (
      (await tx
        .prepare(
          `UPDATE linkedin_campaign_channel_actions SET status='claimed',claimed_at=?::timestamptz,attempt_count=attempt_count+1,updated_at=?::timestamptz
           WHERE id=(
             SELECT q.id
             FROM linkedin_campaign_channel_actions q
             JOIN linkedin_campaigns c
               ON c.workspace_id=q.workspace_id AND c.id=q.campaign_id
             JOIN linkedin_campaign_members m
               ON m.workspace_id=q.workspace_id AND m.id=q.member_id
             WHERE q.workspace_id=? AND q.status='planned' AND q.planned_for<=?::timestamptz
               AND q.claimed_at IS NULL AND c.status='running'
               AND m.status IN ('active','waiting')
               AND m.current_step_id=q.workflow_step_id
               AND NOT EXISTS (
                 SELECT 1 FROM linkedin_actions r
                 WHERE r.workspace_id=q.workspace_id AND r.campaign_member_id=q.member_id
                   AND r.status='replied'
               )
               AND (
                 q.kind<>'email' OR q.connection_id IS NULL OR NOT EXISTS (
                   SELECT 1 FROM linkedin_campaign_mailbox_settings setting
                   WHERE setting.workspace_id=q.workspace_id
                     AND setting.connection_id=q.connection_id
                     AND (
                       SELECT COUNT(*) FROM linkedin_campaign_channel_actions reserved
                       WHERE reserved.workspace_id=q.workspace_id
                         AND reserved.connection_id=q.connection_id
                         AND reserved.kind='email'
                         AND (
                           reserved.status='claimed'
                           OR (reserved.status='sent' AND reserved.completed_at>=?::timestamptz)
                           OR (reserved.status='unknown' AND reserved.updated_at>=?::timestamptz)
                         )
                     ) >= setting.daily_limit
                 )
               )
             ORDER BY q.planned_for ASC,q.created_at ASC,q.id ASC
             FOR UPDATE OF q SKIP LOCKED LIMIT 1
           )
           RETURNING id,workspace_id,campaign_id,member_id,contact_id,workflow_step_id,kind,payload_json,variant_id,idempotency_key,connection_id,attempt_count,credits_used,tracking_token`
        )
        .get<ChannelRow>(timestamp, timestamp, workspaceId, timestamp, dayStart, dayStart)) ?? null
    );
  });
}

async function mailboxMaySend(
  db: Db,
  workspaceId: string,
  connectionId: string | null,
  now: Date
): Promise<{ allowed: boolean; nextAt: Date | null }> {
  if (!connectionId) return { allowed: true, nextAt: null };
  const setting = await db
    .prepare(
      `SELECT daily_limit,timezone,working_days_json,work_start_minute,work_end_minute
       FROM linkedin_campaign_mailbox_settings WHERE workspace_id=? AND connection_id=?`
    )
    .get<{
      daily_limit: number;
      timezone: string;
      working_days_json: unknown;
      work_start_minute: number;
      work_end_minute: number;
    }>(workspaceId, connectionId);
  if (!setting) return { allowed: true, nextAt: null };
  const used =
    (
      await db
        .prepare(
          `SELECT COUNT(*)::int AS total FROM linkedin_campaign_channel_actions
           WHERE workspace_id=? AND connection_id=? AND kind='email' AND status='sent' AND completed_at>=?::timestamptz`
        )
        .get<{ total: number }>(
          workspaceId,
          connectionId,
          new Date(now.getTime() - 86_400_000).toISOString()
        )
    )?.total ?? 0;
  if (Number(used) >= Number(setting.daily_limit)) {
    return { allowed: false, nextAt: new Date(now.getTime() + 60 * 60_000) };
  }

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: setting.timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now);
  const weekdayName = parts.find((part) => part.type === 'weekday')?.value ?? 'Mon';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0);
  const localMinute = hour * 60 + minute;
  const days = (() => {
    const raw = objectOf({ value: setting.working_days_json }).value ?? setting.working_days_json;
    const parsed =
      typeof raw === 'string'
        ? (() => {
            try {
              return JSON.parse(raw) as unknown;
            } catch {
              return [];
            }
          })()
        : raw;
    return Array.isArray(parsed) ? parsed.map(Number) : [];
  })();
  if (
    !days.includes(weekday) ||
    localMinute < Number(setting.work_start_minute) ||
    localMinute >= Number(setting.work_end_minute)
  ) {
    return { allowed: false, nextAt: new Date(now.getTime() + 30 * 60_000) };
  }
  return { allowed: true, nextAt: null };
}

/** An expected workspace setup problem never becomes an unknown provider outcome. */
class CampaignEmailSetupHold extends Error {}
class CampaignEmailPolicyHold extends Error {}
class CampaignEmailRecipientBlocked extends Error {}

/**
 * Final workspace-level safety boundary for sequenced emails.
 * No connection fallbacks, demo credentials, unverified sender identities,
 * unsynced replies, unknown DNS or missing RFC 8058 capability.
 * Checked on every attempt before writing tracking links or touching a provider.
 */
async function campaignEmailSenderReady(
  db: Db,
  workspaceId: string,
  connectionId: string | null,
  now: Date
): Promise<{ address: string; footer: string }> {
  if (!connectionId)
    throw new CampaignEmailSetupHold(
      'Connect and select a sending mailbox before campaign email can run.'
    );
  const mailbox = (await listSendingMailboxes(db, workspaceId)).find(
    (candidate) => candidate.connectionId === connectionId
  );
  if (!mailbox)
    throw new CampaignEmailSetupHold(
      'The selected campaign mailbox is not an active, verified live connection.'
    );
  // Zoho REST cannot supply RFC 8058 headers; it must use the dedicated
  // approval-bound reply-unsubscribe adapter, not this Gmail/Graph path.
  if (mailbox.providerKey === 'zoho')
    throw new CampaignEmailSetupHold(
      'Zoho campaign email is unavailable until reply-unsubscribe approval is supported.'
    );
  const address = await resolveMailboxAddress(db, workspaceId, mailbox);
  const domain = address ? emailDomainOf(address) : null;
  if (!address || !domain)
    throw new CampaignEmailSetupHold(
      'Cannot verify the selected mailbox sender address. Reconnect the mailbox.'
    );
  const inbound = await db
    .prepare('SELECT connection_id,sync_status FROM email_inbound_mailboxes WHERE workspace_id=?')
    .get<{ connection_id: string; sync_status: string }>(workspaceId);
  if (inbound?.connection_id !== mailbox.connectionId || inbound.sync_status !== 'syncing')
    throw new CampaignEmailSetupHold('Replies are not syncing from the selected sending mailbox.');
  if (!unsubscribeConfigured())
    throw new CampaignEmailSetupHold(
      'Configure HTTPS TREVRA_PUBLIC_API_URL and TREVRA_SECRETS_KEY for one-click unsubscribe.'
    );
  const deliverability = await getSenderDeliverability(
    db,
    workspaceId,
    { domain, provider: mailbox.providerKey, markOutreach: true },
    { now }
  );
  if (deliverability.status !== 'pass')
    throw new CampaignEmailSetupHold(
      'Sender SPF, DKIM and DMARC must all pass before campaign email can run.'
    );
  const footer = (await emailComplianceProvider().footer(db, workspaceId))?.trim() ?? '';
  if (!footer || !footer.endsWith(OUTREACH_OPT_OUT_SENTENCE))
    throw new CampaignEmailSetupHold(
      'Sender postal address, privacy policy and opt-out compliance footer are required.'
    );
  return { address, footer };
}

async function holdCampaignEmailSetup(
  db: Db,
  row: ChannelRow,
  error: Error,
  now: Date,
  holdMailboxLeg = false
) {
  const next = new Date(now.getTime() + 60 * 60_000);
  await db.transaction(async (tx) => {
    if (holdMailboxLeg && row.kind === 'email') {
      // A missing reply sync, sender identity, DNS proof or footer applies to the
      // whole mailbox leg, not to one recipient. Hold its other due emails at once
      // instead of burning each worker tick on the same setup failure. A policy
      // review/denial is action-specific and must never pause approved peers.
      await tx
        .prepare('SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))')
        .get(`${row.workspace_id}:campaign-mailbox-cap`);
      await tx
        .prepare(
          `UPDATE linkedin_campaign_channel_actions
           SET planned_for=?::timestamptz,last_error=?,updated_at=?::timestamptz
           WHERE workspace_id=? AND kind='email' AND status='planned'
             AND connection_id IS NOT DISTINCT FROM ?
             AND planned_for<=?::timestamptz`
        )
        .run(
          next.toISOString(),
          error.message,
          now.toISOString(),
          row.workspace_id,
          row.connection_id,
          now.toISOString()
        );
    }
    await tx
      .prepare(
        `UPDATE linkedin_campaign_channel_actions
         SET status='planned', claimed_at=NULL, planned_for=?::timestamptz,
             last_error=?, updated_at=?::timestamptz
         WHERE workspace_id=? AND id=? AND status='claimed'`
      )
      .run(next.toISOString(), error.message, now.toISOString(), row.workspace_id, row.id);
  });
}

/** A recipient-level pre-send refusal is terminal, never an unknown side effect. */
async function skipBlockedCampaignRecipient(
  db: Db,
  row: ChannelRow,
  error: CampaignEmailRecipientBlocked,
  now: Date
): Promise<void> {
  const when = now.toISOString();
  await db.transaction(async (tx) => {
    await tx
      .prepare(
        `UPDATE linkedin_campaign_channel_actions
       SET status='skipped', claimed_at=NULL, outcome_known=TRUE,
           last_error=?, updated_at=?::timestamptz
       WHERE workspace_id=? AND id=? AND status='claimed'`
      )
      .run(error.message, when, row.workspace_id, row.id);
    await tx
      .prepare(
        `UPDATE linkedin_campaign_members
       SET status='excluded', exclusion_reason=?, next_eligible_at=NULL,
           ended_at=?::timestamptz, updated_at=?::timestamptz
       WHERE workspace_id=? AND id=? AND status IN ('active','waiting','manual','pending')`
      )
      .run(error.message, when, when, row.workspace_id, row.member_id);
    await tx
      .prepare(
        `UPDATE linkedin_campaign_channel_actions
       SET status='skipped',claimed_at=NULL,updated_at=?::timestamptz
       WHERE workspace_id=? AND member_id=? AND status='planned'`
      )
      .run(when, row.workspace_id, row.member_id);
    await tx
      .prepare(
        `UPDATE linkedin_actions SET status='skipped',claimed_at=NULL,recorded_at=NULL
       WHERE workspace_id=? AND campaign_member_id=? AND status IN ('planned','held')
         AND claimed_at IS NULL`
      )
      .run(row.workspace_id, row.member_id);
  });
}

async function executeEmail(
  db: Db,
  row: ChannelRow,
  payload: Record<string, unknown>,
  now: Date
): Promise<{ provider: string; externalRef: string }> {
  const recipient = String(payload.recipient ?? '').trim();
  const subject = String(payload.subject ?? '').trim();
  const body = String(payload.body ?? '').trim();
  if (!recipient || !subject || !body)
    throw new Error('Email action requires recipient, subject, and body.');
  // TRV-040: campaign email is text-only in the rich-content matrix. A payload
  // naming attachments is HELD with the matrix's reason, never sent without them.
  const contentRefusal = payloadAttachmentViolation('email', payload);
  if (contentRefusal) throw new CampaignEmailPolicyHold(contentRefusal.reason);
  // Cold campaign email needs a recorded lawful basis wherever the recipient's
  // country requires one. Checked BEFORE tracking tokens exist, so a refused
  // send leaves nothing behind. Not legal advice; verify with counsel.
  const lead = await db
    .prepare(
      'SELECT person_id,country,profile_url,do_not_contact FROM linkedin_lead_contacts WHERE workspace_id=? AND id=?'
    )
    .get<{
      person_id: string | null;
      country: string | null;
      profile_url: string | null;
      do_not_contact: boolean;
    }>(row.workspace_id, row.contact_id);
  if (!lead || lead.do_not_contact)
    throw new CampaignEmailRecipientBlocked(
      'Campaign email recipient is missing or marked do-not-contact; nothing was sent.'
    );
  if (lead.profile_url) {
    const blacklist = await filterExcluded(db, row.workspace_id, [lead.profile_url]);
    if (blacklist.excluded.length > 0)
      throw new CampaignEmailRecipientBlocked(
        'Recipient is on the Never contact list; nothing was sent.'
      );
  }
  // Suppressions are workspace-wide and may match the canonical Person,
  // not merely the email address on this campaign's lead contact.
  try {
    await assertNotSuppressed(db, row.workspace_id, {
      channel: 'email',
      email: recipient,
      personId: lead.person_id ?? undefined
    });
  } catch (error) {
    if (!(error instanceof SuppressionError)) throw error;
    throw new CampaignEmailRecipientBlocked(
      'Campaign email recipient is suppressed; nothing was sent.'
    );
  }
  if (!lead.person_id)
    throw new CampaignEmailRecipientBlocked(
      'Campaign email requires a resolved Person identity; nothing was sent.'
    );
  const lawfulBasis = await evaluateEmailLawfulBasis(db, row.workspace_id, {
    email: recipient,
    personId: lead?.person_id ?? null,
    leadCountry: lead?.country ?? null,
    purpose: 'outreach'
  });
  if (lawfulBasis.status === 'missing')
    throw new CampaignEmailRecipientBlocked(
      `Lawful basis missing for cold email: ${lawfulBasis.reason} ${JURISDICTION_RULES_DISCLAIMER}`
    );
  const sender = await campaignEmailSenderReady(db, row.workspace_id, row.connection_id, now);
  const gate = await campaignEmailPolicyGate(db, row.workspace_id, row.id);
  if (!gate.allowed) throw new CampaignEmailPolicyHold(gate.reason);
  const bodyWithFooter = `${body}\n\n${sender.footer}`;
  const threaded = payload.threaded === true;
  const tracking =
    payload.tracking === 'opens' || payload.tracking === 'opens_clicks'
      ? payload.tracking
      : ('off' as const);
  // Only user-authored content may be click-tracked. Never rewrite the
  // legally required privacy-policy/opt-out footer into a tracking redirect.
  const trackedBody = await trackedHtmlBody(db, row, body, tracking, now);
  const htmlBody = trackedBody
    ? `${trackedBody}<br><br>${escapeCampaignHtml(sender.footer).replaceAll('\n', '<br>')}`
    : null;
  const prior = threaded
    ? await db
        .prepare(
          `SELECT external_ref,idempotency_key FROM linkedin_campaign_channel_actions
           WHERE workspace_id=? AND member_id=? AND kind='email' AND status='sent'
             AND external_ref IS NOT NULL
             AND connection_id IS NOT DISTINCT FROM ?
             AND id<>?
           ORDER BY completed_at DESC,created_at DESC LIMIT 1`
        )
        .get<{ external_ref: string; idempotency_key: string }>(
          row.workspace_id,
          row.member_id,
          row.connection_id,
          row.id
        )
    : undefined;
  return executeConnectedAction(db, row.workspace_id, {
    type: 'email_draft',
    connection_id: row.connection_id,
    require_connection_id: true,
    recipient,
    subject,
    body: bodyWithFooter,
    structured_payload_json: JSON.stringify({
      threaded,
      threadExternalRef: prior?.external_ref ?? null,
      threadIdempotencyKey: prior?.idempotency_key ?? null,
      tracking: payload.tracking ?? 'off',
      deliveryPurpose: 'outreach',
      requireListUnsubscribe: true,
      unsubscribeMode: 'list_unsubscribe_headers',
      senderAddress: sender.address,
      personId: lead.person_id,
      contactId: row.contact_id,
      deliverySourceType: 'campaign_email',
      deliverySourceId: row.id,
      approvalContentHash: gate.review!.contentHash,
      campaignId: row.campaign_id,
      memberId: row.member_id,
      workflowStepId: row.workflow_step_id,
      htmlBody
    }),
    payload_hash: row.idempotency_key
  });
}

async function reserveCampaignCreditTx(tx: Db, row: ChannelRow, now: Date): Promise<void> {
  const campaign = await tx
    .prepare(
      `SELECT enrichment_credit_cap FROM linkedin_campaigns WHERE workspace_id=? AND id=? FOR UPDATE`
    )
    .get<{ enrichment_credit_cap: number | null }>(row.workspace_id, row.campaign_id);
  if (!campaign) throw new Error('Campaign no longer exists.');
  const cap =
    campaign.enrichment_credit_cap === null
      ? 0
      : Math.max(0, Number(campaign.enrichment_credit_cap));
  const used = await tx
    .prepare(
      `SELECT COALESCE(SUM(credits_used),0)::int AS total
       FROM linkedin_campaign_channel_actions
       WHERE workspace_id=? AND campaign_id=? AND kind='find_email'`
    )
    .get<{ total: number }>(row.workspace_id, row.campaign_id);
  if (Number(used?.total ?? 0) >= cap)
    throw new Error('Campaign enrichment credit cap reached; no provider lookup was attempted.');
  await tx
    .prepare(
      `UPDATE linkedin_campaign_channel_actions SET credits_used=1,updated_at=?::timestamptz
       WHERE workspace_id=? AND id=? AND credits_used=0`
    )
    .run(now.toISOString(), row.workspace_id, row.id);
}
async function reserveEnrichmentCredit(db: Db, row: ChannelRow, now: Date): Promise<void> {
  if (row.credits_used > 0) return;
  await db.transaction((tx) => reserveCampaignCreditTx(tx, row, now));
  row.credits_used = 1;
}
async function reserveHunterCampaignCredit(db: Db, row: ChannelRow, now: Date): Promise<void> {
  if (row.credits_used > 0) return;
  await db.transaction(async (tx) => {
    // Share the same workspace reservation lock as queueEnrichmentRun. Otherwise
    // an approved domain-search estimate and a finder can both see the last
    // credit before either transaction commits, oversubscribing the monthly cap.
    await tx
      .prepare('SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))')
      .get(`${row.workspace_id}:enrichment-cap`);
    const settings = await tx
      .prepare(
        'SELECT monthly_credit_cap,key_status FROM enrichment_settings WHERE workspace_id=? FOR UPDATE'
      )
      .get<{ monthly_credit_cap: number; key_status: string }>(row.workspace_id);
    if (settings?.key_status !== 'valid')
      throw new CampaignEmailSetupHold(
        'Hunter workspace key must be verified before campaign enrichment.'
      );
    const available =
      Number(settings.monthly_credit_cap) -
      (await enrichmentUsage(tx, row.workspace_id, now)).usedCredits;
    if (available < 1)
      throw new CampaignEmailSetupHold(
        'Workspace Hunter monthly credit cap reached; no lookup attempted.'
      );
    await reserveCampaignCreditTx(tx, row, now);
    await tx
      .prepare(
        `INSERT INTO enrichment_usage_ledger
       (id,workspace_id,run_id,provider,operation,credits,occurred_at)
       VALUES (?,?,?,'hunter','email_finder',1,?::timestamptz)`
      )
      .run(id('enl'), row.workspace_id, row.id, now.toISOString());
  });
  row.credits_used = 1;
}

async function executeFindEmail(
  db: Db,
  row: ChannelRow,
  payload: Record<string, unknown>,
  now: Date
): Promise<{ provider: string; externalRef: string }> {
  const contact = await db
    .prepare(
      `SELECT email,email_source,email_provenance,email_confidence,email_verification_status,first_name,last_name,company,profile_url,do_not_contact
       FROM linkedin_lead_contacts WHERE workspace_id=? AND id=?`
    )
    .get<{
      email: string | null;
      email_source: string | null;
      email_provenance: string | null;
      email_confidence: number | null;
      email_verification_status: string | null;
      first_name: string;
      last_name: string;
      company: string;
      profile_url: string | null;
      do_not_contact: boolean;
    }>(row.workspace_id, row.contact_id);
  if (!contact) throw new Error('Campaign contact no longer exists.');
  if (contact.do_not_contact)
    throw new CampaignEmailRecipientBlocked(
      'Campaign contact is marked do-not-contact; no enrichment lookup attempted.'
    );
  if (contact.profile_url) {
    const excluded = await filterExcluded(db, row.workspace_id, [contact.profile_url]);
    if (excluded.excluded.length)
      throw new CampaignEmailRecipientBlocked(
        'Recipient is on the Never Contact list; no enrichment lookup attempted.'
      );
  }
  if (contact.email && payload.refresh !== true) {
    return {
      provider: contact.email_source ?? contact.email_provenance ?? 'existing',
      externalRef: `email:${contact.email}`
    };
  }

  const providerId = String(
    payload.providerId ?? process.env.TREVRA_EMAIL_ENRICHMENT_PROVIDER ?? 'environment'
  );
  if (providerId === 'hunter') {
    const apiKey = await readWorkspaceSecretPlaintext(db, row.workspace_id, 'hunter_api_key');
    if (!apiKey)
      throw new CampaignEmailSetupHold(
        'Hunter API key not connected for this workspace; no lookup attempted.'
      );
    const finder = createHunterProvider(apiKey).findEmail;
    if (!finder) throw new CampaignEmailSetupHold('Hunter Email Finder is not configured.');
    // Reserve atomically before the provider call. An explicit no-result is free
    // and releases the reservation; ambiguous failures retain it for review.
    await reserveHunterCampaignCredit(db, row, now);
    const result = await finder({
      firstName: contact.first_name,
      lastName: contact.last_name,
      company: contact.company,
      profileUrl: contact.profile_url
    });
    if (result.credits === 0) {
      // Known zero-cost response settles the pre-call reservation to zero in
      // both the campaign budget and the workspace usage total atomically.
      await db.transaction(async (tx) => {
        await tx
          .prepare(
            `UPDATE linkedin_campaign_channel_actions
           SET credits_used=0,updated_at=?::timestamptz
           WHERE workspace_id=? AND id=? AND credits_used=1`
          )
          .run(now.toISOString(), row.workspace_id, row.id);
        await tx
          .prepare(
            `UPDATE enrichment_usage_ledger SET credits=0
           WHERE workspace_id=? AND run_id=? AND operation='email_finder'`
          )
          .run(row.workspace_id, row.id);
      });
      row.credits_used = 0;
    }
    if (!result.email) {
      return {
        provider: 'hunter',
        externalRef: contact.email ? `email:${contact.email}` : 'email:not-found'
      };
    }
    const update = await db
      .prepare(
        `UPDATE linkedin_lead_contacts
       SET email=?,email_source='hunter',email_provenance='enriched',
           email_confidence=?,email_verification_status=?,updated_at=?
       WHERE workspace_id=? AND id=? AND do_not_contact=FALSE RETURNING id`
      )
      .get<{ id: string }>(
        result.email,
        result.confidence,
        result.verificationStatus,
        now.toISOString(),
        row.workspace_id,
        row.contact_id
      );
    if (!update) throw new Error('Campaign contact is do-not-contact or no longer exists.');
    return { provider: 'hunter', externalRef: `email:${result.email}` };
  }

  const endpoint = process.env.TREVRA_EMAIL_ENRICHMENT_URL?.trim();
  if (!endpoint) {
    // A definite no-provider result is not an unknown external side effect. It can branch cleanly.
    return { provider: providerId, externalRef: 'email:not-found' };
  }
  await reserveEnrichmentCredit(db, row, now);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': row.idempotency_key,
        ...(process.env.TREVRA_EMAIL_ENRICHMENT_TOKEN
          ? { authorization: `Bearer ${process.env.TREVRA_EMAIL_ENRICHMENT_TOKEN}` }
          : {})
      },
      body: JSON.stringify({
        firstName: contact.first_name,
        lastName: contact.last_name,
        company: contact.company,
        profileUrl: contact.profile_url,
        refresh: payload.refresh === true
      }),
      signal: controller.signal
    });
    if (!response.ok)
      throw new Error(`Email enrichment provider returned HTTP ${response.status}.`);
    const data = (await response.json()) as Record<string, unknown>;
    const email = typeof data.email === 'string' ? data.email.trim() : '';
    if (!email) return { provider: providerId, externalRef: 'email:not-found' };
    const confidence =
      typeof data.confidence === 'number' ? Math.max(0, Math.min(1, data.confidence)) : null;
    const verification =
      typeof data.verificationStatus === 'string' ? data.verificationStatus.slice(0, 80) : null;
    await db
      .prepare(
        `UPDATE linkedin_lead_contacts SET email=?,email_source=?,email_provenance='enriched',email_confidence=?,email_verification_status=?,updated_at=?
         WHERE workspace_id=? AND id=?`
      )
      .run(
        email,
        providerId,
        confidence,
        verification,
        now.toISOString(),
        row.workspace_id,
        row.contact_id
      );
    return { provider: providerId, externalRef: `email:${email}` };
  } finally {
    clearTimeout(timer);
  }
}

function definiteFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof CampaignEmailSendRefusal) return true;
  return (
    /HTTP 4\d\d|requires recipient|no longer exists|Connect Gmail|Connect Microsoft|Hunter rejected the API key|Hunter rate limit reached|Hunter account has no credits|Hunter API key not connected|Hunter Email Finder is not configured|Hunter workspace key must be verified|Workspace Hunter monthly credit cap reached|Campaign contact is do-not-contact|enrichment credit cap reached/i.test(
      error.message
    ) ||
    // Anchored: only our own pre-send refusal, never text a provider error echoes.
    /^(?:Lawful basis missing for cold email:|Campaign email recipient is missing or marked do-not-contact;|Recipient is on the Never contact list;)/.test(
      error.message
    )
  );
}

async function mergeMemberExternalState(
  db: Db,
  row: ChannelRow,
  patch: Record<string, unknown>,
  now: Date
): Promise<void> {
  await db
    .prepare(
      `UPDATE linkedin_campaign_members
       SET branch_state_json=COALESCE(branch_state_json,'{}'::jsonb) || ?::jsonb,updated_at=?::timestamptz
       WHERE workspace_id=? AND id=?`
    )
    .run(JSON.stringify(patch), now.toISOString(), row.workspace_id, row.member_id);
}

async function advanceMemberAfterKnownOutcome(db: Db, row: ChannelRow, now: Date): Promise<void> {
  const campaign = await db
    .prepare(
      `SELECT c.sequence_json,m.workflow_snapshot_json,m.current_step_id,m.completed_step_ids,m.step_index
       FROM linkedin_campaigns c
       JOIN linkedin_campaign_members m ON m.workspace_id=c.workspace_id AND m.campaign_id=c.id
       WHERE c.workspace_id=? AND c.id=? AND m.id=?`
    )
    .get<{
      sequence_json: unknown;
      workflow_snapshot_json: unknown;
      current_step_id: string | null;
      completed_step_ids: unknown;
      step_index: number;
    }>(row.workspace_id, row.campaign_id, row.member_id);
  if (!campaign) return;
  const memberSteps = campaignSnapshotSteps(campaign.workflow_snapshot_json);
  const steps =
    memberSteps.length > 0 ? memberSteps : campaignSnapshotSteps(campaign.sequence_json);
  const currentIndex = steps.findIndex((step) => step.id === row.workflow_step_id);
  if (currentIndex < 0) return;
  const current = steps[currentIndex]!;
  const targetId = current.nextStepId === null ? null : current.nextStepId;
  const nextIndex = targetId ? steps.findIndex((step) => step.id === targetId) : currentIndex + 1;
  const next = nextIndex >= 0 && nextIndex < steps.length ? steps[nextIndex] : null;
  const rawCompleted =
    typeof campaign.completed_step_ids === 'string'
      ? (() => {
          try {
            return JSON.parse(campaign.completed_step_ids) as unknown;
          } catch {
            return [];
          }
        })()
      : campaign.completed_step_ids;
  const completedStepIds = Array.isArray(rawCompleted)
    ? rawCompleted.filter((item): item is string => typeof item === 'string')
    : [];
  if (!completedStepIds.includes(current.id)) completedStepIds.push(current.id);
  const eligible = next
    ? new Date(now.getTime() + delayMilliseconds(next.delayBefore)).toISOString()
    : null;
  await db
    .prepare(
      `UPDATE linkedin_campaign_members SET step_index=?,current_step_id=?,completed_step_ids=?::jsonb,status=?,next_eligible_at=?::timestamptz,last_action_id=NULL,updated_at=?::timestamptz
       WHERE workspace_id=? AND id=? AND status IN ('active','waiting')
         AND (current_step_id=? OR (current_step_id IS NULL AND step_index=?))`
    )
    .run(
      next ? nextIndex : steps.length,
      next?.id ?? null,
      JSON.stringify(completedStepIds),
      next ? 'waiting' : 'completed',
      eligible,
      now.toISOString(),
      row.workspace_id,
      row.member_id,
      row.workflow_step_id,
      currentIndex
    );
}

async function settleSuccess(
  db: Db,
  row: ChannelRow,
  outcome: { provider: string; externalRef: string },
  now: Date
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .prepare(
        `UPDATE linkedin_campaign_channel_actions SET status='sent',claimed_at=NULL,completed_at=?::timestamptz,
         provider=?,external_ref=?,last_error=NULL,outcome_known=TRUE,updated_at=?::timestamptz WHERE id=? AND workspace_id=?`
      )
      .run(
        now.toISOString(),
        outcome.provider,
        outcome.externalRef,
        now.toISOString(),
        row.id,
        row.workspace_id
      );
    const found =
      row.kind === 'find_email' &&
      outcome.externalRef.startsWith('email:') &&
      outcome.externalRef !== 'email:not-found';
    await mergeMemberExternalState(
      tx,
      row,
      {
        [`external:${row.kind}_success`]: true,
        ...(row.kind === 'find_email'
          ? { 'external:email_found': found, 'external:email_available': found }
          : {}),
        ...(row.kind === 'email' ? { 'external:email_sent': true } : {})
      },
      now
    );
    await advanceMemberAfterKnownOutcome(tx, row, now);
  });
}

async function settleFailure(
  db: Db,
  row: ChannelRow,
  error: unknown,
  now: Date
): Promise<'failed' | 'unknown'> {
  const known = definiteFailure(error);
  const status = known ? 'failed' : 'unknown';
  const message =
    error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000);
  if (!known) {
    // Unknown means exactly that. Do not leak a guessed false into branch state:
    // the side effect may have happened and must be resolved by a human/provider event.
    await db
      .prepare(
        `UPDATE linkedin_campaign_channel_actions SET status='unknown',claimed_at=NULL,last_error=?,outcome_known=FALSE,updated_at=?::timestamptz
         WHERE id=? AND workspace_id=?`
      )
      .run(message, now.toISOString(), row.id, row.workspace_id);
    return status;
  }

  await db.transaction(async (tx) => {
    await tx
      .prepare(
        `UPDATE linkedin_campaign_channel_actions SET status='failed',claimed_at=NULL,last_error=?,outcome_known=TRUE,updated_at=?::timestamptz
         WHERE id=? AND workspace_id=?`
      )
      .run(message, now.toISOString(), row.id, row.workspace_id);
    await mergeMemberExternalState(
      tx,
      row,
      {
        [`external:${row.kind}_success`]: false,
        ...(row.kind === 'find_email' ? { 'external:email_found': false } : {})
      },
      now
    );
    await advanceMemberAfterKnownOutcome(tx, row, now);
  });
  return status;
}

async function claimedChannelActionStillCurrent(db: Db, row: ChannelRow): Promise<boolean> {
  const live = await db
    .prepare(
      `SELECT 1 AS live
       FROM linkedin_campaign_channel_actions q
       JOIN linkedin_campaigns c ON c.workspace_id=q.workspace_id AND c.id=q.campaign_id
       JOIN linkedin_campaign_members m ON m.workspace_id=q.workspace_id AND m.id=q.member_id
       WHERE q.workspace_id=? AND q.id=? AND q.status='claimed'
         AND c.status='running' AND m.status IN ('active','waiting')
         AND m.current_step_id=q.workflow_step_id
         AND NOT EXISTS (
           SELECT 1 FROM linkedin_actions r
           WHERE r.workspace_id=q.workspace_id AND r.campaign_member_id=q.member_id
             AND r.status='replied'
         )`
    )
    .get<{ live: number }>(row.workspace_id, row.id);
  return live !== undefined;
}

async function retireStaleChannelClaim(db: Db, row: ChannelRow, now: Date): Promise<void> {
  await db
    .prepare(
      `UPDATE linkedin_campaign_channel_actions
       SET status='skipped',claimed_at=NULL,last_error='The campaign/member moved before execution; no side effect was attempted.',updated_at=?::timestamptz
       WHERE workspace_id=? AND id=? AND status='claimed'`
    )
    .run(now.toISOString(), row.workspace_id, row.id);
}

export async function runCampaignChannelActions(
  db: Db,
  workspaceId: string,
  now: Date = new Date(),
  limit = 100
): Promise<CampaignChannelRunResult> {
  const result: CampaignChannelRunResult = { claimed: 0, sent: 0, failed: 0, unknown: 0 };
  for (let index = 0; index < Math.max(0, Math.min(500, limit)); index += 1) {
    const row = await claimNext(db, workspaceId, now);
    if (!row) break;
    result.claimed += 1;
    const failuresBefore = result.failed + result.unknown;
    await observeCampaign(
      db,
      workspaceId,
      row.campaign_id,
      'channel',
      async () => {
        const payload = objectOf(row.payload_json);
        try {
          if (row.kind === 'email') {
            // The planner pins the selected sending mailbox. Do not silently pick
            // a different sender on retry or after a campaign configuration edit.
            // An absent binding remains held by campaignEmailSenderReady.
            const mailbox = await mailboxMaySend(db, workspaceId, row.connection_id, now);
            if (!mailbox.allowed) {
              await db
                .prepare(
                  `UPDATE linkedin_campaign_channel_actions SET status='planned',claimed_at=NULL,planned_for=?::timestamptz,updated_at=?::timestamptz
               WHERE id=? AND workspace_id=?`
                )
                .run(
                  (mailbox.nextAt ?? new Date(now.getTime() + 30 * 60_000)).toISOString(),
                  now.toISOString(),
                  row.id,
                  workspaceId
                );
              return;
            }
          }

          // The member may have replied, been skipped, branched, paused, or been ended
          // after this row was claimed. Re-read the authoritative campaign/member
          // cursor immediately before the external side effect.
          if (!(await claimedChannelActionStillCurrent(db, row))) {
            await retireStaleChannelClaim(db, row, now);
            return;
          }

          const outcome =
            row.kind === 'email'
              ? await executeEmail(db, row, payload, now)
              : await executeFindEmail(db, row, payload, now);
          await settleSuccess(db, row, outcome, now);

          if (row.kind === 'email') {
            // Conversation projection is derived state. A projection failure must
            // never rewrite a provider-confirmed send into a failed/unknown send.
            try {
              await projectCampaignEmailDelivery(db, workspaceId, row.id, now);
            } catch {
              /* next reconciliation/backfill may safely retry this idempotent projection */
            }
          }
          result.sent += 1;
        } catch (error) {
          if (error instanceof CampaignEmailSendRefusal && row.kind === 'email') {
            if (error.scope === 'recipient') {
              await skipBlockedCampaignRecipient(
                db,
                row,
                new CampaignEmailRecipientBlocked(error.message),
                now
              );
            } else {
              await holdCampaignEmailSetup(db, row, new CampaignEmailSetupHold(error.message), now);
            }
            return;
          }
          if (error instanceof CampaignEmailRecipientBlocked) {
            await skipBlockedCampaignRecipient(db, row, error, now);
            return;
          }
          if (error instanceof CampaignEmailPolicyHold) {
            await holdCampaignEmailSetup(db, row, error, now);
            return;
          }
          if (error instanceof CampaignEmailSetupHold) {
            await holdCampaignEmailSetup(db, row, error, now, true);
            return;
          }
          const status = await settleFailure(db, row, error, now);
          if (status === 'failed') result.failed += 1;
          else result.unknown += 1;
        }
      },
      { id: row.id, attempt: row.attempt_count },
      () => result.failed + result.unknown > failuresBefore
    );
  }
  return result;
}
/** Resolve a provider side effect whose outcome was unknown without guessing or duplicating it. */
export async function resolveCampaignChannelUnknownOutcome(
  db: Db,
  workspaceId: string,
  actionId: string,
  resolution: 'sent' | 'retry' | 'skip',
  now: Date = new Date()
): Promise<{ resolved: boolean; memberId: string | null; campaignId: string | null }> {
  const row = await db
    .prepare(
      `SELECT id,workspace_id,campaign_id,member_id,contact_id,workflow_step_id,kind,payload_json,
              variant_id,idempotency_key,connection_id,attempt_count,credits_used
       FROM linkedin_campaign_channel_actions
       WHERE workspace_id=? AND id=? AND status='unknown' AND outcome_known=FALSE`
    )
    .get<ChannelRow>(workspaceId, actionId);
  if (!row) return { resolved: false, memberId: null, campaignId: null };
  const timestamp = now.toISOString();
  await db.transaction(async (tx) => {
    if (resolution === 'retry') {
      await tx
        .prepare(
          `UPDATE linkedin_campaign_channel_actions
           SET status='planned',claimed_at=NULL,outcome_known=TRUE,last_error=NULL,
               planned_for=?::timestamptz,next_retry_at=NULL,updated_at=?::timestamptz
           WHERE workspace_id=? AND id=? AND status='unknown' AND outcome_known=FALSE`
        )
        .run(timestamp, timestamp, workspaceId, actionId);
      await tx
        .prepare(
          `UPDATE linkedin_campaign_members SET status='waiting',next_eligible_at=?::timestamptz,
               last_failure_reason=NULL,updated_at=?::timestamptz WHERE workspace_id=? AND id=?`
        )
        .run(timestamp, timestamp, workspaceId, row.member_id);
      return;
    }

    const sent = resolution === 'sent';
    await tx
      .prepare(
        `UPDATE linkedin_campaign_channel_actions
         SET status=?,claimed_at=NULL,completed_at=?::timestamptz,outcome_known=TRUE,
             provider=COALESCE(provider,'operator'),external_ref=COALESCE(external_ref,?),
             last_error=?,updated_at=?::timestamptz
         WHERE workspace_id=? AND id=? AND status='unknown' AND outcome_known=FALSE`
      )
      .run(
        sent ? 'sent' : 'skipped',
        timestamp,
        sent ? 'operator-confirmed' : 'operator-skipped',
        sent ? null : 'Operator chose to skip this unresolved side effect.',
        timestamp,
        workspaceId,
        actionId
      );
    const found = row.kind === 'find_email' && sent;
    await mergeMemberExternalState(
      tx,
      row,
      {
        [`external:${row.kind}_success`]: sent,
        ...(row.kind === 'find_email'
          ? { 'external:email_found': found, 'external:email_available': found }
          : {}),
        ...(row.kind === 'email' && sent ? { 'external:email_sent': true } : {})
      },
      now
    );
    await advanceMemberAfterKnownOutcome(tx, row, now);
  });
  return { resolved: true, memberId: row.member_id, campaignId: row.campaign_id };
}

export async function retryCampaignChannelAction(
  db: Db,
  workspaceId: string,
  actionId: string,
  now: Date = new Date()
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE linkedin_campaign_channel_actions SET status='planned',claimed_at=NULL,next_retry_at=NULL,last_error=NULL,updated_at=?::timestamptz
       WHERE workspace_id=? AND id=? AND status='failed' AND outcome_known=TRUE`
    )
    .run(now.toISOString(), workspaceId, actionId);
  return result.changes > 0;
}

export async function recordCampaignEmailEvent(
  db: Db,
  workspaceId: string,
  input: {
    channelActionId?: string;
    externalRef?: string;
    eventKind: CampaignEmailEventKind;
    providerEventId?: string | null;
    metadata?: Record<string, unknown>;
    occurredAt?: string;
  },
  now: Date = new Date(),
  trackingGate?: { kind: 'opened' | 'clicked'; token: string; linkToken?: string }
): Promise<{ recorded: boolean; memberId: string | null }> {
  return withSuppressionBoundary(db, workspaceId, async (tx) => {
    // The same transaction-scoped lock serializes telemetry with suppression
    // writers. Re-read eligibility *after* acquiring it, in this transaction,
    // rather than trusting a pre-lock public token lookup or prior consent.
    if (trackingGate) {
      if (!input.channelActionId) return { recorded: false, memberId: null };
      const target = await tx
        .prepare(
          `SELECT a.workspace_id,a.id,a.payload_json,
          c.email,c.person_id,c.profile_url,c.do_not_contact
          FROM linkedin_campaign_channel_actions a
          JOIN linkedin_lead_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id
          WHERE a.workspace_id=? AND a.id=? AND a.tracking_token=?
            AND a.kind='email' AND a.status='sent'
            AND (?::text IS NULL OR EXISTS (
              SELECT 1 FROM linkedin_campaign_email_tracking_links l
              WHERE l.workspace_id=a.workspace_id AND l.channel_action_id=a.id AND l.token=?))`
        )
        .get<EmailTrackingTarget>(
          workspaceId,
          input.channelActionId,
          trackingGate.token,
          trackingGate.linkToken ?? null,
          trackingGate.linkToken ?? null
        );
      if (!target || !(await mayRecordEmailTracking(tx, target, trackingGate.kind)))
        return { recorded: false, memberId: null };
    }
    const row = input.channelActionId
      ? await tx
          .prepare(
            `SELECT a.id,a.member_id,a.campaign_id,a.contact_id,c.email,c.person_id
           FROM linkedin_campaign_channel_actions a
           JOIN linkedin_lead_contacts c ON c.workspace_id=a.workspace_id AND c.id=a.contact_id
          WHERE a.workspace_id=? AND a.id=? AND a.kind='email' AND a.status='sent'`
          )
          .get<{
            id: string;
            member_id: string;
            campaign_id: string;
            contact_id: string;
            email: string | null;
            person_id: string | null;
          }>(workspaceId, input.channelActionId)
      : await tx
          .prepare(
            `SELECT a.id,a.member_id,a.campaign_id,a.contact_id,c.email,c.person_id
           FROM linkedin_campaign_channel_actions a
           JOIN linkedin_lead_contacts c ON c.workspace_id=a.workspace_id AND c.id=a.contact_id
          WHERE a.workspace_id=? AND a.external_ref=? AND a.kind='email' AND a.status='sent'
          ORDER BY a.completed_at DESC LIMIT 1`
          )
          .get<{
            id: string;
            member_id: string;
            campaign_id: string;
            contact_id: string;
            email: string | null;
            person_id: string | null;
          }>(workspaceId, input.externalRef ?? '');
    if (!row) return { recorded: false, memberId: null };
    const eventId = input.providerEventId
      ? `lice_${sha(`${workspaceId}:${input.providerEventId}`).slice(0, 32)}`
      : id('lice');
    // Persist event and all derived safety effects atomically; dedup must not
    // skip a suppression or campaign stop after a partial write.
    const inserted = await tx
      .prepare(
        `INSERT INTO linkedin_campaign_email_events (id,workspace_id,channel_action_id,event_kind,provider_event_id,occurred_at,metadata_json,created_at)
       VALUES (?,?,?,?,?,?::timestamptz,?::jsonb,?::timestamptz)
       ON CONFLICT DO NOTHING RETURNING id`
      )
      .get<{ id: string }>(
        eventId,
        workspaceId,
        row.id,
        input.eventKind,
        input.providerEventId ?? null,
        input.occurredAt ?? now.toISOString(),
        JSON.stringify(input.metadata ?? {}),
        now.toISOString()
      );
    if (!inserted) return { recorded: false, memberId: row.member_id };

    await tx
      .prepare(
        `UPDATE linkedin_campaign_members SET branch_state_json=COALESCE(branch_state_json,'{}'::jsonb) || ?::jsonb,updated_at=?::timestamptz
       WHERE workspace_id=? AND id=?`
      )
      .run(
        JSON.stringify(
          Object.fromEntries(emailEventBranchKeys(input.eventKind).map((key) => [key, true]))
        ),
        now.toISOString(),
        workspaceId,
        row.member_id
      );

    if ((input.eventKind === 'bounce' || input.eventKind === 'unsubscribe') && row.email) {
      const unsubscribe = input.eventKind === 'unsubscribe';
      // Verified unsubscribe intent and provider-confirmed hard bounce are durable
      // GTM safety state, not campaign-local telemetry. Generic delivery failures
      // do not suppress: a temporary/provider failure is not evidence that the
      // address must never be contacted again.
      await createSuppression(
        tx,
        {
          workspaceId,
          channel: 'email',
          personId: row.person_id,
          email: row.email,
          reason: unsubscribe
            ? 'Recipient requested email unsubscribe'
            : 'Email delivery hard-bounced',
          source: unsubscribe ? 'campaign_email_unsubscribe' : 'campaign_email_bounce',
          sourceRef: input.providerEventId ?? row.id,
          actorType: 'system'
        },
        now
      );
    }

    if (['reply', 'unsubscribe', 'bounce'].includes(input.eventKind)) {
      // Hard bounce is terminal; ordinary delivery_failure is not hard-bounce evidence.
      const newStatus = input.eventKind === 'reply' ? 'replied' : 'excluded';
      await tx
        .prepare(
          `UPDATE linkedin_campaign_members SET status=?,next_eligible_at=NULL,ended_at=?::timestamptz,updated_at=?::timestamptz
           WHERE workspace_id=? AND id=? AND status IN ('pending','active','waiting','manual','paused','completed')`
        )
        .run(newStatus, now.toISOString(), now.toISOString(), workspaceId, row.member_id);
      await tx
        .prepare(
          `UPDATE linkedin_actions SET status='skipped',claimed_at=NULL,recorded_at=NULL WHERE workspace_id=? AND campaign_member_id=? AND status IN ('planned','held') AND claimed_at IS NULL`
        )
        .run(workspaceId, row.member_id);
      await tx
        .prepare(
          `UPDATE linkedin_campaign_channel_actions SET status='skipped',claimed_at=NULL,updated_at=?::timestamptz
           WHERE workspace_id=? AND member_id=? AND status='planned'`
        )
        .run(now.toISOString(), workspaceId, row.member_id);

      // A Person can be enrolled in several campaigns. The originating member
      // owns this event and its reply attribution. Other active memberships
      // must stop, but must not be falsely counted as having replied here.
      if (row.person_id) {
        const others = await tx
          .prepare(
            `UPDATE linkedin_campaign_members m
             SET status='excluded',exclusion_reason=?,next_eligible_at=NULL,
                 ended_at=?::timestamptz,updated_at=?::timestamptz
             FROM linkedin_lead_contacts contact
             WHERE m.workspace_id=? AND contact.workspace_id=m.workspace_id
               AND contact.id=m.contact_id AND contact.person_id=?
               AND m.id<>? AND m.status IN ('pending','active','waiting','manual','paused')
             RETURNING m.id`
          )
          .all<{ id: string }>(
            input.eventKind === 'reply'
              ? 'A reply was received in another campaign.'
              : 'An email opt-out or hard bounce was received in another campaign.',
            now.toISOString(),
            now.toISOString(),
            workspaceId,
            row.person_id,
            row.member_id
          );
        const otherIds = others.map((item) => item.id);
        if (otherIds.length > 0) {
          await tx
            .prepare(
              `UPDATE linkedin_actions SET status='skipped',claimed_at=NULL,recorded_at=NULL
               WHERE workspace_id=? AND campaign_member_id=ANY(?::text[])
                 AND status IN ('planned','held') AND claimed_at IS NULL`
            )
            .run(workspaceId, otherIds);
          await tx
            .prepare(
              `UPDATE linkedin_campaign_channel_actions
               SET status='skipped',claimed_at=NULL,updated_at=?::timestamptz
               WHERE workspace_id=? AND member_id=ANY(?::text[]) AND status='planned'`
            )
            .run(now.toISOString(), workspaceId, otherIds);
        }
      }
    }
    return { recorded: true, memberId: row.member_id };
  });
}

/**
 * A public tracking URL proves only possession of a token, not ongoing permission
 * to record recipient behavior. Verify the *sent action's* persisted opt-in mode
 * and the recipient's current do-not-contact/suppression state for every hit.
 * This cannot authenticate a human (mail security scanners also fetch links).
 */
interface EmailTrackingTarget {
  workspace_id: string;
  id: string;
  payload_json: unknown;
  email: string | null;
  person_id: string | null;
  profile_url: string | null;
  do_not_contact: boolean;
}

async function mayRecordEmailTracking(
  db: Db,
  row: EmailTrackingTarget,
  kind: 'opened' | 'clicked'
): Promise<boolean> {
  const payload = objectOf(row.payload_json);
  const tracking = payload.tracking;
  if (tracking !== 'opens_clicks' && !(kind === 'opened' && tracking === 'opens')) return false;
  if (row.do_not_contact) return false;

  // The original recipient owns this token. Contact enrichment/editing can
  // change c.email after delivery; consulting only the live lead lets a later
  // unsubscribe for the *sent-to* address be missed. Legacy actions that lack
  // a persisted recipient cannot prove whom the token was sent to: fail closed.
  const sentTo = normalizeContactEmail(
    typeof payload.recipient === 'string' ? payload.recipient : null
  );
  if (!sentTo) return false;
  if (
    row.profile_url &&
    (await filterExcluded(db, row.workspace_id, [row.profile_url])).excluded.length
  )
    return false;
  if (
    await findSuppression(db, row.workspace_id, {
      channel: 'email',
      personId: row.person_id,
      email: sentTo
    })
  )
    return false;
  // Also respect a canonical Person or current-address opt-out after an edit.
  const currentEmail = normalizeContactEmail(row.email);
  return (
    !currentEmail ||
    currentEmail === sentTo ||
    !(await findSuppression(db, row.workspace_id, {
      channel: 'email',
      personId: row.person_id,
      email: currentEmail
    }))
  );
}

/** Public pixel: an invalid/disallowed event writes nothing, and reveals nothing. */
export async function recordCampaignEmailTrackingOpen(
  db: Db,
  token: string,
  now: Date = new Date()
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT a.workspace_id,a.id,a.payload_json,c.email,c.person_id,c.profile_url,c.do_not_contact
       FROM linkedin_campaign_channel_actions a
       JOIN linkedin_lead_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id
       WHERE a.tracking_token=? AND a.kind='email' AND a.status='sent'`
    )
    .get<EmailTrackingTarget>(token);
  if (!row) return false;
  const event = await recordCampaignEmailEvent(
    db,
    row.workspace_id,
    {
      channelActionId: row.id,
      eventKind: 'opened',
      providerEventId: `tracking-open:${token}`,
      metadata: { source: 'trevra-pixel' }
    },
    now,
    { kind: 'opened', token }
  );
  return event.recorded;
}

/** Keep pre-existing link destinations usable after tracking is disabled or opted out. */
export async function recordCampaignEmailTrackingClick(
  db: Db,
  actionToken: string,
  linkToken: string,
  now: Date = new Date()
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT a.workspace_id,a.id,a.payload_json,c.email,c.person_id,c.profile_url,c.do_not_contact,l.target_url
       FROM linkedin_campaign_channel_actions a
       JOIN linkedin_campaign_email_tracking_links l
         ON l.workspace_id=a.workspace_id AND l.channel_action_id=a.id
       JOIN linkedin_lead_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id
       WHERE a.tracking_token=? AND l.token=? AND a.kind='email' AND a.status='sent'`
    )
    .get<EmailTrackingTarget & { target_url: string }>(actionToken, linkToken);
  if (!row) return null;
  let target: URL;
  try {
    target = new URL(row.target_url);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(target.protocol)) return null;
  // Tracking is optional metadata, not the content the recipient asked to open.
  // A suppression lookup or telemetry write failure must fail closed for data
  // collection while preserving the already-issued destination URL.
  try {
    await recordCampaignEmailEvent(
      db,
      row.workspace_id,
      {
        channelActionId: row.id,
        eventKind: 'clicked',
        providerEventId: `tracking-click:${linkToken}`,
        metadata: { source: 'trevra-redirect' }
      },
      now,
      { kind: 'clicked', token: actionToken, linkToken }
    );
  } catch {
    // No event is recorded here as a fallback; the public redirect still works.
  }
  return target.toString();
}

export interface CampaignEmailTelemetrySyncResult {
  checked: number;
  replied: number;
  unsubscribed: number;
  bounced: number;
  deliveryFailures: number;
  automatic: number;
  unknown: number;
  failed: number;
}

/**
 * Poll a bounded set of recently-sent Gmail/Microsoft campaign threads.
 * Reply/bounce evidence is provider-owned, while open/click evidence comes from
 * the opt-in Trevra tracking endpoints above. A ten-minute poll floor prevents
 * the minute scheduler from hammering mailbox APIs when nothing has changed.
 */
export async function syncCampaignEmailProviderEvents(
  db: Db,
  workspaceId: string,
  now: Date = new Date(),
  limit = 50,
  readThreadEvents: typeof readConnectedEmailThreadEvents = readConnectedEmailThreadEvents
): Promise<CampaignEmailTelemetrySyncResult> {
  const rows = await db
    .prepare(
      `SELECT q.id,q.connection_id,q.external_ref,q.payload_json
       FROM linkedin_campaign_channel_actions q
       WHERE q.workspace_id=? AND q.kind='email' AND q.status='sent'
         AND q.connection_id IS NOT NULL AND q.external_ref IS NOT NULL
         AND q.completed_at >= (?::timestamptz - INTERVAL '30 days')
         AND (q.telemetry_checked_at IS NULL OR q.telemetry_checked_at <= (?::timestamptz - INTERVAL '10 minutes'))
         AND NOT EXISTS (
           SELECT 1 FROM linkedin_campaign_email_events e
           WHERE e.workspace_id=q.workspace_id AND e.channel_action_id=q.id
             AND e.event_kind IN ('reply','unsubscribe','bounce')
         )
       ORDER BY COALESCE(q.telemetry_checked_at,q.completed_at) ASC,q.id ASC
       LIMIT ?`
    )
    .all<{
      id: string;
      connection_id: string;
      external_ref: string;
      payload_json: unknown;
    }>(workspaceId, now.toISOString(), now.toISOString(), Math.max(1, Math.min(200, limit)));

  const result: CampaignEmailTelemetrySyncResult = {
    checked: 0,
    replied: 0,
    unsubscribed: 0,
    bounced: 0,
    deliveryFailures: 0,
    automatic: 0,
    unknown: 0,
    failed: 0
  };
  for (const row of rows) {
    const payload = objectOf(row.payload_json);
    const recipient = String(payload.recipient ?? '').trim();
    if (!recipient) continue;
    try {
      const events = await readThreadEvents(db, workspaceId, {
        localConnectionId: row.connection_id,
        externalRef: row.external_ref,
        recipient
      });
      result.checked += 1;
      for (const event of events) {
        // Only recipient-originated provider-thread messages become Person
        // transcript entries. Delivery daemon evidence remains a delivery event,
        // not a fabricated message from the prospect.
        if (!['bounce', 'delivery_failure'].includes(event.kind) && event.body?.trim()) {
          await projectCampaignEmailReply(
            db,
            workspaceId,
            {
              channelActionId: row.id,
              providerEventId: event.providerEventId,
              body: event.body,
              outcomeKind: event.kind,
              subject: event.subject ?? null,
              occurredAt: event.occurredAt ?? null
            },
            now
          );
        }
        const recorded = await recordCampaignEmailEvent(
          db,
          workspaceId,
          {
            channelActionId: row.id,
            eventKind: event.kind,
            providerEventId: event.providerEventId,
            occurredAt: event.occurredAt,
            metadata: {
              source: 'mailbox-thread-sync',
              ...(event.sender ? { sender: event.sender } : {}),
              ...(event.subject ? { subject: event.subject } : {})
            }
          },
          now
        );
        if (recorded.recorded) {
          if (event.kind === 'reply') result.replied += 1;
          else if (event.kind === 'unsubscribe') result.unsubscribed += 1;
          else if (event.kind === 'bounce') result.bounced += 1;
          else if (event.kind === 'delivery_failure') result.deliveryFailures += 1;
          else if (event.kind === 'out_of_office' || event.kind === 'auto_reply')
            result.automatic += 1;
          else result.unknown += 1;
        }
      }
    } catch {
      // Mailbox telemetry is observational. A temporary provider/read failure must
      // not turn an already-sent email into a failed campaign action.
      result.failed += 1;
    } finally {
      await db
        .prepare(
          `UPDATE linkedin_campaign_channel_actions SET telemetry_checked_at=?::timestamptz,updated_at=?::timestamptz
           WHERE workspace_id=? AND id=? AND status='sent'`
        )
        .run(now.toISOString(), now.toISOString(), workspaceId, row.id);
    }
  }
  return result;
}

export async function listCampaignMailboxes(
  db: Db,
  workspaceId: string
): Promise<
  Array<{
    id: string;
    provider: string;
    status: string;
    dailyLimit: number;
    timezone: string;
    workingDays: number[];
    workStartMinute: number;
    workEndMinute: number;
  }>
> {
  const rows = await db
    .prepare(
      `SELECT c.id,c.provider,c.status,
              COALESCE(s.daily_limit,50)::int AS daily_limit,COALESCE(s.timezone,'UTC') AS timezone,
              COALESCE(s.working_days_json,'[1,2,3,4,5]'::jsonb) AS working_days_json,
              COALESCE(s.work_start_minute,480)::int AS work_start_minute,
              COALESCE(s.work_end_minute,1080)::int AS work_end_minute
       FROM connections c LEFT JOIN linkedin_campaign_mailbox_settings s ON s.workspace_id=c.workspace_id AND s.connection_id=c.id
       WHERE c.workspace_id=? AND c.status='connected' AND c.provider IN ('gmail','google-mail','microsoft','outlook')
       ORDER BY c.provider,c.id`
    )
    .all<{
      id: string;
      provider: string;
      status: string;
      daily_limit: number;
      timezone: string;
      working_days_json: unknown;
      work_start_minute: number;
      work_end_minute: number;
    }>(workspaceId);
  return rows.map((row) => {
    const raw =
      typeof row.working_days_json === 'string'
        ? (() => {
            try {
              return JSON.parse(row.working_days_json) as unknown;
            } catch {
              return [];
            }
          })()
        : row.working_days_json;
    return {
      id: row.id,
      provider: row.provider,
      status: row.status,
      dailyLimit: Number(row.daily_limit),
      timezone: row.timezone,
      workingDays: Array.isArray(raw)
        ? raw.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
        : [],
      workStartMinute: Number(row.work_start_minute),
      workEndMinute: Number(row.work_end_minute)
    };
  });
}

export async function upsertCampaignMailboxSettings(
  db: Db,
  workspaceId: string,
  connectionId: string,
  input: {
    dailyLimit: number;
    timezone: string;
    workingDays: number[];
    workStartMinute: number;
    workEndMinute: number;
  },
  now: Date = new Date()
): Promise<void> {
  if (!Number.isInteger(input.dailyLimit) || input.dailyLimit < 1 || input.dailyLimit > 1000)
    throw new Error('Mailbox daily limit must be a whole number from 1 to 1000.');
  if (!input.timezone.trim()) throw new Error('Mailbox timezone is required.');
  new Intl.DateTimeFormat('en-US', { timeZone: input.timezone }).format(now);
  if (input.workingDays.some((day) => !Number.isInteger(day) || day < 0 || day > 6))
    throw new Error('Mailbox working days must use weekday numbers 0-6.');
  if (
    !Number.isInteger(input.workStartMinute) ||
    !Number.isInteger(input.workEndMinute) ||
    input.workStartMinute < 0 ||
    input.workEndMinute > 1440 ||
    input.workEndMinute <= input.workStartMinute
  )
    throw new Error('Mailbox working hours must be valid minutes in one day.');
  const connection = await db
    .prepare(
      `SELECT id FROM connections WHERE workspace_id=? AND id=? AND status='connected' AND provider IN ('gmail','google-mail','microsoft','outlook')`
    )
    .get<{ id: string }>(workspaceId, connectionId);
  if (!connection) throw new Error('Connected Gmail or Microsoft 365 mailbox not found.');
  await db
    .prepare(
      `INSERT INTO linkedin_campaign_mailbox_settings (workspace_id,connection_id,daily_limit,timezone,working_days_json,work_start_minute,work_end_minute,created_at,updated_at)
       VALUES (?,?,?, ?,?::jsonb,?,?,?::timestamptz,?::timestamptz)
       ON CONFLICT (workspace_id,connection_id) DO UPDATE SET daily_limit=excluded.daily_limit,timezone=excluded.timezone,
       working_days_json=excluded.working_days_json,work_start_minute=excluded.work_start_minute,work_end_minute=excluded.work_end_minute,updated_at=excluded.updated_at`
    )
    .run(
      workspaceId,
      connectionId,
      input.dailyLimit,
      input.timezone,
      JSON.stringify([...new Set(input.workingDays)]),
      input.workStartMinute,
      input.workEndMinute,
      now.toISOString(),
      now.toISOString()
    );
}
