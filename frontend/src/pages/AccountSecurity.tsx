import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, Navigate, Outlet, useLocation } from "react-router-dom";
import { Button, PageHeader } from "@cqu-moe/ui";
import Layout from "../components/Layout";
import { requestAuthentication } from "../lib/recent-authentication";
import { authClient } from "../lib/auth-client";
import { ChangePasswordEditor } from "../components/SecuritySection";
import DeviceSessions from "../components/DeviceSessions";

const root = "/settings/security";
export const securityTasks = {
  email: "登录邮箱", password: "登录密码", "two-factor": "二次验证",
  "recovery-codes": "恢复码", devices: "登录设备", activity: "最近安全记录",
} as const;

export function SecurityPage({ title, children }: { title: string; children: ReactNode }) {
  return <Layout>
    <Link to={root} className="mb-4 inline-block text-sm text-link">返回账号安全</Link>
    <PageHeader title={title} />
    {children}
  </Layout>;
}

export function PersonalSudoGate() {
  const location = useLocation();
  const session = authClient.useSession().data?.session.id;
  const [grant, setGrant] = useState<{ session: string; expires: number } | null>(null);
  const [version, refresh] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const recheck = useCallback(() => refresh(n => n + 1), []);
  useEffect(() => {
    if (!session) return;
    const abort = new AbortController();
    let timer = 0;
    const lock = () => setGrant(null);
    (async () => {
      const response = await fetch("/api/v1/auth/security/status?purpose=sudo", { cache: "no-store", signal: abort.signal });
      const result = await response.json();
      const expires = Date.parse(result.expiresAt);
      if (abort.signal.aborted) return;
      if (response.ok && result.verified && expires > Date.now()) {
        setGrant({ session, expires });
        timer = window.setTimeout(lock, expires - Date.now());
      } else lock();
    })().catch(() => { if (!abort.signal.aborted) { lock(); setError("无法读取验证状态，请重试"); } });
    const resume = () => { if (!document.hidden) recheck(); };
    window.addEventListener("pageshow", recheck);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("auth:sudo-ended", lock);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", recheck);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("auth:sudo-ended", lock);
    };
  }, [session, version, recheck]);

  const oldTab = { "#email": "email", "#factors": "two-factor", "#login-devices": "devices", "#activity": "activity" }[location.hash];
  if (location.pathname === root && (oldTab || new URLSearchParams(location.search).get("devices") === "1")) {
    return <Navigate replace to={root + "/" + (oldTab ?? "devices")} />;
  }
  if (session && grant?.session === session && grant.expires > Date.now()) return <Outlet />;
  return <Layout><PageHeader title="账号安全" description="查看账号安全设置前，请重新验证身份。验证后 15 分钟内可以管理此账号。" />
    {error && <p role="alert">{error}</p>}
    <Button disabled={busy} onClick={async () => {
      setBusy(true); setError("");
      try { if (await requestAuthentication("sudo")) recheck(); }
      finally { setBusy(false); }
    }}>验证身份</Button>
  </Layout>;
}

type Overview = { email: string; hasPassword: boolean; passkeyCount: number; totpEnabled: boolean; recoveryCodesRemaining?: number };

export function SecurityOverview() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    (async () => {
      const response = await fetch("/api/v1/auth/security/overview", { signal: abort.signal, cache: "no-store" });
      if (response.status === 403) { window.dispatchEvent(new Event("auth:sudo-ended")); return; }
      if (!response.ok) throw new Error();
      setData((await response.json()).data);
    })().catch(() => { if (!abort.signal.aborted) setError("无法读取账号安全设置"); });
    return () => abort.abort();
  }, []);
  return <Layout><PageHeader title="账号安全" />
    {error && <p role="alert">{error}</p>}
    {data && <nav aria-label="账号安全" className="content-panel divide-y divide-border">
      {Object.entries(securityTasks).map(([path, label]) => <Link key={path} className="flex items-center justify-between gap-3 py-4" to={root + "/" + path}>
        <span>{label}</span><span className="text-sm text-muted-foreground">{
          path === "email" ? data.email : path === "password" ? (data.hasPassword ? "已设置" : "尚未设置") :
          path === "two-factor" ? [data.passkeyCount ? `${data.passkeyCount} 把 Passkey` : "", data.totpEnabled ? "TOTP 已启用" : ""].filter(Boolean).join(" · ") || "尚未启用" :
          path === "recovery-codes" && data.recoveryCodesRemaining !== undefined ? `剩余 ${data.recoveryCodesRemaining} 枚` : "查看"
        }</span>
      </Link>)}
    </nav>}
  </Layout>;
}

export function SecurityPassword() {
  const [saved, setSaved] = useState(false);
  return <SecurityPage title="登录密码">{saved ? <p role="status">密码已更新</p> :
    <ChangePasswordEditor onCancel={() => history.back()} onSuccess={() => setSaved(true)} />}</SecurityPage>;
}
export function SecurityDevices() {
  return <SecurityPage title="登录设备"><DeviceSessions /></SecurityPage>;
}
