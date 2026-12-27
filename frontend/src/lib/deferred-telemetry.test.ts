// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

const telemetry = vi.hoisted(() => ({
  initPostHog: vi.fn(() => true),
  posthog: { captureException: vi.fn() },
  syncPostHogIdentity: vi.fn(),
  capturePostHogSessionReady: vi.fn(),
}));

vi.mock("./posthog", () => telemetry);

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function setup(token = "test") {
  vi.stubEnv("VITE_POSTHOG_ALLOW_NON_PRODUCTION", "true");
  vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", token);
  const idle = vi.fn();
  vi.stubGlobal("requestIdleCallback", idle);
  const loader = await import("./deferred-telemetry");
  loader.startTelemetry();
  return { ...loader, idle };
}

it("does not schedule analytics in an unconfigured build", async () => {
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  const { idle, withTelemetry } = await setup("");
  withTelemetry(sdk => sdk.capturePostHogSessionReady(new Date(), "/"));
  expect(idle).not.toHaveBeenCalled();
  expect(telemetry.initPostHog).not.toHaveBeenCalled();
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("VITE_POSTHOG_PROJECT_TOKEN"));
});

it("keeps the entry test flag when navigation happens before the SDK import", async () => {
  vi.stubEnv("PROD", true);
  const original = location.href;
  try {
    history.replaceState(null, "", "/login?telemetry_test=1");
    await import("./deferred-telemetry");
    history.replaceState(null, "", "/settings");
    expect((await import("./telemetry-config")).isTestEvent).toBe(true);
  } finally {
    history.replaceState(null, "", original);
  }
});

it("initializes once after idle and preserves the order of early identity and session events", async () => {
  const onYield = vi.fn(async () => {});
  vi.stubGlobal("scheduler", { yield: onYield });
  const { idle, startTelemetry, withTelemetry } = await setup();
  startTelemetry();
  withTelemetry(sdk => sdk.syncPostHogIdentity(undefined, "first"));
  const occurredAt = new Date();
  withTelemetry(sdk => sdk.capturePostHogSessionReady(occurredAt, "/login"));
  withTelemetry(sdk => sdk.syncPostHogIdentity("first", null));
  const error = new Error("early");
  window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: error }));
  const second = new Error("second");
  window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: second }));
  expect(idle).toHaveBeenCalledOnce();
  expect(telemetry.initPostHog).not.toHaveBeenCalled();
  expect(telemetry.syncPostHogIdentity).not.toHaveBeenCalled();
  idle.mock.calls[0][0]();
  await vi.waitFor(() => expect(telemetry.syncPostHogIdentity).toHaveBeenCalledTimes(2));
  expect(telemetry.initPostHog).toHaveBeenCalledOnce();
  expect(onYield).toHaveBeenCalledBefore(telemetry.initPostHog);
  expect(telemetry.syncPostHogIdentity.mock.calls).toEqual([[undefined, "first"], ["first", null]]);
  const [login, logout] = telemetry.syncPostHogIdentity.mock.invocationCallOrder;
  expect(telemetry.capturePostHogSessionReady.mock.invocationCallOrder[0]).toBeGreaterThan(login);
  expect(telemetry.capturePostHogSessionReady.mock.invocationCallOrder[0]).toBeLessThan(logout);
  expect(telemetry.capturePostHogSessionReady).toHaveBeenCalledWith(occurredAt, "/login");
  const context = expect.objectContaining({ $current_url: location.origin + location.pathname, __authOccurredAt: expect.any(Number) });
  expect(telemetry.posthog.captureException).toHaveBeenCalledWith(error, context);
  expect(telemetry.posthog.captureException).toHaveBeenCalledWith(second, context);
  window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: error }));
  await Promise.resolve();
  expect(telemetry.posthog.captureException).toHaveBeenCalledTimes(2);
});

it("keeps the app independent of SDK failure without requestIdleCallback", async () => {
  vi.stubEnv("VITE_POSTHOG_ALLOW_NON_PRODUCTION", "true");
  vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "test");
  vi.stubGlobal("requestIdleCallback", undefined);
  telemetry.initPostHog.mockImplementationOnce(() => { throw new Error("offline"); });
  const { startTelemetry, withTelemetry } = await import("./deferred-telemetry");
  startTelemetry();
  withTelemetry(sdk => sdk.capturePostHogSessionReady(new Date(), "/"));
  await vi.waitFor(() => expect(telemetry.initPostHog).toHaveBeenCalledOnce());
  expect(telemetry.capturePostHogSessionReady).not.toHaveBeenCalled();
});
