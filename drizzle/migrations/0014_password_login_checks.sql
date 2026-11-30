ALTER TABLE account ADD COLUMN passwordVersion INTEGER NOT NULL DEFAULT 0;
ALTER TABLE account ADD COLUMN passwordCleanAt INTEGER;
ALTER TABLE account ADD COLUMN passwordExposed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE verification ADD COLUMN passwordLoginProof TEXT;

CREATE TRIGGER invalidate_password_login_checks AFTER UPDATE OF password ON account
WHEN OLD.password IS NOT NEW.password
BEGIN
  UPDATE account SET passwordVersion = OLD.passwordVersion + 1, passwordCleanAt = NULL, passwordExposed = 0
  WHERE id = NEW.id;
END;
