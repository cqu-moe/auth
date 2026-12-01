import { readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

type ImportGraph = Record<string, string[]>;

// Files that only support tests. Production code must not import them, and
// they never enter the production graph, so a cycle through a test helper
// cannot hide behind an excluded node.
const TEST_FILE = /\.(?:test|spec|fixtures)\.[cm]?[jt]sx?$/;
const TEST_DIRECTORY = /(?:^|\/)(?:test-utils|__tests__|__mocks__)\//;
const ROOT_TEST_DIRECTORY = /^test\//;

function compilerOptions(configPath: string) {
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  return ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath)).options;
}

function moduleReferences(source: ts.SourceFile, from: string) {
  const references: (string | undefined)[] = [];
  const errors: string[] = [];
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
      else if (ts.isPropertyAccessExpression(node.expression) && ts.isMetaProperty(node.expression.expression)) {
        // Vite resolves `import.meta.glob` at build time. The checker cannot
        // follow its patterns, so treat it as an unresolved dependency and fail.
        const meta = node.expression.expression;
        if (meta.keywordToken === ts.SyntaxKind.ImportKeyword && ["glob", "globEager"].includes(node.expression.name.text)) {
          errors.push(`${from}: import.meta.${node.expression.name.text} is not checked; use static imports`);
        }
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      expression = node.argument.literal;
    }
    if (expression) {
      // Only string literals and template literals without substitutions name
      // a resolvable module. `undefined` means the path is computed; the caller
      // reports it instead of silently dropping a node from the graph.
      references.push(ts.isStringLiteralLike(expression) ? expression.text : undefined);
    }
    ts.forEachChild(node, visit);
  };
  // `/// <reference path="…" />` names a local source file that participates in
  // the program even without a leading "./". `types` names an environment package.
  for (const directive of source.referencedFiles) {
    const directory = dirname(source.fileName);
    references.push("./" + relative(directory, resolve(directory, directive.fileName)));
  }
  visit(source);
  return { references, errors };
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
  return TEST_FILE.test(name) || TEST_DIRECTORY.test(name) || ROOT_TEST_DIRECTORY.test(name);
}

export function checkBoundaries(root: string) {
  const name = (file: string) => relative(root, file).split(sep).join("/");
  const backend = compilerOptions(resolve(root, "tsconfig.json"));
  const frontend = compilerOptions(resolve(root, "frontend/tsconfig.app.json"));
  const files = ["src", "shared", "frontend/src"].flatMap(dir =>
    ts.sys.readDirectory(resolve(root, dir), [".ts", ".tsx", ".mts", ".cts"], []).map(name).filter(file => !isTestFile(file)),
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
    const { references, errors: sourceErrors } = moduleReferences(source, from);
    errors.push(...sourceErrors);
    for (const specifier of references) {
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
