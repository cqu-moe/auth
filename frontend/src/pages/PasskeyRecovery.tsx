import { useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Button, Input, Label } from "@cqu-moe/ui";
import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
import EntryFormPending from "../components/EntryFormPending";
import PassportStep from "../components/PassportStep";
import ResendFlowEmail from "../components/ResendFlowEmail";
import TurnstileVerification from "../components/TurnstileVerification";
import { sanitizePostLoginRedirect, withRedirectParam } from "../lib/post-login-redirect";
import { requestPasskeyRecovery, securityRequest, SecurityRequestError } from "../lib/security-request";
import { useAccountFlowStatus } from "../lib/use-account-flow-status";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { useTurnstile } from "../lib/use-turnstile";

type Flow = { purpose: string; stage: string; resendAt?: string };

const steps = {
  request: { title: "找回 Passkey", description: "先确认登录邮箱，再用一条恢复码绑定新 Passkey。", action: "发送确认邮件" },
  awaiting_email: { title: "确认找回 Passkey", description: "请点击邮件中的确认链接，然后回到此浏览器继续。", action: "" },
  email_verified: { title: "输入恢复码", description: "使用启用 Passkey 时保存的一条恢复码。每条只能用一次。", action: "验证恢复码" },
  bind_passkey: { title: "绑定新 Passkey", description: "请在发起找回的浏览器中完成绑定。绑定成功后，旧 Passkey 和旧恢复码都会失效。", action: "创建新 Passkey" },
  expired: { title: "找回申请已失效", description: "请重新发起找回申请。", action: "" },
  completed: { title: "Passkey 已更新", description: "请用新 Passkey 登录并保存新的恢复码。", action: "" },
};

function recoveryStep(flow: Flow): keyof typeof steps {
  if (flow.purpose === "passkey_recovery") {
    switch (flow.stage) {
      case "awaiting_email": case "email_verified": case "bind_passkey": case "completed": return flow.stage;
    }
  }
  return "expired";
}

export default function PasskeyRecovery({ initialEmail }: { initialEmail?: string }) {
  const [search] = useSearchParams();
  const id = search.get("flow");
  const redirect = sanitizePostLoginRedirect(search.get("redirect"));
  const login = withRedirectParam("/login", redirect);
  const handoff = useAuthHandoff();
  const [email, setEmail] = useState(initialEmail ?? "");
  const [flow, setFlow] = useState<Flow | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const verification = useTurnstile(id ? null : "password-reset");
  const readProblem = useAccountFlowStatus<Flow>(id, next => setFlow(next));
  if (id && !flow && !readProblem?.terminal) {
    return readProblem
      ? <PassportStep title="读取找回申请"><p role="status">{readProblem.message}</p></PassportStep>
      : <EntryFormPending message="正在读取找回申请…" />;
  }
  const stage = !id ? "request" : readProblem?.terminal || !flow ? "expired" : recoveryStep(flow);
  if (stage !== "expired" && stage !== "completed" && !browserSupportsWebAuthn()) {
    return <PassportStep title="找回 Passkey" description="当前浏览器无法创建 Passkey，请在支持 Passkey 的浏览器中发起找回申请。">
      <Link className="text-sm text-link" to={login}>返回登录</Link>
    </PassportStep>;
  }
  const { title, description, action } = steps[stage];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (stage === "request") {
        const token = await verification.getToken();
        if (!token || !handoff.canRetry()) return;
        const { data } = await requestPasskeyRecovery(email.trim(), token).finally(verification.reset);
        handoff.go(withRedirectParam("/recover?method=passkey&flow=" + encodeURIComponent(data.flowId), redirect));
      } else if (id && stage === "email_verified") {
        const { data } = await securityRequest<{ data: Flow }>("passkey-recovery/authorize", { flowId: id, recoveryCode: code.trim() });
        setCode("");
        setFlow(data);
      } else if (id && stage === "bind_passkey") {
        const optionsJSON = await securityRequest<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
          "passkey/generate-register-options?flowId=" + encodeURIComponent(id),
        );
        if (!handoff.canRetry()) return;
        const response = await startRegistration({ optionsJSON });
        if (!handoff.canRetry()) return;
        await securityRequest("passkey/verify-registration", { response, flowId: id });
        handoff.go(login);
      }
    } catch (cause) {
      if (cause instanceof SecurityRequestError && cause.code === "FLOW_EXPIRED") {
        setFlow({ purpose: "passkey_recovery", stage: "expired" });
      } else {
        setError(cause instanceof Error && cause.name === "NotAllowedError" ? "Passkey 创建未完成，请重试。" :
          cause instanceof Error ? cause.message : "操作未完成，请重试。");
      }
    } finally {
      setBusy(false);
    }
  }

  return <PassportStep title={title} description={description}>
    <form className="grid gap-4" onSubmit={submit} aria-busy={busy}>
      {stage === "request" && <div className="field">
        <Label htmlFor="recover-key-email">登录邮箱</Label>
        <Input id="recover-key-email" name="email" type="email" autoComplete="email" autoCapitalize="none"
          spellCheck={false} required readOnly={busy} value={email} onChange={event => setEmail(event.target.value)} />
        <TurnstileVerification verification={verification} />
      </div>}
      {stage === "email_verified" && <div className="field">
        <Label htmlFor="recover-key-code">恢复码</Label>
        <Input id="recover-key-code" name="recoveryCode" autoComplete="off" autoCapitalize="none" spellCheck={false}
          required readOnly={busy} value={code} onChange={event => setCode(event.target.value)}
          aria-describedby={error ? "recover-key-error" : undefined} />
      </div>}
      {error && <p role="alert" id="recover-key-error" className="field-error">{error}</p>}
      {readProblem && <p role="status" className="text-sm text-muted-foreground">{readProblem.message}</p>}
      {action && <Button className="w-full" disabled={busy} type="submit">{busy ? "正在处理…" : action}</Button>}
    </form>
    {id && stage === "awaiting_email" && <ResendFlowEmail flowId={id} resendAt={flow?.resendAt} />}
    {id && (stage === "expired" || error) && <Link className="mt-3 text-sm text-link" to={withRedirectParam("/recover?method=passkey", redirect)}>重新开始找回</Link>}
    {stage === "completed" && <Button asChild className="w-full"><Link to={login}>返回登录</Link></Button>}
    {(stage === "request" || stage === "email_verified") && <p className="mt-4 text-sm text-muted-foreground">没有恢复码？请联系 <a className="text-link" href="mailto:support@cqu.moe">support@cqu.moe</a>。</p>}
  </PassportStep>;
}
