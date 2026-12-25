// @vitest-environment jsdom
import { StrictMode } from "react";
import { ThemeProvider } from "@cqu-moe/ui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupUi, click, renderUi, submit } from "../lib/api/quicklogin.testbots";
import DeviceSessions from "./DeviceSessions";

vi.mock("../lib/auth-client", () => ({
  authClient: { useSession: () => ({ data: { session: { id: "current-session" } }, isPending: false }) },
}));

const matchMediaStub = (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  dispatchEvent: () => false,
});
vi.stubGlobal("matchMedia", matchMediaStub);
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const currentDevice = { id: "current-session", current: true, createdAt: "2026-11-01T00:00:00.000Z", lastActiveAt: "2026-11-30T08:00:00.000Z", browserName: "Chrome", ip: "192.0.2.1" };
const otherDevice = { id: "other-session", current: false, createdAt: "2026-11-01T00:00:00.000Z", lastActiveAt: "2026-11-29T08:00:00.000Z", browserName: "Firefox", ip: "192.0.2.2" };
let devices = [currentDevice, otherDevice];
let revocationResult: Response | undefined;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function renderPage() {
  const container = await renderUi(<StrictMode><ThemeProvider><DeviceSessions /></ThemeProvider></StrictMode>);
  await vi.waitFor(() => expect(container.textContent).toContain("当前设备：Chrome"));
  return container;
}

beforeEach(() => {
  devices = [currentDevice, otherDevice];
  revocationResult = undefined;
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/list-sessions")) return jsonResponse(devices);
    if (url.endsWith("/revoke-session")) {
      if (revocationResult) { const result = revocationResult; revocationResult = undefined; return result; }
      devices = devices.filter(device => device.id !== "other-session");
      return jsonResponse({ status: true });
    }
    if (url.endsWith("/revoke-sessions")) return jsonResponse({ status: true });
    throw new Error("unexpected fetch " + url);
  }));
});

afterEach(async () => {
  await cleanupUi();
  vi.unstubAllGlobals();
  vi.stubGlobal("matchMedia", matchMediaStub);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

it("renders browser names without session tokens and revokes another device by management id", async () => {
  const container = await renderPage();
  expect(container.textContent).toContain("Firefox");
  expect(container.textContent).not.toContain("other-session");
  const other = container.querySelectorAll("li button")[1]!;
  expect(document.getElementById(other.getAttribute("aria-describedby")!)?.textContent).toContain("Firefox");
  await click(other);
  expect(container.querySelector("dialog")?.getAttribute("open")).toBe("");
  const dialog = container.querySelector("dialog")!;
  expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe("退出此设备？");
  const description = dialog.getAttribute("aria-describedby")!.split(" ")
    .map(id => document.getElementById(id)?.textContent).join(" ");
  expect(description).toContain("Firefox");
  expect(description).toContain("需要重新登录");
  await submit(container.querySelector("dialog form")!);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/v1/auth/revoke-session", expect.objectContaining({ method: "POST" })));
  const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
  const revocation = calls.find(call => String(call[0]).endsWith("/revoke-session"))!;
  expect(JSON.parse((revocation[1] as RequestInit).body as string)).toEqual({ sessionId: "other-session" });
  expect(container.textContent).not.toContain("Firefox");
});

it("keeps a failed revocation on the page with the server message", async () => {
  revocationResult = jsonResponse({ message: "设备不存在或已退出" }, 404);
  const container = await renderPage();
  await click(container.querySelectorAll("li button")[1]!);
  await submit(container.querySelector("dialog form")!);
  await vi.waitFor(() => expect(container.textContent).toContain("设备不存在或已退出"));
});
