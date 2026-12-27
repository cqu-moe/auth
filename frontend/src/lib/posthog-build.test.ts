import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it, vi } from "vitest";

it.each([false, true])("builds the shared gzip worker as a chunk with source maps enabled=%s", async maps => {
  // write: false runs chunk ID injection without the upload in writeBundle.
  vi.stubEnv("POSTHOG_CLI_API_KEY", maps ? "dry-run" : "");
  vi.stubEnv("POSTHOG_CLI_PROJECT_ID", "662666");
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
    const workers = output.output.filter(file => /^assets\/posthog-gzip\.worker-[\w-]+\.js$/.test(file.fileName));
    expect(workers).toHaveLength(1);
    const [worker] = workers;
    if (worker.type !== "chunk") throw new Error("PostHog only uploads and removes maps for chunks");
    expect(output.output.some(file => file.type === "chunk" && file.referencedFiles.includes(worker.fileName))).toBe(true);
    expect(worker.code.includes("//# chunkId=")).toBe(maps);
    if (maps) expect(worker.map?.sources).toContainEqual(expect.stringMatching(/\/posthog-gzip\.worker\.ts$/));
    expect(output.output.some(file => file.fileName === worker.fileName + ".map")).toBe(maps);
  } finally {
    vi.unstubAllEnvs();
  }
}, 20_000);
