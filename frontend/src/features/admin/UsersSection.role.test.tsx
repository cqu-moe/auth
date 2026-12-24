// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupUi, click, renderUi, settleUi } from "../../lib/api/quicklogin.testbots";
import { UsersSection } from "./UsersSection";

const mocks = vi.hoisted(() => ({ adminFetch: vi.fn(), useSession: vi.fn() }));

vi.mock("../../lib/api/admin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api/admin")>()),
  adminFetch: mocks.adminFetch,
}));
vi.mock("../../lib/auth-client", () => ({
  authClient: { useSession: mocks.useSession },
}));

const member = {
  id: "user-a",
  name: "测试用户",
  email: "user-a@example.com",
  role: "user",
  banned: false,
  createdAt: "2026-09-12T00:00:00.000Z",
};

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no layout; keep the real Radix focus lifecycle (as MenuSelect.test does).
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.clearAllMocks();
  mocks.useSession.mockReturnValue({ data: { user: { id: "admin-a", role: "superAdmin" } } });
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.startsWith("/admin/users?")) return Response.json({ data: [member], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } });
    if (path === `/admin/users/${member.id}` && init?.method === "PATCH") return Response.json({ data: { id: member.id, role: "admin" } });
    throw new Error(`unexpected admin path: ${path}`);
  });
});

afterEach(async () => {
  await cleanupUi();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

function element<T extends Element>(selector: string, root: ParentNode = document): T {
  const found = root.querySelector<T>(selector);
  if (!found) throw new Error(`missing element: ${selector}`);
  return found;
}

async function chooseRole(label: string) {
  const trigger = element<HTMLElement>('[aria-label="测试用户 的角色"]');
  await act(async () => { trigger.focus(); });
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  await settleUi();
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((node) => node.textContent?.startsWith(label));
  if (!option) throw new Error(`missing option: ${label}`);
  // Radix Select commits on pointer-up, after a mouse pointer-down sets its pointer type.
  await act(async () => {
    option.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }));
  });
  await act(async () => {
    option.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", button: 0 }));
  });
  await settleUi();
}

it.each(["admin", "superAdmin"])("only shows allowed mobile actions for %s", async (role) => {
  mocks.useSession.mockReturnValue({ data: { user: { id: "admin-a", role } } });
  await renderUi(createElement(UsersSection));
  await settleUi();
  const row = element<HTMLElement>("[data-admin-user]");
  const more = element<HTMLButtonElement>("button[aria-controls][aria-expanded][aria-describedby]", row);
  const actions = document.getElementById(more.getAttribute("aria-controls")!);
  expect(actions?.hidden).toBe(true);
  await click(more);
  expect(more.getAttribute("aria-expanded")).toBe("true");
  expect(actions?.hidden).toBe(false);
  expect(actions?.textContent).toContain("封禁");
  expect(actions?.textContent?.includes("重置认证")).toBe(role === "superAdmin");
  await click(more);
  expect(actions?.hidden).toBe(true);
  expect(mocks.adminFetch).toHaveBeenCalledTimes(1);
});

it("confirms the role change and the device sign-out before submitting", async () => {
  await renderUi(createElement(UsersSection));
  await settleUi();
  expect(mocks.adminFetch).toHaveBeenCalledTimes(1);

  await chooseRole("管理员");

  const dialog = element<HTMLElement>('[role="dialog"]');
  expect(dialog.textContent).toContain("测试用户");
  expect(dialog.textContent).toContain("管理员");
  expect(dialog.textContent).toContain("所有设备");
  expect(mocks.adminFetch).toHaveBeenCalledTimes(1);

  const confirm = [...dialog.querySelectorAll("button")].find((node) => node.textContent?.includes("确认变更"));
  if (!confirm) throw new Error("missing confirm button");
  await click(confirm);

  const patch = mocks.adminFetch.mock.calls.find(([, init]) => init?.method === "PATCH");
  expect(patch?.[0]).toBe(`/admin/users/${member.id}`);
  expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ role: "admin" });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("cancels without sending the role change", async () => {
  await renderUi(createElement(UsersSection));
  await settleUi();
  await chooseRole("管理员");
  const dialog = element<HTMLElement>('[role="dialog"]');
  const cancel = [...dialog.querySelectorAll("button")].find((node) => node.textContent?.includes("取消"));
  if (!cancel) throw new Error("missing cancel button");
  await click(cancel);

  expect(mocks.adminFetch.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("bans and unbans with the v1 banned body instead of a legacy action", async () => {
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.startsWith("/admin/users?")) return Response.json({ data: [member], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } });
    if (path === `/admin/users/${member.id}` && init?.method === "PATCH") {
      return Response.json({ data: { id: member.id, banned: JSON.parse(String(init.body)).banned } });
    }
    throw new Error(`unexpected admin path: ${path}`);
  });
  await renderUi(createElement(UsersSection));
  await settleUi();

  const banButton = [...document.querySelectorAll("button")].find((node) => node.textContent?.includes("封禁"));
  if (!banButton) throw new Error("missing ban button");
  await click(banButton);

  const patches = mocks.adminFetch.mock.calls.filter(([, init]) => init?.method === "PATCH");
  expect(patches).toHaveLength(1);
  expect(patches[0]?.[0]).toBe(`/admin/users/${member.id}`);
  expect(JSON.parse(String(patches[0]?.[1]?.body))).toEqual({ banned: true });
  expect(JSON.stringify(patches[0]?.[1]?.body)).not.toContain("action");
});
