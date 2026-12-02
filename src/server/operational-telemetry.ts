/** Explicit, content-free operational telemetry. Never capture outreach or identity data. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  ROOT_CONTEXT,
  trace,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  type Span,
  type SpanContext
} from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  TracerProvider,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler
} from '@opentelemetry/sdk-trace';
import { LoggerProvider, BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  AggregationType
} from '@opentelemetry/sdk-metrics';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import type { RequestHandler } from 'express';
import { signAuthwardTrace } from './trusted-trace.js';

const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 1, 2, 5, 10, 30, 60];
type Operation =
  | 'http.api'
  | 'http.auth'
  | 'http.campaign'
  | 'http.integration'
  | 'http.webhook'
  | 'oauth.token'
  | 'db.query'
  | 'worker.automation'
  | 'workflow.dispatch'
  | 'worker.playbook.run'
  | 'worker.enrichment.run'
  | 'worker.playbook'
  | 'worker.agent'
  | 'worker.campaign'
  | 'worker.campaign.plan'
  | 'worker.campaign.channel'
  | 'worker.outbound'
  | 'worker.enrichment'
  | 'worker.billing'
  | 'worker.deliverability'
  | 'email.delivery'
  | 'email.transactional'
  | 'integration.connect'
  | 'integration.sync';
type Outcome = 'ok' | 'error' | 'client_error' | 'aborted';
const bodies: Record<Outcome, string> = {
  ok: 'request.completed',
  error: 'request.failed',
  client_error: 'request.rejected',
  aborted: 'request.aborted'
};
export function localCollector(raw?: string): string | null {
  try {
    if (!raw) return null;
    const u = new URL(raw);
    return u.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) &&
      u.port &&
      !u.username &&
      !u.password &&
      u.pathname === '/' &&
      !u.search &&
      !u.hash
      ? u.origin
      : null;
  } catch {
    return null;
  }
}
export function classify(path: string): Operation | null {
  if (!path.startsWith('/api/')) return null;
  const prefix = (name: string) => path === '/api/' + name || path.startsWith('/api/' + name + '/');
  if (prefix('auth')) return 'http.auth';
  if (prefix('campaigns') || prefix('linkedin/campaigns')) return 'http.campaign';
  if (prefix('integrations')) return 'http.integration';
  if (prefix('webhooks')) return 'http.webhook';
  return 'http.api';
}
export function createOperationalTelemetry(base: string, ratio: number) {
  const instance = randomUUID().replaceAll('-', '');
  const resource = resourceFromAttributes({
    'service.name': 'trevra',
    'service.instance.id': instance
  });
  const options = {
    maxQueueSize: 1024,
    maxExportBatchSize: 128,
    scheduledDelayMillis: 1000,
    exportTimeoutMillis: 4000
  };
  const traces = new TracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({
          url: base + '/v1/traces',
          timeoutMillis: 3000,
          headers: {}
        }),
        ...options
      })
    ]
  });
  const logs = new LoggerProvider({
    resource,
    processors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({ url: base + '/v1/logs', timeoutMillis: 3000, headers: {} }),
        ...options
      })
    ]
  });
  const metrics = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({
          url: base + '/v1/metrics',
          timeoutMillis: 3000,
          headers: {}
        }),
        exportIntervalMillis: 30000,
        exportTimeoutMillis: 4000
      })
    ],
    views: [
      {
        instrumentName: 'olaryn_operation_duration',
        aggregation: {
          type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
          options: { boundaries: buckets }
        }
      }
    ]
  });
  const tracer = traces.getTracer('olaryn'),
    logger = logs.getLogger('olaryn'),
    meter = metrics.getMeter('olaryn');
  const duration = meter.createHistogram('olaryn_operation_duration', { unit: 's' });
  const outcomes = meter.createCounter('olaryn_operation_outcomes');
  const heartbeatGauge = meter.createGauge('olaryn_worker_heartbeat_timestamp', { unit: 's' });
  const queueChecked = meter.createGauge('olaryn_queue_checked_timestamp', { unit: 's' });
  const queueCount = meter.createGauge('olaryn_queue_backlog');
  const queueAge = meter.createGauge('olaryn_queue_oldest_age', { unit: 's' });
  const schedulerHealth = meter.createGauge('olaryn_worker_scheduler_healthy');
  const schedulerChecked = meter.createGauge('olaryn_worker_scheduler_checked_timestamp', {
    unit: 's'
  });
  function heartbeat() {
    try {
      heartbeatGauge.record(Date.now() / 1000, { service: 'trevra', instance, role: 'worker' });
    } catch {}
  }
  function enrichmentSnapshot(count: number, age: number) {
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isFinite(age) || age < 0) return;
    try {
      const attrs = { service: 'trevra', instance, role: 'enrichment' };
      queueCount.record(count, attrs);
      queueAge.record(age, attrs);
      queueChecked.record(Date.now() / 1000, attrs);
    } catch {}
  }
  function schedulerSnapshot(healthy: boolean) {
    try {
      const attrs = { service: 'trevra', instance, role: 'linkedin' };
      schedulerHealth.record(healthy ? 1 : 0, attrs);
      schedulerChecked.record(Date.now() / 1000, attrs);
    } catch {}
  }

  const active = new AsyncLocalStorage<Span>();
  function begin(name: Operation, kind: SpanKind, root = false, remote?: SpanContext) {
    const parent = root ? undefined : active.getStore();
    try {
      return tracer.startSpan(
        name,
        { kind },
        remote
          ? trace.setSpanContext(ROOT_CONTEXT, remote)
          : parent
            ? trace.setSpan(ROOT_CONTEXT, parent)
            : ROOT_CONTEXT
      );
    } catch {
      return undefined;
    }
  }
  function finish(
    name: Operation,
    start: number,
    span: Span | undefined,
    outcome: Outcome,
    emit: boolean
  ) {
    try {
      const attrs = { service: 'trevra', instance, operation: name };
      duration.record((performance.now() - start) / 1000, attrs);
      outcomes.add(1, { ...attrs, outcome });
      if (span) {
        if (outcome === 'error' || outcome === 'aborted')
          span.setStatus({ code: SpanStatusCode.ERROR });
        if (emit && span.spanContext().traceFlags & TraceFlags.SAMPLED)
          logger.emit({
            body: bodies[outcome],
            severityNumber:
              outcome === 'error' || outcome === 'aborted'
                ? 17
                : outcome === 'client_error'
                  ? 13
                  : 9,
            attributes: { 'olaryn.operation': name },
            context: trace.setSpan(ROOT_CONTEXT, span)
          });
      }
    } catch {
      /* telemetry cannot change operation results */
    } finally {
      try {
        span?.end();
      } catch {}
    }
  }
  async function observe<T>(name: Operation, work: () => Promise<T>, emit = false): Promise<T> {
    const start = performance.now(),
      span = begin(name, SpanKind.INTERNAL);
    let outcome: Outcome = 'error';
    try {
      const result = span ? await active.run(span, work) : await work();
      outcome = 'ok';
      return result;
    } finally {
      finish(name, start, span, outcome, emit);
    }
  }
  function activeContext(): SpanContext | undefined {
    const span = active.getStore();
    return span?.isRecording() ? span.spanContext() : undefined;
  }
  async function observeDispatch<T>(work: () => Promise<T>): Promise<T> {
    const start = performance.now(),
      span = begin('workflow.dispatch', SpanKind.PRODUCER);
    let outcome: Outcome = 'error';
    try {
      const result = span ? await active.run(span, work) : await work();
      outcome = 'ok';
      return result;
    } finally {
      finish('workflow.dispatch', start, span, outcome, false);
    }
  }
  async function observeConsumer<T>(
    name:
      | 'worker.playbook.run'
      | 'worker.enrichment.run'
      | 'worker.campaign.plan'
      | 'worker.campaign.channel',
    parent: SpanContext | undefined,
    work: () => Promise<T>,
    resultFailed?: (result: T) => boolean | Promise<boolean>
  ): Promise<T> {
    const start = performance.now(),
      span = begin(name, SpanKind.CONSUMER, true, parent);
    let outcome: Outcome = 'error';
    try {
      const result = span ? await active.run(span, work) : await work();
      outcome = 'ok';
      try {
        if (await resultFailed?.(result)) outcome = 'error';
      } catch {}
      return result;
    } finally {
      finish(name, start, span, outcome, true);
    }
  }
  async function authwardToken<T>(
    endpoint: string,
    issuer: string,
    work: (headers?: Record<string, string>) => Promise<T>
  ): Promise<T> {
    if (!active.getStore()) return work();
    const start = performance.now(),
      span = begin('oauth.token', SpanKind.CLIENT);
    let outcome: Outcome = 'error';
    try {
      const value = await work(
        span?.isRecording() ? signAuthwardTrace(endpoint, issuer, span.spanContext()) : undefined
      );
      outcome = 'ok';
      return value;
    } finally {
      finish('oauth.token', start, span, outcome, false);
    }
  }
  const middleware: RequestHandler = (req, res, next) => {
    const name = classify(req.path);
    if (!name) {
      next();
      return;
    }
    const start = performance.now(),
      span = begin(name, SpanKind.SERVER, true);
    let ended = false;
    const done = (aborted: boolean) => {
      if (ended) return;
      ended = true;
      finish(
        name,
        start,
        span,
        aborted
          ? 'aborted'
          : res.statusCode >= 500
            ? 'error'
            : res.statusCode >= 400
              ? 'client_error'
              : 'ok',
        true
      );
    };
    res.once('finish', () => done(false));
    res.once('close', () => done(!res.writableFinished));
    if (span) active.run(span, next);
    else next();
  };
  return {
    instance,
    middleware,
    observe,
    authwardToken,
    activeContext,
    observeDispatch,
    observeConsumer,
    heartbeat,
    enrichmentSnapshot,
    schedulerSnapshot,
    flush: () => Promise.all([metrics.forceFlush(), traces.forceFlush(), logs.forceFlush()]),
    shutdown: () => Promise.allSettled([metrics.shutdown(), traces.shutdown(), logs.shutdown()])
  };
}
let runtime: ReturnType<typeof createOperationalTelemetry> | null | undefined;
export function telemetry() {
  if (runtime === undefined) {
    runtime = null;
    const base = localCollector(process.env.OLARYN_OTLP_LOCAL_ENDPOINT);
    const ratio = Number(process.env.OLARYN_TRACE_SAMPLE_RATIO ?? '0.1');
    if (base && Number.isFinite(ratio) && ratio >= 0 && ratio <= 1)
      try {
        runtime = createOperationalTelemetry(base, ratio);
      } catch {
        console.warn('Operational telemetry unavailable');
      }
  }
  return runtime;
}
export function observe<T>(name: Operation, work: () => Promise<T>, emit = false): Promise<T> {
  return telemetry()?.observe(name, work, emit) ?? work();
}
export function observeAuthwardToken<T>(
  endpoint: string,
  issuer: string,
  work: (headers?: Record<string, string>) => Promise<T>
): Promise<T> {
  return telemetry()?.authwardToken(endpoint, issuer, work) ?? work();
}
export async function shutdownTelemetry() {
  if (runtime)
    await Promise.race([
      runtime.shutdown(),
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 4500);
        timer.unref();
      })
    ]);
}
