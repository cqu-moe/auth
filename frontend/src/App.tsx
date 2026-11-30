import { securityRequest } from "./lib/security-request";
import { securityTasks } from "./lib/security-tasks";
import RecoveryCodeDelivery from "./components/RecoveryCodeDelivery";
import { PersonalSudoGate, SecurityOverview, SecurityDevices } from "./pages/AccountSecurity";
import RecentAuthentication from "./components/RecentAuthentication";
import { lazy, Suspense, useEffect, useRef } from "react";
import { BrowserRouter, Routes, Route, Navigate, Outlet, matchPath, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { EntitlementsSkeleton, InvitationsSkeleton, OAuthClientsSkeleton } from "./features/admin/AdminSkeletons";
import { UsersRouteSkeleton } from "./components/RouteSkeleton";
import SessionPending from "./components/SessionPending";
import { authClient } from "./lib/auth-client";
import EntryLayout from "./components/EntryLayout";
import PassportAuthLayout from "./components/PassportAuthLayout";
import Login from "./pages/Login";
import Home from "./pages/Home";
import ProtectedRoute from "./components/ProtectedRoute";
import EmailVerificationGate from "./components/EmailVerificationGate";
import AuthError from "./pages/AuthError";
import NotFound from "./pages/NotFound";
import AdminLayout, { AdminPage } from "./pages/Admin";
import {
  capturePostHogSessionReady,
  syncPostHogIdentity,
  syncPostHogReplay,
} from "./lib/posthog";
import { sanitizePostLoginRedirect, withRedirectParam } from "./lib/post-login-redirect";

const Settings = lazy(() => import("./pages/Settings"));
const RecoveryCodes = lazy(() => import("./pages/RecoveryCodes"));
const SecurityPassword = lazy(() => import("./pages/SecurityPassword"));
const SecurityActivity = lazy(() => import("./pages/SecurityActivity"));
const Recover = lazy(() => import("./pages/Recover"));
const OAuthAuthorize = lazy(() => import("./pages/OAuthAuthorize"));
const EmailProof = lazy(() => import("./pages/EmailProof"));

const SettingsCqu = lazy(() => import("./pages/Settings").then(module => ({ default: module.SettingsCqu })));
const ChangeEmail = lazy(() => import("./pages/ChangeEmail"));
const CquBindWizard = lazy(() => import("./pages/CquBindWizard"));
const TwoFactorSettings = lazy(() => import("./pages/TwoFactorSettings"));
const UsersSection = lazy(() => import("./features/admin/UsersSection").then(module => ({ default: module.UsersSection })));
const EntitlementsSection = lazy(() => import("./features/admin/EntitlementsSection").then(module => ({ default: module.EntitlementsSection })));
const InvitationsSection = lazy(() => import("./features/admin/InvitationsSection").then(module => ({ default: module.InvitationsSection })));
const OAuthClientsSection = lazy(() => import("./features/admin/OAuthClientsSection").then(module => ({ default: module.OAuthClientsSection })));

const pageTitles = {
  "/": "连接你的校园服务",
  "/login": "登录",
  "/register": "创建账号",
  "/recover": "找回账号",
  "/verify-email": "验证邮箱",
  "/two-factor": "二次验证",
  "/auth/error": "认证未完成",
  "/settings": "账户",
  "/settings/security": "账号安全",
  ...Object.fromEntries(Object.entries(securityTasks).map(([path, title]) => ["/settings/security/" + path, title])),
  "/settings/cqu": "CQU 集成",
  "/settings/email": "修改登录邮箱",
  "/settings/two-factor": "设置二次验证",
  "/admin": "管理控制台",
  "/admin/users": "用户管理",
  "/admin/presets": "权益预设",
  "/admin/invitations": "注册邀请",
  "/admin/oauth": "OAuth 客户端",
  "/oauth/authorize": "授权请求",
  "/cqu/bind": "绑定 CQU 账号",
};

function LoginAlias() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    let active = true;
    const from = location.pathname === "/two-factor" ? "two-factor" : "register";
    const search = new URLSearchParams(location.search);
    type Resume = { next: "login" } | { next: "two-factor"; methods: string[] } | { next: "registration"; flowId: string };
    const finish = (result?: Resume) => {
      if (!active) return;
      if (result?.next === "registration") search.set("registration", result.flowId);
      navigate({ pathname: "/login", search: search.toString() }, { replace: true,
        state: result?.next === "two-factor" ? { challengeMethods: result.methods } : location.state });
    };
    if (search.has("registration") || location.state?.loginStep) finish();
    else securityRequest<{ data: Resume }>("entry/resume?from=" + from).then(({ data }) => finish(data), () => finish());
    return () => { active = false; };
  }, [location, navigate]);
  return <p role="status">正在读取登录进度…</p>;
}

function DocumentTitle() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const reset = (event: Event) => navigate("/recover", { replace: true, state: (event as CustomEvent).detail });
    window.addEventListener("auth:password-reset-required", reset);
    return () => window.removeEventListener("auth:password-reset-required", reset);
  }, [navigate]);
  const title = Object.entries(pageTitles).find(([path]) => matchPath(path, pathname))?.[1] ?? "找不到这个页面";
  useEffect(() => {
    // Reuse the HTML fallback title, including while a lazy route is loading.
    document.title = `${title} · CQU Auth`;
  }, [title]);
  return null;
}

/** Old reset emails still land here; hand the token to /recover without granting anything. */
export function LegacyResetRedirect({ confirm }: { confirm: boolean }) {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token");
  const redirect = sanitizePostLoginRedirect(searchParams.get("redirect"));
  const target = withRedirectParam("/recover", redirect);
  // Only the hand-off matters; /recover still requires an explicit continue before any write.
  const next = token ? `${target}${target.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : "/recover";
  return <Navigate to={confirm || token ? next : "/recover"} replace />;
}

function PostHogLifecycle() {
  const { data: session, isPending } = authClient.useSession();
  const location = useLocation();
  const previousUserId = useRef<string | null | undefined>(undefined);
  const readyUserId = useRef<string | null>(null);

  useEffect(() => {
    if (isPending) return;
    const currentUserId = (session?.user as { id?: string } | undefined)?.id ?? null;
    syncPostHogIdentity(previousUserId.current, currentUserId);
    if (currentUserId && readyUserId.current !== currentUserId) {
      capturePostHogSessionReady();
      readyUserId.current = currentUserId;
    }
    previousUserId.current = currentUserId;
  }, [isPending, session]);

  useEffect(() => {
    void syncPostHogReplay(location.pathname);
  }, [location.pathname]);

  return null;
}

export default function App() {
  return (
    <BrowserRouter>
      <DocumentTitle />
      <PostHogLifecycle />
      <RecoveryCodeDelivery />
      <RecentAuthentication />
      <Suspense fallback={<SessionPending message="正在加载页面…" />}>
        <Routes>
          <Route element={<EntryLayout />}>
            <Route index element={<Home />} />
            <Route element={<PassportAuthLayout />}>
              <Route path="/verify-email" element={<EmailProof />} />
              <Route element={<EmailVerificationGate><Outlet /></EmailVerificationGate>}>
                <Route path="/login" element={<Login />} />
                <Route path="/register" element={<LoginAlias />} />
                <Route path="/recover" element={<Recover />} />
                <Route path="/reset-password" element={<LegacyResetRedirect confirm={false} />} />
                <Route path="/reset-password/confirm" element={<LegacyResetRedirect confirm />} />
                
                <Route path="/two-factor" element={<LoginAlias />} />
              </Route>
            </Route>
          </Route>
          <Route element={<EmailVerificationGate><Outlet /></EmailVerificationGate>}>
            <Route path="/auth/error" element={<AuthError />} />
            <Route
              path="/settings"
              element={
                <ProtectedRoute>
                  <Settings />
                </ProtectedRoute>
              }
            />
            <Route path="/settings/security" element={<ProtectedRoute><PersonalSudoGate /></ProtectedRoute>}>
              <Route index element={<SecurityOverview />} />
              <Route path="email" element={<ChangeEmail />} />
              <Route path="password" element={<SecurityPassword />} />
              <Route path="two-factor" element={<TwoFactorSettings />} />
              <Route path="recovery-codes" element={<RecoveryCodes />} />
              <Route path="devices" element={<SecurityDevices />} />
              <Route path="activity" element={<SecurityActivity />} />
            </Route>
            <Route
              path="/settings/cqu"
              element={
                <ProtectedRoute>
                  <SettingsCqu />
                </ProtectedRoute>
              }
            />
            <Route path="/settings/email" element={<Navigate replace to="/settings/security/email" />} />
            <Route path="/settings/two-factor" element={<Navigate replace to="/settings/security/two-factor" />} />
            <Route
              path="/admin"
              element={
                <ProtectedRoute requireAdmin>
                  <AdminLayout />
                </ProtectedRoute>
              }
            >
              <Route index element={<Navigate to="/admin/users" replace />} />
              <Route
                path="users"
                element={
                  <AdminPage title="用户管理" description="查看用户、调整角色与封禁状态。">
                    <Suspense fallback={<UsersRouteSkeleton />}><UsersSection /></Suspense>
                  </AdminPage>
                }
              />
              <Route
                path="presets"
                element={
                  <AdminPage title="权益预设" description="维护能力预设与新用户默认权益。">
                    <Suspense fallback={<EntitlementsSkeleton />}><EntitlementsSection /></Suspense>
                  </AdminPage>
                }
              />
              <Route
                path="invitations"
                element={
                  <AdminPage title="注册邀请" description="生成与管理注册邀请码。">
                    <Suspense fallback={<InvitationsSkeleton />}><InvitationsSection /></Suspense>
                  </AdminPage>
                }
              />
              <Route
                path="oauth"
                element={
                  <AdminPage title="OAuth 客户端" description="管理第三方应用的 OAuth 接入。">
                    <Suspense fallback={<OAuthClientsSkeleton />}><OAuthClientsSection /></Suspense>
                  </AdminPage>
                }
              />
            </Route>
            <Route
              path="/oauth/authorize"
              element={
                <ProtectedRoute>
                  <OAuthAuthorize />
                </ProtectedRoute>
              }
            />
            <Route
              path="/cqu/bind"
              element={
                <ProtectedRoute>
                  <CquBindWizard />
                </ProtectedRoute>
              }
            />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
