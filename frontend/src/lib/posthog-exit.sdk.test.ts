// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://auth.cqu.moe/"}
import type { PostHog } from "posthog-js";
import { afterEach, expect, it, vi } from "vitest";

let client: PostHog | undefined;

// The SDK captures fetch at import time. Keep the sink stable across clients.
const snapshots: RequestInit[] = [];
const events: RequestInit[] = [];
const beacon = vi.fn(() => false);

afterEach(async () => {
  await client?.shutdown();
  client = undefined;
  snapshots.length = 0;
  events.length = 0;
  beacon.mockClear();
  Reflect.deleteProperty(navigator, "sendBeacon");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function setup({ nativeGzip = true } = {}) {
  vi.resetModules();
  vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc-local-test");
  vi.stubEnv("VITE_POSTHOG_ALLOW_NON_PRODUCTION", "true");
  vi.stubEnv("VITE_POSTHOG_HOST", "https://telemetry.invalid");
  // Keep SDK instanceof checks in the same realm as Node's Response streams.
  const nativeBytes = new TextEncoder().encode("");
  vi.stubGlobal("ArrayBuffer", nativeBytes.buffer.constructor);
  vi.stubGlobal("Uint8Array", nativeBytes.constructor);
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: beacon });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("https://telemetry.invalid/s/")) {
      snapshots.push(init);
      return Response.json({}, { status: 503 });
    }
    if (url.startsWith("https://telemetry.invalid/e/")) {
      events.push(init);
      return Response.json({ status: 1 });
    }
    return Response.json({ supportedCompression: ["gzip-js"] });
  });

  const { initPostHog, posthog } = await import("./posthog");
  // Use the same endpoint and queue key as the lazy-loaded recorder.
  function snapshot(bytes: number) {
    posthog.capture("$snapshot", {
      $snapshot_bytes: bytes,
      $snapshot_data: [{ type: 2, data: "x".repeat(bytes) }],
      $session_id: "session",
      $window_id: "window",
    }, { _batchKey: "recordings", _url: "https://telemetry.invalid/s/", _noTruncate: true });
  }

  // Test our feature check at init without changing the cached SDK import.
  if (!nativeGzip) vi.stubGlobal("CompressionStream", undefined);
  client = posthog;
  expect(initPostHog()).toBe(true);
  return { posthog, snapshot };
}

it("sends large replay chunks early and starts final small requests before the page closes", async () => {
  const { posthog, snapshot } = await setup();
  const failed = vi.fn();
  posthog.set_config({ on_request_error: failed });
  snapshot(128 * 1024);
  snapshot(128 * 1024);
  expect(snapshots).toHaveLength(0);
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(2));
  expect(snapshots).toHaveLength(2);

  // A short visit may only produce a final snapshot as the document closes.
  window.dispatchEvent(new Event("beforeunload"));
  posthog.captureException(new Error("private message"));
  expect(events).toHaveLength(1);
  expect(events[0]?.keepalive).toBe(true);
  snapshot(50 * 1024);
  expect(snapshots).toHaveLength(3);
  expect(snapshots[2]?.keepalive).toBe(true);
  window.dispatchEvent(new Event("pagehide"));
  expect(snapshots).toHaveLength(3);

  // The recorder can also flush after the SDK's own pagehide listener.
  snapshot(128 * 1024);
  expect(snapshots).toHaveLength(3);
  await vi.waitFor(() => expect(snapshots).toHaveLength(4));
  expect(beacon).not.toHaveBeenCalled();
  for (const request of snapshots) expect(request.body).toBeInstanceOf(ArrayBuffer);
});

it("keeps replay working without native gzip and avoids synchronous gzip fallback", async () => {
  const { snapshot } = await setup({ nativeGzip: false });

  snapshot(128 * 1024);
  window.dispatchEvent(new Event("pagehide"));
  snapshot(1024);

  expect(beacon).not.toHaveBeenCalled();
  expect(snapshots).toHaveLength(2);
  expect(snapshots[1]?.keepalive).toBe(true);
  for (const request of snapshots) {
    expect(JSON.parse(String(request.body))).toMatchObject({
      event: "$snapshot", properties: { $session_id: "session", $window_id: "window" },
    });
  }
});
