// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupUi, click, renderUi, setInputValue, settleUi } from "../../lib/api/quicklogin.testbots";
import { CQU_SERVICES } from "../../../../shared/cqu-service-scopes";
import { OAuthClientsSection } from "./OAuthClientsSection";

const mocks = vi.hoisted(() => ({ adminFetch: vi.fn() }));

vi.mock("../../lib/api/admin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api/admin")>()),
  adminFetch: mocks.adminFetch,
}));

const SCOPE = CQU_SERVICES[0].scope;

const PUBLIC_CLIENT = {
  client_id: "public-client",
  client_name: "公开客户端",
  redirect_uris: ["https://example.com/callback"],
  scope: "openid profile email",
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code"],
  response_types: ["code"],
  require_pkce: true,
  skip_consent: false,
  enable_end_session: false,
  type: "user-agent-based",
};

function element<T extends Element>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`missing element: ${selector}`);
  return found;
}

function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")]
    .find((node) => node.textContent?.includes(name));
  if (!(found instanceof HTMLButtonElement)) throw new Error(`missing button: ${name}`);
  return found;
}

function checkbox(label: string): HTMLButtonElement {
  const row = [...document.querySelectorAll("label")]
    .find((node) => node.textContent?.includes(label));
  const input = row?.querySelector('[role="checkbox"]');
  if (!(input instanceof HTMLButtonElement)) throw new Error(`missing checkbox: ${label}`);
  return input;
}

function shownSecret(): string | null {
  return [...document.querySelectorAll("code")]
    .find((node) => node.textContent?.startsWith("secret-"))?.textContent ?? null;
}

function requests(method: string): Array<{ path: string; body: Record<string, unknown> }> {
  return mocks.adminFetch.mock.calls
    .filter(([, init]) => init?.method === method)
    .map(([path, init]) => ({ path, body: JSON.parse(String(init.body)) }));
}

async function chooseSelect(ariaLabel: string, label: string) {
  const trigger = element<HTMLElement>(`[aria-label="${ariaLabel}"]`);
  await act(async () => { trigger.focus(); });
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  await settleUi();
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((node) => node.textContent?.startsWith(label));
  if (!option) throw new Error(`missing option: ${label}`);
  // Radix Select commits on pointer-up, after a mouse pointer-down sets its pointer type.
  await act(async () => {
    option.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }));
  });
  await act(async () => {
    option.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", button: 0 }));
  });
  await settleUi();
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no layout; keep the real Radix focus lifecycle (as MenuSelect.test does).
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.clearAllMocks();
});

afterEach(async () => {
  await cleanupUi();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

it("displays and submits the response type implied by the selected grants", async () => {
  const client = { ...PUBLIC_CLIENT, type: "web", token_endpoint_auth_method: "client_secret_basic" };
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/admin/oauth-clients") return Response.json({ data: [client] });
    if (path.endsWith("/scopes")) return Response.json({ data: { scopes: [] } });
    if (init?.method === "PATCH") return Response.json({ data: { client_id: client.client_id } });
    throw new Error(`unexpected admin path: ${path}`);
  });
  await renderUi(createElement(OAuthClientsSection));
  await click(button("编辑"));
  await click(button("展开完整配置"));
  const responseType = element<HTMLInputElement>("#oauth-response-types");
  expect(responseType.value).toBe("code");
  await click(checkbox("客户端凭据"));
  await click(checkbox("授权码"));
  expect(responseType.value).toBe("无");
  expect(requests("PATCH")).toHaveLength(0);
  await click(button("保存"));
  expect(requests("PATCH").map(({ body }) => body)).toEqual([
    expect.objectContaining({ grant_types: ["client_credentials"], response_types: [] }),
  ]);
});

it("shows the minted secret before the scope PUT settles and saves later form edits on retry without minting again", async () => {
  let releaseFirstPut!: (response: Response) => void;
  const firstPut = new Promise<Response>((resolve) => { releaseFirstPut = resolve; });
  let hasSecret = false;
  let mints = 0;
  mocks.adminFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/admin/oauth-clients") return Response.json({ data: [PUBLIC_CLIENT] });
    if (path === "/admin/oauth-clients/public-client/scopes" && init?.method === "PUT") {
      return requests("PUT").length === 1
        ? firstPut
        : Response.json({ data: { client_id: "public-client", scopes: [SCOPE] } });
    }
    if (path === "/admin/oauth-clients/public-client/scopes") {
      return Response.json({ data: { client_id: "public-client", scopes: [] } });
    }
    if (path === "/admin/oauth-clients/public-client" && init?.method === "PATCH") {
      // Mirrors the server: a secret is minted only when none exists yet.
      const minted = !hasSecret;
      hasSecret = true;
      mints += Number(minted);
      return Response.json({
        data: minted
          ? { client_id: "public-client", client_secret: "secret-once" }
          : { client_id: "public-client" },
      });
    }
    throw new Error(`unexpected admin path: ${path}`);
  });

  await renderUi(createElement(OAuthClientsSection));
  await click(button("编辑"));
  await click(button("展开完整配置"));
  await click(checkbox(CQU_SERVICES[0].label));
  await chooseSelect("客户端类型", "Web 应用 (web)");
  await chooseSelect("令牌端点认证方式", "Basic (client_secret_basic)");
  await click(button("保存"));

  // The secret is already on screen while the first scope PUT is still pending.
  expect(shownSecret()).toBe("secret-once");
  expect(requests("PATCH")).toEqual([{
    path: "/admin/oauth-clients/public-client",
    body: expect.objectContaining({
      token_endpoint_auth_method: "client_secret_basic",
      type: "web",
      scope: `openid profile email ${SCOPE}`,
    }),
  }]);

  releaseFirstPut(Response.json({ detail: "CQU scope 写入失败" }, { status: 500 }));
  await settleUi();

  expect(shownSecret()).toBe("secret-once");
  expect(requests("PUT")).toEqual([{ path: "/admin/oauth-clients/public-client/scopes", body: { scopes: [SCOPE] } }]);
  expect(document.body.textContent).toContain("CQU scope 写入失败");

  await click(button("我已保存"));
  expect(shownSecret()).toBeNull();
  expect(document.body.textContent).toContain("CQU scope 写入失败");

  await setInputValue(element<HTMLInputElement>("#oauth-client-name"), "失败后改名");
  await click(button("重试保存"));
  await settleUi();

  expect(mints).toBe(1);
  expect(requests("PATCH").map(({ body }) => body)).toEqual([
    expect.objectContaining({ token_endpoint_auth_method: "client_secret_basic" }),
    expect.objectContaining({ client_name: "失败后改名", token_endpoint_auth_method: "client_secret_basic" }),
  ]);
  expect(requests("PUT")).toEqual([
    { path: "/admin/oauth-clients/public-client/scopes", body: { scopes: [SCOPE] } },
    { path: "/admin/oauth-clients/public-client/scopes", body: { scopes: [SCOPE] } },
  ]);
  expect(requests("POST")).toEqual([]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.textContent).not.toContain("secret-");
});
