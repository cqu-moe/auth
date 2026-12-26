import { lazy, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import SessionPending from "./SessionPending";
import { authClient } from "../lib/auth-client";
import { canAccessAdmin } from "../../../shared/user-roles";
import { protectedLoginUrl } from "../lib/cqu-bind-continuation";
import { loadAdmin } from "../lib/route-loaders";

const AdminAuthentication = lazy(loadAdmin);

interface ProtectedRouteProps {
  children: ReactNode;
  requireAdmin?: boolean;
}

export default function ProtectedRoute({ children, requireAdmin = false }: ProtectedRouteProps) {
  const { data: session, isPending } = authClient.useSession();
  const location = useLocation();

  if (isPending) return <SessionPending />;

  if (!session) {
    return <Navigate to={protectedLoginUrl(location.pathname, location.search)} replace />;
  }

  if (!requireAdmin) return <>{children}</>;
  const user = session.user as { role?: string };
  if (!canAccessAdmin(user.role)) return <Navigate to="/settings" replace />;

  return <AdminAuthentication pending={<SessionPending message="正在验证管理权限…" />}>
    {children}
  </AdminAuthentication>;
}
