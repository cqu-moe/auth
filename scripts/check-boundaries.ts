import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

type ImportGraph = Record<string, string[]>;

function compilerOptions(configPath: string) {
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  return ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath)).options;
}

function importCycles(graph: ImportGraph): string[] {
  const complete = new Set<string>();
  const path: string[] = [];
  const visiting = new Map<string, number>();
  const errors: string[] = [];
  function visit(file: string) {
    if (complete.has(file)) return;
    const start = visiting.get(file);
    if (start !== undefined) {
      errors.push("import cycle: " + [...path.slice(start), file].join(" -> "));
      return;
    }
    visiting.set(file, path.length);
    path.push(file);
    for (const target of graph[file]) visit(target);
    path.pop();
    visiting.delete(file);
    complete.add(file);
  }
  for (const file of Object.keys(graph)) visit(file);
  return errors;
}

export function checkBoundaries(root: string) {
  const name = (file: string) => relative(root, file).split(sep).join("/");
  const backend = compilerOptions(resolve(root, "tsconfig.json"));
  const frontend = compilerOptions(resolve(root, "frontend/tsconfig.app.json"));
  const files = ["src", "shared", "frontend/src"].flatMap(dir =>
    ts.sys.readDirectory(resolve(root, dir), [".ts", ".tsx"], ["**/*.test.ts", "**/*.test.tsx", "**/test-utils/**"]),
  ).sort();
  const sources = new Set(files);
  const imports: ImportGraph = {};
  const errors: string[] = [];
  for (const file of files) {
    const from = name(file);
    const isFrontend = from.startsWith("frontend/src/");
    const targets = new Set<string>();
    for (const { fileName: specifier } of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      const result = ts.resolveModuleName(specifier, file, isFrontend ? frontend : backend, ts.sys).resolvedModule;
      const local = result && !result.isExternalLibraryImport ? result.resolvedFileName :
        specifier.startsWith(".") ? resolve(dirname(file), specifier) : undefined;
      const to = local && name(local);
      if (isFrontend && (specifier.startsWith("@/") || to?.startsWith("src/"))) {
        errors.push(`${from}: frontend import resolves into backend src: ${specifier}`);
      }
      if (from.startsWith("src/") && to?.startsWith("frontend/")) {
        errors.push(`${from}: backend import resolves into frontend: ${specifier}`);
      }
      if (from.startsWith("shared/") && ((to && !to.startsWith("shared/")) ||
          isBuiltin(specifier) || ["react", "hono", "drizzle-orm", "cloudflare:workers"].includes(specifier.split("/")[0]))) {
        errors.push(`${from}: shared import is not runtime-neutral: ${specifier}`);
      }
      if (local && sources.has(local)) targets.add(name(local));
    }
    imports[from] = [...targets].sort();
  }
  return { imports, errors: [...errors, ...importCycles(imports)] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const { imports, errors } = checkBoundaries(resolve(args.find(arg => arg !== "--graph") ?? process.cwd()));
  if (args.includes("--graph")) console.log(JSON.stringify(imports, null, 2));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else if (!args.includes("--graph")) {
    console.log(`Import boundaries verified (${Object.keys(imports).length} TypeScript modules)`);
  }
}
