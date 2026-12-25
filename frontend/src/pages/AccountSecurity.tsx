import { securityTasks } from "../lib/security-tasks";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, Navigate, Outlet, useLocation } from "react-router-dom";
import { Button, PageHeader } from "@cqu-moe/ui";
import { ChevronLeft, ChevronRight } from "lucide-react";
import Layout from "../components/Layout";
import { requestAuthentication } from "../lib/recent-authentication";
import { authClient } from "../lib/auth-client";
import DeviceSessions from "../components/DeviceSessions";
import "../security-settings.css";

const root = "/settings/security";

export function SecurityPage({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return <Layout>
    <div className="flex min-w-0 flex-col gap-6 max-sm:gap-5 [&_p]:break-words">
      <Link to={root} className="-mb-4 inline-flex min-h-11 items-center gap-2 self-start text-sm text-muted-foreground no-underline hover:text-foreground max-sm:-mb-2"><ChevronLeft aria-hidden="true" size={16} />返回账号安全</Link>
      <PageHeader title={title} description={description} />
      {children}
    </div>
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
    const lock = () => setGrant({ session, expires: 0 });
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
    const end = () => { abort.abort(); window.clearTimeout(timer); lock(); };
    const resume = () => { if (!document.hidden) recheck(); };
    window.addEventListener("pageshow", recheck);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("auth:sudo-ended", end);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", recheck);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("auth:sudo-ended", end);
    };
  }, [session, version, recheck]);

  const oldTab = { "#email": "email", "#factors": "two-factor", "#login-devices": "devices", "#activity": "activity" }[location.hash];
  if (location.pathname === root && (oldTab || new URLSearchParams(location.search).get("devices") === "1")) {
    return <Navigate replace to={root + "/" + (oldTab ?? "devices")} />;
  }
  if (!session || grant?.session !== session) return <Layout><p role="status" className="field-hint">正在检查验证状态…</p></Layout>;
  if (grant.expires > Date.now()) return <Outlet />;
  return <Layout>
    <PageHeader title="账号安全" />
    <div className="content-panel grid max-w-md gap-4">
      <div>
        <h2>验证身份后继续</h2>
        <p className="field-hint">验证后，15 分钟内可以管理登录方式和设备。</p>
      </div>
      {error && <p role="alert" className="field-error">{error}</p>}
      <div className="flex">
        <Button disabled={busy} onClick={async () => {
          setBusy(true); setError("");
          try { if (await requestAuthentication("sudo")) recheck(); }
          finally { setBusy(false); }
        }}>验证身份</Button>
      </div>
    </div>
  </Layout>;
}

type Overview = { email: string; hasPassword: boolean; passkeyCount: number; totpEnabled: boolean };

function taskDescription(path: string, data: Overview) {
  if (path === "email") return data.email;
  if (path === "password") return data.hasPassword ? "已设置" : "尚未设置";
  if (path === "two-factor") {
    return [data.passkeyCount ? `${data.passkeyCount} 把 Passkey` : "", data.totpEnabled ? "已绑定身份验证器" : ""]
      .filter(Boolean).join(" · ") || "尚未启用";
  }
  return null;
}

export function SecurityOverview() {
  const [data, setData] = useState<Overview | null>(null);
  const [attempt, setAttempt] = useState(0);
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
  }, [attempt]);
  return <Layout><PageHeader title="账号安全" />
    {error && <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="field-error">{error}</p>
      <Button variant="outline" onClick={() => { setError(""); setAttempt(n => n + 1); }}>重新加载</Button>
    </div>}
    {!data && !error && <p role="status" className="field-hint">正在读取安全设置…</p>}
    {data && <nav aria-label="账号安全" className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface shadow-card">
      {Object.entries(securityTasks).map(([path, label]) => <Link key={path} className="security-task" to={root + "/" + path}>
        <span className="font-medium">{label}</span>
        <span className="security-task-value">{taskDescription(path, data)}</span>
        <ChevronRight aria-hidden="true" size={16} className="security-task-chevron" />
      </Link>)}
    </nav>}
  </Layout>;
}

export function SecurityDevices() {
  return <SecurityPage title="登录设备"><DeviceSessions /></SecurityPage>;
}
