import { Link } from "react-router-dom";
import { Button, PageState } from "@cqu-moe/ui";
import AuthLayout from "../components/AuthLayout";

export default function AuthError() {
  return (
    <AuthLayout title="认证未完成">
      <PageState
        state="error"
        title="认证请求无效或已过期"
        description="请重新登录，或回到原应用重新发起授权。"
        action={
          <Button asChild>
            <Link to="/login">返回登录</Link>
          </Button>
        }
      />
    </AuthLayout>
  );
}
