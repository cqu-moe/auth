// Snapshot the entry URL before React Router can consume a redirect or change the query.
export const isTestEvent = !import.meta.env.PROD || (typeof window !== "undefined"
  && new URLSearchParams(window.location.search).get("telemetry_test") === "1");

function configuredToken() {
  if (!import.meta.env.PROD && import.meta.env.VITE_POSTHOG_ALLOW_NON_PRODUCTION !== "true") return;
  const token = import.meta.env.VITE_POSTHOG_PROJECT_TOKEN?.trim();
  if (!token && import.meta.env.DEV) {
    console.error("VITE_POSTHOG_PROJECT_TOKEN is not configured; PostHog events will be missed in this development build.");
  }
  return token;
}

export const telemetryToken = configuredToken();
