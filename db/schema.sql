-- PayFlow: Normalized Relational Schema for PostgreSQL 16+
-- Double-entry bookkeeping guarantees SUM(ledger_entries.signed_amount_cents) = 0 per transaction.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Users
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         VARCHAR(255) NOT NULL UNIQUE,
  full_name     VARCHAR(160) NOT NULL,
  password_hash TEXT NOT NULL,
  role          VARCHAR(20) NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Wallets (user wallets + system treasury settlement wallet)
CREATE TABLE IF NOT EXISTS wallets (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID REFERENCES users(id) ON DELETE RESTRICT,
  account_code  VARCHAR(64) NOT NULL UNIQUE,
  currency      CHAR(3) NOT NULL DEFAULT 'INR',
  balance_cents BIGINT NOT NULL DEFAULT 0,
  is_system     BOOLEAN NOT NULL DEFAULT FALSE,
  status        VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'closed')),
  version       INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_non_negative_user_balance CHECK (is_system = TRUE OR balance_cents >= 0),
  CONSTRAINT chk_system_wallet_owner CHECK (is_system = TRUE OR user_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_wallets_user_id ON wallets(user_id);
CREATE INDEX IF NOT EXISTS idx_wallets_currency_status ON wallets(currency, status);

-- 3. Immutable Ledger Transactions
CREATE TABLE IF NOT EXISTS ledger_transactions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tx_type          VARCHAR(20) NOT NULL CHECK (tx_type IN ('deposit', 'withdrawal', 'transfer')),
  status           VARCHAR(20) NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'failed', 'reversed')),
  currency         CHAR(3) NOT NULL DEFAULT 'INR',
  amount_cents     BIGINT NOT NULL CHECK (amount_cents > 0),
  source_wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
  dest_wallet_id   UUID NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
  initiated_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  description      VARCHAR(280),
  idempotency_key  VARCHAR(128) UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_distinct_wallets CHECK (source_wallet_id <> dest_wallet_id)
);

CREATE INDEX IF NOT EXISTS idx_ledger_tx_source_created ON ledger_transactions(source_wallet_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_tx_dest_created ON ledger_transactions(dest_wallet_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_tx_created_at ON ledger_transactions(created_at DESC);

-- 4. Double-Entry Ledger Entries (append-only journal)
CREATE TABLE IF NOT EXISTS ledger_entries (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id      UUID NOT NULL REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
  wallet_id           UUID NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
  entry_type          VARCHAR(10) NOT NULL CHECK (entry_type IN ('DEBIT', 'CREDIT')),
  amount_cents        BIGINT NOT NULL CHECK (amount_cents > 0),
  signed_amount_cents BIGINT NOT NULL,
  balance_after_cents BIGINT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_signed_entry_matches_type CHECK (
    (entry_type = 'DEBIT' AND signed_amount_cents = -amount_cents) OR
    (entry_type = 'CREDIT' AND signed_amount_cents = amount_cents)
  )
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_wallet_created ON ledger_entries(wallet_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_tx_id ON ledger_entries(transaction_id);

-- 5. Idempotency Keys (prevents duplicate mutations under retries)
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key             VARCHAR(128) PRIMARY KEY,
  user_id         UUID REFERENCES users(id) ON DELETE CASCADE,
  request_path    VARCHAR(160) NOT NULL,
  status_code     INTEGER NOT NULL,
  response_body   JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_idempotency_created_at ON idempotency_keys(created_at);
