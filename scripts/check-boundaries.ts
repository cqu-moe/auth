import { readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

type ImportGraph = Record<string, string[]>;

// Files that only support tests. Production code must not import them, and
// they never enter the production graph, so a cycle through a test helper
// cannot hide behind an excluded node.
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_DIRECTORY = /(?:^|\/)(?:test-utils|__tests__|__mocks__)\//;

function compilerOptions(configPath: string) {
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  return ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath)).options;
}

// Only string literals and template literals without substitutions name a
// resolvable module. `undefined` means the path is computed; the caller reports
// it instead of silently dropping a node from the graph.
function staticModuleSpecifier(node: ts.Expression) {
  return ts.isStringLiteralLike(node) ? node.text : undefined;
}

function moduleReferences(source: ts.SourceFile) {
  const references: (string | undefined)[] = [];
  const visit = (node: ts.Node) => {
    let expression: ts.Expression | undefined;
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      expression = node.moduleReference.expression;
    } else if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      expression = node.moduleSpecifier;
    } else if (ts.isCallExpression(node)) {
      // `import(path, { with })` takes a second argument; `require()` takes one.
      // Either way the first argument is the module path.
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) expression = node.arguments[0];
      else if (ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments.length === 1) expression = node.arguments[0];
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      expression = node.argument.literal;
    }
    if (expression) {
      references.push(staticModuleSpecifier(expression));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return references;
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

function isTestFile(name: string) {
  return TEST_FILE.test(name) || TEST_DIRECTORY.test(name);
}

export function checkBoundaries(root: string) {
  const name = (file: string) => relative(root, file).split(sep).join("/");
  const backend = compilerOptions(resolve(root, "tsconfig.json"));
  const frontend = compilerOptions(resolve(root, "frontend/tsconfig.app.json"));
  const files = ["src", "shared", "frontend/src"].flatMap(dir =>
    ts.sys.readDirectory(resolve(root, dir), [".ts", ".tsx"], []).map(name).filter(file => !isTestFile(file)),
  ).sort();
  const sources = new Set(files);
  const imports: ImportGraph = {};
  const errors: string[] = [];
  for (const file of files) {
    const from = file;
    const isFrontend = from.startsWith("frontend/src/");
    const targets = new Set<string>();
    const absolute = resolve(root, file);
    const source = ts.createSourceFile(absolute, readFileSync(absolute, "utf8"), ts.ScriptTarget.Latest, true);
    for (const specifier of moduleReferences(source)) {
      if (specifier === undefined) {
        errors.push(`${from}: module path is not a static string`);
        continue;
      }
      const result = ts.resolveModuleName(specifier, absolute, isFrontend ? frontend : backend, ts.sys).resolvedModule;
      const local = result && !result.isExternalLibraryImport ? name(result.resolvedFileName) :
        specifier.startsWith(".") ? name(resolve(dirname(absolute), specifier)) : undefined;
      if (isFrontend && (specifier.startsWith("@/") || local?.startsWith("src/"))) {
        errors.push(`${from}: frontend import resolves into backend src: ${specifier}`);
      }
      if (from.startsWith("src/") && local?.startsWith("frontend/")) {
        errors.push(`${from}: backend import resolves into frontend: ${specifier}`);
      }
      if (local && isTestFile(local) && !sources.has(local)) {
        errors.push(`${from}: production import reaches a test-only file: ${specifier}`);
      }
      if (from.startsWith("shared/") && ((local && !local.startsWith("shared/")) || !specifier.startsWith("."))) {
        errors.push(`${from}: shared import is not runtime-neutral: ${specifier}`);
      }
      if (local && sources.has(local)) targets.add(local);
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
