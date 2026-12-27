import { telemetryToken } from "./telemetry-config";
import { yieldToBrowser } from "./yield-to-browser";

type Telemetry = typeof import("./posthog");
let ready: Promise<Telemetry | undefined> | undefined;

/** Keep SDK loading and reporting failures off the authentication path. */
export function withTelemetry(report: (sdk: Telemetry) => void | Promise<void>) {
  void ready?.then(sdk => sdk && report(sdk)).catch(() => {});
}

export function telemetryContext() {
  return { timestamp: new Date(), url: window.location.origin + window.location.pathname };
}

export function reportAppError(error: unknown) {
  const { timestamp, url } = telemetryContext();
  withTelemetry(({ posthog }) => {
    posthog.captureException(error, { $current_url: url, __authOccurredAt: timestamp.getTime() });
  });
}

export function startTelemetry() {
  if (ready || !telemetryToken) return;

  // Bound memory use if an error loop starts while the SDK download is stalled.
  let pendingErrors = 0;
  const reportEarly = (error: unknown) => {
    if (pendingErrors >= 10) return;
    pendingErrors++;
    reportAppError(error);
  };
  const onError = (event: ErrorEvent) => reportEarly(event.error);
  const onRejection = (event: PromiseRejectionEvent) => reportEarly(event.reason);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);

  ready = new Promise<void>(resolve => {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(() => resolve(), { timeout: 2000 });
    } else {
      window.setTimeout(resolve, 0);
    }
  }).then(() => import("./posthog"))
    .then(async sdk => {
      await yieldToBrowser();
      return sdk.initPostHog() ? sdk : undefined;
    })
    .catch(() => undefined)
    .finally(() => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    });
}
