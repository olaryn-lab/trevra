import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { classify, createOperationalTelemetry, localCollector } from './operational-telemetry.js';

describe('content-free operational telemetry', () => {
  it('requires explicit loopback and uses bounded categories', () => {
    expect(localCollector('http://127.0.0.1:14318')).toBe('http://127.0.0.1:14318');
    for (const url of [
      undefined,
      'http://example.test:14318',
      'http://localhost',
      'http://localhost:14318/path',
      'http://user@localhost:14318',
      'http://localhost:14318/?x=1'
    ])
      expect(localCollector(url)).toBeNull();
    expect(classify('/api/campaigns/private-id')).toBe('http.campaign');
    expect(classify('/api/integrations/private-id')).toBe('http.integration');
    expect(classify('/health')).toBeNull();
  });
  it('exports independent metrics and correlated sampled HTTP and child spans without content', async () => {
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
    const t = createOperationalTelemetry(
      'http://127.0.0.1:' + (receiver.address() as AddressInfo).port,
      1
    );
    const dir = mkdtempSync(join(tmpdir(), 'trevra-trace-'));
    const file = join(dir, 'key');
    const key = 'ab'.repeat(32);
    writeFileSync(file, key, { mode: 0o600 });
    vi.stubEnv('OLARYN_AUTHWARD_TRACE_ORIGIN', 'https://auth.example.test');
    vi.stubEnv('OLARYN_AUTHWARD_TRACE_KEY_FILE', file);
    let signed: string | undefined;
    const endpoint = 'https://auth.example.test/api/auth/oauth2/token';
    const app = express();
    app.use(t.middleware);
    app.get('/api/campaigns/:id', async (_req, res) => {
      await t.observe(
        'email.delivery',
        async () => t.observe('db.query', async () => 'synthetic-private-db'),
        true
      );
      await expect(
        t.authwardToken(endpoint, endpoint, async (headers) => {
          signed = headers?.['X-Olaryn-Trace'];
          throw new Error('synthetic-private-token');
        })
      ).rejects.toThrow('synthetic-private-token');
      await t.authwardToken(endpoint + '?query=1', endpoint, async (headers) => {
        expect(headers).toBeUndefined();
      });
      res.status(503).send('synthetic-private-response');
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const response = await fetch(
        'http://127.0.0.1:' +
          (server.address() as AddressInfo).port +
          '/api/campaigns/synthetic-private-id?token=synthetic-private-query',
        {
          headers: {
            traceparent: '00-11111111111111111111111111111111-1111111111111111-01',
            authorization: 'Bearer synthetic-private-auth'
          }
        }
      );
      expect(response.status).toBe(503);
      await response.text();
      await t.observe('worker.campaign', async () => 42, true);
      t.heartbeat();
      t.enrichmentSnapshot(3, 900);
      t.schedulerSnapshot(false);
      await t.flush();
      const spans = received
        .filter((x) => x.path === '/v1/traces')
        .flatMap((x) =>
          x.body.resourceSpans.flatMap((r: any) => r.scopeSpans.flatMap((s: any) => s.spans))
        );
      const logs = received
        .filter((x) => x.path === '/v1/logs')
        .flatMap((x) =>
          x.body.resourceLogs.flatMap((r: any) => r.scopeLogs.flatMap((s: any) => s.logRecords))
        );
      const metrics = received
        .filter((x) => x.path === '/v1/metrics')
        .flatMap((x) =>
          x.body.resourceMetrics.flatMap((r: any) => r.scopeMetrics.flatMap((s: any) => s.metrics))
        );
      const root = spans.find((s: any) => s.name === 'http.campaign'),
        email = spans.find((s: any) => s.name === 'email.delivery'),
        db = spans.find((s: any) => s.name === 'db.query');
      expect(root).toBeDefined();
      const failed = spans.find((s: any) => s.name === 'oauth.token' && s.status?.code === 2);
      expect(failed).toBeDefined();
      expect(failed.parentSpanId).toBe(root.spanId);
      expect(failed.kind).toBe(3);
      const [version, sender, ts, nonce, parent, signature] = signed!.split('.');
      expect([version, sender, parent]).toEqual([
        'v1',
        'trevra',
        '00-' + failed.traceId + '-' + failed.spanId + '-01'
      ]);
      expect(signature).toBe(
        createHmac('sha256', Buffer.from(key, 'hex'))
          .update(
            [version, sender, 'authward', 'POST', '/api/auth/oauth2/token', ts, nonce, parent].join(
              '\n'
            )
          )
          .digest('hex')
      );
      expect(JSON.stringify(received)).not.toContain(signature);
      expect(email.parentSpanId).toBe(root.spanId);
      expect(db.parentSpanId).toBe(email.spanId);
      expect(
        logs.some((l: any) => l.traceId === root.traceId && l.body.stringValue === 'request.failed')
      ).toBe(true);
      expect(metrics.some((m: any) => m.name === 'olaryn_operation_duration')).toBe(true);
      expect(metrics.some((m: any) => m.name === 'olaryn_operation_outcomes')).toBe(true);
      for (const name of [
        'olaryn_worker_heartbeat_timestamp',
        'olaryn_queue_checked_timestamp',
        'olaryn_queue_backlog',
        'olaryn_queue_oldest_age',
        'olaryn_worker_scheduler_healthy',
        'olaryn_worker_scheduler_checked_timestamp'
      ]) {
        expect(metrics.some((m: any) => m.name === name)).toBe(true);
      }
      expect(JSON.stringify(received)).not.toContain('synthetic-private');
      expect(JSON.stringify(received)).not.toContain('11111111111111111111111111111111');
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
      await t.shutdown();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => receiver.close(() => r()));
    }
  }, 15000);
});
