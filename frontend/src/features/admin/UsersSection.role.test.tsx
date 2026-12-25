// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupUi, click, deferred, renderUi, setInputValue, settleUi } from "../../lib/api/quicklogin.testbots";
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

const anotherMember = {
  ...member,
  id: "user-b",
  name: "另一个用户",
  email: "user-b@example.com",
};

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no layout; keep the real Radix focus lifecycle (as MenuSelect.test does).
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.resetAllMocks();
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

function pageOf(data: typeof member[], page = 1) {
  return Response.json({ data, pagination: { page, limit: 20, total: 21, totalPages: 2 } });
}

function action(root: ParentNode, label: string) {
  const button = [...root.querySelectorAll("button")].find(node => node.textContent === label);
  if (!button) throw new Error(`missing button: ${label}`);
  return button;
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

it.each([false, true])("keeps role PATCH loading out of ban buttons (banned: %s)", async (banned) => {
  const patch = deferred<Response>();
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.startsWith("/admin/users?")) {
      return Response.json({
        data: [{ ...member, banned }],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      });
    }
    if (path === `/admin/users/${member.id}` && init?.method === "PATCH") {
      return patch.promise;
    }
    throw new Error(`unexpected admin path: ${path}`);
  });
  await renderUi(createElement(UsersSection));
  await settleUi();

  await chooseRole("管理员");
  const dialog = element<HTMLElement>('[role="dialog"]');
  const confirm = [...dialog.querySelectorAll("button")].find((node) => node.textContent?.includes("确认变更"));
  if (!confirm) throw new Error("missing confirm button");
  await click(confirm);

  const mobile = element<HTMLElement>('[class~="lg:hidden"]');
  const desktop = element<HTMLElement>('[class~="lg:block"]');
  for (const root of [mobile, desktop]) {
    expect(action(root, "权益").disabled).toBe(true);
    const banButton = element<HTMLButtonElement>("button[aria-busy]", root);
    expect(banButton.textContent).toBe(banned ? "解封" : "封禁");
    expect(banButton.getAttribute("aria-busy")).toBe("false");
    expect(banButton.disabled).toBe(true);
  }
  const roleSelects = document.querySelectorAll<HTMLButtonElement>('[aria-label="测试用户 的角色"]');
  expect(roleSelects).toHaveLength(2);
  expect([...roleSelects].every((select) => select.disabled)).toBe(true);
  expect(document.body.textContent).not.toContain("正在封禁");
  expect(document.body.textContent).not.toContain("正在解封");

  patch.resolve(Response.json({ data: { id: member.id, role: "admin" } }));
  await settleUi();

  expect(element<HTMLButtonElement>("button[aria-busy]", mobile).disabled).toBe(false);
  expect(element<HTMLButtonElement>("button[aria-busy]", desktop).disabled).toBe(false);
});

it("keeps loading isolated while different users are banned concurrently", async () => {
  const firstPatch = deferred<Response>();
  const secondPatch = deferred<Response>();
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.startsWith("/admin/users?")) {
      return Response.json({
        data: [member, anotherMember],
        pagination: { page: 1, limit: 20, total: 2, totalPages: 1 },
      });
    }
    if (path === `/admin/users/${member.id}` && init?.method === "PATCH") return firstPatch.promise;
    if (path === `/admin/users/${anotherMember.id}` && init?.method === "PATCH") return secondPatch.promise;
    throw new Error(`unexpected admin path: ${path}`);
  });
  await renderUi(createElement(UsersSection));
  await settleUi();

  const mobile = element<HTMLElement>('[class~="lg:hidden"]');
  const rows = [...mobile.querySelectorAll<HTMLElement>("[data-admin-user]")];
  const firstBan = element<HTMLButtonElement>("button[aria-busy]", rows[0]!);
  const secondBan = element<HTMLButtonElement>("button[aria-busy]", rows[1]!);
  await click(firstBan);

  expect(firstBan.textContent).toBe("正在封禁…");
  expect(firstBan.getAttribute("aria-busy")).toBe("true");
  expect(firstBan.disabled).toBe(true);
  expect(secondBan.textContent).toBe("封禁");
  expect(secondBan.disabled).toBe(false);
  const roleSelects = [...mobile.querySelectorAll<HTMLButtonElement>('[role="combobox"]')];
  expect(roleSelects[0]?.disabled).toBe(true);
  expect(roleSelects[1]?.disabled).toBe(false);

  await click(secondBan);
  expect(firstBan.textContent).toBe("正在封禁…");
  expect(secondBan.textContent).toBe("正在封禁…");

  const patches = mocks.adminFetch.mock.calls.filter(([, init]) => init?.method === "PATCH");
  expect(patches).toHaveLength(2);
  expect(JSON.parse(String(patches[0]?.[1]?.body))).toEqual({ banned: true });
  expect(JSON.parse(String(patches[1]?.[1]?.body))).toEqual({ banned: true });

  secondPatch.resolve(Response.json({ data: { id: anotherMember.id, banned: true } }));
  await settleUi();
  expect(firstBan.textContent).toBe("正在封禁…");
  expect(firstBan.getAttribute("aria-busy")).toBe("true");
  expect(secondBan.getAttribute("aria-busy")).toBe("false");

  firstPatch.resolve(Response.json({ data: { id: member.id, banned: true } }));
  await settleUi();
  expect(firstBan.getAttribute("aria-busy")).toBe("false");
  expect(secondBan.getAttribute("aria-busy")).toBe("false");
});

it.each(["success", "failure"])("ignores a stale list %s after concurrent bans", async (outcome) => {
  const members = [member, anotherMember];
  const list = (bannedCount: number) => Response.json({
    data: members.map((user, index) => ({ ...user, banned: index < bannedCount })),
    pagination: { page: 1, total: 2, totalPages: 1 },
  });
  const firstPatch = deferred<Response>();
  const secondPatch = deferred<Response>();
  const stale = deferred<Response>();
  mocks.adminFetch.mockResolvedValueOnce(list(0))
    .mockReturnValueOnce(firstPatch.promise)
    .mockReturnValueOnce(secondPatch.promise)
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(list(2));
  const root = await renderUi(createElement(UsersSection));
  const rows = [...root.querySelectorAll<HTMLElement>("[data-admin-user]")];
  for (const row of rows) await click(element("button[aria-busy]", row));
  firstPatch.resolve(Response.json({ data: { banned: true } }));
  await settleUi();
  secondPatch.resolve(Response.json({ data: { banned: true } }));
  await settleUi();
  expect(rows.map(row => row.textContent?.includes("已封禁"))).toEqual([true, true]);
  for (const row of rows) expect(action(row, "解封").disabled).toBe(false);
  stale.resolve(outcome === "success" ? list(1) : new Response(null, { status: 503 }));
  await settleUi();
  expect(rows.map(row => row.textContent?.includes("已封禁"))).toEqual([true, true]);
  expect(root.textContent).not.toContain("加载用户列表失败");
});

it("keeps confirmed ban actions available while the refresh is pending or fails", async () => {
  const refresh = deferred<Response>();
  mocks.adminFetch.mockResolvedValueOnce(pageOf([member]))
    .mockResolvedValueOnce(Response.json({ data: { id: member.id, banned: true } }))
    .mockReturnValueOnce(refresh.promise);
  const root = await renderUi(createElement(UsersSection));
  const row = element<HTMLElement>("[data-admin-user]", root);
  await click(action(row, "封禁"));
  expect(action(row, "解封").disabled).toBe(false);
  refresh.resolve(new Response(null, { status: 503 }));
  await settleUi();
  expect(root.textContent).toContain("加载用户列表失败");
  expect(row.textContent).toContain("已封禁");
  expect(action(row, "解封").disabled).toBe(false);
});

it("keeps a failed write on the affected row until that user retries", async () => {
  const second = deferred<Response>();
  mocks.adminFetch.mockResolvedValueOnce(pageOf([member, anotherMember]))
    .mockResolvedValueOnce(Response.json({ detail: "请稍后尝试封禁" }, { status: 409 }))
    .mockReturnValueOnce(second.promise)
    .mockResolvedValueOnce(pageOf([member, { ...anotherMember, banned: true }]))
    .mockResolvedValueOnce(Response.json({ data: { id: member.id, banned: true } }))
    .mockResolvedValueOnce(pageOf([{ ...member, banned: true }, { ...anotherMember, banned: true }]));
  const root = await renderUi(createElement(UsersSection));
  const [a, b] = root.querySelectorAll("[data-admin-user]");
  await click(action(a, "封禁"));
  await click(action(b, "封禁"));
  second.resolve(Response.json({ data: { id: anotherMember.id, banned: true } }));
  await settleUi();
  expect(a.querySelector('[role="alert"]')?.textContent).toContain("请稍后尝试封禁");
  expect(b.querySelector('[role="alert"]')).toBeNull();
  await click(action(a, "封禁"));
  expect(a.querySelector('[role="alert"]')).toBeNull();
});

it.each(["http", "network"])("refreshes the visible page after a %s navigation failure", async failure => {
  const pages: number[] = [];
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return Response.json({ data: { id: member.id, banned: true } });
    const page = path.includes("page=2") ? 2 : 1;
    pages.push(page);
    if (pages.length === 2) {
      if (failure === "network") throw new Error("offline");
      return new Response(null, { status: 503 });
    }
    return pageOf([page === 1 ? { ...member, banned: pages.length > 1 } : anotherMember], page);
  });
  const root = await renderUi(createElement(UsersSection));
  await click(action(root, "下一页"));
  expect(root.textContent).toContain("1 / 2");
  await click(action(root, "封禁"));
  expect(pages).toEqual([1, 2, 1]);
  expect(root.textContent).toContain("1 / 2");
  expect(root.textContent).toContain("已封禁");
});

it("derives role inheritance in an open panel from the latest user list", async () => {
  const patch = deferred<Response>();
  let role = "admin";
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return patch.promise;
    if (path.startsWith("/admin/users?")) return pageOf([{ ...member, role }, anotherMember]);
    return Response.json({ data: [] });
  });
  const root = await renderUi(createElement(UsersSection));
  const [a, b] = root.querySelectorAll("[data-admin-user]");
  await click(action(b, "封禁"));
  await click(action(a, "权益"));
  const dialog = element<HTMLElement>('[role="dialog"]');
  expect(dialog.textContent).toContain("由当前角色继承");
  role = "user";
  patch.resolve(Response.json({ data: { id: anotherMember.id, banned: true } }));
  await settleUi();
  expect(dialog.isConnected).toBe(true);
  expect(dialog.textContent).not.toContain("由当前角色继承");
});

it("keeps the open editor and its draft when a refresh moves the user to the next page", async () => {
  const refreshed = deferred<Response>();
  let initial = true;
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return Response.json({ data: { banned: true } });
    if (!path.startsWith("/admin/users?")) return Response.json({ data: [] });
    if (path.includes("page=2")) return pageOf([member], 2);
    if (!initial) return refreshed.promise;
    initial = false;
    return pageOf([member, anotherMember]);
  });
  const root = await renderUi(createElement(UsersSection));
  const [a, b] = root.querySelectorAll("[data-admin-user]");
  await click(action(b, "封禁"));
  await click(action(a, "权益"));
  const dialog = element<HTMLElement>('[role="dialog"]');
  const input = element<HTMLInputElement>("#quicklogin-device-limit", dialog);
  await setInputValue(input, "7");
  refreshed.resolve(pageOf([{ ...anotherMember, banned: true }]));
  await settleUi();
  expect(dialog.isConnected).toBe(true);
  expect(element<HTMLInputElement>("#quicklogin-device-limit", dialog).value).toBe("7");
  await click(action(dialog, "取消"));
  await click(action(root, "下一页"));
  expect(root.textContent).toContain(member.email);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it.each(["封禁", "解封", "变更角色"])("reports a failed %s after paging away without attributing it to another user", async label => {
  const patch = deferred<Response>();
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return patch.promise;
    return path.includes("page=2") ? pageOf([anotherMember], 2) : pageOf([{ ...member, banned: label === "解封" }]);
  });
  const root = await renderUi(createElement(UsersSection));
  if (label === "变更角色") {
    await chooseRole("管理员");
    await click(action(document, "确认变更"));
  } else {
    await click(action(root, label));
  }
  await click(action(root, "下一页"));
  patch.resolve(new Response(null, { status: 403 }));
  await settleUi();
  const alert = element('[role="alert"]', root);
  expect(alert.textContent).toContain(member.name);
  expect(alert.textContent).toContain(label);
  expect(alert.textContent).toContain("操作失败");
  expect(root.querySelector('[data-admin-user] [role="alert"]')).toBeNull();
  await click(action(root, "上一页"));
  expect(alert.isConnected).toBe(false);
  expect(element('[data-admin-user] [role="alert"]', root).textContent).toContain("操作失败");
});

it("refreshes the current page when a previous page's mutation finishes", async () => {
  const patch = deferred<Response>();
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return patch.promise;
    const page = path.includes("page=2") ? 2 : 1;
    return Response.json({ data: [page === 1 ? member : anotherMember], pagination: { page, total: 21, totalPages: 2 } });
  });
  const root = await renderUi(createElement(UsersSection));
  await click(element("[data-admin-user] button[aria-busy]", root));
  await click([...root.querySelectorAll("button")].find(b => b.textContent === "下一页")!);
  expect(root.textContent).toContain(anotherMember.name);
  patch.resolve(Response.json({ data: { banned: true } }));
  await settleUi();
  expect(root.textContent).toContain(anotherMember.name);
  expect(root.textContent).toContain("2 / 2");
});

it("bans and unbans with the v1 banned body and action-specific loading", async () => {
  const banPatch = deferred<Response>();
  const unbanPatch = deferred<Response>();
  let banned = false;
  let patchCount = 0;
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.startsWith("/admin/users?")) {
      return Response.json({
        data: [{ ...member, banned }],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      });
    }
    if (path === `/admin/users/${member.id}` && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { banned: boolean };
      banned = body.banned;
      patchCount += 1;
      return patchCount === 1 ? banPatch.promise : unbanPatch.promise;
    }
    throw new Error(`unexpected admin path: ${path}`);
  });
  await renderUi(createElement(UsersSection));
  await settleUi();

  const row = element<HTMLElement>("[data-admin-user]");
  const banButton = element<HTMLButtonElement>("button[aria-busy]", row);
  await click(banButton);
  expect(banButton.textContent).toBe("正在封禁…");
  expect(banButton.getAttribute("aria-busy")).toBe("true");

  banPatch.resolve(Response.json({ data: { id: member.id, banned: true } }));
  await settleUi();
  expect(banButton.textContent).toBe("解封");

  await click(banButton);
  expect(banButton.textContent).toBe("正在解封…");
  expect(banButton.getAttribute("aria-busy")).toBe("true");
  unbanPatch.resolve(Response.json({ data: { id: member.id, banned: false } }));
  await settleUi();
  expect(banButton.textContent).toBe("封禁");

  const patches = mocks.adminFetch.mock.calls.filter(([, init]) => init?.method === "PATCH");
  expect(patches.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { banned: true },
    { banned: false },
  ]);
});
