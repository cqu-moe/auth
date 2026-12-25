import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { ActionButton, Alert, AlertDescription, Button } from "@cqu-moe/ui";
import { pendingCodeRegeneration, regenerateRecoveryCodes } from "../lib/save-issued-codes";
import { authClient } from "../lib/auth-client";
import SettingsCard from "./SettingsCard";

export default function RecoveryCodeSettings() {
  const [overview, setOverview] = useState<{ allowedActions: string[]; recoveryCodesRemaining: number } | null>(null);
  const userId = authClient.useSession().data?.user.id;
  const [generation, setGeneration] = useState(() => pendingCodeRegeneration(userId));
  const [revision, setRevision] = useState(0);
  const busy = Boolean(generation);
  const [error, setError] = useState("");
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === "#recovery-codes") document.getElementById("recovery-codes")?.focus();
  }, [hash]);

  useEffect(() => {
    const abort = new AbortController();
    (async () => {
      const response = await fetch("/api/v1/auth/security/overview", { cache: "no-store", signal: abort.signal });
      if (abort.signal.aborted) return;
      if (response.status === 403) { window.dispatchEvent(new Event("auth:sudo-ended")); return; }
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      if (abort.signal.aborted) return;
      setOverview(data);
    })().catch(() => {
      if (abort.signal.aborted) return;
      setOverview(null);
      setError("无法读取恢复码余量");
    });
    return () => abort.abort();
  }, [userId, revision]);
  useEffect(() => {
    if (!generation) return;
    let active = true;
    void generation.then(
      saved => { if (active && saved) setRevision(n => n + 1); },
      () => { if (active) setError("重新生成失败，请重试"); },
    ).then(() => { if (active) setGeneration(undefined); });
    return () => { active = false; };
  }, [generation]);
  return <SettingsCard title="恢复码" headingId="recovery-codes">
    {!overview && !error && <p role="status" className="field-hint">正在读取恢复码…</p>}
    {error && <Alert variant="destructive"><AlertDescription role="alert">{error}</AlertDescription></Alert>}
    {!overview && error && <Button variant="outline" onClick={() => { setError(""); setRevision(n => n + 1); }}>重新加载</Button>}
    {overview && (overview.allowedActions.includes("manage_recovery_codes") ? <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="security-recovery-count" data-empty={overview.recoveryCodesRemaining === 0}>剩余 <strong>{overview.recoveryCodesRemaining}</strong> 枚恢复码</p>
        <ActionButton
          variant="outline"
          onClick={() => {
            if (!userId) return;
            setError("");
            setGeneration(regenerateRecoveryCodes(userId));
          }}
          disabled={busy || !userId}
          state={busy ? "loading" : "idle"}
          labels={{ idle: "重新生成恢复码", loading: "正在生成…", success: "已生成", error: "重试生成" }}
        />
      </div>
      <p className="field-hint">每枚恢复码可用于二次验证一次。重新生成后，所有旧码立即失效。</p>
    </div> : <p className="field-hint">绑定 Passkey 或身份验证器后，即可领取恢复码。</p>)}
  </SettingsCard>;
}
