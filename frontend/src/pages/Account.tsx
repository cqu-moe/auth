import { Navigate, useLocation } from "react-router-dom";
import { PageHeader } from "@cqu-moe/ui";
import { authClient } from "../lib/auth-client";
import Layout from "../components/Layout";
import AccountProfileSection from "../components/AccountProfileSection";

export default function Account() {
  const { data: session, refetch: refetchSession } = authClient.useSession();
  const user = session?.user as { email?: string; name?: string } | undefined;
  const location = useLocation();
  const search = new URLSearchParams(location.search);

  if (["cqu", "quicklogin", "quickloginDevice", "quickloginReconnect"].some((key) => search.has(key))) {
    return <Navigate to={`/settings/cqu${location.search}${location.hash}`} replace />;
  }

  return (
    <Layout>
      <PageHeader title="账户" description="管理 CQU Moe 的昵称和登录邮箱。" />
      <AccountProfileSection
        name={user?.name ?? ""}
        email={user?.email ?? ""}
        onSessionRefresh={refetchSession}
      />
    </Layout>
  );
}
