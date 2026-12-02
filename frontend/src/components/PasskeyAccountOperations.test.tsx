// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, createElement, useReducer } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { ThemeProvider } from "@cqu-moe/ui";
import { click, cleanupUi, renderUi, setInputValue, submit } from "../lib/api/quicklogin.testbots";
import SecurityPassword from "../pages/SecurityPassword";
import TwoFactorSettings from "../pages/TwoFactorSettings";
import { PersonalSudoGate } from "../pages/AccountSecurity";
import RecoveryCodeSettings from "./RecoveryCodeSettings";
import { beginCodeDelivery } from "../lib/save-issued-codes";
import RecoveryCodeDelivery from "./RecoveryCodeDelivery";

const state = vi.hoisted(() => ({ enabled: true, owner: "account", refetch: vi.fn(async () => undefined) }));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.mock("../lib/auth-client", () => ({ authClient: {
  useSession: () => ({ data: { session: { id: "session" }, user: { id: state.owner, twoFactorEnabled: state.enabled, role: "user" } }, refetch: state.refetch }),
  $store: { atoms: { session: { get: () => ({ data: { user: { id: state.owner } }, isPending: false }) } } },
  getSession: async () => ({}),
  passkey: { listUserPasskeys: async () => ({ data: [], error: null }) },
} }));
vi.mock("@simplewebauthn/browser", () => ({ startAuthentication: vi.fn(async () => ({ id: "own-key", response: {} })) }));
vi.stubGlobal("matchMedia", (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: () => undefined, removeListener: () => undefined,
  addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
}));
afterEach(async () => { await cleanupUi(); state.owner = "account"; vi.restoreAllMocks(); vi.useRealTimers(); });

const issued = (...backupCodes: string[]) => ({ recoveryCodeOwnerId: "account", backupCodes });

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
    if (path === "two-factor/generate-backup-codes") return Response.json(issued("new-code"));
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

it("resumes one regeneration across route changes until the user saves that batch", async () => {
  let complete!: (value: Response) => void;
  const generate = vi.fn(() => new Promise<Response>(resolve => { complete = resolve; }));
  let remaining = 4;
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    if (String(input).endsWith("/generate-backup-codes")) return generate();
    return Response.json({ data: { allowedActions: ["manage_recovery_codes"], recoveryCodesRemaining: remaining } });
  });
  const container = await render(<>
    <RecoveryCodeDelivery />
    <Routes>
      <Route index element={<><Link to="/away">离开</Link><RecoveryCodeSettings /></>} />
      <Route path="away" element={<Link to="/">返回</Link>} />
    </Routes>
  </>);
  await click(await button(container, "重新生成恢复码"));
  await click(container.querySelector("a")!);
  await click(container.querySelector("a")!);
  const action = container.querySelector<HTMLButtonElement>("button")!;
  expect(action.disabled).toBe(true);
  action.click();
  expect(generate).toHaveBeenCalledOnce();
  remaining = 2;
  await act(async () => complete(Response.json(issued("fresh-one", "fresh-two"))));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("fresh-one");
  const done = await button(dialog, "完成设置");
  expect(done.disabled).toBe(true);
  await click(dialog.querySelector('[role="checkbox"]')!);
  await click(done);
  expect((await button(container, "重新生成恢复码")).disabled).toBe(false);
  expect(container.querySelector(".security-recovery-count strong")?.textContent).toBe("2");
  expect(generate).toHaveBeenCalledOnce();
});

it("only acknowledges the latest issued batch when a regeneration response arrives out of order", async () => {
  let complete!: (response: Response) => void;
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    if (String(input).endsWith("/generate-backup-codes")) return new Promise<Response>(resolve => { complete = resolve; });
    return Response.json({ data: { allowedActions: ["manage_recovery_codes"], recoveryCodesRemaining: 2 } });
  });
  const container = await render(<><RecoveryCodeDelivery /><RecoveryCodeSettings /></>);
  await click(await button(container, "重新生成恢复码"));
  const firstSaved = vi.fn();
  await act(async () => { void beginCodeDelivery()(issued("first-batch")).then(firstSaved); });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await click(dialog.querySelector('[role="checkbox"]')!);
  const latestSaved = vi.fn();
  await act(async () => { void beginCodeDelivery()(issued("replacement-batch")).then(latestSaved); });
  await act(async () => complete(Response.json(issued("late-batch"))));
  expect(dialog.textContent).toContain("replacement-batch");
  expect(dialog.textContent).not.toContain("late-batch");
  const done = await button(dialog, "完成设置");
  expect(done.disabled).toBe(true);
  expect(firstSaved).not.toHaveBeenCalled();
  expect(latestSaved).not.toHaveBeenCalled();
  await click(dialog.querySelector('[role="checkbox"]')!);
  await click(done);
  expect(firstSaved).toHaveBeenCalledOnce();
  expect(latestSaved).toHaveBeenCalledOnce();
  expect((await button(container, "重新生成恢复码")).disabled).toBe(false);
});

it("keeps the post-generation count when a previous overview resolves last", async () => {
  const overview = (count: number) => Response.json({ data: {
    allowedActions: ["manage_recovery_codes"], recoveryCodesRemaining: count,
  } });
  let finishOldRead!: (response: Response) => void;
  let finishWrite!: (response: Response) => void;
  const reads = vi.fn().mockResolvedValueOnce(overview(2))
    .mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }))
    .mockResolvedValueOnce(overview(10));
  vi.spyOn(globalThis, "fetch").mockImplementation(async input =>
    String(input).endsWith("/generate-backup-codes") ? new Promise(resolve => { finishWrite = resolve; }) : reads());
  const container = await render(<>
    <RecoveryCodeDelivery />
    <Routes>
      <Route index element={<><Link to="/away">离开</Link><RecoveryCodeSettings /></>} />
      <Route path="away" element={<Link to="/">返回</Link>} />
    </Routes>
  </>);
  await click(await button(container, "重新生成恢复码"));
  await click(container.querySelector("a")!);
  await click(container.querySelector("a")!);
  expect(reads).toHaveBeenCalledTimes(2);
  await act(async () => finishWrite(Response.json(issued("current-batch"))));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await click(dialog.querySelector('[role="checkbox"]')!);
  await click(await button(dialog, "完成设置"));
  expect(container.querySelector(".security-recovery-count strong")?.textContent).toBe("10");
  await act(async () => finishOldRead(overview(2)));
  expect(container.querySelector(".security-recovery-count strong")?.textContent).toBe("10");
});

it("discards a delivery when its issuing account leaves, including a late response", async () => {
  let renderSession!: () => void;
  function SessionView() {
    const [, update] = useReducer(n => n + 1, 0);
    renderSession = update;
    return <RecoveryCodeDelivery />;
  }
  await render(<SessionView />);
  const settled = vi.fn();
  const late = beginCodeDelivery();
  await act(async () => { void beginCodeDelivery()(issued("fixture-marker")).then(settled); });
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => { state.owner = "next-session-owner"; renderSession(); });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(settled).toHaveBeenCalledWith(false);
  await expect(late(issued("late-marker"))).resolves.toBe(false);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
