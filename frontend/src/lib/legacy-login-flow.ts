/** The server's answer once an old account proved its original credentials. */
export type LegacyLoginFlow = { emailVerificationRequired: true; flowId: string; stage: string; expiresAt: string; resendAt?: string; emailSent?: boolean };

/** Returns the mailbox step when the sign-in response asks for it. */
export function legacyLoginFlow(data: unknown): LegacyLoginFlow | null {
  if (typeof data !== "object" || data === null) return null;
  const value = data as Record<string, unknown>;
  if (value.emailVerificationRequired !== true || typeof value.flowId !== "string" || typeof value.stage !== "string") return null;
  return {
    emailVerificationRequired: true,
    flowId: value.flowId,
    stage: value.stage,
    expiresAt: typeof value.expiresAt === "string" ? value.expiresAt : "",
    ...(typeof value.resendAt === "string" ? { resendAt: value.resendAt } : {}),
    ...(typeof value.emailSent === "boolean" ? { emailSent: value.emailSent } : {}),
  };
}
