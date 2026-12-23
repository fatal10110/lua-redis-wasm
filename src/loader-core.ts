/**
 * @fileoverview Platform-agnostic core of the WASM module loader.
 *
 * Holds everything that does NOT touch a platform builtin: the Emscripten
 * export/import types, the co-located asset URL helpers (browser-safe via
 * `import.meta.url`), and the shared instantiation that injects host callbacks.
 *
 * The platform-specific glue/wasm *loading* lives in `loader.ts` (Node, reads
 * from disk) and `loader.browser.ts` (browser, `fetch`). Conditional `exports`
 * in package.json route consumers to the build that bundles the right one, so a
 * browser bundler never has to resolve a `node:*` builtin.
 *
 * @module loader-core
 */

/**
 * The newest ABI version of a WASM binary this package can talk to. Must match
 * REDIS_LUA_WASM_ABI_VERSION in wasm/include/abi.h (see docs/abi.md, Versioning).
 */
export const SUPPORTED_ABI_VERSION = 6;

/**
 * Type definition for the Emscripten module exports — the functions and memory
 * exported by the WASM module (names prefixed with `_` per Emscripten convention).
 */
export type WasmExports = {
  /** Direct access to WASM linear memory */
  HEAPU8: Uint8Array;

  /**
   * ABI version of the binary (ABI 6). `instantiate()` checks it. Optional:
   * absent from custom binaries built before it existed.
   */
  _abi_version?: () => number;

  /** Initialize the Lua VM. Returns 0 on success. */
  _init: () => number;

  /**
   * Replace the Lua VM with a fresh one (limits and compat flags are kept,
   * props are fetched again). Returns 0 on success, -1 while an eval is
   * active or when the new VM could not be built.
   */
  _reset: () => number;

  /**
   * Close the Lua VM for good (engine disposal). Idempotent. Returns 0, or -1
   * while an eval is active. Optional: absent from custom binaries built
   * before it existed.
   */
  _close_vm?: () => number;

  /**
   * Evaluate a Lua script buffer. The PtrLen result is returned through the
   * struct-return pointer (clang's wasm32 C ABI): the 8-byte `{ptr, len}`
   * reply descriptor is written at `retPtr`.
   * @param retPtr - Pointer to an 8-byte slot receiving the PtrLen result
   * @param ptr - Pointer to script bytes in linear memory
   * @param len - Script byte length
   */
  _eval: (retPtr: number, ptr: number, len: number) => void;

  /**
   * Evaluate a Lua script with KEYS/ARGV injection. The PtrLen result is
   * written at `retPtr`, as for `_eval`.
   * @param retPtr - Pointer to an 8-byte slot receiving the PtrLen result
   * @param scriptPtr - Pointer to script bytes
   * @param scriptLen - Script byte length
   * @param argsPtr - Pointer to encoded ArgArray (KEYS + ARGV)
   * @param argsLen - ArgArray byte length
   * @param keysCount - Number of KEYS entries (rest are ARGV)
   */
  _eval_with_args: (
    retPtr: number,
    scriptPtr: number,
    scriptLen: number,
    argsPtr: number,
    argsLen: number,
    keysCount: number
  ) => void;

  /**
   * Compile a Lua script buffer without running it (ABI 4). The PtrLen result
   * is written at `retPtr`, as for `_eval`: an encoded null when the script
   * compiles, else an error reply. Optional: absent from custom binaries
   * built before it existed.
   * @param retPtr - Pointer to an 8-byte slot receiving the PtrLen result
   * @param ptr - Pointer to script bytes in linear memory
   * @param len - Script byte length
   */
  _compile?: (retPtr: number, ptr: number, len: number) => void;

  /**
   * Flags of a script's shebang line (ABI 5): a SCRIPT_FLAG_* bitmask (0 for a
   * shebang without flags), -1 when the script has no valid shebang line, -2
   * when the heap has no room to parse it. Does not touch the Lua VM.
   * Optional: absent from custom binaries built before it existed.
   * @param ptr - Pointer to script bytes in linear memory
   * @param len - Script byte length
   */
  _script_flags?: (ptr: number, len: number) => number;

  /**
   * Configure runtime limits.
   * @param maxFuel - Instruction budget (0 = keep the current budget,
   *   10,000,000 by default; the fuel limit cannot be disabled)
   * @param maxReplyBytes - Maximum reply size (0 = unlimited)
   * @param maxArgBytes - Maximum argument size (0 = unlimited)
   */
  _set_limits?: (maxFuel: number, maxReplyBytes: number, maxArgBytes: number) => void;

  /**
   * Select the compatibility profile (which Redis/Valkey version's Lua sandbox
   * behavior to emulate). Bitmask: 0x1 keep `print`, 0x2 expose `os`, 0x4
   * `server` alias, 0x8 reseed `math.random` per script (reseedRandom), 0x10
   * Redis 7 error model (tableErrors), 0x20 "Invalid debug level." wording
   * (Redis <= 7.2), 0x40 Valkey wording ("server.log()" / "server.setresp()"
   * arity errors, redis.pcall "Command arguments must be ..."), 0x80 `#!lua` shebang line
   * (shebang), 0x100 Valkey 9.0's shebang rules, 0x200 `%.17g` number
   * arguments, 0x400 shortest number arguments without the integer path (both
   * numberArgFormat; neither bit: Redis 7.2.5+ / Valkey). 0x20/0x40/0x100 are
   * set by the profile only. Call before _init/_reset.
   */
  _set_compat?: (flags: number) => void;

  /**
   * Caller of the redis.call/pcall, or the redisProps host function, currently
   * dispatched to the host: pointer to its NUL-terminated chunk source (0 when
   * unknown) and its line (-1 for a C frame). Only meaningful inside
   * host_redis_call/pcall/prop_call.
   */
  _current_call_source?: () => number;
  _current_call_line?: () => number;

  /**
   * Allocate memory in WASM linear memory.
   * @param size - Number of bytes to allocate
   * @returns Pointer to allocated memory
   */
  _alloc: (size: number) => number;

  /**
   * Free previously allocated memory.
   * @param ptr - Pointer to memory to free
   */
  _free_mem: (ptr: number) => void;
};

/**
 * Type for host-side callback functions imported by WASM (redis.call/pcall/
 * log/setresp/sha1hex/props). Every import returns its PtrLen result through a
 * struct-return pointer passed as the first argument (see docs/abi.md).
 */
export type HostImport = (...args: number[]) => void;

/**
 * Factory function type for Emscripten module instantiation.
 */
export type EmscriptenModuleFactory = (options: {
  locateFile?: (path: string) => string;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    successCallback: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
  ) => WebAssembly.Exports | {};
  [key: string]: unknown;
}) => Promise<WasmExports>;

/**
 * Default location of the WASM binary as a URL href co-located with the bundle
 * (a `file://` URL in Node, the served asset URL in a browser bundle).
 */
export function defaultWasmPath(): string {
  return new URL("./redis_lua.wasm", import.meta.url).href;
}

/**
 * Default location of the Emscripten JS glue module as a URL href co-located
 * with the bundle.
 */
export function defaultModulePath(): string {
  return new URL("./redis_lua.mjs", import.meta.url).href;
}

/**
 * Compiled modules, so that only the first `load()` of a given binary reads
 * and compiles it; every later one only instantiates it (a new instance with
 * its own linear memory). Keyed by the resolved path/URL of the `.wasm` file,
 * or by the identity of the `wasmBytes` object, a typed array or an ArrayBuffer
 * (held weakly: dropping it drops its entry). A file is read once per process, so a binary rebuilt on
 * disk is only picked up by a new process. Failed compilations are not cached.
 */
const compiledByLocation = new Map<string, Promise<WebAssembly.Module>>();
const compiledByBytes = new WeakMap<WasmBytes, Promise<WebAssembly.Module>>();

/** A WASM binary as `options.wasmBytes` accepts it. */
export type WasmBytes = ArrayBufferView | ArrayBuffer;

/**
 * Where the WASM binary comes from: its bytes (`options.wasmBytes`), or the
 * resolved location of the file plus how to read it.
 */
export type WasmSource =
  | WasmBytes
  | { location: string; read: () => Promise<Uint8Array> };

/** Compiles `bytes`, reporting a failure the way instantiation does. */
async function compile(bytes: WasmBytes): Promise<WebAssembly.Module> {
  try {
    // Looked up per call (not captured) so tests can count compilations.
    return await WebAssembly.compile(bytes as BufferSource);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to instantiate redis_lua.wasm: ${detail}`, { cause: err });
  }
}

/** Caches `compiled` under `key` unless it fails. */
function remember<K>(
  cache: { set(key: K, value: Promise<WebAssembly.Module>): unknown; delete(key: K): unknown },
  key: K,
  compiled: Promise<WebAssembly.Module>
): Promise<WebAssembly.Module> {
  cache.set(key, compiled);
  compiled.catch(() => cache.delete(key));
  return compiled;
}

/**
 * Bytes are anything but a location: an ArrayBuffer or any view, including
 * ones from another realm (which `instanceof` / `ArrayBuffer.isView` miss).
 */
function isLocation(
  source: WasmSource
): source is Extract<WasmSource, { location: string }> {
  return typeof (source as { read?: unknown }).read === "function";
}

/** The compiled module for `source`: cached, or read and compiled on first use. */
export function compiledModule(source: WasmSource): Promise<WebAssembly.Module> {
  if (!isLocation(source)) {
    return (
      compiledByBytes.get(source) ?? remember(compiledByBytes, source, compile(source))
    );
  }
  const { location, read } = source;
  return (
    compiledByLocation.get(location) ??
    remember(compiledByLocation, location, read().then(compile))
  );
}

/**
 * The error for a binary with a newer ABI than this package supports, whose
 * replies could be decoded wrongly without notice; undefined when it can be
 * used. An older binary, or one from before `abi_version` existed, is accepted:
 * the engine detects the optional exports it lacks.
 */
function newerAbiError(exports: WebAssembly.Exports): Error | undefined {
  const abiVersion = exports.abi_version;
  if (typeof abiVersion !== "function") {
    return undefined;
  }
  const version: number = abiVersion();
  if (version <= SUPPORTED_ABI_VERSION) {
    return undefined;
  }
  return new Error(
    `redis_lua.wasm has ABI version ${version}, but this version of lua-redis-wasm ` +
      `supports ABI version ${SUPPORTED_ABI_VERSION} or older: upgrade lua-redis-wasm, ` +
      `or use a redis_lua.wasm built from the same release`
  );
}

/**
 * Instantiate an already-loaded Emscripten factory with a compiled WASM module,
 * injecting the host callbacks into the module's imports. Every call creates a
 * new instance with its own linear memory, so engines share no state. Rejects a
 * binary with a newer ABI. Shared by both platform loaders.
 */
export async function instantiate(
  moduleFactory: EmscriptenModuleFactory,
  wasmModule: WebAssembly.Module,
  hostImports: Record<string, HostImport>
): Promise<{ module: WasmExports; exports: WasmExports }> {
  // The Emscripten glue wraps `instantiateWasm` in a promise that only ever
  // resolves (via successCallback) — it has no failure path. If instantiation
  // fails (import mismatch) the factory promise would never settle, so surface
  // the failure through a separate promise and race them.
  let failInstantiation!: (reason: unknown) => void;
  const instantiationFailed = new Promise<never>((_, reject) => {
    failInstantiation = reject;
  });

  const modulePromise = moduleFactory({
    // The custom instantiateWasm below fully drives instantiation, so
    // locateFile is never consulted for the .wasm — pass other files through.
    locateFile: (file) => file,

    // Custom instantiation to inject host imports.
    instantiateWasm(imports, successCallback) {
      // Host callbacks live in `env` (declared with import_module("env") in
      // wasm/include/abi.h). The WASI namespace (fd_write, clock_time_get, ...)
      // is left exactly as the glue provides it.
      const env = (imports.env as Record<string, WebAssembly.ImportValue>) || {};
      imports.env = { ...env, ...hostImports } as WebAssembly.ModuleImports;

      WebAssembly.instantiate(wasmModule, imports)
        .then((instance) => {
          // Asked of the instance, not of the glue: a custom glue module built
          // before `abi_version` existed does not pass it on.
          const abiError = newerAbiError(instance.exports);
          if (abiError) {
            failInstantiation(abiError);
            return;
          }
          successCallback(instance, wasmModule);
        })
        .catch((err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err);
          failInstantiation(
            new Error(`Failed to instantiate redis_lua.wasm: ${detail}`, { cause: err })
          );
        });

      // Return empty object to signal async instantiation.
      return {};
    }
  });

  const module = await Promise.race([modulePromise, instantiationFailed]);
  return { module, exports: module };
}
