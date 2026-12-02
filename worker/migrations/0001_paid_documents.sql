CREATE TABLE checkout_intents (
  session_id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  object_key TEXT NOT NULL,
  price_id TEXT NOT NULL,
  success_token_hash TEXT NOT NULL,
  success_expires_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'failed', 'paid', 'revoked')),
  created_at INTEGER NOT NULL
);

CREATE TABLE purchases (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE REFERENCES checkout_intents(session_id),
  payment_intent_id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL,
  recovery_token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('paid', 'revoked')),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE email_outbox (
  purchase_id TEXT PRIMARY KEY REFERENCES purchases(id),
  encrypted_token TEXT,
  sent_at INTEGER,
  lease_until INTEGER
);

CREATE TABLE stripe_events (
  event_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

CREATE TABLE revoked_payments (
  payment_intent_id TEXT PRIMARY KEY,
  revoked_at INTEGER NOT NULL
);
