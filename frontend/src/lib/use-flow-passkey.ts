import { useLayoutEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { startAuthentication, startRegistration, WebAuthnAbortService, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { authClient } from "./auth-client";
import { securityRequest } from "./security-request";

/** A page owns its credential prompt. An already submitted verification belongs to the server. */
function usePasskeyPrompt(canContinue: () => boolean) {
  const { key } = useLocation();
  const pending = useRef<Promise<unknown> | null>(null);
  useLayoutEffect(() => () => {
    if (pending.current) WebAuthnAbortService.cancelCeremony();
    pending.current = null;
  }, [key]);

  return async function prompt<T>(start: () => Promise<T>) {
    if (!canContinue()) return;
    const request = start();
    pending.current = request;
    try {
      const credential = await request;
      if (pending.current === request && canContinue()) return credential;
    } finally {
      if (pending.current === request) pending.current = null;
    }
  };
}

export function useFlowPasskeyRegistration(canContinue: () => boolean) {
  const prompt = usePasskeyPrompt(canContinue);
  return async (flowId: string, name?: string) => {
    const optionsJSON = await securityRequest<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
      "passkey/generate-register-options?flowId=" + encodeURIComponent(flowId),
    );
    const response = await prompt(() => startRegistration({ optionsJSON }));
    if (!response) return;
    return securityRequest("passkey/verify-registration", { flowId, response, name });
  };
}

export function usePasskeyLogin(canContinue: () => boolean) {
  const prompt = usePasskeyPrompt(canContinue);
  return async (email?: string) => {
    const options = await authClient.$fetch<PublicKeyCredentialRequestOptionsJSON>("/passkey/generate-authenticate-options", {
      method: "GET", query: email ? { email } : undefined,
    });
    if (!options.data) return options;
    const optionsJSON = options.data;
    const response = await prompt(() => startAuthentication({ optionsJSON }));
    if (!response) return;
    const verified = await authClient.$fetch("/passkey/verify-authentication", { method: "POST", body: { response } });
    if (!verified.error) authClient.$store.notify("$listPasskeys");
    return verified;
  };
}
