import { CquBindingSkeleton } from "../components/SettingsSkeletons";
import { useState, useEffect, useRef, useCallback } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { ChevronDown, ExternalLink, Link2, LogIn, Mail, Settings2, Unlink } from "lucide-react";
import { Alert, AlertDescription, Button, PageHeader } from "@cqu-moe/ui";
import { authClient } from "../lib/auth-client";
import {
  deleteBinding,
  getBinding,
} from "../lib/api/cqu";
import { openBindingEvents } from "../lib/api/binding-events";
import Layout from "../components/Layout";
import AccountProfileSection from "../components/AccountProfileSection";
import SettingsCard from "../components/SettingsCard";
import QuickloginSettings from "../components/quicklogin/QuickloginSettings";

import CopyButton from "../components/CopyButton";
import BindingAddress from "../components/BindingAddress";
import BindingConnectionStatus from "../components/BindingConnectionStatus";

interface CquSessionStatus {
  status?: string;
  studentId?: string;
  error?: boolean;
}

interface CquBindStatus {
  address?: string;
  bindStatus: "pending" | "active" | "revoked" | "deleting" | "unbound";
  sessionStatus: CquSessionStatus;
}

type WsState = "idle" | "connecting" | "open" | "closed" | "error" | "failed";

interface LiveCode {
  id: number;
  type: "login_2fa" | "bind_code";
  code: string;
  ts: number;
  deadline: number;
  expired?: boolean;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function CodeCountdown({ deadline, onExpire }: { deadline: number; onExpire?: () => void }) {
  const [secondsLeft, setSecondsLeft] = useState<number>(() =>
    Math.max(0, Math.round((deadline - Date.now()) / 1000))
  );
  const expiredFiredRef = useRef(false);
  const onExpireRef = useRef(onExpire);
  useEffect(() => { onExpireRef.current = onExpire; }, [onExpire]);

  useEffect(() => {
    expiredFiredRef.current = false;
    const update = () => {
      const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      setSecondsLeft(left);
      if (left === 0 && !expiredFiredRef.current) {
        expiredFiredRef.current = true;
        onExpireRef.current?.();
      }
    };
    update();
    const t = setInterval(update, 1000);
    return () => clearInterval(t);
  }, [deadline]);

  const expired = secondsLeft <= 0;
  const m = Math.floor(secondsLeft / 60);
  const s = secondsLeft % 60;
  const countdown = `${m}:${s.toString().padStart(2, "0")}`;

  if (expired) {
    return <span className="badge badge-muted">可能已过期</span>;
  }

  return (
    <span className={`badge tabular-nums ${secondsLeft <= 60 ? "badge-warning" : "badge-info"}`}>
      {countdown}
    </span>
  );
}

let liveCodeIdCounter = 0;

const MAX_RETRIES = 5;

function LiveCodeSection() {
  const [open, setOpen] = useState(false);
  const [wsState, setWsState] = useState<WsState>("idle");
  const [codes, setCodes] = useState<LiveCode[]>([]);
  const [connectionKey, setConnectionKey] = useState(0);

  const connectionRef = useRef<{ close(): void } | null>(null);
  const openRef = useRef(false);

  openRef.current = open;

  useEffect(() => {
    connectionRef.current?.close();
    connectionRef.current = null;
    if (!open) {
      setWsState("idle");
      return;
    }
    connectionRef.current = openBindingEvents({
      onState: setWsState,
      shouldReconnect: () => openRef.current,
      retry: { delayMs: 3000, maxAttempts: MAX_RETRIES },
      heartbeatMs: 30000,
      onEvent: (msg) => {
        const deadline = Date.now() + (msg.remainingMs ?? 600000);
        const entry: LiveCode = {
          id: ++liveCodeIdCounter,
          type: msg.type,
          code: msg.code,
          ts: msg.ts ?? Date.now(),
          deadline,
        };
        setCodes((prev) => prev.some((code) => code.code === entry.code)
          ? prev
          : [entry, ...prev].slice(0, 3));
      },
    });
    return () => {
      connectionRef.current?.close();
      connectionRef.current = null;
    };
  }, [open, connectionKey]);

  const markExpired = useCallback((id: number) => {
    setCodes((prev) =>
      prev.map((c) => (c.id === id ? { ...c, expired: true } : c))
    );
  }, []);

  const typeLabelMap: Record<LiveCode["type"], string> = {
    login_2fa: "登录码",
    bind_code: "绑定码",
  };

  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-13 w-full items-center justify-between text-left"
        aria-expanded={open}
      >
        <span className="flex items-center gap-2">
          <Mail className="text-muted-foreground" aria-hidden="true" size={18} />
          <span className="text-sm font-medium text-foreground">实时验证码</span>
        </span>
        <ChevronDown
          className={`disclosure-chevron text-muted-foreground ${open ? "rotate-180" : ""}`}
          aria-hidden="true"
          size={16}
        />
      </button>

      {open && (
        <div className="space-y-3 pb-4">
          {(wsState !== "open" || codes.length === 0) && (
            <BindingConnectionStatus state={wsState} onRetry={() => setConnectionKey((key) => key + 1)} />
          )}

          {codes.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border p-6 text-center">
              <Mail className="mx-auto mb-2 text-muted-foreground/60" aria-hidden="true" size={32} />
              <p className="text-sm leading-relaxed text-muted-foreground">
                在学校登录页发送验证码，收到后会显示在这里。
              </p>
            </div>
          ) : (
            <ul className="space-y-3" role="list" aria-label="验证码列表">
              {codes.map((item) => {
                const expired = !!item.expired;
                return (
                  <li
                    key={item.id}
                    className={`rounded-lg border p-4 ${
                      expired ? "border-border bg-muted" : "border-link/40 bg-link/10"
                    }`}
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="badge badge-info">{typeLabelMap[item.type]}</span>
                        <span className="text-xs text-muted-foreground">{formatTime(item.ts)}</span>
                      </div>
                      <CodeCountdown
                        deadline={item.deadline}
                        onExpire={() => markExpired(item.id)}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className={`font-mono text-2xl font-bold tracking-wider sm:text-3xl ${
                        expired ? "text-muted-foreground" : "text-foreground"
                      }`}>
                        {item.code}
                      </span>
                      <CopyButton text={item.code} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

        </div>
      )}
    </div>
  );
}

function CquBindingSection({ primaryAction }: { primaryAction?: string }) {
  const [status, setStatus] = useState<CquBindStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState(false);
  const [unbindLoading, setUnbindLoading] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionSuccess, setActionSuccess] = useState("");

  const fetchStatus = async () => {
    setStatusLoading(true);
    setStatusError(false);
    try {
      setStatus(await getBinding() as CquBindStatus);
    } catch {
      setStatusError(true);
    } finally {
      setStatusLoading(false);
    }
  };

  useEffect(() => {
    void fetchStatus();
  }, []);

  const handleUnbind = async () => {
    if (
      !confirm(
        "解除学校账号绑定？\n\nCQU Moe 将删除已保存的学校登录信息，已授权的应用将无法再通过它访问学校服务。"
      )
    )
      return;

    setActionError("");
    setActionSuccess("");
    setUnbindLoading(true);

    try {
      await deleteBinding();
      setActionSuccess("已解除学校账号绑定");
      await fetchStatus();
    } catch {
      setActionError("请求失败，请检查网络连接后重试");
    } finally {
      setUnbindLoading(false);
    }
  };

  if (statusLoading && !status) {
    return (
      <SettingsCard title="账号绑定">
        <CquBindingSkeleton />
      </SettingsCard>
    );
  }

  if (statusError && !status) {
    return (
      <SettingsCard title="账号绑定">
        <div className="space-y-4">
          <Alert variant="destructive">
            <AlertDescription>获取绑定状态失败，请稍后重试。</AlertDescription>
          </Alert>
          <Button type="button" variant="outline" onClick={() => void fetchStatus()}>
            重新加载
          </Button>
        </div>
      </SettingsCard>
    );
  }

  const isBound = status != null && status.bindStatus !== "unbound";
  const hasSessionError = status?.sessionStatus?.error === true;
  const sessionActive = !hasSessionError && status?.sessionStatus?.status === "active";
  const studentId = status?.sessionStatus?.studentId;

  type BadgeVariant = "success" | "warning" | "muted";
  const sessionBadge: { label: string; variant: BadgeVariant } = hasSessionError
    ? { label: "状态未知", variant: "muted" }
    : sessionActive
    ? { label: "已登录", variant: "success" }
    : { label: "需要重新登录", variant: "warning" };

  return (
    <SettingsCard title="账号绑定">
      {statusError && <Alert variant="destructive" className="mb-4">
        <AlertDescription>无法刷新绑定状态，仍显示上次结果。<Button type="button" variant="outline" className="ml-3" disabled={statusLoading} onClick={() => void fetchStatus()}>重新加载</Button></AlertDescription>
      </Alert>}
      {actionError && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      )}
      {actionSuccess && (
        <Alert className="mb-4 border-success/40 bg-success/10 text-success">
          <AlertDescription className="text-success">{actionSuccess}</AlertDescription>
        </Alert>
      )}

      {status?.bindStatus === "deleting" ? (
        <div className="space-y-4">
          <Alert><AlertDescription>解绑尚未完成，学校访问已停用。</AlertDescription></Alert>
          <Button type="button" variant="outline" onClick={() => void handleUnbind()}
            disabled={unbindLoading || statusLoading} aria-busy={unbindLoading}>
            {unbindLoading ? "正在解除…" : "重试解绑"}
          </Button>
        </div>
      ) : isBound ? (
        <div className="school-binding divide-y divide-border" aria-busy={statusLoading}>
          <div className="pb-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-sm text-muted-foreground">统一身份认证账号</span>
                {studentId && <div className="wrap-anywhere text-xl font-semibold tabular-nums">{studentId}</div>}
              </div>
              <span className={`badge badge-${sessionBadge.variant}`}>
                <span className="sr-only">学校登录状态</span>
                <i aria-hidden="true" />
                {sessionBadge.label}
              </span>
            </div>
            {!sessionActive && primaryAction !== "/cqu/bind?repair=1" && (
              <Button asChild className="mt-4 w-full sm:w-auto">
                <Link to="/cqu/bind?repair=1">重新登录学校账号</Link>
              </Button>
            )}
          </div>

          {status.bindStatus === "active" && <LiveCodeSection />}

          <details className="group">
            <summary className="flex min-h-13 cursor-pointer list-none items-center gap-2 text-sm font-medium">
              <Settings2 size={18} aria-hidden="true" className="text-muted-foreground" />
              密保邮箱与绑定管理
              <ChevronDown size={16} aria-hidden="true" className="disclosure-chevron ml-auto text-muted-foreground group-open:rotate-180" />
            </summary>
            {status.address && <BindingAddress address={status.address} />}
            <div className="mt-2 flex flex-col gap-1 sm:flex-row sm:flex-wrap" role="group" aria-label="CQU 绑定操作">
              <Button asChild variant="ghost" size="sm">
                <a href="https://self.cqu.edu.cn/cas-success/safe-center/email-bind-way/rebind"
                  target="_blank" rel="noopener noreferrer">
                  <ExternalLink aria-hidden="true" />
                  更换密保邮箱
                  <span className="sr-only">（在新标签页打开）</span>
                </a>
              </Button>
              {sessionActive && primaryAction !== "/cqu/bind?repair=1" && (
                <Button asChild variant="ghost" size="sm">
                  <Link to="/cqu/bind?repair=1"><LogIn aria-hidden="true" />重新登录学校账号</Link>
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => void handleUnbind()}
                disabled={unbindLoading || statusLoading}
                aria-busy={unbindLoading}
              >
                <Unlink aria-hidden="true" />
                <span aria-live="polite" aria-atomic="true">{unbindLoading ? "正在解除…" : "解除绑定"}</span>
              </Button>
            </div>
          </details>
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            绑定后，CQU Moe 会保持学校账号登录，让你授权的应用以你的身份访问教务、图书馆等服务。
          </p>
          {primaryAction !== "/cqu/bind" && <Button asChild>
            <Link to="/cqu/bind">
              <Link2 aria-hidden="true" />
              绑定学校账号
            </Link>
          </Button>}
        </div>
      )}
    </SettingsCard>
  );
}

export default function Settings() {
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

export function SettingsCqu() {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  const cquAction = search.get("cqu");
  const currentDeviceHint = search.get("quickloginDevice") ?? undefined;
  const reconnectDeviceHint = search.get("quickloginReconnect") === "1" ? currentDeviceHint : undefined;
  const recovery = cquAction === "bind" ? { to: "/cqu/bind", label: "绑定学校账号" }
    : cquAction === "repair" ? { to: "/cqu/bind?repair=1", label: "重新登录学校账号" }
    : cquAction === "verify" ? { to: "/cqu/bind?repair=1", label: "完成学校验证" } : null;

  return (
    <Layout>
      <PageHeader
        title="学校账号"
        actions={recovery ? (
          <Button asChild data-cqu-action>
            <Link to={recovery.to}>{recovery.label}</Link>
          </Button>
        ) : undefined}
      />

      <div className="space-y-8">
        <CquBindingSection primaryAction={recovery?.to} />

        <QuickloginSettings
          currentDeviceHint={currentDeviceHint}
          reconnectDeviceHint={reconnectDeviceHint}
        />
      </div>
    </Layout>
  );
}
