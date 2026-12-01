CREATE TABLE account_recovery_code (
  id TEXT PRIMARY KEY NOT NULL,
  userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  salt TEXT NOT NULL,
  digest TEXT NOT NULL
);
CREATE INDEX recovery_code_owner ON account_recovery_code(userId);
CREATE TABLE recovery_code_delivery (
  userId TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('legacy', 'new_passkey'))
);
