// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api/http";
import type { QuotaPreview } from "../../lib/api/quicklogin";
import {
  cleanupUi,
  click,
  deferred,
  renderUi,
  setInputValue,
  settleUi,
  submit,
} from "../../lib/api/quicklogin.testbots";
import QuotaEditor, { PREVIEW_CHANGED_MESSAGE } from "./QuotaEditor";

const api = vi.hoisted(() => ({
  previewQuickloginQuota: vi.fn(),
  applyQuickloginQuota: vi.fn(),
  previewFromApiError: vi.fn((error: ApiError) => error.body?.preview ?? null),
}));

vi.mock("../../lib/api/quicklogin", () => api);

const PREVIEW: QuotaPreview = {
  token: "preview-token",
  expiresAt: 1_800_000_300_000,
  revision: 4,
  oldLimit: 5,
  newLimit: 3,
  kept: ["device-a", "device-b", "device-c"],
  disabled: ["device-d", "device-e"],
  keptDevices: [
    { deviceId: "device-a", deviceName: "实验室 Chrome", browserVersion: "140", lastSeenAt: 100 },
  ],
  disabledDevices: [
    { deviceId: "device-d", deviceName: "旧电脑 Chrome", browserVersion: "139", lastSeenAt: 50 },
    { deviceId: "device-e", deviceName: "备用 Chrome", browserVersion: "138", lastSeenAt: null },
  ],
};

const LATEST_PREVIEW: QuotaPreview = {
  ...PREVIEW,
  token: "latest-token",
  revision: 5,
  kept: ["device-b", "device-c", "device-d"],
  disabled: ["device-a", "device-e"],
  keptDevices: [
    { deviceId: "device-b", deviceName: "当前 Chrome", browserVersion: "140", lastSeenAt: 200 },
  ],
  disabledDevices: [
    { deviceId: "device-a", deviceName: "实验室 Chrome", browserVersion: "140", lastSeenAt: 100 },
    { deviceId: "device-e", deviceName: "备用 Chrome", browserVersion: "138", lastSeenAt: null },
  ],
};

function button(container: HTMLElement, name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")]
    .find((element) => element.textContent?.includes(name));
  if (!(found instanceof HTMLButtonElement)) throw new Error(`missing button: ${name}`);
  return found;
}

async function requestPreview(container: HTMLElement, value = "3") {
  const input = container.querySelector('input[type="number"]');
  const form = container.querySelector("form");
  if (!(input instanceof HTMLInputElement) || !(form instanceof HTMLFormElement)) {
    throw new Error("missing quota form");
  }
  await setInputValue(input, value);
  await submit(form);
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks();
});

afterEach(async () => {
  await cleanupUi();
});

describe("QuickLogin quota editor", () => {
  it("keeps the input tied to the confirmed value while applying, then clears the notice on edit", async () => {
    const applying = deferred<{ deviceLimit: number }>();
    api.previewQuickloginQuota.mockResolvedValueOnce(PREVIEW);
    api.applyQuickloginQuota.mockReturnValueOnce(applying.promise);
    const root = await renderUi(createElement(QuotaEditor, { userId: "user", onQuota: vi.fn() }));
    await requestPreview(root);
    await click(button(root, "确认保存额度"));
    const input = root.querySelector("input")!;
    expect(input.readOnly).toBe(true);
    applying.resolve({ deviceLimit: 3 });
    await settleUi();
    expect(input.readOnly).toBe(false);
    expect(root.textContent).toContain("设备额度已保存");
    await setInputValue(input, "4");
    expect(root.textContent).not.toContain("设备额度已保存");
  });

  it("does not restore a pending preview after editing away and back", async () => {
    const preview = deferred<QuotaPreview>();
    api.previewQuickloginQuota.mockReturnValueOnce(preview.promise);
    const root = await renderUi(createElement(QuotaEditor, { userId: "user", onQuota: vi.fn() }));
    await requestPreview(root);
    const input = root.querySelector("input")!;
    await setInputValue(input, "4");
    await setInputValue(input, "3");
    preview.resolve(PREVIEW);
    await settleUi();
    expect(root.textContent).not.toContain("确认保存额度");
    expect(button(root, "预览调整").disabled).toBe(false);
  });

  it("invalidates the previous confirmation immediately on edit, including an edit back to the same value", async () => {
    api.previewQuickloginQuota.mockResolvedValueOnce(PREVIEW);
    const root = await renderUi(createElement(QuotaEditor, { userId: "user", onQuota: vi.fn() }));
    await requestPreview(root);
    const input = root.querySelector("input")!;
    expect(root.textContent).toContain("确认保存额度");
    await setInputValue(input, "4");
    expect(root.textContent).not.toContain("确认保存额度");
    await setInputValue(input, "3");
    expect(root.textContent).not.toContain("确认保存额度");
    expect(api.applyQuickloginQuota).not.toHaveBeenCalled();
  });

  it.each(["3", "4"])("discards the old preview when a new preview of %s fails", async value => {
    api.previewQuickloginQuota.mockResolvedValueOnce(PREVIEW).mockRejectedValueOnce(new Error("预览失败"));
    const root = await renderUi(createElement(QuotaEditor, { userId: "user", onQuota: vi.fn() }));
    await requestPreview(root);
    await requestPreview(root, value);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("预览失败");
    expect(root.textContent).not.toContain("确认保存额度");
    expect(root.textContent).not.toContain("旧电脑 Chrome");
  });

  it.each(["success", "failure"])("ignores a late preview %s after editing and requesting a different limit", async outcome => {
    const old = deferred<QuotaPreview>();
    const current = { ...PREVIEW, token: "new-token", newLimit: 4 };
    api.previewQuickloginQuota.mockReturnValueOnce(old.promise).mockResolvedValueOnce(current);
    api.applyQuickloginQuota.mockResolvedValueOnce({ deviceLimit: 4 });
    const root = await renderUi(createElement(QuotaEditor, { userId: "user", onQuota: vi.fn() }));
    await requestPreview(root);
    await requestPreview(root, "4");
    if (outcome === "success") old.resolve(PREVIEW);
    else old.reject(new Error("过时的错误"));
    await settleUi();
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(root.textContent).toContain("额度从 5 调整为 4");
    await click(button(root, "确认保存额度"));
    expect(api.applyQuickloginQuota).toHaveBeenCalledWith("user", current);
  });

  it("focuses and describes an invalid quota, then clears its error when corrected", async () => {
    const container = await renderUi(createElement(QuotaEditor, {
      userId: "synthetic-user",
      onQuota: () => undefined,
    }));
    const input = container.querySelector<HTMLInputElement>('input[type="number"]')!;

    await requestPreview(container, "");
    expect(api.previewQuickloginQuota).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const description = document.getElementById(input.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toBe("设备额度必须是非负整数。");

    await setInputValue(input, "9007199254740992");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await setInputValue(input, "0");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(api.previewQuickloginQuota).not.toHaveBeenCalled();
  });

  it("uses a labeled non-negative integer form and supports cancelling a preview", async () => {
    api.previewQuickloginQuota.mockResolvedValue(PREVIEW);
    const container = await renderUi(createElement(QuotaEditor, {
      userId: "synthetic-user",
      onQuota: () => undefined,
    }));
    const input = container.querySelector('input[type="number"]');
    expect(input?.getAttribute("min")).toBe("0");
    expect(input?.id).not.toBe("");
    expect(container.querySelector(`label[for="${input?.id}"]`)).not.toBeNull();

    await requestPreview(container);
    expect(container.textContent).toContain("将停用 2 台设备");
    expect(container.textContent).toContain("旧电脑 Chrome");
    expect(container.textContent).toContain("实验室 Chrome");
    await click(button(container, "取消调整"));
    expect(container.textContent).not.toContain("确认保存额度");
  });

  it("requires a second explicit confirmation when the preview changes", async () => {
    api.previewQuickloginQuota.mockResolvedValue(PREVIEW);
    api.applyQuickloginQuota.mockRejectedValue(new ApiError(
      409,
      "PREVIEW_CHANGED",
      "设备状态已变化",
      { preview: LATEST_PREVIEW }
    ));
    const container = await renderUi(createElement(QuotaEditor, {
      userId: "synthetic-user",
      onQuota: () => undefined,
    }));

    await requestPreview(container);
    await click(button(container, "确认保存额度"));

    expect(api.applyQuickloginQuota).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(PREVIEW_CHANGED_MESSAGE);
    expect(container.textContent).toContain("将停用 2 台设备");
    expect(container.textContent).toContain("额度从 5 调整为 3");
    expect(container.textContent).toContain("当前 Chrome");
    expect(container.textContent).toContain("实验室 Chrome");
  });

  it.each(["missing", "mismatched"])("requires a fresh preview if the replacement is %s", async kind => {
    const replacement = kind === "missing" ? {} : { preview: { ...LATEST_PREVIEW, newLimit: 4 } };
    api.previewQuickloginQuota.mockResolvedValueOnce(PREVIEW).mockResolvedValueOnce(LATEST_PREVIEW);
    api.applyQuickloginQuota.mockRejectedValueOnce(new ApiError(409, "PREVIEW_CHANGED", "设备状态已变化", replacement));
    const root = await renderUi(createElement(QuotaEditor, { userId: "user", onQuota: vi.fn() }));
    await requestPreview(root);
    await click(button(root, "确认保存额度"));
    expect(root.textContent).not.toContain(PREVIEW_CHANGED_MESSAGE);
    expect(root.textContent).not.toContain("重新保存");
    await click(button(root, "重新检查"));
    expect(root.textContent).toContain("当前 Chrome");
    expect(root.textContent).toContain("确认保存额度");
    expect(api.applyQuickloginQuota).toHaveBeenCalledTimes(1);
  });

  it("does not announce success when apply fails", async () => {
    api.previewQuickloginQuota.mockResolvedValue(PREVIEW);
    api.applyQuickloginQuota.mockRejectedValue(new ApiError(
      503,
      "TEMPORARY_UNAVAILABLE",
      "服务暂时不可用"
    ));
    const observed = vi.fn();
    const container = await renderUi(createElement(QuotaEditor, {
      userId: "synthetic-user",
      onQuota: observed,
    }));

    await requestPreview(container);
    await click(button(container, "确认保存额度"));

    expect(container.textContent).toContain("服务暂时不可用");
    expect(container.textContent).not.toContain("设备额度已保存");
    expect(observed.mock.calls).toEqual([[{ deviceLimit: 5, revision: 4 }]]);
    await setInputValue(container.querySelector<HTMLInputElement>('input[type="number"]')!, "4");
    expect(container.textContent).toContain("服务暂时不可用");
  });
});
