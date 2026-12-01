import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import * as ot from '../src/server/operational-telemetry.js';

export async function traceFixture() {
  const received: { path: string; body: any }[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ path: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const t = ot.createOperationalTelemetry(
    'http://127.0.0.1:' + (receiver.address() as AddressInfo).port,
    1
  );
  const dir = mkdtempSync(join(tmpdir(), 'trevra-run-trace-'));
  const file = join(dir, 'key');
  writeFileSync(file, 'ab'.repeat(32), { mode: 0o600 });
  vi.stubEnv('OLARYN_RUN_TRACE_KEY_FILE', file);
  const spy = vi.spyOn(ot, 'telemetry').mockReturnValue(t);
  return {
    t,
    received,
    async spans() {
      await t.flush();
      return received
        .filter((x) => x.path === '/v1/traces')
        .flatMap((x) =>
          x.body.resourceSpans.flatMap((r: any) => r.scopeSpans.flatMap((s: any) => s.spans))
        );
    },
    async close() {
      spy.mockRestore();
      vi.unstubAllEnvs();
      await t.shutdown();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
