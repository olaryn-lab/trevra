-- Bounded correlation for a long-lived managed campaign activation.
CREATE TABLE IF NOT EXISTS linkedin_campaign_diagnostics (
  campaign_id TEXT PRIMARY KEY REFERENCES linkedin_campaigns(id) ON DELETE CASCADE,
  envelope TEXT NOT NULL CHECK (length(envelope) BETWEEN 1 AND 160),
  expires_at TIMESTAMPTZ NOT NULL,
  plan_remaining INTEGER NOT NULL CHECK (plan_remaining BETWEEN 0 AND 4),
  channel_remaining INTEGER NOT NULL CHECK (channel_remaining BETWEEN 0 AND 12)
);
