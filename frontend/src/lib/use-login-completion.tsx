import { saveIssuedCodes } from "../components/RecoveryCodeDelivery";
import { refreshLoginSession } from "./refresh-login-session";
import { getPostAuthNavigationDestination } from "./login-routing";

export function useLoginCompletion(go: (destination: string) => void, redirect: string | null) {
  async function finish(result: unknown) {
    const data = result as { next?: string; backupCodes?: string[] } | null;
    if (data?.backupCodes?.length) await saveIssuedCodes(data.backupCodes);
    const session = await refreshLoginSession();
    const destination = data?.next === "replace_factor" ? "/settings/security/two-factor"
      : getPostAuthNavigationDestination(session.user.emailVerified, redirect);
    go(destination);
  }
  return { finish };
}
