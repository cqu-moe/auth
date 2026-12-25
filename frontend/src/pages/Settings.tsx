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
import { clearBindProgress, progressStorage } from "../lib/cqu-bind-progress";
import { openBindingEvents } from "../lib/api/binding-events";
import Layout from "../components/Layout";
import AccountProfileSection from "../components/AccountProfileSection";
import SettingsCard from "../components/SettingsCard";
import QuickloginSettings from "../components/quicklogin/QuickloginSettings";

import CopyButton from "../components/CopyButton";
import BindingAddress from "../components/BindingAddress";
import BindingConnectionStatus from "../components/BindingConnectionStatus";
import type { BindingSnapshot } from "../lib/api/types";
import "./Settings.css";

const bindingActions = {
  bind: { to: "/cqu/bind", label: "绑定学校账号" },
  resume: { to: "/cqu/bind", label: "继续绑定" },
  repair: { to: "/cqu/bind?repair=1", label: "重新登录学校账号" },
  verify: { to: "/cqu/bind?repair=1", label: "完成学校验证" },
};

interface BindingView {
  label: string;
  variant: "success" | "warning" | "muted" | "info";
  action?: keyof typeof bindingActions | "manualLogin";
}

function loginInProgress({ bindStatus, sessionStatus }: BindingSnapshot) {
  return (bindStatus === "active" || bindStatus === "pending") && "status" in sessionStatus
    && (sessionStatus.status === "binding" || sessionStatus.status === "relogging");
}

// A plugin link can request a specific login flow only for an active binding.
function bindingView(snapshot: BindingSnapshot, hint: string | null): BindingView {
  const { bindStatus, sessionStatus, address } = snapshot;
  if (bindStatus === "deleting") return { label: "解绑中", variant: "muted" };
  if (bindStatus === "revoked") return { label: "已停用", variant: "warning" };
  if (bindStatus === "unbound") return { label: "未绑定", variant: "muted", action: "bind" };

  const inProgress = loginInProgress(snapshot);
  if (bindStatus === "pending") {
    return {
      label: inProgress ? "正在登录" : "等待完成绑定",
      variant: inProgress ? "info" : "muted",
      action: address ? "resume" : "bind",
    };
  }
  if ("error" in sessionStatus) return { label: "状态未知", variant: "muted" };
  if (inProgress) return { label: "正在登录", variant: "info" };
  if (sessionStatus.status === "active") {
    return { label: "已登录", variant: "success", action: hint === "verify" || hint === "repair" ? hint : "manualLogin" };
  }
  return { label: "需要重新登录", variant: "warning", action: hint === "verify" ? "verify" : "repair" };
}

const bindingManagementClassName = "max-lg:h-11 justify-start";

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
        className="flex min-h-11 w-full items-center justify-between text-left"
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

const LOGIN_POLL_INTERVAL = 3000;
const MAX_LOGIN_POLLS = 10;

type BindingState =
  | { phase: "loading" | "checking-unbind" | "unbinding" | "unknown" }
  | {
      phase: "ready" | "refreshing";
      snapshot: BindingSnapshot;
      polls: number;
      success?: string;
      error?: string;
      refreshError?: string;
    };

function CquBindingSection({ requestedAction }: { requestedAction: string | null }) {
  const { data: session } = authClient.useSession();
  const [state, setState] = useState<BindingState>({ phase: "loading" });
  const retry = () => setState((current) => current.phase === "ready"
    ? { ...current, phase: "refreshing" }
    : { phase: "loading" });

  useEffect(() => {
    if (state.phase === "unbinding" || state.phase === "unknown") return;
    const polling = state.phase === "ready";
    if (polling && (state.refreshError || !loginInProgress(state.snapshot) || state.polls >= MAX_LOGIN_POLLS)) return;

    // One read at a time. Leaving this state also invalidates reads started before DELETE.
    const controller = new AbortController();
    const read = async () => {
      try {
        const snapshot = await getBinding(controller.signal);
        if (controller.signal.aborted) return;
        const stillBound = snapshot.bindStatus !== "unbound" && snapshot.bindStatus !== "deleting";
        setState({
          phase: "ready", snapshot, polls: polling ? state.polls + 1 : 0,
          error: state.phase === "checking-unbind" && stillBound ? "绑定尚未解除，请重试。" : undefined,
        });
      } catch {
        if (controller.signal.aborted) return;
        if (state.phase === "ready" || state.phase === "refreshing") {
          setState({
            ...state,
            phase: "ready",
            refreshError: "学校账号状态刷新失败，请重新查询。",
          });
        } else {
          setState({ phase: "unknown" });
        }
      }
    };
    const timer = polling ? window.setTimeout(read, LOGIN_POLL_INTERVAL) : undefined;
    if (!polling) void read();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [state]);

  if (state.phase === "unknown") {
    return (
      <SettingsCard title="账号绑定">
        <div className="space-y-4">
          <Alert variant="destructive">
            <AlertDescription>获取学校账号状态失败，请重新查询。</AlertDescription>
          </Alert>
          <Button type="button" variant="outline" className="min-h-11" onClick={retry}>重新查询</Button>
        </div>
      </SettingsCard>
    );
  }

  if (state.phase !== "ready" && state.phase !== "refreshing") {
    return (
      <SettingsCard title="账号绑定">
        {state.phase === "unbinding" ? <p role="status">正在解除绑定…</p> : <CquBindingSkeleton />}
      </SettingsCard>
    );
  }

  const { snapshot: status, success: actionSuccess, error: actionError } = state;
  const handleUnbind = async () => {
    const pending = status.bindStatus === "pending";
    if (!confirm(pending
      ? "取消本次绑定？已生成的密保邮箱将失效。如果你已在学校设置该邮箱，请先更换。"
      : "解除学校账号绑定？\n\nCQU Moe 将删除已保存的学校登录信息，已授权的应用将无法再通过它访问学校服务。"
    )) return;

    setState({ phase: "unbinding" });
    try {
      await deleteBinding();
    } catch {
      // The server may already have disabled access while cleanup is pending.
      setState({ phase: "checking-unbind" });
      return;
    }
    const storage = progressStorage();
    if (storage && session?.user.id) clearBindProgress(storage, session.user.id);
    setState({
      phase: "ready", polls: 0,
      snapshot: { bindStatus: "unbound", sessionStatus: { status: "unbound" } },
      success: pending ? "已取消本次绑定" : "已解除学校账号绑定",
    });
  };

  const studentId = "studentId" in status.sessionStatus ? status.sessionStatus.studentId : undefined;
  const sessionBadge = bindingView(status, requestedAction);
  const action = sessionBadge.action;
  const sessionQueryFailed = "error" in status.sessionStatus
    && status.bindStatus !== "deleting" && status.bindStatus !== "revoked";
  const retryButton = (
    <Button type="button" variant="outline" className="min-h-11"
      disabled={state.phase === "refreshing"} onClick={retry}>
      {state.phase === "refreshing" ? "正在查询…" : "重新查询"}
    </Button>
  );
  const primary = action && action !== "manualLogin" ? bindingActions[action] : null;
  const recoveryLink = primary && (
    <Button asChild data-cqu-action className="min-h-11 w-full sm:w-auto">
      <Link to={primary.to}>
        {action === "bind" && <Link2 aria-hidden="true" />}
        {primary.label}
      </Link>
    </Button>
  );

  return (
    <SettingsCard title="账号绑定">
      {sessionQueryFailed || state.refreshError ? (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {state.refreshError ?? "学校登录状态查询失败，请重新查询。"}
            {retryButton}
          </AlertDescription>
        </Alert>
      ) : state.polls >= MAX_LOGIN_POLLS && loginInProgress(status) && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <span role="status" className="text-sm">登录时间较长，已暂停自动查询。</span>
          {retryButton}
        </div>
      )}
      {actionError && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      )}
      {actionSuccess && (
        <Alert role="status" className="mb-4 border-success/40 bg-success/10 text-success">
          <AlertDescription className="text-success">{actionSuccess}</AlertDescription>
        </Alert>
      )}

      {status.bindStatus === "deleting" ? (
        <div className="space-y-4">
          <Alert><AlertDescription>解绑尚未完成，学校访问已停用。</AlertDescription></Alert>
          <Button type="button" variant="outline" className="min-h-11" onClick={() => void handleUnbind()}>
            重试解绑
          </Button>
        </div>
      ) : status.bindStatus === "unbound" ? (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            绑定后，CQU Moe 会保持学校账号登录，让你授权的应用以你的身份访问教务、图书馆等服务。
          </p>
          {recoveryLink}
        </div>
      ) : (
        <div className="school-binding divide-y divide-border">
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
            {recoveryLink && <div className="mt-4">{recoveryLink}</div>}
          </div>

          {status.bindStatus === "pending" && (
            <div className="pb-4">
              {status.address && <BindingAddress address={status.address} />}
              <Button type="button" variant="ghost" className="mt-2 min-h-11 text-destructive"
                onClick={() => void handleUnbind()}>
                取消本次绑定
              </Button>
            </div>
          )}

          {status.bindStatus === "active" && <LiveCodeSection />}

          {(status.bindStatus === "active" || status.bindStatus === "revoked") && <details className="group">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-medium">
              <Settings2 size={18} aria-hidden="true" className="text-muted-foreground" />
              密保邮箱与绑定管理
              <ChevronDown size={16} aria-hidden="true" className="disclosure-chevron ml-auto text-muted-foreground group-open:rotate-180" />
            </summary>
            {status.address && <BindingAddress address={status.address} />}
            <div className="mt-2 flex flex-col gap-1 sm:flex-row sm:flex-wrap" role="group" aria-label="CQU 绑定操作">
              <Button asChild variant="ghost" size="sm" className={bindingManagementClassName}>
                <a href="https://self.cqu.edu.cn/cas-success/safe-center/email-bind-way/rebind"
                  target="_blank" rel="noopener noreferrer">
                  <ExternalLink aria-hidden="true" />
                  更换密保邮箱
                  <span className="sr-only">（在新标签页打开）</span>
                </a>
              </Button>
              {action === "manualLogin" && (
                <Button asChild variant="ghost" size="sm" className={bindingManagementClassName}>
                  <Link to={bindingActions.repair.to}><LogIn aria-hidden="true" />{bindingActions.repair.label}</Link>
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={`${bindingManagementClassName} text-destructive hover:text-destructive`}
                onClick={() => void handleUnbind()}
              >
                <Unlink aria-hidden="true" />
                解除绑定
              </Button>
            </div>
          </details>}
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
  const currentDeviceHint = search.get("quickloginDevice") ?? undefined;
  const reconnectDeviceHint = search.get("quickloginReconnect") === "1" ? currentDeviceHint : undefined;

  return (
    <Layout>
      <PageHeader title="学校账号" />

      <div className="space-y-8">
        <CquBindingSection requestedAction={search.get("cqu")} />

        <QuickloginSettings
          currentDeviceHint={currentDeviceHint}
          reconnectDeviceHint={reconnectDeviceHint}
        />
      </div>
    </Layout>
  );
}
