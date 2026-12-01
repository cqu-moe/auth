import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkBoundaries } from "./check-boundaries";

const fixtures: string[] = [];
afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(resolve(tmpdir(), "auth-boundary-"));
  fixtures.push(root);
  for (const dir of ["src", "shared", "frontend/src"]) mkdirSync(resolve(root, dir), { recursive: true });
  const config = JSON.stringify({ compilerOptions: { moduleResolution: "bundler", paths: { "@/*": ["./src/*"] } } });
  for (const [name, source] of Object.entries({
    "tsconfig.json": config,
    "frontend/tsconfig.app.json": '{"compilerOptions":{"moduleResolution":"bundler"}}',
    ...files,
  })) {
    const file = resolve(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return root;
}

describe("production imports", () => {
  it("accepts both runtimes depending on the same shared module", () => {
    const result = checkBoundaries(fixture({
      "src/index.ts": 'export * from "../shared/value";',
      "frontend/src/page.tsx": 'import type { Value } from "../../shared/value.js";',
      "shared/value.ts": "export type Value = string;",
    }));
    expect(result.errors).toEqual([]);
    expect(result.imports["frontend/src/page.tsx"]).toEqual(["shared/value.ts"]);
  });

  it("rejects imports between runtime implementations and runtime-specific shared dependencies", () => {
    const result = checkBoundaries(fixture({
      "src/private.ts": 'export * from "../frontend/src/page";',
      "frontend/src/page.ts": 'import type { Data } from "@/private";',
      "shared/value.ts": 'import type { Context } from "hono";',
    }));
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.stringContaining("backend import resolves into frontend"),
      expect.stringContaining("frontend import resolves into backend"),
      expect.stringContaining("shared import is not runtime-neutral"),
    ]));
  });

  it("reports the actual cycle through an alias, a re-export and a type import", () => {
    const files = {
      "src/a.ts": 'export * from "./b.js";',
      "src/b.ts": 'export const load = () => import("@/nested");',
      "src/nested/index.ts": 'type A = import("../a").A;',
    };
    expect(checkBoundaries(fixture(files)).errors).toContain(
      "import cycle: src/a.ts -> src/b.ts -> src/nested/index.ts -> src/a.ts",
    );
    expect(checkBoundaries(fixture({ ...files, "src/nested/index.ts": "export type A = string;" })).errors).toEqual([]);
  });
});
