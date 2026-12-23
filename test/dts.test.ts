import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";

// Checks the published declarations, a build output (`npm run build:ts`). As in
// browser-bundle.test.ts, CI must have built them, locally the tests are skipped
// without them, and after changing src/ they check a stale file until the next
// build.
const dist = path.resolve(process.cwd(), "dist");
const declarations = path.join(dist, "index.d.ts");
const missing = !fs.existsSync(declarations);
if (missing && process.env.CI) {
  throw new Error(`${declarations} not found: run \`npm run build:ts\` before the tests`);
}
const skip =
  missing && "dist/index.d.ts not built: run `npm run build:ts` (and again after changing src/)";

/** Type-checks `source` as a consumer of the package; returns the error codes. */
function errorCodes(source: string): number[] {
  const consumer = path.join(dist, "__consumer.ts");
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    types: ["node"],
  };
  // The consumer file exists only in memory.
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => file === consumer || fileExists(file);
  host.readFile = (file) => (file === consumer ? source : readFile(file));
  host.getSourceFile = (file, languageVersion, ...rest) =>
    file === consumer
      ? ts.createSourceFile(file, source, languageVersion)
      : getSourceFile(file, languageVersion, ...rest);
  const program = ts.createProgram([consumer], options, host);
  // Of our two files only: checking every lib and @types file takes seconds.
  return [consumer, declarations].flatMap((file) => {
    const sourceFile = program.getSourceFile(file);
    assert.ok(sourceFile, file);
    return [
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile),
    ].map((diagnostic) => diagnostic.code);
  });
}

/** Top-level declarations of dist/index.d.ts by name, and the exported names. */
function parseDeclarations() {
  const file = ts.createSourceFile(
    declarations,
    fs.readFileSync(declarations, "utf8"),
    ts.ScriptTarget.ES2022,
    true
  );
  const declared = new Map<string, ts.Node[]>();
  const add = (name: string, node: ts.Node) =>
    declared.set(name, [...(declared.get(name) ?? []), node]);
  const exported = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) add(name.getText(), statement);
    } else if (ts.isExportDeclaration(statement)) {
      assert.ok(statement.exportClause && ts.isNamedExports(statement.exportClause));
      for (const element of statement.exportClause.elements) exported.add(element.name.text);
    } else {
      const { name } = statement as ts.DeclarationStatement;
      assert.ok(name, statement.getText());
      add(name.getText(), statement);
    }
  }
  return { declared, exported };
}

/** The doc comment right above a declaration, "" without one. */
function docOf(node: ts.Node): string {
  return ts.getJSDocCommentsAndTags(node).at(-1)?.getText() ?? "";
}

test("dts: dist/ has one declaration file and no declaration map", { skip }, () => {
  const files = fs
    .readdirSync(dist, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.d\.[cm]?ts(\.map)?$/.test(file));
  assert.deepEqual(files, ["index.d.ts"]);
});

test("dts: only exported names are declared", { skip }, () => {
  const { declared, exported } = parseDeclarations();
  assert.ok(exported.has("LuaEngine"));
  assert.deepEqual([...declared.keys()].filter((name) => !exported.has(name)), []);
});

test("dts: ReplyValue and the classes have their doc comment", { skip }, () => {
  const { declared } = parseDeclarations();
  for (const [name, text] of [
    ["ReplyValue", /A Redis reply[\s\S]*`bigint` - Integer outside safe range/],
    ["LuaEngine", /Lua script execution engine/],
    ["LuaWasmModule", /Loaded WASM module that can create one engine/],
  ] as const) {
    const [node] = declared.get(name) ?? [];
    assert.ok(node, name);
    assert.match(docOf(node), text, name);
  }
});

test("dts: load() and LuaWasmModule are @deprecated and name LuaEngine", { skip }, () => {
  const { declared } = parseDeclarations();
  for (const name of ["load", "LuaWasmModule"]) {
    const [node] = declared.get(name) ?? [];
    assert.ok(node, name);
    assert.match(docOf(node), /@deprecated[\s\S]*LuaEngine\.create/, name);
  }
  const [engine] = declared.get("LuaEngine") ?? [];
  assert.doesNotMatch(docOf(engine), /@deprecated/);
});

test("dts: the declarations type-check and the constructors cannot be called", { skip }, () => {
  assert.deepEqual(
    errorCodes(`
      import { LuaEngine, load } from "./index.js";
      import type { EngineOptions, LoadOptions, StandaloneOptions } from "./index.js";
      declare const options: EngineOptions;
      const shared: LoadOptions = options;
      const standalone: StandaloneOptions = shared;
      const engines: Promise<LuaEngine>[] = [
        LuaEngine.create(options),
        LuaEngine.createStandalone(standalone),
        load(shared).then((module) => module.create(options.host)),
      ];
    `),
    []
  );
  // 2673: "Constructor of class '...' is private ..."
  assert.deepEqual(
    errorCodes(`
      import { LuaEngine, LuaWasmModule } from "./index.js";
      new LuaEngine();
      new LuaWasmModule();
    `),
    [2673, 2673]
  );
});
