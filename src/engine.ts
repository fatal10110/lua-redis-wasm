/**
 * @fileoverview Main API for executing Redis Lua scripts in WebAssembly.
 *
 * This module provides the primary API for the lua-redis-wasm package:
 * - `LuaEngine` - Executes Lua scripts; created with `LuaEngine.create()` or
 *   `LuaEngine.createStandalone()`
 * - `LuaWasmEngine` - Deprecated alias of `LuaEngine`
 * - `load()` / `LuaWasmModule` - Deprecated two-step way to create one engine
 *
 * ## Architecture
 *
 * Creating an engine is async, running scripts is sync. The compiled WASM
 * module is cached, so every engine after the first only instantiates it:
 *
 * ```
 * ┌─────────────────────────────────────────────────────────────┐
 * │ LuaEngine.create(options) / createStandalone(options)       │
 * │  - Async WASM loading                                       │
 * │  - One WASM instance per engine                             │
 * └─────────────────────┬───────────────────────────────────────┘
 *                       │
 *                       ▼
 * ┌─────────────────────────────────────────────────────────────┐
 * │                      LuaEngine                              │
 * │  - eval(script)                                             │
 * │  - evalWithArgs(script, keys, args)                         │
 * │  - compile(script) (check only, for SCRIPT LOAD)            │
 * │  - scriptFlags(script) (flags of the #!lua line)            │
 * │  - reset() (fresh Lua VM), dispose() (release the instance) │
 * └─────────────────────────────────────────────────────────────┘
 * ```
 *
 * ## Host Callbacks
 *
 * When Lua code calls `redis.call()`, `redis.pcall()`, `redis.log()`, or
 * `redis.sha1hex()`, the WASM module invokes host-provided callbacks:
 *
 * - `host_redis_call` - Handles redis.call() (may throw)
 * - `host_redis_pcall` - Handles redis.pcall() (returns errors)
 * - `host_redis_log` - Handles redis.log() messages
 * - `host_sha1hex` - Computes SHA1 hex digest
 * - `host_redis_prop_call` - Calls a `{ call }` member of redisProps
 *
 * @module engine
 */

import type {
  EngineLimits,
  LoadOptions,
  ReplyValue,
  ReplyError,
  ScriptFlag,
  RedisHost,
  RedisCallHandler,
  RedisLogHandler,
  EngineOptions,
  StandaloneOptions,
  RedisProp,
  RedisProps,
  RedisPropArg,
  RedisPropHandler,
  CompatProfile,
  CompatOverrides,
} from "./types.js";
import {
  decodePropArgs,
  decodeReply,
  encodeArgArray,
  encodeRedisProps,
  ensureBuffer,
  REPLY_SCRIPT_ERROR,
} from "./codec.js";
import {
  COMPAT_PROFILES,
  resolveCompatFlags,
  validateChoice,
  validateCompat,
} from "./compat.js";
import {
  idleHandlers,
  makePropsHandler,
  NULL_PTR_LEN,
  withCallContext,
  writePropImport,
  writeReplyImport,
  writeSha1Import,
  writeStatusImport,
  type MutableHandlers,
} from "./host-imports.js";
import {
  loadModule,
  type HostImport,
  type WasmExports,
  defaultModulePath,
  defaultWasmPath,
} from "./loader.js";
import {
  readBytes,
  alloc,
  allocAndWrite,
  writePtrLen,
  readPtrLen,
  decodeArgs,
  WasmFault,
  type PtrLen,
} from "./helpers.js";
import { buildScriptError } from "./script-error.js";

/**
 * The `LuaEngine` constructor, for `LuaWasmModule` below. The constructor is
 * private so that the published declarations neither offer it nor name the
 * internal types it takes; the class's static block hands it out here.
 */
let newLuaEngine: (
  exports: WasmExports,
  limits: EngineLimits | undefined,
  handlers: MutableHandlers,
) => LuaEngine;

/**
 * Lua script execution engine.
 *
 * This class provides methods to evaluate Lua scripts. Instances are created
 * with `LuaEngine.create()` / `LuaEngine.createStandalone()`.
 *
 * Each engine owns its own WASM instance (and linear memory); the compiled
 * WASM module is shared. Call `dispose()` when done with an engine.
 *
 * ## Evaluating Scripts
 *
 * ```typescript
 * const engine = await LuaEngine.createStandalone();
 *
 * // Simple evaluation
 * engine.eval("return 1 + 1");  // Returns: 2
 *
 * // With KEYS and ARGV
 * engine.evalWithArgs(
 *   "return {KEYS[1], ARGV[1]}",
 *   [Buffer.from("key")],
 *   [Buffer.from("arg")]
 * );
 *
 * engine.dispose();
 * ```
 */
export class LuaEngine {
  /**
   * Set when an exception escaped the WASM module (mid-evaluation, or from
   * `_alloc`). The unwind skipped the C cleanup (Lua call frames, error
   * handlers, the shadow stack, allocator bookkeeping), so the module can no
   * longer be trusted and every later call is refused.
   */
  private fault: unknown = undefined;
  private faulted = false;

  /** Set by dispose(); `instance` and `handlers` are then dropped. */
  private disposed = false;

  /**
   * Evaluations in progress. Non-zero while a script runs, i.e. whenever a
   * host callback of this engine is executing (a nested eval, which the
   * runtime refuses, counts too).
   */
  private activeEvals = 0;

  private instance: WasmExports | null;
  private handlers: MutableHandlers | null;

  static {
    newLuaEngine = (exports, limits, handlers) =>
      new LuaEngine(exports, limits, handlers);
  }

  /** Use `LuaEngine.create()` or `LuaEngine.createStandalone()`. */
  private constructor(
    exports: WasmExports,
    private limits: EngineLimits | undefined,
    handlers: MutableHandlers,
  ) {
    this.instance = exports;
    this.handlers = handlers;
  }

  /**
   * Loads the WASM module and creates an engine with full Redis host
   * integration. The compiled module is cached, so only the first engine of a
   * process that uses a given binary reads and compiles it.
   *
   * @throws RangeError (rejects) for an invalid limit, `profile` or `compat` value
   * @throws Error (rejects) if the WASM binary cannot be loaded, or has a newer ABI
   *   version than this package supports
   * @throws TypeError (rejects) if `host` is missing or a callback is not a function
   *
   * @example
   * ```typescript
   * const engine = await LuaEngine.create({
   *   host: myRedisHost,
   *   limits: { maxFuel: 10_000_000 },
   * });
   * ```
   */
  static async create(options: EngineOptions): Promise<LuaEngine> {
    const module = await load(options);
    // `?.`: untyped callers may pass nothing; create() names the missing host.
    return module.create(options?.host);
  }

  /**
   * Loads the WASM module and creates a standalone engine: `redis.call()` and
   * `redis.pcall()` return errors. Useful for pure Lua computations and tests.
   *
   * @throws RangeError (rejects) for an invalid limit, `profile` or `compat` value
   * @throws Error (rejects) if the WASM binary cannot be loaded, or has a newer ABI
   *   version than this package supports
   *
   * @example
   * ```typescript
   * const engine = await LuaEngine.createStandalone();
   * engine.eval("return math.sqrt(16)");  // 4
   * ```
   */
  static async createStandalone(options: StandaloneOptions = {}): Promise<LuaEngine> {
    const module = await load(options);
    return module.createStandalone();
  }

  /**
   * Returns the default path to the bundled WASM binary.
   */
  static defaultWasmPath(): string {
    return defaultWasmPath();
  }

  /**
   * Returns the default path to the bundled Emscripten JS module.
   */
  static defaultModulePath(): string {
    return defaultModulePath();
  }

  /**
   * Replaces the Lua VM with a fresh one, as if the engine had just been
   * created: whatever earlier scripts left in the VM (e.g. `cjson` settings)
   * is discarded. The limits, compat profile, `redisProps` and host callbacks
   * are kept, and so is the `math.random` generator state (process-wide in
   * Redis too; see docs/compat.md).
   *
   * @throws Error if a script is running (i.e. when called from one of this
   *   engine's host callbacks), after dispose(), or if the engine is unusable
   * @throws Error if the new VM could not be built (out of memory, or the
   *   `redisProps` could not be applied); until a later reset() succeeds,
   *   every eval returns an `ERR Lua VM not initialized` error reply
   */
  reset(): void {
    this.assertUsable();
    this.assertIdle("reset");
    const exports = this.exports;
    const handlers = this.handlers!;
    handlers.propsFault = undefined;
    let rc: number;
    try {
      rc = exports._reset();
    } catch (err) {
      this.markFaulted(err);
      throw err;
    }
    // Written by the props import during _reset (TS keeps the narrowing above).
    const propsFault = handlers.propsFault as MutableHandlers["propsFault"];
    if (propsFault) {
      handlers.propsFault = undefined;
      if (propsFault.error instanceof WasmFault) {
        this.markFaulted(propsFault.error);
      } else {
        // The VM was built without the props; leave none rather than that one.
        exports._close_vm?.();
      }
      throw propsFault.error;
    }
    if (rc !== 0) {
      throw new Error(
        "Failed to reset the Lua VM; every eval returns an error until reset() succeeds",
      );
    }
  }

  /**
   * Releases the engine: closes the Lua VM and drops this engine's references
   * to its WASM instance (with its linear memory) and to the host callbacks,
   * so they can be garbage collected. Afterwards eval, evalWithArgs, compile,
   * scriptFlags and reset throw. Calling it again does nothing.
   *
   * @throws Error if a script is running (i.e. when called from one of this
   *   engine's host callbacks); the engine is left untouched, so dispose it
   *   after the evaluation returns
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.assertIdle("dispose");
    const exports = this.instance;
    // After a fault the module is not trusted: just drop it.
    if (exports && !this.faulted) {
      try {
        exports._close_vm?.();
      } catch {
        // The instance is dropped either way.
      }
    }
    this.disposed = true;
    this.instance = null;
    if (this.handlers) {
      // The WASM imports keep the handlers object; detach the host from it.
      Object.assign(this.handlers, idleHandlers());
      this.handlers = null;
    }
  }

  /**
   * Returns the configured resource limits, if any.
   * @returns EngineLimits object or undefined if no limits configured
   */
  getLimits(): EngineLimits | undefined {
    return this.limits;
  }

  /**
   * Evaluates a Lua script and returns the result.
   *
   * Scripts share one Lua VM but cannot create or change globals; `reset()`
   * replaces the VM. Return values are converted to JavaScript types:
   * - Lua numbers -> JavaScript number or bigint
   * - Lua strings -> Buffer (binary-safe)
   * - Lua tables -> Array
   * - Lua nil -> null
   *
   * @param script - Lua source code as string, Buffer, or Uint8Array
   * @returns The script's return value as a ReplyValue
   * @throws RangeError if the WASM heap cannot hold the script (the engine
   *   stays usable)
   * @throws Error if an exception escaped the WASM module, now or in a
   *   previous call; the engine is then unusable
   * @throws Error if the engine has been disposed
   *
   * @example
   * ```typescript
   * engine.eval("return 1 + 1");           // 2
   * engine.eval("return 'hello'");         // Buffer.from("hello")
   * engine.eval("return {1, 2, 3}");       // [1, 2, 3]
   * engine.eval("return redis.call('PING')"); // {ok: Buffer.from("PONG")}
   * ```
   */
  eval(script: Buffer | Uint8Array | string): ReplyValue {
    this.assertUsable();
    const scriptBuf = ensureBuffer(script, "script");
    const scriptPtr = this.write(scriptBuf);
    try {
      return this.run(scriptBuf, (retPtr) =>
        this.exports._eval(retPtr, scriptPtr, scriptBuf.length),
      );
    } finally {
      this.release(scriptPtr);
    }
  }

  /**
   * Evaluates a Lua script with KEYS and ARGV arrays injected.
   *
   * This matches Redis's EVALSHA/EVAL interface. The KEYS and ARGV
   * globals are populated before script execution and are binary-safe.
   *
   * @param script - Lua source code
   * @param keys - Array of KEYS values (typically key names)
   * @param args - Array of ARGV values (additional arguments)
   * @returns The script's return value as a ReplyValue
   * @throws RangeError if the WASM heap cannot hold the script or KEYS/ARGV
   *   (the engine stays usable)
   * @throws Error if an exception escaped the WASM module, now or in a
   *   previous call; the engine is then unusable
   * @throws Error if the engine has been disposed
   *
   * @example
   * ```typescript
   * engine.evalWithArgs(
   *   "return {KEYS[1], ARGV[1]}",
   *   [Buffer.from("user:1")],
   *   [Buffer.from("active")]
   * );
   * // Returns: [Buffer.from("user:1"), Buffer.from("active")]
   * ```
   */
  evalWithArgs(
    script: Buffer | Uint8Array | string,
    keys: Array<Buffer | Uint8Array | string> = [],
    args: Array<Buffer | Uint8Array | string> = [],
  ): ReplyValue {
    this.assertUsable();
    const scriptBuf = ensureBuffer(script, "script");
    // maxArgBytes is enforced by the WASM runtime (run_script).
    const argBuf = encodeArgArray([...keys, ...args]);

    const scriptPtr = this.write(scriptBuf);
    try {
      const argsPtr = this.write(argBuf);
      try {
        return this.run(scriptBuf, (retPtr) =>
          this.exports._eval_with_args(
            retPtr,
            scriptPtr,
            scriptBuf.length,
            argsPtr,
            argBuf.length,
            keys.length,
          ),
        );
      } finally {
        this.release(argsPtr);
      }
    } finally {
      this.release(scriptPtr);
    }
  }

  /**
   * Compiles a Lua script without running it, as Redis does for `SCRIPT LOAD`:
   * `null` when the script compiles, else the error reply `eval` would give
   * for it, `meta.kind` `"compile"` (see `ReplyErrorMeta`). A host builds
   * Redis's `-ERR Error compiling script (new function): <err>` from it.
   *
   * Nothing runs and the Lua VM is left as it was: no global is set, the
   * script's side effects and `redis.call`s do not happen, and the fuel budget
   * is not charged. It works in standalone engines too. No limit applies to
   * the script's size beyond the WASM heap, as for `eval` (`maxArgBytes`
   * covers KEYS/ARGV only). The engine keeps the compiled form in a bounded
   * cache, so a later `eval` of the same script usually does not parse it again
   * (see "Script cache" in docs/limits.md).
   *
   * Like `eval`, it replies `ERR nested eval is not supported: a script is
   * already running` when called while a script runs (from a host callback),
   * and `ERR Lua VM not initialized` when there is no VM (see `reset()`). A
   * bad `#!lua` shebang line is an error of its own, with Redis's complete
   * message (`ERR Unexpected flag in script shebang: x`). These errors have no
   * `meta`.
   *
   * @param script - Lua source code as string, Buffer, or Uint8Array
   * @returns `null` if the script compiles, else an error reply
   * @throws RangeError if the WASM heap cannot hold the script (the engine
   *   stays usable)
   * @throws Error if an exception escaped the WASM module, now or in a
   *   previous call; the engine is then unusable
   * @throws Error if the engine has been disposed
   * @throws Error if the loaded WASM binary has no `compile` export (a custom
   *   build older than ABI 4)
   *
   * @example
   * ```typescript
   * engine.compile("return 1");  // null
   * engine.compile("return +");
   * // { err: Buffer.from("user_script:1: unexpected symbol near '+'"),
   * //   code: Buffer.from("ERR"), meta: { kind: "compile", line: 1, sha } }
   * ```
   */
  compile(script: Buffer | Uint8Array | string): ReplyError | null {
    this.assertUsable();
    const compileExport = this.exports._compile;
    if (!compileExport) {
      throw new Error(
        "LuaEngine.compile() is not supported by this WASM binary (built before ABI 4)",
      );
    }
    const scriptBuf = ensureBuffer(script, "script");
    const scriptPtr = this.write(scriptBuf);
    try {
      // Only null or an error reply comes back (see compile in abi.h).
      return this.run(scriptBuf, (retPtr) =>
        compileExport(retPtr, scriptPtr, scriptBuf.length),
      ) as ReplyError | null;
    } finally {
      this.release(scriptPtr);
    }
  }

  /**
   * The flags a script declares in its shebang line
   * (`#!lua flags=no-writes,allow-oom`), for the host to enforce as Redis does:
   * the engine runs a script the same way whatever its flags, since only the
   * host knows which commands write or whether it is a cluster.
   *
   * `null` means the script has no shebang, which Redis runs in a backwards
   * compatible mode that differs from `[]`, a shebang without flags. It is also
   * `null` when the shebang is bad (`eval` and `compile` return the error) and
   * when the profile has no shebangs (`redis-6.2`). The rest of the script is
   * not looked at.
   *
   * It does not use the Lua VM, so a host callback may call it.
   *
   * @param script - Lua source code as string, Buffer, or Uint8Array
   * @returns The flags without duplicates, or `null`
   * @throws RangeError if the WASM heap cannot hold the script or its shebang
   *   line (the engine stays usable)
   * @throws Error if the engine is unusable or has been disposed
   * @throws Error if the loaded WASM binary has no `script_flags` export (a
   *   custom build older than ABI 5)
   *
   * @example
   * ```typescript
   * engine.scriptFlags("#!lua flags=no-writes\nreturn 1"); // ["no-writes"]
   * engine.scriptFlags("#!lua\nreturn 1");                 // []
   * engine.scriptFlags("return 1");                        // null
   * ```
   */
  scriptFlags(script: Buffer | Uint8Array | string): ScriptFlag[] | null {
    this.assertUsable();
    const scriptFlagsExport = this.exports._script_flags;
    if (!scriptFlagsExport) {
      throw new Error(
        "LuaEngine.scriptFlags() is not supported by this WASM binary (built before ABI 5)",
      );
    }
    const scriptBuf = ensureBuffer(script, "script");
    const scriptPtr = this.write(scriptBuf);
    let bits: number;
    try {
      bits = scriptFlagsExport(scriptPtr, scriptBuf.length);
    } catch (err) {
      this.markFaulted(err);
      throw err;
    } finally {
      this.release(scriptPtr);
    }
    if (bits === SCRIPT_FLAGS_NO_MEMORY) {
      throw new RangeError("not enough WASM memory to parse the script's shebang line");
    }
    if (bits === SCRIPT_FLAGS_NONE) {
      return null;
    }
    return SCRIPT_FLAGS.filter(([bit]) => bits & bit).map(([, flag]) => flag);
  }

  /**
   * Runs one WASM evaluation export. PtrLen-returning exports take a hidden
   * struct-return pointer as their first argument (clang's wasm32 C ABI), so
   * `invoke` receives an 8-byte scratch slot to pass through.
   *
   * Host imports only throw a WasmFault (see `load()`), so an exception here
   * means the WASM frames were unwound past their C cleanup: the engine is
   * marked unusable before the exception is rethrown.
   *
   * `script` is only read to compute the SHA1 of a script-aborting error.
   * @private
   */
  private run(script: Buffer, invoke: (retPtr: number) => void): ReplyValue {
    const retPtr = this.guardAlloc(() => alloc(this.exports, 8));
    let result: PtrLen;
    try {
      this.activeEvals++;
      try {
        invoke(retPtr);
      } catch (err) {
        this.markFaulted(err);
        throw err;
      } finally {
        this.activeEvals--;
      }
      result = readPtrLen(this.exports.HEAPU8, retPtr);
    } finally {
      this.release(retPtr);
    }
    return this.decodeResult(result, script);
  }

  /**
   * Copies `data` into a fresh WASM allocation.
   * @throws RangeError if the heap cannot hold it (the engine stays usable)
   * @throws WasmFault if `_alloc` threw (the engine becomes unusable)
   * @private
   */
  private write(data: Buffer): number {
    return this.guardAlloc(() => allocAndWrite(this.exports, data));
  }

  /**
   * @private
   */
  private guardAlloc(allocate: () => number): number {
    try {
      return allocate();
    } catch (err) {
      if (err instanceof WasmFault) {
        this.markFaulted(err);
      }
      throw err;
    }
  }

  /**
   * @private
   */
  private markFaulted(err: unknown): void {
    this.faulted = true;
    this.fault = err;
  }

  /**
   * Frees a buffer passed to WASM. After a fault the heap is abandoned along
   * with the VM, so nothing is freed (the allocator state is not trusted).
   * @private
   */
  private release(ptr: number): void {
    if (!this.faulted) {
      this.exports._free_mem(ptr);
    }
  }

  /**
   * The WASM exports. Every public entry point checks assertUsable() first,
   * so this never sees a disposed engine.
   * @private
   */
  private get exports(): WasmExports {
    if (!this.instance) {
      throw new Error(DISPOSED_MESSAGE);
    }
    return this.instance;
  }

  /**
   * @private
   */
  private assertIdle(action: "reset" | "dispose"): void {
    if (this.activeEvals > 0) {
      throw new Error(
        `LuaEngine.${action}() cannot be called while a script is running (from a host callback); call it after the evaluation returns`,
      );
    }
  }

  /**
   * @private
   */
  private assertUsable(): void {
    if (this.disposed) {
      throw new Error(DISPOSED_MESSAGE);
    }
    if (this.faulted) {
      const reason =
        this.fault instanceof Error ? this.fault.message : String(this.fault);
      throw new Error(
        `LuaEngine is unusable: a previous evaluation was aborted by an exception; create a new engine. Cause: ${reason}`,
        { cause: this.fault },
      );
    }
  }

  /**
   * Decodes a PtrLen result from WASM into a ReplyValue. maxReplyBytes is
   * enforced by the WASM runtime while it encodes the reply.
   * @private
   */
  private decodeResult({ ptr, len }: PtrLen, script: Buffer): ReplyValue {
    if (!ptr || !len) {
      return null;
    }

    const buffer = readBytes(this.exports.HEAPU8, ptr, len);
    this.exports._free_mem(ptr);
    const topTag = len > 0 ? buffer.readUInt8(0) : -1;
    const value = decodeReply(buffer).value;

    // Decorate only errors that aborted the script (REPLY_SCRIPT_ERROR): an
    // uncaught Lua runtime error or an error that propagated out of redis.call.
    // Error values the script returns (REPLY_ERROR, e.g. `return redis.pcall`)
    // are passed through untouched, matching Redis.
    if (
      topTag === REPLY_SCRIPT_ERROR &&
      value &&
      typeof value === "object" &&
      "err" in value
    ) {
      return buildScriptError(value, script);
    }

    return value;
  }
}

const DISPOSED_MESSAGE = "LuaEngine has been disposed; create a new engine";

/** Script flags by their bit; must match the SCRIPT_FLAG_* macros in abi.h. */
const SCRIPT_FLAGS: ReadonlyArray<readonly [number, ScriptFlag]> = [
  [0x01, "no-writes"],
  [0x02, "allow-oom"],
  [0x04, "allow-stale"],
  [0x08, "no-cluster"],
  [0x10, "allow-cross-slot-keys"],
];
// The other results of script_flags (SCRIPT_FLAGS_* in abi.h).
const SCRIPT_FLAGS_NONE = -1;
const SCRIPT_FLAGS_NO_MEMORY = -2;

const LIMIT_NAMES = ["maxFuel", "maxReplyBytes", "maxArgBytes"] as const;
const U32_MAX = 0xffff_ffff;

/**
 * Rejects limit values the WASM runtime cannot represent: every limit is a
 * non-negative integer count of instructions or bytes (0 = not set). A
 * fraction is rejected rather than rounded, so a value in (0, 1) can never
 * turn into 0, i.e. no limit (or, for `maxFuel`, the default budget).
 */
function validateLimits(limits: EngineLimits | undefined): void {
  if (!limits) {
    return;
  }
  for (const name of LIMIT_NAMES) {
    const value = limits[name];
    if (value !== undefined && !(Number.isInteger(value) && value >= 0)) {
      throw new RangeError(
        `limits.${name} must be a non-negative integer, got ${String(value)}`,
      );
    }
  }
}

/**
 * Rejects a missing or incomplete host, which would otherwise fail only when a
 * script calls it.
 */
function validateHost(host: RedisHost | undefined): void {
  if (host === null || (typeof host !== "object" && typeof host !== "function")) {
    throw new TypeError(
      "host must be an object with redisCall, redisPcall and log functions, " +
        `got ${host === null ? "null" : typeof host}`,
    );
  }
  for (const name of ["redisCall", "redisPcall", "log", "onSetResp"] as const) {
    const callback: unknown = host[name];
    if (name === "onSetResp" && callback === undefined) {
      continue; // optional
    }
    if (typeof callback !== "function") {
      throw new TypeError(
        `host.${name} must be a function, got ${callback === null ? "null" : typeof callback}`,
      );
    }
  }
}

/**
 * A validated limit as the u32 `set_limits` takes; values beyond u32
 * saturate instead of wrapping.
 */
function toU32Limit(value: number | undefined): number {
  return value === undefined ? 0 : Math.min(value, U32_MAX);
}

/** The `LuaWasmModule` constructor, for `load()` below; see `newLuaEngine`. */
let newLuaWasmModule: (
  exports: WasmExports,
  handlers: MutableHandlers,
  options: LoadOptions,
) => LuaWasmModule;

/**
 * Loaded WASM module that can create one engine.
 *
 * Returned by `load()`. The first `create()` (with a valid host) or
 * `createStandalone()` call uses it up; any later call throws.
 *
 * @deprecated Use `LuaEngine.create()` / `LuaEngine.createStandalone()`, which
 * load the module and create the engine in one step, and
 * `LuaEngine.defaultWasmPath()` / `LuaEngine.defaultModulePath()` for the paths
 * of the bundled files. Will be removed in a future major version.
 *
 * @example
 * ```typescript
 * // Before
 * const module = await load({ limits: { maxFuel: 1_000_000 } });
 * const engine = module.create(myRedisHost);
 * // After
 * const engine = await LuaEngine.create({
 *   host: myRedisHost,
 *   limits: { maxFuel: 1_000_000 },
 * });
 * ```
 */
export class LuaWasmModule {
  /** Dropped once consumed: from then on only the engine holds them. */
  private exports: WasmExports | null;
  private handlers: MutableHandlers | null;

  static {
    newLuaWasmModule = (exports, handlers, options) =>
      new LuaWasmModule(exports, handlers, options);
  }

  /** Use `LuaEngine.create()` or `LuaEngine.createStandalone()`. */
  private constructor(
    exports: WasmExports,
    handlers: MutableHandlers,
    private options: LoadOptions,
  ) {
    this.exports = exports;
    this.handlers = handlers;
  }

  /**
   * Creates an engine with full Redis host integration.
   *
   * This binds the host callbacks to the WASM module. The host provides
   * implementations for `redis.call()`, `redis.pcall()`, and `redis.log()`.
   *
   * This method can only be called once per module instance.
   *
   * @param host - Redis host implementation
   * @returns Configured LuaEngine instance
   * @throws TypeError if `host` is missing or a callback is not a function; the
   *   module stays usable
   * @throws Error if module has already been used
   *
   * @example
   * ```typescript
   * const engine = module.create({
   *   redisCall(args) {
   *     const cmd = args[0].toString().toUpperCase();
   *     if (cmd === "PING") return { ok: Buffer.from("PONG") };
   *     throw new Error("ERR unknown command");
   *   },
   *   redisPcall(args, ctx) {
   *     try { return this.redisCall(args, ctx); }
   *     catch (e) { return { err: Buffer.from(e.message) }; }
   *   },
   *   log(level, msg) { console.log(msg.toString()); }
   * });
   * ```
   */
  create(host: RedisHost): LuaEngine {
    validateHost(host);
    const { exports, handlers } = this.consume();

    this.wireHostCallbacks(exports, handlers, host);
    this.initializeLua(exports, handlers);

    return newLuaEngine(exports, this.options.limits, handlers);
  }

  /**
   * Creates a standalone engine without Redis host integration.
   *
   * In standalone mode, `redis.call()` and `redis.pcall()` return errors.
   * This is useful for running pure Lua computations or testing.
   *
   * This method can only be called once per module instance.
   *
   * @returns Configured LuaEngine instance
   * @throws Error if module has already been used
   *
   * @example
   * ```typescript
   * const engine = module.createStandalone();
   *
   * engine.eval("return math.sqrt(16)");  // Returns: 4
   * engine.eval("redis.call('PING')");    // Returns: {err: "ERR..."}
   * ```
   */
  createStandalone(): LuaEngine {
    const { exports, handlers } = this.consume();

    this.wireStandaloneCallbacks(handlers);
    this.initializeLua(exports, handlers);

    return newLuaEngine(exports, this.options.limits, handlers);
  }

  /**
   * Returns the default path to the bundled WASM binary.
   *
   * @deprecated Use `LuaEngine.defaultWasmPath()`, which returns the same path.
   */
  static defaultWasmPath(): string {
    return defaultWasmPath();
  }

  /**
   * Returns the default path to the bundled Emscripten JS module.
   *
   * @deprecated Use `LuaEngine.defaultModulePath()`, which returns the same path.
   */
  static defaultModulePath(): string {
    return defaultModulePath();
  }

  /**
   * Marks the module used and hands its instance over to the engine being
   * created.
   */
  private consume(): { exports: WasmExports; handlers: MutableHandlers } {
    if (!this.exports || !this.handlers) {
      throw new Error(
        "LuaWasmModule has already been used. Load a new module with load().",
      );
    }
    const taken = { exports: this.exports, handlers: this.handlers };
    this.exports = null;
    this.handlers = null;
    return taken;
  }

  private initializeLua(exports: WasmExports, handlers: MutableHandlers): void {
    const limits = this.options.limits;
    if (exports._set_limits && limits) {
      exports._set_limits(
        toU32Limit(limits.maxFuel),
        toU32Limit(limits.maxReplyBytes),
        toU32Limit(limits.maxArgBytes),
      );
    }

    if (exports._set_compat) {
      exports._set_compat(resolveCompatFlags(this.options.profile, this.options.compat));
    }

    const initResult = exports._init();
    const propsFault = handlers.propsFault;
    if (propsFault) {
      throw propsFault.error;
    }
    if (typeof initResult === "number" && initResult !== 0) {
      throw new Error("Failed to initialize Lua WASM engine");
    }
  }

  private wireHostCallbacks(
    exports: WasmExports,
    handlers: MutableHandlers,
    host: RedisHost,
  ): void {
    // A throw becomes an error reply in the import guard (writeReplyImport).
    const callHandler = (args: Buffer[], isPcall: boolean): ReplyValue =>
      withCallContext(exports, "redis.call", (ctx) =>
        isPcall
          ? host.redisPcall.call(host, args, ctx)
          : host.redisCall.call(host, args, ctx),
      );

    handlers.log = (level: number, message: Buffer): void => {
      host.log(level, message);
    };

    handlers.setresp = (version: number): void => {
      host.onSetResp?.call(host, version as 2 | 3);
    };

    handlers.call = (args: Buffer[]): ReplyValue => callHandler(args, false);
    handlers.pcall = (args: Buffer[]): ReplyValue => callHandler(args, true);
  }

  private wireStandaloneCallbacks(handlers: MutableHandlers): void {
    const notSupported = (action: string): ReplyValue => ({
      err: Buffer.from(`ERR ${action} is not available in standalone mode`, "utf8"),
    });

    handlers.log = (): void => {};
    handlers.call = (): ReplyValue => notSupported("redis.call");
    handlers.pcall = (): ReplyValue => notSupported("redis.pcall");
  }
}

/**
 * Loads the WASM module and returns a `LuaWasmModule`, which can create one
 * engine.
 *
 * @deprecated Use `LuaEngine.create({ ...options, host })` instead of
 * `load(options)` and `module.create(host)`, and
 * `LuaEngine.createStandalone(options)` instead of `load(options)` and
 * `module.createStandalone()`. Will be removed in a future major version.
 *
 * @param options - Optional configuration for paths and limits
 * @returns Promise resolving to a LuaWasmModule
 * @throws RangeError (rejects) for an invalid limit, `profile` or `compat` value
 * @throws Error (rejects) if the WASM binary cannot be loaded, or has a newer ABI
 *   version than this package supports
 */
export async function load(options: LoadOptions = {}): Promise<LuaWasmModule> {
  validateLimits(options.limits);
  validateChoice("profile", options.profile, COMPAT_PROFILES);
  validateCompat(options.compat);
  // Encoded (and so validated) before the WASM binary is loaded, to fail fast.
  const propFunctions: RedisPropHandler[] = [];
  const encodedProps = encodeRedisProps(options.redisProps, propFunctions);

  // Mutable handlers - these will be set by wireHostCallbacks/wireStandaloneCallbacks
  const handlers: MutableHandlers = idleHandlers();

  // Assigned once instantiated; WASM only calls the imports after that.
  let exports: WasmExports;

  // Imports captured by WASM at instantiation. They delegate to the swappable
  // handlers and never throw (see "Host import guards" in host-imports.ts).
  // Every PtrLen-returning import receives the struct-return pointer as its
  // first argument.
  const hostImports: Record<string, HostImport> = {
    host_redis_log: (retPtr: number, level: number, ptr: number, len: number) =>
      writeStatusImport(exports, retPtr, () =>
        handlers.log(level, readBytes(exports.HEAPU8, ptr, len)),
      ),
    host_redis_setresp: (retPtr: number, version: number) =>
      writeStatusImport(exports, retPtr, () => handlers.setresp(version)),
    host_sha1hex: (retPtr: number, ptr: number, len: number) =>
      writeSha1Import(exports, retPtr, ptr, len),
    host_redis_call: (retPtr: number, ptr: number, len: number) =>
      writeReplyImport(exports, retPtr, () =>
        handlers.call(decodeArgs(readBytes(exports.HEAPU8, ptr, len))),
      ),
    host_redis_pcall: (retPtr: number, ptr: number, len: number) =>
      writeReplyImport(exports, retPtr, () =>
        handlers.pcall(decodeArgs(readBytes(exports.HEAPU8, ptr, len))),
      ),
    host_redis_props: (retPtr: number) => {
      try {
        handlers.props(retPtr);
      } catch (error) {
        handlers.propsFault ??= { error };
        writePtrLen(exports.HEAPU8, retPtr, NULL_PTR_LEN);
      }
    },
    host_redis_prop_call: (retPtr: number, id: number, ptr: number, len: number) =>
      writePropImport(exports, retPtr, () =>
        handlers.propCall(id, decodePropArgs(readBytes(exports.HEAPU8, ptr, len))),
      ),
  };

  exports = await loadModule(options, hostImports);

  // Wire the props handlers now that we have real exports.
  // They belong to the module, not the host: a standalone engine has them too.
  handlers.props = makePropsHandler(exports, encodedProps);
  handlers.propCall = (id: number, args: RedisPropArg[]): ReplyValue | void =>
    withCallContext(exports, "redisProps", (ctx) => propFunctions[id](args, ctx));

  return newLuaWasmModule(exports, handlers, options);
}

/**
 * @deprecated Use `LuaEngine.create()` / `LuaEngine.createStandalone()`.
 * `LuaWasmEngine` is now an alias of `LuaEngine` (same statics, instances are
 * `LuaEngine`s) and will be removed in a future major version.
 *
 * @example
 * ```typescript
 * // Before
 * const engine = await LuaWasmEngine.create({ host: myHost });
 * // After
 * const engine = await LuaEngine.create({ host: myHost });
 * ```
 */
export const LuaWasmEngine = LuaEngine;
/**
 * @deprecated Use `LuaEngine`. Will be removed in a future major version.
 */
export type LuaWasmEngine = LuaEngine;

export type {
  EngineOptions,
  ReplyValue,
  RedisCallHandler,
  RedisHost,
  RedisLogHandler,
  StandaloneOptions,
  LoadOptions,
  RedisProp,
  RedisProps,
  RedisPropArg,
  RedisPropHandler,
  CompatProfile,
  CompatOverrides,
};
