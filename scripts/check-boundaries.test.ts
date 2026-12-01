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

const matching = (errors: string[], text: string) => errors.filter(error => error.includes(text));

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

  it("rejects imports between runtime implementations and any non-local shared dependency", () => {
    const result = checkBoundaries(fixture({
      "src/private.ts": 'export * from "../frontend/src/page";',
      "frontend/src/page.ts": 'import type { Data } from "@/private";',
      "shared/value.ts": 'import type { Context } from "hono"; import { Resend } from "resend"; void new Resend(""); export type { Context };',
      "shared/other.ts": 'import { value } from "../src/private"; export { value };',
    }));
    expect(matching(result.errors, "backend import resolves into frontend")).toHaveLength(1);
    expect(matching(result.errors, "frontend import resolves into backend")).toHaveLength(1);
    expect(matching(result.errors, "shared import is not runtime-neutral")).toEqual([
      'shared/other.ts: shared import is not runtime-neutral: ../src/private',
      'shared/value.ts: shared import is not runtime-neutral: hono',
      'shared/value.ts: shared import is not runtime-neutral: resend',
    ]);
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

  it("follows require, no-substitution templates and literal dynamic imports", () => {
    const result = checkBoundaries(fixture({
      "src/a.ts": 'const { b } = require(`./b`); export const a = () => b;\n',
      "src/b.ts": 'export const b = async () => (await import("./c")).c;\n',
      "src/c.ts": 'export const c = require("./a").a;\n',
    }));
    expect(result.imports["src/a.ts"]).toEqual(["src/b.ts"]);
    expect(result.imports["src/b.ts"]).toEqual(["src/c.ts"]);
    expect(result.imports["src/c.ts"]).toEqual(["src/a.ts"]);
    expect(result.errors).toContain("import cycle: src/a.ts -> src/b.ts -> src/c.ts -> src/a.ts");
  });

  it("follows import-equals require and dynamic import with import attributes", () => {
    const result = checkBoundaries(fixture({
      "src/a.ts": 'import alias = require("./b"); export const a = () => alias.b;\n',
      "src/b.ts": 'export const b = async () => (await import("./c", { with: { type: "json" } })).c;\n',
      "src/c.ts": 'import type T = require("./a"); export const c: T = { a: 1 };\n',
    }));
    expect(result.imports["src/a.ts"]).toEqual(["src/b.ts"]);
    expect(result.imports["src/b.ts"]).toEqual(["src/c.ts"]);
    expect(result.imports["src/c.ts"]).toEqual(["src/a.ts"]);
    expect(result.errors).toContain("import cycle: src/a.ts -> src/b.ts -> src/c.ts -> src/a.ts");
  });

  it("rejects computed module paths instead of dropping them from the graph", () => {
    const result = checkBoundaries(fixture({
      "src/a.ts": 'export const load = () => import("./" + name);\n',
      "src/b.ts": 'const name = "./a"; export const b = () => import(name);\n',
      "src/c.ts": 'export const c = () => import(`./a/${name}`);\n',
      "src/d.ts": 'const { a } = require(["./a"].join(""))\n',
      "src/e.ts": 'export const e = () => import("./" + name, { with: { type: "json" } });\n',
      "src/f.ts": 'import alias = require(name); export const f = alias;\n',
      "src/name.ts": "export const name = 'a';\n",
    }));
    expect(matching(result.errors, "module path is not a static string")).toEqual([
      "src/a.ts: module path is not a static string",
      "src/b.ts: module path is not a static string",
      "src/c.ts: module path is not a static string",
      "src/d.ts: module path is not a static string",
      "src/e.ts: module path is not a static string",
      "src/f.ts: module path is not a static string",
    ]);
  });

  it("excludes test files from the graph and rejects production imports that reach them", () => {
    const result = checkBoundaries(fixture({
      "src/a.ts": 'import { helper } from "./a.spec"; export const a = helper;\n',
      "src/a.spec.ts": 'import { a } from "./a"; export const helper = a;\n',
      "src/flow.ts": 'import { tool } from "./test-utils/tool"; export const flow = tool;\n',
      "src/test-utils/tool.ts": "export const tool = 1;\n",
      "src/page.tsx": 'import { fixture } from "../__tests__/fixture"; export const page = fixture;\n',
      "src/__tests__/fixture.ts": "export const fixture = 1;\n",
      "src/free.ts": 'import { a } from "./a.test"; export const free = a;\n',
      "src/a.test.ts": 'import { a } from "./a"; export const a = a;\n',
      "src/nested/__tests__/deep.ts": "export const deep = 1;\n",
      "src/ok.ts": "export const ok = 1;\n",
      "frontend/src/page.ts": 'import { renderUi } from "./ui.testbots"; renderUi();\n',
      "frontend/src/ui.testbots.ts": "export function renderUi() {}\n",
    }));
    expect(Object.keys(result.imports).filter(file => /(?:\.spec\.|\.test\.|\.testbots\.|test-utils|__tests__)/.test(file))).toEqual([]);
    expect(matching(result.errors, "production import reaches a test-only file").sort()).toEqual([
      "frontend/src/page.ts: production import reaches a test-only file: ./ui.testbots",
      "src/a.ts: production import reaches a test-only file: ./a.spec",
      "src/flow.ts: production import reaches a test-only file: ./test-utils/tool",
      "src/free.ts: production import reaches a test-only file: ./a.test",
      "src/page.tsx: production import reaches a test-only file: ../__tests__/fixture",
    ]);
  });

  it.each([
    { directory: "src", extension: ".ts", specifier: "./value.fixtures" },
    { directory: "shared", extension: ".tsx", specifier: "./value.fixtures" },
    { directory: "frontend/src", extension: ".mts", specifier: "./value.fixtures.mts" },
    { directory: "frontend/src", extension: ".cts", specifier: "./value.fixtures.cts" },
  ])("excludes $directory fixtures ($extension) from the production graph", ({ directory, extension, specifier }) => {
    const production = `${directory}/value${extension}`;
    const result = checkBoundaries(fixture({
      [production]: `import { example } from "${specifier}"; export const value = example;\n`,
      [`${directory}/value.fixtures${extension}`]: 'import { value } from "./value"; export const example = value;\n',
    }));
    expect(result.errors).toEqual([
      `${production}: production import reaches a test-only file: ${specifier}`,
    ]);
    expect(result.imports).toEqual({ [production]: [] });
  });

  it("treats the repository-root test directory as test-only", () => {
    const result = checkBoundaries(fixture({
      "src/root.ts": 'import { helper } from "../test/do/helpers"; export const root = helper;\n',
      "shared/root.ts": 'import { helper } from "../test/do/helpers"; export const root = helper;\n',
      "frontend/src/root.tsx": 'import { helper } from "../../test/do/helpers"; export const root = helper;\n',
      "src/production.ts": 'import { production } from "./test/production"; export const value = production;\n',
      "src/test/production.ts": "export const production = 1;\n",
      "test/do/helpers.ts": 'import { root } from "../../src/root"; export const helper = root;\n',
    }));
    expect(result.errors).toEqual([
      "frontend/src/root.tsx: production import reaches a test-only file: ../../test/do/helpers",
      "shared/root.ts: production import reaches a test-only file: ../test/do/helpers",
      "shared/root.ts: shared import is not runtime-neutral: ../test/do/helpers",
      "src/root.ts: production import reaches a test-only file: ../test/do/helpers",
    ]);
    expect(result.imports).toEqual({
      "frontend/src/root.tsx": [],
      "shared/root.ts": [],
      "src/production.ts": ["src/test/production.ts"],
      "src/root.ts": [],
      "src/test/production.ts": [],
    });
  });

  it("treats the repository-root e2e directory as test-only", () => {
    const result = checkBoundaries(fixture({
      "src/worker.ts": 'import type { Runtime } from "../e2e/runtime"; export type Worker = Runtime;\n',
      "frontend/src/page.tsx": 'import { runtime } from "../../e2e/runtime"; export const page = runtime;\n',
      "e2e/runtime.ts": 'export type Runtime = "browser"; export const runtime: Runtime = "browser";\n',
    }));
    expect(result.errors.sort()).toEqual([
      "frontend/src/page.tsx: production import reaches a test-only file: ../../e2e/runtime",
      "src/worker.ts: production import reaches a test-only file: ../e2e/runtime",
    ]);
    expect(result.imports).toEqual({
      "frontend/src/page.tsx": [],
      "src/worker.ts": [],
    });
  });

  it("keeps production modules named fixtures without the .fixtures suffix", () => {
    const result = checkBoundaries(fixture({
      "src/fixtures.ts": "export const fixture = 1;\n",
      "src/value.ts": 'import { fixture } from "./fixtures"; export const value = fixture;\n',
    }));
    expect(result.errors).toEqual([]);
    expect(result.imports).toEqual({
      "src/fixtures.ts": [],
      "src/value.ts": ["src/fixtures.ts"],
    });
  });

  it("keeps test helpers reachable from other test helpers without reporting a production cycle", () => {
    const result = checkBoundaries(fixture({
      "src/a.ts": "export const a = 1;\n",
      "src/a.test.ts": 'import { a } from "./a"; import { helper } from "./test-utils/helper"; void a; void helper;\n',
      "src/test-utils/helper.ts": 'import { a } from "../a.test"; void a; export const helper = 1;\n',
    }));
    expect(result.errors).toEqual([]);
    expect(result.imports["src/a.ts"]).toEqual([]);
  });

  it("includes .mts and .cts modules in the graph", () => {
    const result = checkBoundaries(fixture({
      "src/a.mts": 'import { b } from "./b.cts"; export const a = b;\n',
      "src/b.cts": 'import { c } from "./c"; export const b = c;\n',
      "src/c.ts": 'import { a } from "./a.mts"; export const c = a;\n',
      "src/a.test.mts": 'import { a } from "./a.mts"; export const t = a;\n',
    }));
    expect(result.imports["src/a.mts"]).toEqual(["src/b.cts"]);
    expect(result.imports["src/b.cts"]).toEqual(["src/c.ts"]);
    expect(result.imports["src/a.test.mts"]).toBeUndefined();
    expect(result.errors).toContain("import cycle: src/a.mts -> src/b.cts -> src/c.ts -> src/a.mts");
  });

  it("records local triple-slash path references but not environment type packages", () => {
    const result = checkBoundaries(fixture({
      "frontend/src/vite-env.d.ts": '/// <reference types="vite/client" />\nexport const v = 1;\n',
      "frontend/src/global.d.ts": '/// <reference path="types.ts" />\nexport const g = 1;\n',
      "frontend/src/types.ts": 'import { g } from "./global"; export interface T { g: typeof g }\n',
    }));
    expect(result.imports["frontend/src/vite-env.d.ts"]).toEqual([]);
    expect(result.imports["frontend/src/global.d.ts"]).toEqual(["frontend/src/types.ts"]);
    expect(result.errors).toContain("import cycle: frontend/src/global.d.ts -> frontend/src/types.ts -> frontend/src/global.d.ts");
  });

  it("rejects Vite import.meta.glob as an unresolved dependency but keeps import.meta.env", () => {
    const result = checkBoundaries(fixture({
      "frontend/src/a.ts": 'const mods = import.meta.glob("./b.ts"); export const a = mods;\n',
      "frontend/src/b.ts": "export const b = 1;\n",
      "frontend/src/c.ts": 'const mods = import.meta.globEager("./b.ts"); export const c = mods;\n',
      "frontend/src/d.ts": 'export const url = import.meta.env.VITE_X;\n',
    }));
    expect(matching(result.errors, "import.meta.glob")).toEqual([
      "frontend/src/a.ts: import.meta.glob is not checked; use static imports",
      "frontend/src/c.ts: import.meta.globEager is not checked; use static imports",
    ]);
    expect(result.errors.filter(error => error.includes("import.meta.env"))).toEqual([]);
  });
});
