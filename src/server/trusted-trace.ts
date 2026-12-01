import { createHmac, randomBytes } from 'node:crypto';
import { openSync, readSync, closeSync, fstatSync, constants } from 'node:fs';
import { TraceFlags, type SpanContext } from '@opentelemetry/api';

const path = '/api/auth/oauth2/token';

/** Diagnostic context only; never an authentication credential. */
export function signAuthwardTrace(
  endpoint: string,
  issuer: string,
  ctx: SpanContext,
  origin = process.env.OLARYN_AUTHWARD_TRACE_ORIGIN,
  file = process.env.OLARYN_AUTHWARD_TRACE_KEY_FILE
): Record<string, string> | undefined {
  try {
    if (!origin || !file || !(ctx.traceFlags & TraceFlags.SAMPLED)) return;
    const u = new URL(endpoint),
      i = new URL(issuer),
      o = new URL(origin);
    if (
      o.protocol !== 'https:' ||
      o.pathname !== '/' ||
      o.search ||
      o.hash ||
      o.username ||
      o.password ||
      u.origin !== o.origin ||
      i.origin !== o.origin ||
      u.pathname !== path ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      endpoint !== u.origin + path ||
      !/^[a-f0-9]{32}$/.test(ctx.traceId) ||
      /^0+$/.test(ctx.traceId) ||
      !/^[a-f0-9]{16}$/.test(ctx.spanId) ||
      /^0+$/.test(ctx.spanId)
    )
      return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    let raw: string;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 128) return;
      const buffer = Buffer.alloc(129);
      const size = readSync(fd, buffer, 0, buffer.length, null);
      if (size > 128) return;
      raw = buffer.subarray(0, size).toString('utf8').trim();
    } finally {
      closeSync(fd);
    }
    if (!/^[a-f0-9]{64}$/.test(raw)) return;
    const timestamp = String(Math.floor(Date.now() / 1000)),
      nonce = randomBytes(16).toString('hex');
    const parent = '00-' + ctx.traceId + '-' + ctx.spanId + '-01';
    const signature = createHmac('sha256', Buffer.from(raw, 'hex'))
      .update(['v1', 'trevra', 'authward', 'POST', path, timestamp, nonce, parent].join('\n'))
      .digest('hex');
    return { 'X-Olaryn-Trace': ['v1', 'trevra', timestamp, nonce, parent, signature].join('.') };
  } catch {
    return;
  }
}
