// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ThemeProvider } from "@cqu-moe/ui";
import { click, cleanupUi, renderUi, setInputValue, submit } from "../lib/api/quicklogin.testbots";
import SecurityPassword from "../pages/SecurityPassword";
import TwoFactorSettings from "../pages/TwoFactorSettings";
import { PersonalSudoGate } from "../pages/AccountSecurity";
import RecoveryCodeDelivery from "./RecoveryCodeDelivery";

const state = vi.hoisted(() => ({ enabled: true, refetch: vi.fn(async () => undefined) }));
vi.mock("../lib/auth-client", () => ({ authClient: {
  useSession: () => ({ data: { session: { id: "session" }, user: { twoFactorEnabled: state.enabled, role: "user" } }, refetch: state.refetch }),
  getSession: async () => ({}),
  passkey: { listUserPasskeys: async () => ({ data: [], error: null }) },
} }));
vi.mock("@simplewebauthn/browser", () => ({ startAuthentication: vi.fn(async () => ({ id: "own-key", response: {} })) }));
vi.stubGlobal("matchMedia", (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: () => undefined, removeListener: () => undefined,
  addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
}));
afterEach(async () => { await cleanupUi(); vi.restoreAllMocks(); vi.useRealTimers(); });

function render(element: React.ReactElement) {
  return renderUi(createElement(ThemeProvider, null, createElement(MemoryRouter, null, element)));
}

async function button(container: HTMLElement, label: string) {
  return vi.waitFor(() => {
    const found = Array.from(container.querySelectorAll("button")).find(element =>
      element.querySelector(`[data-action-state="idle"] [data-active="true"]`)?.textContent === label
      || (element.querySelector(".ds-action-labels") === null && element.textContent?.trim() === label));
    if (!found) throw new Error(`button not found: ${label}`);
    return found;
  });
}

function recordRequest(submitted: Array<{ path: string; body: Record<string, unknown> }>, input: RequestInfo | URL, init?: RequestInit) {
  const path = new URL(String(input), "http://localhost").pathname.replace("/api/v1/auth/", "");
  submitted.push({ path, body: JSON.parse(String(init?.body ?? "{}")) });
  return path;
}

it("offers an independent Passkey path for password changes without sending a password", async () => {
  const submitted: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = recordRequest(submitted, input, init);
    if (path === "security/overview") return Response.json({ data: {
      hasPassword: true, allowedActions: ["change_password"], disabledReasons: {}, sudoMethod: "passkey",
    } });
    return Response.json({ status: true });
  });
  const container = await render(createElement(SecurityPassword));
  await button(container, "修改密码");
  expect(container.querySelector('input[autocomplete="current-password"]')).toBeNull();
  await setInputValue(container.querySelector<HTMLInputElement>("#new-password")!, "new-password-123456");
  await setInputValue(container.querySelector<HTMLInputElement>("#repeat-password")!, "new-password-123456");
  await submit(container.querySelector("form")!);
  await vi.waitFor(() => expect(submitted.map(({ path }) => path)).toEqual(["security/overview", "security/passkey/change-password"]));
  expect(submitted.every(({ body }) => !("password" in body) && !("currentPassword" in body))).toBe(true);
});

it.each(["enable", "disable"] as const)("keeps the %s operation on the server-verified sudo path without a password field", async operation => {
  state.enabled = operation === "disable";
  const submitted: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = recordRequest(submitted, input, init);
    if (path === "security/overview") return Response.json({ data: {
      allowedActions: state.enabled ? ["manage_recovery_codes"] : [], recoveryCodesRemaining: state.enabled ? 4 : 0,
    } });
    if (path === "two-factor/enable") return Response.json({ method: "totp", enrollmentId: "enroll-1", totpURI: "otpauth://totp/Auth:user?secret=JBSWY3DPEHPK3PXP" });
    return Response.json({ status: true });
  });
  const container = await render(createElement(TwoFactorSettings));
  await click(await button(container, operation === "enable" ? "绑定身份验证器" : "移除身份验证器"));
  expect(container.querySelector('input[type="password"]')).toBeNull();
  if (operation === "enable") {
    await vi.waitFor(() => expect(container.querySelector("#two-factor-totp")).not.toBeNull());
    expect(submitted.map(({ path }) => path)).toEqual(["security/overview", "two-factor/enable"]);
    expect(submitted[1].body).toEqual({});
  } else {
    expect(submitted.map(({ path }) => path)).toEqual(["security/overview"]);
    await click(await button(container, "确认移除"));
    await vi.waitFor(() => expect(submitted.map(({ path }) => path)).toEqual(["security/overview", "two-factor/disable"]));
    expect(submitted[submitted.length - 1]?.body).toEqual({ confirm: true });
  }
  expect(submitted.every(({ body }) => !("password" in body) && !("currentPassword" in body))).toBe(true);
});

it("keeps regenerated codes available to save when the sudo grant expires", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const expires = Date.now() + 15 * 60_000;
  const submitted: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = recordRequest(submitted, input, init);
    if (path === "security/status") return Response.json({ verified: true, expiresAt: new Date(expires).toISOString() });
    if (path === "security/overview") return Response.json({ data: { allowedActions: ["manage_recovery_codes"], recoveryCodesRemaining: 4 } });
    if (path === "two-factor/generate-backup-codes") return Response.json({ backupCodes: ["new-code"] });
    return Response.json({});
  });
  const container = await render(<>
    <RecoveryCodeDelivery />
    <Routes><Route element={<PersonalSudoGate />}><Route index element={<TwoFactorSettings />} /></Route></Routes>
  </>);
  await click(await button(container, "重新生成恢复码"));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("new-code");
  expect(submitted[submitted.length - 1]?.path).toBe("two-factor/generate-backup-codes");
  expect(submitted[submitted.length - 1]?.body).toEqual({});
  await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
  expect(container.textContent).toContain("验证身份后继续");
  expect(document.body.contains(dialog)).toBe(true);
  const done = await button(dialog, "完成设置");
  expect(done.disabled).toBe(true);
  await click(dialog.querySelector('[role="checkbox"]')!);
  await click(done);
  expect(document.body.textContent).not.toContain("new-code");
});
