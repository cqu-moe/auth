import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import { useTurnstile } from "../lib/use-turnstile";
import TurnstileVerification from "../components/TurnstileVerification";
import { useState, useRef, FormEvent } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ActionButton, Button, Input, Label } from "@cqu-moe/ui";
import { Fingerprint } from "lucide-react";
import PassportStep from "../components/PassportStep";
import { authClient } from "../lib/auth-client";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { requiresLoginChallenge } from "../lib/login-routing";
import {
  sanitizePostLoginRedirect,
  withRedirectParam,
} from "../lib/post-login-redirect";
import { isScheduleBindingContinuation } from "../lib/cqu-bind-continuation";

import { getAuthEntry, type AuthEntry } from "../lib/api/auth-entry";
import { signInWithEmailPasskey } from "../lib/api/passkey-login";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { useLoginCompletion } from "../lib/use-login-completion";
import LegacyEmailVerification from "../components/LegacyEmailVerification";
import Register from "./Register";
import TwoFactorChallenge from "./TwoFactorChallenge";

type LoginStep = { entry: AuthEntry; email: string; challenge?: boolean };

export default function Login() {
  const verification = useTurnstile("password-login");
  const handoff = useAuthHandoff();
  const [searchParams] = useSearchParams();
  const postLoginRedirect = sanitizePostLoginRedirect(searchParams.get("redirect"));
  const requiresFreshSession = searchParams.get("reason") === "session-not-fresh";
  const scheduleSource = isScheduleBindingContinuation(postLoginRedirect, window.location.origin);
  const location = useLocation();
  const navigate = useNavigate();
  // History carries presentation state across refresh. The server owns every credential and challenge.
  const step = location.state?.loginStep as LoginStep | undefined;
  const [email, setEmail] = useState(step?.email ?? "");
  const methods = step?.entry.methods ?? [];
  const hasPassword = methods.includes("password");
  const supportsPasskey = browserSupportsWebAuthn();
  function setStep(next?: LoginStep) {
    navigate({ pathname: "/login", search: location.search }, { replace: true, state: next ? { loginStep: next } : null });
  }
  function restart() {
    setPassword("");
    setError("");
    setStep();
  }
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState<"entry" | "password" | "passkey" | null>(null);
  const submitting = useRef(false);

  const completion = useLoginCompletion(handoff, postLoginRedirect);

  async function finishLogin(data: unknown) {
    // A challenge has no authenticated session to refresh yet.
    if (requiresLoginChallenge(data)) {
      if (step) setStep({ ...step, challenge: true });
      return;
    }
    await completion.finish(data);
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;
    if (!step) {
      submitting.current = true;
      setLoading("entry");
      setError("");
      try {
        const selected = email.trim();
        const entry = await getAuthEntry(selected);
        if (handoff.canRetry()) setStep({ entry, email: selected });
      } catch {
        setError("暂时无法继续，请重试");
      } finally {
        submitting.current = false;
        setLoading(null);
      }
      return;
    }
    if (!email.trim() || !password) {
      setError("请输入邮箱和密码");
      return;
    }
    submitting.current = true;
    setError("");
    setLoading("password");
    let verificationToken: string | null = null;
    try {
      verificationToken = await verification.getToken();
      if (!verificationToken) return;
      // finishLogin awaits the session used by the route guard. Do not
      // schedule a second session read that would cancel that request.
      const { data, error } = await authClient.signIn.email({ email: email.trim(), password }, {
        headers: { [TURNSTILE_TOKEN_HEADER]: verificationToken },
        disableSignal: true,
      });
      if (error) {
        if (String(error.code) === "PASSWORD_RESET_REQUIRED") {
          const retryAfter = (error as { retryAfter?: number }).retryAfter ?? 60;
          navigate(withRedirectParam("/recover", postLoginRedirect), { replace: true, state: {
            email, resetReason: error.message, resetResendAt: Date.now() + retryAfter * 1000,
          } });
          return;
        }
        setError(error.message ?? "登录失败，请检查邮箱和密码");
        return;
      }
      // A challenge has no new session. Invalidate a previous identity if
      // this browser was already signed in, without waiting to show the form.
      if (requiresLoginChallenge(data) && authClient.$store.atoms.session.get().data) {
        authClient.$store.notify("$sessionSignal");
      }
      await finishLogin(data);
    } catch {
      setError("网络连接失败，请检查网络后重试");
    } finally {
      if (handoff.canRetry()) {
        if (verificationToken) verification.reset();
        submitting.current = false;
        setLoading(null);
      }
    }
  };

  const loginWithPasskey = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setLoading("passkey");
    setError("");
    try {
      const { data, error } = email.trim()
        ? await signInWithEmailPasskey(email.trim())
        : await authClient.signIn.passkey();
      if (error) { setError("Passkey 登录未完成，请重试"); return; }
      await finishLogin(data);
    } catch { setError("Passkey 登录未完成，请重试"); }
    finally {
      if (handoff.canRetry()) { submitting.current = false; setLoading(null); }
    }
  };

  if (location.state?.legacyVerification) {
    return <LegacyEmailVerification key={location.state.legacyVerification.flowId}
      flow={location.state.legacyVerification} email={location.state.email} onRestart={restart}
      onComplete={async result => {
        if (result.next === "password_reset_required") {
          if (!handoff.canRetry()) return;
          navigate(withRedirectParam("/recover", postLoginRedirect), { replace: true, state: {
            email: location.state?.email, resetResendAt: Date.now() + (result.retryAfter ?? 60) * 1000,
            resetReason: result.reason === "short" ? "当前密码少于 15 个字符" : "当前密码已出现在泄露库中",
          } });
        } else await completion.finish(result);
      }} />;
  }
  if (location.state?.challengeMethods) return <TwoFactorChallenge methods={location.state.challengeMethods} onRestart={restart} />;
  if (step?.challenge) return <TwoFactorChallenge methods={methods} onRestart={restart} />;
  if (step?.entry.next === "register" || searchParams.has("registration")) {
    return <Register initialEmail={step?.email} invitationRequired={step?.entry.invitationRequired} />;
  }

  return (
    <PassportStep
      title={requiresFreshSession ? "重新登录" : step ? "登录" : "注册或登录"}
      description={requiresFreshSession ? "请重新登录后查看登录设备。" : scheduleSource ? "继续使用重庆大学课表" : !step ? "使用邮箱登录，首次使用会引导你注册。" : undefined}
    >
      <form onSubmit={handleSubmit} className="grid gap-4" aria-busy={loading !== null}>
        <div className="field">
          <div className="field-heading">
            <Label htmlFor="email">邮箱</Label>
            {step && <button type="button" onClick={restart} disabled={loading !== null} className="text-sm text-link hover:underline">更换邮箱</button>}
          </div>
          <Input
            id="email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            readOnly={Boolean(step) || loading !== null}
            name="email"
            aria-describedby={error ? "login-error" : undefined}
            autoComplete="username"
            placeholder="name@example.com"
            autoCapitalize="none"
            spellCheck={false}
            inputMode="email"
          />
        </div>

        {hasPassword && <div className="field">
          <div className="field-heading">
            <Label htmlFor="password">密码</Label>
            <Link
              to={withRedirectParam("/recover", postLoginRedirect)}
              state={{ email }}
              className="text-sm text-link hover:underline"
            >
              忘记密码？
            </Link>
          </div>
          <Input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            readOnly={loading !== null}
            aria-describedby={error ? "login-error" : undefined}
            autoComplete="current-password"
          />
        </div>}
        {hasPassword && <TurnstileVerification verification={verification} />}
        {(!step || hasPassword) && <ActionButton
          type="submit" className="w-full" disabled={loading !== null}
          state={loading === "entry" || loading === "password" ? "loading" : error || verification.status === "error" ? "error" : "idle"}
          labels={{
            idle: step ? "登录" : "继续",
            loading: verification.waiting ? "正在完成安全验证…" : step ? "正在登录…" : "正在检查邮箱…",
            success: "完成",
            error: step ? "重试登录" : "重试",
          }}
        />}
      </form>
      {supportsPasskey && (!step || methods.includes("passkey")) && <Button
        type="button" variant={step && !hasPassword ? "default" : "outline"} className="mt-3 w-full" disabled={loading !== null}
        onClick={() => void loginWithPasskey()} aria-busy={loading === "passkey"}
        aria-label={loading === "passkey" ? "正在验证 Passkey…" : "使用 Passkey 登录"}
      ><Fingerprint aria-hidden="true" />{loading === "passkey" ? "正在验证 Passkey…" : "使用 Passkey 登录"}</Button>}
      <div aria-live="polite" aria-atomic="true">
        {error && <p className="field-error mt-3" id="login-error">{error}</p>}
      </div>
      {step && methods.includes("passkey") && !supportsPasskey && <p role="status" className="mt-3 text-sm">
        当前浏览器不支持 Passkey，请换用支持 Passkey 的浏览器{hasPassword ? "，或使用密码继续" : ""}。
      </p>}
      {step && !hasPassword && <Link to={withRedirectParam("/recover", postLoginRedirect)} state={{email: step.email, passkeyRecovery:true}} className="mt-4 block text-center text-sm text-link">无法使用 Passkey？</Link>}
    </PassportStep>
  );
}
