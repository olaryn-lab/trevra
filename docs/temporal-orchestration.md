# Temporal orchestration

Trevra supports two durable orchestration modes without changing playbook definitions or agent APIs.

## PostgreSQL mode

```env
TREVRA_ORCHESTRATOR=postgres
```

The standalone worker claims persisted steps through PostgreSQL leases. This is the default self-hosted mode and requires no additional service.

## Temporal mode

```env
TREVRA_ORCHESTRATOR=temporal
TEMPORAL_ADDRESS=<frontend-address>
TEMPORAL_NAMESPACE=<namespace>
TEMPORAL_TASK_QUEUE=trevra-playbooks
TEMPORAL_TLS=true
TEMPORAL_API_KEY=<optional-cloud-api-key>
```

The API starts or signals a Temporal workflow. A separate Trevra worker hosts the activity implementation. Run it independently from the API:

```bash
npm run start:worker
```

Approval steps wait on a workflow signal. Skill and action state remains persisted in PostgreSQL, so Trevra’s ledger and browser APIs do not depend on Temporal visibility retention.

For local development, start Temporal’s development server profile and select Temporal mode:

```bash
TREVRA_ORCHESTRATOR=temporal \
docker compose --profile temporal --env-file .env.dev -f compose.dev.yml up --build
```

## Hosted process separation

Terraform provisions two Cloud Run services from the same image:

- `trevra`: public API and application;
- `trevra-worker`: internal-only, always-on worker with idle CPU disabled.

The worker command is `node dist-server/worker/index.js`. It owns Temporal polling, PostgreSQL fallback workflows, standing automation, and commercial projection updates.

## Optional operational trace handoff

Both PostgreSQL polling and Temporal's advancePlaybook activity recover the
same signed diagnostic context from the authoritative playbook run. Migration
170 creates private per-run sidecar tables for playbooks and enrichment.
Enable local OTLP and mount a distinct 32-byte OpenBao diagnostic key (64
lowercase hexadecimal characters) into the API and worker processes; configure
`OLARYN_RUN_TRACE_KEY_FILE` to point to that protected file. No Temporal
workflow inputs, retry policies, task queues or signal contracts change.

Only new sampled admissions get a signed context. It is bound to the run
kind, workspace and run ID, and expires after 24 hours. Enrichment duplicate
approvals and retried attempts keep the original context; diagnostic lookup
checks the current attempt. Missing/invalid context produces independent
execution spans; a failed optional diagnostic write is rolled back to a
savepoint. Run deletion cascades to the sidecar. Signed context is never
included in public run projections, workflow payloads or telemetry
attributes. Each background execution is recorded separately as
`worker.playbook.run` or `worker.enrichment.run`, distinct from the existing
sweep-level operations. Synchronous playbook steps retain their existing
request context. Campaign planner and external worker propagation are
separate follow-up work.
