/** Diagnostic-only handoff. Bound fan-out for a long-lived campaign; never alter send policy. */
import { TraceFlags, type SpanContext } from '@opentelemetry/api';
import type { Db } from './db.js';
import { telemetry } from './operational-telemetry.js';
import { MAX_AGE, signRun, verifyRun } from './run-trace.js';

type Stage = 'plan' | 'channel';
export const PLAN_BUDGET = 4;
export const CHANNEL_BUDGET = 12;

/** Only called on a genuine transition to running, in the activation transaction. */
export async function persistCampaignTrace(tx: Db, workspace: string, campaign: string) {
  if (!process.env.OLARYN_RUN_TRACE_KEY_FILE) return;
  const t = telemetry();
  async function persist(envelope?: string) {
    await tx.exec('SAVEPOINT olaryn_campaign_trace');
    try {
      // A new activation must not inherit a previously sampled activation.
      await tx
        .prepare('DELETE FROM linkedin_campaign_diagnostics WHERE campaign_id=?')
        .run(campaign);
      if (envelope) {
        await tx
          .prepare(
            `INSERT INTO linkedin_campaign_diagnostics (campaign_id,envelope,expires_at,plan_remaining,channel_remaining)
           VALUES (?,?,NOW() + (? * INTERVAL '1 second'),?,?)`
          )
          .run(campaign, envelope, MAX_AGE, PLAN_BUDGET, CHANNEL_BUDGET);
      }
    } catch {
      await tx.exec('ROLLBACK TO SAVEPOINT olaryn_campaign_trace');
    } finally {
      await tx.exec('RELEASE SAVEPOINT olaryn_campaign_trace');
    }
  }
  if (!t || !((t.activeContext()?.traceFlags ?? 0) & TraceFlags.SAMPLED)) return persist();
  return t.observeDispatch(async () => {
    const ctx = t.activeContext();
    await persist(ctx && signRun('campaign', workspace, campaign, ctx));
  });
}

async function takeParent(
  db: Db,
  workspace: string,
  campaign: string,
  stage: Stage,
  action?: { id: string; attempt: number }
): Promise<SpanContext | undefined> {
  const column = stage === 'plan' ? 'plan_remaining' : 'channel_remaining';
  // Stage-specific budgets are claimed atomically, never reset by a duplicate start.
  // A server channel claim must still be authoritative when taking its slot.
  if (stage === 'channel' && !action) return;
  try {
    const fence =
      stage === 'channel'
        ? " AND EXISTS (SELECT 1 FROM linkedin_campaign_channel_actions a WHERE a.id=? AND a.workspace_id=c.workspace_id AND a.campaign_id=c.id AND a.status='claimed' AND a.attempt_count=?)"
        : '';
    const row = await db
      .prepare(
        `UPDATE linkedin_campaign_diagnostics d SET ${column}=${column}-1
       FROM linkedin_campaigns c WHERE d.campaign_id=c.id AND c.workspace_id=? AND c.id=?
       AND c.status='running' AND d.expires_at>NOW() AND d.${column}>0` +
          fence +
          ' RETURNING d.envelope'
      )
      .get<{ envelope: string }>(
        workspace,
        campaign,
        ...(action ? [action.id, action.attempt] : [])
      );
    return verifyRun('campaign', workspace, campaign, row?.envelope);
  } catch {
    return undefined;
  }
}

export async function observeCampaign<T>(
  db: Db,
  workspace: string,
  campaign: string,
  stage: Stage,
  work: () => Promise<T>,
  action?: { id: string; attempt: number },
  failed?: (result: T) => boolean
): Promise<T> {
  if (!process.env.OLARYN_RUN_TRACE_KEY_FILE) return work();
  const t = telemetry();
  if (!t) return work();
  const parent = await takeParent(db, workspace, campaign, stage, action);
  return t.observeConsumer(
    stage === 'plan' ? 'worker.campaign.plan' : 'worker.campaign.channel',
    parent,
    work,
    failed
  );
}
