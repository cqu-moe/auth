import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Button, Input, Label } from "@cqu-moe/ui";
import { startRegistration } from "@simplewebauthn/browser";
import PassportStep from "../components/PassportStep";
import ResendFlowEmail from "../components/ResendFlowEmail";
import { requestPasskeyRecovery, securityRequest, SecurityRequestError } from "../lib/security-request";
import { sanitizePostLoginRedirect, withRedirectParam } from "../lib/post-login-redirect";
import { useTurnstile } from "../lib/use-turnstile";
import TurnstileVerification from "../components/TurnstileVerification";

export default function PasskeyRecovery({ initialEmail }: { initialEmail?: string }) {
  const [search] = useSearchParams();
  const id = search.get("flow");
  const redirect = sanitizePostLoginRedirect(search.get("redirect"));
  const navigate = useNavigate();
  const [email, setEmail] = useState(initialEmail ?? "");
  const [stage, setStage] = useState("");
  const [resendAt, setResendAt] = useState<string>();
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const verification = useTurnstile("password-reset");
  useEffect(() => {
    if (!id) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const { data } = await securityRequest<{ data: { stage: string; resendAt?: string } }>(
          "flows/" + encodeURIComponent(id),
        );
        if (!active) return;
        setStage(data.stage);
        setResendAt(data.resendAt);
        if (data.stage === "awaiting_email") timer = setTimeout(refresh, 3000);
      } catch (e) {
        if (active) {
          if (e instanceof SecurityRequestError && e.code === "FLOW_EXPIRED") setStage("expired");
          setError(e instanceof Error ? e.message : "无法读取申请");
        }
      }
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id]);
  async function submit() {
    setBusy(true);
    setError("");
    try {
      if (!id) {
        const token = await verification.getToken();
        if (!token) return;
        const result = await requestPasskeyRecovery(email, token).finally(() => verification.reset());
        navigate(withRedirectParam("/recover?method=passkey&flow=" + encodeURIComponent(result.data.flowId), redirect), { replace: true });
        setStage(result.data.stage);
        setResendAt(result.data.resendAt);
      } else if (stage === "email_verified") {
        const result = await securityRequest<{ data: { stage: string } }>("passkey-recovery/authorize", {
          flowId: id,
          recoveryCode: code,
        });
        setCode("");
        setStage(result.data.stage);
      } else if (stage === "bind_passkey") {
        const options = await securityRequest<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
          "passkey/generate-register-options?flowId=" + encodeURIComponent(id),
        );
        const response = await startRegistration({ optionsJSON: options });
        await securityRequest("passkey/verify-registration", { response, flowId: id });
        navigate(withRedirectParam("/login", redirect), { replace: true });
      }
    } catch (e) {
      if (e instanceof SecurityRequestError && e.code === "FLOW_EXPIRED") setStage("expired");
      setError(e instanceof Error ? e.message : "找回失败，请重试");
    } finally {
      setBusy(false);
    }
  }
  return (
    <PassportStep title="找回 Passkey">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {!id && (
          <>
            <Label htmlFor="recover-key-email">登录邮箱</Label>
            <Input
              id="recover-key-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <TurnstileVerification verification={verification} />
          </>
        )}
        {stage === "awaiting_email" && <p>请打开邮件并点击确认，然后回到此页面。</p>}
        {stage === "awaiting_email" && id && <ResendFlowEmail flowId={id} resendAt={resendAt} />}
        {stage === "email_verified" && (
          <>
            <Label htmlFor="recover-key-code">恢复码</Label>
            <Input
              id="recover-key-code"
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="off"
            />
          </>
        )}
        {stage === "bind_passkey" && (
          <p>请在 15 分钟内绑定新 Passkey。绑定成功后，使用新钥匙重新登录并领取新恢复码。</p>
        )}
        {error && <p role="alert">{error}</p>}
        {(!id || stage === "email_verified" || stage === "bind_passkey") && (
          <Button disabled={busy} type="submit">
            {!id ? "发送确认邮件" : stage === "email_verified" ? "使用恢复码" : "绑定新 Passkey"}
          </Button>
        )}
      </form>
      {id && error && <Link className="text-link" to={withRedirectParam("/recover", redirect)}>重新开始找回</Link>}
      <p className="mt-4">
        无法使用恢复码？联系 <a href="mailto:support@cqu.moe">support@cqu.moe</a> 申诉。
      </p>
    </PassportStep>
  );
}
