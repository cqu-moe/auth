import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it, vi } from "vitest";

it("emits the shared gzip worker from the production PostHog entry points", async () => {
  vi.stubEnv("POSTHOG_CLI_API_KEY", "");
  try {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const output = await build({
      root,
      logLevel: "error",
      build: {
        write: false,
        rollupOptions: { input: [
          "posthog-js/dist/module.mjs",
          "posthog-js/dist/posthog-recorder.js",
        ] },
      },
    });
    if (!("output" in output)) throw new Error("Expected a single frontend build");
    const workers = output.output.filter(file => file.fileName.startsWith("assets/posthog-gzip.worker-"));
    expect(workers).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
  }
}, 20_000);
