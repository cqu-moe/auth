import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { authClient } from "../auth-client";

/** Better Auth's client action doesn't forward a query when fetching options. */
export async function signInWithEmailPasskey(email: string) {
  const options = await authClient.$fetch<PublicKeyCredentialRequestOptionsJSON>("/passkey/generate-authenticate-options", {
    method: "GET", query: { email },
  });
  if (!options.data) return options;
  const response = await startAuthentication({ optionsJSON: options.data });
  return authClient.$fetch("/passkey/verify-authentication", { method: "POST", body: { response } });
}
