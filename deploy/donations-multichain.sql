CREATE TABLE IF NOT EXISTS donation_chain_config (
  chain TEXT PRIMARY KEY,
  wallet TEXT NOT NULL
);
UPDATE sync_state SET cursor = NULL, caught_up = 0, updated_at = NULL, error = NULL
WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM donation_chain_config WHERE chain = 'solana');
INSERT OR IGNORE INTO donation_chain_config (chain, wallet)
VALUES ('solana', 'DgJaATgLHHX9joG2mdwj2qthT4yxN49DXKCqBoKhFLDU');

CREATE TABLE IF NOT EXISTS donation_chain_state (
  chain TEXT PRIMARY KEY CHECK (chain IN ('bitcoin', 'ethereum')),
  wallet TEXT NOT NULL,
  cursor TEXT,
  generation TEXT,
  max_height INTEGER,
  scan_started_at INTEGER,
  caught_up INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  error TEXT,
  lease TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO donation_chain_state (chain, wallet) VALUES
  ('bitcoin', 'bc1qnlxrpsm4hrfhs2yjdrslq5y77upgjxggjljvau'),
  ('ethereum', '0x4309a1d51d717cb8914e6c8bf6de33608dd6015c');

CREATE TABLE IF NOT EXISTS chain_donations (
  chain TEXT NOT NULL CHECK (chain IN ('bitcoin', 'ethereum')),
  signature TEXT NOT NULL,
  transfer_index TEXT NOT NULL,
  sender TEXT,
  symbol TEXT NOT NULL CHECK (symbol IN ('BTC', 'USDC', 'EURC')),
  amount REAL NOT NULL CHECK (amount > 0),
  timestamp INTEGER NOT NULL,
  rate_hour TEXT NOT NULL,
  eur_micros INTEGER,
  generation TEXT NOT NULL,
  PRIMARY KEY (chain, signature, transfer_index)
);
CREATE INDEX IF NOT EXISTS chain_donations_recent ON chain_donations(timestamp DESC);
CREATE INDEX IF NOT EXISTS chain_donations_sender ON chain_donations(chain, sender);
CREATE TABLE IF NOT EXISTS chain_claims (
  chain TEXT NOT NULL CHECK (chain IN ('bitcoin', 'ethereum')),
  sender TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chain, sender)
);
CREATE TABLE IF NOT EXISTS donation_pricing_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  error TEXT
);
INSERT OR IGNORE INTO donation_pricing_state (id) VALUES (1);
