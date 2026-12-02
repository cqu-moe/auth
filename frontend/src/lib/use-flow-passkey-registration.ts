import { useLayoutEffect, useRef } from "react";
import { startRegistration, WebAuthnAbortService } from "@simplewebauthn/browser";
import { securityRequest } from "./security-request";

/** A registration or recovery page owns the browser prompt it opens. */
export function useFlowPasskeyRegistration(canContinue: () => boolean) {
  const promptOpen = useRef(false);
  useLayoutEffect(() => () => {
    if (promptOpen.current) WebAuthnAbortService.cancelCeremony();
  }, []);

  return async (flowId: string, name?: string) => {
    const optionsJSON = await securityRequest<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
      "passkey/generate-register-options?flowId=" + encodeURIComponent(flowId),
    );
    if (!canContinue()) return;
    promptOpen.current = true;
    let response;
    try {
      response = await startRegistration({ optionsJSON });
    } finally {
      promptOpen.current = false;
    }
    if (!canContinue()) return;
    return securityRequest("passkey/verify-registration", { flowId, response, name });
  };
}
