import { describe, expect, it } from "vitest";
import { admin } from "./admin";

describe("legacy admin router inventory", () => {
  it("only keeps the handlers that /api/v1 adapters forward to", () => {
    const routes = [...new Set(admin.routes
      .filter((route) => route.method !== "ALL")
      .map((route) => `${route.method} ${route.path}`))]
      .sort();

    expect(routes).toEqual([
      "DELETE /oauth-clients/:id",
      "GET /oauth-clients",
      "GET /oauth-clients/:id/scopes",
      "PATCH /oauth-clients/:id",
      "PATCH /users/:id/cqu-binding",
      "POST /oauth-clients",
      "POST /oauth-clients/:id/rotate-secret",
      "PUT /oauth-clients/:id/scopes",
    ]);
  });
});
