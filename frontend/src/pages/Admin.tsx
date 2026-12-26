import { Suspense, type ReactNode } from "react";
import { Link, matchPath, NavLink as RouterNavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { KeyRound, Layers, Settings, Ticket, Users } from "lucide-react";
import { AppShell, ContentContainer, PageHeader } from "@cqu-moe/ui";
import { authClient } from "../lib/auth-client";
import ShellUtilities from "../components/ShellUtilities";
import BrandLogo from "../components/BrandLogo";
import { UsersSkeleton, EntitlementsSkeleton, InvitationsSkeleton, OAuthClientsSkeleton } from "../features/admin/AdminSkeletons";

/** 管理区外壳：独立侧栏列出管理分区，底部提供返回账户设置的入口。 */
export default function AdminLayout({ children }: { children?: ReactNode }) {
  const navigate = useNavigate();

  const handleSignOut = async () => {
    await authClient.signOut();
    navigate("/login");
  };

  return (
    <AppShell
      brand={<Link to="/settings" className="auth-brand"><BrandLogo />CQU Auth</Link>}
      navigation={
        <>
          <span className="ds-nav-label">管理</span>
          <RouterNavLink to="/admin/users">
            <Users aria-hidden="true" />
            用户管理
          </RouterNavLink>
          <RouterNavLink to="/admin/presets">
            <Layers aria-hidden="true" />
            权益预设
          </RouterNavLink>
          <RouterNavLink to="/admin/invitations">
            <Ticket aria-hidden="true" />
            注册邀请
          </RouterNavLink>
          <RouterNavLink to="/admin/oauth">
            <KeyRound aria-hidden="true" />
            OAuth 客户端
          </RouterNavLink>
          <span className="ds-nav-label">返回</span>
          <RouterNavLink to="/settings">
            <Settings aria-hidden="true" />
            账户设置
          </RouterNavLink>
        </>
      }
      utilities={<ShellUtilities onSignOut={handleSignOut} />}
    >
      <ContentContainer width="compact">
        {children ?? <AdminSection><Outlet /></AdminSection>}
      </ContentContainer>
    </AppShell>
  );
}

/** 管理分区页面：页头 + 内容卡片。 */
export function AdminPage({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <>
      <PageHeader title={title} description={description} />
      <div className="content-panel admin-panel">{children}</div>
    </>
  );
}

// Share the same header and placeholder during both session checks and section loading.
export function AdminPending() {
  return <AdminLayout><AdminSection /></AdminLayout>;
}

function UsersRouteSkeleton() {
  const { data: session } = authClient.useSession();
  return <UsersSkeleton canEditQuota={(session?.user as { role?: string } | undefined)?.role === "superAdmin"} />;
}

const sections = {
  users: ["用户管理", "查看用户、调整角色与封禁状态。", UsersRouteSkeleton],
  presets: ["权益预设", "维护能力预设与新用户默认权益。", EntitlementsSkeleton],
  invitations: ["注册邀请", "生成与管理注册邀请码。", InvitationsSkeleton],
  oauth: ["OAuth 客户端", "管理第三方应用的 OAuth 接入。", OAuthClientsSkeleton],
} as const;

function AdminSection({ children }: { children?: ReactNode }) {
  const { pathname } = useLocation();
  const section = Object.entries(sections).find(([path]) => matchPath("/admin/" + path, pathname));
  const [title, description, Placeholder] = section?.[1] ?? sections.users;
  return <AdminPage title={title} description={description}>
    <Suspense fallback={<Placeholder />}>{children ?? <Placeholder />}</Suspense>
  </AdminPage>;
}
