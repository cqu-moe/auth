import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import { useTurnstile } from "../lib/use-turnstile";
import TurnstileVerification from "../components/TurnstileVerification";
import { useState, useRef, FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ActionButton, Input, Label } from "@cqu-moe/ui";
import PassportStep from "../components/PassportStep";
import { authClient } from "../lib/auth-client";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { refreshLoginSession } from "../lib/refresh-login-session";
import { getPostAuthNavigationDestination, requiresLoginChallenge } from "../lib/login-routing";
import {
  sanitizePostLoginRedirect,
  withRedirectParam,
} from "../lib/post-login-redirect";
import { isScheduleBindingContinuation } from "../lib/cqu-bind-continuation";

/** Carry the typed address into recovery so the user does not retype it. */
function withRecoveryEmail(path: string, email: string) {
  const trimmed = email.trim();
  return trimmed ? `${path}${path.includes("?") ? "&" : "?"}email=${encodeURIComponent(trimmed)}` : path;
}

export default function Login() {
  const verification = useTurnstile("password-login");
  const handoff = useAuthHandoff();
  const [searchParams] = useSearchParams();
  const postLoginRedirect = sanitizePostLoginRedirect(searchParams.get("redirect"));
  const requiresFreshSession = searchParams.get("reason") === "session-not-fresh";
  const scheduleSource = isScheduleBindingContinuation(postLoginRedirect, window.location.origin);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState<"password" | "passkey" | null>(null);
  const submitting = useRef(false);

  async function finishLogin(data: unknown) {
    // A challenge has no authenticated session to refresh yet.
    if (requiresLoginChallenge(data)) {
      handoff.go(withRedirectParam("/two-factor", postLoginRedirect));
      return;
    }
    const session = await refreshLoginSession();
    handoff.go(getPostAuthNavigationDestination(session.user.emailVerified, postLoginRedirect));
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;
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
      const { data, error } = await authClient.signIn.passkey();
      if (error) { setError("Passkey 登录未完成，请重试或使用密码登录"); return; }
      await finishLogin(data);
    } catch { setError("Passkey 登录未完成，请重试"); }
    finally {
      if (handoff.canRetry()) { submitting.current = false; setLoading(null); }
    }
  };

  return (
    <PassportStep
      title={requiresFreshSession ? "重新登录" : "欢迎回来"}
      description={requiresFreshSession ? "为了确保安全，请重新登录后查看登录设备。" : scheduleSource ? "继续使用重庆大学课表" : "登录你的账户，继续使用校园服务。"}
    >
      <form onSubmit={handleSubmit} className="space-y-4" aria-busy={loading !== null}>
        <div className="field">
          <Label htmlFor="email">邮箱</Label>
          <Input
            id="email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            readOnly={loading !== null}
            aria-describedby={error ? "login-error" : undefined}
            autoComplete="username"
            placeholder="your@email.com"
            autoCapitalize="none"
            spellCheck={false}
            inputMode="email"
          />
        </div>

        <div className="field">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">密码</Label>
            <Link
              to={withRecoveryEmail(withRedirectParam("/recover", postLoginRedirect), email)}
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
            placeholder="输入密码"
          />
          <div className="login-feedback" aria-live="polite">
            {error && <p className="field-error" id="login-error">{error}</p>}
          </div>
        </div>

        <TurnstileVerification verification={verification} />
        <ActionButton
          type="submit"
          className="w-full"
          disabled={loading === "passkey"}
          state={loading === "password" ? "loading" : error || verification.status === "error" ? "error" : "idle"}
          labels={{
            idle: "登录",
            loading: verification.waiting ? "正在完成安全验证…" : "登录中…",
            success: "已登录",
            error: "重试登录",
          }}
        />
      </form>
      <ActionButton type="button" variant="outline" className="mt-3 w-full" disabled={loading !== null} onClick={() => void loginWithPasskey()} state={loading === "passkey" ? "loading" : "idle"} labels={{ idle: "使用 Passkey 登录", loading: "正在验证 Passkey…", success: "已登录", error: "重试登录" }} />

      <p className="mt-6 text-center text-sm text-muted-foreground">
        还没有账户？{" "}
        <Link
          to={withRedirectParam("/register", postLoginRedirect)}
          className="font-medium text-link hover:underline"
        >
          立即注册
        </Link>
      </p>
    </PassportStep>
  );
}
