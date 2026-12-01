import { useLoginCompletion } from "../lib/use-login-completion";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { FormEvent, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  ActionButton,
  Input,
  Label,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@cqu-moe/ui";
import PassportStep from "../components/PassportStep";
import { VerificationCodeInput } from "../components/VerificationCodeInput";
import { authClient } from "../lib/auth-client";
import {
  sanitizePostLoginRedirect,
  withRedirectParam,
} from "../lib/post-login-redirect";
import { normalizeOtp } from "../lib/two-factor";
import {
  getLoginChallengeError,
  loginChallengeMethods,
  verifyLoginChallenge,
  type LoginChallengeActions,
  type LoginChallengeError,
  type LoginChallengeMethod,
} from "../lib/two-factor-challenge";

const nativeTwoFactorActions: LoginChallengeActions = {
  verifyTotp: (input) => authClient.twoFactor.verifyTotp(input, { disableSignal: true }),
  verifyBackupCode: (input) => authClient.twoFactor.verifyBackupCode(input, { disableSignal: true }),
};

export default function TwoFactorChallenge({ methods = ["totp"], onRestart }: { methods?: string[]; onRestart?: () => void } = {}) {
  const handoff = useAuthHandoff();
  const [searchParams] = useSearchParams();
  const postLoginRedirect = sanitizePostLoginRedirect(searchParams.get("redirect"));
  const completion = useLoginCompletion(handoff.go, postLoginRedirect);
  const [method, setMethod] = useState<LoginChallengeMethod>(methods.includes("totp") ? "totp" : "backup-code");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [challengeExpired, setChallengeExpired] = useState(false);
  const [loading, setLoading] = useState(false);
  const loadingRef = useRef(false);
  const errorId = "two-factor-challenge-error";
  const showError = (responseError: LoginChallengeError, fallback: string) => {
    const mapped = getLoginChallengeError(responseError, fallback);
    setChallengeExpired(mapped.expired);
    setError(mapped.message);
  };

  const selectMethod = (nextMethod: string) => {
    if (nextMethod === method || loadingRef.current) return;
    setMethod(nextMethod as LoginChallengeMethod);
    setCode("");
    setError("");
    setChallengeExpired(false);
  };

  const handleVerify = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (loadingRef.current || challengeExpired) return;
    setError("");
    setChallengeExpired(false);

    const value = method === "backup-code" ? code.trim() : normalizeOtp(code);
    if (!value || (method === "totp" && value.length !== 6)) {
      setError(method === "backup-code" ? "请输入备用恢复码" : "请输入六位验证码");
      return;
    }

    setLoading(true);
    loadingRef.current = true;
    try {
      const result = await verifyLoginChallenge(
        nativeTwoFactorActions,
        method,
        value,
        false
      );

      if (result.error) {
        showError(result.error, "验证失败，请重试");
        return;
      }
      await completion.finish(result.data);
    } catch {
      setError("网络错误，请检查连接后重试");
    } finally {
      if (handoff.canRetry()) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  };

  const isBackupCode = method === "backup-code";
  const fieldLabel = isBackupCode ? "备用恢复码" : "六位验证码";
  const fieldHint = isBackupCode
    ? "输入启用二次验证时保存的备用恢复码。每条只能使用一次。"
    : "打开身份验证器 App，输入当前显示的 6 位数字。";

  return (
    <PassportStep title="二次验证" description="选择一种方式完成登录。">
      {methods.includes("passkey") && <ActionButton
        type="button" variant="outline" className="mb-6 w-full" disabled={loading} state={loading ? "loading" : "idle"}
        labels={{ idle: "使用 Passkey 验证", loading: "验证中…", success: "已验证", error: "重试验证" }}
        onClick={async () => {
          if (loadingRef.current) return;
          loadingRef.current = true;
          setLoading(true);
          setError("");
          try {
            const result = await authClient.signIn.passkey();
            if (result.error) { showError(result.error, "Passkey 验证未完成"); return; }
            await completion.finish(result.data);
          } catch { setError("Passkey 验证未完成，请重试"); }
          finally {
            if (handoff.canRetry()) { loadingRef.current = false; setLoading(false); }
          }
        }}
      />}
      <Tabs value={method} onValueChange={selectMethod}>
        <TabsList aria-label="验证方式" className="w-full">
          {loginChallengeMethods.filter(({ value }) => value !== "totp" || methods.includes("totp")).map(({ value, label }) => (
            <TabsTrigger key={value} value={value} className="min-h-11 flex-1" disabled={loading}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={method} className="mt-5">
          <form id="two-factor-challenge" method="post" onSubmit={handleVerify} className="space-y-4" aria-busy={loading} noValidate>
            <div className="field" key={method}>
              <Label htmlFor="twoFactorCode">{fieldLabel}</Label>
              {isBackupCode ? (
                <Input
                  id="twoFactorCode"
                  name="backupCode"
                  value={code}
                  onChange={(event) => { setCode(event.target.value); if (!challengeExpired) setError(""); }}
                  inputMode="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  disabled={challengeExpired}
                  readOnly={loading}
                  placeholder="输入备用恢复码"
                  aria-invalid={Boolean(error)}
                  aria-describedby={error ? `${errorId} two-factor-code-help` : "two-factor-code-help"}
                />
              ) : (
                <VerificationCodeInput
                  id="twoFactorCode"
                  value={code}
                  onChange={(value) => {
                    setCode(value);
                    if (!challengeExpired) setError("");
                  }}
                  disabled={challengeExpired}
                  readOnly={loading}
                  aria-invalid={Boolean(error)}
                  aria-describedby={error ? `${errorId} two-factor-code-help` : "two-factor-code-help"}
                />
              )}
              <div aria-live="polite">
                {error && <p className="field-error" id={errorId}>
                  <span>{error}{challengeExpired && <> <Link to={withRedirectParam("/login", postLoginRedirect)} className="underline">返回登录</Link></>}</span>
                </p>}
              </div>
              <p id="two-factor-code-help" className="field-hint">{fieldHint}</p>
            </div>

            <ActionButton
              type="submit"
              className="w-full"
              disabled={loading || challengeExpired}
              state={loading ? "loading" : error ? "error" : "idle"}
              labels={{
                idle: "完成验证",
                loading: "验证中…",
                success: "已验证",
                error: "重试验证",
              }}
            />
          </form>
        </TabsContent>
      </Tabs>
      {onRestart && <button type="button" onClick={onRestart} className="mt-4 text-sm text-link">返回登录</button>}
    </PassportStep>
  );
}
