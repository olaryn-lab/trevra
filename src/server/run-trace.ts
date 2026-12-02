/** Internal signed run context, never authorization or customer data. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { TraceFlags, type SpanContext } from '@opentelemetry/api';
import type { Db } from './db.js';
import { telemetry } from './operational-telemetry.js';

export type RunKind = 'playbook' | 'enrichment';
type DiagnosticKind = RunKind | 'campaign';
const tables = {
  playbook: ['playbook_runs', 'playbook_run_diagnostics'],
  enrichment: ['enrichment_runs', 'enrichment_run_diagnostics']
} as const;
export const MAX_AGE = 86400;
const envelopePattern = /^([0-9]{10})\.(00-([a-f0-9]{32})-([a-f0-9]{16})-01)\.([a-f0-9]{64})$/;

function key(): Buffer | undefined {
  try {
    const file = process.env.OLARYN_RUN_TRACE_KEY_FILE;
    if (!file) return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 128) return;
      const buf = Buffer.alloc(129);
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n > 128) return;
      const raw = buf.subarray(0, n).toString('utf8').trim();
      if (/^[a-f0-9]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
    } finally {
      closeSync(fd);
    }
  } catch {}
}

function signature(
  secret: Buffer,
  kind: DiagnosticKind,
  workspace: string,
  run: string,
  unsigned: string
) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['olaryn-trevra-run-v1', kind, workspace, run, unsigned]))
    .digest('hex');
}

export function signRun(
  kind: DiagnosticKind,
  workspace: string,
  run: string,
  ctx: SpanContext,
  now = Math.floor(Date.now() / 1000)
) {
  try {
    const secret = key();
    if (
      !secret ||
      !(ctx.traceFlags & TraceFlags.SAMPLED) ||
      !/^[a-f0-9]{32}$/.test(ctx.traceId) ||
      /^0+$/.test(ctx.traceId) ||
      !/^[a-f0-9]{16}$/.test(ctx.spanId) ||
      /^0+$/.test(ctx.spanId)
    )
      return;
    const unsigned = `${now}.00-${ctx.traceId}-${ctx.spanId}-01`;
    return unsigned + '.' + signature(secret, kind, workspace, run, unsigned);
  } catch {}
}

export function verifyRun(
  kind: DiagnosticKind,
  workspace: string,
  run: string,
  envelope: unknown,
  now = Math.floor(Date.now() / 1000)
): SpanContext | undefined {
  try {
    if (typeof envelope !== 'string' || envelope.length > 160) return;
    const match = envelopePattern.exec(envelope);
    const secret = key();
    if (!match || !secret) return;
    const [, issued, parent, traceId, spanId, sig] = match;
    if (
      Number(issued) > now + 5 ||
      now - Number(issued) > MAX_AGE ||
      /^0+$/.test(traceId) ||
      /^0+$/.test(spanId)
    )
      return;
    const expected = signature(secret, kind, workspace, run, issued + '.' + parent);
    if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'))) return;
    return { traceId, spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true };
  } catch {}
}

/** Called only inside the original admission transaction. Savepoint isolates diagnostic failures. */
export async function persistRunTrace(tx: Db, kind: RunKind, workspace: string, run: string) {
  if (!process.env.OLARYN_RUN_TRACE_KEY_FILE) return;
  const t = telemetry();
  if (!t || !((t.activeContext()?.traceFlags ?? 0) & TraceFlags.SAMPLED)) return;
  await t.observeDispatch(async () => {
    const ctx = t.activeContext();
    const envelope = ctx && signRun(kind, workspace, run, ctx);
    if (!envelope) return;
    const [, diagnostic] = tables[kind];
    await tx.exec('SAVEPOINT olaryn_run_trace');
    try {
      await tx
        .prepare(
          `INSERT INTO ${diagnostic} (run_id,envelope) VALUES (?,?) ON CONFLICT (run_id) DO NOTHING`
        )
        .run(run, envelope);
    } catch {
      await tx.exec('ROLLBACK TO SAVEPOINT olaryn_run_trace');
    } finally {
      await tx.exec('RELEASE SAVEPOINT olaryn_run_trace');
    }
  });
}

/** The persisted authoritative run ID is the handoff, including in Temporal. */
export async function observeRun<T>(
  db: Db,
  kind: RunKind,
  workspace: string,
  run: string,
  work: () => Promise<T>,
  resultFailed?: (result: T) => boolean | Promise<boolean>,
  attempt?: number
): Promise<T> {
  const t = telemetry();
  if (!t || !process.env.OLARYN_RUN_TRACE_KEY_FILE) return work();
  let parent: SpanContext | undefined;
  try {
    const [source, diagnostic] = tables[kind];
    const fenced = kind === 'enrichment' && attempt !== undefined;
    const row = await db
      .prepare(
        `SELECT d.envelope FROM ${diagnostic} d JOIN ${source} r ON r.id=d.run_id WHERE r.id=? AND r.workspace_id=?` +
          (fenced ? " AND r.status='running' AND r.attempts=?" : '')
      )
      .get<{ envelope: string }>(run, workspace, ...(fenced ? [attempt] : []));
    parent = verifyRun(kind, workspace, run, row?.envelope);
  } catch {}
  return t.observeConsumer(
    kind === 'playbook' ? 'worker.playbook.run' : 'worker.enrichment.run',
    parent,
    work,
    resultFailed
  );
}
