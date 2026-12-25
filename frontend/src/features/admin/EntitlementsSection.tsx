import { useState, useEffect } from "react";
import { Loader2, Plus } from "lucide-react";
import {
  ActionButton,
  Alert,
  AlertDescription,
  Button,
  Input,
  PageState,
} from "@cqu-moe/ui";
import MenuSelect from "../../components/MenuSelect";
import { EntitlementMatrix } from "../../components/EntitlementFields";
import {
  buildItems,
  formFromItems,
  summarizeItems,
  validateEntitlementForm,
  type EntitlementForm,
} from "../../components/entitlement-form";
import { adminErrorMessage, adminFetch } from "../../lib/api/admin";
import { useEntitlementPresets } from "./useEntitlementPresets";
import { EntitlementsSkeleton } from "./AdminSkeletons";
import { AdminLoadError, FieldLabel, Modal } from "./ui";

function PresetEditor({
  name,
  initialForm,
  onClose,
  onSaved,
}: {
  name: string | null;
  initialForm: EntitlementForm;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isEdit = name !== null;
  const [presetName, setPresetName] = useState(name ?? "");
  const [form, setForm] = useState<EntitlementForm>(initialForm);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const handleSave = async () => {
    const trimmed = presetName.trim();
    if (!trimmed) {
      setError("请填写预设名称");
      return;
    }
    const invalid = validateEntitlementForm(form);
    if (invalid) {
      setError(invalid);
      return;
    }
    setError("");
    setSaving(true);
    try {
      const res = await adminFetch(
        `/admin/entitlement-presets/${encodeURIComponent(trimmed)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: buildItems(form) }),
        }
      );
      if (res.ok) {
        onSaved();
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

  return (
    <Modal
      onClose={onClose}
      title={isEdit ? `编辑预设「${name}」` : "新建预设"}
      description="勾选可用功能，标有「无限」的数量可留空。"
      error={error}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <ActionButton
            type="button"
            onClick={handleSave}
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
        {!isEdit && (
          <div>
            <FieldLabel htmlFor="preset-name" hint="例如学生、助教、特邀教师">预设名称</FieldLabel>
            <Input
              id="preset-name"
              type="text"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              maxLength={50}
              placeholder="预设名称"
            />
          </div>
        )}

        <EntitlementMatrix
          form={form}
          onChange={setForm}
          quickloginPolicyReadOnly
          manualOnlyHidden
        />
      </div>
    </Modal>
  );
}

// 权益预设管理 + 新注册用户默认权益。
// 预设事实源在 D1(entitlement_preset 表);默认预设名存 entitlement_config,
// 注册钩子按它给新用户写初始权益行。删除默认预设时后端会顺带清掉默认配置。
export function EntitlementsSection() {
  const { presets, options, phase, reload } = useEntitlementPresets();
  const refreshing = phase === "loading";
  const [defaultPreset, setDefaultPreset] = useState<string | null>(null);
  const [defaultRead, setDefaultRead] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [defaultState, setDefaultState] = useState<"loading" | "error" | "idle" | "saving" | "saved">("loading");
  const [editing, setEditing] = useState<{
    name: string | null;
    form: EntitlementForm;
  } | null>(null);
  // 删除两段确认:先点「删除」进入待确认,再点「确认删除」执行。
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function readDefault() {
      try {
        const response = await adminFetch("/admin/entitlement-default", { signal });
        const body = response.ok ? await response.json() : null;
        const value = body?.data?.preset;
        if (signal.aborted) return;
        if (value !== null && typeof value !== "string") {
          setDefaultState("error");
          return;
        }
        setDefaultPreset(value);
        setDefaultState("idle");
      } catch {
        if (!signal.aborted) setDefaultState("error");
      }
    }
    void readDefault();
    return () => controller.abort();
  }, [defaultRead]);

  const reloadDefault = () => {
    setDefaultState("loading");
    setDefaultRead(n => n + 1);
  };

  useEffect(() => {
    if (defaultState !== "saved") return;
    const timer = window.setTimeout(() => setDefaultState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [defaultState]);

  // 选择即保存:新默认预设(空串 = 无默认权益)。
  const changeDefault = async (value: string) => {
    const next = value === "" ? null : value;
    setError("");
    setNotice("");
    setDefaultState("saving");
    try {
      const res = await adminFetch("/admin/entitlement-default", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset: next }),
      });
      if (res.ok) {
        setDefaultPreset(next);
        setDefaultState("saved");
      } else if (res.status === 403) {
        setDefaultState("idle");
        setError("需要 superAdmin 权限");
      } else {
        setDefaultState("idle");
        setError(await adminErrorMessage(res, "保存默认权益失败"));
      }
    } catch {
      setDefaultState("idle");
      setError("网络错误，请稍后重试");
    }
  };

  const handleDelete = async (name: string) => {
    setError("");
    setNotice("");
    setDeleting(name);
    try {
      const res = await adminFetch(
        `/admin/entitlement-presets/${encodeURIComponent(name)}`,
        { method: "DELETE" }
      );
      if (res.ok) {
        setNotice(`已删除预设「${name}」`);
        reloadDefault();
        await reload();
      } else if (res.status === 403) {
        setError("需要 superAdmin 权限");
      } else {
        setError(await adminErrorMessage(res, "删除失败，请稍后重试"));
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setDeleting(null);
      setConfirmDelete(null);
    }
  };

  if (!presets) {
    return phase === "error" ? (
      <AdminLoadError
        title="加载预设失败"
        error="无法读取权益预设，请稍后重试。"
        refreshing={refreshing}
        onRetry={() => void reload()}
      />
    ) : <EntitlementsSkeleton />;
  }

  return (
    <div className="space-y-6" aria-busy={refreshing}>
      {phase === "error" && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">预设列表刷新失败。</p>
          <Button variant="outline" size="sm" onClick={() => void reload()}>重新加载预设</Button>
        </div>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert className="border-success/40 bg-success/10">
          <AlertDescription className="text-success">{notice}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-5">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">新用户默认权益</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            未指定邀请权益时，新用户将获得这组权益。
          </p>
        </div>
        <div className="flex min-w-0 max-w-full items-center gap-2 max-sm:w-full">
          {defaultState === "saving" && (
            <Loader2 className="animate-spin text-muted-foreground" aria-hidden="true" size={14} />
          )}
          {defaultState === "saved" && (
            <span className="text-xs text-success">已保存</span>
          )}
          {defaultState === "loading" ? (
            <span role="status" className="text-sm text-muted-foreground">正在读取默认权益…</span>
          ) : defaultState === "error" ? (
            <>
              <span role="alert" className="text-sm text-destructive">默认权益读取失败</span>
              <Button variant="outline" size="sm" onClick={reloadDefault}>重新读取默认权益</Button>
            </>
          ) : (
            <MenuSelect
              value={defaultPreset ?? ""}
              onChange={(v) => void changeDefault(v)}
              disabled={defaultState === "saving" || refreshing}
              options={[{ value: "", label: "无默认权益" }, ...options]}
              aria-label="新用户默认权益"
              className="min-w-0 max-w-full max-sm:flex-1"
              size="sm"
            />
          )}
        </div>
      </div>

      <div>
        <div className="mb-3 flex items-center justify-between">
          <p className="text-sm font-medium text-foreground">全部预设</p>
          <Button
            type="button"
            size="sm"
            disabled={refreshing}
            onClick={() =>
              setEditing({ name: null, form: formFromItems([]) })
            }
          >
            <Plus aria-hidden="true" size={16} />
            新建预设
          </Button>
        </div>

        {presets.length === 0 ? (
          <PageState state="empty" title="暂无预设" description="新建预设后，可为用户一键套用权益。" />
        ) : (
          <div className="divide-y divide-border sm:rounded-lg sm:border sm:border-border">
            {presets.map((p) => (
              <div key={p.name} className="flex flex-col gap-3 py-4 sm:flex-row sm:px-4 sm:items-center">
                <div className="min-w-0 flex-1">
                  <div className="flex min-h-7 items-center gap-2">
                    <span className="wrap-anywhere text-sm font-medium text-foreground">{p.name}</span>
                    {defaultPreset === p.name && (
                      <span className="badge badge-success shrink-0">默认</span>
                    )}
                  </div>
                  <p className="mt-1 wrap-anywhere text-xs leading-relaxed text-muted-foreground">
                    {summarizeItems(p.items)}
                    {p.updatedAt && ` · 更新于 ${new Date(p.updatedAt + "Z").toLocaleDateString("zh-CN")}`}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2 max-sm:justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={refreshing || deleting === p.name}
                    onClick={() => confirmDelete === p.name
                      ? setConfirmDelete(null)
                      : setEditing({ name: p.name, form: formFromItems(p.items) })}
                  >
                    {confirmDelete === p.name ? "取消" : "编辑"}
                  </Button>
                  {confirmDelete === p.name ? (
                    <ActionButton
                      variant="destructive"
                      size="sm"
                      type="button"
                      onClick={() => void handleDelete(p.name)}
                      disabled={refreshing}
                      state={deleting === p.name ? "loading" : "idle"}
                      labels={{
                        idle: "确认删除",
                        loading: "删除中…",
                        success: "已删除",
                        error: "重试删除",
                      }}
                    />
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-destructive"
                      disabled={refreshing}
                      onClick={() => setConfirmDelete(p.name)}
                    >
                      删除
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {editing && (
        <PresetEditor
          name={editing.name}
          initialForm={editing.form}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            setNotice(editing.name ? `已保存预设「${editing.name}」` : "预设已创建");
            void reload();
          }}
        />
      )}
    </div>
  );
}
