// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://auth.cqu.moe/"}
import { expect, it, vi } from "vitest";

it("sends replay chunks during the visit and never recompresses the backlog on pagehide", async () => {
  vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc-local-test");
  vi.stubEnv("VITE_POSTHOG_ALLOW_NON_PRODUCTION", "true");
  vi.stubEnv("VITE_POSTHOG_HOST", "https://telemetry.invalid");
  // Keep SDK instanceof checks in the same realm as Node's Response streams.
  const nativeBytes = new TextEncoder().encode("");
  vi.stubGlobal("ArrayBuffer", nativeBytes.buffer.constructor);
  vi.stubGlobal("Uint8Array", nativeBytes.constructor);
  const requests: RequestInit[] = [];
  const beacon = vi.fn(() => false);
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: beacon });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("https://telemetry.invalid/s/")) {
      requests.push(init);
      return Response.json({}, { status: 503 });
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

  try {
    expect(initPostHog()).toBe(true);
    const failed = vi.fn();
    posthog.set_config({ on_request_error: failed });
    snapshot(128 * 1024);
    snapshot(128 * 1024);
    expect(requests).toHaveLength(0);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(2));
    expect(requests).toHaveLength(2);

    // A short visit may only produce a final snapshot as the document closes.
    window.dispatchEvent(new Event("beforeunload"));
    snapshot(32 * 1024);
    expect(requests).toHaveLength(3);
    expect(requests[2]?.keepalive).toBe(true);
    window.dispatchEvent(new Event("pagehide"));
    expect(requests).toHaveLength(3);

    // The recorder can also flush after the SDK's own pagehide listener.
    snapshot(128 * 1024);
    expect(requests).toHaveLength(3);
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    expect(beacon).not.toHaveBeenCalled();
    for (const request of requests) expect(request.body).toBeInstanceOf(ArrayBuffer);
  } finally {
    await posthog.shutdown();
    Reflect.deleteProperty(navigator, "sendBeacon");
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
