ALTER TABLE twoFactor ADD COLUMN backupCodesLastAttempt INTEGER NOT NULL DEFAULT 0;
CREATE INDEX pending_backup_code_migrations ON twoFactor(backupCodesLastAttempt, id)
  WHERE backupCodes <> '' AND backupCodes <> '[]';
