import { Button, Skeleton } from "@cqu-moe/ui";
import SettingsCard from "./SettingsCard";
import "./quicklogin/DeviceList.css";

export function PasskeySkeleton() {
  return <div aria-busy="true">
    <span className="sr-only" role="status">正在读取 Passkey…</span>
    <div aria-hidden="true" className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-3">
        <Skeleton className="size-5 shrink-0" /><Skeleton className="h-5 w-40 max-w-full" />
      </div>
      <div className="flex shrink-0 gap-2 self-end sm:self-auto">
        {["重命名", "删除"].map(label => <Button key={label} type="button" variant="ghost" size="sm" className="min-h-11" disabled><Skeleton><span className="invisible">{label}</span></Skeleton></Button>)}
      </div>
    </div>
  </div>;
}

export function CquBindingSkeleton() {
  return <div aria-busy="true">
    <span className="sr-only" role="status">正在读取 CQU 绑定状态…</span>
    <div className="school-binding divide-y divide-border" aria-hidden="true">
      <div className="flex items-center justify-between gap-2 pb-4">
        <div><span className="text-sm text-muted-foreground">统一身份认证账号</span><Skeleton className="h-7 w-24" /></div>
        <Skeleton className="h-6 w-16" />
      </div>
      <div className="flex min-h-13 items-center"><Skeleton className="h-5 w-24" /></div>
      <div className="flex min-h-13 items-center"><Skeleton className="h-5 w-40" /></div>
    </div>
  </div>;
}

export function QuickloginSkeleton() {
  return <div aria-busy="true">
    <span className="sr-only" role="status">正在读取快捷登录设备…</span>
    <ul aria-hidden="true" className="divide-y divide-border">
      <li className="quicklogin-device">
        <div className="quicklogin-device-info">
          <Skeleton className="h-5 w-36 max-w-full" />
          <Skeleton className="mt-1 h-5 w-48 max-w-full" />
          <Skeleton className="mt-1 h-4 w-60 max-w-full" />
        </div>
        <Skeleton className="quicklogin-device-menu size-11" />
      </li>
    </ul>
  </div>;
}

export function AccountSkeleton() {
  return <SettingsCard title="个人信息">
    <div className="divide-y divide-border" aria-hidden="true">
      {["昵称", "邮箱"].map((label, index) => <div key={label} className={`flex items-center gap-4 ${index ? "pt-4" : "pb-4"}`}>
        <span className="w-16 shrink-0 text-sm text-muted-foreground">{label}</span>
        <Skeleton className="h-5 min-w-0 flex-1" /><Skeleton className="h-8 w-14" />
      </div>)}
    </div>
  </SettingsCard>;
}
