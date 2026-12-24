import { AccountRecovery } from "./AccountRecovery";
// --- Entitlement panel (per-user 分级权益 / 能力授权) ---
// 表单态/矩阵实现见 components/EntitlementFields。保存为整组替换(full replace):
// 仅把勾选的 flag 与非空 quota 发给 PUT,未勾/空缺省即「false / 无限」。
// 预设从 GET /admin/entitlement-presets 读(管理台「权益预设」页可编辑)。
import { useState, useEffect, useCallback, useRef } from "react";
import { Ban, ChevronDown, ShieldCheck } from "lucide-react";
import {
  ActionButton,
  Alert,
  AlertDescription,
  Button,
  PageState,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@cqu-moe/ui";
import MenuSelect from "../../components/MenuSelect";
import { EntitlementMatrix } from "../../components/EntitlementFields";
import {
  buildItems,
  formFromItems,
  validateEntitlementForm,
  type EntitlementForm,
} from "../../components/entitlement-form";
import { canAccessAdmin, USER_ROLE_OPTIONS } from "../../../../shared/user-roles";
import { adminErrorMessage, adminFetch } from "../../lib/api/admin";
import type { EntitlementPreset, EntitlementRow } from "../../lib/api/types";
import { authClient } from "../../lib/auth-client";
import QuotaEditor from "../../components/quicklogin/QuotaEditor";
import { UserEntitlementsSkeleton, UsersSkeleton } from "./AdminSkeletons";
import { AdminLoadError, FieldLabel, Modal } from "./ui";

interface User {
  id: string;
  name: string;
  email: string;
  role: string;
  banned: boolean;
  createdAt: string;
}

interface UsersResponse {
  data: User[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

type UserAction = "role" | "banned";
type UserActionLoading = Partial<Record<string, UserAction>>;

const MOBILE_TOUCH_TARGET_CLASS = "max-lg:h-11 max-lg:min-w-11";

// 角色的展示元数据:权限说明。值与 shared/user-roles.ts 的 USER_ROLE_OPTIONS 对齐。
const ROLE_META: Record<string, { hint: string }> = {
  user: { hint: "无管理权限" },
  admin: { hint: "可管理用户与邀请" },
  superAdmin: { hint: "含权益与客户端写权限" },
};

const roleOptions = USER_ROLE_OPTIONS.map(option => ({
  ...option,
  hint: ROLE_META[option.value].hint,
}));

function UserEmail({ email }: { email: string }) {
  const at = email.lastIndexOf("@");
  return at < 0 ? email : <>{email.slice(0, at)}<wbr />{email.slice(at)}</>;
}

// --- Users Section ---
export function UsersSection() {
  const { data: session } = authClient.useSession();
  const canEditQuota =
    (session?.user as { role?: string } | undefined)?.role === "superAdmin";
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [pagination, setPagination] = useState({ page: 1, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [actionLoading, setActionLoading] = useState<UserActionLoading>({});
  const [error, setError] = useState("");
  const [recoveryUser, setRecoveryUser] = useState<User | null>(null);
  const [entitlementUser, setEntitlementUser] = useState<User | null>(null);
  const [roleChange, setRoleChange] = useState<{ user: User; role: string } | null>(null);

  // Mutations can finish after navigation. Always refresh the most recently requested page.
  const listRequest = useRef({ page: 1 });
  const fetchUsers = useCallback(async (page = listRequest.current.page) => {
    const request = { page };
    listRequest.current = request;
    setRefreshing(true);
    setError("");
    try {
      const res = await adminFetch(`/admin/users?page=${page}&limit=20`);
      const data: UsersResponse | null = res.ok ? await res.json() : null;
      if (listRequest.current !== request) return;
      if (data) {
        setUsers(data.data);
        setPagination({ page, total: data.pagination.total, totalPages: data.pagination.totalPages });
        setHasLoaded(true);
      } else {
        setError("加载用户列表失败");
      }
    } catch {
      if (listRequest.current === request) setError("网络错误，请稍后重试");
    } finally {
      if (listRequest.current === request) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchUsers(1);
  }, [fetchUsers]);

  const updateUser = async (id: string, payload: { banned: boolean } | { role: string }) => {
    const action: UserAction = "role" in payload ? "role" : "banned";
    if (actionLoading[id]) return;
    setActionLoading((current) => ({
      ...current,
      [id]: action,
    }));
    try {
      const res = await adminFetch(`/admin/users/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        await fetchUsers();
      } else if (res.status === 409) {
        setError(await adminErrorMessage(res, "操作失败，请稍后重试"));
      } else {
        setError("操作失败，请稍后重试");
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setActionLoading((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  };

  if (loading) {
    return (
      <UsersSkeleton canEditQuota={canEditQuota} />
    );
  }

  if (error && !hasLoaded) {
    return (
      <AdminLoadError
        title="加载用户列表失败"
        error={error}
        refreshing={refreshing}
        onRetry={() => { setLoading(true); void fetchUsers(1); }}
      />
    );
  }

  const confirmRoleChange = async () => {
    if (!roleChange) return;
    const { user, role } = roleChange;
    setRoleChange(null);
    await updateUser(user.id, { role });
  };

  // Both layouts share the same permission checks, event handlers and pending state.
  const renderUser = (user: User, layout: "mobile" | "desktop") => {
    const mobile = layout === "mobile";
    const nameId = `admin-name-${layout}-${user.id}`;
    const pending = actionLoading[user.id];
    const disabled = refreshing || pending !== undefined;
    const banning = pending === "banned";
    const registered = new Date(user.createdAt).toLocaleDateString("zh-CN");
    const target = mobile ? MOBILE_TOUCH_TARGET_CLASS : undefined;
    const name = <span id={nameId} className="wrap-anywhere font-medium">{user.name}</span>;
    const status = (
      <span className={`badge shrink-0 ${user.banned ? "badge-destructive" : "badge-success"}`}>
        <i aria-hidden="true" />
        {user.banned ? "已封禁" : "正常"}
      </span>
    );
    const role = (
      <MenuSelect
        value={user.role}
        options={roleOptions}
        onChange={value => { if (value !== user.role) setRoleChange({ user, role: value }); }}
        disabled={disabled}
        aria-label={`${user.name} 的角色`}
        size={mobile ? "default" : "sm"}
        className={mobile ? "min-w-0 flex-1 min-h-11 px-2" : undefined}
      />
    );
    const entitlement = (
      <Button variant="outline" size="sm" disabled={refreshing} aria-describedby={nameId}
        className={mobile ? `${target} px-2` : undefined} onClick={() => setEntitlementUser(user)}>
        权益
      </Button>
    );
    const recovery = canEditQuota && (
      <Button variant="outline" size="sm" disabled={refreshing} aria-describedby={nameId}
        className={target} onClick={() => setRecoveryUser(user)}>
        重置认证
      </Button>
    );
    const ban = (
      <Button
        type="button" variant="outline" size="sm"
        className={`${target ?? ""} ${user.banned ? "" : "text-destructive hover:text-destructive"}`}
        onClick={() => updateUser(user.id, { banned: !user.banned })}
        disabled={disabled} aria-describedby={nameId} aria-busy={banning}
      >
        {user.banned ? <ShieldCheck aria-hidden="true" /> : <Ban aria-hidden="true" />}
        <span aria-live="polite" aria-atomic="true">
          {banning ? (user.banned ? "正在解封…" : "正在封禁…") : (user.banned ? "解封" : "封禁")}
        </span>
      </Button>
    );

    if (!mobile) {
      return (
        <TableRow key={user.id}>
          <TableCell className="whitespace-normal wrap-anywhere">
            {name}
            <div className="text-xs text-muted-foreground"><UserEmail email={user.email} /></div>
          </TableCell>
          <TableCell>{role}</TableCell>
          <TableCell>{status}</TableCell>
          <TableCell className="text-xs text-muted-foreground">{registered}</TableCell>
          <TableCell className="text-right">
            <div className="flex items-center justify-end gap-2">{recovery}{entitlement}{ban}</div>
          </TableCell>
        </TableRow>
      );
    }

    const expanded = expandedUserId === user.id;
    const detailsId = `admin-details-${user.id}`;
    return (
      <div key={user.id} data-admin-user className="py-4 first:pt-0 last:pb-0">
        <div className="flex items-start justify-between gap-3">{name}{status}</div>
        <div className="mt-1 wrap-anywhere text-sm text-muted-foreground">
          <UserEmail email={user.email} />
        </div>
        <div className="mt-3 flex items-center gap-2">
          {role}
          {entitlement}
          <Button type="button" variant="ghost" size="sm" aria-expanded={expanded}
            aria-controls={detailsId} aria-describedby={nameId} className={target}
            onClick={() => setExpandedUserId(expanded ? null : user.id)}>
            更多
            <ChevronDown aria-hidden="true" className={`disclosure-chevron ${expanded ? "rotate-180" : ""}`} />
          </Button>
        </div>
        <div id={detailsId} hidden={!expanded} className="mt-3">
          <p className="mb-2 text-xs text-muted-foreground">注册于 {registered}</p>
          <div className="flex flex-wrap gap-2">{recovery}{ban}</div>
        </div>
      </div>
    );
  };

  return (
    <div aria-busy={refreshing}>
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="divide-y divide-border lg:hidden">
        {users.map(user => renderUser(user, "mobile"))}
      </div>

      {/* 桌面端：表格 */}
      <div className="hidden overflow-x-auto lg:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-left">用户</TableHead>
              <TableHead className="text-left">角色</TableHead>
              <TableHead className="text-left">状态</TableHead>
              <TableHead className="text-left">注册时间</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.map(user => renderUser(user, "desktop"))}
          </TableBody>
        </Table>
      </div>

      {users.length === 0 && (
        <PageState state="empty" title="还没有用户" description="用户注册后会显示在这里。" />
      )}

      {pagination.totalPages > 1 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <span className="text-xs text-muted-foreground">
            共 {pagination.total} 个用户
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className={MOBILE_TOUCH_TARGET_CLASS}
              onClick={() => fetchUsers(pagination.page - 1)}
              disabled={pagination.page <= 1 || refreshing}
            >
              上一页
            </Button>
            <span className="text-xs text-muted-foreground">
              {pagination.page} / {pagination.totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              className={MOBILE_TOUCH_TARGET_CLASS}
              onClick={() => fetchUsers(pagination.page + 1)}
              disabled={pagination.page >= pagination.totalPages || refreshing}
            >
              下一页
            </Button>
          </div>
        </div>
      )}

      {recoveryUser && <AccountRecovery user={recoveryUser} onClose={() => setRecoveryUser(null)} />}
      {roleChange && (
        <Modal
          onClose={() => setRoleChange(null)}
          title="变更管理角色"
          description={`${roleChange.user.name} · ${roleChange.user.email}`}
          footer={
            <>
              <Button variant="outline" onClick={() => setRoleChange(null)}>取消</Button>
              <Button onClick={() => { void confirmRoleChange(); }}>确认变更</Button>
            </>
          }
        >
          <div className="space-y-3 text-sm">
            <p>
              角色将变更为
              <strong className="ml-1 text-foreground">
                {USER_ROLE_OPTIONS.find((option) => option.value === roleChange.role)?.label ?? roleChange.role}
              </strong>
              。
            </p>
            <Alert>
              <AlertDescription>
                变更生效后，该账号的所有设备都会退出登录，需要重新登录后才能继续使用。
              </AlertDescription>
            </Alert>
          </div>
        </Modal>
      )}
      {entitlementUser && (
        <EntitlementPanel
          key={entitlementUser.id}
          user={entitlementUser}
          canEditQuota={canEditQuota}
          onClose={() => setEntitlementUser(null)}
        />
      )}
    </div>
  );
}

export function EntitlementPanel({
  user,
  canEditQuota,
  onClose,
}: {
  user: User;
  canEditQuota: boolean;
  onClose: () => void;
}) {
  // A full replacement is safe only after reading the latest post-write snapshot.
  const [form, setForm] = useState<EntitlementForm | null>(null);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [confirmedDeviceLimit, setConfirmedDeviceLimit] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(true);
  const [saving, setSaving] = useState(false);
  const [applyingPreset, setApplyingPreset] = useState(false);
  const [presets, setPresets] = useState<EntitlementPreset[]>([]);
  const [preset, setPreset] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const load = useCallback(async () => {
    setRefreshing(true);
    setForm(null);
    setError("");
    try {
      const [res, presetsRes] = await Promise.all([
        adminFetch(`/admin/users/${user.id}/entitlements`),
        adminFetch("/admin/entitlement-presets"),
      ]);
      if (res.ok) {
        const data = (await res.json()) as { data: EntitlementRow[] };
        if (!Array.isArray(data.data)) throw new Error("Invalid entitlements response");
        const next = formFromItems(data.data);
        // The account DO confirms the write before D1 projects it into entitlements.
        // Only hand the display back to D1 once it reflects the confirmed value.
        const projected = next["cqu.quicklogin_device_limit"]?.quota;
        setConfirmedDeviceLimit(limit => limit !== null && projected === String(limit) ? null : limit);
        setForm(next);
        setHasLoaded(true);
      } else {
        setError(await adminErrorMessage(res, "加载权益失败"));
      }
      if (presetsRes.ok) {
        const data = (await presetsRes.json()) as { data: EntitlementPreset[] };
        const list = data.data ?? [];
        setPresets(list);
        setPreset((prev) =>
          prev && list.some((p) => p.name === prev) ? prev : (list[0]?.name ?? "")
        );
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setRefreshing(false);
    }
  }, [user.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async () => {
    if (!form || refreshing || saving || applyingPreset) return;
    setError("");
    setSuccess("");
    const invalid = validateEntitlementForm(form);
    if (invalid) {
      setError(invalid);
      return;
    }
    setSaving(true);
    try {
      const res = await adminFetch(`/admin/users/${user.id}/entitlements`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: buildItems(form).filter((item) => !(
            item.subsystem === "cqu" &&
            (item.capability === "quicklogin" ||
              item.capability === "quicklogin_device_limit")
          )),
        }),
      });
      if (res.ok) {
        setSuccess("普通权益已保存");
        await load();
      } else if (res.status === 403) {
        setError("需要 superAdmin 权限");
      } else {
        setError(await adminErrorMessage(res, "保存失败，请稍后重试"));
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setSaving(false);
    }
  };

  const handleApplyPreset = async () => {
    if (!form || refreshing || saving || applyingPreset || !preset) return;
    setError("");
    setSuccess("");
    setApplyingPreset(true);
    try {
      const res = await adminFetch(
        `/admin/users/${user.id}/entitlements`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preset }),
        }
      );
      if (res.ok) {
        setSuccess(`已套用预设「${preset}」`);
        await load();
      } else if (res.status === 403) {
        setError("需要 superAdmin 权限");
      } else {
        setError(await adminErrorMessage(res, "套用预设失败"));
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setApplyingPreset(false);
    }
  };

  return (
    <Modal
      onClose={onClose}
      title="用户权益"
      description={`${user.name} · ${user.email}`}
      error={form ? error : undefined}
      success={form ? success : undefined}
      footer={
        <>
            <p className="mr-auto text-xs text-muted-foreground max-sm:basis-full">
              {canEditQuota ? "保存会替换普通权益，设备额度需单独确认。" : "保存会替换该用户的普通权益。"}
            </p>
            <Button variant="outline" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <ActionButton
              type="button"
              onClick={handleSave}
              disabled={!form || refreshing || applyingPreset}
              state={saving ? "loading" : "idle"}
              labels={{
                idle: "保存",
                loading: "正在保存…",
                success: "已保存",
                error: "重试保存",
              }}
            />
          </>
      }
    >
      <div className="space-y-5">
        {refreshing ? (
          <UserEntitlementsSkeleton canEditQuota={canEditQuota && !hasLoaded} />
        ) : !form ? (
          <PageState
            state="error"
            title={success ? `${success}，刷新权益失败` : "加载权益失败"}
            description={success ? "请重新查询最新权益，无需重复提交。" : error}
            action={
              <Button onClick={() => void load()}>{success ? "重新查询" : "重试"}</Button>
            }
          />
        ) : (
          <fieldset
            className="min-w-0 space-y-5"
            aria-busy={saving || applyingPreset}
            disabled={saving || applyingPreset}
          >
            {presets.length > 0 && (
              <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted p-3 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1">
                  <FieldLabel hint="立即生效，可继续调整">套用预设</FieldLabel>
                  <MenuSelect
                    value={preset}
                    onChange={setPreset}
                    options={presets.map((p) => ({
                      value: p.name,
                      label: p.name,
                      hint: `${p.items.length} 项能力`,
                    }))}
                    aria-label="选择要套用的预设"
                    className="w-full"
                  />
                </div>
                <ActionButton
                  type="button"
                  variant="outline"
                  onClick={handleApplyPreset}
                  disabled={saving}
                  state={applyingPreset ? "loading" : "idle"}
                  labels={{
                    idle: "套用",
                    loading: "正在套用…",
                    success: "已套用",
                    error: "重试套用",
                  }}
                />
              </div>
            )}

            <div className="border-t border-border pt-4">
              <EntitlementMatrix
                form={confirmedDeviceLimit === null ? form : {
                  ...form,
                  "cqu.quicklogin_device_limit": { quota: String(confirmedDeviceLimit) },
                }}
                onChange={(next) => {
                  setSuccess("");
                  setError("");
                  setForm(next);
                }}
                quickloginPolicyReadOnly
                inheritedKeys={canAccessAdmin(user.role)
                  ? ["feed.admin"]
                  : []}
              />
            </div>
          </fieldset>
        )}
        {canEditQuota && hasLoaded && (
          <QuotaEditor userId={user.id} onSaved={setConfirmedDeviceLimit} />
        )}
      </div>
    </Modal>
  );
}
