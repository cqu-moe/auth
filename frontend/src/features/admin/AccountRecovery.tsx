import { useState } from "react";
import { ActionButton, Button, Input, Label } from "@cqu-moe/ui";
import { requestAuthentication } from "../../lib/recent-authentication";
import { Modal } from "./ui";

export function AccountRecovery({ user, onClose }: { user: { id: string; name: string; email: string }; onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const reset = async () => {
    setBusy(true); setError("");
    try {
      if (!await requestAuthentication("admin")) return;
      const response = await fetch("/api/v1/auth/admin/reset-authentication", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: user.id }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message ?? "重置未完成，请重试");
      setPassword(result.password);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "重置未完成，请重试"); }
    finally { setBusy(false); }
  };
  const close = () => { if (busy) return; setPassword(""); onClose(); };
  return <Modal title="重置全部认证" description={`${user.name} · ${user.email}`} onClose={close} footer={<>
    <Button variant="outline" onClick={close} disabled={busy}>{password ? "已保存，关闭" : "取消"}</Button>
    {!password && <ActionButton variant="destructive" onClick={reset} disabled={busy} state={busy ? "loading" : "idle"} labels={{ idle: "确认重置", loading: "正在重置…", success: "已重置", error: "重试重置" }} />}
  </>}>
    {password ? <div className="space-y-3">
      <p className="text-sm">请保存新密码并交给用户。关闭后无法再次查看。</p>
      <Label htmlFor="recovery-password">新密码</Label>
      <Input id="recovery-password" value={password} readOnly autoComplete="off" />
      <Button variant="outline" onClick={async () => { try { await navigator.clipboard.writeText(password); setCopied(true); } catch { setError("复制失败，请手动保存新密码"); } }}>{copied ? "已复制" : "复制密码"}</Button>
    </div> : <div className="space-y-3 text-sm">
      <p>重置后将生成新密码，所有设备都需要重新登录。</p>
      <p className="text-muted-foreground">旧密码、Passkey、身份验证器、恢复码、信任设备及设备访问凭据将作废。学校绑定、业务权益和后台同步保留。</p>
    </div>}
    {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
  </Modal>;
}
