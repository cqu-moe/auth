// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupUi,
  click,
  deferred,
  renderUi,
  setInputValue,
  settleUi,
  submit,
} from "../../lib/api/quicklogin.testbots";
import { EntitlementPanel } from "./UsersSection";
import { EntitlementsSection } from "./EntitlementsSection";
import { ApiError } from "../../lib/api/http";

const mocks = vi.hoisted(() => ({
  adminFetch: vi.fn(),
  previewQuickloginQuota: vi.fn(),
  applyQuickloginQuota: vi.fn(),
}));

vi.mock("../../lib/api/admin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api/admin")>()),
  adminFetch: mocks.adminFetch,
}));
vi.mock("../../lib/api/quicklogin", () => ({
  previewQuickloginQuota: mocks.previewQuickloginQuota,
  applyQuickloginQuota: mocks.applyQuickloginQuota,
  previewFromApiError: (error: ApiError) => error.body?.preview ?? null,
}));

function button(root: ParentNode, name: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")]
    .find((element) => element.textContent?.includes(name));
  if (!(found instanceof HTMLButtonElement)) throw new Error(`missing button: ${name}`);
  return found;
}

function checkbox(root: ParentNode, label: string): HTMLInputElement {
  const row = [...root.querySelectorAll("label")]
    .find((element) => element.textContent?.includes(label));
  const input = row?.querySelector('input[type="checkbox"]');
  if (!(input instanceof HTMLInputElement)) throw new Error(`missing checkbox: ${label}`);
  return input;
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks();
  mocks.adminFetch.mockImplementation(async (path: string) => {
    if (path.endsWith("/entitlements")) {
      return Response.json({ data: [] });
    }
    if (path === "/admin/entitlement-presets") {
      return Response.json({ data: [] });
    }
    throw new Error(`unexpected admin path: ${path}`);
  });
  mocks.previewQuickloginQuota.mockResolvedValue({
    token: "preview-token",
    expiresAt: 1_800_000_300_000,
    revision: 4,
    oldLimit: 5,
    newLimit: 3,
    kept: [],
    disabled: [],
    keptDevices: [],
    disabledDevices: [],
  });
  mocks.applyQuickloginQuota.mockResolvedValue({
    masterEnabled: true,
    deviceLimit: 3,
    used: 0,
    revision: 5,
    devices: [],
  });
});

afterEach(async () => {
  await cleanupUi();
});

it("shows failed saves and a successful retry beside the dialog actions without losing edits", async () => {
  const user = {
    id: "user-a", name: "测试用户", email: "user-a@example.com", role: "user",
    banned: false, createdAt: "2026-09-12T00:00:00.000Z",
  };
  await renderUi(createElement(EntitlementPanel, { user, canEditQuota: false, onClose: vi.fn() }));
  const enabled = checkbox(document, "通知存档访问");
  await click(enabled);
  mocks.adminFetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
  await click(button(document, "保存"));
  const actions = document.querySelector(".admin-dialog-actions");
  expect(actions?.querySelector('[role="alert"]')?.textContent).toContain("保存失败");
  expect(enabled.checked).toBe(true);
  expect(document.querySelector('.admin-dialog-body [role="alert"]')).toBeNull();
  await click(button(document, "保存"));
  expect(actions?.querySelector('[role="alert"]')).toBeNull();
  expect(actions?.querySelector('[role="status"]')?.textContent).toBe("普通权益已保存");
  await click(checkbox(document, "通知存档访问"));
  expect([...actions!.querySelectorAll('[role="status"]')].map(node => node.textContent)).not.toContain("普通权益已保存");
});

it.each([
  ["PATCH", 503], ["PUT", 503], ["PATCH", 200],
] as const)("blocks stale edits after %s succeeds and refresh returns invalid data (%i)", async (method, status) => {
  const user = { id: "user-a", name: "测试用户", email: "user-a@example.com", role: "user",
    banned: false, createdAt: "2026-09-12T00:00:00.000Z" };
  const feed = { subsystem: "feed", capability: "access", value: "1" };
  let reads = 0;
  const writes: string[] = [];
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/admin/entitlement-presets") return Response.json({ data: [{ name: "通知存档", items: [feed], updatedAt: "2026-09-12" }] });
    if (init?.method === "PATCH" || init?.method === "PUT") {
      writes.push(init.method);
      return Response.json({ data: {} });
    }
    reads++;
    if (reads === 2) return Response.json({}, { status });
    return Response.json({ data: reads === 1 ? [] : [feed] });
  });
  await renderUi(createElement(EntitlementPanel, { user, canEditQuota: false, onClose: vi.fn() }));
  if (method === "PUT") await click(checkbox(document, "通知存档访问"));
  await click(button(document, method === "PUT" ? "保存" : "套用"));
  const dialog = document.querySelector('[role="dialog"]')!;
  const result = method === "PUT" ? "普通权益已保存" : "已套用预设「通知存档」";
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(`${result}，刷新权益失败`);
  expect(button(dialog, "保存").disabled).toBe(true);
  expect(dialog.querySelector('input[type="checkbox"]')).toBeNull();
  expect(dialog.querySelector('[aria-label="选择要套用的预设"]')).toBeNull();
  await click(button(dialog, "重新查询"));
  expect(writes).toEqual([method]);
  expect(checkbox(dialog, "通知存档访问").checked).toBe(true);
  expect(button(dialog, "保存").disabled).toBe(false);
});

describe("admin QuickLogin quota integration", () => {
  async function editQuota() {
    const user = {
      id: "user-a", name: "测试用户", email: "user-a@example.com", role: "user",
      banned: false, createdAt: "2026-09-12T00:00:00.000Z",
    };
    await renderUi(createElement(EntitlementPanel, { user, canEditQuota: true, onClose: vi.fn() }));
    const input = document.querySelector<HTMLInputElement>("#quicklogin-device-limit");
    if (!input?.form) throw new Error("missing quota form");
    await setInputValue(input, "3");
    return input;
  }

  it.each(["network", "http", "malformed"])("isolates %s preset failures from edits and retries only presets", async failure => {
    let presetReads = 0;
    let reads = 0;
    mocks.adminFetch.mockImplementation(async (path: string) => {
      if (path === "/admin/entitlement-presets") {
        if (++presetReads > 1) return Response.json({ data: [{ name: "示例", items: [], updatedAt: "2026-09-12" }] });
        if (failure === "network") throw new Error("offline");
        return failure === "http" ? new Response(null, { status: 503 }) : Response.json({ data: [{ name: "示例", items: [] }] });
      }
      reads++;
      return Response.json({ data: [] });
    });
    const input = await editQuota();
    const flag = checkbox(document, "通知存档访问");
    await click(flag);
    expect(button(document.querySelector(".admin-dialog-actions")!, "保存").disabled).toBe(false);
    await click(button(document, "重新加载预设"));
    expect(presetReads).toBe(2);
    expect(reads).toBe(1);
    expect(flag.isConnected && flag.checked).toBe(true);
    expect(input.value).toBe("3");
    expect(button(document, "套用").disabled).toBe(false);
  });

  it("saves and reloads ordinary rights without waiting for or re-reading presets", async () => {
    const pending = deferred<Response>();
    let presetReads = 0;
    let saved = false;
    mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/admin/entitlement-presets") {
        if (++presetReads > 1) throw new Error("offline");
        return pending.promise;
      }
      if (init?.method === "PUT") saved = true;
      return Response.json({ data: saved ? [{ subsystem: "feed", capability: "access", value: "1" }] : [] });
    });
    await editQuota();
    await click(checkbox(document, "通知存档访问"));
    const actions = document.querySelector(".admin-dialog-actions")!;
    await click(button(actions, "保存"));
    pending.reject(new Error("offline"));
    await settleUi();
    expect(presetReads).toBe(1);
    expect(checkbox(document, "通知存档访问").checked).toBe(true);
    expect(button(actions, "保存").disabled).toBe(false);
    expect(actions.textContent).toContain("普通权益已保存");
    expect(document.body.textContent).not.toContain("刷新权益失败");
  });

  it.each(["保存", "套用"])("keeps the confirmed limit through %s until the projected value catches up", async action => {
    let projected = "5";
    mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/entitlement-presets")) return Response.json({ data: [{ name: "学生", items: [], updatedAt: "2026-09-12" }] });
      if (init?.method === "PUT" || init?.method === "PATCH") return Response.json({ data: {} });
      return Response.json({ data: [{ subsystem: "cqu", capability: "quicklogin_device_limit", value: projected }] });
    });
    const input = await editQuota();
    const displayed = () => document.querySelector('[aria-label="快捷登录设备额度当前值"]')?.textContent;
    const refresh = () => click(button(action === "保存" ? document.querySelector(".admin-dialog-actions")! : document, action));
    expect(displayed()).toContain("5 台");
    await submit(input.form!);
    await click(button(document, "确认保存额度"));
    expect(displayed()).toContain("3 台");
    await refresh();
    expect(displayed()).toContain("3 台");
    projected = "3";
    await refresh();
    projected = "4";
    await refresh();
    expect(displayed()).toContain("4 台");
    expect(mocks.applyQuickloginQuota).toHaveBeenCalledTimes(1);
  });

  it("can skip the saved limit and ignores older projections even when values match", async () => {
    let projection = { value: "5", quickloginRevision: 4 };
    mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/entitlement-presets")) return Response.json({ data: [] });
      if (init?.method === "PUT") return Response.json({ data: {} });
      return Response.json({ data: [{ subsystem: "cqu", capability: "quicklogin_device_limit", ...projection }] });
    });
    const input = await editQuota();
    await submit(input.form!);
    await click(button(document, "确认保存额度"));
    const refresh = () => click(button(document.querySelector(".admin-dialog-actions")!, "保存"));
    const current = () => document.querySelector('[aria-label="快捷登录设备额度当前值"]')?.textContent;
    projection = { value: "3", quickloginRevision: 2 };
    await refresh();
    projection = { value: "5", quickloginRevision: 4 };
    await refresh();
    expect(current()).toContain("3 台");
    projection = { value: "4", quickloginRevision: 6 };
    await refresh();
    expect(current()).toContain("4 台");
    projection = { value: "3", quickloginRevision: 5 };
    await refresh();
    expect(current()).toContain("4 台");
  });

  it.each(["new preview", "conflict"])("updates the matrix from a newer %s before projection catches up", async source => {
    const input = await editQuota();
    await submit(input.form!);
    await click(button(document, "确认保存额度"));
    const latest = {
      oldLimit: 4, newLimit: 2, revision: 7, token: "new", expiresAt: 1_800_000_300_000,
      kept: [], disabled: [], keptDevices: [], disabledDevices: [],
    };
    await setInputValue(input, "2");
    mocks.previewQuickloginQuota.mockResolvedValueOnce(
      source === "conflict" ? { ...latest, oldLimit: 3, revision: 5, token: "before" } : latest
    );
    await submit(input.form!);
    if (source === "conflict") {
      mocks.applyQuickloginQuota.mockRejectedValueOnce(new ApiError(409, "PREVIEW_CHANGED", "设备状态已变化", { preview: latest }));
      await click(button(document, "确认保存额度"));
    }
    expect(document.body.textContent).toContain("额度从 4 调整为 2");
    expect(document.querySelector('[aria-label="快捷登录设备额度当前值"]')?.textContent).toContain("4 台");
  });

  it("retires a preview if a later projection confirms a change to its starting limit", async () => {
    const input = await editQuota();
    await submit(input.form!);
    mocks.adminFetch.mockResolvedValueOnce(Response.json({ data: {} }))
      .mockResolvedValueOnce(Response.json({ data: [
        { subsystem: "cqu", capability: "quicklogin_device_limit", value: "4", quickloginRevision: 6 },
      ] }));
    await click(button(document.querySelector(".admin-dialog-actions")!, "保存"));
    expect(document.querySelector('[aria-label="快捷登录设备额度当前值"]')?.textContent).toContain("4 台");
    expect(document.body.textContent).not.toContain("确认保存额度");
    expect(document.body.textContent).toContain("请重新检查额度");
    expect(input.value).toBe("3");
    // Even if another administrator restores the original limit, this token is retired.
    mocks.adminFetch.mockResolvedValueOnce(Response.json({ data: {} }))
      .mockResolvedValueOnce(Response.json({ data: [
        { subsystem: "cqu", capability: "quicklogin_device_limit", value: "5", quickloginRevision: 7 },
      ] }));
    await click(button(document.querySelector(".admin-dialog-actions")!, "保存"));
    expect(document.body.textContent).not.toContain("确认保存额度");
    expect(document.body.textContent).toContain("请重新检查额度");
  });

  it.each(["draft", "preview"])("keeps the quota %s across a save, failed reload and retry", async stage => {
    const input = await editQuota();
    if (stage === "preview") await submit(input.form!);
    const reload = deferred<Response>();
    mocks.adminFetch.mockResolvedValueOnce(Response.json({ data: {} })).mockReturnValueOnce(reload.promise);
    await click(button(document.querySelector(".admin-dialog-actions")!, "保存"));
    expect(document.contains(input)).toBe(true);
    reload.resolve(new Response(null, { status: 503 }));
    await settleUi();
    expect(input.isConnected).toBe(true);
    await click(button(document, "重新查询"));
    expect(document.querySelector<HTMLInputElement>("#quicklogin-device-limit")?.value).toBe("3");
    if (stage === "preview") {
      await click(button(document, "确认保存额度"));
      expect(mocks.applyQuickloginQuota).toHaveBeenCalledWith("user-a", expect.objectContaining({ token: "preview-token" }));
    }
  });

  it("preserves a quota preview when a preset is applied to ordinary entitlements", async () => {
    mocks.adminFetch.mockImplementation(async (path: string) => path === "/admin/entitlement-presets"
      ? Response.json({ data: [{ name: "通知存档", items: [], updatedAt: "2026-09-12" }] })
      : Response.json({ data: [] }));
    const input = await editQuota();
    await submit(input.form!);
    await click(button(document, "套用"));
    expect(document.body.textContent).toContain("已套用预设「通知存档」");
    expect(document.querySelector<HTMLInputElement>("#quicklogin-device-limit")?.value).toBe("3");
    expect(button(document, "确认保存额度").disabled).toBe(false);
    expect(mocks.applyQuickloginQuota).not.toHaveBeenCalled();
  });

  it.each(["success", "failure"])("waits for the quota apply %s when its projection arrives first", async outcome => {
    const apply = deferred<{ deviceLimit: number; revision: number }>();
    mocks.applyQuickloginQuota.mockReturnValueOnce(apply.promise);
    const input = await editQuota();
    await submit(input.form!);
    await click(button(document, "确认保存额度"));
    mocks.adminFetch.mockResolvedValueOnce(Response.json({ data: {} })).mockResolvedValueOnce(Response.json({ data: [
      { subsystem: "cqu", capability: "quicklogin_device_limit", value: "3", quickloginRevision: 5 },
    ] }));
    await click(button(document.querySelector(".admin-dialog-actions")!, "保存"));
    expect(document.querySelector("#quicklogin-quota-error")).toBeNull();
    expect(input.readOnly).toBe(true);
    if (outcome === "success") apply.resolve({ deviceLimit: 3, revision: 5 });
    else apply.reject(new Error("请求失败"));
    await settleUi();
    expect(document.body.textContent?.includes("设备额度已保存")).toBe(outcome === "success");
    expect(document.body.textContent?.includes("请重新检查额度")).toBe(outcome === "failure");
    expect(document.body.textContent).not.toContain("重新保存");
    expect(input.readOnly).toBe(false);
  });

  it.each(["success", "failure"])("keeps quota apply %s visible when entitlements reload concurrently", async outcome => {
    const apply = deferred<{ deviceLimit: number }>();
    const reload = deferred<Response>();
    mocks.applyQuickloginQuota.mockReturnValueOnce(apply.promise);
    const input = await editQuota();
    await submit(input.form!);
    await click(button(document, "确认保存额度"));
    mocks.adminFetch.mockResolvedValueOnce(Response.json({ data: {} })).mockReturnValueOnce(reload.promise);
    const actions = document.querySelector(".admin-dialog-actions")!;
    await click(button(actions, "保存"));
    if (outcome === "success") {
      apply.resolve({ deviceLimit: 3 });
      await settleUi();
    }
    reload.resolve(Response.json({ data: [{ subsystem: "cqu", capability: "quicklogin_device_limit", value: "5" }] }));
    await settleUi();
    if (outcome === "failure") {
      apply.reject(new Error("设备额度保存失败"));
      await settleUi();
      expect(document.querySelector("#quicklogin-quota-error")?.textContent).toBe("设备额度保存失败");
      expect(button(document, "重新保存").disabled).toBe(false);
    } else {
      expect(document.body.textContent).toContain("设备额度已保存");
      expect(document.querySelector('[aria-label="快捷登录设备额度当前值"]')?.textContent).toContain("3 台");
    }
    expect(actions.querySelector('[role="status"]')?.textContent).toBe("普通权益已保存");
  });

  it("keeps an optional numeric entitlement editable after clearing and rejects an empty save", async () => {
    mocks.adminFetch.mockImplementation(async (path: string) => {
      if (path.endsWith("/entitlements")) {
        return Response.json({
          data: [
            { subsystem: "calendar", capability: "sync", value: "1" },
            { subsystem: "calendar", capability: "external", value: "1" },
            { subsystem: "calendar", capability: "sync_interval", value: "" },
            { subsystem: "calendar", capability: "manual_refresh", value: "" },
            { subsystem: "calendar", capability: "external_sync_interval", value: "30" },
            { subsystem: "calendar", capability: "external_manual_refresh", value: "7" },
          ],
        });
      }
      if (path === "/admin/entitlement-presets") {
        return Response.json({ data: [] });
      }
      throw new Error(`unexpected admin path: ${path}`);
    });
    await renderUi(createElement(EntitlementPanel, {
      user: {
        id: "user-a",
        name: "测试用户",
        email: "user-a@example.com",
        role: "user",
        banned: false,
        createdAt: "2026-09-12T00:00:00.000Z",
      },
      canEditQuota: true,
      onClose: () => undefined,
    }));
    const input = document.querySelector('[aria-label="外部自动同步间隔数值"]');
    if (!(input instanceof HTMLInputElement)) throw new Error("missing external interval input");

    await setInputValue(input, "");
    expect(document.contains(input)).toBe(true);
    expect(input.value).toBe("");
    await click(button(document, "保存"));
    expect(document.body.textContent).toContain("请填写外部自动同步间隔数值");
    expect(mocks.adminFetch.mock.calls.every(([, init]) => init?.method !== "PUT")).toBe(true);

    await setInputValue(input, "20");
    expect(input.value).toBe("20");
    await click(button(document, "保存"));
    const save = mocks.adminFetch.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(save).toBeDefined();
    expect(JSON.parse(String(save?.[1]?.body))).toMatchObject({
      items: expect.arrayContaining([
        { subsystem: "calendar", capability: "external_sync_interval", value: "20" },
      ]),
    });
  });

  it("updates only quota and preserves local entitlement edits when apply completes", async () => {
    const apply = deferred<{
      masterEnabled: boolean;
      deviceLimit: number;
      used: number;
      revision: number;
      devices: never[];
    }>();
    mocks.applyQuickloginQuota.mockReturnValue(apply.promise);
    const input = await editQuota();
    await submit(input.form!);
    await click(button(document, "确认保存额度"));
    const calendarSync = checkbox(document, "日历同步");
    await click(calendarSync);
    expect(calendarSync.checked).toBe(true);

    apply.resolve({
      masterEnabled: true,
      deviceLimit: 3,
      used: 0,
      revision: 5,
      devices: [],
    });
    await settleUi();

    expect(document.body.textContent).toContain("设备额度已保存");
    expect(calendarSync.checked).toBe(true);
    expect(document.querySelector('[aria-label="快捷登录设备额度当前值"]')?.textContent)
      .toContain("3 台");
    expect(mocks.adminFetch).toHaveBeenCalledTimes(2);
  });

  it("validates the same preset contract in management and retries without reloading the default", async () => {
    let reads = 0;
    let defaults = 0;
    mocks.adminFetch.mockImplementation(async (path: string) => {
      if (path === "/admin/entitlement-default") {
        defaults++;
        return Response.json({ data: { preset: null } });
      }
      return Response.json({ data: ++reads === 1
        ? [{ name: "无效", items: [] }]
        : [{ name: "通知存档", items: [], updatedAt: "2026-09-12" }] });
    });
    const root = await renderUi(createElement(EntitlementsSection));
    expect(root.textContent).toContain("加载预设失败");
    await click(button(root, "重试"));
    expect(root.textContent).toContain("通知存档");
    expect(defaults).toBe(1);
  });

  it("keeps preset management available when only the default request fails", async () => {
    let reads = 0;
    mocks.adminFetch.mockImplementation(async (path: string) => {
      if (path === "/admin/entitlement-default") {
        if (++reads === 1) throw new Error("offline");
        return Response.json({ data: { preset: "学生" } });
      }
      return Response.json({ data: [{ name: "学生", items: [], updatedAt: "2026-09-12" }] });
    });
    const root = await renderUi(createElement(EntitlementsSection));
    expect(button(root, "新建预设").disabled).toBe(false);
    expect(root.querySelector('[aria-label="新用户默认权益"]')).toBeNull();
    await click(button(root, "重新读取默认权益"));
    expect(root.querySelector('[aria-label="新用户默认权益"]')?.textContent).toContain("学生");
    expect(mocks.adminFetch.mock.calls.filter(([path]) => path.endsWith("/entitlement-presets"))).toHaveLength(1);
  });

  it("hides manual-only external entitlements from preset editing", async () => {
    mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/admin/entitlement-presets" && (init?.method ?? "GET") === "GET") {
        return Response.json({ data: [] });
      }
      if (path === "/admin/entitlement-default") {
        return Response.json({ data: { preset: null } });
      }
      if (path === "/admin/entitlement-presets/manual-only" && init?.method === "PUT") {
        return Response.json({ data: { name: "manual-only", items: [] } });
      }
      throw new Error(`unexpected admin path: ${path}`);
    });
    await renderUi(createElement(EntitlementsSection));
    await click(button(document, "新建预设"));
    expect(document.body.textContent).not.toContain("外部自动同步间隔");
    expect(document.body.textContent).not.toContain("外部每日手动刷新上限");

    const name = document.querySelector("#preset-name");
    if (!(name instanceof HTMLInputElement)) throw new Error("missing preset name");
    await setInputValue(name, "manual-only");
    await click(button(document, "保存"));
    const save = mocks.adminFetch.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(save).toBeDefined();
    expect(JSON.parse(String(save?.[1]?.body))).toEqual({ items: [] });
  });

  it("shows the normalized server message when a preset save is rejected", async () => {
    mocks.adminFetch.mockImplementation(async (path: string) => {
      if (path === "/admin/entitlement-presets") {
        return Response.json({ data: [] });
      }
      if (path === "/admin/entitlement-default") {
        return Response.json({ data: { preset: null } });
      }
      if (path === "/admin/entitlement-presets/manual-only") {
        return Response.json({
          // v1 Problem Details：顶层 detail 即展示文案。
          type: "about:blank", title: "Bad Request", status: 400,
          code: "MANUAL_ONLY_ENTITLEMENT", detail: "外部课表权益不能加入预设",
        }, { status: 400 });
      }
      throw new Error(`unexpected admin path: ${path}`);
    });
    await renderUi(createElement(EntitlementsSection));
    await click(button(document, "新建预设"));
    const name = document.querySelector("#preset-name");
    if (!(name instanceof HTMLInputElement)) throw new Error("missing preset name");
    await setInputValue(name, "manual-only");
    await click(button(document, "保存"));

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.querySelector('[role="alert"]')?.textContent)
      .toBe("外部课表权益不能加入预设");
    expect(document.querySelector("#preset-name")).toHaveProperty("value", "manual-only");
  });

  it("applies a preset through the v1 PATCH entitlements merge", async () => {
    mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/admin/users/user-a/entitlements" && (!init || init.method === "GET")) {
        return Response.json({ data: [] });
      }
      if (path === "/admin/entitlement-presets") {
        return Response.json({ data: [{ name: "学生", items: [], updatedAt: "2026-09-12T00:00:00Z" }] });
      }
      if (path === "/admin/users/user-a/entitlements" && init?.method === "PATCH") {
        return Response.json({ data: { applied: 2 } });
      }
      throw new Error(`unexpected admin path: ${path}`);
    });
    await renderUi(createElement(EntitlementPanel, {
      user: { id: "user-a", name: "测试用户", email: "user-a@example.com", role: "user", banned: false, createdAt: "2026-09-12T00:00:00.000Z" },
      canEditQuota: false,
      onClose: () => undefined,
    }));

    await click(button(document, "套用"));
    const merge = mocks.adminFetch.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(merge?.[0]).toBe("/admin/users/user-a/entitlements");
    expect(JSON.parse(String(merge?.[1]?.body))).toEqual({ preset: "学生" });
    expect(document.body.textContent).toContain("已套用预设「学生」");
    expect(mocks.adminFetch.mock.calls.some(([path]) => String(path).endsWith("/preset"))).toBe(false);
  });

  it("shows role-inherited feed administration as effective and non-revocable", async () => {
    await renderUi(createElement(EntitlementPanel, {
      user: {
        id: "admin-a",
        name: "测试管理员",
        email: "admin-a@example.com",
        role: "admin",
        banned: false,
        createdAt: "2026-09-12T00:00:00.000Z",
      },
      canEditQuota: true,
      onClose: () => undefined,
    }));
    const input = checkbox(document, "通知存档管理");
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(true);
    expect(document.body.textContent)
      .toContain("由当前角色继承，不能通过权益撤销移除");
  });
});
