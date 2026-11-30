// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@cqu-moe/ui";
import { click, cleanupUi, renderUi, setInputValue, submit } from "../lib/api/quicklogin.testbots";
import { ChangePasswordEditor } from "./SecuritySection";
import TwoFactorSettings from "../pages/TwoFactorSettings";
import RecoveryCodes from "../pages/RecoveryCodes";

const state = vi.hoisted(() => ({ enabled: true, refetch: vi.fn(async () => undefined) }));
vi.mock("../lib/auth-client", () => ({ authClient: {
  useSession: () => ({ data: { user: { twoFactorEnabled: state.enabled, role: "user" } }, refetch: state.refetch }),
  passkey: { listUserPasskeys: async () => ({ data: [], error: null }) },
} }));
vi.mock("@simplewebauthn/browser", () => ({ startAuthentication: vi.fn(async () => ({ id: "own-key", response: {} })) }));
vi.stubGlobal("matchMedia", (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: () => undefined, removeListener: () => undefined,
  addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
}));
afterEach(async () => { await cleanupUi(); vi.restoreAllMocks(); });

function render(element: React.ReactElement) {
  return renderUi(createElement(ThemeProvider, null, createElement(MemoryRouter, null, element)));
}

async function button(container: HTMLElement, label: string) {
  return vi.waitFor(() => {
    const found = Array.from(container.querySelectorAll("button")).find(element => element.textContent?.trim() === label);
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
    if (path === "security/passkey/options") return Response.json({ challengeId: "one-use", options: { challenge: "webauthn" } });
    if (path === "security/passkey/complete") return Response.json({ verified: true });
    return Response.json({ status: true });
  });
  const container = await render(createElement(ChangePasswordEditor, { onCancel: () => undefined, onSuccess: () => undefined }));
  await click(await button(container, "使用 Passkey"));
  expect(container.querySelector('input[autocomplete="current-password"]')).toBeNull();
  await setInputValue(container.querySelector<HTMLInputElement>("#newPassword")!, "new-password-123456");
  await setInputValue(container.querySelector<HTMLInputElement>("#confirmNewPassword")!, "new-password-123456");
  await submit(container.querySelector("form")!);
  await vi.waitFor(() => expect(submitted.map(({ path }) => path)).toEqual(["security/passkey/options", "security/passkey/complete", "security/passkey/change-password"]));
  expect(submitted[0].body).toEqual({ purpose: "password" });
  expect(submitted.every(({ body }) => !("password" in body) && !("currentPassword" in body))).toBe(true);
});

it.each(["enable", "disable"] as const)("keeps the %s operation on the server-verified sudo path without a password field", async operation => {
  state.enabled = operation === "disable";
  const submitted: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = recordRequest(submitted, input, init);
    if (path === "two-factor/enable") return Response.json({ method: "totp", enrollmentId: "enroll-1", totpURI: "otpauth://totp/Auth:user?secret=JBSWY3DPEHPK3PXP" });
    return Response.json({ status: true });
  });
  const container = await render(createElement(TwoFactorSettings));
  await click(await button(container, operation === "enable" ? "绑定身份验证器" : "移除身份验证器"));
  expect(container.querySelector('input[type="password"]')).toBeNull();
  if (operation === "enable") {
    await vi.waitFor(() => expect(container.querySelector("#two-factor-totp")).not.toBeNull());
    expect(submitted.map(({ path }) => path)).toEqual(["two-factor/enable"]);
    expect(submitted[0].body).toEqual({});
  } else {
    expect(submitted).toHaveLength(0);
    await click(await button(container, "确认移除"));
    await vi.waitFor(() => expect(submitted.map(({ path }) => path)).toEqual(["two-factor/disable"]));
    expect(submitted[submitted.length - 1]?.body).toEqual({ confirm: true });
  }
  expect(submitted.every(({ body }) => !("password" in body) && !("currentPassword" in body))).toBe(true);
});

it("regenerates recovery codes through the sudo-protected endpoint and reveals them once", async () => {
  const submitted: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = recordRequest(submitted, input, init);
    if (path === "security/overview") return Response.json({ data: { allowedActions: ["manage_recovery_codes"], recoveryCodesRemaining: 4 } });
    if (path === "two-factor/generate-backup-codes") return Response.json({ backupCodes: ["new-code"] });
    return Response.json({});
  });
  const container = await render(createElement(RecoveryCodes));
  await click(await button(container, "重新生成恢复码"));
  await vi.waitFor(() => expect(container.textContent).toContain("new-code"));
  expect(submitted[submitted.length - 1]?.path).toBe("two-factor/generate-backup-codes");
  expect(submitted[submitted.length - 1]?.body).toEqual({});
});
