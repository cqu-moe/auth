import { Check } from "lucide-react";
import { Alert, AlertDescription } from "@cqu-moe/ui";
import { CQU_SERVICES, type CquServiceId } from "../../../shared/cqu-service-scopes";

interface ScopeInfo {
  label: string;
  description: string;
}

const schoolDescriptions: Record<CquServiceId, string> = {
  jwxt: "代表你访问重庆大学教务系统",
  jxpj: "代表你访问重庆大学教学评价系统",
  library: "代表你访问重庆大学图书馆系统",
  card: "代表你访问重庆大学校园卡系统",
  friends: "代表你访问重庆大学第二课堂系统",
};

const SCOPE_MAP: Record<string, ScopeInfo> = {
  openid: { label: "身份验证", description: "确认你的登录身份，并向应用提供用于识别你的账号 ID" },
  profile: { label: "个人资料", description: "读取昵称等基本信息" },
  email: { label: "邮箱地址", description: "读取你的登录邮箱" },
  offline_access: { label: "离线访问", description: "即使你不在线，应用也能继续访问已授权的内容" },
  roles: { label: "角色信息", description: "读取你在 CQU Moe 的角色" },
  ...Object.fromEntries(CQU_SERVICES.map(({ id, label, scope }) => [
    scope, { label, description: schoolDescriptions[id] },
  ])),
  "cqu:quicklogin:device": {
    label: "QuickLogin 浏览器设备",
    description: "允许当前浏览器使用 QuickLogin 保持学校账号登录",
  },
};

function getScopeInfo(scope: string): ScopeInfo {
  return SCOPE_MAP[scope] ?? { label: scope, description: "请向应用提供方确认此权限的用途" };
}

/** Requested scopes are known before client metadata or the session arrives. */
export default function OAuthPermissions({ scopes }: { scopes: string[] }) {
  return <>
      <div className="space-y-2">
        {scopes.map((scope) => {
          const info = getScopeInfo(scope);
          const isCquScope = scope.startsWith("cqu:");
          return (
            <div
              key={scope}
              className={`flex items-start gap-3 rounded-lg p-3 ${
                isCquScope ? "border border-warning/40 bg-warning/10" : "bg-muted"
              }`}
            >
              <span
                className={`mt-0.5 flex size-5 self-start shrink-0 items-center justify-center rounded-full ${
                  isCquScope ? "bg-warning/20 text-warning" : "bg-link/10 text-link"
                }`}
              >
                <Check aria-hidden="true" size={12} />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{info.label}</p>
                <p className="text-xs text-muted-foreground">{info.description}</p>
              </div>
            </div>
          );
        })}
      </div>

      {scopes.some((s) => s.startsWith("cqu:")) && (
        <Alert className="mt-4 border-warning/40 bg-warning/10 text-warning">
          <AlertDescription className="text-warning">
            授权后，应用可代表你访问上述学校服务。
          </AlertDescription>
        </Alert>
      )}

  </>;
}
