-- D1 runs this migration transactionally. The durable marker makes reapplying
-- this SQL harmless even after fresh sessions or grants have been issued.
CREATE TABLE IF NOT EXISTS auth_model_revision (
  id INTEGER PRIMARY KEY CHECK(id=1),
  revision INTEGER NOT NULL
);
INSERT OR IGNORE INTO auth_model_revision(id,revision) SELECT id,revision FROM auth_reset_revision;
DELETE FROM oauthAccessToken WHERE NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=2);
DELETE FROM oauthRefreshToken WHERE NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=2);
DELETE FROM session WHERE NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=2);
DELETE FROM verification WHERE NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=2)
  AND (identifier LIKE 'security-%' OR identifier LIKE '2fa-%' OR identifier LIKE 'trust-device-%'
    OR CASE WHEN json_valid(value) THEN json_extract(value,'$.type')='authorization_code' ELSE 0 END);
DELETE FROM twoFactor WHERE verified=0 AND NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=2);
UPDATE auth_model_revision SET revision=revision+1 WHERE id=1 AND NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=2);
INSERT OR IGNORE INTO auth_model_cutover(version,appliedAt) VALUES(2,strftime('%Y-%m-%dT%H:%M:%fZ','now'));

-- The previous Worker guards every native auth write with UPDATE on this
-- table. Reject that entire batch even if the old request began after cutover.
CREATE TRIGGER IF NOT EXISTS stop_legacy_auth_writes BEFORE UPDATE ON auth_reset_revision
WHEN EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=2)
BEGIN
  SELECT RAISE(ABORT,'Authentication model has changed');
END;
