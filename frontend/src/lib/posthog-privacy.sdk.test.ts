// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://auth.cqu.moe/"}
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostHog } from "posthog-js/dist/module.no-external";
let PostHogClass: typeof PostHog;
import { sanitizePostHogEvent } from "./posthog";
type EventLike = { event: string; properties: Record<string, unknown> };

type RawEvent = EventLike & {
  uuid?: string;
  timestamp?: unknown;
  $set?: Record<string, unknown>;
  $set_once?: Record<string, unknown>;
};

const token = "phc-real-sdk-public-token";
const rawEvents: RawEvent[] = [];
const sanitizedEvents: RawEvent[] = [];
const requests: Array<{ url: string; body: unknown }> = [];
let client: PostHog | null = null;

beforeEach(async () => {
  vi.resetModules();
  rawEvents.length = 0;
  sanitizedEvents.length = 0;
  requests.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), body: init?.body });
    return Response.json({ status: 1 });
  }));
  PostHogClass = (await import("posthog-js/dist/module.no-external")).PostHog;
});

afterEach(async () => {
  await client?.shutdown();
  client = null;
  vi.unstubAllGlobals();
});

function initClient(): PostHog {
  client = new PostHogClass();
  client.init(token, {
    api_host: "https://p.cqu.moe",
    bootstrap: { distinctID: "central-user-a" },
    persistence: "memory",
    autocapture: false,
    capture_pageview: false,
    capture_pageleave: false,
    capture_performance: false,
    disable_session_recording: true,
    disable_surveys: true,
    disable_product_tours: true,
    disable_web_experiments: true,
    advanced_disable_flags: true,
    request_batching: false,
    disable_compression: true,
    person_profiles: "never",
    api_transport: "fetch",
    ip: false,
    before_send: event => {
      rawEvents.push(event as RawEvent);
      const sanitized = sanitizePostHogEvent(event);
      sanitizedEvents.push(sanitized as RawEvent);
      return sanitized;
    },
  });
  return client;
}

function requestBody(body: unknown): Record<string, unknown> {
  if (body instanceof FormData) throw new Error("Unexpected form-data request");
  return JSON.parse(String(body)) as Record<string, unknown>;
}

describe("real posthog-js event sanitization", () => {
  it("serializes the original route and time for errors and sessions queued before navigation", async () => {
    const instance = initClient();
    const idle = vi.fn();
    const original = location.href;
    const occurredAt = new Date(Date.now() - 1500);
    vi.stubGlobal("requestIdleCallback", idle);
    vi.stubEnv("VITE_POSTHOG_ALLOW_NON_PRODUCTION", "true");
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", token);
    // Use the real SDK client above with a local, uncompressed transport.
    vi.spyOn(instance, "init").mockReturnValue(instance);
    vi.doMock("./posthog-client", () => ({ posthog: instance }));
    try {
      const { startTelemetry, reportAppError, telemetryContext, withTelemetry } = await import("./deferred-telemetry");
      history.replaceState(null, "", "/login?code=private-code#private-fragment");
      startTelemetry();
      vi.setSystemTime(occurredAt);
      reportAppError(new Error("private-message"));
      const ready = telemetryContext();
      withTelemetry(sdk => sdk.capturePostHogSessionReady(ready.timestamp, ready.url));
      vi.useRealTimers();
      history.replaceState(null, "", "/settings");
      idle.mock.calls[0][0]();
      await vi.waitFor(() => {
        const events = requests.filter(r => r.url.includes("/e/") && r.body)
          .flatMap(r => requestBody(r.body).batch as RawEvent[]);
        for (const name of ["$exception", "app_session_ready"]) {
          expect(events.find(e => e.event === name)).toMatchObject({
            timestamp: occurredAt.toISOString(),
            properties: { $current_url: "https://auth.cqu.moe/login" },
          });
        }
        expect(JSON.stringify(events)).not.toMatch(/private-|__authOccurredAt/);
      });
    } finally {
      vi.useRealTimers();
      vi.doUnmock("./posthog-client");
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      history.replaceState(null, "", original);
    }
  });

  it("sends source-map-ready frames and separates operations without sending error text", async () => {
    vi.stubGlobal("_posthogChunkIds", { "Error\n    at https://auth.cqu.moe/assets/index-abc123.js?token=private-token:1:1": "11111111-2222-4333-8444-555555555555" });
    const instance = initClient();
    const error = new TypeError("password=private-password");
    error.stack = "TypeError: password=private-password\n    at saveSettings (https://auth.cqu.moe/assets/index-abc123.js?token=private-token:42:7)\n    at injected (https://school.example/private-student.js:1:1)";
    instance.captureException(error, { operation: "save_settings", error_code: "SAVE_FAILED" });
    instance.captureException(new TypeError("another private message"), { operation: "load_settings", error_code: "LOAD_FAILED" });

    await vi.waitFor(() => expect(sanitizedEvents.filter(event => event.event === "$exception")).toHaveLength(2));
    const exceptions = sanitizedEvents.filter(event => event.event === "$exception");
    expect(exceptions[0]!.properties.$exception_list).toMatchObject([{
      type: "TypeError",
      stacktrace: { type: "raw", frames: [{ filename: "https://auth.cqu.moe/assets/index-abc123.js", function: "saveSettings", lineno: 42, colno: 7, chunk_id: "11111111-2222-4333-8444-555555555555" }] },
    }]);
    expect(exceptions[0]!.properties.$exception_fingerprint).not.toBe(exceptions[1]!.properties.$exception_fingerprint);
    await vi.waitFor(() => expect(requests.some(request => request.body && String(request.body).includes("saveSettings"))).toBe(true));
    const wire = JSON.stringify(requests);
    for (const secret of ["private-password", "private-token", "private-student", "another private message"]) expect(wire).not.toContain(secret);
  });

  it("preserves transport identity while removing SDK top-level person data and unknown properties", async () => {
    const instance = initClient();
    instance.capture("app_session_ready", {
      telemetry_version: 2,
      product: "auth",
      surface: "web",
      operation: "sync",
      outcome: "failure",
      email: "user@example.com",
      cookie: "secret-cookie",
      $current_url: "https://auth.cqu.moe/?token=secret-token",
    }, {
      send_instantly: true,
      $set: { $initial_current_url: "https://auth.cqu.moe/?email=user@example.com" },
      $set_once: { $initial_referring_domain: "sso.cqu.edu.cn" },
    } as never);

    const raw = rawEvents[0]!;
    expect(raw.properties.token).toBe(token);
    expect(raw.properties.distinct_id).toBe("central-user-a");
    expect(raw.$set).toBeDefined();
    expect(raw.$set_once).toBeDefined();

    const sanitized = sanitizedEvents[0]!;
    expect(Object.keys(sanitized).sort()).toEqual(["event", "properties", "timestamp", "uuid"]);
    expect(sanitized.properties.token).toBe(token);
    expect(sanitized.properties.$geoip_disable).toBe(true);
    expect(sanitized.properties.distinct_id).toBe("central-user-a");
    expect(sanitized.properties.$current_url).toBe("https://auth.cqu.moe/");
    expect(sanitized.properties.email).toBeUndefined();
    expect(sanitized.properties.cookie).toBeUndefined();
    expect(sanitized.$set).toBeUndefined();
    expect(sanitized.$set_once).toBeUndefined();
    expect(JSON.stringify(sanitized)).not.toContain("user@example.com");
    expect(JSON.stringify(sanitized)).not.toContain("secret-cookie");
    expect(JSON.stringify(sanitized)).not.toContain("secret-token");

    await vi.waitFor(() => expect(requests.some(request => {
      if (!request.url.includes("/e/") || request.body === undefined) return false;
      const payload = requestBody(request.body) as { batch: Array<{ event: string; properties: Record<string, unknown> }> };
      const event = payload.batch[0]!;
      return event.event === "app_session_ready" &&
        event.properties?.token === token && event.properties?.distinct_id === "central-user-a";
    }), JSON.stringify(requests)).toBe(true));
  });

  it("keeps only minimal identify association fields", () => {
    const instance = initClient();
    instance.capture("$identify", {
      distinct_id: "central-user-a",
      $anon_distinct_id: "installation-a",
      $user_id: "central-user-a",
      email: "user@example.com",
    }, {
      send_instantly: true,
      $set: { email: "user@example.com", name: "Real User" },
      $set_once: { $initial_browser: "Chrome" },
    } as never);

    const sanitized = sanitizedEvents[0]!;
    expect(sanitized.properties).toMatchObject({
      token,
      distinct_id: "central-user-a",
      $anon_distinct_id: "installation-a",
      $user_id: "central-user-a",
    });
    expect(sanitized.properties.email).toBeUndefined();
    expect(sanitized.$set).toBeUndefined();
    expect(sanitized.$set_once).toBeUndefined();
    expect(JSON.stringify(sanitized)).not.toContain("user@example.com");
    expect(JSON.stringify(sanitized)).not.toContain("Real User");
  });

  it("passes recorder-compressed snapshot data through without recursive rewriting", () => {
    const instance = initClient();
    const snapshotData = [{ type: 2, data: "\x1f\x8bopaque-compressed-dom-payload" }];
    instance.capture("$snapshot", {
      $snapshot_data: snapshotData,
      $snapshot_bytes: 43,
      $session_id: "session-a",
      $window_id: "window-a",
      $lib: "web",
      $lib_version: "1.433.5",
      $snapshot_host: "auth.cqu.moe",
      email: "user@example.com",
    }, {
      send_instantly: true,
      _batchKey: "recordings",
      _noTruncate: true,
    } as never);

    const raw = rawEvents[0]!;
    const sanitized = sanitizedEvents[0]!;
    expect(sanitized.properties.$snapshot_data).toBe(raw.properties.$snapshot_data);
    expect(sanitized.properties.$snapshot_data).toBe(snapshotData);
    expect(sanitized.properties.token).toBe(token);
    expect(sanitized.properties.$geoip_disable).toBe(true);
    expect(sanitized.properties.distinct_id).toBe("central-user-a");
    expect(sanitized.properties.$snapshot_bytes).toBe(43);
    expect(sanitized.properties.$session_id).toBe("session-a");
    expect(sanitized.properties.$window_id).toBe("window-a");
    expect(sanitized.properties.$snapshot_host).toBe("auth.cqu.moe");
    expect(sanitized.properties.email).toBeUndefined();
    expect(Object.keys(sanitized).sort()).toEqual(["event", "properties", "timestamp", "uuid"]);
  });
});
