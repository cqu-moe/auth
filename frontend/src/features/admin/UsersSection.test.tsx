// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupUi,
  click,
  renderUi,
  setInputValue,
  settleUi,
  submit,
} from "../../lib/api/quicklogin.testbots";
import { EntitlementPanel } from "./UsersSection";
import { EntitlementsSection } from "./EntitlementsSection";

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
  previewFromApiError: () => null,
}));

function button(root: ParentNode, name: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")]
    .find((element) => element.textContent?.includes(name));
  if (!(found instanceof HTMLButtonElement)) throw new Error(`missing button: ${name}`);
  return found;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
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
  vi.clearAllMocks();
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
  expect(actions?.querySelector('[role="status"]')?.textContent).toBe("已保存");
});

describe("admin QuickLogin quota integration", () => {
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
    // 权益面板渲染在共享 Dialog 的传送门里，内容挂载到 document.body。
    const input = document.querySelector("#quicklogin-device-limit");
    const form = document.querySelector("form");
    if (!(input instanceof HTMLInputElement) || !(form instanceof HTMLFormElement)) {
      throw new Error("missing quota form");
    }

    await setInputValue(input, "3");
    await submit(form);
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

  it("hides manual-only external entitlements from preset editing", async () => {
    mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/admin/entitlement-presets" && (!init || init.method === "GET")) {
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
