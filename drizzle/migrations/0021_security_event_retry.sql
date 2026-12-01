ALTER TABLE account_security_event ADD COLUMN nextAttemptAt INTEGER NOT NULL DEFAULT 0;
CREATE INDEX security_event_retry_due ON account_security_event(nextAttemptAt,createdAt,id)
WHERE recipient IS NOT NULL;
