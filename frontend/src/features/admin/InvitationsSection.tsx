import { useState, useEffect, useCallback, useRef } from "react";
import { TicketPlus } from "lucide-react";
import {
  Alert,
  AlertDescription,
  Button,
  Input,
  PageState,
} from "@cqu-moe/ui";
import { InvitationRow, InvitationTable } from "./InvitationTable";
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

function canCopyInvitation(status: InvitationStatus) {
  return status === "active" || status === "in_use";
}

async function readInvitationOptions() {
  const [policy, presets] = await Promise.all([
    adminFetch("/admin/registration-settings"),
    adminFetch("/admin/entitlement-presets"),
  ]);
  const settings = policy.ok ? await policy.json() as { data: { invitationRequired?: boolean } } : null;
  const choices = presets.ok ? await presets.json() as { data: EntitlementPreset[] } : null;
  return { required: settings?.data.invitationRequired, presets: choices?.data ?? [] };
}

export function InvitationsSection() {
  const [invitations, setInvitations] = useState<UiInvitation[]>([]);
  const [created, setCreated] = useState<Pick<CreatedRegistrationInvitation, "code" | "registrationUrl"> | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [error, setError] = useState("");
  const listRequest = useRef(0);
  const [invitationRequired, setInvitationRequired] = useState(true);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState("");
  // 生成邀请时可选的权益预设("" = 跟随全局默认权益)。
  const [presets, setPresets] = useState<EntitlementPreset[]>([]);
  const [createPreset, setCreatePreset] = useState("");

  const fetchInvitations = useCallback(async (scope: "initial" | "list" = "list") => {
    const request = ++listRequest.current;
    setRefreshing(true);
    setError("");
    try {
      const [res, options] = await Promise.all([
        adminFetch("/admin/registration-invitations"),
        scope === "initial" ? readInvitationOptions() : null,
      ]);
      if (!res.ok) {
        const message = await adminErrorMessage(res, "加载注册邀请失败");
        if (request === listRequest.current) setError(message);
        return;
      }
      const body = (await res.json()) as { data: UiInvitation[] };
      if (request !== listRequest.current) return;
      setInvitations(current => {
        // 撤销不可逆。延迟到达的列表也不能把已撤销的链接重新开放给复制。
        const revoked = new Set(current.filter(item => item.status === "revoked").map(item => item.code));
        return (body.data ?? []).map(item => revoked.has(item.code) ? { ...item, status: "revoked" } : item);
      });
      setHasLoaded(true);
      if (options) {
        if (typeof options.required === "boolean") setInvitationRequired(options.required);
        setPresets(options.presets);
      }
    } catch {
      if (request === listRequest.current) setError("网络错误，请稍后重试");
    } finally {
      if (request === listRequest.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchInvitations("initial");
  }, [fetchInvitations]);

  const togglePolicy = async (required: boolean) => {
    setSavingPolicy(true);
    setPolicyError("");
    try {
      const res = await adminFetch("/admin/registration-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitationRequired: required }),
      });
      if (res.ok) {
        setInvitationRequired(required);
      } else if (res.status === 403) {
        setPolicyError("需要 superAdmin 权限");
      } else {
        setPolicyError(await adminErrorMessage(res, "保存注册政策失败"));
      }
    } catch {
      setPolicyError("网络错误，请稍后重试");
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
      // POST is authoritative even when the following list read fails.
      const { code, registrationUrl } = body.data;
      setCreated({ code, registrationUrl });
      setInvitations(current => [body.data, ...current.filter(item => item.code !== code)]);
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

  const canCopyCreated = created && invitations.some(item =>
    item.code === created.code && canCopyInvitation(item.status)
  );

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
        onRetry={() => { setLoading(true); void fetchInvitations("initial"); }}
      />
    );
  }

  return (
    <div className="space-y-5" aria-busy={refreshing}>
      <div className="border-b border-border pb-5">
        <Toggle
          checked={invitationRequired}
          disabled={savingPolicy}
          onChange={togglePolicy}
          label="强制邀请码注册"
          hint={invitationRequired
            ? "注册时必须填写有效的邀请码。"
            : "开放注册，未填邀请码时使用默认权益。"}
        />
        {savingPolicy && (
          <p role="status" className="mt-1 text-xs text-muted-foreground">保存中…</p>
        )}
        {policyError && <p role="alert" className="mt-1 text-sm text-destructive">{policyError}</p>}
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

      {canCopyCreated && (
        <div key={created.code} className="rounded-lg border border-link/40 bg-link/10 p-4">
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
        <InvitationTable>
          {invitations.map((invitation) => {
            const { code, status } = invitation;
            const meta = statusBadge[status];
            const canCopy = canCopyInvitation(status);
            const canRevoke = status === "active" || status === "expired";
            return (
              <InvitationRow
                key={code}
                code={<span className="font-mono font-semibold tracking-wider">{code}</span>}
                status={<span className={`badge ${meta.variant}`}>{meta.label}</span>}
                preset={invitation.preset ?? "默认"}
                expires={new Date(invitation.expiresAt).toLocaleString("zh-CN")}
                user={invitation.usedByUserId ?? invitation.claimedByEmail}
                userLabel={invitation.usedByUserId ? "用户 ID" : "使用人"}
                actions={(canCopy || canRevoke) && (
                  <>
                    {canCopy && (
                      <CopyButton value={`${window.location.origin}/register?code=${encodeURIComponent(code)}`} label="复制链接" />
                    )}
                    {canRevoke && (
                      <Button type="button" size="sm" variant="outline"
                        className="text-destructive hover:text-destructive"
                        onClick={() => revokeInvitation(code)}
                        disabled={refreshing || revoking !== null}
                        aria-busy={revoking === code}>
                        {revoking === code ? "撤销中…" : "撤销"}
                      </Button>
                    )}
                  </>
                )}
              />
            );
          })}
        </InvitationTable>
      )}
    </div>
  );
}
