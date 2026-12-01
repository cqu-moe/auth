import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminErrorMessage, adminFetch } from "./admin";
import { requestAuthentication } from "../recent-authentication";

vi.mock("../recent-authentication", () => ({ requestAuthentication: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => vi.mocked(requestAuthentication).mockReset());

describe("admin v1 transport", () => {
  it("passes the v1 path, method, body and credentials through unchanged", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: { id: "u1", banned: true } }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await adminFetch("/admin/users/u1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ banned: true }),
    });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/v1/admin/users/u1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ banned: true }),
      credentials: "include",
    });
    expect(await response.json()).toEqual({ data: { id: "u1", banned: true } });
  });

  it("returns the raw 204 so callers decide how to read it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await adminFetch("/admin/registration-invitations/ABCD1234", { method: "DELETE" });
    expect(response.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/admin/registration-invitations/ABCD1234",
      expect.objectContaining({ method: "DELETE", credentials: "include" }),
    );
  });

  it("rejects paths outside /admin before sending", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(adminFetch("/cqu/quicklogin")).rejects.toThrow("Admin API path");
    await expect(adminFetch("https://evil.test/admin/users")).rejects.toThrow("Admin API path");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reauthenticates and retries a rejected secret rotation once with the same request", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ code: "RECENT_AUTH_REQUIRED", detail: "请重新验证身份后继续" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ data: { client_id: "c1", client_secret: "once" } }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(requestAuthentication).mockResolvedValue(true);
    const response = await adminFetch("/admin/oauth-clients/c1/secrets", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(requestAuthentication).toHaveBeenCalledExactlyOnceWith("admin");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
    expect(await response.json()).toEqual({ data: { client_id: "c1", client_secret: "once" } });
  });

  it.each([false, true])("does not loop on declined or ineffective reauthentication (verified=%s)", async (verified) => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({
      code: "RECENT_AUTH_REQUIRED", detail: "请重新验证身份后继续",
    }, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(requestAuthentication).mockResolvedValue(verified);
    const response = await adminFetch("/admin/users/u1", { method: "PATCH", body: JSON.stringify({ role: "admin" }) });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "RECENT_AUTH_REQUIRED", detail: "请重新验证身份后继续" });
    expect(fetchMock).toHaveBeenCalledTimes(verified ? 2 : 1);
    expect(requestAuthentication).toHaveBeenCalledTimes(1);
  });

  it("does not retry permission failures or request presence for reads", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ code: "FORBIDDEN", detail: "需要权益写权限" }, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    await adminFetch("/admin/entitlement-default", { method: "PUT", body: JSON.stringify({ preset: null }) });
    await adminFetch("/admin/users");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestAuthentication).not.toHaveBeenCalled();
  });
});

describe("admin error message", () => {
  it("reads the top-level Problem Details detail", async () => {
    const response = Response.json({
      type: "about:blank", title: "Bad Request", status: 400,
      detail: "外部课表权益不能加入预设", code: "MANUAL_ONLY_ENTITLEMENT",
    }, { status: 400 });
    await expect(adminErrorMessage(response, "保存失败，请稍后重试"))
      .resolves.toBe("外部课表权益不能加入预设");
  });

  it("preserves an empty detail string exactly as the old `??` fallback did not replace it", async () => {
    const response = Response.json({ detail: "", code: "INTERNAL_ERROR" }, { status: 500 });
    await expect(adminErrorMessage(response, "保存失败，请稍后重试")).resolves.toBe("");
  });

  it.each([
    { name: "a body without detail", body: { code: "INVALID_NAME" } },
    { name: "a non-string detail", body: { detail: { error: { message: "nested" } } } },
  ])("falls back when $name", async (scenario) => {
    const response = Response.json(scenario.body, { status: 400 });
    await expect(adminErrorMessage(response, "保存失败，请稍后重试"))
      .resolves.toBe("保存失败，请稍后重试");
  });

  it("falls back on a non-JSON body", async () => {
    const response = new Response("<html>Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
    await expect(adminErrorMessage(response, "保存失败，请稍后重试"))
      .resolves.toBe("保存失败，请稍后重试");
  });
});
