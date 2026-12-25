import { useRef, useState, type FormEvent } from "react";
import { ApiError } from "../../lib/api/http";
import {
  applyQuickloginQuota,
  previewFromApiError,
  previewQuickloginQuota,
  type DeviceListData,
  type QuotaPreview,
} from "../../lib/api/quicklogin";
import { ActionButton, Button, Input, Label } from "@cqu-moe/ui";

export const PREVIEW_CHANGED_MESSAGE = "设备状态已变化，请确认最新名单";
const INVALID_QUOTA_MESSAGE = "设备额度必须是非负整数。";

function isValidQuota(value: string) {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
}

function previewDeviceList(
  label: string,
  devices: QuotaPreview["keptDevices"]
) {
  return (
    <div>
      <p className="text-xs font-medium text-foreground">{label}</p>
      {devices.length === 0 ? (
        <p className="mt-1 text-xs text-muted-foreground">无</p>
      ) : (
        <ul className="mt-1 list-inside list-disc space-y-1 text-xs text-muted-foreground">
          {devices.map((device) => (
            <li key={device.deviceId} className="break-words marker:text-muted-foreground">
              {device.deviceName} · Chrome {device.browserVersion}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type Quota = Pick<DeviceListData, "deviceLimit" | "revision">;

const RECHECK = "设备状态已变化，请重新检查额度。";

type EditorState =
  | { phase: "draft"; error?: string }
  | { phase: "previewing" }
  | { phase: "previewFailed"; error: string }
  | { phase: "ready"; preview: QuotaPreview; error?: string }
  | { phase: "applying"; preview: QuotaPreview }
  | { phase: "saved"; quota: Quota };

export default function QuotaEditor({ userId, currentQuota, onQuota }: {
  userId: string;
  currentQuota?: Quota | null;
  onQuota: (quota: Quota) => void;
}) {
  const [value, setValue] = useState("");
  const [state, setState] = useState<EditorState>({ phase: "draft" });
  const inputRef = useRef<HTMLInputElement>(null);
  const previewRequest = useRef(0);

  // A projection may be the result of the in-flight PUT itself. Only invalidate
  // a preview still awaiting confirmation, never a submission in progress.
  if (state.phase === "ready" && currentQuota &&
      currentQuota.revision > state.preview.revision && currentQuota.deviceLimit !== state.preview.oldLimit) {
    // Retire the token permanently, even if a later revision restores the old limit.
    setState({ phase: "previewFailed", error: RECHECK });
  }
  const preview = "preview" in state ? state.preview : null;
  const error = "error" in state ? state.error : undefined;
  const fieldInvalid = error === INVALID_QUOTA_MESSAGE;
  const busy = state.phase === "previewing" || state.phase === "applying";
  const saved = state.phase === "saved" && (!currentQuota ||
    currentQuota.revision <= state.quota.revision || currentQuota.deviceLimit === state.quota.deviceLimit);

  const acceptPreview = (next: QuotaPreview, error?: string) => {
    setState({ phase: "ready", preview: next, error });
    onQuota({ deviceLimit: next.oldLimit, revision: next.revision });
  };

  const editLimit = (next: string) => {
    // Editing away and back must not reactivate a token from an earlier draft.
    ++previewRequest.current;
    setValue(next);
    const clear = error === PREVIEW_CHANGED_MESSAGE || error === RECHECK || (fieldInvalid && isValidQuota(next));
    setState({ phase: "draft", error: clear ? undefined : error });
  };

  const requestPreview = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const request = ++previewRequest.current;
    const limit = Number(value);
    if (!isValidQuota(value)) {
      setState({ phase: "draft", error: INVALID_QUOTA_MESSAGE });
      inputRef.current?.focus();
      return;
    }
    setState({ phase: "previewing" });
    try {
      const result = await previewQuickloginQuota(userId, limit);
      if (request !== previewRequest.current) return;
      if (result.newLimit !== limit) throw new Error("预览额度与输入不符，请重新检查。");
      acceptPreview(result);
    } catch (caught) {
      if (request !== previewRequest.current) return;
      setState({ phase: "previewFailed", error: caught instanceof Error ? caught.message : "无法生成额度预览。" });
    }
  };

  const confirm = async () => {
    if (!preview || busy || !isValidQuota(value) || preview.newLimit !== Number(value)) return;
    setState({ phase: "applying", preview });
    try {
      const { deviceLimit, revision } = await applyQuickloginQuota(userId, preview);
      const quota = { deviceLimit, revision };
      setState({ phase: "saved", quota });
      onQuota(quota);
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "PREVIEW_CHANGED") {
        const latest = previewFromApiError(caught);
        if (latest?.newLimit === preview.newLimit) acceptPreview(latest, PREVIEW_CHANGED_MESSAGE);
        else setState({ phase: "previewFailed", error: RECHECK });
      } else {
        setState({
          phase: "ready", preview,
          error: caught instanceof Error && caught.message ? caught.message : "额度保存失败，请稍后重试。",
        });
      }
    }
  };

  return (
    <section
      className="space-y-3 border-t border-border pt-4"
      aria-labelledby="quicklogin-quota-heading"
      aria-busy={busy}
    >
      <div>
        <h4 id="quicklogin-quota-heading" className="text-sm font-medium text-foreground">
          快捷登录设备额度
        </h4>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          降低额度会停用最近联系较早的设备，不会把设备退出。
        </p>
      </div>
      <form onSubmit={requestPreview} className="flex flex-wrap items-end gap-2">
        <div className="grid gap-1.5">
          <Label htmlFor="quicklogin-device-limit" className="text-xs">
            设备数
          </Label>
          <Input
            id="quicklogin-device-limit"
            ref={inputRef}
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            value={value}
            readOnly={state.phase === "applying"}
            onChange={(event) => editLimit(event.target.value)}
            aria-invalid={fieldInvalid || undefined}
            aria-describedby={fieldInvalid ? "quicklogin-quota-error" : undefined}
            className="w-28"
          />
        </div>
        <ActionButton
          type="submit"
          variant="outline"
          disabled={busy}
          state={state.phase === "previewing" ? "loading" : state.phase === "previewFailed" ? "error" : "idle"}
          labels={{
            idle: "预览调整",
            loading: "正在检查…",
            success: "已生成预览",
            error: "重新检查",
          }}
        />
      </form>
      {error && <p id="quicklogin-quota-error" role="alert" className="text-sm text-destructive">{error}</p>}
      {saved && <p role="status" className="text-sm text-success">设备额度已保存</p>}
      {preview && (
        <div className="rounded-lg border border-border bg-muted p-3 text-sm">
          <p className="font-medium text-foreground">
            {preview.disabled.length > 0
              ? `将停用 ${preview.disabled.length} 台设备`
              : "不会停用设备"}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            保留 {preview.kept.length} 台，额度从 {preview.oldLimit} 调整为 {preview.newLimit}。
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {previewDeviceList("保留设备", preview.keptDevices)}
            {previewDeviceList("停用设备", preview.disabledDevices)}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <ActionButton
              type="button"
              disabled={busy}
              onClick={() => void confirm()}
              state={state.phase === "applying" ? "loading" : error ? "error" : "idle"}
              labels={{
                idle: "确认保存额度",
                loading: "正在保存…",
                success: "已保存",
                error: "重新保存",
              }}
            />
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setState({ phase: "draft" })}
            >
              取消调整
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
