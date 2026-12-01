import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@cqu-moe/ui";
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
  return <SecurityPage title="恢复码">
    {error && <p role="alert">{error}</p>}
    {codes ? <BackupCodes codes={codes} onComplete={() => setCodes(null)} /> :
      remaining !== null && (enabled ? <div className="space-y-4">
        <p>剩余 {remaining} 枚恢复码。重新生成后，所有旧码立即失效。</p>
        <Button onClick={regenerate} disabled={busy}>重新生成恢复码</Button>
      </div> : <Link to="/settings/security/two-factor">绑定 Passkey 或身份验证器后即可领取恢复码</Link>)}
  </SecurityPage>;
}
