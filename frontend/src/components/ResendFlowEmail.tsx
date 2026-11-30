import { useEffect, useState } from "react";
import { Button } from "@cqu-moe/ui";
import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import { useTurnstile } from "../lib/use-turnstile";
import TurnstileVerification from "./TurnstileVerification";

export default function ResendFlowEmail({ flowId, resendAt }: { flowId: string; resendAt?: string }) {
  const verification = useTurnstile("email-verification");
  const [next, setNext] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const seconds = Math.max(0, Math.ceil((Math.max(Date.parse(resendAt ?? "") || 0, next) - now) / 1000));
  useEffect(() => {
    if (!seconds) return;
    const timer = window.setTimeout(() => setNow(Date.now()), 1000);
    return () => window.clearTimeout(timer);
  }, [seconds]);
  async function resend() {
    setBusy(true);
    setMessage("");
    try {
      const token = await verification.getToken();
      if (!token) return;
      const response = await fetch(`/api/v1/auth/flows/${encodeURIComponent(flowId)}/resend`, {
        method: "POST",
        headers: { "content-type": "application/json", [TURNSTILE_TOKEN_HEADER]: token },
        body: "{}",
      });
      verification.reset();
      const result = await response.json();
      if (!response.ok) {
        if (result.code === "SUDO_REQUIRED") window.dispatchEvent(new Event("auth:sudo-ended"));
        throw new Error(result.message ?? "重发失败");
      }
      setNow(Date.now());
      setNext(Date.parse(result.data.resendAt));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "重发失败，请重试");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <TurnstileVerification verification={verification} />
      <Button type="button" variant="outline" disabled={busy || seconds > 0} onClick={() => void resend()}>
        {seconds ? `${seconds} 秒后可重新发送` : "重新发送邮件"}
      </Button>
      {message && <p role="alert">{message}</p>}
    </>
  );
}
