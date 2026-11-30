// @vitest-environment jsdom
import { installPassingTurnstile } from "../lib/turnstile.testbots";

import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@cqu-moe/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupUi, click, renderUi, setInputValue, submit } from "../lib/api/quicklogin.testbots";
import Register from "./Register";
import Recover from "./Recover";
import SecuritySection from "../components/SecuritySection";

const authMocks = vi.hoisted(() => ({
  signUp: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  changePassword: vi.fn(),
  listSessions: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock("../lib/auth-client", () => ({
  authClient: {
    signUp: { email: authMocks.signUp },
    requestPasswordReset: authMocks.requestPasswordReset,
    resetPassword: authMocks.resetPassword,
    changePassword: authMocks.changePassword,
    listSessions: authMocks.listSessions,
    getSession: authMocks.getSession,
  },
}));

vi.mock("../lib/api/registration", () => ({
  getRegistrationSettings: vi.fn(async () => ({ invitationRequired: true })),
}));
vi.mock("../lib/api/auth-entry", () => ({
  getAuthEntry: vi.fn(async () => ({ next: "login", methods: ["password"] })),
}));

vi.mock("../lib/recent-authentication", () => ({
  requestAuthentication: vi.fn(async () => true),
}));

vi.mock("../lib/passkey-operations", () => ({
  passkeyAccountOperation: vi.fn(),
}));

vi.stubGlobal("matchMedia", (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

async function renderPage(element: React.ReactElement, entry = "/") {
  return renderUi(
    <ThemeProvider>
      <MemoryRouter initialEntries={[entry]}>{element}</MemoryRouter>
    </ThemeProvider>,
  );
}

async function blur(element: Element) {
  await act(async () => {
    element.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

async function submitTwice(form: HTMLFormElement) {
  await act(async () => {
    const event = () => new SubmitEvent("submit", { bubbles: true, cancelable: true });
    form.dispatchEvent(event());
    form.dispatchEvent(event());
    await Promise.resolve();
  });
}

function loadingButton(form: HTMLFormElement) {
  return form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
}

function deferredRejection() {
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<never>((_, nextReject) => {
    reject = nextReject;
  });
  return { promise, reject };
}

beforeEach(() => {
  installPassingTurnstile();
  authMocks.signUp.mockResolvedValue({ error: null });
  authMocks.requestPasswordReset.mockResolvedValue({ error: null });
  authMocks.resetPassword.mockResolvedValue({ error: null });
  authMocks.changePassword.mockResolvedValue({ error: null });
});

afterEach(async () => {
  await cleanupUi();
  vi.clearAllMocks();
});

describe("authentication form interactions", () => {
  it("asks for the invitation before sending mail and never asks for a credential before verification", async () => {
    const ui = await renderPage(<Register initialEmail="new@example.test" />, "/login");
    const code = ui.querySelector<HTMLInputElement>("#invitationCode")!;
    expect(ui.querySelector("#password")).toBeNull();
    expect(code.validity.valueMissing).toBe(true);
    await setInputValue(code, "INVALID");
    expect(code.validity.patternMismatch).toBe(true);
  });

  it("allows an empty invitation in open mode and sends one request for a double submission", async () => {
    const pending = deferredRejection();
    const network = vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => pending.promise);
    try {
      const ui = await renderPage(<Register initialEmail="new@example.test" invitationRequired={false} />, "/login");
      expect(ui.querySelector<HTMLInputElement>("#invitationCode")!.validity.valid).toBe(true);
      const form = ui.querySelector("form")!;
      await submitTwice(form);
      expect(network).toHaveBeenCalledTimes(1);
      expect(network).toHaveBeenCalledWith("/api/v1/auth/registration/requests", expect.objectContaining({
        body: JSON.stringify({email:"new@example.test"}), headers: expect.objectContaining({"x-turnstile-token":expect.any(String)}),
      }));
      await act(async () => { pending.reject(new Error("发送失败")); });
      expect(ui.textContent).toContain("发送失败");
      expect(loadingButton(form).disabled).toBe(false);
    } finally { network.mockRestore(); }
  });

  it("restores the verified credential step and rejects a mismatched confirmation before submitting a password", async () => {
    const network = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({data:{
      purpose:"registration",stage:"email_verified",email:"new@example.test",flowId:"owned",
    }}));
    try {
      const ui = await renderPage(<Register />, "/login?registration=owned");
      expect(ui.textContent).toContain("创建 Passkey");
      await setInputValue(ui.querySelector<HTMLInputElement>("#name")!, "New User");
      await setInputValue(ui.querySelector<HTMLInputElement>("#password")!, "test-password-over-15");
      await setInputValue(ui.querySelector<HTMLInputElement>("#confirmPassword")!, "something-else");
      await submit(ui.querySelector("form")!);
      expect(ui.textContent).toContain("两次输入的密码不一致");
      expect(network).toHaveBeenCalledTimes(1);
    } finally { network.mockRestore(); }
  });

  it("validates the reset email after blur or submit and recovers from a thrown request", async () => {
    const container = await renderPage(<Recover />, "/recover");
    const email = container.querySelector<HTMLInputElement>("#email")!;
    const form = container.querySelector<HTMLFormElement>("form")!;

    await setInputValue(email, "not-an-email");
    expect(container.querySelector("#email-error")).toBeNull();
    await blur(email);
    expect(container.querySelector("#email-error")?.textContent).toBe("请输入有效的邮箱地址");
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(email.getAttribute("aria-describedby")).toBe("email-error");

    await setInputValue(email, "user@example.com");
    expect(container.querySelector("#email-error")).toBeNull();

    const rejection = deferredRejection();
    authMocks.requestPasswordReset.mockReset();
    authMocks.requestPasswordReset.mockImplementationOnce(() => rejection.promise);
    await submitTwice(form);
    expect(authMocks.requestPasswordReset).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejection.reject(new Error("network failed"));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("网络错误，请稍后重试");
    expect(loadingButton(form).getAttribute("aria-busy")).toBe("false");
    expect(email.value).toBe("user@example.com");
  });

  it("delays reset confirmation mismatch until blur and recovers from a thrown request", async () => {
    const openFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status: true, expiresAt: "2026-11-30T13:00:00.000Z" }));
    const container = await renderPage(
      <Recover />,
      "/recover?token=test-token",
    );
    try {
    // The opener must continue before the form exists.
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="继续"]')!);
    await setInputValue(container.querySelector<HTMLInputElement>("#password")!, "correct-horse-battery-staple-125");
    const confirmPassword = container.querySelector<HTMLInputElement>("#confirmPassword")!;
    await setInputValue(confirmPassword, "p");
    expect(container.querySelector("#confirm-password-error")).toBeNull();

    await blur(confirmPassword);
    expect(container.querySelector("#confirm-password-error")?.textContent).toBe("两次输入的密码不一致");
    await setInputValue(confirmPassword, "correct-horse-battery-staple-125");
    expect(container.querySelector("#confirm-password-error")).toBeNull();

    const rejection = deferredRejection();
    authMocks.resetPassword.mockReset();
    authMocks.resetPassword.mockImplementationOnce(() => rejection.promise);
    await submitTwice(container.querySelector<HTMLFormElement>("form")!);
    expect(authMocks.resetPassword).toHaveBeenCalledTimes(1);
    expect(authMocks.resetPassword).toHaveBeenCalledWith({ newPassword: "correct-horse-battery-staple-125" });

    await act(async () => {
      rejection.reject(new Error("network failed"));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("网络错误，请稍后重试");
    expect(loadingButton(container.querySelector<HTMLFormElement>("form")!).getAttribute("aria-busy")).toBe("false");
    expect(confirmPassword.value).toBe("correct-horse-battery-staple-125");
    } finally {
      openFetch.mockRestore();
    }
  });

  it("focuses invalid security fields, delays confirmation feedback, and recovers from a thrown password change", async () => {
    const container = await renderPage(<SecuritySection twoFactorEnabled={false} />);
    await click(container.querySelector('[aria-label="修改密码"]')!);
    const form = container.querySelector<HTMLFormElement>("#change-password-form")!;

    await submit(form);
    const currentPassword = container.querySelector<HTMLInputElement>("#currentPassword")!;
    expect(currentPassword.getAttribute("aria-invalid")).toBe("true");
    expect(currentPassword.getAttribute("aria-describedby")).toBe("current-password-error");
    expect(document.activeElement?.id).toBe("currentPassword");

    await setInputValue(currentPassword, "old-password");
    await setInputValue(container.querySelector<HTMLInputElement>("#newPassword")!, "new-password-123");
    const confirmPassword = container.querySelector<HTMLInputElement>("#confirmNewPassword")!;
    await setInputValue(confirmPassword, "n");
    expect(container.querySelector("#confirm-password-error")).toBeNull();
    await blur(confirmPassword);
    expect(container.querySelector("#confirm-password-error")?.textContent).toBe("两次输入的新密码不一致");
    await setInputValue(confirmPassword, "new-password-123");
    expect(container.querySelector("#confirm-password-error")).toBeNull();

    const rejection = deferredRejection();
    authMocks.changePassword.mockReset();
    authMocks.changePassword.mockImplementationOnce(() => rejection.promise);
    await submitTwice(form);
    expect(authMocks.changePassword).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejection.reject(new Error("network failed"));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("network failed");
    expect(loadingButton(form).getAttribute("aria-busy")).toBe("false");
    expect(currentPassword.value).toBe("old-password");
  });
});
