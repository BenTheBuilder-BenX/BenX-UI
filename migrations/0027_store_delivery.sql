ALTER TABLE telegram_orders ADD COLUMN sent_parts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE telegram_orders ADD COLUMN last_attempt_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE telegram_orders ADD COLUMN notified_admins TEXT NOT NULL DEFAULT '[]';
ALTER TABLE telegram_updates ADD COLUMN last_attempt_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX telegram_orders_review ON telegram_orders(status, receipt_notified, last_attempt_at);
CREATE INDEX telegram_updates_retry ON telegram_updates(last_attempt_at, created_at) WHERE status!='done';
