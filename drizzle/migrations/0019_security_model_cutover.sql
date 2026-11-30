-- D1 runs this migration transactionally. The durable marker makes reapplying
-- this SQL harmless even after fresh sessions or grants have been issued.
CREATE TABLE IF NOT EXISTS auth_model_cutover(version INTEGER PRIMARY KEY, appliedAt TEXT NOT NULL);
DELETE FROM oauthAccessToken WHERE NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=1);
DELETE FROM oauthRefreshToken WHERE NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=1);
DELETE FROM session WHERE NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=1);
DELETE FROM verification WHERE NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=1)
  AND (identifier LIKE 'security-%' OR identifier LIKE '2fa-%' OR identifier LIKE 'trust-device-%'
    OR CASE WHEN json_valid(value) THEN json_extract(value,'$.type')='authorization_code' ELSE 0 END);
DELETE FROM twoFactor WHERE verified=0 AND NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=1);
UPDATE auth_reset_revision SET revision=revision+1 WHERE id=1 AND NOT EXISTS(SELECT 1 FROM auth_model_cutover WHERE version=1);
INSERT OR IGNORE INTO auth_model_cutover(version,appliedAt) VALUES(1,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
