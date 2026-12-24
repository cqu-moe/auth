import { useEffect, useState } from "react";
import { ActionButton, Alert, AlertDescription, Button, Input, Label } from "@cqu-moe/ui";
import { SecurityPage } from "./AccountSecurity";
import { securityRequest } from "../lib/security-request";
import { authenticateWithPasskey } from "../lib/passkey-operations";
import { authClient } from "../lib/auth-client";

type Overview = { hasPassword: boolean; allowedActions: string[]; disabledReasons: Record<string, string>; sudoMethod: string };
export default function SecurityPassword() {
  const [info, setInfo] = useState<Overview | null>(null);
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [action, setAction] = useState<"save" | "delete" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const busy = action !== null;
  const [error, setError] = useState("");
  const [fieldError, setFieldError] = useState<"new-password" | "repeat-password" | "">("");
  useEffect(() => {
    let active = true;
    securityRequest<{ data: Overview }>("security/overview")
      .then(({ data }) => {
        if (active) setInfo(data);
      })
      .catch(() => {
        if (active) setError("无法读取登录方式");
      });
    return () => {
      active = false;
    };
  }, [attempt]);
  async function save(remove: boolean) {
    if (!info || busy) return;
    const tooShort = Array.from(password).length < 15;
    if (!remove && (tooShort || repeat !== password)) {
      const field = tooShort ? "new-password" : "repeat-password";
      setError(tooShort ? "新密码至少需要 15 个字符" : "两次输入的密码不一致");
      setFieldError(field);
      document.getElementById(field)?.focus();
      return;
    }
    setAction(remove ? "delete" : "save");
    setConfirm(remove);
    setError("");
    setFieldError("");
    try {
      if ((remove || !info.hasPassword) && info.sudoMethod !== "passkey")
        await authenticateWithPasskey("sudo");
      if (remove) await securityRequest("security/password", { confirm: true }, "DELETE");
      else
        await securityRequest(
          info.sudoMethod === "passkey" || !info.hasPassword
            ? "security/passkey/change-password"
            : "change-password",
          { newPassword: password },
        );
      setPassword("");
      setRepeat("");
      window.dispatchEvent(new Event("auth:sudo-ended"));
      await authClient.getSession();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败，请重试");
    } finally {
      setAction(null);
    }
  }
  return (
    <SecurityPage title="登录密码">
      {!info && !error && <p role="status" className="field-hint">正在读取登录方式…</p>}
      {error && !fieldError && <Alert variant="destructive"><AlertDescription>
        <p id="password-error" role="alert">{error}</p>
      </AlertDescription></Alert>}
      {!info && error && <Button variant="outline" onClick={() => { setError(""); setAttempt(n => n + 1); }}>重新加载</Button>}
      {info && (
        <>
          <form
            className="grid max-w-lg gap-5"
            method="post"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void save(false);
            }}
          >
            <div className="grid gap-4">
              <div className="field">
                <Label htmlFor="new-password">新密码</Label>
                <Input
                  id="new-password"
                  name="new-password"
                  type="password"
                  required
                  minLength={15}
                  disabled={busy}
                  autoComplete="new-password"
                  aria-describedby={fieldError === "new-password" ? "new-password-help new-password-error" : "new-password-help"}
                  aria-invalid={fieldError === "new-password" || undefined}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setFieldError("");
                    setError("");
                  }}
                />
                <p id="new-password-help" className="field-hint">至少 15 个字符，请使用未在其他网站用过的密码。</p>
                {fieldError === "new-password" && <p id="new-password-error" role="alert" className="field-error">{error}</p>}
              </div>
              <div className="field">
                <Label htmlFor="repeat-password">再次输入新密码</Label>
                <Input
                  id="repeat-password"
                  name="repeat-password"
                  type="password"
                  required
                  minLength={15}
                  disabled={busy}
                  autoComplete="new-password"
                  aria-describedby={fieldError === "repeat-password" ? "repeat-password-error" : undefined}
                  aria-invalid={fieldError === "repeat-password" || undefined}
                  value={repeat}
                  onChange={(e) => {
                    setRepeat(e.target.value);
                    setFieldError("");
                    setError("");
                  }}
                />
                {fieldError === "repeat-password" && <p id="repeat-password-error" className="field-error" role="alert">{error}</p>}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ActionButton
                type="submit"
                disabled={busy}
                state={action === "save" ? "loading" : error && !confirm && !fieldError ? "error" : "idle"}
                labels={{ idle: info.hasPassword ? "修改密码" : "设置首个密码", loading: "正在保存…", success: "已保存", error: "重试保存" }}
              />
            </div>
          </form>
          {info.hasPassword && info.disabledReasons?.delete_password && <p className="field-hint">{info.disabledReasons.delete_password}</p>}
          {info.allowedActions.includes("delete_password") && (
            <section className="grid gap-3 border-t border-border pt-5">
              <div>
                <h3>删除密码</h3>
                <p>删除后需要使用 Passkey 登录，已发出的密码重置链接和所有设备上的登录状态将失效。</p>
              </div>
              {confirm && <div className="rounded-md border border-border bg-warning-soft p-4" role="alert"><p>确认后无法撤销，请确保已添加可用的 Passkey。</p></div>}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={confirm ? "destructive" : "outline"}
                  disabled={busy}
                  aria-busy={action === "delete"}
                  onClick={() => (confirm ? void save(true) : setConfirm(true))}
                >
                  {action === "delete" ? "正在删除密码…" : confirm ? "确认删除密码" : "删除密码"}
                </Button>
                {confirm && (
                  <Button variant="outline" disabled={busy} onClick={() => { setConfirm(false); if (!fieldError) setError(""); }}>
                    取消
                  </Button>
                )}
              </div>
            </section>
          )}
        </>
      )}
    </SecurityPage>
  );
}
