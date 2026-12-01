import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ActionButton, Alert, AlertDescription, Button } from "@cqu-moe/ui";
import { BackupCodes } from "../components/BackupCodes";
import { SecurityPage } from "./AccountSecurity";

export default function RecoveryCodes() {
  const [remaining, setRemaining] = useState<number | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    (async () => {
      const response = await fetch("/api/v1/auth/security/overview", { cache: "no-store", signal: abort.signal });
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      setEnabled(data.allowedActions.includes("manage_recovery_codes"));
      setRemaining(data.recoveryCodesRemaining);
    })().catch(() => { if (!abort.signal.aborted) setError("无法读取恢复码余量"); });
    return () => abort.abort();
  }, []);
  async function regenerate() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/v1/auth/two-factor/generate-backup-codes", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      if (response.status === 403) { window.dispatchEvent(new Event("auth:sudo-ended")); return; }
      if (!response.ok) throw new Error();
      const data = await response.json();
      setCodes(data.backupCodes);
      setRemaining(data.backupCodes.length);
    } catch { setError("重新生成失败，请重试"); }
    finally { setBusy(false); }
  }
  return <SecurityPage title="恢复码" description="无法使用常规验证方式时，使用恢复码登录账号。">
    {remaining === null && !error && <p role="status" className="field-hint">正在读取恢复码…</p>}
    {error && <Alert variant="destructive"><AlertDescription role="alert">{error}</AlertDescription></Alert>}
    {codes ? <BackupCodes codes={codes} onComplete={() => setCodes(null)} /> :
      remaining !== null && (enabled ? <div className="content-panel grid max-w-[34rem] gap-4">
        <p className="security-recovery-count" data-empty={remaining === 0}>剩余 <strong>{remaining}</strong> 枚恢复码</p>
        <p className="field-hint">每个恢复码只能使用一次。重新生成后，所有旧码立即失效。</p>
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton
            onClick={regenerate}
            disabled={busy}
            state={busy ? "loading" : "idle"}
            labels={{ idle: "重新生成恢复码", loading: "正在生成…", success: "已生成", error: "重试生成" }}
          />
        </div>
      </div> : <div className="content-panel grid max-w-[34rem] gap-4">
        <h2>还没有恢复码</h2>
        <p className="field-hint">绑定 Passkey 或身份验证器后，即可领取恢复码。</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="outline"><Link to="/settings/security/two-factor">前往设置二次验证</Link></Button>
        </div>
      </div>)}
  </SecurityPage>;
}
