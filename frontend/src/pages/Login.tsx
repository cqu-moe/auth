import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import { useTurnstile } from "../lib/use-turnstile";
import TurnstileVerification from "../components/TurnstileVerification";
import { lazy, useState, useRef, FormEvent } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { ActionButton, Button, Input, Label } from "@cqu-moe/ui";
import { Fingerprint } from "lucide-react";
import PassportStep from "../components/PassportStep";
import { authClient } from "../lib/auth-client";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import {
  sanitizePostLoginRedirect,
  withRedirectParam,
} from "../lib/post-login-redirect";
import { isScheduleBindingContinuation } from "../lib/cqu-bind-continuation";

import { getAuthEntry, type AuthEntry } from "../lib/api/auth-entry";
import { usePasskeyLogin } from "../lib/use-flow-passkey";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { useLoginCompletion } from "../lib/use-login-completion";
import { loadRegister } from "../lib/route-loaders";

const LegacyEmailVerification = lazy(() => import("../components/LegacyEmailVerification"));
const Register = lazy(loadRegister);
const TwoFactorChallenge = lazy(() => import("./TwoFactorChallenge"));

type LoginStep = { entry: AuthEntry; email: string; challenge?: boolean };

export default function Login() {
  const verification = useTurnstile("password-login");
  const handoff = useAuthHandoff();
  const signInWithPasskey = usePasskeyLogin(handoff.canRetry);
  const [searchParams] = useSearchParams();
  const postLoginRedirect = sanitizePostLoginRedirect(searchParams.get("redirect"));
  const requiresFreshSession = searchParams.get("reason") === "session-not-fresh";
  const scheduleSource = isScheduleBindingContinuation(postLoginRedirect, window.location.origin);
  const location = useLocation();
  // History carries presentation state across refresh. The server owns every credential and challenge.
  const step = location.state?.loginStep as LoginStep | undefined;
  const [email, setEmail] = useState(step?.email ?? "");
  const methods = step?.entry.methods ?? [];
  const hasPassword = methods.includes("password");
  const supportsPasskey = browserSupportsWebAuthn();
  function setStep(next?: LoginStep) {
    handoff.go("/login" + location.search, next ? { loginStep: next } : null);
  }
  function restart() {
    setPassword("");
    setError("");
    setPasskeyError("");
    setStep();
  }
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [passkeyError, setPasskeyError] = useState("");
  const [loading, setLoading] = useState<"entry" | "password" | "passkey" | null>(null);
  const submitting = useRef(false);

  const beginLogin = useLoginCompletion(handoff, postLoginRedirect, () => {
    if (step) setStep({ ...step, challenge: true });
  });

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;
    setPasskeyError("");
    if (!step) {
      submitting.current = true;
      setLoading("entry");
      setError("");
      try {
        const selected = email.trim();
        // Overlap the possible sign-up step with the email lookup.
        void loadRegister().catch(() => {}); // React.lazy handles failures if registration is needed.
        const entry = await getAuthEntry(selected);
        setStep({ entry, email: selected });
      } catch {
        setError("暂时无法检查邮箱，请稍后重试。");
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
    const finish = beginLogin();
    try {
      verificationToken = await verification.getToken();
      if (!verificationToken || !handoff.canRetry()) return;
      // Login completion awaits the session used by the route guard. Do not
      // schedule a second session read that would cancel that request.
      const { data, error } = await authClient.signIn.email({ email: email.trim(), password }, {
        headers: { [TURNSTILE_TOKEN_HEADER]: verificationToken },
        disableSignal: true,
      });
      if (error) {
        if (String(error.code) === "PASSWORD_RESET_REQUIRED") {
          const retryAfter = (error as { retryAfter?: number }).retryAfter ?? 60;
          handoff.go(withRedirectParam("/recover", postLoginRedirect), {
            email, resetReason: error.message, resetResendAt: Date.now() + retryAfter * 1000,
          });
          return;
        }
        if (error.status === 429) {
          setError(String(error.code) === "PASSWORD_RATE_LIMITED" && error.message
            ? error.message
            : "登录尝试过于频繁，请稍后重试。");
          return;
        }
        setError(error.code === "INVALID_EMAIL_OR_PASSWORD" ? "邮箱或密码不正确，请检查后重试。"
          : error.message ?? "登录失败，请检查邮箱和密码");
        return;
      }
      await finish(data);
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
    setPasskeyError("");
    setError("");
    const finish = beginLogin();
    try {
      const result = await signInWithPasskey(email.trim());
      if (!result) return;
      if (result.error) throw result.error;
      await finish(result.data);
    } catch {
      if (handoff.canRetry()) setPasskeyError("Passkey 登录未完成，请重试");
    } finally {
      if (handoff.canRetry()) { submitting.current = false; setLoading(null); }
    }
  };

  if (location.state?.legacyVerification) {
    return <LegacyEmailVerification key={location.state.legacyVerification.flowId}
      flow={location.state.legacyVerification} email={location.state.email} onRestart={restart} redirect={postLoginRedirect} />;
  }
  if (location.state?.challengeMethods) return <TwoFactorChallenge methods={location.state.challengeMethods} onRestart={restart} />;
  if (step?.challenge) return <TwoFactorChallenge methods={methods} onRestart={restart} />;
  if (step?.entry.next === "register" || searchParams.has("registration")) {
    return <Register initialEmail={step?.email} invitationRequired={step?.entry.invitationRequired} />;
  }

  return (
    <PassportStep
      title={requiresFreshSession ? "重新登录" : step ? "登录" : "注册或登录"}
      description={requiresFreshSession ? "请重新登录后查看登录设备。" : scheduleSource ? "继续使用重庆大学课表" : !step ? "输入邮箱后，按提示登录或注册。" : undefined}
    >
      <form method="post" onSubmit={handleSubmit} className="grid gap-4" aria-busy={loading !== null}>
        <div className="field">
          <div className="field-heading">
            <Label htmlFor="email">邮箱</Label>
            {step && <button type="button" onClick={restart} disabled={loading !== null} className="text-sm text-link hover:underline">更换邮箱</button>}
          </div>
          <Input
            id="email"
            type="email"
            value={email}
            onChange={(e) => { setEmail(e.target.value); setError(""); setPasskeyError(""); }}
            required
            readOnly={Boolean(step) || loading !== null}
            name="email"
            aria-describedby={!step && error ? "login-error" : undefined}
            autoComplete="username"
            autoCorrect="off"
            enterKeyHint="next"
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
            name="password"
            enterKeyHint="go"
            onChange={(e) => { setPassword(e.target.value); setError(""); setPasskeyError(""); }}
            required
            readOnly={loading !== null}
            aria-describedby={error ? "login-error" : undefined}
            autoComplete="current-password"
          />
        </div>}
        {error && <p role="alert" className="field-error" id="login-error">{error}</p>}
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
        {passkeyError && <p className="field-error mt-3">{passkeyError}</p>}
      </div>
      {step && methods.includes("passkey") && !supportsPasskey && <p role="status" className="mt-3 text-sm">
        当前浏览器不支持 Passkey，请换用支持 Passkey 的浏览器{hasPassword ? "，或使用密码继续" : ""}。
      </p>}
      {step && !hasPassword && <Link to={withRedirectParam("/recover", postLoginRedirect)} state={{email: step.email, passkeyRecovery:true}} className="mt-4 block text-center text-sm text-link">无法使用 Passkey？</Link>}
    </PassportStep>
  );
}
