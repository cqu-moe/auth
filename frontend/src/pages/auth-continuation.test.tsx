// @vitest-environment jsdom
import { installPassingTurnstile } from "../lib/turnstile.testbots";

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { ThemeProvider } from "@cqu-moe/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withRedirectParam } from "../lib/post-login-redirect";
import { beginCodeDelivery } from "../lib/save-issued-codes";
import { startAuthentication, startRegistration, WebAuthnAbortService } from "@simplewebauthn/browser";
import TwoFactorChallenge from "./TwoFactorChallenge";
import RecoveryCodeDelivery from "../components/RecoveryCodeDelivery";
import RecoveryCodeSettings from "../components/RecoveryCodeSettings";
import PassportAuthLayout from "../components/PassportAuthLayout";
import { getAuthEntry } from "../lib/api/auth-entry";
import EntryLayout from "../components/EntryLayout";
import Login from "./Login";
import Register from "./Register";
import Recover from "./Recover";
import EmailProof from "./EmailProof";
import { LegacyResetRedirect } from "../App";

// ThemeProvider 监听系统主题偏好，node/jsdom 测试环境没有 matchMedia。
const matchMedia = (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const authMocks = vi.hoisted(() => ({
  owner: "current-user",
  signIn: vi.fn(async (): Promise<{ data: unknown; error: { code: string; message: string } | null }> =>
    ({ data: { token: "session", user: { emailVerified: true } }, error: null })),
  notify: vi.fn(),
  options: vi.fn(async () => ({ data: { challenge: "fixture" }, error: null })),
  passkey: vi.fn(async () => ({ data: { user: { emailVerified: true } }, error: null })),
  signUp: vi.fn(async () => ({ error: { message: "Test signup stopped" } })),
  refetch: vi.fn(async (): Promise<void> => undefined),
  requestPasswordReset: vi.fn(async () => ({ error: null })),
  resetPassword: vi.fn(async () => ({ error: null })),
  signOut: vi.fn(async () => ({ error: null })),
}));

vi.mock("../lib/refresh-login-session", () => ({
  refreshLoginSession: async () => {
    await authMocks.refetch();
    return { user: { id: authMocks.owner, emailVerified: true } };
  },
}));

vi.mock("../lib/auth-client", () => ({
  authClient: {
    $fetch: (path: string) => {
      if (path === "/passkey/generate-authenticate-options") return authMocks.options();
      if (path === "/passkey/verify-authentication") return authMocks.passkey();
      throw new Error("Unexpected Passkey request: " + path);
    },
    $store: { notify: authMocks.notify, atoms: { session: { get: () => ({ data: { user: { id: authMocks.owner, emailVerified: true } }, isPending: false }) } } },
    useSession: () => ({
      data: { user: { id: authMocks.owner, email: "user@example.com", emailVerified: false } },
      refetch: authMocks.refetch,
    }),
    requestPasswordReset: authMocks.requestPasswordReset,
    resetPassword: authMocks.resetPassword,
    signOut: authMocks.signOut,
    sendVerificationEmail: vi.fn(async () => ({ error: null })),
    signIn: { email: authMocks.signIn },
    signUp: { email: authMocks.signUp },
  },
}));

vi.mock("../lib/api/auth-entry", () => ({
  getAuthEntry: vi.fn(async () => ({ next: "login", methods: ["password", "passkey"] })),
}));
vi.mock("@simplewebauthn/browser", async importOriginal => ({
  ...await importOriginal<typeof import("@simplewebauthn/browser")>(),
  startAuthentication: vi.fn(async () => ({ id: "fixture" })),
  startRegistration: vi.fn(),
}));

async function selectEmail() {
  setInput("#email", "user@example.com");
  await act(async () => container.querySelector("form")!.requestSubmit());
}

const service = "https://schedule.cqu.moe/dashboard?setup=1";
const binding = withRedirectParam("/cqu/bind", service);

let container: HTMLDivElement;
let root: Root;

function LocationProbe() {
  const location = useLocation();
  return <output data-location>{location.pathname + location.search + location.hash}</output>;
}

async function renderPage(element: React.ReactElement, entry: string) {
  await act(async () => {
    root.render(
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <Routes><Route element={<EntryLayout />}><Route path="*" element={element} /></Route></Routes>
          <LocationProbe />
        </MemoryRouter>
      </ThemeProvider>,
    );
    await Promise.resolve();
  });
}

function anchor(label: string) {
  return Array.from(container.querySelectorAll("a"))
    .find((item) => item.textContent?.trim() === label);
}

function setInput(selector: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(selector);
  expect(input).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  authMocks.owner = "current-user";
  vi.stubGlobal("matchMedia", matchMedia);
  vi.stubGlobal("PublicKeyCredential", class {});
  installPassingTurnstile();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it.each(["options", "credential"] as const)("leaving registration during %s ends the Passkey operation", async stage => {
  const flow = { purpose: "registration", flowId: "signup", stage: "email_verified", email: "user@example.test" };
  let finishOptions!: (response: Response) => void;
  let finishCredential!: (credential: Awaited<ReturnType<typeof startRegistration>>) => void;
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: flow }))
    .mockImplementationOnce(() => new Promise(resolve => { finishOptions = resolve; }));
  const cancel = vi.spyOn(WebAuthnAbortService, "cancelCeremony");
  vi.mocked(startRegistration).mockImplementation(() => new Promise(resolve => { finishCredential = resolve; }));
  try {
    await renderPage(<Login />, "/login?registration=signup");
    const create = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "创建 Passkey")!;
    await act(async () => create.click());
    if (stage === "credential") await act(async () => finishOptions(Response.json({})));
    await act(async () => anchor("更换邮箱")!.click());
    if (stage === "options") await act(async () => finishOptions(Response.json({})));
    else await act(async () => finishCredential({ id: "fixture", rawId: "fixture", type: "public-key",
      clientExtensionResults: {}, response: { clientDataJSON: "", attestationObject: "" } }));
    expect(startRegistration).toHaveBeenCalledTimes(stage === "credential" ? 1 : 0);
    expect(cancel).toHaveBeenCalledTimes(stage === "credential" ? 1 : 0);
    expect(request).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-location]")?.textContent).toBe("/login");
  } finally { request.mockRestore(); cancel.mockRestore(); }
});

describe.each(["discoverable", "email", "second factor"])("Passkey login from %s", entry => {
  it.each(["options", "credential"])("ends the operation when leaving during %s", async stage => {
    let release!: () => void;
    const wait = () => new Promise<void>(resolve => { release = resolve; });
    if (stage === "options") authMocks.options.mockImplementationOnce(async () => {
      await wait();
      return { data: { challenge: "fixture" }, error: null };
    });
    else vi.mocked(startAuthentication).mockImplementationOnce(async () => {
      await wait();
      return { id: "fixture", rawId: "fixture", type: "public-key", clientExtensionResults: {},
        response: { clientDataJSON: "", authenticatorData: "", signature: "" } };
    });
    const cancel = vi.spyOn(WebAuthnAbortService, "cancelCeremony");
    try {
      await renderPage(<Routes><Route path="/login" element={entry === "second factor"
        ? <TwoFactorChallenge methods={["passkey"]} /> : <Login />} /><Route path="/" element={<p>首页</p>} /></Routes>, "/login");
      if (entry === "email") await selectEmail();
      const label = entry === "second factor" ? "使用 Passkey 验证" : "使用 Passkey 登录";
      await act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
      expect(authMocks.options).toHaveBeenCalledOnce();
      await act(async () => anchor("返回首页")!.click());
      await act(async () => release());
      expect(startAuthentication).toHaveBeenCalledTimes(stage === "credential" ? 1 : 0);
      expect(cancel).toHaveBeenCalledTimes(stage === "credential" ? 1 : 0);
      expect(authMocks.passkey).not.toHaveBeenCalled();
      expect(container.querySelector("[data-location]")?.textContent).toBe("/");
    } finally { cancel.mockRestore(); }
  });
});

it.each(["current-user", "previous-user"])("retries only the session read before delivering login codes for %s", async owner => {
  const batch = { user: { emailVerified: true }, backupCodes: ["fixture-marker"], recoveryCodeOwnerId: owner };
  authMocks.passkey.mockResolvedValueOnce({ data: batch, error: null });
  authMocks.refetch.mockRejectedValueOnce(new Error("503"));
  await renderPage(<><RecoveryCodeDelivery /><Login /></>, "/login");
  await selectEmail();
  const passkey = container.querySelector<HTMLButtonElement>('button[aria-label="使用 Passkey 登录"]')!;
  await act(async () => passkey.click());
  const retry = document.querySelector<HTMLButtonElement>('[role="dialog"] button')!;
  expect(retry.textContent).toBe("重新检查登录状态");
  expect(document.body.textContent).not.toContain("fixture-marker");
  await act(async () => retry.click());
  expect(authMocks.refetch).toHaveBeenCalledTimes(2);
  expect(authMocks.passkey).toHaveBeenCalledOnce();
  expect(container.querySelector("[data-location]")?.textContent).toBe("/login");
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  if (owner === "current-user") {
    expect(dialog?.textContent).toContain("fixture-marker");
    await act(async () => dialog!.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    const done = Array.from(dialog!.querySelectorAll("button")).find(b => b.textContent === "完成设置")!;
    await act(async () => done.click());
    expect(container.querySelector("[data-location]")?.textContent).toBe("/settings");
  } else {
    expect(dialog).toBeNull();
    expect(document.body.textContent).not.toContain("fixture-marker");
  }
});

it.each(["pending", "failed"])("retires a superseded login batch while its session read is %s", async stage => {
  let failRead!: (error: Error) => void;
  authMocks.refetch.mockImplementationOnce(() => new Promise((_, reject) => { failRead = reject; }));
  const login = beginCodeDelivery("login");
  const replacement = beginCodeDelivery("settings");
  const saved = vi.fn();
  await renderPage(<RecoveryCodeDelivery />, "/");
  await act(async () => { void login({ recoveryCodeOwnerId: authMocks.owner, backupCodes: ["old"] }).then(saved); });
  if (stage === "failed") {
    await act(async () => failRead(new Error("offline")));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("确认登录状态");
  }
  await act(async () => { void replacement({ recoveryCodeOwnerId: authMocks.owner, backupCodes: ["replacement"] }); });
  if (stage === "pending") await act(async () => failRead(new Error("offline")));
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("replacement");
  await act(async () => dialog.querySelector<HTMLElement>('[role="checkbox"]')!.click());
  await act(async () => Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "完成设置")!.click());
  expect(saved).toHaveBeenCalledWith(true);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

describe("authentication continuation links", () => {
  it.each(["session", "challenge", "legacy", "reset"])("stays on the chosen page after a late password %s response", async result => {
    let release!: () => void;
    authMocks.signIn.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      if (result === "session") return { data: { user: { emailVerified: true } }, error: null };
      if (result === "legacy") return { data: { emailVerificationRequired: true, flowId: "legacy", stage: "awaiting_email" }, error: null };
      return result === "challenge" ? { data: { twoFactorRedirect: true }, error: null }
        : { data: null, error: { code: "PASSWORD_RESET_REQUIRED", message: "请重置密码" } };
    });
    await renderPage(<Routes><Route element={<PassportAuthLayout />}>
      <Route path="/login" element={<Login />} />
    </Route><Route path="*" element={<p>首页</p>} /></Routes>, "/login");
    await selectEmail();
    setInput("#password", "fixture-password");
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(authMocks.signIn).toHaveBeenCalledOnce();
    await act(async () => anchor("返回首页")!.click());
    await act(async () => release());
    expect(container.querySelector("[data-location]")?.textContent).toBe("/");
    expect(authMocks.notify.mock.calls).toEqual(result === "challenge" || result === "legacy" ? [["$sessionSignal"]] : []);
    expect(authMocks.refetch).toHaveBeenCalledTimes(result === "session" ? 1 : 0);
  });

  it.each(["same account", "same account offline", "different account"])("delivers a late login batch after a saved regeneration for %s", async scenario => {
    const owner = scenario === "different account" ? "returning-user" : "current-user";
    let release!: () => void;
    authMocks.passkey.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      authMocks.owner = owner;
      return { data: { user: { emailVerified: true }, backupCodes: ["login-batch"], recoveryCodeOwnerId: owner }, error: null };
    });
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async url => String(url).endsWith("/generate-backup-codes")
      ? Response.json({ status: true, backupCodes: ["replacement"], recoveryCodeOwnerId: "current-user" })
      : Response.json({ data: { allowedActions: ["manage_recovery_codes"], recoveryCodesRemaining: 10 } }));
    try {
      await renderPage(<><RecoveryCodeDelivery /><Routes><Route element={<PassportAuthLayout />}>
        <Route path="/login" element={<Login />} />
      </Route><Route path="/" element={<Link to="/settings/security/two-factor">二次验证</Link>} />
        <Route path="/settings/security/two-factor" element={<RecoveryCodeSettings />} /></Routes></>, "/login");
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="使用 Passkey 登录"]')!.click());
      expect(authMocks.passkey).toHaveBeenCalledOnce();
      await act(async () => anchor("返回首页")!.click());
      await act(async () => anchor("二次验证")!.click());
      await act(async () => Array.from(container.querySelectorAll("button")).find(b => b.textContent?.includes("重新生成恢复码"))!.click());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.textContent).toContain("replacement");
      await act(async () => dialog.querySelector<HTMLElement>('[role="checkbox"]')!.click());
      await act(async () => Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "完成设置")!.click());
      if (scenario === "same account offline") authMocks.refetch.mockRejectedValueOnce(new Error("503"));
      await act(async () => release());
      expect(authMocks.refetch).toHaveBeenCalledOnce();
      const late = document.querySelector('[role="dialog"]');
      if (owner === "current-user") expect(late).toBeNull();
      else expect(late?.textContent).toContain("login-batch");
      expect(container.querySelector("[data-location]")?.textContent).toBe("/settings/security/two-factor");
    } finally { request.mockRestore(); }
  });

  it("lets the issuing user save a late login receipt after leaving the form", async () => {
    let finish!: () => void;
    authMocks.refetch.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const data = { user: { emailVerified: true }, backupCodes: ["pending-receipt"], recoveryCodeOwnerId: "current-user" };
    authMocks.passkey.mockResolvedValueOnce({ data, error: null });
    await renderPage(<><RecoveryCodeDelivery /><Routes>
      <Route path="/login" element={<Login />} /><Route path="/" element={<p>首页</p>} />
    </Routes></>, "/login");
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="使用 Passkey 登录"]')!.click());
    await act(async () => anchor("返回首页")!.click());
    expect(document.body.textContent).not.toContain("pending-receipt");
    await act(async () => finish());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("pending-receipt");
    await act(async () => dialog.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    await act(async () => Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "完成设置")!.click());
    expect(container.querySelector("[data-location]")?.textContent).toBe("/");
  });

  it.each(["password", "Passkey"])("waits for the authenticated session before navigating after %s login", async method => {
    let finish!: () => void;
    authMocks.refetch.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await renderPage(createElement(Login), "/login");
    await selectEmail();
    setInput("#password", "password123");
    await act(async () => {
      if (method === "password") container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      else container.querySelector<HTMLButtonElement>('button[aria-label="使用 Passkey 登录"]')?.click();
    });
    expect(container.querySelector("[data-location]")?.textContent).toBe("/login");
    const activeButton = method === "password" ? 'button[type="submit"]' : 'button[aria-label="正在验证 Passkey…"]';
    expect(container.querySelector(activeButton)?.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector('button[type="submit"]')?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(authMocks.signIn).toHaveBeenCalledTimes(method === "password" ? 1 : 0);
    await act(async () => { finish(); });
    expect(container.querySelector("[data-location]")?.textContent).toBe("/settings");
  });

  it("keeps the nested binding target through login, register, and password recovery", async () => {
    const loginEntry = withRedirectParam("/login", binding);
    await renderPage(createElement(Login), loginEntry);
    expect(container.textContent).toContain("继续使用重庆大学课表");
    await selectEmail();
    expect(container.querySelector("nav a")?.getAttribute("href")).toBe("/");
    expect(anchor("忘记密码？")?.getAttribute("href")).toBe(withRedirectParam("/recover", binding));

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPage(createElement(Register), withRedirectParam("/register", binding));
    expect(container.textContent).toContain("继续使用重庆大学课表");
    expect(anchor("立即登录")?.getAttribute("href")).toBe(withRedirectParam("/login", binding));
    expect(container.querySelector("nav a")?.getAttribute("href")).toBe(withRedirectParam("/login", binding));
  });

  it("does not show the Schedule source on ordinary auth pages", async () => {
    await renderPage(createElement(Login), "/login");
    expect(container.textContent).not.toContain("继续使用重庆大学课表");
    await selectEmail();
    expect(anchor("忘记密码？")?.getAttribute("href")).toBe("/recover");
  });

  it("sends the reset request to /recover with the nested binding target as the callback", async () => {
    await renderPage(createElement(Recover), withRedirectParam("/recover", binding));
    setInput("#email", "user@example.com");
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(authMocks.requestPasswordReset).toHaveBeenCalledWith({
      email: "user@example.com",
      redirectTo: withRedirectParam("/recover", binding),
    }, expect.objectContaining({ headers: expect.any(Object) }));
    expect(anchor("返回登录")?.getAttribute("href")).toBe(withRedirectParam("/login", binding));
  });

  it("requires an explicit continue on the opening browser before showing the new-password form", async () => {
    const openFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status: true, requestId: "form-reference", expiresAt: "2026-11-30T13:00:00.000Z" }));
    try {
      const entry = `${withRedirectParam("/recover", binding)}&token=test-token`;
      await renderPage(createElement(Recover), entry);
      // Reading the link only shows the continue step; no password form yet.
      expect(container.querySelector("form")).toBeNull();
      expect(openFetch).not.toHaveBeenCalled();

      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="继续"]')?.click();
        await Promise.resolve();
      });
      expect(openFetch).toHaveBeenCalledWith("/api/v1/auth/password-reset/open", expect.objectContaining({ method: "POST" }));
      expect(container.querySelector("form")).not.toBeNull();

      setInput("#password", "correct-horse-battery-staple-125");
      setInput("#confirmPassword", "correct-horse-battery-staple-125");
      await act(async () => {
        container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });

      expect(authMocks.resetPassword).toHaveBeenCalledWith({
        newPassword: "correct-horse-battery-staple-125",
      }, { headers: { "x-auth-reset-request": "form-reference" } });
      expect(container.querySelector("[data-location]")?.textContent).toBe(withRedirectParam("/login", binding));
    } finally {
      openFetch.mockRestore();
    }
  });

  it("rejects a password shorter than 15 characters beside the field", async () => {
    const openFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status: true, requestId: "form-reference", expiresAt: "2026-11-30T13:00:00.000Z" }));
    try {
      await renderPage(createElement(Recover), "/recover?token=test-token");
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="继续"]')?.click();
        await Promise.resolve();
      });
      setInput("#password", "password-123");
      setInput("#confirmPassword", "password-123");
      await act(async () => {
        container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      expect(container.querySelector("#password-error")?.textContent).toBe("新密码至少需要 15 个字符");
      expect(authMocks.resetPassword).not.toHaveBeenCalled();
    } finally {
      openFetch.mockRestore();
    }
  });

  it("shows a compromised candidate beside the field without leaving the form", async () => {
    const openFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status: true, requestId: "form-reference", expiresAt: "2026-11-30T13:00:00.000Z" }));
    authMocks.resetPassword.mockResolvedValueOnce({ error: { code: "PASSWORD_COMPROMISED", message: "该密码已出现在泄露数据库中，请更换密码", status: 400, statusText: "Bad Request" } } as never);
    try {
      await renderPage(createElement(Recover), "/recover?token=test-token");
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="继续"]')?.click();
        await Promise.resolve();
      });
      setInput("#password", "password1234567890");
      setInput("#confirmPassword", "password1234567890");
      await act(async () => {
        container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      expect(container.querySelector("#password-error")?.textContent).toBe("该密码已出现在泄露数据库中，请更换密码");
      expect(container.querySelector("[data-location]")?.textContent).toBe("/recover");
    } finally {
      openFetch.mockRestore();
    }
  });

  it("hands legacy reset addresses to /recover with the token and keeps the nested target", async () => {
    const entry = `${withRedirectParam("/reset-password/confirm", binding)}&token=legacy-token`;
    await act(async () => {
      root.render(
        <ThemeProvider>
          <MemoryRouter initialEntries={[entry]}>
            <Routes>
              <Route path="/reset-password/confirm" element={<LegacyResetRedirect />} />
              <Route path="/recover" element={<span>recover</span>} />
            </Routes>
            <LocationProbe />
          </MemoryRouter>
        </ThemeProvider>,
      );
      await Promise.resolve();
    });
    const location = container.querySelector("[data-location]")?.textContent ?? "";
    expect(location).toContain("/recover");
    expect(location).toContain(`redirect=${encodeURIComponent("/cqu/bind")}`);
    expect(location).toContain("#token=legacy-token");
  });
});

describe("email proof confirmation", () => {
  it("retries the preview without confirming the email automatically", async () => {
    const request = vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(Response.json({ data: { purpose: "registration", canConfirm: true } }));
    try {
      await renderPage(createElement(EmailProof), "/verify-email#token=fixture-proof");
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("网络连接失败");
      const retry = Array.from(container.querySelectorAll("button")).find(element => element.textContent === "重新检查链接");
      await act(async () => retry!.click());
      expect(request.mock.calls.map(([path]) => path)).toEqual(Array(2).fill("/api/v1/auth/email-proofs/preview"));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(Array.from(container.querySelectorAll("button"), button => button.textContent)).toContain("确认");
    } finally {
      request.mockRestore();
    }
  });

  it.each([true, false])("only offers confirmation in the owning registration browser (%s)", async (ownsFlow) => {
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      Response.json({ data: String(input).endsWith("/preview")
        ? { purpose: "registration", canConfirm: ownsFlow }
        : { flowId: "application", stage: "email_verified" } }));
    try {
      await renderPage(createElement(EmailProof), "/verify-email#token=fixture-proof");
      expect(request).toHaveBeenCalledTimes(1);
      const confirm = Array.from(container.querySelectorAll("button")).find(element => element.textContent === "确认");
      if (ownsFlow) {
        expect(confirm).toBeDefined();
        await act(async () => confirm!.click());
        expect(anchor("返回注册页面")?.getAttribute("href")).toBe("/login?registration=application");
      } else {
        expect(confirm).toBeUndefined();
        expect(container.textContent).toContain("填回发起注册的页面");
        expect(request).toHaveBeenCalledTimes(1);
      }
    } finally {
      request.mockRestore();
    }
  });
});

it("keeps the selected email and return target while a registration waits for proof", async () => {
  const data = {purpose:"registration",stage:"awaiting_email",email:"new@example.test",flowId:"pending"};
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({data}));
  try {
    await renderPage(createElement(Register, { initialEmail:data.email, invitationRequired:false }), withRedirectParam("/login",binding));
    await act(async () => { container.querySelector("form")!.requestSubmit(); });
    expect(container.querySelector("#password")).toBeNull();
    expect(container.textContent).toContain("验证注册邮箱");
    expect(container.querySelector("[data-location]")?.textContent).toContain("registration=pending");
    expect(anchor("更换邮箱")?.getAttribute("href")).toBe(withRedirectParam("/login",binding));
  } finally { request.mockRestore(); }
});

it.each([200, 410])("ignores a late registration response (%s) after switching emails", async status => {
  vi.mocked(getAuthEntry).mockResolvedValueOnce({ next: "register", invitationRequired: false });
  let finish!: (response: Response) => void;
  const request = vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  try {
    await renderPage(<Login />, "/login");
    await selectEmail();
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(request).toHaveBeenCalledOnce();
    await act(async () => anchor("更换邮箱")!.click());
    setInput("#email", "another@example.test");
    await act(async () => container.querySelector("form")!.requestSubmit());
    const body = status === 200 ? { data: { flowId: "old-registration" } } : { code: "FLOW_EXPIRED" };
    await act(async () => finish(Response.json(body, { status })));
    expect(container.querySelector("[data-location]")?.textContent).toBe("/login");
    expect(container.querySelector<HTMLInputElement>("#email")?.value).toBe("another@example.test");
    expect(container.querySelector("#password")).not.toBeNull();
  } finally { request.mockRestore(); }
});

it.each(["entry", "request", "direct"] as const)("stays on login after leaving a pending Passkey recovery %s", async step => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  if (step === "entry") vi.stubGlobal("PublicKeyCredential", undefined);
  if (step !== "direct") vi.mocked(getAuthEntry).mockImplementationOnce(async () => {
    if (step === "entry") await held;
    return { next: "login", methods: ["passkey"] };
  });
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    await held;
    return Response.json({ data: { flowId: "abandoned", purpose: "passkey_recovery", stage: "awaiting_email" } });
  });
  try {
    await renderPage(<Routes>
      <Route path="/recover" element={<Recover />} /><Route path="/login" element={<p>登录页</p>} />
    </Routes>, step === "direct" ? "/recover?method=passkey" : "/recover");
    setInput(step === "direct" ? "#recover-key-email" : "#email", "recovery@example.test");
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(network).toHaveBeenCalledTimes(step === "entry" ? 0 : 1);
    await act(async () => anchor(step === "direct" ? "登录" : "返回登录")!.click());
    expect(container.textContent).toContain("登录页");
    await act(async () => release());
    expect(container.querySelector("[data-location]")?.textContent).toBe("/login");
    expect(network).toHaveBeenCalledTimes(step === "entry" ? 0 : 1);
  } finally { network.mockRestore(); }
});
