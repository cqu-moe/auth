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
    <PageHeader title="CQU 集成" description="绑定学校账号、维护统一认证会话与快捷登录。" />
    <div className="space-y-8">
      <SettingsCard title="CQU 账户绑定" description="绑定后由系统代你维护与重庆大学统一认证的会话。"><CquBindingSkeleton /></SettingsCard>
      <SettingsCard title="浏览器快捷登录" description="每个安装实例使用独立学校会话" action={<Skeleton className="h-5 w-9" />}><QuickloginSkeleton /></SettingsCard>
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
      <PageHeader title={repair ? "重新设置 CQU 密码" : "绑定 CQU 账号"} description={repair ? "验证新密码并恢复统一认证会话。" : "按步骤完成统一认证账号绑定。"} />
      <div className="content-panel"><BindingSkeleton repair={repair} /></div>
    </Layout>;
  }
  if (pathname === "/settings" || pathname === "/") return <Layout><PageHeader title="账户" description="登录账户和对外展示的基本信息。" /><AccountSkeleton /></Layout>;
  if (pathname === "/verify-email" || pathname.startsWith("/reset-password")) return <EntryFormPending />;
  if (pathname === "/oauth/authorize") {
    const scopes = (new URLSearchParams(search).get("scope") ?? "openid").split(" ").filter(Boolean);
    return <AuthLayout title="授权请求" description={<div className="inline-flex flex-wrap items-center gap-2"><Skeleton className="h-4 w-32 max-w-full" aria-hidden="true" /><span>请求访问您的账户。</span></div>}>
      <div className="mx-auto mb-4 flex w-full max-w-16" aria-hidden="true"><Skeleton className="size-16 rounded-lg" /></div>
      <OAuthPermissions scopes={scopes} />
      <div className="mt-6 flex gap-3" aria-hidden="true">
        <ActionButton variant="outline" className="flex-1" disabled state="idle" labels={{ idle: "拒绝", loading: "正在拒绝…", success: "已拒绝", error: "重试拒绝" }} />
        <ActionButton className="flex-1" disabled state="idle" labels={{ idle: "授权", loading: "处理中…", success: "已授权", error: "重试授权" }} />
      </div>
      <p className="mt-4 text-center text-xs text-muted-foreground"><ShieldAlert aria-hidden="true" size={12} className="mr-1 inline align-[-2px]" />授权后，该应用将获得上述权限。您可以随时在设置中撤销授权。</p>
    </AuthLayout>;
  }
  return <main className="entry-form-main"><EntryFormPending message="正在加载页面…" /></main>;
}
