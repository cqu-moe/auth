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

function bindingResponse(bindStatus: "active" | "unbound" | "deleting" = "active", session = "active") {
  return new Response(JSON.stringify({
    data: {
      address: bindStatus === "active" ? "token@cquotp.com" : undefined,
      bindStatus,
      sessionStatus: bindStatus === "active"
        ? { status: session, studentId: "20260001" }
        : { status: "idle" },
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

it.each([["bind", "/cqu/bind"], ["repair", "/cqu/bind?repair=1"], ["verify", "/cqu/bind?repair=1"]])("routes cqu=%s to an explicit recovery link without mutating", async (hint, target) => {
  await renderSettings(`/settings?cqu=${hint}`);
  const link = container.querySelector('[data-cqu-action]');
  expect(link?.getAttribute("href")).toBe(target);
  expect(container.querySelectorAll(`a[href="${target}"]`)).toHaveLength(1);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => !options?.method || options.method === "GET")).toBe(true);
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
