import { useLocation, useNavigate } from "react-router-dom";
import { legacyLoginFlow } from "./legacy-login-flow";
import { withRedirectParam } from "./post-login-redirect";
import { beginCodeDelivery, type MayIssueCodes } from "./save-issued-codes";
import type { useAuthHandoff } from "./use-auth-handoff";
import { refreshLoginSession } from "./refresh-login-session";
import { authClient } from "./auth-client";
import { getPostAuthNavigationDestination } from "./login-routing";

export function useLoginCompletion(handoff: ReturnType<typeof useAuthHandoff>, redirect: string | null) {
  const navigate = useNavigate();
  const location = useLocation();
  async function finish(result: unknown) {
    const flow = legacyLoginFlow(result);
    if (flow) {
      if (!handoff.canRetry()) return;
      navigate(withRedirectParam("/login", redirect), { replace: true, state: {
        legacyVerification: flow, email: location.state?.loginStep?.email,
      } });
      return;
    }
    const data = result as (MayIssueCodes & { next?: string }) | null;
    let session;
    if (data?.backupCodes?.length) {
      if (!await beginCodeDelivery("login")(data)) return;
      session = authClient.$store.atoms.session.get().data;
      if (!session || session.user.id !== data.recoveryCodeOwnerId) return;
    } else {
      if (!handoff.canRetry()) return;
      session = await refreshLoginSession();
      if (!session) throw new Error("无法确认登录状态");
    }
    const destination = data?.next === "replace_factor" ? "/settings/security/two-factor"
      : getPostAuthNavigationDestination(session.user.emailVerified, redirect);
    handoff.go(destination);
  }
  return { finish };
}
