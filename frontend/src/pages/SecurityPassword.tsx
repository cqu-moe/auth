import { useEffect, useState } from "react";
import { Button, Input, Label } from "@cqu-moe/ui";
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    securityRequest<{ data: Overview }>("security/overview")
      .then(({ data }) => {
        if (active) setInfo(data);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, []);
  async function save(remove: boolean) {
    if (!info || busy) return;
    if (!remove && (Array.from(password).length < 15 || repeat !== password)) {
      setError(repeat !== password ? "两次输入的密码不一致" : "新密码至少需要 15 个字符");
      return;
    }
    setBusy(true);
    setError("");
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
      setBusy(false);
    }
  }
  return (
    <SecurityPage title="登录密码">
      {error && <p role="alert">{error}</p>}
      {info && (
        <>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void save(false);
            }}
          >
            <Label htmlFor="new-password">新密码</Label>
            <Input
              id="new-password"
              type="password"
              required
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <p>至少 15 个字符，并通过泄露密码检测。</p>
            <Label htmlFor="repeat-password">再次输入新密码</Label>
            <Input
              id="repeat-password"
              type="password"
              required
              autoComplete="new-password"
              value={repeat}
              onChange={(e) => setRepeat(e.target.value)}
            />
            <Button disabled={busy}>{info.hasPassword ? "修改密码" : "设置首个密码"}</Button>
          </form>
          {info.hasPassword && info.disabledReasons?.delete_password && <p className="mt-4 text-sm text-muted-foreground">{info.disabledReasons.delete_password}</p>}
          {info.allowedActions.includes("delete_password") && (
            <section className="mt-6 space-y-3">
              {confirm && <p>删除后需要使用 Passkey 登录。已发出的密码重置链接和所有旧会话将失效。</p>}
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() => (confirm ? void save(true) : setConfirm(true))}
              >
                {confirm ? "确认删除密码" : "删除密码"}
              </Button>
              {confirm && (
                <Button variant="outline" onClick={() => setConfirm(false)}>
                  取消
                </Button>
              )}
            </section>
          )}
        </>
      )}
    </SecurityPage>
  );
}
