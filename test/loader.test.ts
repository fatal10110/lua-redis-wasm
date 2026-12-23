import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { load, LuaEngine } from "../src/index.ts";
import { SUPPORTED_ABI_VERSION } from "../src/loader-core.ts";

async function readWasm(): Promise<Uint8Array> {
  const candidates = [
    path.resolve(process.cwd(), "dist/redis_lua.wasm"),
    path.resolve(process.cwd(), "wasm/build/redis_lua.wasm")
  ];
  for (const candidate of candidates) {
    try {
      return new Uint8Array(await fs.readFile(candidate));
    } catch {
      continue;
    }
  }
  throw new Error(`WASM file not found. Checked: ${candidates.join(", ")}`);
}

/**
 * Fail (instead of hanging the suite) if `promise` does not settle in time —
 * a regression of the "load() never settles" bug must surface as a failure.
 */
async function settleWithin<T>(promise: Promise<T>, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`load() did not settle within ${ms}ms`)),
      ms
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Encode an unsigned LEB128 integer. */
function uleb(value: number): number[] {
  const out: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value !== 0) byte |= 0x80;
    out.push(byte);
  } while (value !== 0);
  return out;
}

function name(str: string): number[] {
  const bytes = [...Buffer.from(str, "utf8")];
  return [...uleb(bytes.length), ...bytes];
}

function section(id: number, content: number[]): number[] {
  return [id, ...uleb(content.length), ...content];
}

/** A valid wasm module whose only import is `module.field: () -> ()`. */
function moduleImporting(module: string, field: string): Uint8Array {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const types = section(1, [0x01, 0x60, 0x00, 0x00]);
  const imports = section(2, [0x01, ...name(module), ...name(field), 0x00, 0x00]);
  return new Uint8Array([...header, ...types, ...imports]);
}

test("load() rejects on truncated wasm bytes instead of hanging", async () => {
  const wasm = await readWasm();
  const truncated = wasm.slice(0, Math.floor(wasm.length / 2));
  await assert.rejects(settleWithin(load({ wasmBytes: truncated })), (err: Error) => {
    assert.match(err.message, /Failed to compile redis_lua\.wasm/);
    assert.ok(err.cause instanceof WebAssembly.CompileError);
    return true;
  });
});

test("load() rejects on non-wasm bytes", async () => {
  const garbage = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03]);
  await assert.rejects(settleWithin(load({ wasmBytes: garbage })), (err: Error) => {
    assert.match(err.message, /Failed to compile redis_lua\.wasm/);
    assert.ok(err.cause instanceof WebAssembly.CompileError);
    return true;
  });
});

test("load() rejects on an unresolvable import instead of hanging", async () => {
  const wasm = moduleImporting("env", "__lua_redis_wasm_missing_import__");
  await assert.rejects(settleWithin(load({ wasmBytes: wasm })), (err: Error) => {
    assert.match(err.message, /Failed to instantiate redis_lua\.wasm/);
    assert.ok(err.cause instanceof WebAssembly.LinkError);
    return true;
  });
});

test("invalid redisProps are rejected before the wasm is compiled or instantiated", async (t) => {
  // A fresh copy of the bytes, so the compiled module cannot be cached yet.
  const wasmBytes = await readWasm();
  const compile = t.mock.method(WebAssembly, "compile");
  const instantiate = t.mock.method(WebAssembly, "instantiate");
  const redisProps = { f: { call: 1 as never } };
  const invalid = (err: unknown) =>
    err instanceof TypeError && err.message === 'redisProps["f"].call must be a function';

  await assert.rejects(settleWithin(load({ wasmBytes, redisProps })), invalid);
  await assert.rejects(settleWithin(LuaEngine.createStandalone({ wasmBytes, redisProps })), invalid);
  assert.equal(compile.mock.callCount(), 0);
  assert.equal(instantiate.mock.callCount(), 0);

  await settleWithin(load({ wasmBytes }));
  assert.equal(compile.mock.callCount(), 1, "the counter must see a real load");
  assert.equal(instantiate.mock.callCount(), 1);
});

test("load() still succeeds with the real wasm bytes", async () => {
  const wasm = await readWasm();
  const module = await settleWithin(load({ wasmBytes: wasm }));
  const engine = module.createStandalone();
  assert.equal(engine.eval("return 6 * 7"), 42);
});

/** Read an unsigned LEB128 integer: its value and the offset after it. */
function readUleb(bytes: Uint8Array, offset: number): [value: number, next: number] {
  let value = 0;
  let shift = 0;
  for (;;) {
    const byte = bytes[offset++];
    value |= (byte & 0x7f) << shift;
    shift += 7;
    if ((byte & 0x80) === 0) return [value >>> 0, offset];
  }
}

/** Offset of the first entry of section `id`, after its entry count. */
function sectionEntries(wasm: Uint8Array, id: number): number {
  let offset = 8; // magic and version
  while (offset < wasm.length) {
    const [size, content] = readUleb(wasm, offset + 1);
    if (wasm[offset] === id) return readUleb(wasm, content)[1];
    offset = content + size;
  }
  throw new Error(`No section ${id} in the wasm binary`);
}

/** Offset of the name of the `abi_version` export. */
function abiVersionExport(wasm: Uint8Array): number {
  const entry = Buffer.from(name("abi_version"));
  const at = Buffer.from(wasm).indexOf(entry, sectionEntries(wasm, 7));
  assert.notEqual(at, -1, "the binary has no abi_version export");
  return at + 1;
}

/** The real binary with an `abi_version` export that returns `version`. */
async function wasmWithAbiVersion(version: number): Promise<Uint8Array> {
  const wasm = await readWasm();
  // The export entry is the name, a kind byte (0: function) and the index.
  const [index] = readUleb(wasm, abiVersionExport(wasm) + "abi_version".length + 1);
  const imported = WebAssembly.Module.imports(
    new WebAssembly.Module(wasm as BufferSource)
  ).filter((entry) => entry.kind === "function").length;
  let body = sectionEntries(wasm, 10);
  for (let i = imported; i < index; i++) {
    const [size, start] = readUleb(wasm, body);
    body = start + size;
  }
  // Size 4, no locals, `i32.const <version>`, `end`.
  assert.deepEqual(
    [...wasm.subarray(body, body + 5)],
    [0x04, 0x00, 0x41, SUPPORTED_ABI_VERSION, 0x0b]
  );
  wasm[body + 3] = version;
  return wasm;
}

/** The real binary as it was before `abi_version` existed: no such export. */
async function wasmWithoutAbiVersion(): Promise<Uint8Array> {
  const wasm = await readWasm();
  wasm.set(Buffer.from("abi_versioX"), abiVersionExport(wasm));
  return wasm;
}

/** What `abi_version` of a binary returns, undefined when it is not exported. */
async function abiVersionOf(wasm: Uint8Array): Promise<unknown> {
  const module = await WebAssembly.compile(wasm as BufferSource);
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {};
  for (const entry of WebAssembly.Module.imports(module)) {
    (imports[entry.module] ??= {})[entry.name] = () => 0;
  }
  const { abi_version: abiVersion } = (await WebAssembly.instantiate(module, imports)).exports;
  return typeof abiVersion === "function" ? abiVersion() : undefined;
}

test("the wasm binary exports the ABI version the package supports", async () => {
  assert.equal(await abiVersionOf(await readWasm()), SUPPORTED_ABI_VERSION);
});

test("a binary with a newer ABI version is rejected, naming both versions", async () => {
  const newer = SUPPORTED_ABI_VERSION + 1;
  const wasmBytes = await wasmWithAbiVersion(newer);
  assert.equal(await abiVersionOf(wasmBytes), newer);
  const expected = {
    name: "Error",
    message:
      `redis_lua.wasm has ABI version ${newer}, but this version of lua-redis-wasm ` +
      `supports ABI version ${SUPPORTED_ABI_VERSION} or older: upgrade lua-redis-wasm, ` +
      `or use a redis_lua.wasm built from the same release`
  };
  await assert.rejects(settleWithin(load({ wasmBytes })), expected);
  await assert.rejects(settleWithin(LuaEngine.createStandalone({ wasmBytes })), expected);
});

test("a newer ABI version is rejected behind a glue module that does not export it", async (t) => {
  // A glue module built before `abi_version` existed ignores the export.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lua-redis-wasm-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const glue = new URL("../wasm/build/redis_lua.mjs", import.meta.url).href;
  const modulePath = path.join(dir, "glue.mjs");
  await fs.writeFile(
    modulePath,
    `import factory from ${JSON.stringify(glue)};
export default async (options) => {
  const module = await factory(options);
  delete module._abi_version;
  return module;
};
`
  );
  const newer = SUPPORTED_ABI_VERSION + 1;
  await assert.rejects(
    settleWithin(load({ modulePath, wasmBytes: await wasmWithAbiVersion(newer) })),
    (err: Error) => err.message.startsWith(`redis_lua.wasm has ABI version ${newer},`)
  );
  const module = await settleWithin(load({ modulePath, wasmBytes: await readWasm() }));
  assert.equal(module.createStandalone().eval("return 6 * 7"), 42);
});

test("a binary with an older ABI version, or without one, still runs scripts", async () => {
  const older = await wasmWithAbiVersion(SUPPORTED_ABI_VERSION - 1);
  assert.equal(await abiVersionOf(older), SUPPORTED_ABI_VERSION - 1);
  const missing = await wasmWithoutAbiVersion();
  assert.equal(await abiVersionOf(missing), undefined);
  for (const wasmBytes of [older, missing]) {
    const engine = await settleWithin(LuaEngine.createStandalone({ wasmBytes }));
    assert.equal(engine.eval("return 6 * 7"), 42);
  }
});
