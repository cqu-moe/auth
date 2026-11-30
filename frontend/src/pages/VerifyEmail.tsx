import { refreshLoginSession } from "../lib/refresh-login-session";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { TURNSTILE_TOKEN_HEADER } from "../../../shared/turnstile";
import { useTurnstile } from "../lib/use-turnstile";
import TurnstileVerification from "../components/TurnstileVerification";
import { FormEvent, useEffect, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { AlertCircle, Mail } from "lucide-react";
import { ActionButton, Button, Label } from "@cqu-moe/ui";
import PassportStep from "../components/PassportStep";
import { VerificationCodeInput } from "../components/VerificationCodeInput";
import { authClient } from "../lib/auth-client";
import { completeEmailVerification } from "../lib/email-verification-flow";
import {
  sanitizePostLoginRedirect,
  withRedirectParam,
} from "../lib/post-login-redirect";
import { refetchOnReturn } from "../lib/refetch-on-return";
import { mapAuthError, normalizeOtp } from "../lib/two-factor";

type SendStatus = "idle" | "sending" | "sent" | "error";

export default function VerifyEmail() {
  const verification = useTurnstile("email-verification");
  const handoff = useAuthHandoff();
  const [searchParams] = useSearchParams();
  const postLoginRedirect = sanitizePostLoginRedirect(searchParams.get("redirect"));
  const { data: session, refetch: refetchSession } = authClient.useSession();
  const [resendRequested, setResendRequested] = useState(false);
  const [otp, setOtp] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [sendStatus, setSendStatus] = useState<SendStatus>("idle");
  const [verificationError, setVerificationError] = useState("");
  const [sendError, setSendError] = useState("");
  const [signOutError, setSignOutError] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const [resendHttpStarted, setResendHttpStarted] = useState(false);
  const verifyingRef = useRef(false);
  const sendingRef = useRef(false);
  const signingOutRef = useRef(false);
  const resendHttpRef = useRef(false);
  const resendRunRef = useRef(0);
  const pendingEmail = useLocation().state?.registrationEmail;
  const user = session?.user ?? (typeof pendingEmail === "string" ? { email: pendingEmail } : undefined);

  const handleVerify = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (verifyingRef.current) return;
    const code = normalizeOtp(otp);
    if (code.length !== 6) {
      setVerificationError("输入邮件中的 6 位数字验证码");
      return;
    }
    if (!user?.email) {
      setVerificationError("无法读取当前登录邮箱，请退出后重新登录");
      return;
    }

    if (resendHttpRef.current) return;
    if (sendingRef.current) {
      resendRunRef.current += 1;
      verification.cancelPending();
      setSendStatus("idle");
    }
    setResendRequested(false);

    setVerificationError("");
    verifyingRef.current = true;
    setVerifying(true);
    let confirmed = false;
    try {
      const authError = await completeEmailVerification(
        {
          verifyEmail: (input) => authClient.emailOtp.verifyEmail(input),
          refreshSession: async () => {
            if (!session) return;
            const latest = await refreshLoginSession();
            if (!latest.user.emailVerified) throw new Error("邮箱验证状态未更新");
          },
        },
        user.email,
        code
      );

      if (authError) {
        setVerificationError(
          mapAuthError(
            authError.code,
            authError.message ?? "邮箱验证码验证失败，请重新输入"
          )
        );
        return;
      }

      if (!session) handoff.go(withRedirectParam("/login", postLoginRedirect));
      confirmed = true;
    } catch {
      setVerificationError("网络错误，请检查连接后重试");
    } finally {
      if (!confirmed && handoff.canRetry()) {
        verifyingRef.current = false;
        setVerifying(false);
      }
    }
  };

  useEffect(() => refetchOnReturn(() => refetchSession()), [refetchSession]);

  const handleResend = async () => {
    if (verifyingRef.current || sendingRef.current) return;
    if (!user?.email) {
      setSendStatus("error");
      setSendError("无法读取当前登录邮箱，请退出后重新登录");
      return;
    }

    setSendStatus("sending");
    setSendError("");
    sendingRef.current = true;
    setResendRequested(true);
    const resendRun = ++resendRunRef.current;
    let verificationToken: string | null = null;
    try {
      verificationToken = await verification.getToken();
      if (!verificationToken) return;
      if (resendRunRef.current !== resendRun) return;
      resendHttpRef.current = true;
      setResendHttpStarted(true);
      const { error: authError } = await authClient.emailOtp.sendVerificationOtp({
        email: user.email,
        type: "email-verification",
      }, { headers: { [TURNSTILE_TOKEN_HEADER]: verificationToken } });

      if (authError) {
        setSendStatus("error");
        setSendError(mapAuthError(authError.code, authError.message ?? "验证码发送失败，请稍后重试"));
        return;
      }

      setSendStatus("sent");
      setResendRequested(false);
    } catch {
      setSendStatus("error");
      setSendError("网络错误，请检查连接后重试");
    } finally {
      if (verificationToken) verification.reset();
      sendingRef.current = false;
      if (resendRunRef.current === resendRun) {
        resendHttpRef.current = false;
        setResendHttpStarted(false);
        setSendStatus(current => current === "sending" ? "idle" : current);
      }
    }
  };

  const handleSignOut = async () => {
    if (signingOutRef.current) return;
    signingOutRef.current = true;
    setSigningOut(true);
    setSignOutError("");
    try {
      await authClient.signOut();
      handoff.go(withRedirectParam("/login", postLoginRedirect));
    } catch {
      setSignOutError("退出失败，请检查网络后重试");
    } finally {
      if (handoff.canRetry()) {
        signingOutRef.current = false;
        setSigningOut(false);
      }
    }
  };

  return (
    <PassportStep title="输入邮箱验证码" description="最后一步：验证你的邮箱地址。">
      <div className="mb-5 flex items-center gap-3">
        <div className="icon-tile h-10 w-10 rounded-lg bg-muted text-foreground">
          <Mail aria-hidden="true" size={20} />
        </div>
        <p className="text-sm leading-6 text-muted-foreground">
          输入发送至以下邮箱的 6 位验证码。验证码 5 分钟内有效。
          <span className="mt-1 block break-all font-medium text-foreground">
            {user?.email ?? "当前登录邮箱"}
          </span>
        </p>
      </div>

      <form onSubmit={handleVerify} className="space-y-4" aria-busy={verifying} noValidate>
        <div className="field">
          <Label htmlFor="email-verification-otp">六位验证码</Label>
          <VerificationCodeInput
            id="email-verification-otp"
            name="otp"
            value={otp}
            onChange={(value) => {
              setOtp(value);
              setVerificationError("");
            }}
            readOnly={verifying}
            aria-invalid={Boolean(verificationError)}
            aria-describedby={
              verificationError ? "email-verification-error" : "email-verification-help"
            }
          />
          {!verificationError && (
            <p id="email-verification-help" className="field-hint">
              仅输入邮件中的数字
            </p>
          )}
          {verificationError && (
            <p id="email-verification-error" className="field-error" role="alert">
              <AlertCircle aria-hidden="true" />
              {verificationError}
            </p>
          )}
        </div>

        <ActionButton
          type="submit"
          className="w-full"
          disabled={resendHttpStarted || verifying}
          state={verifying ? "loading" : verificationError ? "error" : "idle"}
          labels={{
            idle: "验证并继续",
            loading: "验证中…",
            success: "已验证",
            error: "重新验证",
          }}
        />
      </form>

      {resendRequested && <TurnstileVerification verification={verification} />}

      <div className="mt-5 flex min-h-11 items-center justify-center gap-1 text-sm text-muted-foreground">
        <span>没有收到？</span>
        <ActionButton
          type="button"
          variant="link"
          size="sm"
          onClick={() => void handleResend()}
          disabled={verifying}
          state={sendStatus === "sending" ? "loading" : verification.status === "error" ? "error" : "idle"}
          labels={{ idle: "重新发送验证码", loading: verification.waiting ? "正在完成安全验证…" : "发送中…", success: "已发送", error: "重试发送" }}
        />
      </div>

      <div className="min-h-5 text-center text-sm" aria-live="polite">
        {sendStatus === "sent" && (
          <p className="text-success">新验证码已发送，请检查收件箱。</p>
        )}
        {sendStatus === "error" && (
          <p className="text-destructive" role="alert">{sendError}</p>
        )}
      </div>

      {signOutError && (
        <p className="mt-2 text-center text-sm text-destructive" role="alert">
          {signOutError}
        </p>
      )}

      <div className="mt-5 border-t border-border pt-3 text-center">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void handleSignOut()}
          disabled={verifying || sendStatus === "sending" || signingOut}
        >
          退出当前账户
        </Button>
      </div>
    </PassportStep>
  );
}
