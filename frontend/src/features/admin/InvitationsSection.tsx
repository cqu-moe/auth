import { useState, useEffect, useCallback } from "react";
import { TicketPlus } from "lucide-react";
import {
  Alert,
  AlertDescription,
  Button,
  Switch,
  Input,
  PageState,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@cqu-moe/ui";
import MenuSelect from "../../components/MenuSelect";
import { adminErrorMessage, adminFetch } from "../../lib/api/admin";
import type { EntitlementPreset, RegistrationInvitation } from "../../lib/api/types";
import { InvitationsSkeleton } from "./AdminSkeletons";
import { AdminLoadError, CopyButton, FieldLabel, Toggle } from "./ui";

type InvitationStatus = "active" | "in_use" | "expired" | "used" | "revoked";

// v1 RegistrationInvitation 允许附加字段但未声明领取信息；列表展示仍读取它们。
type UiInvitation = RegistrationInvitation & {
  status: InvitationStatus;
  claimedAt?: string | null;
  claimedByEmail?: string | null;
  usedAt?: string | null;
  usedByUserId?: string | null;
  revokedAt?: string | null;
};

interface CreatedRegistrationInvitation extends UiInvitation {
  registrationUrl: string;
}

const statusBadge: Record<InvitationStatus, { label: string; variant: string }> = {
  active: { label: "可使用", variant: "badge-success" },
  in_use: { label: "注册中", variant: "badge-info" },
  expired: { label: "已过期", variant: "badge-muted" },
  used: { label: "已使用", variant: "badge-info" },
  revoked: { label: "已撤销", variant: "badge-destructive" },
};

export function InvitationsSection() {
  const [invitations, setInvitations] = useState<UiInvitation[]>([]);
  const [created, setCreated] = useState<CreatedRegistrationInvitation | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [error, setError] = useState("");
  // 注册政策:是否强制邀请码;savingPolicy 期间禁用开关防连点。
  const [invitationRequired, setInvitationRequired] = useState(true);
  const [savingPolicy, setSavingPolicy] = useState(false);
  // 生成邀请时可选的权益预设("" = 跟随全局默认权益)。
  const [presets, setPresets] = useState<EntitlementPreset[]>([]);
  const [createPreset, setCreatePreset] = useState("");

  const fetchInvitations = useCallback(async () => {
    setRefreshing(true);
    setError("");
    try {
      const [res, settingsRes, presetsRes] = await Promise.all([
        adminFetch("/admin/registration-invitations"),
        adminFetch("/admin/registration-settings"),
        adminFetch("/admin/entitlement-presets"),
      ]);
      if (!res.ok) {
        setError(await adminErrorMessage(res, "加载注册邀请失败"));
        return;
      }
      const body = (await res.json()) as { data: UiInvitation[] };
      setInvitations(current => {
        // 撤销不可逆。延迟到达的列表也不能把已撤销的链接重新开放给复制。
        const revoked = new Set(current.filter(item => item.status === "revoked").map(item => item.code));
        return (body.data ?? []).map(item => revoked.has(item.code) ? { ...item, status: "revoked" } : item);
      });
      setHasLoaded(true);
      if (settingsRes.ok) {
        const settings = (await settingsRes.json()) as { data: { invitationRequired?: boolean } };
        if (typeof settings.data.invitationRequired === "boolean") {
          setInvitationRequired(settings.data.invitationRequired);
        }
      }
      if (presetsRes.ok) {
        const data = (await presetsRes.json()) as { data: EntitlementPreset[] };
        setPresets(data.data ?? []);
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchInvitations();
  }, [fetchInvitations]);

  const togglePolicy = async (required: boolean) => {
    setSavingPolicy(true);
    setError("");
    try {
      const res = await adminFetch("/admin/registration-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitationRequired: required }),
      });
      if (res.ok) {
        setInvitationRequired(required);
      } else if (res.status === 403) {
        setError("需要 superAdmin 权限");
      } else {
        setError(await adminErrorMessage(res, "保存注册政策失败"));
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setSavingPolicy(false);
    }
  };

  const createInvitation = async () => {
    setCreating(true);
    setError("");
    try {
      const res = await adminFetch("/admin/registration-invitations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset: createPreset || null }),
      });
      if (!res.ok) {
        setError(await adminErrorMessage(res, "生成邀请码失败"));
        return;
      }
      const body = (await res.json()) as { data: CreatedRegistrationInvitation };
      setCreated(body.data);
      await fetchInvitations();
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setCreating(false);
    }
  };

  const revokeInvitation = async (code: string) => {
    setRevoking(code);
    setError("");
    try {
      const res = await adminFetch(
        `/admin/registration-invitations/${encodeURIComponent(code)}`,
        { method: "DELETE" }
      );
      if (!res.ok) {
        setError(await adminErrorMessage(res, "撤销邀请码失败"));
        return;
      }
      setCreated((current) => current?.code === code ? null : current);
      setInvitations(current => current.map(item =>
        item.code === code ? { ...item, status: "revoked" } : item
      ));
      await fetchInvitations();
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setRevoking(null);
    }
  };

  if (loading) {
    return (
      <InvitationsSkeleton />
    );
  }

  if (error && !hasLoaded) {
    return (
      <AdminLoadError
        title="加载注册邀请失败"
        error={error}
        refreshing={refreshing}
        onRetry={() => { setLoading(true); void fetchInvitations(); }}
      />
    );
  }

  return (
    <div className="space-y-5" aria-busy={refreshing}>
      <div className="border-b border-border pb-5">
        {refreshing || savingPolicy ? (
          <div className="flex items-center justify-between gap-3 py-1">
            <span>
              <span className="text-sm text-foreground">强制邀请码注册</span>
              <span className="block text-xs text-muted-foreground">
                {invitationRequired
                  ? "注册时必须填写有效的邀请码。"
                  : "开放注册，未填邀请码时使用默认权益。"}
              </span>
            </span>
            <Switch
              checked={invitationRequired}
              disabled
              aria-label="强制邀请码注册"
            />
          </div>
        ) : (
          <Toggle
            checked={invitationRequired}
            onChange={(v) => void togglePolicy(v)}
            label="强制邀请码注册"
            hint={
              invitationRequired
                ? "注册时必须填写有效的邀请码。"
                : "开放注册，未填邀请码时使用默认权益。"
            }
          />
        )}
        {savingPolicy && (
          <p className="mt-1 text-xs text-muted-foreground">保存中…</p>
        )}
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 flex-1 sm:max-w-xs">
          <FieldLabel>注册后权益</FieldLabel>
          <MenuSelect
            value={createPreset}
            onChange={setCreatePreset}
            options={[
              { value: "", label: "跟随默认权益" },
              ...presets.map((p) => ({
                value: p.name,
                label: p.name,
                hint: `${p.items.length} 项能力`,
              })),
            ]}
            aria-label="新邀请的权益预设"
            className="w-full"
          />
        </div>
        <Button
          type="button"
          onClick={createInvitation}
          disabled={refreshing || creating}
          aria-busy={creating}
        >
          <TicketPlus aria-hidden="true" />
          <span aria-live="polite" aria-atomic="true">{creating ? "正在生成…" : "生成邀请"}</span>
        </Button>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {created && (
        <div className="rounded-lg border border-link/40 bg-link/10 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-foreground">注册链接已生成</p>
              <p className="mt-1 font-mono text-xl font-semibold tracking-widest text-foreground">
                {created.code}
              </p>
            </div>
            <CopyButton value={created.code} label="复制邀请码" />
          </div>
          <div className="mt-3 flex items-center gap-2">
            <Input
              readOnly
              value={created.registrationUrl}
              className="min-w-0 flex-1"
              aria-label="注册链接"
            />
            <CopyButton value={created.registrationUrl} label="复制链接" />
          </div>
        </div>
      )}

      {invitations.length === 0 ? (
        <PageState state="empty" title="暂无注册邀请" description="生成邀请码后，会显示在这里。" />
      ) : (
        <div className="admin-invitations">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-left">邀请码</TableHead>
                <TableHead className="text-left">状态</TableHead>
                <TableHead className="text-left">权益</TableHead>
                <TableHead className="text-left">过期时间</TableHead>
                <TableHead className="text-left">使用情况</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invitations.map((invitation) => {
                const meta = statusBadge[invitation.status];
                const registrationUrl = `${window.location.origin}/register?code=${encodeURIComponent(invitation.code)}`;
                return (
                  <TableRow key={invitation.code}>
                    <TableCell>
                      <span className="font-mono font-semibold tracking-wider text-foreground">
                        {invitation.code}
                      </span>
                    </TableCell>
                    <TableCell>
                      <span className={`badge ${meta.variant}`}>{meta.label}</span>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      <span className="invite-label" aria-hidden="true">权益</span>
                      {invitation.preset ?? "默认"}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      <span className="invite-label" aria-hidden="true">到期</span>
                      {new Date(invitation.expiresAt).toLocaleString("zh-CN")}
                    </TableCell>
                    <TableCell className={`text-xs text-muted-foreground ${invitation.usedByUserId || invitation.claimedByEmail ? "" : "invite-empty"}`}>
                      <span className="invite-label" aria-hidden="true">{invitation.usedByUserId ? "用户 ID" : "使用人"}</span>
                      {invitation.usedByUserId ?? invitation.claimedByEmail ?? "—"}
                    </TableCell>
                    <TableCell className={invitation.status === "used" || invitation.status === "revoked" ? "invite-empty" : undefined}>
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {(invitation.status === "active" || invitation.status === "in_use") && (
                          <CopyButton value={registrationUrl} label="复制链接" />
                        )}
                        {(invitation.status === "active" || invitation.status === "expired") && (
                          <Button type="button" size="sm" variant="outline"
                            className="text-destructive hover:text-destructive"
                            onClick={() => revokeInvitation(invitation.code)}
                            disabled={refreshing || revoking !== null}
                            aria-busy={revoking === invitation.code}>
                            {revoking === invitation.code ? "撤销中…" : "撤销"}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
