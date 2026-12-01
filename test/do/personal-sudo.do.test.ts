import { env } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { createApiFixture } from "./api-fixture";

it("requires a session-specific personal sudo for the overview and expires after fifteen minutes of use", async () => {
  const api = await createApiFixture();
  const url = "/api/v1/auth/security";
  expect((await api.request(url + "/overview")).status).toBe(401);
  const headers = await api.signIn("user");
  headers.set("origin", env.BETTER_AUTH_URL);
  headers.set("content-type", "application/json");
  const locked = await api.request(url + "/overview", { headers });
  expect(locked.status).toBe(403);
  expect(await locked.json()).toMatchObject({ code: "SUDO_REQUIRED" });
  const started = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(started);
  try {
    const open = await api.request(url + "/challenge", { method: "POST", headers, body: JSON.stringify({ purpose: "sudo", password: "local-test-password" }) });
    expect(open.status, await open.clone().text()).toBe(200);
    const state = () => api.request(url + "/status?purpose=sudo", { headers }).then(r => r.json());
    expect(await state()).toMatchObject({ verified: true, expiresAt: new Date(started + 900_000).toISOString() });
    clock.mockReturnValue(started + 899_999);
    expect(await (await api.request(url + "/overview", { headers })).json()).toMatchObject({ data: { hasPassword: true, passkeyCount: 0, totpEnabled: false } });
    clock.mockReturnValue(started + 900_000);
    expect((await api.request(url + "/overview", { headers })).status).toBe(403);
  } finally { clock.mockRestore(); }
});
