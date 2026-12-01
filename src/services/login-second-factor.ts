import type { GenericEndpointContext } from "better-auth";

export type SecondFactor = "totp" | "passkey";

type FactorContext = Pick<GenericEndpointContext, "context">;

/** Which second factors this account can present during sign-in. */
export async function secondFactorMethods(ctx: FactorContext, userId: string): Promise<SecondFactor[]> {
  const [factor, passkeys] = await Promise.all([
    ctx.context.adapter.findOne<{ verified: boolean }>({
      model: "twoFactor",
      where: [{ field: "userId", value: userId }],
    }),
    ctx.context.adapter.findMany<{ id: string }>({
      model: "passkey",
      where: [{ field: "userId", value: userId }],
    }),
  ]);
  return [...(factor?.verified ? ["totp" as const] : []), ...(passkeys.length ? ["passkey" as const] : [])];
}

/**
 * Issues the native two-factor challenge for a password sign-in whose first
 * factor already passed. TOTP, backup codes and Passkey all consume this one
 * record; the legacy-email flow uses it so a legacy account sees the same
 * second step as any other.
 */
export async function issueSecondFactorChallenge(ctx: GenericEndpointContext, userId: string) {
  const cookie = ctx.context.createAuthCookie("two_factor", { maxAge: 600 });
  const identifier = `2fa-${crypto.randomUUID()}`;
  const expiresAt = new Date(Date.now() + 600_000);
  await ctx.context.internalAdapter.createVerificationValue({ value: userId, identifier, expiresAt });
  await ctx.context.internalAdapter.createVerificationValue({
    value: "0",
    identifier: `2fa-attempts-${identifier}`,
    expiresAt,
  });
  await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
  return identifier;
}
