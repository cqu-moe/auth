import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Button } from "@cqu-moe/ui";
import { ShieldCheck } from "lucide-react";
import { requestAuthentication } from "../lib/recent-authentication";
import AdminLayout, { AdminPage } from "../pages/Admin";

export { default as AdminLayout, AdminPending } from "../pages/Admin";

export default function AdminAuthentication({ children, pending }: { children: ReactNode; pending: ReactNode }) {
  const [strong, setStrong] = useState(false);
  const [loading, setLoading] = useState(true);
  const [verifying, setVerifying] = useState(false);
  useEffect(() => {
    let active = true;
    fetch("/api/v1/auth/security/status").then(async response => response.ok ? response.json() : null)
      .then(result => { if (active) setStrong(result?.strong === true); })
      .catch(() => {}).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  if (loading) return pending;
  if (strong) return <>{children}</>;
  return <AdminLayout>
    <AdminPage title="验证管理身份" description="进入管理控制台前，需要再确认一次身份。">
      <p className="text-sm">使用 Passkey，或在输入密码后提供身份验证器验证码或恢复码。</p>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        <Button disabled={verifying} aria-busy={verifying} onClick={async () => {
          setVerifying(true);
          try { setStrong(await requestAuthentication("admin")); }
          finally { setVerifying(false); }
        }}>
          <ShieldCheck aria-hidden="true" />{verifying ? "正在验证…" : "验证并进入"}
        </Button>
        <Button asChild variant="ghost"><Link to="/settings/security/two-factor">安全设置</Link></Button>
      </div>
    </AdminPage>
  </AdminLayout>;
}
