import { useLocation, useNavigate } from "react-router-dom";
import { legacyLoginFlow } from "./legacy-login-flow";
import { withRedirectParam } from "./post-login-redirect";
import { saveIssuedCodes } from "../lib/save-issued-codes";
import { refreshLoginSession } from "./refresh-login-session";
import { getPostAuthNavigationDestination } from "./login-routing";

export function useLoginCompletion(go: (destination: string) => void, redirect: string | null) {
  const navigate = useNavigate();
  const location = useLocation();
  async function finish(result: unknown) {
    const flow = legacyLoginFlow(result);
    if (flow) {
      navigate(withRedirectParam("/login", redirect), { replace: true, state: {
        legacyVerification: flow, email: location.state?.loginStep?.email,
      } });
      return;
    }
    const data = result as { next?: string; backupCodes?: string[] } | null;
    if (data?.backupCodes?.length) await saveIssuedCodes(data.backupCodes);
    const session = await refreshLoginSession();
    const destination = data?.next === "replace_factor" ? "/settings/security/two-factor"
      : getPostAuthNavigationDestination(session.user.emailVerified, redirect);
    go(destination);
  }
  return { finish };
}
