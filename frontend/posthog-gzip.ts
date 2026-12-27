import MagicString from "magic-string";
import type { Plugin } from "vite";

// posthog-js bundles its own gzip helper in both entry points. There is no
// compressor option. Insert the same fast path before each native gzip call,
// keeping the original implementation (including its error handling) intact.
const bundles = ["posthog-js/dist/module.mjs", "posthog-js/dist/posthog-recorder.js"];
// This is the serialized string length, not the final upload size. Leave
// small payloads on the SDK path so short visits don't wait for a worker.
const workerThreshold = 128 * 1024;
const gzipStart = /try\{const [\w$]+=\(new TextEncoder\)\.encode\(([\w$]+)\),[\w$]+=new globalThis\.CompressionStream\("gzip"\)/g;

export function postHogGzip(): Plugin {
  const seen = new Set<string>();
  return {
    name: "posthog-gzip",
    apply: "build",
    enforce: "pre",
    // Vite normally emits workers as assets. PostHog only tags chunks and
    // uploads and removes their maps, so keep this module in the same build.
    load(id) {
      if (!id.endsWith("/src/lib/posthog-gzip.worker.ts?url")) return;
      const worker = this.emitFile({ type: "chunk", id: id.slice(0, -"?url".length) });
      return `export default import.meta.ROLLUP_FILE_URL_${worker};`;
    },
    transform(code, id) {
      const bundle = bundles.find(file => id.endsWith(`/${file}`));
      if (!bundle) return;
      const sites = [...code.matchAll(gzipStart)];
      if (sites.length !== 1) this.error(`Review the gzip helper in ${bundle} before upgrading PostHog`);
      const [site] = sites;
      const input = site[1];
      const output = new MagicString(code);
      output.prepend('import { gzipInWorker } from "/src/lib/posthog-gzip";\n');
      output.appendLeft(site.index, `if(${input}.length>=${workerThreshold}){const blob=yield gzipInWorker(${input});if(blob)return blob;}`);
      seen.add(bundle);
      return { code: output.toString(), map: output.generateMap({ hires: true }) };
    },
    buildEnd(error) {
      if (!error && seen.size !== bundles.length) this.error("Missing PostHog gzip entry point");
    },
  };
}
