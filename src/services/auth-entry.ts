import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { user } from "../db/schema";
import { isInvitationRequired } from "./entitlements";

export const AuthEntryBody = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email()),
});

const LoginMethod = z.enum(["password", "passkey", "totp"]);
export const AuthEntryData = z.object({
  next: z.enum(["login", "register"]),
  methods: z.array(LoginMethod).optional(),
  invitationRequired: z.boolean().optional(),
});

type CredentialRow = { hasPassword: number };
type PasskeyRow = { id: string };
type FactorRow = { verified: boolean };

/**
 * Email is the only input. It decides which form to show and never sends
 * mail, verifies a credential or creates a session.
 */
export async function resolveAuthEntry(db: D1Database, input: z.infer<typeof AuthEntryBody>) {
  const existing = await drizzle(db)
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, input.email))
    .limit(1);
  if (!existing.length) {
    return AuthEntryData.parse({
      next: "register",
      invitationRequired: await isInvitationRequired(db),
    });
  }

  const userId = existing[0]!.id;
  const [credentials, passkeys, factors] = await Promise.all([
    db.prepare("SELECT EXISTS(SELECT 1 FROM account WHERE userId = ? AND providerId = 'credential' AND password IS NOT NULL) AS hasPassword")
      .bind(userId).all<CredentialRow>(),
    db.prepare("SELECT id FROM passkey WHERE userId = ? LIMIT 1").bind(userId).all<PasskeyRow>(),
    db.prepare("SELECT verified FROM twoFactor WHERE userId = ? AND verified = 1 LIMIT 1").bind(userId).all<FactorRow>(),
  ]);
  const methods: z.infer<typeof LoginMethod>[] = [];
  // An unverified legacy account keeps its login methods: the sign-in itself
  // proves the original credential and then asks for the mailbox.
  if (credentials.results.some((row) => row.hasPassword)) methods.push("password");
  if (passkeys.results.length) methods.push("passkey");
  if (factors.results.length) methods.push("totp");
  return AuthEntryData.parse({ next: "login", methods });
}
