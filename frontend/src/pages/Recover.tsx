import PasskeyRecovery from "./PasskeyRecovery";
import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import { useTurnstile } from "../lib/use-turnstile";
import TurnstileVerification from "../components/TurnstileVerification";
import { useEffect, useState, FormEvent, useRef } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { MailCheck } from "lucide-react";
import { ActionButton, Alert, AlertDescription, AlertTitle, Button, Input, Label } from "@cqu-moe/ui";
import PassportStep from "../components/PassportStep";
import { authClient } from "../lib/auth-client";
import { getAuthEntry } from "../lib/api/auth-entry";
import { requestPasskeyRecovery } from "../lib/security-request";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { sanitizePostLoginRedirect, withRedirectParam } from "../lib/post-login-redirect";

const MIN_PASSWORD_LENGTH = 15;
const RESEND_SECONDS = 60;

type Stage = "request" | "waiting" | "opening" | "reset";

/** Better Auth flattens the server's Problem Details body onto the client error. */
type AuthError = { code?: string; message?: string; status?: number; retryAfter?: number };

/**
 * Account recovery for an existing password.
 *
 * The requester browser only asks for the email. The browser that opens the
 * email link must explicitly continue, which binds the reset authorization to
 * it; only then does this page show the new-password form.
 */
export default function Recover() {
  const location = useLocation();
  const [params] = useSearchParams();
  if (params.get("method") === "passkey" || location.state?.passkeyRecovery) {
    return <PasskeyRecovery initialEmail={location.state?.email} />;
  }
  return <PasswordRecovery />;
}

function PasswordRecovery() {
  const verification = useTurnstile("password-reset");
  const handoff = useAuthHandoff();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const token = new URLSearchParams(location.hash.slice(1)).get("token") ?? searchParams.get("token") ?? "";
  useEffect(() => {
    if (!token) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("token");
    url.hash = "";
    window.history.replaceState(window.history.state, "", url.pathname + url.search);
  }, [token]);
  const postLoginRedirect = sanitizePostLoginRedirect(searchParams.get("redirect"));
  const [sent, setSent] = useState(Boolean(location.state?.resetResendAt));
  const stage: Stage = token ? "opening" : location.state?.resetRequestId ? "reset" : sent ? "waiting" : "request";
  const [email, setEmail] = useState<string>(location.state?.email ?? searchParams.get("email") ?? "");
  const [error, setError] = useState("");
  const [invalidLink, setInvalidLink] = useState(false);
  const [emailError, setEmailError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ password?: string; confirm?: string }>({});
  const [loading, setLoading] = useState(false);
  const [retryAfter, setRetryAfter] = useState(() => Math.max(0, Math.ceil(((location.state?.resetResendAt ?? 0) - Date.now()) / 1000)));
  const expiresAt = location.state?.expiresAt as string | undefined;
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmPasswordRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);

  useEffect(() => {
    if (retryAfter <= 0) return;
    const timer = window.setTimeout(() => setRetryAfter((seconds) => seconds - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [retryAfter]);

  const backToLogin = (
    <p className="mt-6 text-center text-sm text-muted-foreground">
      <Link to={withRedirectParam("/login", postLoginRedirect)} className="font-medium text-link hover:underline">
        返回登录
      </Link>
    </p>
  );

  const sendRequest = async () => {
    if (submitting.current) return;

    setError("");
    if (!email.trim() || emailRef.current?.validity.valid === false) {
      setEmailError("请输入有效的邮箱地址");
      emailRef.current?.focus();
      return;
    }

    submitting.current = true;
    setLoading(true);
    let verificationToken: string | null = null;
    try {
      const entry = sent ? null : await getAuthEntry(email);
      if (!handoff.canRetry()) return;
      const passkeyOnly = entry?.methods?.includes("passkey") && !entry.methods.includes("password");
      if (passkeyOnly && !browserSupportsWebAuthn()) {
        handoff.go(withRedirectParam("/recover?method=passkey", postLoginRedirect));
        return;
      }
      verificationToken = await verification.getToken();
      if (!verificationToken || !handoff.canRetry()) return;
      if (passkeyOnly) {
        const result = await requestPasskeyRecovery(email, verificationToken);
        handoff.go(withRedirectParam("/recover?method=passkey&flow=" + encodeURIComponent(result.data.flowId), postLoginRedirect));
        return;
      }
      const { error } = await authClient.requestPasswordReset({
        email,
        redirectTo: withRedirectParam("/recover", postLoginRedirect),
      }, { headers: { [TURNSTILE_TOKEN_HEADER]: verificationToken } });

      if (error) {
        const authError = error as AuthError;
        if (authError.code === "PASSWORD_RESET_RATE_LIMITED") setRetryAfter(authError.retryAfter ?? RESEND_SECONDS);
        setError(authError.message ?? "发送失败，请稍后重试");
      } else {
        setSent(true);
        setRetryAfter(RESEND_SECONDS);
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      if (verificationToken) verification.reset();
      submitting.current = false;
      setLoading(false);
    }
  };

  const handleRequest = async (e: FormEvent) => {
    e.preventDefault();
    await sendRequest();
  };

  const handleOpen = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setLoading(true);
    setError("");
    setInvalidLink(false);
    try {
      const response = await fetch("/api/v1/auth/password-reset/open", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const body = await response.json().catch(() => null) as { requestId?: string; expiresAt?: string; message?: string; code?: string } | null;
      if (!handoff.canRetry()) return;
      if (!response.ok || !body?.requestId) {
        setInvalidLink(body?.code === "INVALID_TOKEN");
        setError(body?.message ?? "暂时无法检查重置链接，请稍后重试。");
      } else {
        // Refresh restores only the opener’s server-bound grant.
        const next = new URLSearchParams(searchParams);
        next.delete("token");
        const query = next.toString();
        navigate(`${location.pathname}${query ? `?${query}` : ""}`, { replace: true, state: { resetRequestId: body.requestId, expiresAt: body.expiresAt } });
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  };

  const handleReset = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;

    setError("");
    const nextFieldErrors: typeof fieldErrors = {};
    if (Array.from(password).length < MIN_PASSWORD_LENGTH) nextFieldErrors.password = `新密码至少需要 ${MIN_PASSWORD_LENGTH} 个字符`;
    if (password !== confirmPassword) nextFieldErrors.confirm = "两次输入的密码不一致";
    setFieldErrors(nextFieldErrors);

    if (nextFieldErrors.password) {
      passwordRef.current?.focus();
      return;
    } else if (nextFieldErrors.confirm) {
      confirmPasswordRef.current?.focus();
      return;
    }

    submitting.current = true;
    setLoading(true);
    try {
      const { error } = await authClient.resetPassword({ newPassword: password }, { headers: { "x-auth-reset-request": location.state.resetRequestId } });
      if (error) {
        const authError = error as AuthError;
        const code = authError.code;
        // Candidate-password problems belong beside the input; everything else is a link problem.
        if (code === "PASSWORD_COMPROMISED" || code === "PASSWORD_TOO_SHORT" || code === "PASSWORD_TOO_LONG") {
          setFieldErrors((errors) => ({ ...errors, password: authError.message ?? "该密码不可用，请更换" }));
        } else {
          setError(authError.message ?? "重置失败，链接可能已过期");
        }
      } else {
        handoff.go(withRedirectParam("/login", postLoginRedirect));
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      if (handoff.canRetry()) {
        submitting.current = false;
        setLoading(false);
      }
    }
  };

  if (stage === "waiting") {
    return (
      <PassportStep title="邮件已发送" description={location.state?.resetReason ?? "打开邮件中的链接，在同一浏览器里设置新密码。"}>
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <MailCheck aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground" size={20} />
            <p className="text-sm text-muted-foreground">
              重置链接已发送到 <span className="font-medium text-foreground">{email}</span>
              。链接 30 分钟内有效。
            </p>
          </div>
          {error && (
            <Alert variant="destructive" className="mt-4 text-left">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <p className="text-sm text-muted-foreground">
            没收到邮件？请检查垃圾邮件文件夹。
          </p>
          <Button variant="outline" className="w-full tabular-nums" type="button" aria-busy={loading} disabled={retryAfter > 0 || loading} onClick={() => void sendRequest()}>
            {loading ? "正在发送…" : retryAfter > 0 ? `${retryAfter} 秒后可重新发送` : "重新发送邮件"}
          </Button>
          <TurnstileVerification verification={verification} />
        </div>
        {backToLogin}
      </PassportStep>
    );
  }

  if (stage === "opening") {
    return (
      <PassportStep title="继续重置密码" description="点击继续后，请在这个浏览器中设置新密码。">
        <div className="space-y-4">
          {error && (
            <Alert variant="destructive">
              <AlertTitle>{invalidLink ? "链接无效" : "暂时无法确认链接"}</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <ActionButton type="button" className="w-full" state={loading ? "loading" : "idle"} onClick={() => void handleOpen()} labels={{ idle: "继续", loading: "正在确认…", success: "已确认", error: "重试" }} />
        </div>
        <Button asChild variant="ghost" className="mt-4 w-full">
          <Link to={withRedirectParam("/recover", postLoginRedirect)} onClick={() => { setSent(false); setError(""); }}>
            重新申请重置链接
          </Link>
        </Button>
      </PassportStep>
    );
  }

  if (stage === "reset") {
    const passwordHint = `至少 ${MIN_PASSWORD_LENGTH} 个字符，建议使用多个词语组合。`;
    return (
      <PassportStep title="设置新密码" description="重置后，已登录的设备需要重新登录。">
        <form method="post" onSubmit={handleReset} className="space-y-4" noValidate>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <div className="field">
            <div className="field-heading">
              <Label htmlFor="password">新密码</Label>
              <button
                type="button"
                className="text-sm text-link"
                aria-pressed={showPassword}
                onClick={() => setShowPassword((visible) => !visible)}
              >
                {showPassword ? "隐藏密码" : "显示密码"}
              </button>
            </div>
            <Input
              id="password"
              ref={passwordRef}
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (fieldErrors.password && Array.from(e.target.value).length >= MIN_PASSWORD_LENGTH) {
                  setFieldErrors((errors) => ({ ...errors, password: undefined }));
                }
                if (fieldErrors.confirm && e.target.value === confirmPassword) {
                  setFieldErrors((errors) => ({ ...errors, confirm: undefined }));
                }
              }}
              onBlur={() => {
                if (password && Array.from(password).length < MIN_PASSWORD_LENGTH) {
                  setFieldErrors((errors) => ({ ...errors, password: `新密码至少需要 ${MIN_PASSWORD_LENGTH} 个字符` }));
                }
              }}
              required
              minLength={MIN_PASSWORD_LENGTH}
              autoComplete="new-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              name="new-password"
              readOnly={loading}
              aria-invalid={fieldErrors.password ? true : undefined}
              aria-describedby={fieldErrors.password ? "password-error password-help" : "password-help"}
            />
            {fieldErrors.password && (
              <p id="password-error" className="field-error" role="alert">
                {fieldErrors.password}
              </p>
            )}
            <p id="password-help" className="field-hint">{passwordHint}</p>
          </div>

          <div className="field">
            <Label htmlFor="confirmPassword">确认新密码</Label>
            <Input
              id="confirmPassword"
              ref={confirmPasswordRef}
              type={showPassword ? "text" : "password"}
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (fieldErrors.confirm && e.target.value === password) {
                  setFieldErrors((errors) => ({ ...errors, confirm: undefined }));
                }
              }}
              onBlur={() => {
                if (confirmPassword && confirmPassword !== password) {
                  setFieldErrors((errors) => ({ ...errors, confirm: "两次输入的密码不一致" }));
                }
              }}
              required
              autoComplete="new-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="done"
              name="confirm-password"
              readOnly={loading}
              aria-invalid={fieldErrors.confirm ? true : undefined}
              aria-describedby={fieldErrors.confirm ? "confirm-password-error" : undefined}
            />
            {fieldErrors.confirm && (
              <p id="confirm-password-error" className="field-error" role="alert">
                {fieldErrors.confirm}
              </p>
            )}
          </div>

          {expiresAt && (
            <p className="field-hint">请在 {new Date(expiresAt).toLocaleString("zh-CN")} 前完成重置。</p>
          )}

          <ActionButton
            type="submit"
            className="w-full"
            state={loading ? "loading" : error || Object.values(fieldErrors).some(Boolean) ? "error" : "idle"}
            labels={{ idle: "重置密码", loading: "重置中…", success: "已重置", error: "重新提交" }}
          />
        </form>
        {backToLogin}
      </PassportStep>
    );
  }

  return (
    <PassportStep title="找回账号">
      {searchParams.get("error") === "INVALID_TOKEN" && <Alert variant="destructive" className="mb-4">
        <AlertTitle>链接无效</AlertTitle>
        <AlertDescription>重置链接已失效或已被使用，请在下方重新申请。</AlertDescription>
      </Alert>}
      <form method="post" onSubmit={handleRequest} className="space-y-4" aria-busy={loading} noValidate>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="field">
          <Label htmlFor="email">邮箱</Label>
          <Input
            id="email"
            ref={emailRef}
            name="email"
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (emailError && e.target.validity.valid) setEmailError("");
            }}
            onBlur={() => {
              if (email && !emailRef.current?.validity.valid) setEmailError("请输入有效的邮箱地址");
            }}
            readOnly={loading}
            required
            autoComplete="email"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            inputMode="email"
            enterKeyHint="send"
            placeholder="you@example.com"
            aria-invalid={emailError ? true : undefined}
            aria-describedby={emailError ? "email-error email-help" : "email-help"}
          />
          {emailError && (
            <p id="email-error" className="field-error" role="alert">
              {emailError}
            </p>
          )}
          <p id="email-help" className="field-hint">仅使用 Passkey 登录的账号还需要恢复码。</p>
        </div>

        <TurnstileVerification verification={verification} />
        <ActionButton
          type="submit"
          className="w-full"
          state={loading ? "loading" : error || emailError || verification.status === "error" ? "error" : "idle"}
          labels={{
            idle: "发送找回邮件",
            loading: verification.waiting ? "正在完成安全验证…" : "发送中…",
            success: "已发送",
            error: "重试发送",
          }}
        />
      </form>
      {backToLogin}
    </PassportStep>
  );
}
