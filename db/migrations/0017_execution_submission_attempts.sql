-- COSTRA Phase 6.10: durable execution submission-attempt foundation.
-- This migration records intent and submission state only. It does not alter
-- the current execution flow or allocate nonces.

ALTER TABLE execution_requests
  ADD CONSTRAINT execution_requests_identity_unique
  UNIQUE (id, user_id, task_id);

CREATE TABLE execution_submission_attempts (
  id                   UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  execution_request_id UUID NOT NULL,
  user_id              UUID NOT NULL,
  task_id              UUID NOT NULL,
  chain_id             BIGINT NOT NULL CHECK (chain_id = 5042002),
  token_address        TEXT NOT NULL CHECK (token_address ~ '^0x[0-9a-fA-F]{40}$'),
  sender_address       TEXT NOT NULL CHECK (sender_address ~ '^0x[0-9a-fA-F]{40}$'),
  destination_address  TEXT NOT NULL CHECK (destination_address ~ '^0x[0-9a-fA-F]{40}$'),
  amount_base_units    NUMERIC(78, 0) NOT NULL CHECK (amount_base_units > 0),
  reserved_amount      NUMERIC(18, 6) NOT NULL CHECK (reserved_amount > 0),
  nonce                BIGINT CHECK (nonce IS NULL OR nonce >= 0),
  intent_hash          TEXT NOT NULL CHECK (intent_hash ~ '^0x[0-9a-fA-F]{64}$'),
  tx_hash              TEXT CHECK (tx_hash IS NULL OR tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
  status               TEXT NOT NULL DEFAULT 'prepared'
                       CHECK (status IN (
                         'prepared', 'broadcast_unknown', 'submitted', 'pending',
                         'confirmed', 'reverted', 'failed', 'manual_review'
                       )),
  last_error           TEXT CHECK (last_error IS NULL OR length(last_error) <= 4000),
  recovery_metadata    JSONB,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  broadcast_at         TIMESTAMPTZ,
  resolved_at          TIMESTAMPTZ,
  FOREIGN KEY (execution_request_id, user_id, task_id)
    REFERENCES execution_requests(id, user_id, task_id) ON DELETE CASCADE,
  CHECK (resolved_at IS NULL OR status IN ('confirmed', 'reverted', 'failed')),
  UNIQUE (execution_request_id),
  UNIQUE (intent_hash)
);

CREATE UNIQUE INDEX execution_submission_attempts_tx_hash_unique
  ON execution_submission_attempts(tx_hash)
  WHERE tx_hash IS NOT NULL;

CREATE UNIQUE INDEX execution_submission_attempts_sender_nonce_unique
  ON execution_submission_attempts(chain_id, sender_address, nonce)
  WHERE nonce IS NOT NULL;

CREATE INDEX idx_execution_submission_attempts_user
  ON execution_submission_attempts(user_id, created_at DESC);

CREATE INDEX idx_execution_submission_attempts_task
  ON execution_submission_attempts(task_id, created_at DESC);

CREATE INDEX idx_execution_submission_attempts_recoverable
  ON execution_submission_attempts(status, created_at ASC)
  WHERE status IN ('prepared', 'broadcast_unknown', 'submitted', 'pending');

CREATE TRIGGER trg_execution_submission_attempts_updated
  BEFORE UPDATE ON execution_submission_attempts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
