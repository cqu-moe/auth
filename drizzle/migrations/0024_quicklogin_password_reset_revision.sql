-- The Account DO applies this committed revision once, even if its RPC reply is lost.
ALTER TABLE user ADD COLUMN quickloginPasswordResetRevision INTEGER NOT NULL DEFAULT 0;
