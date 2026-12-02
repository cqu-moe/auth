import { useEffect, useState, type ReactNode } from "react";
import { Alert, AlertDescription, Button } from "@cqu-moe/ui";
import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import { securityRequest } from "../lib/security-request";
import { useTurnstile } from "../lib/use-turnstile";
import TurnstileVerification from "./TurnstileVerification";

export function FlowEmailStatus({ sent, children }: { sent?: boolean; children: ReactNode }) {
  return <p className="text-sm text-muted-foreground" role="status">
    {sent === false ? "本次申请的确认邮件尚未发送。请在倒计时结束后重新发送。"
      : sent === true ? children : "正在确认邮件发送状态…"}
  </p>;
}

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
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const token = await verification.getToken();
      if (!token) return;
      const { data } = await securityRequest<{ data: { resendAt: string } }>(
        `flows/${encodeURIComponent(flowId)}/resend`, {}, "POST", { [TURNSTILE_TOKEN_HEADER]: token },
      ).finally(verification.reset);
      setNow(Date.now());
      setNext(Date.parse(data.resendAt));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "重新发送失败，请检查网络后重试");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <TurnstileVerification verification={verification} />
      <Button type="button" variant="outline" className="w-full" disabled={busy || seconds > 0} onClick={() => void resend()}>
        {busy ? "正在发送…" : seconds ? `${seconds} 秒后可重新发送` : "重新发送邮件"}
      </Button>
      {message && (
        <Alert variant="destructive">
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      )}
    </>
  );
}
