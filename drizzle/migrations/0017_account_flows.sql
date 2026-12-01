CREATE TABLE account_flow (
  id TEXT PRIMARY KEY, purpose TEXT NOT NULL, stage TEXT NOT NULL, browserHash TEXT NOT NULL,
  email TEXT NOT NULL, targetEmail TEXT, userId TEXT REFERENCES user(id) ON DELETE CASCADE,
  sessionId TEXT, invitation TEXT, loginProof TEXT, expiresAt INTEGER NOT NULL
);
CREATE INDEX account_flow_user ON account_flow(userId,purpose);
CREATE INDEX account_flow_email ON account_flow(email,purpose);
CREATE INDEX account_flow_expiry ON account_flow(expiresAt);
CREATE TABLE account_email_proof (
  tokenHash TEXT PRIMARY KEY, flowId TEXT NOT NULL REFERENCES account_flow(id) ON DELETE CASCADE,
  stage TEXT NOT NULL, purpose TEXT NOT NULL, recipient TEXT NOT NULL, codeHash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, issuedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL
);
CREATE INDEX account_proof_flow ON account_email_proof(flowId,stage,issuedAt);
CREATE TABLE account_email_cooldown (
  recipient TEXT NOT NULL, purpose TEXT NOT NULL, reservation TEXT NOT NULL, resendAt INTEGER NOT NULL,
  PRIMARY KEY(recipient,purpose)
);
CREATE INDEX account_email_cooldown_expiry ON account_email_cooldown(resendAt);
