ALTER TABLE users
  ADD COLUMN IF NOT EXISTS circle_user_id TEXT,
  ADD COLUMN IF NOT EXISTS wallet_address TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_circle_user_id
  ON users(circle_user_id)
  WHERE circle_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_wallet_address
  ON users(wallet_address)
  WHERE wallet_address IS NOT NULL;
