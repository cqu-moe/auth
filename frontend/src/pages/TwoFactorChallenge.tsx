import { useLoginCompletion } from "../lib/use-login-completion";
import { useAuthHandoff } from "../lib/use-auth-handoff";
import { usePasskeyLogin } from "../lib/use-flow-passkey";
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
  type LoginChallengeResult,
} from "../lib/two-factor-challenge";

const nativeTwoFactorActions: LoginChallengeActions = {
  verifyTotp: (input) => authClient.twoFactor.verifyTotp(input, { disableSignal: true }),
  verifyBackupCode: (input) => authClient.twoFactor.verifyBackupCode(input, { disableSignal: true }),
};

export default function TwoFactorChallenge({ methods = ["totp"], onRestart }: { methods?: string[]; onRestart?: () => void } = {}) {
  const handoff = useAuthHandoff();
  const signInWithPasskey = usePasskeyLogin(handoff.canRetry);
  const [searchParams] = useSearchParams();
  const postLoginRedirect = sanitizePostLoginRedirect(searchParams.get("redirect"));
  const beginLogin = useLoginCompletion(handoff, postLoginRedirect);
  const [method, setMethod] = useState<LoginChallengeMethod>(methods.includes("totp") ? "totp" : "backup-code");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [challengeExpired, setChallengeExpired] = useState(false);
  const [action, setAction] = useState<"passkey" | "code" | null>(null);
  const [passkeyError, setPasskeyError] = useState("");
  const loading = action !== null;
  const loadingRef = useRef(false);
  const errorId = "two-factor-challenge-error";
  const showError = (responseError: LoginChallengeError, fallback: string, passkey: boolean) => {
    const mapped = getLoginChallengeError(responseError, fallback);
    setChallengeExpired(mapped.expired);
    if (passkey && !mapped.expired) setPasskeyError(mapped.message);
    else setError(mapped.message);
  };

  const selectMethod = (nextMethod: string) => {
    if (nextMethod === method || loadingRef.current || challengeExpired) return;
    setMethod(nextMethod as LoginChallengeMethod);
    setCode("");
    setError("");
    setPasskeyError("");
  };

  async function verify(action: "passkey" | "code", request: () => Promise<LoginChallengeResult | undefined>, fallback: string, networkError: string) {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setAction(action);
    setPasskeyError("");
    setError("");
    const finish = beginLogin();
    try {
      const result = await request();
      if (!result) return;
      if (result.error) {
        if (handoff.canRetry()) showError(result.error, fallback, action === "passkey");
      } else await finish(result.data);
    } catch {
      if (handoff.canRetry()) {
        if (action === "passkey") setPasskeyError(networkError);
        else setError(networkError);
      }
    } finally {
      if (handoff.canRetry()) {
        loadingRef.current = false;
        setAction(null);
      }
    }
  }

  const handleVerify = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (loadingRef.current || challengeExpired) return;
    setPasskeyError("");
    const value = method === "backup-code" ? code.trim() : normalizeOtp(code);
    if (!value || (method === "totp" && value.length !== 6)) {
      setError(method === "backup-code" ? "请输入备用恢复码" : "请输入六位验证码");
      return;
    }
    return verify("code", () => verifyLoginChallenge(nativeTwoFactorActions, method, value, false),
      "验证失败，请重试", "网络错误，请检查连接后重试");
  };

  const isBackupCode = method === "backup-code";
  const fieldLabel = isBackupCode ? "备用恢复码" : "六位验证码";
  const fieldHint = isBackupCode
    ? "输入启用二次验证时保存的备用恢复码。每条只能使用一次。"
    : "打开身份验证器 App，输入当前显示的 6 位数字。";

  return (
    <PassportStep title="二次验证" description="选择一种方式完成登录。">
      {methods.includes("passkey") && <div className="mb-6">
        <ActionButton
          type="button" variant="outline" className="w-full" disabled={loading || challengeExpired} state={action === "passkey" ? "loading" : "idle"}
          labels={{ idle: "使用 Passkey 验证", loading: "验证中…", success: "已验证", error: "重试验证" }}
          onClick={() => verify("passkey", signInWithPasskey, "Passkey 验证未完成", "Passkey 验证未完成，请重试")}
        />
        {passkeyError && <p role="alert" className="field-error mt-2">{passkeyError}</p>}
      </div>}
      <Tabs value={method} onValueChange={selectMethod}>
        <TabsList aria-label="验证方式" className="w-full">
          {loginChallengeMethods.filter(({ value }) => value !== "totp" || methods.includes("totp")).map(({ value, label }) => (
            <TabsTrigger key={value} value={value} className="min-h-11 flex-1" disabled={loading || challengeExpired}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={method} className="mt-5">
          <form id="two-factor-challenge" method="post" onSubmit={handleVerify} className="space-y-4" aria-busy={action === "code"} noValidate>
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
                  <span>{error}{challengeExpired && !onRestart && <> <Link to={withRedirectParam("/login", postLoginRedirect)} className="underline">返回登录</Link></>}</span>
                </p>}
              </div>
              <p id="two-factor-code-help" className="field-hint">{fieldHint}</p>
            </div>

            <ActionButton
              type="submit"
              className="w-full"
              disabled={loading || challengeExpired}
              state={action === "code" ? "loading" : error && !challengeExpired ? "error" : "idle"}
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
      {onRestart && <button type="button" disabled={loading} onClick={onRestart} className="mt-4 text-sm text-link">返回登录</button>}
    </PassportStep>
  );
}
