-- The global clock orders concurrent requests. Only changes to a participant
-- invalidate its snapshot; no per-account clock needs to be allocated at login.
ALTER TABLE user ADD COLUMN authRevision INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER advance_auth_clock AFTER UPDATE OF authRevision ON user
WHEN NEW.authRevision > OLD.authRevision
BEGIN
  UPDATE auth_model_revision SET revision=NEW.authRevision WHERE id=1;
END;
