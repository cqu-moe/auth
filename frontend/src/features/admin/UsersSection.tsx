import { AccountRecovery } from "./AccountRecovery";
// --- Entitlement panel (per-user 分级权益 / 能力授权) ---
// 表单态/矩阵实现见 components/EntitlementFields。保存为整组替换(full replace):
// 仅把勾选的 flag 与非空 quota 发给 PUT,未勾/空缺省即「false / 无限」。
// 预设从 GET /admin/entitlement-presets 读(管理台「权益预设」页可编辑)。
import { useState, useEffect, useCallback } from "react";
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

// 角色的展示元数据:权限说明。值与 shared/user-roles.ts 的 USER_ROLE_OPTIONS 对齐。
const ROLE_META: Record<string, { hint: string }> = {
  user: { hint: "无管理权限" },
  admin: { hint: "可管理用户与邀请" },
  superAdmin: { hint: "含权益与客户端写权限" },
};

// 角色选择:共享 Select(原生 select 在表格里样式不可控)。
function RoleSelect({
  value,
  disabled,
  onChange,
  ariaLabel,
}: {
  value: string;
  disabled: boolean;
  onChange: (role: string) => void;
  ariaLabel: string;
}) {
  const options = USER_ROLE_OPTIONS.map((opt) => ({
    value: opt.value as string,
    label: opt.label,
    hint: ROLE_META[opt.value]?.hint,
  }));
  return (
    <MenuSelect
      value={value}
      options={options}
      onChange={onChange}
      disabled={disabled}
      aria-label={ariaLabel}
      size="sm"
    />
  );
}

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
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [recoveryUser, setRecoveryUser] = useState<User | null>(null);
  const [entitlementUser, setEntitlementUser] = useState<User | null>(null);
  const [roleChange, setRoleChange] = useState<{ user: User; role: string } | null>(null);

  const fetchUsers = useCallback(async (page = 1) => {
    setRefreshing(true);
    setError("");
    try {
      const res = await adminFetch(`/admin/users?page=${page}&limit=20`);
      if (res.ok) {
        const data = await res.json() as UsersResponse;
        setUsers(data.data);
        setPagination({ page, total: data.pagination.total, totalPages: data.pagination.totalPages });
        setHasLoaded(true);
      } else {
        setError("加载用户列表失败");
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchUsers(1);
  }, [fetchUsers]);

  const updateUser = async (id: string, payload: { banned: boolean } | { role: string }) => {
    setActionLoading(id);
    try {
      const res = await adminFetch(`/admin/users/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        await fetchUsers(pagination.page);
      } else if (res.status === 409) {
        setError(await adminErrorMessage(res, "操作失败，请稍后重试"));
      } else {
        setError("操作失败，请稍后重试");
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setActionLoading(null);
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

  const requestRoleChange = (user: User, role: string) => {
    if (role !== user.role) setRoleChange({ user, role });
  };

  const confirmRoleChange = async () => {
    if (!roleChange) return;
    const { user, role } = roleChange;
    setRoleChange(null);
    await updateUser(user.id, { role });
  };

  return (
    <div aria-busy={refreshing}>
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {/* 手机端：分组列表，操作直达，无需横向滚动 */}
      <div className="divide-y divide-border lg:hidden">
        {users.map((user) => {
          const expanded = expandedUserId === user.id;
          const nameId = `admin-name-${user.id}`;
          const detailsId = `admin-details-${user.id}`;
          return (
            <div key={user.id} data-admin-user className="py-4 first:pt-0 last:pb-0">
              <div className="flex items-start justify-between gap-3">
                <span id={nameId} className="wrap-anywhere font-medium">{user.name}</span>
                <span className={`badge shrink-0 ${user.banned ? "badge-destructive" : "badge-success"}`}>
                  <i aria-hidden="true" />
                  {user.banned ? "已封禁" : "正常"}
                </span>
              </div>
              <div className="mt-1 wrap-anywhere text-sm text-muted-foreground">
                <UserEmail email={user.email} />
              </div>
              <div className="admin-user-actions mt-3 flex items-center gap-2">
                <RoleSelect
                  value={user.role}
                  disabled={actionLoading === user.id || refreshing}
                  onChange={(role) => requestRoleChange(user, role)}
                  ariaLabel={`${user.name} 的角色`}
                />
                <Button variant="outline" size="sm" disabled={refreshing} aria-describedby={nameId}
                  onClick={() => setEntitlementUser(user)}>
                  权益
                </Button>
                <Button type="button" variant="ghost" size="sm" aria-expanded={expanded}
                  aria-controls={detailsId} aria-describedby={nameId}
                  onClick={() => setExpandedUserId(expanded ? null : user.id)}>
                  更多
                  <ChevronDown aria-hidden="true" className={`disclosure-chevron ${expanded ? "rotate-180" : ""}`} />
                </Button>
              </div>
              <div id={detailsId} hidden={!expanded} className="mt-3">
                <p className="mb-2 text-xs text-muted-foreground">
                  注册于 {new Date(user.createdAt).toLocaleDateString("zh-CN")}
                </p>
                <div className="flex flex-wrap gap-2">
                  {canEditQuota && (
                    <Button variant="outline" size="sm" onClick={() => setRecoveryUser(user)}
                      disabled={refreshing} aria-describedby={nameId}>
                      重置认证
                    </Button>
                  )}
                  <Button type="button" variant="outline" size="sm"
                    className={user.banned ? undefined : "text-destructive hover:text-destructive"}
                    onClick={() => updateUser(user.id, { banned: !user.banned })}
                    disabled={refreshing || actionLoading === user.id}
                    aria-describedby={nameId}
                    aria-busy={actionLoading === user.id}>
                    {user.banned ? <ShieldCheck aria-hidden="true" /> : <Ban aria-hidden="true" />}
                    <span aria-live="polite" aria-atomic="true">
                      {actionLoading === user.id ? (user.banned ? "正在解封…" : "正在封禁…") : (user.banned ? "解封" : "封禁")}
                    </span>
                  </Button>
                </div>
              </div>
            </div>
          );
        })}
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
            {users.map((user) => (
              <TableRow key={user.id}>
                <TableCell className="whitespace-normal wrap-anywhere">
                  <div className="font-medium text-foreground">{user.name}</div>
                  <div className="text-xs text-muted-foreground"><UserEmail email={user.email} /></div>
                </TableCell>
                <TableCell>
                  <RoleSelect
                    value={user.role}
                    disabled={actionLoading === user.id || refreshing}
                    onChange={(role) => requestRoleChange(user, role)}
                    ariaLabel={`${user.name} 的角色`}
                  />
                </TableCell>
                <TableCell>
                  <span className={`badge ${user.banned ? "badge-destructive" : "badge-success"}`}>
                    <i aria-hidden="true" />
                    {user.banned ? "已封禁" : "正常"}
                  </span>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {new Date(user.createdAt).toLocaleDateString("zh-CN")}
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex items-center justify-end gap-2">
                    {canEditQuota && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setRecoveryUser(user)}
                        disabled={refreshing}
                      >
                        重置认证
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setEntitlementUser(user)}
                      disabled={refreshing}
                    >
                      权益
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className={user.banned ? undefined : "text-destructive hover:text-destructive"}
                      size="sm"
                      onClick={() => updateUser(user.id, { banned: !user.banned })}
                      disabled={refreshing || actionLoading === user.id}
                      aria-busy={actionLoading === user.id}
                    >
                      {user.banned ? <ShieldCheck aria-hidden="true" /> : <Ban aria-hidden="true" />}
                      <span aria-live="polite" aria-atomic="true">
                        {actionLoading === user.id ? (user.banned ? "正在解封…" : "正在封禁…") : (user.banned ? "解封" : "封禁")}
                      </span>
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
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
  const [form, setForm] = useState<EntitlementForm>({});
  const [initLoading, setInitLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [applyingPreset, setApplyingPreset] = useState(false);
  const [presets, setPresets] = useState<EntitlementPreset[]>([]);
  const [preset, setPreset] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const load = useCallback(async () => {
    setRefreshing(true);
    setError("");
    try {
      const [res, presetsRes] = await Promise.all([
        adminFetch(`/admin/users/${user.id}/entitlements`),
        adminFetch("/admin/entitlement-presets"),
      ]);
      if (res.ok) {
        const data = (await res.json()) as { data: EntitlementRow[] };
        setForm(formFromItems(data.data ?? []));
        setLoaded(true);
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
      setInitLoading(false);
      setRefreshing(false);
    }
  }, [user.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async () => {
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
        setSuccess("已保存");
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
    if (!preset) return;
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
      footer={
        <>
            <p className="mr-auto text-xs text-muted-foreground">保存会替换该用户的整组权益。</p>
            <Button variant="outline" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <ActionButton
              type="button"
              onClick={handleSave}
              disabled={!loaded || refreshing || applyingPreset}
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
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {success && (
          <Alert className="border-success/40 bg-success/10">
            <AlertDescription className="text-success">{success}</AlertDescription>
          </Alert>
        )}

        {initLoading ? (
          <UserEntitlementsSkeleton canEditQuota={canEditQuota} />
        ) : error && !loaded ? (
          <PageState
            state="error"
            title="加载权益失败"
            description={error}
            action={
              <Button
                disabled={refreshing}
                onClick={() => {
                  setInitLoading(true);
                  void load();
                }}
              >
                重试
              </Button>
            }
          />
        ) : (
          <fieldset
            className="space-y-5"
            aria-busy={refreshing}
            disabled={refreshing}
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
                form={form}
                onChange={setForm}
                quickloginPolicyReadOnly
                inheritedKeys={canAccessAdmin(user.role)
                  ? ["feed.admin"]
                  : []}
              />
            </div>
            {canEditQuota && (
              <QuotaEditor
                userId={user.id}
                onSaved={(deviceLimit) => setForm((current) => ({
                  ...current,
                  "cqu.quicklogin_device_limit": { quota: String(deviceLimit) },
                }))}
              />
            )}
          </fieldset>
        )}
      </div>
    </Modal>
  );
}
