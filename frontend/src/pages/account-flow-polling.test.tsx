// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ChangeEmail from "./ChangeEmail";
import PasskeyRecovery from "./PasskeyRecovery";
import LegacyEmailVerification from "../components/LegacyEmailVerification";

vi.mock("./AccountSecurity", () => ({ SecurityPage: ({ children }: { children: ReactNode }) => children }));
vi.mock("../components/ResendFlowEmail", async importOriginal => ({
  ...await importOriginal<typeof import("../components/ResendFlowEmail")>(), default: () => null,
}));
const notify = vi.hoisted(() => vi.fn());
vi.mock("../lib/auth-client", () => ({ authClient: {
  useSession: () => ({ data: { user: { email: "current@example.test" } } }), $store: { notify },
} }));

let root: Root;
let container: HTMLElement;
beforeEach(() => {
  notify.mockClear();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("PublicKeyCredential", class {});
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const render = (element: ReactNode, entry = "/?flow=example") => act(async () => {
  root.render(<MemoryRouter initialEntries={[entry]}>{element}</MemoryRouter>);
});
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it.each(["request", "commit"])("keeps the selected page when a change-email %s finishes after navigation", async operation => {
  const flow = { flowId: "example", stage: "ready_to_commit", expiresAt: new Date().toISOString() };
  let finish!: (response: Response) => void;
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
    init?.method === "POST" ? new Promise(resolve => { finish = resolve; }) : Response.json({ data: flow }));
  const path = "/settings/security/email";
  await render(<Routes>
    <Route path={path} element={<><Link to="/away">返回账号安全</Link><ChangeEmail /></>} />
    <Route path="/away" element={<h1>账号安全</h1>} />
  </Routes>, operation === "request" ? path : path + "?flow=example");
  await act(async () => {
    if (operation === "request") container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    else Array.from(container.querySelectorAll("button")).find(b => b.textContent === "提交换绑")!.click();
  });
  expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  await act(async () => container.querySelector("a")!.click());
  await act(async () => finish(Response.json({ data: flow })));
  expect(container.querySelector("h1")?.textContent).toBe("账号安全");
  expect(notify.mock.calls).toEqual(operation === "commit" ? [["$sessionSignal"]] : []);
});

it.each([
  { page: <ChangeEmail />, purpose: "change_email", stage: "ready_to_commit", label: "提交换绑" },
  { page: <PasskeyRecovery />, purpose: "passkey_recovery", stage: "email_verified", label: "验证恢复码" },
])("recovers a temporarily interrupted flow and displays $label", async ({ page, purpose, stage, label }) => {
  const fetcher = vi.spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(new Response("upstream unavailable", { status: 502 }))
    .mockResolvedValueOnce(Response.json({ data: { flowId: "example", purpose, stage, expiresAt: new Date().toISOString() } }));
  await render(page);
  expect(container.textContent).toContain("正在自动重试");
  await tick(3000);
  await tick(6000);
  expect(container.textContent).toContain(label);
  expect(container.textContent).not.toContain("正在自动重试");
  await tick(60000);
  expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET", "GET"]);
});

it("stops polling an expired Passkey recovery and offers a new request", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ code: "FLOW_EXPIRED", message: "申请已过期" }, { status: 410 }),
  );
  await render(<PasskeyRecovery />);
  await tick(60000);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("重新开始找回");
  expect(container.querySelector('button[type="submit"]')).toBeNull();
});

it("keeps the replacement email form out of a pending or retrying lookup", async () => {
  let fail!: (error: Error) => void;
  vi.spyOn(globalThis, "fetch")
    .mockImplementationOnce(() => new Promise<Response>((_, reject) => { fail = reject; }))
    .mockResolvedValueOnce(Response.json({ code: "FLOW_EXPIRED", message: "申请已失效" }, { status: 410 }));
  await render(<ChangeEmail />);
  expect(container.querySelector("form")).toBeNull();
  expect(container.querySelector('[role="status"]')?.textContent).toContain("正在读取");
  await act(async () => fail(new TypeError("offline")));
  expect(container.textContent).toContain("正在自动重试");
  expect(container.querySelector("form")).toBeNull();
  await tick(3000);
  expect(container.querySelector("#new-email")).not.toBeNull();
});

it.each(["awaiting_old_email", "awaiting_new_email"])("only asks users to open mail actually sent for %s", async stage => {
  const flow = { flowId: "example", stage, expiresAt: new Date(Date.now() + 3600000).toISOString() };
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ data: { ...flow, emailSent: false } }))
    .mockResolvedValueOnce(Response.json({ data: { ...flow, emailSent: true } }));
  await render(<ChangeEmail />);
  expect(container.querySelector('[role="status"]')?.textContent).toContain("尚未发送");
  expect(container.querySelector("details")?.open).toBe(false);
  await tick(3000);
  expect(container.querySelector('[role="status"]')?.textContent).toContain(stage === "awaiting_old_email" ? "请打开旧邮箱" : "请打开新邮箱");
});

it.each(["legacy_login", "passkey_recovery"])("tracks mail for the current %s application across resends", async purpose => {
  const flow = { flowId: "example", purpose, stage: "awaiting_email", expiresAt: "", emailSent: false };
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ data: flow }))
    .mockResolvedValueOnce(Response.json({ data: { ...flow, emailSent: true } }));
  await render(purpose === "legacy_login"
    ? <LegacyEmailVerification flow={{ ...flow, emailVerificationRequired: true }} onComplete={async () => {}} onRestart={() => {}} />
    : <PasskeyRecovery />);
  expect(container.querySelector('[role="status"]')?.textContent).toContain("尚未发送");
  await tick(3000);
  expect(container.querySelector('[role="status"]')?.textContent).toContain(purpose === "legacy_login" ? "收到的确认邮件" : "点击邮件中的确认链接");
});

it.each([null, "email_verified", "bind_passkey"])("protects recovery codes without WebAuthn at stage %s", async stage => {
  vi.stubGlobal("PublicKeyCredential", undefined);
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ data: { purpose: "passkey_recovery", stage } }),
  );
  await render(<PasskeyRecovery />, stage ? "/?flow=example" : "/");
  expect(container.textContent).toContain("当前浏览器无法创建 Passkey");
  expect(container.querySelector("form")).toBeNull();
  expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(stage ? ["GET"] : []);
});

it("recovers legacy email polling but submits the login completion only once", async () => {
  let online = false;
  const finish = vi.fn();
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    if (!online || init?.method === "POST") throw new TypeError("offline");
    return Response.json({ data: { stage: "email_verified" } });
  });
  await render(<StrictMode><LegacyEmailVerification
    flow={{ emailVerificationRequired: true, flowId: "example", stage: "awaiting_email", expiresAt: "" }}
    onComplete={finish} onRestart={() => {}}
  /></StrictMode>);
  expect(container.textContent).toContain("正在自动重试");
  online = true;
  await tick(3000);
  await tick(60000);
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("请返回登录");
  expect(finish).not.toHaveBeenCalled();
});
