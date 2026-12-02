/**
 * Central account security contract (issue #123).
 *
 * Each entry describes one HTTP operation as the specification's endpoint
 * table defines it. `document.ts` writes these into the base OpenAPI document,
 * and `auth.ts` prefers them over the Better Auth plugin-generated schemas
 * during the merge. New business operations wrap success in `{data}` and
 * report failures as RFC 9457 Problem Details with a stable `code`; Better Auth
 * native operations keep their client-readable success and `APIError` bodies.
 */
export interface SecurityModelOperation {
  method: "GET" | "POST" | "DELETE";
  path: string;
  summary: string;
  /** Request body JSON schema; omitted when the operation has no body. */
  request?: Record<string, unknown>;
  /** Successful JSON response schema. */
  success: Record<string, unknown>;
  /** Stable error codes by HTTP status. */
  errors: Record<string, string[]>;
  /** Query parameters documented in addition to path parameters. */
  parameters?: Array<Record<string, unknown>>;
  /** Response headers set on success. */
  headers?: Record<string, Record<string, unknown>>;
  /** Vendor extension: the runtime gate in front of this operation. */
  auth: "public" | "browser-flow-proof" | "passkey-enrollment" | "session-or-challenge" | "session" | "session+sudo" | "session+passkey-sudo" | "admin-session";
  /** Better Auth native endpoint (not a custom plugin route). */
  native?: boolean;
}

type Schema = Record<string, unknown>;

const isoDateTime: Schema = { type: "string", format: "date-time" };
const nonEmptyString: Schema = { type: "string", minLength: 1 };
const writeOnlyPassword: Schema = { type: "string", writeOnly: true };
const newPassword: Schema = { ...writeOnlyPassword, minLength: 15 };
const issuedRecoveryCodes = {
  backupCodes: { type: "array", writeOnly: true, items: { type: "string", minLength: 1 } },
  recoveryCodeOwnerId: nonEmptyString,
};

/** Public mail-sending entry points keep the existing human verification header. */
const turnstileParameter: Record<string, unknown> = {
  name: "x-turnstile-token", in: "header", required: true,
  description: "Cloudflare Turnstile token for this action",
  schema: { type: "string", minLength: 1, maxLength: 2048 },
};

const returnTargetParameter = {
  name: "x-auth-return-to", in: "header", required: false,
  description: "Percent-encoded post-login destination for the browser that owns a mailbox verification flow",
  schema: { type: "string", maxLength: 8192 },
};

function object(
  properties: Record<string, Schema>,
  required: string[] = Object.keys(properties)
) {
  return { type: "object", additionalProperties: false, required, properties };
}

function withOptionalRecoveryCodes(base: ReturnType<typeof object>) {
  return [base, object({ ...base.properties, ...issuedRecoveryCodes }, [...base.required, ...Object.keys(issuedRecoveryCodes)])];
}

function envelope(data: Schema) {
  return object({ data });
}

const nativeAuthError = (code: string) => ({
  type: "object",
  required: ["code", "message"],
  properties: { code: { type: "string", const: code }, message: { type: "string" } },
});

export function collectErrorCodes(schema: unknown): string[] {
  if (!schema || typeof schema !== "object") return [];
  const branch = schema as { anyOf?: unknown[]; allOf?: unknown[]; properties?: { code?: { const?: string; enum?: string[] } } };
  if (branch.anyOf) return branch.anyOf.flatMap(collectErrorCodes);
  if (branch.allOf) return branch.allOf.flatMap(collectErrorCodes);
  const code = branch.properties?.code;
  return code?.enum ?? (code?.const ? [code.const] : []);
}

export function securityModelProblemSchema(codes: string[]) {
  return object({
    type: { type: "string", const: "about:blank" },
    title: { type: "string" }, status: { type: "integer" }, detail: { type: "string" },
    code: { type: "string", enum: [...new Set(codes)] }, message: { type: "string" },
  }, ["type", "title", "status", "detail", "code"]);
}

function dataOperation(
  input: Omit<SecurityModelOperation, "success"> & { data: Schema }
): SecurityModelOperation {
  const { data, ...rest } = input;
  return { ...rest, success: envelope(data) };
}

const deviceSummary = object({
  id: nonEmptyString, current: { type: "boolean" }, createdAt: isoDateTime,
  updatedAt: isoDateTime, lastActiveAt: isoDateTime,
  browserName: { type: "string" }, ip: { type: ["string", "null"] },
});

const flowStages = [
  "awaiting_email", "awaiting_old_email", "awaiting_new_email", "email_verified",
  "ready_to_commit", "bind_passkey", "complete_login",
] as const;
const flowPurpose = ["registration", "change_email", "passkey_recovery", "legacy_login"] as const;

const flowState = object({
  flowId: nonEmptyString,
  purpose: { type: "string", enum: [...flowPurpose] },
  stage: { type: "string", enum: [...flowStages] },
  expiresAt: isoDateTime,
  // Registration only: lets the original browser restore its registration page.
  email: { type: "string", format: "email" },
  // Whether this waiting stage has a live message of its own.
  emailSent: { type: "boolean" },
  // change_email only: the target whose ownership still has to be proven.
  targetEmail: { type: "string", format: "email" },
  resendAt: isoDateTime,
}, ["flowId", "purpose", "stage", "expiresAt"]);

const securityAction = [
  "change_email", "manage_factors", "manage_devices", "view_activity",
  "change_password", "delete_password", "set_password", "manage_recovery_codes",
] as const;

const securityEvent = object({
  id: nonEmptyString,
  type: { type: "string", enum: [
    "admin_recovery", "password_reset", "password_added", "password_changed",
    "password_removed", "passkey_added", "passkey_changed", "passkey_removed",
    "totp_added", "totp_changed", "totp_removed", "recovery_codes_generated",
    "recovery_code_used", "passkey_recovered", "email_changed", "new_browser",
  ] },
  occurredAt: isoDateTime,
  actorId: { type: ["string", "null"] },
  targetId: nonEmptyString,
  detail: { type: ["string", "null"] },
  label: nonEmptyString,
  browserName: { type: ["string", "null"] },
  ip: { type: ["string", "null"] },
}, ["id", "type", "occurredAt", "targetId", "label"]);

const browserFlowErrors = {
  "400": ["FLOW_EXPIRED", "INVALID_CODE"],
  "403": ["ORIGINAL_BROWSER_REQUIRED", "PASSKEY_RECOVERY_UNAVAILABLE"],
  "401": ["INVALID_TWO_FACTOR_COOKIE"],
};

const sudoErrors = {
  "401": ["UNAUTHORIZED", "SESSION_REQUIRED"],
  "403": ["SUDO_REQUIRED"],
  "409": ["LAST_STRONG_FACTOR", "CONFIRM_PASSWORD_ONLY"],
};

const sessionUser = object({
  redirect: { type: "boolean", enum: [false] },
  token: { type: ["string", "null"] },
  user: { $ref: "#/components/schemas/AuthUser" },
}, ["redirect", "token", "user"]);
const legacyMailboxStep = object({
  ...flowState.properties, emailVerificationRequired: { type: "boolean", const: true },
}, [...flowState.required, "emailVerificationRequired"]);
const factorLogin = object({
  user: { $ref: "#/components/schemas/AuthUser" }, token: { type: "string" },
});
const sessionWithUser = object({
  session: { $ref: "#/components/schemas/AuthSession" },
  user: { $ref: "#/components/schemas/AuthUser" },
});
const webAuthnAssertion = {
  type: "object",
  required: ["id", "rawId", "response", "type"],
  properties: {
    id: nonEmptyString,
    rawId: { type: "string" },
    type: { type: "string", const: "public-key" },
    response: { type: "object", additionalProperties: true },
  },
};

export const SECURITY_MODEL_OPERATIONS: readonly SecurityModelOperation[] = [
  // ---------------------------------------------------------------------
  // New business endpoints ({data} + Problem Details)
  // ---------------------------------------------------------------------
  dataOperation({
    method: "POST", path: "/api/v1/auth/entry", auth: "public",
    summary: "Resolve an email to the registration or login form",
    request: object({ email: { type: "string", format: "email" } }),
    data: object({
      next: { type: "string", enum: ["login", "register"] },
      methods: { type: "array", items: { type: "string", enum: ["password", "passkey", "totp"] } },
      invitationRequired: { type: "boolean" },
    }, ["next"]),
    errors: { "400": ["INVALID_EMAIL"] },
  }),
  dataOperation({
    method: "POST", path: "/api/v1/auth/registration/requests", auth: "public",
    summary: "Create a registration application bound to the requesting browser",
    parameters: [returnTargetParameter],
    request: object({
      email: { type: "string", format: "email" },
      invitationCode: { type: "string", pattern: "^[A-Z0-9]{8}$" },
    }, ["email"]),
    data: flowState,
    errors: {
      "400": ["INVITATION_REQUIRED", "INVALID_INVITATION", "FLOW_EXPIRED"],
      "403": ["ORIGINAL_BROWSER_REQUIRED"],
      "429": ["EMAIL_RATE_LIMITED"],
    },
  }),
  dataOperation({
    method: "GET", path: "/api/v1/auth/entry/resume", auth: "browser-flow-proof",
    summary: "Restore the original browser's registration or second-factor step from an old bookmark",
    parameters: [{ in: "query", name: "from", required: true, schema: { type: "string", enum: ["register", "two-factor"] } }],
    data: { oneOf: [
      object({ next: { const: "login" } }),
      object({ next: { const: "registration" }, flowId: nonEmptyString }),
      object({ next: { const: "two-factor" }, methods: { type: "array", items: { type: "string", enum: ["totp", "passkey"] } } }),
    ] }, errors: { "400": ["VALIDATION_ERROR"] },
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  }),
  dataOperation({
    method: "GET", path: "/api/v1/auth/flows/{flowId}", auth: "browser-flow-proof",
    summary: "Read the status of an account flow owned by this browser",
    data: flowState,
    errors: browserFlowErrors,
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  }),
  dataOperation({
    method: "POST", path: "/api/v1/auth/flows/{flowId}/resend", auth: "browser-flow-proof",
    summary: "Resend the pending email proof of an account flow",
    parameters: [turnstileParameter],
    data: flowState,
    errors: browserFlowErrors,
  }),
  dataOperation({
    method: "POST", path: "/api/v1/auth/flows/{flowId}/complete-login", auth: "browser-flow-proof",
    summary: "Complete a legacy login after the registered mailbox has been verified",
    data: { anyOf: withOptionalRecoveryCodes(object({
      status: { type: "boolean" },
      next: { type: "string", enum: ["session", "password_reset_required", "replace_factor"] },
      reason: { type: "string", enum: ["short", "exposed"] }, retryAfter: { type: "integer" },
    }, ["status", "next"])) },
    errors: browserFlowErrors,
  }),
  dataOperation({
    method: "POST", path: "/api/v1/auth/email-proofs/preview", auth: "public",
    summary: "Preview an email proof link without consuming it",
    request: object({ token: { type: "string", maxLength: 128 } }),
    data: object({
      purpose: { type: "string", enum: [...flowPurpose] },
      stage: { type: "string", enum: [...flowStages] },
      canConfirm: { type: "boolean" },
      targetEmail: { type: "string", format: "email" },
    }, ["purpose", "stage", "canConfirm"]),
    errors: { "400": ["FLOW_EXPIRED"] },
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  }),
  dataOperation({
    method: "POST", path: "/api/v1/auth/email-proofs/confirm", auth: "public",
    summary: "Confirm an email proof with a link token or an 8-character code",
    request: {
      oneOf: [
        object({ token: { type: "string", maxLength: 128 } }),
        object({ flowId: nonEmptyString, code: { type: "string", minLength: 8, maxLength: 8, pattern: "^[A-Z0-9]{8}$" } }),
      ],
    },
    data: object({
      // change_email: awaiting_old_email -> awaiting_new_email -> ready_to_commit.
      // Every other purpose ends at email_verified.
      stage: { type: "string", enum: ["awaiting_new_email", "ready_to_commit", "email_verified"] },
      continueAt: { type: "string", enum: ["original_browser"] },
      flowId: nonEmptyString,
      returnTo: { type: "string", description: "Validated navigation target returned only to the initiating browser" },
    }, ["stage", "continueAt"]),
    errors: { "400": ["FLOW_EXPIRED", "INVALID_CODE"], "403": ["ORIGINAL_BROWSER_REQUIRED"] },
  }),
  {
    method: "POST", path: "/api/v1/auth/password-reset/open", auth: "public",
    summary: "Bind a password reset link to the browser that opened the email",
    request: object({ token: nonEmptyString }),
    success: object({ status: { type: "boolean" }, requestId: nonEmptyString, expiresAt: isoDateTime }),
    errors: {
      "400": ["EMAIL_NOT_VERIFIED", "PASSWORD_NOT_SET"],
      "401": ["INVALID_TOKEN"],
    },
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  },
  dataOperation({
    method: "POST", path: "/api/v1/auth/passkey-recovery/requests", auth: "public",
    summary: "Start Passkey-only account recovery for a verified mailbox",
    parameters: [returnTargetParameter, turnstileParameter],
    request: object({ email: { type: "string", format: "email" } }),
    data: flowState,
    errors: { "403": ["PASSKEY_RECOVERY_UNAVAILABLE"], "503": ["EMAIL_DELIVERY_FAILED"] },
  }),
  dataOperation({
    method: "POST", path: "/api/v1/auth/passkey-recovery/authorize", auth: "browser-flow-proof",
    summary: "Spend one recovery code to authorize a replacement Passkey enrollment",
    request: object({ flowId: nonEmptyString, recoveryCode: { type: "string", writeOnly: true, minLength: 1, maxLength: 128 } }),
    data: flowState,
    errors: {
      "400": ["FLOW_EXPIRED"],
      "401": ["INVALID_BACKUP_CODE"],
      "403": ["PASSKEY_RECOVERY_UNAVAILABLE"],
    },
  }),
  dataOperation({
    method: "GET", path: "/api/v1/auth/security/overview", auth: "session+sudo",
    summary: "Summarize the account's login methods for the security overview",
    data: object({
      email: { type: "string", format: "email" },
      sudoMethod: { type: ["string", "null"], enum: ["password", "passkey", "recovery-code", null] },
      recoveryCodesRemaining: { type: "integer", minimum: 0 },
      hasPassword: { type: "boolean" },
      passkeyCount: { type: "integer", minimum: 0 },
      totpEnabled: { type: "boolean" },
      allowedActions: { type: "array", items: { type: "string", enum: [...securityAction] } },
      disabledReasons: { type: "object", additionalProperties: { type: "string" } },
    }),
    errors: sudoErrors,
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  }),
  {
    method: "GET", path: "/api/v1/auth/security/events", auth: "session+sudo",
    summary: "List the caller's own security audit events, newest first",
    parameters: [
      { name: "cursor", in: "query", required: false, schema: { type: "string", maxLength: 128 } },
      { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100, default: 30 } },
    ],
    success: object({
      data: { type: "array", items: securityEvent },
      nextCursor: { type: ["string", "null"] },
    }),
    errors: { ...sudoErrors, "400": ["INVALID_CURSOR"] },
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  },
  dataOperation({
    method: "DELETE", path: "/api/v1/auth/security/password", auth: "session+passkey-sudo",
    summary: "Remove the password while a usable Passkey remains",
    request: object({ confirm: { type: "boolean", const: true } }),
    data: object({ status: { type: "boolean" } }),
    errors: {
      "401": ["UNAUTHORIZED", "SESSION_REQUIRED"],
      "403": ["SUDO_REQUIRED", "PASSKEY_AUTH_REQUIRED"],
      "409": ["PASSWORD_REMOVAL_FORBIDDEN"],
    },
  }),
  dataOperation({
    method: "POST", path: "/api/v1/auth/security/email-changes", auth: "session+sudo",
    summary: "Start a login-email change from the current session and sudo",
    request: object({ newEmail: { type: "string", format: "email" } }),
    data: flowState,
    errors: { ...sudoErrors, "409": ["EMAIL_UNAVAILABLE"] },
  }),
  dataOperation({
    method: "POST", path: "/api/v1/auth/security/email-changes/{flowId}/commit", auth: "session+sudo",
    summary: "Commit the verified email change in the original browser and session",
    data: object({ status: { type: "boolean" } }),
    errors: { ...sudoErrors, "409": ["EMAIL_PROOF_REQUIRED", "AUTH_STATE_CHANGED"] },
  }),

  // ---------------------------------------------------------------------
  // Better Auth native operations adjusted by the specification
  // ---------------------------------------------------------------------
  {
    method: "POST", path: "/api/v1/auth/admin/create-user", auth: "admin-session", native: true,
    summary: "Create an account, checking any supplied initial password against the password policy",
    request: object({
      email: { type: "string", format: "email" },
      name: { type: "string" },
      password: newPassword,
      role: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
      data: { type: "object", additionalProperties: true },
    }, ["email", "name"]),
    success: object({ user: { $ref: "#/components/schemas/AuthUser" } }),
    errors: {
      "400": ["PASSWORD_TOO_SHORT", "PASSWORD_TOO_LONG", "PASSWORD_COMPROMISED", "INVALID_EMAIL",
        "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", "INVALID_ROLE_TYPE", "YOU_ARE_NOT_ALLOWED_TO_SET_NON_EXISTENT_VALUE"],
      "403": ["STRONG_AUTH_REQUIRED", "RECENT_AUTH_REQUIRED", "YOU_ARE_NOT_ALLOWED_TO_CREATE_USERS",
        "YOU_ARE_NOT_ALLOWED_TO_CHANGE_USERS_ROLE", "YOU_ARE_NOT_ALLOWED_TO_BAN_USERS"],
      "409": ["ADMIN_STRONG_FACTOR_REQUIRED"],
      "503": ["PASSWORD_CHECK_UNAVAILABLE"],
    },
  },
  {
    method: "POST", path: "/api/v1/auth/sign-up/email", auth: "browser-flow-proof", native: true,
    summary: "Create the account from a verified registration flow and sign in",
    request: object({
      name: nonEmptyString,
      email: { type: "string", format: "email" },
      password: newPassword,
      flowId: nonEmptyString,
      invitationCode: { type: "string", pattern: "^[A-Z0-9]{8}$" },
    }, ["name", "email", "password", "flowId"]),
    success: object({ token: { type: ["string", "null"], enum: [null] }, user: { $ref: "#/components/schemas/AuthUser" } }),
    errors: {
      "400": ["PASSWORD_TOO_SHORT", "PASSWORD_TOO_LONG", "PASSWORD_COMPROMISED", "FLOW_EXPIRED"],
      "403": ["ORIGINAL_BROWSER_REQUIRED"],
      "409": ["EMAIL_UNAVAILABLE", "INVITATION_REQUIRED", "INVALID_INVITATION"],
      "422": ["USER_ALREADY_EXISTS"],
      "503": ["PASSWORD_CHECK_UNAVAILABLE"],
    },
  },
  {
    method: "POST", path: "/api/v1/auth/sign-in/email", auth: "public", native: true,
    summary: "Sign in with a password; a second step may be required",
    parameters: [returnTargetParameter],
    request: object({
      email: { type: "string", format: "email" },
      password: writeOnlyPassword,
      callbackURL: { type: "string" },
      rememberMe: { type: "boolean" },
    }, ["email", "password"]),
    success: {
      anyOf: [
        ...withOptionalRecoveryCodes(sessionUser),
        legacyMailboxStep,
        object({
          twoFactorRedirect: { type: "boolean", const: true },
          twoFactorMethods: { type: "array", minItems: 1, items: { type: "string", enum: ["totp", "passkey"] } },
          ...Object.fromEntries(Object.entries(sessionUser.properties).filter(([key]) => key !== "user")),
        }, ["twoFactorRedirect", "twoFactorMethods"]),
      ],
    },
    errors: {
      "401": ["INVALID_EMAIL_OR_PASSWORD"],
      "403": ["PASSWORD_RESET_REQUIRED", "EMAIL_NOT_VERIFIED"],
      "429": ["PASSWORD_RATE_LIMITED"],
      "503": ["PASSWORD_CHECK_UNAVAILABLE"],
    },
  },
  {
    method: "GET", path: "/api/v1/auth/passkey/generate-authenticate-options", auth: "public", native: true,
    summary: "Start a Passkey sign-in or the Passkey second step",
    parameters: [
      { name: "email", in: "query", required: false, schema: { type: "string", format: "email" } },
    ],
    success: { $ref: "#/components/schemas/AuthPasskeyAuthenticationOptions" },
    errors: { "401": ["INVALID_TWO_FACTOR_COOKIE"] },
  },
  {
    method: "POST", path: "/api/v1/auth/passkey/verify-authentication", auth: "public", native: true,
    summary: "Finish a Passkey sign-in or second step with a WebAuthn assertion",
    parameters: [returnTargetParameter],
    request: object({ response: webAuthnAssertion }),
    success: {
      anyOf: [
        ...withOptionalRecoveryCodes(sessionWithUser),
        legacyMailboxStep,
      ],
    },
    errors: {
      "400": ["PASSKEY_VERIFICATION_FAILED"],
      "401": ["INVALID_TWO_FACTOR_COOKIE"],
      "403": ["EMAIL_NOT_VERIFIED", "PASSKEY_NOT_ALLOWED"],
    },
  },
  {
    method: "GET", path: "/api/v1/auth/passkey/generate-register-options", auth: "passkey-enrollment", native: true,
    summary: "Start a Passkey enrollment in the session, registration, or recovery context",
    parameters: [
      { name: "flowId", in: "query", required: false, schema: nonEmptyString },
    ],
    success: { $ref: "#/components/schemas/AuthPasskeyRegistrationOptions" },
    errors: {
      "400": ["FLOW_EXPIRED"],
      "401": ["UNAUTHORIZED", "SESSION_REQUIRED"],
      "403": ["SUDO_REQUIRED", "PASSKEY_RECOVERY_UNAVAILABLE"],
    },
  },
  {
    method: "POST", path: "/api/v1/auth/passkey/verify-registration", auth: "passkey-enrollment", native: true,
    summary: "Finish a Passkey enrollment bound to the session, registration, or recovery context",
    request: object({
      response: webAuthnAssertion,
      name: { type: "string", maxLength: 100 },
      flowId: nonEmptyString,
    }, ["response"]),
    success: {
      anyOf: [
        ...withOptionalRecoveryCodes(object({
          id: nonEmptyString, name: { type: "string" }, userId: nonEmptyString,
          credentialID: { type: "string" },
          sessionRotated: { type: "boolean" },
        }, ["id", "name", "userId", "credentialID"])),
        object({ verified: { type: "boolean" }, user: { $ref: "#/components/schemas/AuthUser" }, ...issuedRecoveryCodes }),
        object({ status: { type: "boolean" }, next: { type: "string", enum: ["sign_in_with_new_passkey"] } }),
      ],
    },
    errors: {
      "400": ["PASSKEY_VERIFICATION_FAILED", "FLOW_EXPIRED"],
      "401": ["UNAUTHORIZED", "SESSION_REQUIRED"],
      "403": ["SUDO_REQUIRED", "PASSKEY_RECOVERY_UNAVAILABLE"],
    },
  },
  {
    method: "POST", path: "/api/v1/auth/request-password-reset", auth: "public", native: true,
    summary: "Request a password reset email for an existing password",
    request: object({
      email: { type: "string", format: "email" },
      redirectTo: { type: "string" },
    }, ["email"]),
    success: object({
      status: { type: "boolean" },
      message: { type: "string" },
      retryAfter: { type: "integer", minimum: 1 },
    }, ["status", "message"]),
    // Turnstile 403/503 variants are attached by addTurnstileContract and
    // re-merged in auth.ts; only the business codes live here.
    errors: {
      "400": ["RESET_PASSWORD_DISABLED"],
      "429": ["PASSWORD_RESET_RATE_LIMITED"],
      "503": ["EMAIL_DELIVERY_FAILED"],
    },
  },
  {
    method: "POST", path: "/api/v1/auth/reset-password", auth: "public", native: true,
    summary: "Write a new password with an explicit link token or its form reference and this browser's authorization",
    parameters: [
      { name: "token", in: "query", required: false, schema: { type: "string" } },
      { name: "x-auth-reset-request", in: "header", required: false, description: "Reference returned by password-reset/open. Required when no link token is sent.", schema: { type: "string" } },
    ],
    request: object({
      newPassword,
      token: { type: "string" },
    }, ["newPassword"]),
    success: object({ status: { type: "boolean" } }),
    errors: {
      "400": ["PASSWORD_TOO_SHORT", "PASSWORD_TOO_LONG", "PASSWORD_COMPROMISED", "EMAIL_NOT_VERIFIED", "PASSWORD_NOT_SET"],
      "401": ["INVALID_TOKEN", "PASSWORD_RESET_OPEN_REQUIRED"],
      "503": ["PASSWORD_CHECK_UNAVAILABLE"],
    },
  },
  {
    method: "GET", path: "/api/v1/auth/security/status", auth: "session", native: true,
    summary: "Read the personal sudo gate without exposing security details",
    parameters: [
      { name: "purpose", in: "query", required: false, schema: { type: "string", enum: ["password", "email", "mfa", "sudo", "admin"] } },
    ],
    success: object({
      expiresAt: { type: ["string", "null"], format: "date-time" },
      methods: { type: "array", items: { type: "string", enum: ["password", "passkey", "totp"] } },
      strong: { type: "boolean" },
      verified: { type: "boolean" },
    }),
    errors: { "401": ["UNAUTHORIZED", "SESSION_REQUIRED"] },
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  },
  {
    method: "POST", path: "/api/v1/auth/security/challenge", auth: "session", native: true,
    summary: "Start personal sudo or another security purpose with the current password",
    request: object({
      password: writeOnlyPassword,
      purpose: { type: "string", enum: ["password", "email", "mfa", "sudo", "admin"] },
    }),
    success: {
      oneOf: [
        object({ verified: { type: "boolean", const: true } }),
        object({ verified: { type: "boolean", const: false }, challenge: nonEmptyString }),
      ],
    },
    errors: {
      "401": ["INVALID_PASSWORD", "SESSION_REQUIRED"],
      "403": ["PASSWORD_RESET_REQUIRED", "MFA_SETUP_REQUIRED"],
      "429": ["PASSWORD_RATE_LIMITED"],
      "503": ["PASSWORD_CHECK_UNAVAILABLE"],
    },
  },
  {
    method: "POST", path: "/api/v1/auth/security/complete", auth: "session", native: true,
    summary: "Finish a security challenge with TOTP or a recovery code",
    request: object({
      challenge: nonEmptyString,
      method: { type: "string", enum: ["totp", "backup-code"] },
      code: { type: "string", writeOnly: true, minLength: 1, maxLength: 128 },
    }),
    success: object({ verified: { type: "boolean" } }),
    errors: { "401": ["INVALID_CODE", "INVALID_BACKUP_CODE"], "503": ["PASSWORD_CHECK_UNAVAILABLE"] },
  },
  {
    method: "POST", path: "/api/v1/auth/security/passkey/options", auth: "session", native: true,
    summary: "Start a Passkey step-up for a security purpose",
    request: object({ purpose: { type: "string", enum: ["password", "email", "mfa", "sudo", "admin"] } }),
    success: object({
      challengeId: nonEmptyString,
      options: { $ref: "#/components/schemas/AuthPasskeyAuthenticationOptions" },
    }),
    errors: { "400": ["PASSKEY_NOT_REGISTERED"], "401": ["UNAUTHORIZED", "SESSION_REQUIRED"] },
  },
  {
    method: "POST", path: "/api/v1/auth/security/passkey/complete", auth: "session", native: true,
    summary: "Finish a Passkey step-up for a security purpose",
    request: object({ challengeId: nonEmptyString, response: { type: "object", additionalProperties: true } }),
    success: object({ verified: { type: "boolean" } }),
    errors: { "401": ["PASSKEY_VERIFICATION_FAILED", "SESSION_REQUIRED"], "403": ["PASSKEY_NOT_ALLOWED"] },
  },
  {
    method: "POST", path: "/api/v1/auth/change-password", auth: "session+sudo", native: true,
    summary: "Set or change the password inside personal sudo",
    request: object({
      newPassword,
      currentPassword: writeOnlyPassword,
      revokeOtherSessions: { type: "boolean" },
    }, ["newPassword"]),
    success: object({
      status: { type: "boolean" },
      user: { $ref: "#/components/schemas/AuthUser" },
      token: { type: ["string", "null"], writeOnly: true },
    }, ["status"]),
    errors: {
      "400": ["PASSWORD_TOO_SHORT", "PASSWORD_COMPROMISED", "PASSWORD_TOO_LONG"],
      "401": ["UNAUTHORIZED", "SESSION_REQUIRED"],
      "403": ["SUDO_REQUIRED", "PASSKEY_AUTH_REQUIRED"],
      "503": ["PASSWORD_CHECK_UNAVAILABLE"],
    },
  },
  {
    method: "POST", path: "/api/v1/auth/security/passkey/change-password", auth: "session+passkey-sudo", native: true,
    summary: "Set the first password or change the existing one with Passkey sudo",
    request: object({ newPassword }, ["newPassword"]),
    success: object({
      status: { type: "boolean" },
      user: { $ref: "#/components/schemas/AuthUser" },
      token: { type: ["string", "null"], writeOnly: true },
    }, ["status"]),
    errors: {
      "400": ["PASSWORD_TOO_SHORT", "PASSWORD_COMPROMISED", "PASSWORD_TOO_LONG"],
      "401": ["UNAUTHORIZED", "SESSION_REQUIRED"],
      "403": ["SUDO_REQUIRED", "PASSKEY_AUTH_REQUIRED"],
      "503": ["PASSWORD_CHECK_UNAVAILABLE"],
    },
  },
  {
    method: "GET", path: "/api/v1/auth/passkey/list-user-passkeys", auth: "session+sudo", native: true,
    summary: "List the caller's Passkeys for management",
    success: { type: "array", items: { allOf: [
      { $ref: "#/components/schemas/AuthPasskey" },
      { type: "object", required: ["allowedActions", "deleteDisabledReason"], properties: {
        allowedActions: { type: "array", items: { type: "string", enum: ["rename", "delete"] } },
        deleteDisabledReason: { type: ["string", "null"] },
      } },
    ] } },
    errors: sudoErrors,
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  },
  {
    method: "POST", path: "/api/v1/auth/passkey/update-passkey", auth: "session+sudo", native: true,
    summary: "Rename a Passkey",
    request: object({ id: nonEmptyString, name: { type: "string", minLength: 1, maxLength: 100 } }),
    success: object({ passkey: { $ref: "#/components/schemas/AuthPasskey" } }),
    errors: { ...sudoErrors, "404": ["FACTOR_NOT_FOUND"] },
  },
  {
    method: "POST", path: "/api/v1/auth/passkey/delete-passkey", auth: "session+sudo", native: true,
    summary: "Remove a Passkey after re-checking the remaining login methods",
    request: object({ id: nonEmptyString, confirm: { type: "boolean" } }, ["id"]),
    success: object({ status: { type: "boolean" }, sessionRotated: { type: "boolean" } }),
    errors: { ...sudoErrors, "404": ["FACTOR_NOT_FOUND"] },
  },
  {
    method: "POST", path: "/api/v1/auth/two-factor/enable", auth: "session+sudo", native: true,
    summary: "Create a pending TOTP enrollment inside sudo",
    request: object({ method: { type: "string", const: "totp" }, password: writeOnlyPassword }, []),
    success: object({
      method: { type: "string", const: "totp" },
      enrollmentId: nonEmptyString,
      totpURI: { type: "string", format: "uri", writeOnly: true },
    }),
    errors: sudoErrors,
  },
  {
    method: "POST", path: "/api/v1/auth/two-factor/verify-totp", auth: "session-or-challenge", native: true,
    summary: "Verify a TOTP code as the login second step or to finish an enrollment",
    parameters: [returnTargetParameter],
    request: object({
      code: { type: "string", writeOnly: true, minLength: 6, maxLength: 6 },
      trustDevice: { type: "boolean" },
      enrollmentId: nonEmptyString,
    }, ["code"]),
    success: {
      anyOf: [
        legacyMailboxStep, ...withOptionalRecoveryCodes(factorLogin),
        object({ status: { type: "boolean" } }),
        object({ status: { type: "boolean" }, ...issuedRecoveryCodes, sessionRotated: { type: "boolean" } }),
      ],
    },
    errors: {
      "401": ["INVALID_CODE", "INVALID_TWO_FACTOR_COOKIE"],
      "403": ["SUDO_REQUIRED", "EMAIL_NOT_VERIFIED"],
    },
  },
  {
    method: "POST", path: "/api/v1/auth/two-factor/disable", auth: "session+sudo", native: true,
    summary: "Disable TOTP after re-checking the remaining login methods",
    request: object({ confirm: { type: "boolean" }, password: writeOnlyPassword }, []),
    success: object({ status: { type: "boolean" }, sessionRotated: { type: "boolean" } }),
    errors: sudoErrors,
  },
  {
    method: "POST", path: "/api/v1/auth/two-factor/verify-backup-code", auth: "session-or-challenge", native: true,
    summary: "Sign in or step up with a one-time recovery code",
    parameters: [returnTargetParameter],
    request: object({
      code: { type: "string", writeOnly: true, minLength: 1, maxLength: 128 },
      disableSession: { type: "boolean" },
      trustDevice: { type: "boolean" },
    }, ["code"]),
    success: {
      anyOf: [
        legacyMailboxStep,
        object({ user: { $ref: "#/components/schemas/AuthUser" } }),
        ...withOptionalRecoveryCodes(object({
          user: { $ref: "#/components/schemas/AuthUser" },
          token: { type: "string", writeOnly: true },
          next: { type: "string", enum: ["replace_factor"] },
        })),
      ],
    },
    errors: { "401": ["INVALID_BACKUP_CODE", "INVALID_TWO_FACTOR_COOKIE"] },
  },
  ...[
    "/api/v1/auth/two-factor/generate-backup-codes",
    "/api/v1/auth/security/passkey/two-factor/generate-backup-codes",
  ].map<SecurityModelOperation>(path => ({
    method: "POST", path, auth: "session+sudo", native: true,
    summary: "Regenerate the whole recovery-code group; codes appear only in this response",
    request: object({ password: writeOnlyPassword }, []),
    success: object({ status: { type: "boolean" }, ...issuedRecoveryCodes }),
    errors: { ...sudoErrors, "409": ["STRONG_FACTOR_REQUIRED"] },
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  })),
  {
    method: "GET", path: "/api/v1/auth/list-sessions", auth: "session+sudo", native: true,
    summary: "List the caller's devices for management",
    success: {
      type: "array",
      items: deviceSummary,
    },
    errors: sudoErrors,
    headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
  },
  {
    method: "POST", path: "/api/v1/auth/revoke-session", auth: "session+sudo", native: true,
    summary: "Revoke one device by its management reference",
    request: object({ sessionId: { type: "string", minLength: 1, maxLength: 128 } }),
    success: object({ status: { type: "boolean" } }),
    errors: { ...sudoErrors, "404": ["SESSION_NOT_FOUND"] },
  },
  {
    method: "POST", path: "/api/v1/auth/revoke-other-sessions", auth: "session+sudo", native: true,
    summary: "Revoke every other device and its OAuth refresh grants",
    success: object({ status: { type: "boolean" } }),
    errors: sudoErrors,
  },
  {
    method: "POST", path: "/api/v1/auth/revoke-sessions", auth: "session+sudo", native: true,
    summary: "Revoke every device and its OAuth refresh grants",
    success: object({ status: { type: "boolean" } }),
    errors: sudoErrors,
  },
];

/** Accepts both runtime `:param` and OpenAPI `{param}` path spellings. */
export function securityModelOperation(method: string, path: string) {
  const normalized = path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
  return SECURITY_MODEL_OPERATIONS.find(
    (operation) => operation.method === method && operation.path === normalized
  );
}

const AUTH_GATE_DESCRIPTION: Record<SecurityModelOperation["auth"], string> = {
  "admin-session": "Requires a strongly authenticated administrator with permission to perform the operation. Specifying a role also requires recent admin authentication and role assignment permission.",
  "public": "Public. Origin checks, Turnstile and rate limits still apply where documented.",
  "browser-flow-proof": "Requires the signed flow cookie bound to the browser that started the flow. Email links grant only their confirmation action.",
  "passkey-enrollment": "Requires personal sudo or the initiating browser’s verified registration or authorized Passkey recovery flow.",
  "session-or-challenge": "Requires a pending password login challenge or an authenticated session. TOTP enrollment additionally requires its sudo-bound enrollment identifier.",
  "session": "Requires an ordinary session cookie.",
  "session+sudo": "Requires an ordinary session cookie and a personal sudo proof bound to that session that is still valid (15 minutes after verification). Returns 403 SUDO_REQUIRED otherwise.",
  "session+passkey-sudo": "Requires an ordinary session cookie and a personal sudo proof obtained with a user-verified Passkey. Returns 403 SUDO_REQUIRED otherwise.",
};

export function securityModelExtensions(operation: SecurityModelOperation) {
  return {
    "x-auth-gate": operation.auth,
    description: AUTH_GATE_DESCRIPTION[operation.auth],
  };
}

/**
 * Error responses keyed by status. New business endpoints report RFC 9457
 * Problem Details and retain `message` for Better Auth compatible clients.
 * Native Better Auth endpoints keep their existing `{code, message}` body.
 */
export function securityModelErrorResponses(operation: SecurityModelOperation) {
  const responses: Record<string, unknown> = {};
  for (const [status, codes] of Object.entries(operation.errors)) {
    const contentType = operation.native ? "application/json" : "application/problem+json";
    responses[status] = {
      description: `Policy error: ${codes.join(", ")}`,
      headers: { "Cache-Control": { schema: { type: "string", const: "no-store" } } },
      content: {
        [contentType]: {
          schema: operation.native
            ? { anyOf: codes.map((code) => nativeAuthError(code)) }
            : securityModelProblemSchema(codes),
        },
      },
    };
  }
  return responses;
}

/**
 * Component schemas referenced by the security model. The WebAuthn option
 * objects follow the W3C WebAuthn Level 3 `PublicKeyCredentialCreationOptionsJSON`
 * and `PublicKeyCredentialRequestOptionsJSON` shapes produced by
 * @simplewebauthn/server, which Better Auth's passkey plugin returns verbatim.
 */
export const SECURITY_MODEL_SCHEMAS: Record<string, Schema> = {
  AuthError: {
    type: "object",
    required: ["message"],
    properties: {
      code: { type: "string" },
      message: { type: "string" },
    },
  },
  AuthPasskeyAuthenticationOptions: {
    type: "object",
    required: ["challenge", "rpId", "timeout", "userVerification"],
    properties: {
      challenge: nonEmptyString,
      rpId: nonEmptyString,
      timeout: { type: "integer" },
      allowCredentials: {
        type: "array",
        items: object({
          id: nonEmptyString,
          type: { type: "string", const: "public-key" },
          transports: { type: "array", items: { type: "string" } },
        }, ["id", "type"]),
      },
      userVerification: { type: "string", enum: ["required", "preferred", "discouraged"] },
      extensions: { type: "object", additionalProperties: true },
    },
  },
  AuthPasskeyRegistrationOptions: {
    type: "object",
    required: ["challenge", "rp", "user", "pubKeyCredParams", "timeout", "excludeCredentials", "authenticatorSelection"],
    properties: {
      challenge: nonEmptyString,
      rp: object({ name: { type: "string" }, id: nonEmptyString }),
      user: object({ id: nonEmptyString, name: { type: "string" }, displayName: { type: "string" } }),
      pubKeyCredParams: {
        type: "array",
        items: object({ type: { type: "string" }, alg: { type: "integer" } }),
      },
      timeout: { type: "integer" },
      excludeCredentials: {
        type: "array",
        items: object({
          id: nonEmptyString,
          type: { type: "string", const: "public-key" },
          transports: { type: "array", items: { type: "string" } },
        }, ["id", "type"]),
      },
      authenticatorSelection: {
        type: "object",
        required: ["userVerification", "residentKey"],
        properties: {
          authenticatorAttachment: { type: "string", enum: ["platform", "cross-platform"] },
          requireResidentKey: { type: "boolean" },
          residentKey: { type: "string", enum: ["required", "preferred", "discouraged"] },
          userVerification: { type: "string", enum: ["required", "preferred", "discouraged"] },
        },
      },
      attestation: { type: "string", enum: ["none", "indirect", "direct", "enterprise"] },
      extensions: { type: "object", additionalProperties: true },
    },
  },
};
