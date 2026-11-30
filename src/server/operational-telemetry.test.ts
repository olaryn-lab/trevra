import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it } from 'vitest';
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
    const app = express();
    app.use(t.middleware);
    app.get('/api/campaigns/:id', async (_req, res) => {
      await t.observe(
        'email.delivery',
        async () => t.observe('db.query', async () => 'synthetic-private-db'),
        true
      );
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
      await t.shutdown();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => receiver.close(() => r()));
    }
  }, 15000);
});
