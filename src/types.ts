/**
 * @fileoverview Type definitions for the Redis Lua WASM engine.
 *
 * This module defines the core types used throughout the package:
 * - Reply types that match Redis protocol responses
 * - Host interface for implementing redis.call/pcall/log
 * - Configuration options for the engine
 *
 * @module types
 */

/**
 * Redis-compatible reply value type.
 *
 * This type represents all possible return values from Lua scripts and
 * Redis commands, matching the Redis protocol:
 *
 * - `null` - Lua nil / Redis null bulk reply
 * - `number` - Integer within JavaScript safe integer range
 * - `bigint` - Integer outside safe range (uses BigInt)
 * - `boolean` - RESP3 boolean reply
 * - `Buffer` - Bulk string (binary-safe bytes)
 * - `{ ok: Buffer }` - Status reply (Redis +OK style)
 * - `{ err: Buffer; code?: Buffer }` - Error reply (Redis -ERR style). `err` is
 *   the message; `code` is the optional leading error code (e.g. `WRONGTYPE`).
 *   On decode the code is split out of the wire payload; on encode it is
 *   prepended back. When `code` is omitted the message is used verbatim. A
 *   script-aborting string error always has `code` `ERR` and its whole message
 *   as `err`, a leading `ERR` included (`error('ERR x', 0)` → `err` `ERR x`),
 *   as Redis sends `-ERR <message>`. In the
 *   Redis 7 error model (`compat.tableErrors`) a table error's `err` is split
 *   like an error reply, with no `code` when it has none
 *   (`error({err='boom'})`, which Redis 7 sends as `-boom`); in the Redis 6.2
 *   model every script error has `code` `ERR`, and one for a table is Redis
 *   6.2's error handler failing on it (see `ReplyErrorMeta.source`).
 * - `{ double: number }` - RESP3 double reply
 * - `{ big_number: Buffer }` - RESP3 big number reply
 * - `{ verbatim_string: { format: Buffer; string: Buffer } }` - RESP3 verbatim string
 * - `{ map: [ReplyValue, ReplyValue][] }` - RESP3 map reply
 * - `{ set: ReplyValue[] }` - RESP3 set reply
 * - `ReplyValue[]` - Array of nested values
 *
 * @example
 * ```typescript
 * // Integer reply
 * const count: ReplyValue = 42;
 *
 * // Bulk string reply
 * const data: ReplyValue = Buffer.from("hello");
 *
 * // Status reply
 * const ok: ReplyValue = { ok: Buffer.from("OK") };
 *
 * // Error reply
 * const err: ReplyValue = { err: Buffer.from("ERR unknown command") };
 *
 * // Array reply
 * const arr: ReplyValue = [1, Buffer.from("a"), null];
 * ```
 */
/**
 * Machine-readable detail attached to every script-aborting error reply. The
 * engine composes NO user-facing prose; it classifies the error and lets the
 * host pick the wording (which for these is Redis-version-specific).
 *
 * - `line` (1-based, in the script unless `source` is present) and `sha` (the
 *   script's SHA1, already computed by the engine) are always present.
 * - `source` is the Lua chunk `line` is in, present only when that is not the
 *   script (`@user_script`). The one value is `@err_handler_def`, in the Redis
 *   6.2 error model (`redis-6.2`, or `compat.tableErrors: false`): Redis 6.2's
 *   error handler fails on an error value that is not a string or number
 *   (`error()`, `error({err='x'})`), and `err` and `line` are that failure's.
 *   Redis 6.2 sends every script error as `-ERR Error running script (call to
 *   f_<sha>): <source>:<line>: <err>`.
 * - `kind: "compile"` marks a script that failed to compile (a syntax error, or
 *   running out of memory while loading it), so none of it ran; `compile()`
 *   returns the same reply. Unlike the engine kinds below, `err` keeps Lua's
 *   message (`user_script:1: unexpected symbol near '+'`, code `ERR`, no
 *   `name`): Redis (6.2 to 8.x, Valkey) sends it as `-ERR Error compiling
 *   script (new function): <err>`, with no `script: <sha>, on
 *   @user_script:<line>.` suffix. The engine sets it where the load fails,
 *   never from the text: a runtime `error("user_script:1: ...", 0)` has none.
 * - Any other `kind`, and `name`, are present only for errors the engine
 *   itself raises while the script runs (the globals protection, a bad
 *   redis.call argument), which the engine flags itself: error text from a
 *   script or a host command never gets a `kind`, except a string equal to the
 *   exact message of an engine error raised earlier in the same eval, which
 *   cannot be told apart from rethrowing it (see `SCRIPT_ERROR_ENGINE` in
 *   docs/abi.md). `kind` is an opaque machine tag the host maps to wording;
 *   `name` is the variable involved, raw (it may contain CR/LF or NUL bytes).
 *   The reply's `err` carries the bare `kind`. A script that catches the error
 *   sees Redis's message, not the kind; rethrown unchanged (`error(e, 0)`, or
 *   the error table itself with its `err` untouched) it keeps its `kind`,
 *   while `error(e)` raises a new, position-prefixed error with none. Known
 *   kinds (besides `compile`, described above):
 *   - `global-read`: read of a nonexistent global. Redis (6.2 to 8.x):
 *     "Script attempted to access nonexistent global variable '<name>'".
 *   - `command-arg-type`: a redis.call argument was not a string or number
 *     (no `name`). Redis 7.0+: "Lua redis lib command arguments must be strings
 *     or integers" (Redis 6.2: "Lua redis() command arguments ...", Valkey
 *     8.0+: "Command arguments ..."). redis.pcall does not raise it: like
 *     Redis, it returns the error table, worded by the engine.
 *
 * Note: writing a global has no kind. It is blocked by Lua's native readonly
 * flag (as in real Redis), so the VM itself raises "Attempt to modify a readonly
 * table"; that message passes through in `err` untouched.
 */
export type ReplyErrorMeta = {
  kind?: string;
  name?: string;
  source?: string;
  line: number;
  sha: string;
};

/**
 * An error reply: `err` is the message and `code` its leading error code, if
 * any (the wire form is `-<code> <err>`). `meta` is set only on the errors that
 * aborted a script (see `ReplyErrorMeta`). `LuaEngine.compile()` returns one of
 * these, or `null`.
 */
export type ReplyError = { err: Buffer; code?: Buffer; meta?: ReplyErrorMeta };

/**
 * A Redis reply, as the host's callbacks return it and `eval` returns it.
 *
 * A `number` or `bigint` is an integer reply, so it must be an integer in the
 * signed 64-bit range. Return any other number (`1.5`, `NaN`, `Infinity`, `1e300`)
 * as a `Buffer` with its text, like Redis's `INCRBYFLOAT`, or as `{ double }`.
 * Anything else is a malformed reply and fails the command.
 */
export type ReplyValue =
  | null
  | number
  | bigint
  | boolean
  | Buffer
  | { ok: Buffer }
  | ReplyError
  | { double: number }
  | { big_number: Buffer }
  | { verbatim_string: { format: Buffer; string: Buffer } }
  | { map: [ReplyValue, ReplyValue][] }
  | { set: ReplyValue[] }
  | ReplyValue[];

/**
 * Handler function for redis.call() invocations from Lua.
 *
 * This function is called when Lua code executes `redis.call(...)`.
 * Arguments arrive as an array of Buffers (binary-safe).
 *
 * To signal an error, throw an Error - it will be converted to an
 * error reply and returned to Lua.
 *
 * @param args - Command arguments as binary-safe Buffers.
 *               First element is the command name (e.g., "GET", "SET").
 * @param ctx - Call-site context (e.g. the calling script line). Always
 *              supplied by the engine; optional so handlers can call each other.
 * @returns Redis-compatible reply value
 * @throws Error to return an error reply to Lua
 *
 * @example
 * ```typescript
 * const handler: RedisCallHandler = (args) => {
 *   const cmd = args[0].toString().toUpperCase();
 *   if (cmd === "PING") return { ok: Buffer.from("PONG") };
 *   if (cmd === "GET") return Buffer.from("value");
 *   throw new Error("ERR unknown command");
 * };
 * ```
 */
export type RedisCallHandler = (args: Buffer[], ctx?: RedisCallContext) => ReplyValue;

/**
 * Call-site context passed to {@link RedisCallHandler}: the caller of
 * `redis.call`/`redis.pcall` (stack level 1, as Redis 6.2's `luaPushError`
 * sees it). Lets a host build Redis 6.2's `<source>: <line>: ` prefix for
 * pcall errors, which it returns as an error table rather than raising.
 */
export type RedisCallContext = {
  /**
   * Chunk source of the caller, raw bytes: `"@user_script"` for the script
   * itself, the chunk string/name for `loadstring` code, `"=[C]"` when called
   * from a C function (e.g. `pcall(redis.pcall, ...)`). Empty when unknown, in
   * which case Redis omits the prefix. Copied lazily from WASM memory on first
   * access, so read it inside the handler: a first read after the handler has
   * returned throws.
   */
  readonly source: Buffer;
  /** Line of the call within `source`; -1 for a C caller, 0 when unknown. */
  line: number;
};

/**
 * Handler function for redis.log() invocations from Lua.
 *
 * This function is called when Lua code executes `redis.log(level, message)`.
 * The message is binary-safe but typically contains UTF-8 text.
 *
 * Redis log levels:
 * - 0 = LOG_DEBUG
 * - 1 = LOG_VERBOSE
 * - 2 = LOG_NOTICE
 * - 3 = LOG_WARNING
 *
 * @param level - Numeric Redis log level
 * @param message - Log message as binary-safe Buffer
 *
 * @example
 * ```typescript
 * const handler: RedisLogHandler = (level, message) => {
 *   const levels = ["DEBUG", "VERBOSE", "NOTICE", "WARNING"];
 *   console.log(`[${levels[level]}] ${message.toString()}`);
 * };
 * ```
 */
export type RedisLogHandler = (level: number, message: Buffer) => void;

/**
 * Host interface that must be implemented to handle Redis commands.
 *
 * This interface defines the callbacks that the Lua runtime uses to
 * interact with the host environment. All three methods must be provided:
 * creating an engine with an incomplete host throws a `TypeError`. The callbacks
 * are synchronous; a Promise is a malformed reply.
 *
 * @example
 * ```typescript
 * const host: RedisHost = {
 *   redisCall(args) {
 *     // Handle redis.call() - may throw on error
 *     const cmd = args[0].toString().toUpperCase();
 *     if (cmd === "PING") return { ok: Buffer.from("PONG") };
 *     throw new Error("ERR unknown command");
 *   },
 *   redisPcall(args, ctx) {
 *     // Handle redis.pcall() - return error instead of throwing
 *     try {
 *       return this.redisCall(args, ctx);
 *     } catch (err) {
 *       return { err: Buffer.from(err.message) };
 *     }
 *   },
 *   log(level, message) {
 *     console.log(`[${level}] ${message.toString()}`);
 *   }
 * };
 * ```
 */
export type RedisHost = {
  /**
   * Handler for redis.call() - throws on error. A throw, or a malformed
   * ReplyValue, is raised in the script as a Lua error carrying its message.
   */
  redisCall: RedisCallHandler;

  /**
   * Handler for redis.pcall() - returns error reply instead of throwing. A
   * throw, or a malformed ReplyValue, is returned to the script as an error
   * reply carrying its message.
   */
  redisPcall: RedisCallHandler;

  /**
   * Handler for redis.log() messages. A throw is raised in the script as a Lua
   * error carrying its message.
   */
  log: RedisLogHandler;

  /**
   * Optional: notified when the script calls `redis.setresp(n)`. The WASM
   * encoder still flips its own RESP mode; this hook lets the host match the
   * reply shapes it returns from `redisCall`/`redisPcall` to the new protocol.
   * A throw rejects the switch and is raised in the script as a Lua error.
   *
   * Every script starts in RESP2, so it is also called with `2` when an eval
   * starts after a script that left RESP3. A throw from that call is ignored:
   * the eval runs, in RESP2.
   */
  onSetResp?: (version: 2 | 3) => void;
};

/**
 * One Lua argument of a {@link RedisPropHandler}, with its Lua type: `nil` is
 * `null`, a string is a `Buffer` (raw bytes), a boolean or a number is itself.
 * Any other value has no JavaScript form, only its type name.
 */
export type RedisPropArg =
  | null
  | boolean
  | number
  | Buffer
  | { type: "table" | "function" | "thread" | "userdata" };

/**
 * Host function behind a `redis.*` member (`{ call }` in {@link RedisProps}).
 * Runs synchronously, inside the running script.
 *
 * The result is converted like a `redis.call` reply (so `null` is `false`, or
 * `nil` after `redis.setresp(3)`); `undefined` returns no value at all. A
 * returned `{ err }`, a throw or a malformed reply is raised in the script like
 * an error of a built-in `redis.*` function: in the Redis 7 error model as an
 * `{err=...}` table, with the `ERR` code added when the message has none, and
 * with `redis-6.2` as the message itself.
 *
 * @param args - All arguments of the Lua call, `null` for each `nil`
 * @param ctx - The caller, as for {@link RedisCallHandler}
 */
export type RedisPropHandler = (
  args: RedisPropArg[],
  ctx: RedisCallContext,
) => ReplyValue | void;

/**
 * A single host-injected `redis.*` property.
 *
 * - `{ value }`  -> `redis[name] = value` (a plain field).
 * - `{ returns }` -> `redis[name] = function(...) return <returns> end`. The stub
 *   ignores all arguments. `returns: null` makes it return nothing (a noop, e.g.
 *   `set_repl`).
 * - `{ call }` -> `redis[name]` calls the host function with the Lua arguments and
 *   returns its result, for a member that checks its arguments or depends on what
 *   the script did.
 */
export type RedisProp =
  | { value: string | number | boolean }
  | { returns: string | number | boolean | null }
  | { call: RedisPropHandler };

/**
 * Map of `redis.*` member name -> prop. Injected onto the `redis` table at engine
 * init, before globals protection locks it. The package ships none of these by
 * default (blank slate); the host supplies what it needs.
 */
export type RedisProps = Record<string, RedisProp>;

/**
 * Resource limits for the Lua engine.
 *
 * These limits protect against runaway scripts and resource exhaustion.
 * All limits are optional and enforced by the WASM runtime. An unset (or 0)
 * `maxReplyBytes` / `maxArgBytes` is not enforced; an unset (or 0) `maxFuel`
 * means the default budget of 10,000,000 instructions (the fuel limit cannot
 * be disabled). Values must be non-negative integers (`load()`
 * throws a RangeError for negative, fractional, non-finite or non-numeric
 * values); values above 2^32 - 1 are capped to it.
 *
 * @example
 * ```typescript
 * const limits: EngineLimits = {
 *   maxFuel: 10_000_000,              // ~10M instructions
 *   maxReplyBytes: 2 * 1024 * 1024,   // 2 MB replies
 *   maxArgBytes: 1 * 1024 * 1024      // 1 MB of KEYS + ARGV
 * };
 * ```
 */
export type EngineLimits = {
  /**
   * Maximum instruction count (fuel) for script execution. Unset or 0 means
   * the default of 10,000,000 instructions.
   */
  maxFuel?: number;

  /**
   * Maximum size in bytes of the encoded script reply (see docs/abi.md). The
   * limit is checked while the reply is encoded, so an oversized reply fails
   * with `ERR reply exceeds configured limit` as soon as it crosses it. Error
   * replies for script errors are not limited.
   */
  maxReplyBytes?: number;

  /**
   * Maximum size in bytes of the encoded KEYS + ARGV array passed to
   * `evalWithArgs` (4 bytes of count, plus 4 bytes of length and the data of
   * each entry). A larger one fails with `ERR KEYS/ARGV exceeds configured
   * limit` without running the script.
   */
  maxArgBytes?: number;
};

/**
 * Named Redis/Valkey compatibility profile. Selects which of the Lua behaviors
 * that differ across versions (see {@link CompatOverrides}) are emulated.
 * Aliases collapse to identical behavior (redis-7.4 == redis-8.0). redis-7.0
 * differs from redis-7.2 only in {@link CompatOverrides.numberArgFormat}; redis-7.2
 * is 7.2.5+ (for 7.2.0-7.2.4, override that key with `"shortest-no-int"`).
 * valkey-9.0 differs from valkey-8.0 only in how it reads a `#!lua` shebang line.
 * Use {@link CompatOverrides} to tweak a single flag.
 * The profile also selects the version's `redis.log` error wording, which has
 * no override. An unknown profile makes `load()` throw a `RangeError`.
 */
export type CompatProfile =
  | "redis-6.2"
  | "redis-7.0"
  | "redis-7.2"
  | "redis-7.4"
  | "redis-8.0"
  | "valkey-8.0"
  | "valkey-9.0";

/**
 * How `redis.call` / `redis.pcall` turn a Lua number argument into the bytes the
 * host gets:
 *
 * - `"%.17g"`: C's `%.17g`, as Redis 6.2 and 7.0 (`0.1` -> `0.10000000000000001`,
 *   `2^62` -> `4.6116860184273879e+18`);
 * - `"shortest-no-int"`: the shortest form that reads back as the same number,
 *   as Redis 7.2.0-7.2.4 (`0.1` -> `0.1`, `1e15` -> `1e+15`);
 * - `"shortest"`: the same, but integral values up to 2^62 in magnitude are plain
 *   integers, as Redis 7.2.5+ and Valkey (`1e15` -> `1000000000000000`).
 */
export type NumberArgFormat = "%.17g" | "shortest-no-int" | "shortest";

/**
 * Fine-grained overrides for the compatibility profile, merged over the
 * selected {@link CompatProfile} (or the default). These are the Lua behaviors
 * that differ across Redis 6.2-8.x and Valkey. A key that is `undefined` is not
 * overridden; any other value of the wrong type makes `load()` throw a
 * `RangeError`.
 */
export type CompatOverrides = {
  /** Keep the Lua `print` global. Only Redis 6.2 did. Default: false. */
  print?: boolean;
  /** Expose the (sandboxed) `os` library. Redis 7.4+ / Valkey 8.0+. Default: true. */
  os?: boolean;
  /** Expose `server` as an alias of `redis`. Valkey 8.0+ only. Default: true. */
  serverAlias?: boolean;
  /**
   * Reseed `math.random` with 0 before every script, so each script sees the
   * same sequence. Only Redis 6.2 did; Redis 7.0+ and Valkey keep one sequence
   * running across scripts (per engine here, per server process there), and
   * `math.randomseed` changes it for the scripts that follow. Default: false.
   */
  reseedRandom?: boolean;
  /**
   * Redis 7 error model: `redis.call` and the other `redis.*` functions raise
   * errors as `{err=...}` tables, and the global `pcall` returns the `err`
   * string of a caught error table (`xpcall` handlers see the table). Also
   * `redis.error_reply` derives the error code (`'foo'` -> `ERR foo`) and the
   * `redis.log` argument errors carry the `ERR` code. Off, as in Redis 6.2,
   * errors are plain strings, `redis.error_reply` returns its argument
   * unchanged, and an uncaught error value that is not a string or number is
   * reported as the error handler's own failure (`ReplyErrorMeta.source`).
   * Redis 7.0+ / Valkey. Default: true.
   */
  tableErrors?: boolean;
  /**
   * Accept a `#!lua flags=...` shebang line as the first line of a script (see
   * `LuaEngine.scriptFlags`). Off, such a line is a syntax error, as in Redis
   * 6.2. Redis 7.0+ / Valkey. Default: true.
   */
  shebang?: boolean;
  /**
   * Format of number arguments to `redis.call` / `redis.pcall`, see
   * {@link NumberArgFormat}. An unknown value makes `load()` throw a
   * `RangeError`. Default: `"%.17g"` with the `redis-6.2` and `redis-7.0`
   * profiles, `"shortest"` otherwise.
   */
  numberArgFormat?: NumberArgFormat;
};

/**
 * A flag a script declares in its shebang line (`#!lua flags=no-writes`). The
 * engine reports flags and enforces none, see `LuaEngine.scriptFlags`.
 */
export type ScriptFlag =
  | "no-writes"
  | "allow-oom"
  | "allow-stale"
  | "no-cluster"
  | "allow-cross-slot-keys";

/**
 * Configuration options for `LuaEngine.create` (an engine with host integration).
 *
 * @example
 * ```typescript
 * const options: EngineOptions = {
 *   host: {
 *     redisCall(args) { ... },
 *     redisPcall(args) { ... },
 *     log(level, msg) { ... }
 *   },
 *   limits: { maxFuel: 10_000_000 }
 * };
 *
 * const engine = await LuaEngine.create(options);
 * ```
 */
export type EngineOptions = {
  /** Required host interface for redis.call/pcall/log. */
  host: RedisHost;

  /**
   * Optional location of the WASM binary file: a filesystem path or `file://`
   * URL in Node, a URL in the browser. Uses the bundled file if not provided.
   * The file is read and compiled once per process; later loads reuse it.
   */
  wasmPath?: string;

  /**
   * Optional pre-loaded WASM binary (e.g. `await response.arrayBuffer()`).
   * Takes precedence over wasmPath. Compiled once per object: pass the same
   * one again to reuse it (do not mutate it).
   */
  wasmBytes?: Uint8Array | ArrayBuffer;

  /** Optional path to the Emscripten JS module. Uses bundled module if not provided. */
  modulePath?: string;

  /** Optional resource limits. */
  limits?: EngineLimits;

  /** Optional host-injected `redis.*` props (constants and simple stubs). */
  redisProps?: RedisProps;

  /**
   * Redis/Valkey version whose Lua sandbox behavior to emulate. Default:
   * ≈ valkey-8.0, except that the `redis.log` and `redis.setresp` arity errors
   * say `redis.` (Redis wording) instead of `server.`, and a bad `redis.call` /
   * `redis.pcall` argument says "Lua redis lib command arguments ..." (Redis
   * wording).
   */
  profile?: CompatProfile;

  /** Per-flag compatibility overrides, merged over `profile` (or the default). */
  compat?: CompatOverrides;
};

/**
 * Configuration options for `LuaEngine.createStandalone`.
 *
 * Standalone mode runs without redis.call/pcall support - those
 * functions will return errors if called. Useful for pure Lua computations.
 *
 * @example
 * ```typescript
 * const engine = await LuaEngine.createStandalone({
 *   limits: { maxFuel: 1_000_000 }
 * });
 *
 * engine.eval("return math.sqrt(16)");  // Works
 * engine.eval("redis.call('PING')");    // Returns error
 * ```
 */
export type StandaloneOptions = {
  /**
   * Optional location of the WASM binary file: a filesystem path or `file://`
   * URL in Node, a URL in the browser. Uses the bundled file if not provided.
   * The file is read and compiled once per process; later loads reuse it.
   */
  wasmPath?: string;

  /**
   * Optional pre-loaded WASM binary (e.g. `await response.arrayBuffer()`).
   * Takes precedence over wasmPath. Compiled once per object: pass the same
   * one again to reuse it (do not mutate it).
   */
  wasmBytes?: Uint8Array | ArrayBuffer;

  /** Optional path to the Emscripten JS module. */
  modulePath?: string;

  /** Optional resource limits. */
  limits?: EngineLimits;

  /** Optional host-injected `redis.*` props (constants and simple stubs). */
  redisProps?: RedisProps;

  /**
   * Redis/Valkey version whose Lua sandbox behavior to emulate. Default:
   * ≈ valkey-8.0, except that the `redis.log` and `redis.setresp` arity errors
   * say `redis.` (Redis wording) instead of `server.`, and a bad `redis.call` /
   * `redis.pcall` argument says "Lua redis lib command arguments ..." (Redis
   * wording).
   */
  profile?: CompatProfile;

  /** Per-flag compatibility overrides, merged over `profile` (or the default). */
  compat?: CompatOverrides;
};

/**
 * Configuration options for loading the WASM module.
 *
 * These options control how the WASM binary is located and loaded.
 * The returned LuaWasmModule can then be used to create engine instances.
 *
 * @example
 * ```typescript
 * const module = await load({
 *   limits: { maxFuel: 1_000_000 }
 * });
 *
 * const engine = module.create(myRedisHost);
 * ```
 */
export type LoadOptions = {
  /**
   * Optional location of the WASM binary file: a filesystem path or `file://`
   * URL in Node, a URL in the browser. Uses the bundled file if not provided.
   * The file is read and compiled once per process; later loads reuse it.
   */
  wasmPath?: string;

  /**
   * Optional pre-loaded WASM binary (e.g. `await response.arrayBuffer()`).
   * Takes precedence over wasmPath. Compiled once per object: pass the same
   * one again to reuse it (do not mutate it).
   */
  wasmBytes?: Uint8Array | ArrayBuffer;

  /** Optional path to the Emscripten JS module. */
  modulePath?: string;

  /** Optional resource limits applied to all engines created from this module. */
  limits?: EngineLimits;

  /** Optional host-injected `redis.*` props (constants and simple stubs). */
  redisProps?: RedisProps;

  /**
   * Redis/Valkey version whose Lua sandbox behavior to emulate. Default:
   * ≈ valkey-8.0, except that the `redis.log` and `redis.setresp` arity errors
   * say `redis.` (Redis wording) instead of `server.`, and a bad `redis.call` /
   * `redis.pcall` argument says "Lua redis lib command arguments ..." (Redis
   * wording).
   */
  profile?: CompatProfile;

  /** Per-flag compatibility overrides, merged over `profile` (or the default). */
  compat?: CompatOverrides;
};
