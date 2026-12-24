// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { ThemeProvider } from "@cqu-moe/ui";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../components/Layout", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("../components/AccountProfileSection", () => ({ default: () => <span>账户信息</span> }));
vi.mock("../components/PasskeySettings", () => ({ default: () => null }));
vi.mock("../lib/api/binding-events", () => ({ openBindingEvents: () => ({ close: vi.fn() }) }));
const quickloginProps = vi.hoisted(() => vi.fn());
vi.mock("../components/quicklogin/QuickloginSettings", () => ({
  default: (props: unknown) => { quickloginProps(props); return null; },
}));

vi.mock("../lib/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: { user: { id: "current-user", email: "user@example.com", name: "User", emailVerified: true }, session: { id: "current-session" } },
      refetch: vi.fn(),
    }),
  },
}));

vi.mock("../lib/posthog", () => ({ syncPostHogIdentity: vi.fn(), syncPostHogReplay: vi.fn(), capturePostHogSessionReady: vi.fn() }));

let container: HTMLDivElement;
let root: Root;

function bindingResponse(
  bindStatus: "active" | "unbound" | "deleting" | "pending" | "revoked" = "active",
  session = "active",
  options: { address?: string; studentId?: string; sessionError?: boolean } = {},
) {
  return new Response(JSON.stringify({
    data: {
      address: options.address ?? (bindStatus === "active" ? "token@cquotp.com" : undefined),
      bindStatus,
      sessionStatus: options.sessionError
        ? { error: true }
        : { status: session, studentId: options.studentId ?? "20260001" },
    },
  }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function renderSettings(path = "/settings/cqu") {
  await act(async () => {
    window.history.replaceState({}, "", path);
    root.render(createElement(ThemeProvider, null, createElement(App)));
    await vi.dynamicImportSettled();
  });
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}

function actionLink(label: string) {
  return Array.from(container.querySelectorAll("a"))
    .find((link) => link.textContent?.includes(label));
}

function recoveryLink() {
  return container.querySelector<HTMLAnchorElement>("[data-cqu-action]");
}

function actionButton(label: string) {
  return Array.from(container.querySelectorAll("button"))
    .find((button) => button.textContent?.includes(label));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => undefined, removeListener: () => undefined,
    addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
  }));
  document.title = "CQU Auth";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/v1/auth/security/status") {
      return Response.json({ verified: true, strong: true, methods: ["password"], expiresAt: new Date(Date.now() + 900_000).toISOString() });
    }
    if (url.pathname === "/api/v1/auth/security/overview") {
      return Response.json({ data: { email: "user@example.com", hasPassword: true, passkeyCount: 0, totpEnabled: false, recoveryCodesRemaining: 0, allowedActions: [] } });
    }
    return bindingResponse();
  }));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CQU binding settings actions", () => {
  it("offers the three recovery choices for a bound account", async () => {
    await renderSettings();

    const details = container.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).not.toContain("实时验证码");
    await act(async () => { details?.querySelector("summary")?.click(); });
    expect(details?.open).toBe(true);
    const actionGroup = container.querySelector('[aria-label="CQU 绑定操作"]');
    expect(actionGroup?.querySelectorAll(":scope > a, :scope > button")).toHaveLength(3);
    expect(actionGroup?.querySelector("p")).toBeNull();

    const emailLink = actionLink("更换密保邮箱");
    expect(emailLink?.getAttribute("href")).toBe(
      "https://self.cqu.edu.cn/cas-success/safe-center/email-bind-way/rebind",
    );
    expect(emailLink?.getAttribute("target")).toBe("_blank");

    const passwordLink = actionLink("重新登录学校账号");
    expect(passwordLink?.getAttribute("href")).toBe("/cqu/bind?repair=1");

    expect(Array.from(container.querySelectorAll("button")).some(
      (button) => button.textContent?.includes("解除绑定"),
    )).toBe(true);
    expect(container.textContent).not.toContain("绑定新账号");
    expect(container.textContent).toContain("学校登录状态");
    expect(container.textContent).not.toContain("Auth 服务端会话");
  });

  it("keeps repair and live codes accessible when the session expires", async () => {
    vi.mocked(fetch).mockImplementation(async () => bindingResponse("active", "expired"));
    await renderSettings();
    expect(actionLink("重新登录学校账号")?.closest("details")).toBeNull();
    expect(container.querySelectorAll('a[href="/cqu/bind?repair=1"]')).toHaveLength(1);
    expect(container.textContent).toContain("实时验证码");
  });

  it("offers a retry without showing login or live codes while unbinding", async () => {
    vi.mocked(fetch).mockImplementation(async () => bindingResponse("deleting"));
    await renderSettings();
    expect(container.textContent).toContain("重试解绑");
    expect(container.textContent).not.toMatch(/已登录|重新登录学校账号|实时验证码/);
    expect(recoveryLink()).toBeNull();
  });

  it("keeps the binding when the user cancels the destructive action", async () => {
    vi.stubGlobal("confirm", vi.fn(() => false));
    await renderSettings();

    await act(async () => { container.querySelector("summary")?.click(); });
    const unbindButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("解除绑定"));
    await act(async () => {
      unbindButton?.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("更换密保邮箱");
    expect(container.textContent).not.toContain("已解除学校账号绑定");
    expect(vi.mocked(fetch).mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
  });
});

it.each([
  ["bind", "unbound", "/cqu/bind", "绑定学校账号"],
  ["repair", "active", "/cqu/bind?repair=1", "重新登录学校账号"],
  ["verify", "active", "/cqu/bind?repair=1", "完成学校验证"],
] as const)("routes cqu=%s through one snapshot-approved recovery link without mutating", async (hint, bindStatus, target, label) => {
  vi.mocked(fetch).mockImplementation(async () => bindingResponse(bindStatus));
  await renderSettings(`/settings?cqu=${hint}`);
  const link = recoveryLink();
  expect(link?.getAttribute("href")).toBe(target);
  expect(link?.textContent).toContain(label);
  expect(container.querySelectorAll(`a[href="${target}"]`)).toHaveLength(1);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => !options?.method || options.method === "GET")).toBe(true);
});

it("does not offer another binding flow when an active account receives cqu=bind", async () => {
  await renderSettings("/settings?cqu=bind");
  expect(recoveryLink()).toBeNull();
  expect(container.textContent).not.toContain("绑定学校账号");
  expect(container.querySelectorAll('a[href="/cqu/bind?repair=1"]')).toHaveLength(1);
});

it.each([undefined, "bind", "repair", "verify"] as const)("only resumes a pending binding with an address, entry=%s", async (hint) => {
  vi.mocked(fetch).mockImplementation(async () => bindingResponse("pending", "idle", { address: "token@cquotp.com" }));
  await renderSettings(hint ? `/settings?cqu=${hint}` : "/settings/cqu");

  expect(recoveryLink()?.textContent).toContain("继续绑定");
  expect(recoveryLink()?.getAttribute("href")).toBe("/cqu/bind");
  expect(container.querySelectorAll('a[href="/cqu/bind"]')).toHaveLength(1);
  expect(container.querySelector('a[href="/cqu/bind?repair=1"]')).toBeNull();
  expect(container.querySelector("details")).toBeNull();
  expect(actionButton("解除绑定")).toBeUndefined();
  expect(container.textContent).not.toContain("实时验证码");
});

it("opens the email setup step when resuming a first binding from an old repair link", async () => {
  vi.mocked(fetch).mockImplementation(async () => bindingResponse("pending", "idle", { address: "token@cquotp.com" }));
  await renderSettings("/settings/cqu?cqu=repair");
  await act(async () => { recoveryLink()?.click(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(window.location.pathname).toBe("/cqu/bind");
  expect(container.textContent).toContain("设置密保邮箱");
  expect(container.querySelector("#bind-studentId")).toBeNull();
});

it.each(["repair", "verify"] as const)("only retries unbinding while deleting, entry=%s", async (hint) => {
  vi.mocked(fetch).mockImplementation(async () => bindingResponse("deleting"));
  await renderSettings(`/settings?cqu=${hint}`);
  expect(recoveryLink()).toBeNull();
  expect(actionButton("重试解绑")).toBeTruthy();
  expect(container.querySelector("details")).toBeNull();
  expect(container.textContent).not.toMatch(/重新登录学校账号|完成学校验证|实时验证码/);
});

it("offers only binding when an unbound account receives cqu=verify", async () => {
  vi.mocked(fetch).mockImplementation(async () => bindingResponse("unbound", "unbound"));
  await renderSettings("/settings?cqu=verify");
  expect(recoveryLink()?.textContent).toContain("绑定学校账号");
  expect(recoveryLink()?.getAttribute("href")).toBe("/cqu/bind");
  expect(container.textContent).not.toContain("完成学校验证");
  expect(container.querySelector('a[href="/cqu/bind?repair=1"]')).toBeNull();
});

it("requires a new query after the binding request fails before offering repair", async () => {
  let available = false;
  vi.mocked(fetch).mockImplementation(async () => available
    ? bindingResponse("active", "expired")
    : Response.json({ error: "unavailable" }, { status: 500 }));
  await renderSettings("/settings?cqu=repair");

  expect(container.textContent).toContain("获取学校账号状态失败");
  expect(recoveryLink()).toBeNull();
  const retry = actionButton("重新查询");
  expect(retry).toBeTruthy();
  expect(retry?.className).toContain("min-h-11");

  available = true;
  await act(async () => {
    retry?.click();
    await vi.dynamicImportSettled();
  });
  expect(recoveryLink()?.getAttribute("href")).toBe("/cqu/bind?repair=1");
});

it("treats a failed session query as unknown instead of an expired active session", async () => {
  vi.mocked(fetch).mockImplementation(async () => bindingResponse("active", "idle", { sessionError: true }));
  await renderSettings("/settings?cqu=repair");

  expect(container.textContent).toContain("状态未知");
  expect(container.textContent).toContain("学校登录状态查询失败");
  expect(actionButton("重新查询")).toBeTruthy();
  expect(recoveryLink()).toBeNull();
  expect(actionLink("重新登录学校账号")).toBeUndefined();
  expect(container.textContent).not.toContain("需要重新登录");
});

it.each(["binding", "relogging"] as const)("does not repair an active session while %s", async (session) => {
  vi.mocked(fetch).mockImplementation(async () => bindingResponse("active", session));
  await renderSettings("/settings?cqu=repair");
  expect(container.textContent).toContain("正在登录");
  expect(recoveryLink()).toBeNull();
  expect(container.querySelector('a[href="/cqu/bind?repair=1"]')).toBeNull();
});

it("does not offer repair for a revoked binding", async () => {
  vi.mocked(fetch).mockImplementation(async () => bindingResponse("revoked", "revoked", { address: "token@cquotp.com" }));
  await renderSettings("/settings?cqu=repair");
  expect(recoveryLink()).toBeNull();
  expect(container.querySelector('a[href="/cqu/bind?repair=1"]')).toBeNull();
  expect(actionButton("解除绑定")).toBeTruthy();
});

it("keeps explicit 44px target classes independent of global school-binding CSS", async () => {
  await renderSettings();
  const targets = Array.from(container.querySelectorAll<HTMLElement>(
    ".school-binding > button, .school-binding > div > button, .school-binding summary, .school-binding [role='group'] > a, .school-binding [role='group'] > button",
  ));
  expect(targets.length).toBeGreaterThan(2);
  for (const target of targets) {
    expect(target.className).toContain("min-h-11");
  }
  const managementActions = container.querySelectorAll(".school-binding [role='group'] > a, .school-binding [role='group'] > button");
  expect(managementActions).toHaveLength(3);
  for (const action of managementActions) {
    expect(action.className).toContain("justify-start");
  }
});

it.each([
  ["/settings?quickloginDevice=device-a&quickloginReconnect=1", "device-a"],
  ["/settings?quickloginDevice=device-a", undefined],
  ["/settings?quickloginDevice=device-a&quickloginReconnect=0", undefined],
  ["/settings?quickloginReconnect=1", undefined],
])("passes a reconnect device hint only for an explicit plugin reconnect entry: %s", async (path, expected) => {
  await renderSettings(path);
  expect(quickloginProps.mock.lastCall?.[0].reconnectDeviceHint).toBe(expected);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => !options?.method || options.method === "GET")).toBe(true);
});


it("keeps the ordinary settings entry on the account page", async () => {
  await renderSettings("/settings");
  expect(container.textContent).toContain("账户信息");
  expect(quickloginProps).not.toHaveBeenCalled();
});

it("waits for a restored sudo grant before offering another challenge", async () => {
  const previousFetch = globalThis.fetch;
  let finishStatus!: (response: Response) => void;
  const pendingStatus = new Promise<Response>(resolve => { finishStatus = resolve; });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("/security/status") ? pendingStatus : previousFetch(input, init));

  await renderSettings("/settings/security");
  expect(container.textContent).toContain("正在检查验证状态");
  expect(container.querySelector("button")).toBeNull();
  expect(actionLink("登录设备")).toBeUndefined();

  await act(async () => {
    finishStatus(Response.json({ verified: true, expiresAt: new Date(Date.now() + 900_000).toISOString() }));
  });
  expect(actionLink("登录设备")?.getAttribute("href")).toBe("/settings/security/devices");
  expect(actionLink("二次验证")?.getAttribute("href")).toBe("/settings/security/two-factor");
  expect(actionLink("恢复码")).toBeUndefined();
});

it("takes a saved recovery-code link directly to the section in two-factor settings", async () => {
  await renderSettings("/settings/security/recovery-codes");
  expect(window.location.pathname + window.location.hash).toBe("/settings/security/two-factor#recovery-codes");
  expect(document.activeElement?.id).toBe("recovery-codes");
  expect(container.querySelector("h1")?.textContent).toBe("设置二次验证");
  expect(container.textContent).toContain("绑定 Passkey 或身份验证器后，即可领取恢复码。");
});

it("updates the single document title during navigation without including query data", async () => {
  await renderSettings("/settings/security");
  expect(document.title).toBe("账号安全 · CQU Auth");
  await act(async () => {
    window.history.pushState({}, "", "/settings/email?code=private-code#private-fragment");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.dynamicImportSettled();
  });
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(document.title).toBe("登录邮箱 · CQU Auth");
  expect(document.head.querySelectorAll("title")).toHaveLength(1);
});

it.each([
  ["/settings/security", "账号安全"],
  ["/settings/security/email", "登录邮箱"],
])("opens the settings subpage at %s", async (path, title) => {
  await renderSettings(path);
  expect(container.querySelector("h1")?.textContent).toBe(title);
  expect(container.querySelector('[aria-label="正在加载页面…"]')).toBeNull();
  expect(quickloginProps).not.toHaveBeenCalled();
});

it("preserves the query and fragment when opening the legacy QuickLogin entry", async () => {
  await renderSettings("/settings?quicklogin=1&quickloginDevice=device-a#devices");
  expect(window.location.pathname + window.location.search + window.location.hash)
    .toBe("/settings/cqu?quicklogin=1&quickloginDevice=device-a#devices");
  expect(quickloginProps.mock.lastCall?.[0].currentDeviceHint).toBe("device-a");
});
