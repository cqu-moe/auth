import { useLocation, useNavigate } from "react-router-dom";
import { legacyLoginFlow } from "./legacy-login-flow";
import { withRedirectParam } from "./post-login-redirect";
import { beginCodeDelivery, type MayIssueCodes } from "./save-issued-codes";
import type { useAuthHandoff } from "./use-auth-handoff";
import { refreshLoginSession } from "./refresh-login-session";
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
    const deliver = beginCodeDelivery();
    const session = await refreshLoginSession();
    if (!handoff.canRetry()) return;
    if (data?.backupCodes?.length) {
      if (data.recoveryCodeOwnerId !== session.user.id || !await deliver(data)) return;
    }
    const destination = data?.next === "replace_factor" ? "/settings/security/two-factor"
      : getPostAuthNavigationDestination(session.user.emailVerified, redirect);
    handoff.go(destination);
  }
  return { finish };
}
