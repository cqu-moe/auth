import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { staticAssetHeaders } from "../frontend/asset-headers";

it("preserves frame protection on every static path that bypasses the Worker", () => {
  const { config } = ts.parseConfigFileTextToJson("wrangler.jsonc", readFileSync("wrangler.jsonc", "utf8"));
  const paths = config.assets.run_worker_first;
  expect(paths).toEqual(["/*", "!/assets/*", "!/brand/*"]);
  for (const bypass of paths.slice(1)) {
    expect(staticAssetHeaders([])).toContain(
      `${bypass.slice(1)}\n  Content-Security-Policy: frame-ancestors 'none'\n  X-Frame-Options: DENY\n`,
    );
  }
});

it("only marks exact emitted, fingerprinted scripts and styles immutable, never the SPA fallback", () => {
  const headers = staticAssetHeaders([
    "assets/index-Ca4nldM1.js", "assets/Admin-C7oY-trj.css",
    "index.html", "assets/index.js", "assets/latest.css", "assets/index-Ca4nldM1.js.map",
    "brand/logo.svg", "assets/*-Ca4nldM1.js",
  ]);
  const immutable = [...headers.matchAll(/^(\/\S+)\n  Cache-Control: public, max-age=31536000, immutable$/gm)];
  expect(immutable.map(match => match[1])).toEqual(["/assets/index-Ca4nldM1.js", "/assets/Admin-C7oY-trj.css"]);
  expect(headers.match(/Cache-Control:/g)).toHaveLength(2);
});
