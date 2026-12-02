// @vitest-environment jsdom
import { act, createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@cqu-moe/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupUi, renderUi, setInputValue, click, settleUi } from "../lib/api/quicklogin.testbots";
import Login from "./Login";

const authClient = vi.hoisted(() => ({
  signIn: { email: vi.fn() },
  $fetch: vi.fn(async () => ({ data: null, error: { message: "cancelled" } })),
}));
const getAuthEntry = vi.hoisted(() => vi.fn());
vi.mock("../lib/auth-client", () => ({ authClient }));
vi.mock("../lib/api/auth-entry", () => ({ getAuthEntry }));
vi.mock("../lib/refresh-login-session", () => ({
  refreshLoginSession: async () => ({ user: { emailVerified: true } }),
}));

beforeEach(() => {
  vi.stubGlobal("PublicKeyCredential", class {});
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  getAuthEntry.mockResolvedValue({ next: "login", methods: ["password"] });
});

afterEach(async () => {
  await cleanupUi();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function renderLogin(entry = "/login") {
  return renderUi(createElement(ThemeProvider, null,
    createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Login))));
}

describe("login email routing", () => {
  it("shows the email step first and only calls passkey sign-in after a click", async () => {
    const ui = await renderLogin();
    expect(ui.textContent).toContain("继续");
    expect(ui.querySelector("#password")).toBeNull();
    expect(authClient.$fetch).not.toHaveBeenCalled();
    await click(Array.from(ui.querySelectorAll("button")).find(button => button.textContent?.includes("使用 Passkey 登录"))!);
    expect(authClient.$fetch).toHaveBeenCalledExactlyOnceWith("/passkey/generate-authenticate-options", { method: "GET", query: undefined });
    expect(getAuthEntry).not.toHaveBeenCalled();
  });

  it("routes an existing password account to the password form without signing in", async () => {
    const ui = await renderLogin();
    await setInputValue(ui.querySelector<HTMLInputElement>("#email")!, "user@example.com");
    await act(async () => { ui.querySelector("form")!.requestSubmit(); });
    await settleUi();
    expect(getAuthEntry).toHaveBeenCalledWith("user@example.com");
    expect(ui.querySelector("#password")).not.toBeNull();
    expect(authClient.signIn.email).not.toHaveBeenCalled();
  });

  it("explains an unsupported browser to a passkey-only user and keeps recovery available", async () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    getAuthEntry.mockResolvedValue({ next: "login", methods: ["passkey"] });
    const ui = await renderLogin();
    await setInputValue(ui.querySelector<HTMLInputElement>("#email")!, "key@example.test");
    await act(async () => { ui.querySelector("form")!.requestSubmit(); });
    await settleUi();
    expect(ui.querySelector('[role="status"]')?.textContent).toContain("当前浏览器不支持 Passkey");
    expect(ui.querySelector('button[aria-label="使用 Passkey 登录"]')).toBeNull();
    expect(ui.querySelector('input[type="password"]')).toBeNull();
    expect(ui.querySelector('a[href^="/recover"]')?.textContent).toBe("无法使用 Passkey？");
  });
});
