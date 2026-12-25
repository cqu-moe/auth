import { useLocation } from "react-router-dom";
import { ActionButton, PageHeader, Skeleton } from "@cqu-moe/ui";
import { ShieldAlert } from "lucide-react";
import OAuthPermissions from "./OAuthPermissions";
import Layout from "./Layout";
import EntryFormPending from "./EntryFormPending";
import { securityPageTitles } from "../lib/security-tasks";
import AuthLayout from "./AuthLayout";
import SettingsCard from "./SettingsCard";
import AdminLayout, { AdminPage } from "../pages/Admin";
import { UsersSkeleton, EntitlementsSkeleton, InvitationsSkeleton, OAuthClientsSkeleton } from "../features/admin/AdminSkeletons";
import { AccountSkeleton, CquBindingSkeleton, QuickloginSkeleton } from "./SettingsSkeletons";
import { BindingSkeleton } from "./BindingSkeleton";
import { authClient } from "../lib/auth-client";

export function UsersRouteSkeleton() {
  const { data: session } = authClient.useSession();
  return <UsersSkeleton canEditQuota={(session?.user as { role?: string } | undefined)?.role === "superAdmin"} />;
}

export function AdminContentSkeleton() {
  const { pathname } = useLocation();
  if (pathname.endsWith("/presets")) return <AdminPage title="权益预设" description="维护能力预设与新用户默认权益。"><EntitlementsSkeleton /></AdminPage>;
  if (pathname.endsWith("/invitations")) return <AdminPage title="注册邀请" description="生成与管理注册邀请码。"><InvitationsSkeleton /></AdminPage>;
  if (pathname.endsWith("/oauth")) return <AdminPage title="OAuth 客户端" description="管理第三方应用的 OAuth 接入。"><OAuthClientsSkeleton /></AdminPage>;
  return <AdminPage title="用户管理" description="查看用户、调整角色与封禁状态。"><UsersRouteSkeleton /></AdminPage>;
}

/** Only public layout and placeholders: never mounts a protected page or its requests. */
export default function RouteSkeleton() {
  const { pathname, search } = useLocation();
  if (pathname.startsWith("/admin")) return <AdminLayout><AdminContentSkeleton /></AdminLayout>;
  if (pathname === "/settings/cqu") return <Layout>
    <PageHeader title="学校账号" />
    <div className="space-y-8">
      <SettingsCard title="账号绑定"><CquBindingSkeleton /></SettingsCard>
      <SettingsCard title="浏览器快捷登录" action={<Skeleton className="h-5 w-9" />}><QuickloginSkeleton /></SettingsCard>
    </div>
  </Layout>;
  const securityTitle = securityPageTitles[pathname];
  if (securityTitle || pathname === "/settings/email" || pathname === "/settings/two-factor") return <Layout>
    <PageHeader title={securityTitle ?? "账号安全"} />
    <div className="content-panel space-y-4" aria-hidden="true">
      <Skeleton className="h-5 w-28" /><Skeleton className="h-11 w-full" /><Skeleton className="h-10 w-24" />
    </div>
  </Layout>;
  if (pathname === "/cqu/bind") {
    const repair = new URLSearchParams(search).get("repair") === "1";
    return <Layout><Skeleton className="mb-4 h-8 w-24" aria-hidden="true" />
      <PageHeader title={repair ? "重新登录学校账号" : "绑定学校账号"} description={repair ? "只更新登录信息，不会修改学校密码。" : undefined} />
      <div className="content-panel"><BindingSkeleton repair={repair} /></div>
    </Layout>;
  }
  if (pathname === "/settings" || pathname === "/") return <Layout><PageHeader title="账户" description="管理 CQU Moe 的昵称和登录邮箱。" /><AccountSkeleton /></Layout>;
  if (pathname === "/verify-email" || pathname.startsWith("/reset-password")) return <EntryFormPending />;
  if (pathname === "/oauth/authorize") {
    const scopes = (new URLSearchParams(search).get("scope") ?? "openid").split(" ").filter(Boolean);
    return <AuthLayout title="授权请求" description={<div className="inline-flex flex-wrap items-center gap-2"><Skeleton className="h-4 w-32 max-w-full" aria-hidden="true" /><span>请求访问你的 CQU Moe 账号。</span></div>}>
      <div className="mx-auto mb-4 flex w-full max-w-16" aria-hidden="true"><Skeleton className="size-16 rounded-lg" /></div>
      <OAuthPermissions scopes={scopes} />
      <div className="mt-6 flex gap-3" aria-hidden="true">
        <ActionButton variant="outline" className="flex-1" disabled state="idle" labels={{ idle: "拒绝", loading: "正在拒绝…", success: "已拒绝", error: "重试拒绝" }} />
        <ActionButton className="flex-1" disabled state="idle" labels={{ idle: "授权", loading: "处理中…", success: "已授权", error: "重试授权" }} />
      </div>
      <p className="mt-4 text-center text-xs text-muted-foreground"><ShieldAlert aria-hidden="true" size={12} className="mr-1 inline align-[-2px]" />请核对应用名称和所需权限。不认识这个应用，请选择「拒绝」。</p>
    </AuthLayout>;
  }
  return <main className="entry-form-main"><EntryFormPending message="正在加载页面…" /></main>;
}
