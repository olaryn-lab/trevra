-- Private diagnostic context; no business payload or public DTO changes.
CREATE TABLE IF NOT EXISTS playbook_run_diagnostics (
  run_id TEXT PRIMARY KEY REFERENCES playbook_runs(id) ON DELETE CASCADE,
  envelope TEXT NOT NULL CHECK (length(envelope) BETWEEN 1 AND 160)
);
CREATE TABLE IF NOT EXISTS enrichment_run_diagnostics (
  run_id TEXT PRIMARY KEY REFERENCES enrichment_runs(id) ON DELETE CASCADE,
  envelope TEXT NOT NULL CHECK (length(envelope) BETWEEN 1 AND 160)
);
