import { PostHog, type CaptureOptions, type EventName, type Properties } from "posthog-js";

// Limit synchronous work using the recorder's size estimate. The SDK checks
// the actual encoded size against its shared keepalive budget.
const MAX_SYNC_SNAPSHOT_BYTES = 64 * 1024;

class AuthPostHog extends PostHog {
  override capture(event: EventName, properties?: Properties | null, options?: CaptureOptions) {
    // Exceptions used to drain with the batch on pagehide. The sanitized
    // payload is bounded, so start its request even during a last-moment error.
    if (event === "$exception") {
      return super.capture(event, properties, { ...options, send_instantly: true });
    }
    if (event !== "$snapshot") return super.capture(event, properties, options);

    // A short visit can end before async gzip finishes its first snapshot.
    // Start the fetch synchronously only for small chunks. Explicit fetch also
    // avoids the SDK's synchronous beacon path for late pagehide snapshots.
    const bytes = properties?.$snapshot_bytes;
    return super.capture(event, properties, {
      ...options,
      transport: "fetch",
      send_instantly: typeof bytes === "number" && bytes > 0 && bytes <= MAX_SYNC_SNAPSHOT_BYTES,
    });
  }
}

export const posthog = new AuthPostHog();
