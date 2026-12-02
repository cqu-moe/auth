import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { ActionButton, Alert, AlertDescription } from "@cqu-moe/ui";
import { BackupCodes } from "./BackupCodes";
import SettingsCard from "./SettingsCard";

export default function RecoveryCodeSettings() {
  const [remaining, setRemaining] = useState<number | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === "#recovery-codes") document.getElementById("recovery-codes")?.focus();
  }, [hash]);

  useEffect(() => {
    const abort = new AbortController();
    (async () => {
      const response = await fetch("/api/v1/auth/security/overview", { cache: "no-store", signal: abort.signal });
      if (response.status === 403) { window.dispatchEvent(new Event("auth:sudo-ended")); return; }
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
  return <SettingsCard title="恢复码" headingId="recovery-codes">
    {remaining === null && !error && <p role="status" className="field-hint">正在读取恢复码…</p>}
    {error && <Alert variant="destructive"><AlertDescription role="alert">{error}</AlertDescription></Alert>}
    {codes ? <BackupCodes codes={codes} onComplete={() => setCodes(null)} /> :
      remaining !== null && (enabled ? <div className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="security-recovery-count" data-empty={remaining === 0}>剩余 <strong>{remaining}</strong> 枚恢复码</p>
          <ActionButton
            variant="outline"
            onClick={regenerate}
            disabled={busy}
            state={busy ? "loading" : "idle"}
            labels={{ idle: "重新生成恢复码", loading: "正在生成…", success: "已生成", error: "重试生成" }}
          />
        </div>
        <p className="field-hint">每枚恢复码可用于二次验证一次。重新生成后，所有旧码立即失效。</p>
      </div> : <p className="field-hint">绑定 Passkey 或身份验证器后，即可领取恢复码。</p>)}
  </SettingsCard>;
}
