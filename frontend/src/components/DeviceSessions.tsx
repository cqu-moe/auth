import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AlertDescription, Button, Skeleton } from "@cqu-moe/ui";

type Device = {
  id: string;
  current: boolean;
  createdAt: string;
  lastActiveAt: string;
  browserName: string;
  ip: string | null;
};

type BusyAction = "load" | "revoke" | "revoke-all";
type RevokeTarget = { id: string; current: boolean; label: string } | null;

function deviceLabel(device: Device) {
  return `${device.current ? "当前设备：" : ""}${device.browserName} · ${new Date(device.lastActiveAt).toLocaleString("zh-CN")}`;
}

async function readDevices() {
  const response = await fetch("/api/v1/auth/list-sessions", { cache: "no-store" });
  if (response.status === 403) window.dispatchEvent(new Event("auth:sudo-ended"));
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.message ?? "无法读取登录设备");
  return result as Device[];
}

async function revokeDevice(sessionId?: string) {
  const response = await fetch("/api/v1/auth/" + (sessionId ? "revoke-session" : "revoke-sessions"), {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(sessionId ? { sessionId } : {}),
  });
  if (response.status === 403) window.dispatchEvent(new Event("auth:sudo-ended"));
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.message ?? "退出失败，请稍后重试");
}

export default function DeviceSessions() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<BusyAction | null>(null);
  const [confirming, setConfirming] = useState<RevokeTarget>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const load = useCallback(async () => {
    setError(""); setBusy("load");
    try { setDevices(await readDevices()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "无法读取登录设备，请稍后重试"); }
    finally { setBusy(null); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (confirming) dialog.current?.showModal();
    else dialog.current?.close();
  }, [confirming]);
  async function revoke() {
    if (!confirming) return;
    const target = confirming;
    setBusy(target.current || target.id === "all" ? "revoke-all" : "revoke"); setError("");
    try {
      await revokeDevice(target.id === "all" ? undefined : target.id);
      setConfirming(null);
      if (target.current || target.id === "all") { window.location.assign("/login"); return; }
      await load();
    } catch (reason) {
      setConfirming(null);
      setError(reason instanceof Error ? reason.message : "退出失败，请稍后重试");
    } finally { setBusy(null); }
  }
  const firstLoad = devices === null && busy === "load";
  return <div id="login-devices" className="grid gap-4" aria-busy={busy !== null}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <p className="text-sm text-muted-foreground">可单独退出不再使用的设备。</p>
      </div>
      <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => void load()} aria-busy={busy === "load"}>
        <span aria-live="polite" aria-atomic="true">{busy === "load" ? "正在读取…" : error && devices === null ? "重试读取" : "刷新列表"}</span>
      </Button>
    </div>
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    {firstLoad ? <div role="status">
      <span className="sr-only">正在读取登录设备…</span>
      <div className="divide-y divide-border" aria-hidden="true">
        {[0, 1, 2].map(item => <div key={item} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3 max-sm:grid-cols-1">
          <div className="min-w-0"><Skeleton className="h-5 w-full max-w-xl" /></div>
          <div className="flex justify-end"><Button type="button" variant="outline" size="sm" disabled>退出此设备</Button></div>
        </div>)}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 max-sm:flex-col max-sm:items-start"><Skeleton className="h-4 w-full max-w-xl" /></div>
      </div>
    </div> : devices && <>
      <div className="content-panel">
      {devices.length === 0 && <p className="field-hint">当前没有登录设备记录。</p>}
      <ul className="divide-y divide-border">{devices.map((device, index) => <li key={device.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3 max-sm:grid-cols-1">
        <div className="min-w-0 break-words">
          <p id={`login-device-${index}`} className="text-sm font-medium">{deviceLabel(device)}</p>
          {device.ip && <p className="mt-1 field-hint">IP {device.ip}</p>}
        </div>
        <div className="flex justify-end">
          <Button type="button" variant="outline" size="sm" disabled={busy !== null} aria-describedby={`login-device-${index}`} onClick={() => setConfirming({ id: device.id, current: device.current, label: deviceLabel(device) })}>
            退出此设备
          </Button>
        </div>
      </li>)}</ul>
      {devices.length > 1 && <div className="mt-3 flex flex-wrap items-center justify-between gap-3 max-sm:flex-col max-sm:items-start">
        <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setConfirming({ id: "all", current: true, label: "全部设备" })}>
          退出全部设备（包括当前设备）
        </Button>
      </div>}
      </div>
    </>}
    <dialog ref={dialog} className="security-revoke-dialog" onClose={() => setConfirming(null)}
      aria-labelledby="revoke-device-title" aria-describedby="revoke-device-target revoke-device-impact">
      {confirming && <form className="grid gap-3 p-6" method="dialog" onSubmit={event => { event.preventDefault(); void revoke(); }}>
        <h2 id="revoke-device-title">{confirming.id === "all" ? "退出全部设备？" : "退出此设备？"}</h2>
        <p id="revoke-device-target">{confirming.id === "all" ? "包括你正在使用的这台设备。" : confirming.label}</p>
        <p className="text-sm text-muted-foreground" id="revoke-device-impact">所选设备上的应用需要重新登录，后台课表同步保持运行。</p>
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy !== null} onClick={() => setConfirming(null)}>取消</Button>
          <Button type="submit" variant="destructive" disabled={busy !== null}>{busy ? "正在退出…" : "确认退出"}</Button>
        </div>
      </form>}
    </dialog>
  </div>;
}
