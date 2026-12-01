import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app";
import { createHttpFixture } from "../../test-utils/http";

const verifyAuthAccessTokenRequest = vi.hoisted(() => vi.fn());
vi.mock("../../services/auth-access-token", () => ({ verifyAuthAccessTokenRequest }));

describe("service ticket API v1", () => {
  beforeEach(() => verifyAuthAccessTokenRequest.mockReset());

  it.each(["jwxt", "friends"])("issues %s through one bearer verification and one DO call", async (service) => {
    const fixture = createHttpFixture();
    fixture.seedBearerIdentity("ticket-user", "ticket-client");
    try {
      verifyAuthAccessTokenRequest.mockResolvedValue({
        payload: {
          sub: "ticket-user", sid: "session-ticket-user",
          azp: "ticket-client",
          scope: `cqu:ticket:${service}`,
        },
      });
      await fixture.env.DATABASE.prepare(
        "INSERT INTO oauth_client_cqu_scopes (client_id, scope) VALUES (?, ?)"
      ).bind("ticket-client", `cqu:ticket:${service}`).run();
      fixture.doFetch.mockResolvedValue(Response.json({ ticket: "ST-local" }));

      const response = await createApp().request("/api/v1/cqu/service-tickets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer local" },
        body: JSON.stringify({ service }),
      }, fixture.env);

      expect(response.status).toBe(201);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ data: { ticket: "ST-local" } });
      expect(verifyAuthAccessTokenRequest).toHaveBeenCalledTimes(1);
      expect(fixture.doFetch).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { name: "missing token scope", scope: "", granted: ["cqu:ticket:friends"], target: { service: "friends" } },
    { name: "missing client grant", scope: "cqu:ticket:friends", granted: [], target: { service: "friends" } },
    { name: "another service's client grant", scope: "cqu:ticket:friends", granted: ["cqu:ticket:jwxt"], target: { service: "friends" } },
    { name: "friends token used for jwxt", scope: "cqu:ticket:friends", granted: ["cqu:ticket:jwxt"], target: { service: "jwxt" } },
    { name: "friends token used for a URL", scope: "cqu:ticket:friends", granted: ["cqu:ticket:any"], target: { serviceUrl: "https://friends.cqu.edu.cn/mobile/sso" } },
    { name: "friends grant used for a URL", scope: "cqu:ticket:any", granted: ["cqu:ticket:friends"], target: { serviceUrl: "https://friends.cqu.edu.cn/mobile/sso" } },
  ])("rejects $name before minting", async ({ scope, granted, target }) => {
    const fixture = createHttpFixture();
    fixture.seedBearerIdentity("ticket-user", "ticket-client");
    try {
      verifyAuthAccessTokenRequest.mockResolvedValue({
        payload: {
          sub: "ticket-user", sid: "session-ticket-user", azp: "ticket-client", scope,
        },
      });
      for (const grant of granted) {
        await fixture.env.DATABASE.prepare(
          "INSERT INTO oauth_client_cqu_scopes (client_id, scope) VALUES (?, ?)"
        ).bind("ticket-client", grant).run();
      }
      const response = await createApp().request("/api/v1/cqu/service-tickets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer local" },
        body: JSON.stringify(target),
      }, fixture.env);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "FORBIDDEN" });
      expect(fixture.doFetch).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it("rejects GET before routing and ambiguous targets after authentication but before DO work", async () => {
    const fixture = createHttpFixture();
    fixture.seedBearerIdentity("ticket-user", "ticket-client");
    try {
      const app = createApp();
      const get = await app.request("/api/v1/cqu/service-tickets", {}, fixture.env);
      expect(get.status).toBe(405);
      expect(get.headers.get("allow")).toBe("POST, OPTIONS");

      verifyAuthAccessTokenRequest.mockResolvedValue({
        payload: {
          sub: "ticket-user", sid: "session-ticket-user",
          azp: "ticket-client",
          scope: "cqu:ticket:friends",
        },
      });

      const ambiguous = await app.request("/api/v1/cqu/service-tickets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer local" },
        body: JSON.stringify({ service: "friends", serviceUrl: "https://friends.cqu.edu.cn/mobile/sso" }),
      }, fixture.env);
      expect(ambiguous.status).toBe(400);
      expect(await ambiguous.json()).toMatchObject({ code: "INVALID_TARGET" });
      expect(verifyAuthAccessTokenRequest).toHaveBeenCalledTimes(1);
      expect(fixture.doFetch).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { name: "missing target", body: "{}", code: "MISSING_SERVICE", detail: "缺少 service 或 serviceUrl" },
    { name: "empty body", body: "", code: "INVALID_TARGET", detail: "出票目标无效" },
  ])("reports the existing error for a $name", async ({ body, code, detail }) => {
    const fixture = createHttpFixture();
    fixture.seedBearerIdentity("ticket-user", "ticket-client");
    try {
      verifyAuthAccessTokenRequest.mockResolvedValue({
        payload: {
          sub: "ticket-user", sid: "session-ticket-user",
          azp: "ticket-client", scope: "cqu:ticket:jwxt",
        },
      });

      const response = await createApp().request("/api/v1/cqu/service-tickets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer local" },
        body,
      }, fixture.env);

      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        type: "about:blank", title: "Bad Request", status: 400, detail, code,
      });
      expect(fixture.doFetch).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { name: "non-HTTPS URL", serviceUrl: "http://friends.cqu.edu.cn/mobile/sso" },
    { name: "non-CQU host", serviceUrl: "https://example.com/mobile/sso" },
    { name: "userinfo", serviceUrl: "https://user@friends.cqu.edu.cn/mobile/sso" },
    { name: "backslash", serviceUrl: "https://friends.cqu.edu.cn\\@example.com" },
    { name: "non-ASCII", serviceUrl: "https://friends.cqu.edu.cn/移动" },
    { name: "port", serviceUrl: "https://friends.cqu.edu.cn:8443/mobile/sso" },
    { name: "empty label", serviceUrl: "https://..cqu.edu.cn/mobile/sso" },
    { name: "trailing dot", serviceUrl: "https://friends.cqu.edu.cn./mobile/sso" },
  ])("rejects a $name target before scope checks and DO work", async ({ serviceUrl }) => {
    const fixture = createHttpFixture();
    fixture.seedBearerIdentity("ticket-user", "ticket-client");
    try {
      verifyAuthAccessTokenRequest.mockResolvedValue({
        payload: {
          sub: "ticket-user", sid: "session-ticket-user",
          azp: "ticket-client", scope: "cqu:ticket:any",
        },
      });
      await fixture.env.DATABASE.prepare(
        "INSERT INTO oauth_client_cqu_scopes (client_id, scope) VALUES (?, ?)"
      ).bind("ticket-client", "cqu:ticket:any").run();

      const response = await createApp().request("/api/v1/cqu/service-tickets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer local" },
        body: JSON.stringify({ serviceUrl }),
      }, fixture.env);

      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        type: "about:blank", title: "Bad Request", status: 400,
        detail: "非法的 serviceUrl", code: "INVALID_SERVICE_URL",
      });
      expect(fixture.doFetch).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it("forwards only the canonical serviceUrl to the DO", async () => {
    const fixture = createHttpFixture();
    fixture.seedBearerIdentity("ticket-user", "ticket-client");
    try {
      verifyAuthAccessTokenRequest.mockResolvedValue({
        payload: {
          sub: "ticket-user", sid: "session-ticket-user",
          azp: "ticket-client", scope: "cqu:ticket:any",
        },
      });
      await fixture.env.DATABASE.prepare(
        "INSERT INTO oauth_client_cqu_scopes (client_id, scope) VALUES (?, ?)"
      ).bind("ticket-client", "cqu:ticket:any").run();
      fixture.doFetch.mockResolvedValue(Response.json({ ticket: "ST-local" }));

      const response = await createApp().request("/api/v1/cqu/service-tickets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer local" },
        body: JSON.stringify({ serviceUrl: "https://FRIENDS.cqu.edu.cn:443/mobile/sso?from=quicklogin" }),
      }, fixture.env);

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ data: { ticket: "ST-local" } });
      const forwarded = new URL((fixture.doFetch.mock.calls[0][0] as Request).url);
      expect(forwarded.origin).toBe("https://do");
      expect(Object.fromEntries(forwarded.searchParams)).toEqual({
        serviceUrl: "https://friends.cqu.edu.cn/mobile/sso?from=quicklogin",
        clientId: "ticket-client",
        source: "route",
      });
      expect((fixture.doFetch.mock.calls[0][0] as Request).url).not.toContain("FRIENDS");
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { name: "policy error", status: 409, body: { error: "school detail", code: "TGT_EXPIRED" }, code: "TGT_EXPIRED", title: "Conflict" },
    { name: "rate limit", status: 429, body: { error: "school detail", code: "RATE_LIMITED" }, code: "RATE_LIMITED", title: "Too Many Requests" },
    { name: "missing code", status: 500, body: { error: "school detail" }, code: "ST_FAILED", title: "Internal Server Error" },
    { name: "non-JSON response", status: 503, body: undefined, code: "ST_FAILED", title: "Service Unavailable" },
  ])("hides the DO $name detail behind the public ticket error", async ({ status, body, code, title }) => {
    const fixture = createHttpFixture();
    fixture.seedBearerIdentity("ticket-user", "ticket-client");
    try {
      verifyAuthAccessTokenRequest.mockResolvedValue({
        payload: {
          sub: "ticket-user", sid: "session-ticket-user",
          azp: "ticket-client", scope: "cqu:ticket:jwxt",
        },
      });
      await fixture.env.DATABASE.prepare(
        "INSERT INTO oauth_client_cqu_scopes (client_id, scope) VALUES (?, ?)"
      ).bind("ticket-client", "cqu:ticket:jwxt").run();
      fixture.doFetch.mockResolvedValue(
        body === undefined
          ? new Response("upstream detail", { status })
          : Response.json(body, { status })
      );

      const response = await createApp().request("/api/v1/cqu/service-tickets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer local" },
        body: JSON.stringify({ service: "jwxt" }),
      }, fixture.env);

      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        type: "about:blank", title, status, detail: "取票失败", code,
      });
    } finally {
      await fixture.close();
    }
  });
});
