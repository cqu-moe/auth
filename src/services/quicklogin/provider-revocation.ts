import { createAuth } from "../../auth";
import type { Env } from "../../types";
import { revokeOAuthTokens } from "../oauth-tokens";
import { QuickloginOAuthError } from "./oauth-grants";

/** The Account DO outbox cleans up the provider rows after revoking its grant. */
export async function revokeProviderGrantFamily(
  env: Env,
  userId: string,
  clientId: string,
  grantId: string
): Promise<void> {
  if (
    !userId ||
    !clientId ||
    !grantId ||
    clientId !== env.QUICKLOGIN_CLIENT_ID
  ) {
    throw new QuickloginOAuthError("FORBIDDEN");
  }

  const request = new Request(`${env.BETTER_AUTH_URL}/api/v1/auth/oauth2/token`);
  const { adapter } = await createAuth(env, request).$context;
  await revokeOAuthTokens(adapter, { kind: "grant", userId, clientId, grantId });
}
