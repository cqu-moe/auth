import { z } from "zod";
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

type EntryRow = { hasPassword: number; hasPasskey: number; hasTotp: number };

/**
 * Email is the only input. It decides which form to show and never sends
 * mail, verifies a credential or creates a session.
 */
export async function resolveAuthEntry(db: D1Database, input: z.infer<typeof AuthEntryBody>) {
  const entry = await db.prepare(`
    SELECT
      EXISTS(SELECT 1 FROM account WHERE userId = u.id AND providerId = 'credential' AND password IS NOT NULL) AS hasPassword,
      EXISTS(SELECT 1 FROM passkey WHERE userId = u.id) AS hasPasskey,
      EXISTS(SELECT 1 FROM twoFactor WHERE userId = u.id AND verified = 1) AS hasTotp
    FROM user AS u WHERE u.email = ?
    LIMIT 1
  `).bind(input.email).first<EntryRow>();
  if (!entry) {
    return AuthEntryData.parse({
      next: "register",
      invitationRequired: await isInvitationRequired(db),
    });
  }

  const methods: z.infer<typeof LoginMethod>[] = [];
  // An unverified legacy account keeps its login methods: the sign-in itself
  // proves the original credential and then asks for the mailbox.
  if (entry.hasPassword) methods.push("password");
  if (entry.hasPasskey) methods.push("passkey");
  if (entry.hasTotp) methods.push("totp");
  return AuthEntryData.parse({ next: "login", methods });
}
