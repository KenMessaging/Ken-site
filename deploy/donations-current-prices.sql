CREATE TABLE IF NOT EXISTS current_rates (
  symbol TEXT PRIMARY KEY CHECK (symbol IN ('BTC', 'SOL', 'USDC', 'EURC')),
  eur REAL NOT NULL CHECK (eur > 0),
  quoted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
