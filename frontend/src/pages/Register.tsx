import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ActionButton, Button, Input, Label } from "@cqu-moe/ui";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { Fingerprint } from "lucide-react";
import { useFlowPasskeyRegistration } from "../lib/use-flow-passkey";
import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import PassportStep from "../components/PassportStep";
import EntryFormPending from "../components/EntryFormPending";
import ResendFlowEmail, { FlowEmailStatus } from "../components/ResendFlowEmail";
import TurnstileVerification from "../components/TurnstileVerification";
import { useTurnstile } from "../lib/use-turnstile";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { useLoginCompletion } from "../lib/use-login-completion";
import { useAccountFlowState } from "../lib/use-account-flow-status";
import { sanitizePostLoginRedirect, withRedirectParam } from "../lib/post-login-redirect";
import { isScheduleBindingContinuation } from "../lib/cqu-bind-continuation";
import { securityRequest, SecurityRequestError } from "../lib/security-request";

type RegistrationFlow = {
  flowId: string;
  purpose: "registration";
  stage: "awaiting_email" | "email_verified" | "completed";
  email: string;
  emailSent?: boolean;
  resendAt?: string;
};
type FlowResponse = { data: RegistrationFlow };
type Props = { initialEmail?: string; invitationRequired?: boolean };

export default function Register({ initialEmail = "", invitationRequired = true }: Props) {
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const flowId = params.get("registration");
  const redirect = sanitizePostLoginRedirect(params.get("redirect"));
  const handoff = useAuthHandoff();
  const registerPasskey = useFlowPasskeyRegistration(handoff.canRetry);
  const beginLogin = useLoginCompletion(handoff, redirect);
  const [email, setEmail] = useState(initialEmail);
  const [invitation, setInvitation] = useState(() => (params.get("code") ?? "").toUpperCase());
  const { flow, setFlow, readFlow, onResent } = useAccountFlowState<RegistrationFlow>();
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(null);
  const [action, setAction] = useState<"submit" | "passkey" | null>(null);
  const busy = action !== null;
  const supportsPasskey = browserSupportsWebAuthn();
  const submitting = useRef(false);
  const stage = flowId ? flow?.stage ?? "loading" : "request";
  const turnstile = useTurnstile(stage === "request" || stage === "email_verified" ? "signup" : null);

  useEffect(() => {
    if (!flowId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      if (submitting.current) {
        timer = setTimeout(refresh, 2500);
        return;
      }
      try {
        const data = await readFlow(flowId!);
        if (!active) return;
        if (!data || submitting.current) {
          timer = setTimeout(refresh, 2500);
          return;
        }
        if (data.purpose !== "registration" || data.stage === "completed") {
          navigate(withRedirectParam("/login", redirect), { replace: true });
          return;
        }
        setFlow(data);
        setEmail(data.email);
        timer = setTimeout(refresh, data.stage === "awaiting_email" ? 2500 : 10000);
      } catch (cause) {
        if (!active) return;
        if (!submitting.current && cause instanceof SecurityRequestError && cause.code === "FLOW_EXPIRED") {
          navigate(withRedirectParam("/login", redirect), { replace: true });
        } else {
          setError(cause instanceof Error ? cause.message : "读取申请失败，请重试");
          timer = setTimeout(refresh, 5000);
        }
      }
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [flowId, navigate, redirect, readFlow, setFlow]);

  function restart() {
    navigate(withRedirectParam("/login", redirect), { replace: true, state: null });
  }

  async function submit(event: FormEvent, passkey = false) {
    event.preventDefault();
    if (submitting.current) return;
    setError("");
    setFieldError(null);
    if (!passkey && stage === "email_verified") {
      const invalid = !name.trim() ? { field: "name", message: "请输入昵称" }
        : Array.from(password).length < 15 ? { field: "password", message: "密码至少需要 15 个字符" }
        : password !== confirmation ? { field: "confirmPassword", message: "两次输入的密码不一致" }
        : null;
      if (invalid) {
        setFieldError(invalid);
        document.getElementById(invalid.field)?.focus();
        return;
      }
    }
    submitting.current = true;
    setAction(passkey ? "passkey" : "submit");
    try {
      if (stage === "request") {
        const token = await turnstile.getToken();
        if (!token) return;
        const { data } = await securityRequest<FlowResponse>("registration/requests", {
          email: email.trim(), ...(invitation ? { invitationCode: invitation } : {}),
        }, "POST", { [TURNSTILE_TOKEN_HEADER]: token }).finally(turnstile.reset);
        if (!handoff.canRetry()) return;
        setFlow(data);
        const query = new URLSearchParams(params);
        query.delete("code");
        query.set("registration", data.flowId);
        navigate({ pathname: "/login", search: query.toString() }, { replace: true, state: location.state });
      } else if (flow && stage === "awaiting_email") {
        await securityRequest("email-proofs/confirm", { flowId: flow.flowId, code });
        if (!handoff.canRetry()) return;
        setCode("");
        setFlow({ ...flow, stage: "email_verified" });
      } else if (flow && stage === "email_verified") {
        const finish = beginLogin();
        let result;
        if (passkey) {
          result = await registerPasskey(flow.flowId, name.trim() || "Passkey");
          if (!result) return;
        } else {
          const token = await turnstile.getToken();
          if (!token || !handoff.canRetry()) return;
          result = await securityRequest("sign-up/email", { flowId: flow.flowId, email, name: name.trim(), password },
            "POST", { [TURNSTILE_TOKEN_HEADER]: token }).finally(turnstile.reset);
        }
        setPassword("");
        setConfirmation("");
        await finish(result);
      }
    } catch (cause) {
      if (!handoff.canRetry()) return;
      if (cause instanceof SecurityRequestError && ["EMAIL_UNAVAILABLE", "EMAIL_ALREADY_REGISTERED", "FLOW_EXPIRED"].includes(cause.code ?? "")) {
        restart();
      } else if (cause instanceof Error && cause.name === "NotAllowedError") {
        setError("Passkey 创建未完成，可再次创建或设置密码。");
      } else {
        setError(cause instanceof Error ? cause.message : "注册失败，请重试");
      }
    } finally {
      submitting.current = false;
      if (handoff.canRetry()) setAction(null);
    }
  }

  if (stage === "loading" && !error) return <EntryFormPending message="正在读取注册申请…" />;

  function fieldProps(field: string) {
    const invalid = fieldError?.field === field;
    return {
      name: field,
      "aria-invalid": invalid || undefined,
      "aria-describedby": invalid ? "registration-field-error" : field === "password" ? "registration-password-hint" : undefined,
    };
  }
  function fieldMessage(field: string) {
    return fieldError?.field === field && <p id="registration-field-error" className="field-error" role="alert">{fieldError.message}</p>;
  }

  return <PassportStep title={stage === "awaiting_email" ? "验证注册邮箱" : stage === "email_verified" ? "设置登录方式" : stage === "loading" ? "读取注册申请" : "创建账号"}
    description={isScheduleBindingContinuation(redirect, window.location.origin) ? "继续使用重庆大学课表" : undefined}>
    <form method="post" noValidate={stage === "email_verified"} className="space-y-4" aria-busy={busy} onSubmit={submit}
      onChange={() => { setFieldError(null); setError(""); }}>
      {stage === "request" && <>
        <div className="field"><Label htmlFor="email">邮箱</Label>
          <Input id="email" name="username" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} required readOnly={!!initialEmail || busy}
            value={email} onChange={e => setEmail(e.target.value)} /></div>
        <div className="field"><Label htmlFor="invitationCode">邀请码{!invitationRequired && "（选填）"}</Label>
          <Input id="invitationCode" name="invitationCode" autoComplete="off" autoCorrect="off" autoCapitalize="characters" spellCheck={false} required={invitationRequired}
            pattern="[A-HJ-NP-Z2-9]{8}" maxLength={8} placeholder="8 位邀请码" readOnly={busy}
            value={invitation} onChange={e => setInvitation(e.target.value.toUpperCase())} /></div>
      </>}
      {stage === "awaiting_email" && <>
        <FlowEmailStatus sent={flow?.emailSent}>请打开 <strong className="font-medium text-foreground">{email}</strong> 收到的链接，或输入邮件中的 8 位验证码。</FlowEmailStatus>
        <div className="field"><Label htmlFor="registration-code">验证码</Label>
          <Input id="registration-code" name="code" autoCorrect="off" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false}
            className="font-mono tracking-widest" required readOnly={busy} maxLength={8} pattern="[A-Z0-9]{8}" value={code} onChange={e => setCode(e.target.value.toUpperCase())} /></div>
      </>}
      {stage === "email_verified" && <>
        <div className="field">
          <Label htmlFor="registration-username">已验证邮箱</Label>
          <Input id="registration-username" name="username" type="email" autoComplete="username" value={email} readOnly />
        </div>
        {supportsPasskey && <>
          <Button className="w-full" variant="outline" type="button" disabled={busy}
            aria-busy={action === "passkey"} onClick={e => void submit(e, true)}>
            <Fingerprint aria-hidden="true" />{action === "passkey" ? "正在创建 Passkey…" : "创建 Passkey"}
          </Button>
          <p className="auth-method-divider">或使用密码注册</p>
        </>}
        <div className="field"><Label htmlFor="name">昵称</Label><Input id="name" {...fieldProps("name")} autoComplete="nickname" required
          readOnly={busy} maxLength={80} value={name} onChange={e => setName(e.target.value)} />{fieldMessage("name")}</div>
        <div className="field"><Label htmlFor="password">密码</Label><Input id="password" type="password" autoComplete="new-password"
          {...fieldProps("password")} minLength={15} required readOnly={busy} value={password} onChange={e => setPassword(e.target.value)} />
          {fieldMessage("password") || <span className="field-hint" id="registration-password-hint">至少 15 个字符</span>}</div>
        <div className="field"><Label htmlFor="confirmPassword">确认密码</Label><Input id="confirmPassword" type="password" autoComplete="new-password"
          {...fieldProps("confirmPassword")} required readOnly={busy} value={confirmation} onChange={e => setConfirmation(e.target.value)} />
          {fieldMessage("confirmPassword")}</div>
      </>}
      {error && <p className="field-error" role="alert">{error}</p>}
      {(stage === "request" || stage === "email_verified") && <TurnstileVerification verification={turnstile} />}
      {stage !== "loading" && <ActionButton className="w-full" type="submit" disabled={busy} state={action === "submit" ? "loading" : "idle"}
        labels={{ idle: stage === "request" ? "发送验证邮件" : stage === "awaiting_email" ? "验证并继续" : "设置密码并注册",
          loading: turnstile.waiting ? "正在完成安全验证…" : "正在提交…", success: "完成", error: "重试" }} />}
    </form>
    {stage === "awaiting_email" && flow && <ResendFlowEmail key={flow.flowId} flowId={flow.flowId} resendAt={flow.resendAt} onResent={onResent} />}
    <Link className="mt-3 text-sm text-link" to={withRedirectParam("/login", redirect)} replace>
      {initialEmail || flowId ? "更换邮箱" : "立即登录"}
    </Link>
  </PassportStep>;
}
