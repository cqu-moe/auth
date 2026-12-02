import { useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { isExternalHttpTarget } from "./post-login-redirect";

/** Keep the submitting step locked until it leaves, and ignore late replies after Back. */
export function useAuthHandoff() {
  const navigate = useNavigate();
  const { key } = useLocation();
  const active = useRef<string | null>(key);
  useLayoutEffect(() => {
    active.current = key;
    return () => { active.current = null; };
  }, [key]);

  return {
    canRetry: () => active.current === key,
    go(destination: string, state?: unknown) {
      if (active.current !== key) return;
      active.current = null;
      if (isExternalHttpTarget(destination)) window.location.replace(destination);
      else navigate(destination, { replace: true, state });
    },
  };
}
