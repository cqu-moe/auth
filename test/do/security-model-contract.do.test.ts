import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { createApiFixture, cookieHeader } from "./api-fixture";

const json = { origin: env.BETTER_AUTH_URL, "content-type": "application/json" };

type Problem = {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  message?: string;
};

async function expectProblem(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("application/problem+json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const problem = await response.json() as Problem;
  expect(problem).toMatchObject({ type: "about:blank", status, code });
  expect(problem.title).toBeTruthy();
  expect(typeof problem.detail).toBe("string");
  return problem;
}

it("returns Problem Details with stable codes on new business endpoints", async () => {
  const api = await createApiFixture();
  const invalidEntry = await api.request("/api/v1/auth/entry", {
    method: "POST", headers: json, body: JSON.stringify({ email: "not-an-email" }),
  });
  const entryProblem = await expectProblem(invalidEntry, 400, "INVALID_BODY");
  expect(entryProblem).not.toHaveProperty("message");

  const unknownFlow = await api.request("/api/v1/auth/flows/not-a-live-flow");
  const flowProblem = await expectProblem(unknownFlow, 400, "FLOW_EXPIRED");
  expect(flowProblem.message).toBe(flowProblem.detail);

  const invalidReset = await api.request("/api/v1/auth/password-reset/open", {
    method: "POST", headers: json, body: JSON.stringify({ token: "not-a-live-token" }),
  });
  await expectProblem(invalidReset, 401, "INVALID_TOKEN");

  const unauthenticatedOverview = await api.request("/api/v1/auth/security/overview");
  await expectProblem(unauthenticatedOverview, 401, "UNAUTHORIZED");
});

it("keeps native Better Auth errors and successful envelopes unchanged", async () => {
  const api = await createApiFixture();
  await api.signIn("user");
  const login = await api.request("/api/v1/auth/sign-in/email", {
    method: "POST",
    headers: { ...json, "x-turnstile-token": "native-error-test" },
    body: JSON.stringify({ email: "missing@example.test", password: "invalid-password" }),
  });
  expect(login.status).toBe(401);
  expect(login.headers.get("content-type")).toBe("application/json");
  const payload = await login.json();
  expect(payload).toMatchObject({ code: "INVALID_EMAIL_OR_PASSWORD" });
  expect(payload).not.toHaveProperty("detail");

  const entry = await api.request("/api/v1/auth/entry", {
    method: "POST", headers: json, body: JSON.stringify({ email: "new-business@example.test" }),
  });
  expect(entry.status).toBe(200);
  expect(await entry.json()).toMatchObject({ data: { next: "register" } });
});

it("returns sudo policy errors as Problem Details and preserves cookies", async () => {
  const api = await createApiFixture();
  const headers = await api.signIn("user");
  headers.set("origin", env.BETTER_AUTH_URL);
  headers.set("content-type", "application/json");
  const before = await api.request("/api/v1/auth/security/overview", { headers });
  const problem = await expectProblem(before, 403, "SUDO_REQUIRED");
  expect(problem.message).toBeTruthy();

  const challenged = await api.request("/api/v1/auth/security/challenge", {
    method: "POST", headers, body: JSON.stringify({ purpose: "sudo", password: "local-test-password" }),
  });
  expect(challenged.status).toBe(200);
  const cookies = cookieHeader(challenged.headers);
  if (cookies) headers.set("cookie", [headers.get("cookie"), cookies].filter(Boolean).join("; "));
  const overview = await api.request("/api/v1/auth/security/overview", { headers });
  expect(overview.status).toBe(200);
  expect(overview.headers.get("cache-control")).toBe("no-store");
  expect(await overview.json()).toMatchObject({
    data: { email: expect.stringContaining("fixture-user-"), hasPassword: true },
  });
});

