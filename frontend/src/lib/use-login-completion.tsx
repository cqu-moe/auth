import { useLocation } from "react-router-dom";
import { legacyLoginFlow } from "./legacy-login-flow";
import { withRedirectParam } from "./post-login-redirect";
import { beginCodeDelivery, type MayIssueCodes } from "./save-issued-codes";
import type { useAuthHandoff } from "./use-auth-handoff";
import { refreshLoginSession } from "./refresh-login-session";
import { authClient } from "./auth-client";
import { getPostAuthNavigationDestination, requiresLoginChallenge } from "./login-routing";

export function useLoginCompletion(handoff: ReturnType<typeof useAuthHandoff>, redirect: string | null, onChallenge?: () => void) {
  const location = useLocation();
  async function finish(result: unknown, deliver: ReturnType<typeof beginCodeDelivery>) {
    const flow = legacyLoginFlow(result);
    if (flow || requiresLoginChallenge(result)) {
      // A challenge can clear the previous account's cookie without issuing a session.
      if (authClient.$store.atoms.session.get().data) authClient.$store.notify("$sessionSignal");
      if (flow) {
        handoff.go(withRedirectParam("/login", redirect), {
          legacyVerification: flow, email: location.state?.loginStep?.email,
        });
      } else onChallenge?.();
      return;
    }
    const data = result as (MayIssueCodes & { next?: string }) | null;
    let session;
    if (data?.backupCodes?.length) {
      if (!await deliver(data)) return;
      session = authClient.$store.atoms.session.get().data;
      if (!session || session.user.id !== data.recoveryCodeOwnerId) return;
    } else {
      session = await refreshLoginSession();
      if (!session) throw new Error("无法确认登录状态");
    }
    const destination = data?.next === "replace_factor" ? "/settings/security/two-factor"
      : getPostAuthNavigationDestination(session.user.emailVerified, redirect);
    handoff.go(destination);
  }
  return function beginLogin() {
    const deliver = beginCodeDelivery("login");
    return (result: unknown) => finish(result, deliver);
  };
}
