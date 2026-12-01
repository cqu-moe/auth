// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupUi, click, renderUi } from "../lib/api/quicklogin.testbots";
import SecurityActivity from "./SecurityActivity";

vi.mock("./AccountSecurity", () => ({ SecurityPage: ({ children }: { children: ReactNode }) => children }));

afterEach(async () => {
  await cleanupUi();
  vi.unstubAllGlobals();
});

it("retries the failed page in place, including a failure on the first page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const first = { id: "one", label: "首次登录", occurredAt: "2026-11-18T12:00:00Z" };
  const second = { ...first, id: "two", label: "更换邮箱" };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data: [first], nextCursor: "one" }))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(Response.json({ data: [second], nextCursor: null }));
  vi.stubGlobal("fetch", fetcher);
  const ui = await renderUi(<SecurityActivity />);
  expect(ui.querySelector("button")?.textContent).toBe("重试读取");
  await click(ui.querySelector("button")!);
  expect(ui.querySelector("button")?.textContent).toBe("查看更多");
  await click(ui.querySelector("button")!);
  expect(ui.querySelector("li")?.textContent).toContain(first.label);
  expect(ui.querySelector("button")?.textContent).toBe("重试读取");
  await click(ui.querySelector("button")!);
  const path = "/api/v1/auth/security/events";
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([path, path, path + "?cursor=one", path + "?cursor=one"]);
  expect(Array.from(ui.querySelectorAll("li > p"), p => p.textContent)).toEqual([first.label, second.label]);
  expect(ui.querySelector("button")).toBeNull();
});
