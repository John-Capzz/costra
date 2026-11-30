ALTER TABLE users
  ALTER COLUMN email DROP NOT NULL;

CREATE TABLE wallet_auth_nonces (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  wallet_address TEXT NOT NULL,
  nonce        TEXT NOT NULL UNIQUE,
  message      TEXT NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_wallet_auth_nonces_active
  ON wallet_auth_nonces(nonce, expires_at)
  WHERE used_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wallet_address_unique
  ON users(wallet_address)
  WHERE wallet_address IS NOT NULL;
