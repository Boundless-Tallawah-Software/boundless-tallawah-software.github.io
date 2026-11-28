ALTER TABLE purchases ADD COLUMN updated_at INTEGER;
ALTER TABLE purchases ADD COLUMN refunded_at INTEGER;

UPDATE purchases SET updated_at = created_at WHERE updated_at IS NULL;

CREATE TABLE refunded_payments (
  payment_intent_id TEXT PRIMARY KEY,
  refunded_at INTEGER NOT NULL
);
