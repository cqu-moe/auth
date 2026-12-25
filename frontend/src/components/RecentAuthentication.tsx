import { authenticateWithPasskey } from "../lib/passkey-operations";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ActionButton,
  Button,
  Input,
  Label,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@cqu-moe/ui";
import { Fingerprint } from "lucide-react";
import { VerificationCodeInput } from "./VerificationCodeInput";
import { normalizeOtp } from "../lib/two-factor";
import type { AuthenticationRequest } from "../lib/recent-authentication";

export default function RecentAuthentication() {
  const returnFocus = useRef<HTMLElement | null>(null);
  const [pending, setPending] = useState<AuthenticationRequest | null>(null);
  const [password, setPassword] = useState("");
  const [challenge, setChallenge] = useState("");
  const [code, setCode] = useState("");
  const [method, setMethod] = useState("totp");
  const [error, setError] = useState("");
  const [busyAction, setBusyAction] = useState<"password" | "passkey" | null>(null);
  const busyRef = useRef(false);
  const errorId = "recent-authentication-error";
  useEffect(() => {
    const listener = (event: Event) => {
      const request = (event as CustomEvent<AuthenticationRequest>).detail;
      if (document.activeElement instanceof HTMLElement) returnFocus.current = document.activeElement;
      setPending((previous) => { previous?.resolve(false); return request; });
      setMethod(request.methods && !request.methods.includes("totp") ? "backup-code" : "totp");
      setPassword(""); setChallenge(request.challenge ?? ""); setCode(""); setError(request.error ?? "");
    };
    window.addEventListener("auth:verify", listener);
    return () => window.removeEventListener("auth:verify", listener);
  }, []);
  if (!pending) return null;
  const busy = busyAction !== null;
  const allows = (method: string) => !pending.methods || pending.methods.includes(method);
  const finish = (verified: boolean) => { pending.resolve(verified); setPending(null); setPassword(""); setCode(""); };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const factorValue = challenge
      ? method === "totp" ? normalizeOtp(code) : code.trim()
      : password;
    if (!factorValue || (challenge && method === "totp" && factorValue.length !== 6)) {
      setError(challenge
        ? method === "totp" ? "请输入六位验证码" : "请输入备用恢复码"
        : "请输入当前密码");
      return;
    }
    busyRef.current = true; setBusyAction("password"); setError("");
    try {
      const response = await fetch(`/api/v1/auth/security/${challenge ? "complete" : "challenge"}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(challenge ? { challenge, method, code: factorValue } : { password, purpose: pending.purpose }),
      });
      const result = await response.json();
      setPassword("");
      if (result.code === "PASSWORD_RESET_REQUIRED") {
        const session = await import("../lib/auth-client").then(({ authClient }) => authClient.getSession());
        finish(false);
        const email = session.data?.user.email;
        window.dispatchEvent(new CustomEvent("auth:password-reset-required", { detail: { email, resetReason: result.message,
          resetResendAt: Date.now() + (result.retryAfter ?? 60) * 1000 } }));
        return;
      }
      if (!response.ok) { setChallenge(""); setCode(""); setError(result.message ?? "验证失败，请重新输入密码"); return; }
      if (result.verified) finish(true);
      else setChallenge(result.challenge);
    } catch { setError("网络错误，请重试"); }
    finally { busyRef.current = false; setBusyAction(null); }
  };
  const verifyPasskey = async () => {
    if (busyRef.current) return;
    busyRef.current = true; setBusyAction("passkey"); setError("");
    try {
      await authenticateWithPasskey(pending.purpose);
      finish(true);
    } catch (error) { setError(error instanceof Error ? error.message : "Passkey 验证未完成，请重试"); }
    finally { busyRef.current = false; setBusyAction(null); }
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) finish(false); }}>
    <DialogContent className="max-w-sm" showCloseButton={!busy}
      onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
      onPointerDownOutside={event => event.preventDefault()}
      onCloseAutoFocus={event => {
        if (returnFocus.current?.isConnected) { event.preventDefault(); returnFocus.current.focus(); }
      }}>
      <DialogHeader>
        <DialogTitle>验证身份后继续</DialogTitle>
        <DialogDescription>{pending.purpose === "admin" ? "管理验证在 5 分钟内有效。" : pending.purpose === "sudo" ? "验证后，15 分钟内可以管理账号安全。" : "请确认是你本人发起了这次操作。"}</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="grid gap-4" noValidate>
        {challenge ? <>
          <div className="field">
            <Label htmlFor="recent-factor">验证方式</Label>
            <select
              id="recent-factor"
              name="method"
              value={method}
              disabled={busy}
              onChange={e => {
                setMethod(e.target.value);
                setCode("");
                setError("");
              }}
            >
              {allows("totp") && <option value="totp">身份验证器</option>}
              <option value="backup-code">备用恢复码</option>
            </select>
          </div>
          <div className="field">
            <Label htmlFor="recent-code">{method === "totp" ? "验证码" : "备用恢复码"}</Label>
            {method === "totp" ? (
              <VerificationCodeInput
                id="recent-code"
                value={code}
                onChange={(value) => {
                  setCode(value);
                  setError("");
                }}
                disabled={busy}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? errorId : undefined}
              />
            ) : (
              <Input
                id="recent-code"
                name="code"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={code}
                onChange={e => {
                  setCode(e.target.value);
                  setError("");
                }}
                required
                disabled={busy}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? errorId : undefined}
              />
            )}
          </div>
        </> : allows("password") && <>
          <div className="field">
            <Label htmlFor="recent-password">当前密码</Label>
            <Input
              id="recent-password"
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={e => {
                setPassword(e.target.value);
                setError("");
              }}
              required
              disabled={busy}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? errorId : undefined}
            />
          </div>
        </>}
        {error && <p id={errorId} role="alert" className="text-sm text-destructive">{error}{error.includes("设置") && <a className="underline" href="/settings/security/two-factor"> 前往安全设置</a>}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => finish(false)}>取消</Button>
          {(challenge || allows("password")) && <ActionButton
            type="submit"
            className="flex-1"
            disabled={busy}
            state={busyAction === "password" ? "loading" : error ? "error" : "idle"}
            labels={{
              idle: "验证并继续",
              loading: "正在验证…",
              success: "已验证",
              error: "重新验证",
            }}
          />}
        </div>
      </form>
      {allows("passkey") && <Button type="button" variant="outline" className="w-full"
        disabled={busy} aria-busy={busyAction === "passkey"} onClick={() => void verifyPasskey()}>
        <Fingerprint aria-hidden="true" />{busyAction === "passkey" ? "正在验证 Passkey…" : "使用 Passkey 验证"}
      </Button>}
    </DialogContent>
  </Dialog>;
}
