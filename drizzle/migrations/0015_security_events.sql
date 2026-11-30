ALTER TABLE auth_recovery_audit RENAME TO account_security_event;
ALTER TABLE account_security_event ADD COLUMN type TEXT NOT NULL DEFAULT 'admin_recovery';
ALTER TABLE account_security_event ADD COLUMN recipient TEXT;
ALTER TABLE account_security_event ADD COLUMN browserName TEXT;
ALTER TABLE account_security_event ADD COLUMN ip TEXT;
ALTER TABLE account_security_event ADD COLUMN detail TEXT;
CREATE INDEX security_events_by_owner ON account_security_event(targetId, createdAt DESC, id DESC);
CREATE INDEX security_events_expiry ON account_security_event(createdAt);
CREATE VIEW auth_recovery_audit AS
  SELECT id, actorId, targetId, outcome, createdAt FROM account_security_event WHERE type = 'admin_recovery';
