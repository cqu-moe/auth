import { Link } from "react-router-dom";
import { Button } from "@cqu-moe/ui";
import AuthLayout from "../components/AuthLayout";

export default function NotFound() {
  return (
    <AuthLayout title="找不到这个页面" description="链接可能已失效，或地址输入有误。">
      <p className="mb-5 text-sm text-muted-foreground">如果是从其他应用打开的，请回到该应用重新进入。</p>
      <Button asChild className="w-full"><Link to="/">返回首页</Link></Button>
    </AuthLayout>
  );
}
