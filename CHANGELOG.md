# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.2.0] - 2026-12-23

This release runs scripts with a `#!lua` line and lets your host add functions to the
`redis` table. The fuel limit now also covers pattern matching, `string.find` and short
coroutines, which could run without bound before. An unknown `profile`, a `compat` flag
that is not a boolean and an incomplete `host` now fail when the engine is created. No API
was removed, but some scripts and options behave differently: see
[what to check](docs/upgrading.md#from-21-to-22).

The documentation was reworked too: the [README](README.md) lists every option and method,
and [docs/errors.md](docs/errors.md#write-the-error-a-server-sends) has complete functions
that write an error reply as Redis 6.2, Redis 7 or Valkey does.

### Added

- **`LuaEngine.scriptFlags(script)`** (#98): the flags a script declares in its
  shebang line (`#!lua flags=no-writes,allow-oom`), or `null` when it has none.
  The engine enforces no flag; the host does. See
  [docs/host-interface.md](docs/host-interface.md#script-flags).
- The `ScriptFlag` type and the `compat.shebang` override.
- **Host functions in `redisProps`** (#104): `{ call: (args, ctx) => reply }` makes
  a `redis.*` member that gets the Lua arguments and returns the host's reply, so
  `redis.set_repl()` can check its argument and `redis.replicate_commands()` can
  return false on Redis 6.2. Before, a member was a constant or a stub that ignored
  its arguments. An error is raised like one of `redis.log`. See
  [docs/host-interface.md](docs/host-interface.md#host-functions-on-the-redis-table).
- The `RedisPropHandler` and `RedisPropArg` types.
- **`compat.numberArgFormat`** (#103) selects how `redis.call` and `redis.pcall`
  format number arguments: `"%.17g"` (Redis 6.2 and 7.0), `"shortest-no-int"`
  (Redis 7.2.0–7.2.4: `1e15` is sent as `1e+15`) or `"shortest"` (Redis 7.2.5+ and
  Valkey). It comes with the `NumberArgFormat` type. See
  [docs/compat.md](docs/compat.md#number-arguments).
- **`meta.source`** (#102): `@err_handler_def` when `meta.line` is a line of Redis
  6.2's error handler (`redis-6.2`, or `compat.tableErrors: false`); not set otherwise.
- **WASM ABI version 6** (2.1.0 had 4). This matters only if you load your own
  `redis_lua.wasm`: rebuild it from this release. One built from 2.1.0 runs scripts only
  together with its own `redis_lua.mjs` (`modulePath`). Even then it rejects `#!lua`
  lines, ignores `numberArgFormat`, never sets `meta.source` and charges no fuel for
  patterns, `string.find` and short coroutines; `scriptFlags()` throws with it, and so
  does creating an engine with a `{ call }` member. The changes to the interface are
  listed in [docs/abi.md](docs/abi.md#versioning).
- **A check of the ABI version** (#118): the WASM binary exports `abi_version()`,
  and creating an engine from a custom `.wasm` with a newer ABI than the package
  supports throws an `Error` that names both versions. Before, nothing compared
  them, and replies could be decoded wrongly without notice. An older binary, or
  one without the export, is still accepted. See
  [docs/abi.md](docs/abi.md#versioning).

### Changed

These inputs were accepted before and now throw when the engine is created:

- **An unknown `profile`** (#107) makes `load()`, `LuaEngine.create` and
  `LuaEngine.createStandalone` throw a `RangeError` that lists the valid ones.
  Before, a typo such as `redis-7.1` turned every compat flag off, so the engine
  behaved mostly like `redis-6.2`. An empty string or `null`, which selected the
  default, is rejected too; leave `profile` out or `undefined` for that.
- **A `compat` flag that is not a boolean** (#108) throws a `RangeError`. Before,
  its truthiness counted, so `"false"` turned the flag on.
- **A missing or incomplete `host`** (#112) makes `create()` throw a `TypeError`
  that names the problem, e.g. `host.redisPcall must be a function, got
  undefined`. `onSetResp` may be left out or `undefined`, but not `null`. Before,
  the script that called the missing callback got a JavaScript error message.

These errors of creating an engine are different:

- **Invalid `redisProps`** (#127) are rejected before the WASM binary is loaded.
  The `TypeError` is the same as before, when it came after the loading.
- **A WASM binary that does not compile** (#127) fails with `Failed to compile
  redis_lua.wasm: ...`. Before, the message was `Failed to instantiate
  redis_lua.wasm: ...`, which now means only a failed instantiation.

This changes the type declarations only:

- **The constructors of `LuaEngine` and `LuaWasmModule` are `private`** (#126).
  They were marked internal, but `index.d.ts` declared them as public, with the
  internal types they take. Create engines with `LuaEngine.create` or
  `LuaEngine.createStandalone`. TypeScript now also rejects a class that extends
  either one, and `InstanceType<typeof LuaEngine>`; write `LuaEngine` for that.

This changes the speed only:

- **A script that runs again is not parsed again** (#121). The engine caches the
  compiled form of the scripts passed to `eval`, `evalWithArgs` and `compile`: at
  most 256 scripts and 4 MiB, emptied by `reset()` and `dispose()`. An 8 KB script
  that does almost nothing takes about 40 us per eval instead of 200 us. Results,
  errors and fuel do not change, and a script that needs the cache's part of the
  heap still gets it. See [docs/limits.md](docs/limits.md#script-cache).

### Deprecated

- **`load()` and `LuaWasmModule`** (#119): use `LuaEngine.create` or
  `LuaEngine.createStandalone`, which take the same options, and
  `LuaEngine.defaultWasmPath()` / `LuaEngine.defaultModulePath()`. A module could
  only ever create one engine. Both still work as before, without a runtime
  warning, and will be removed in a future major version. See the
  [upgrade notes](docs/upgrading.md#replace-load-and-luawasmengine).

### Fixed

- **`index.d.ts` documents `ReplyValue` and `LuaWasmModule`** (#126), and the
  package no longer contains the unused per-module `.d.ts` and `.d.ts.map` files.
- **A `compat` key set to `undefined`** (#108) keeps the profile's value. Before,
  it turned the flag off.
- **`decodeReplyBuffer` throws `ERR reply decoding failed` for a truncated bulk,
  status or error reply** (#110), as for the other types. Before, it returned the
  shortened data.
- **A host reply that is a number but no 64-bit integer** (#111), such as `1.5`,
  `NaN` or `1e300`, fails with `number reply must be an integer in the signed 64-bit
  range; return any other number as a Buffer or { double }`. Before, the script saw
  the JavaScript engine's `BigInt` message. `encodeReply` throws the same message.
- **A Promise returned by a host callback as the reply** (#112) fails with `reply
  must not be a Promise: host callbacks are synchronous`. Before, the message was
  `bulk reply must be a Buffer, Uint8Array, or string`.
- **`redis.call()` and `redis.pcall()` without arguments** (#113) fail with the
  server's message, worded by the profile: `Please specify at least one argument
  for this redis lib call` (Redis 7.0+ and the default), `... for this call`
  (Valkey) or `... for redis.call()` (Redis 6.2). The host is no longer called with
  an empty `args`, which made the README's example host fail with `Cannot read
  properties of undefined (reading 'toString')`. A host's own check for an empty
  `args` is not reached any more. See [docs/compat.md](docs/compat.md).
- **Arguments of `redis.call` or `redis.pcall` that do not fit the heap** (#106)
  fail with `not enough memory`. Before, the error was `command-arg-type`, as if an
  argument were not a string or number.
- **`redis.setresp` checks its arguments like the server** (#109). Any argument
  count but one raises `redis.setresp() requires one argument.` (Redis profiles
  and the default) or `server.setresp() requires one argument.` (Valkey profiles),
  and a value that is not a number raises `RESP version must be 2 or 3.`. Before,
  extra arguments were accepted, and the other calls failed with Lua's `bad
  argument #1 to 'setresp'`.
- **`onSetResp(2)` is called when a script starts after one that left RESP3**
  (#114). Every script starts in RESP2, but the host was not told, so one that
  follows `onSetResp` kept shaping replies for RESP3. A throw from this call is
  ignored. See [docs/host-interface.md](docs/host-interface.md#onsetresp).
- **`redis.sha1hex` frees the digest buffer when the script runs out of memory**
  (#115). Before, 40 bytes leaked each time.
- **Number arguments with the `redis-6.2` and `redis-7.0` profiles** (#103) are
  formatted with `%.17g`, as those versions do: `redis.call('SET', 'k', 0.1)`
  sends `0.10000000000000001`. Before, every profile used the Redis 7.2.5+ format
  (`0.1`). Set `compat: { numberArgFormat: "shortest" }` to keep it. The other
  profiles and the default do not change.
- **`error()` with `nil`, a boolean, a table or another value that is not a
  string or number, with the `redis-6.2` profile** (#102) reports what Redis 6.2
  does: its error handler fails on the value, so `err` is `err_handler_def:9:
  attempt to concatenate local 'err' (a nil value)`, with code `ERR`, `meta.line`
  9 and `meta.source` `@err_handler_def`. Before, `err` was the value (`nil`) or
  the table's `err` field. `compat: { tableErrors: false }` on another profile
  does the same; the other profiles and the default do not change. See
  [docs/errors.md](docs/errors.md#error-values-redis-62-cannot-report).
- **An error inside an array or map reply of `redis.pcall`** (#104) is an error
  table in the script, as with `redis-6.2`. Before, with every other profile, the
  script failed with `Attempt to modify a readonly table`.
- **Scripts that start with a `#!lua` line run** (#98), as in Redis 7.0+ and
  Valkey. Before, every profile rejected them with `user_script:1: unexpected
  symbol near '#'`. Line numbers in errors still count the line. A bad line
  returns the server's message (`ERR Unexpected flag in script shebang: x`),
  without `meta`, from `eval`, `evalWithArgs` and `compile`; the `valkey-9.0`
  profile follows Valkey 9.0, which words and checks some of them differently.
  `redis-6.2` has no shebangs and keeps the syntax error. See
  [docs/compat.md](docs/compat.md#shebang-lines).
- **Short coroutines cost fuel** (#75). A coroutine that ended within 1000
  instructions was never charged, so a script could run without bound in many
  short ones, whatever `maxFuel` was. `coroutine.create` and `coroutine.wrap`
  now charge 1000 instructions each, so a script that creates 10,000 coroutines
  spends the default budget; raise `maxFuel` if it needs more. See
  [docs/limits.md](docs/limits.md#execution-limits-fuel).
- **`cmsgpack.pack` running out of heap** (#117) raises `not enough memory`, which
  a script can catch, and the engine stays usable, as with `cjson.encode`. Before,
  `eval` threw `RuntimeError: Aborted()` and the engine was unusable; a failure
  while Lua built the packed string also leaked the pack buffer. See
  [docs/limits.md](docs/limits.md).
- **Pattern matching costs fuel** (#116). A short script with a pattern that
  backtracks heavily, such as `string.find(('a'):rep(20), ('a*'):rep(20) .. 'b')`,
  could block the thread for minutes or longer, whatever `maxFuel` was; now it is
  killed. `string.find` with a pattern, `match`, `gmatch` and `gsub` cost about
  0.1 to 1.5 instructions per byte for ordinary patterns; raise `maxFuel` if a script
  runs them over many megabytes. Results and error messages do not change. Other C
  functions are still not charged:
  [docs/limits.md](docs/limits.md#limit-wall-clock-time) shows how to enforce a
  deadline with a `Worker`.
- **A plain `string.find` costs fuel** (#145). Its time can grow with the product
  of the two lengths: looking for 200,000 bytes in 400,000 blocked the thread for
  18 seconds, whatever `maxFuel` was; now it is killed. An ordinary search costs
  about 0.01 to 0.1 instructions per byte. Results do not change.

## [2.1.0] - 2026-09-27

### Added

- **`LuaEngine.compile(script)`** (#94): compiles a script without running it,
  for a host's `SCRIPT LOAD`. It returns `null` when the script is valid Lua,
  or the compile error reply `eval` would give. No script code runs and the
  Lua VM is left as it was. See
  [docs/host-interface.md](docs/host-interface.md#script-load-and-compile).
- The `ReplyError` type (`{ err, code?, meta? }`), which `compile` returns.
- **WASM ABI version 4**: the `compile` export and the `SCRIPT_ERROR_COMPILE`
  (`0x04`) script error flag. A custom `.wasm` built from 2.0.0 (ABI 3) still
  runs scripts, but `compile()` throws with it; rebuild it from this release.
  The bundled files need no action.

### Changed

- **`meta.kind` has a new value, `compile`, whose `err` is not the kind**
  (#94). For the engine kinds (`global-read`, `command-arg-type`) `err` is the
  bare kind, which the host replaces with Redis's wording; for `compile`, `err`
  is Lua's message, which Redis keeps (`Error compiling script (new
  function): <err>`). A host that maps every `meta.kind` to wording
  (`WORDING[meta.kind] ?? meta.kind`) must check for `compile` first, or it
  sends `compile` instead of the syntax error it used to send.

### Fixed

- **Compile errors can be told apart from runtime errors** (#94). A script
  that is not valid Lua now returns `meta.kind: "compile"`, with Lua's message
  as `err` (`user_script:1: unexpected symbol near '+'`) and code `ERR`, as
  before. Redis replies `-ERR Error compiling script (new function): <err>`
  for it on every version, without the `script: <sha>, on @user_script:<line>.`
  suffix, so a host can now add that wording. A runtime error with the same
  text (`error("user_script:1: ...", 0)`) is not flagged. Running out of
  memory while compiling a very large script is a compile error too, as in
  Redis.
- **An uncaught string error keeps a leading `ERR`** (#93).
  `error('ERR x', 0)` now reaches the host as `{ err: "ERR x", code: "ERR" }`
  (was `err: "x"`), so the host writes `-ERR ERR x` like Redis 7.0+ and
  Valkey. Redis 6.2 keeps the whole message too. In the `redis-6.2` model this
  also applies to a host error that `redis.call` raises: `ERR unknown command`
  → `err` `ERR unknown command` (Redis 6.2:
  `... @user_script:1: ERR unknown command`). Likewise, in the `redis-6.2`
  model an error table whose `err` starts with `ERR ` keeps it:
  `error({err='ERR x'})` → `err` `ERR x` (was `x`), and
  `error(redis.pcall('nope'))` → `err` `ERR unknown command 'nope'`.
- **The engine's own errors never read `ERR ERR`** (#93). The failures a
  script can catch (`reached lua stack limit` for a host reply nested too
  deeply, `reply decoding failed`, `empty reply from host`,
  `host callback failed`, `sha1hex failed`) are raised as `{err='ERR ...'}`
  tables in the Redis 7 model, so an `xpcall` handler now receives a table for
  them (was a string; `pcall` still returns the `ERR ...` string), and as bare
  strings with `redis-6.2`, which is what a `redis-6.2` script that catches one
  now sees (was `ERR ...`). The fuel-limit kill and the `unknown error`
  fallback, which no script can catch, still reach the host as code `ERR` and
  their bare message.
- **A `log` / `onSetResp` exception is raised like a `redisCall` one** (#93).
  In the Redis 7 model it gets the `ERR` code when its message has none and is
  raised as an `{err=...}` table: `throw new Error("ERR log failed")` reaches
  the host as code `ERR`, `err` `log failed` (not `ERR ERR log failed`),
  `throw new Error("WRONGTYPE x")` as code `WRONGTYPE`, and a script that
  catches `log sink down` sees `ERR log sink down` (was `log sink down`). With
  `redis-6.2` the message is raised as it is (a `redisCall` throw with no code
  still gets `ERR`, as every Redis error reply has one).
- **`redis.sha1hex` checks its arity** (#95). No argument or more than one
  raises `wrong number of arguments`, as in Redis (was Lua's `bad argument #1`
  error, or the hash of the first argument). A script that catches it sees
  `ERR wrong number of arguments`, or `wrong number of arguments` with
  `redis-6.2`. A single argument with no string form (`nil`, a boolean, a
  table) now hashes as the empty string, as in Redis (was Lua's
  `bad argument #1` error).

## [2.0.0] - 2026-09-27

### Breaking changes

Each item says what changed and what to do. Details are in the entries below.

- **`EngineLimits.maxMemoryBytes` is gone** (#54). It was never enforced.
  Remove it from your `limits`; TypeScript reports it as an unknown property.
- **Limits must be non-negative integers.** `load()` / `LuaEngine.create()`
  throw a `RangeError` for a negative, fractional, `NaN`, `Infinity` or
  non-numeric limit (before, `0.5` silently meant "no limit"). Round or
  validate the values you pass. Values above 2^32 - 1 are capped.
- **Scripts get Redis 7 error tables by default** (#48). With no `profile`, and
  with every profile except `redis-6.2`, `redis.call` (and `redis.log`,
  `redis.setresp`, ...) raise an `{err=...}` table instead of a string, and an
  `xpcall` handler receives that table. `pcall(redis.call, ...)` still returns
  a string. To keep 1.x string errors, pass `profile: "redis-6.2"` or
  `compat: { tableErrors: false }`.
- **Error codes the host receives changed.** Write `-<code> <err>`, or
  `-<err>` when `code` is missing, and don't rely on a string error's first
  word being its code:
  - An uncaught string error always has code `ERR` and its whole message as
    `err` (#83): `error('MY boom', 0)` is now code `ERR`, `err` `MY boom` (was
    code `MY`). In the `redis-6.2` model every script error is reported this
    way, `redis.call` errors included (`WRONGTYPE ...` → code `ERR`).
  - In the Redis 7 model, a table error whose `err` does not start with an
    uppercase code has no `code` (#76): `error({err='boom'})` →
    `{ err: "boom" }` (was code `ERR`), as Redis 7 sends `-boom`.
  - An exception thrown by `redisCall` / `redisPcall` becomes `ERR <message>`
    when its message has no uppercase code (was `<message>`). Throw
    `new Error("WRONGTYPE ...")` or return `{ err }` to pick the code yourself.
  - The fuel-limit kill is `ERR Script killed by fuel limit` with no
    `user_script:N:` prefix (#14). Update any code that matches that text.
- **`cjson.decode_array_with_array_mt` is removed** (#78). The vendored sources
  moved from Redis 8.4 to Valkey 8.0.11, which does not have it, and a table
  whose metatable has `__is_cjson_array` no longer encodes as a JSON array.
  Scripts that need it must avoid it (Redis 7.x and Valkey never had it).
- **A nested eval is refused.** Calling `eval` / `evalWithArgs` from inside a
  host callback now replies `ERR nested eval is not supported: a script is
  already running`, and `reset()` / `dispose()` throw there. Run the second
  script after the first one returns, or on a second engine.
- **Typed reply tables convert at any protocol level** (#29).
  `{double=}`, `{map=}`, `{set=}`, `{big_number=}` and `{verbatim_string=}` in a
  script's return value now reach the host as typed replies even without
  `redis.setresp(3)` (they were empty arrays). A host serving RESP2 clients must
  convert them itself (see the README).
- **Scripts and hosts may see different values**, matching real Redis. Update
  scripts and tests that rely on the 1.x behavior:
  - `return 1, 2` replies `1`, the first value (was `2`, the last) (#36).
  - `math.random` uses Redis's generator, so seeded sequences differ from 1.x
    (#45).
  - Number arguments to `redis.call` are formatted like Redis 7.4+ (`1e15` →
    `1000000000000000`) (#68).
  - After `redis.setresp(3)` a null host reply is `nil`, not `false` (#30).
  - A returned function or userdata becomes `nil` instead of failing the
    script (#66).
  - A number outside the int64 range replies `-9223372036854775808` instead of
    saturating (#46).
  - `{ok=}` / `{err=}` reply strings are cut at the first NUL, and CR/LF become
    spaces (#33).
  - `error({err='MY custom'})` reports its `err` instead of
    `ERR script execution failed` (#37).
- **`redis.*` helpers follow Redis more closely.** Scripts that depended on
  the 1.x behavior need updating:
  - `redis.log` joins every argument after the level into the message (1.x
    sent only the second argument), rejects levels outside 0..3 with
    `ERR Invalid log level.` (1.x passed any integer to the host), and its
    arity error is now `ERR redis.log() requires two arguments or more.`
    (#49). Make sure your `log` host callback accepts the joined message.
  - `redis.error_reply` adds `ERR ` only when the message has no space
    (`'oops something'` → `{err='oops something'}`, was
    `ERR oops something`) and drops one leading `-` (`'-ERR x'` → `ERR x`)
    (#47).
  - `redis.error_reply`, `redis.status_reply` and a bad `redis.pcall`
    argument now return an error table instead of raising (#47, #82, #84).
- **A fuel kill can't be caught.** Once a script spends its `maxFuel` budget,
  the kill escapes every `pcall` / `xpcall` (#38). Scripts that caught it to
  clean up must not rely on that; raise `maxFuel` instead.
- **`eval` / `evalWithArgs` can throw.** A script or KEYS/ARGV too large for the
  WASM heap throws a `RangeError` (the engine stays usable); after an exception
  escapes the WASM module, every later call throws `LuaEngine is unusable: ...`
  and you need a new engine (#39, #40). Wrap evaluations if you embed untrusted
  scripts.
- **WASM ABI version 3.** If you load your own `.wasm` / glue through
  `wasmPath`, `wasmBytes` or `modulePath`, rebuild it from this release; 1.x
  binaries are not compatible. The bundled files need no action.

### Added

- `LuaEngine.create(options)` / `LuaEngine.createStandalone(options)` static
  factories (plus `LuaEngine.defaultWasmPath()` / `defaultModulePath()`),
  replacing `LuaWasmEngine` (#55).
- `LuaEngine.reset()`: replace the Lua VM with a fresh one, keeping limits,
  compat profile, `redisProps` and host callbacks (the existing WASM `reset`
  export). `LuaEngine.dispose()`: close the Lua VM (new WASM export `close_vm`)
  and drop the engine's WASM instance and host callbacks so they can be garbage
  collected; later `eval` / `evalWithArgs` / `reset` throw. `dispose()` is
  idempotent; both are refused (throw) while a script is running, i.e. from a
  host callback (#43).
- `redisCall`/`redisPcall` handlers receive a second `ctx: { source, line }`
  argument describing the caller (new WASM exports `current_call_source` /
  `current_call_line`), so hosts can build Redis 6.2's `@user_script: N:` prefix
  for `redis.pcall` errors (#28).
- `reseedRandom` compat override: reseed `math.random` with 0 before every
  script. Set by the `redis-6.2` profile only (#45).
- `compat.tableErrors` option (WASM compat flag `0x10`) selecting the Redis 7
  error model described below; on for every profile except `redis-6.2` (#48).

### Changed

- The compiled `WebAssembly.Module` is cached per process, keyed by the
  resolved `wasmPath` / URL or by the `wasmBytes` object: only the first
  `load()` reads and compiles the binary, later ones only instantiate it (each
  engine still gets its own instance and memory). A failed compilation is not
  cached. In Node, `wasmPath` may also be a `file://` URL, and `wasmBytes` is
  typed `Uint8Array | ArrayBuffer` (an ArrayBuffer was already accepted at
  runtime) (#43).
- A `LuaWasmModule` hands its WASM instance over to the engine it creates and
  keeps no reference to it (#43).
- The WASM `reset` export also rebuilds a missing VM (after a failed build or
  `close_vm`) instead of returning -1 (#43).
- Redis 7 error model for the `redis-7.x`, `redis-8.0` and `valkey-*` profiles
  and the default (#48): `redis.call` raises an `{err=...}` table instead of a
  string (the same table `redis.pcall` returns, with
  `ignore_error_stats_update=true`; a host error with no space in it gets the
  `ERR` code and trailing CR/LF is trimmed, like Redis's `luaPushErrorBuff`), as
  do `redis.log`, `redis.setresp` and the other `redis.*` errors, and the global
  `pcall` returns the `err` string of a caught error table, like Redis's
  `luaRedisPcall`. `pcall(redis.call, ...)` still yields a string; `xpcall`
  handlers now receive the table. `redis-6.2` keeps string errors. The error the
  host receives when a script aborts is unchanged, except that CR/LF around a
  host error's message is now trimmed as in Redis (`"\r\nboom"` → `boom`, was
  `"  boom"`).
- In the Redis 7 error model (every profile but `redis-6.2`, see
  `compat.tableErrors`), an uncaught table error whose `err` has no uppercase
  error code is reported without a `code` instead of with `ERR`, since Redis 7
  sends it as-is: `error({err='boom'})` → `{ err: "boom", meta }` (Redis:
  `-boom script: ...`), and likewise `error({err=7})`,
  `error({err='oops something'})` and a host command error reply such as
  `"oops something"`. A string error, and every error in the `redis-6.2` string
  model (Redis 6.2 sends `-ERR ...`), still gets `ERR` (#76).
- An uncaught string error always has code `ERR` and its whole message as `err`,
  as Redis sends `-ERR <message>`: its first word is no longer split off as the
  code (`error('MY boom', 0)` → code `ERR`, `err` `MY boom`, was code `MY`). One
  leading `ERR ` is dropped, since the engine's own string errors carry it, so
  `error('ERR x', 0)` reports `x` (Redis: `-ERR ERR x`). In the `redis-6.2`
  model this applies to every script error, table errors and `redis.call`
  errors included (`WRONGTYPE ...` → code `ERR`, `err` `WRONGTYPE ...`), as
  Redis 6.2 replies `-ERR Error running script ...` (#83).
- A `redisCall` / `redisPcall` handler exception whose message has no uppercase
  error code becomes an `ERR <message>` error reply (was `<message>`): it is a
  host failure, not a Redis reply, like Redis's `addReplyError`. A returned
  `{ err }` reply is still passed on as is.
- The fuel-limit kill is raised as `ERR Script killed by fuel limit` (code `ERR`,
  message `Script killed by fuel limit`) without a `user_script:N:` position
  prefix, and `redis.setresp` / `ERR empty reply from host` errors lose that
  prefix too. The fuel budget is documented as a deterministic instruction
  budget, not Redis's wall-clock `lua-time-limit` (#14).
- `redis.error_reply` follows Redis 7.4+ / Valkey (`luaRedisErrorReplyCommand`):
  one leading `-` is dropped (`'-ERR x'` → `ERR x`, was `ERR -ERR x`), `ERR `
  is prepended only when the message has no space (`'foo'` → `ERR foo`), and
  otherwise the first token is kept as the code whatever its case
  (`'oops something'` → `{err='oops something'}`, was `ERR oops something`).
  Anything but one string argument returns
  `{err='ERR wrong number or type of arguments'}` instead of raising
  `bad argument #1` (#47).
- `redis.log` follows Redis 7.4+ / Valkey: every argument after the level is
  joined with a space into the message (only the second one was sent), using
  `lua_tolstring` semantics (arguments it cannot convert are skipped); the
  level must be 0..3 (`ERR Invalid log level.`, any integer was passed on);
  a missing argument raises `ERR redis.log() requires two arguments or more.`
  (was `ERR redis.log requires level and message`) and a non-number level
  `ERR First argument must be a number (log level).`, without a
  `user_script:N:` position prefix (#49).
- `redis.error_reply` and `redis.log` follow the compat profile instead of Redis
  7.4+ / Valkey semantics everywhere (#67). Without table errors (`redis-6.2`,
  or `compat.tableErrors: false`) `redis.error_reply` returns its argument
  unchanged (`'foo'` → `{err='foo'}`), a bad call returns
  `{err='@user_script: <line>: wrong number or type of arguments'}`, and
  `redis.log` and `redis.setresp` argument errors have no `ERR` code, as in
  Redis 6.2. An invalid
  `redis.log` level is `Invalid debug level.` on `redis-6.2` / `redis-7.0` /
  `redis-7.2`, and the Valkey profiles say `server.log() requires two arguments
  or more.`. With no profile the wording is unchanged. The wording is selected
  by two profile-only WASM compat flags, `0x20` and `0x40`.
- `maxReplyBytes` and `maxArgBytes` are enforced only by the WASM runtime; the
  duplicate checks in `LuaEngine` are gone (#53). KEYS/ARGV over `maxArgBytes`
  are now copied into the heap before being rejected, so ones too large for the
  heap throw `RangeError` rather than returning the limit error.
- `load()` throws a `RangeError` for a limit that is not a non-negative integer
  (negative, fractional, `NaN`, `Infinity`, non-numeric), and limits above
  2^32 - 1 saturate instead of wrapping around in the WASM call.
- The script's SHA1 is computed only when a script error is built, not on every
  `eval` / `evalWithArgs` (#57).
- The vendored C sources (Lua 5.1 with cjson/cmsgpack/struct/bit, `fpconv`,
  `rand.c`) now come from Valkey 8.0.11 (BSD-3-Clause, `vendor/valkey` submodule)
  instead of the Redis 8.4 tree (`vendor/redis`), whose newer files are licensed
  under RSALv2/SSPLv1/AGPLv3. This removes the two such files the build used:
  the `rand.h` and `solarisfixes.h` headers (included by `redis_math.c` and
  `lua_cjson.c`), which now come from Valkey under BSD-3-Clause.
  Valkey 8.0.11's Lua is the same code as Redis 8.4's
  apart from `cjson.decode_array_with_array_mt` (see Removed): it carries the same
  security fixes (CVE-2024-31449, CVE-2025-46817, CVE-2025-46818, CVE-2025-46819,
  CVE-2025-49844) and the same string hashing, so table iteration order is
  unchanged. `THIRD_PARTY_NOTICES.md` now covers the BSD-3-Clause code from
  Valkey / Redis 7.2.4 (including the portions of `wasm/src` derived from it),
  `strbuf.c`, `fpconv.c` and `fpconv_powers.h`.
- WASM ABI version 1: `host_redis_log` and `host_redis_setresp` return a `PtrLen`
  (`{0,0}` on success, otherwise the error message C raises as a Lua error), and
  every `PtrLen`-returning export and import uses the struct-return pointer only.
  The speculative non-sret plumbing is removed (`packPtrLen`/`unpackPtrLen`,
  `getTempRet0`, arity detection); `WasmExports` / `HostImport` are typed
  accordingly (#52).
- WASM ABI version 2: the script error (`0x06`) payload carries a `flags` byte
  after `line` (`0x01` engine error, `0x02` message from an error table), so
  the TS layer no longer reads the error's kind from its text (#59, #76). See
  `docs/abi.md`.
- WASM ABI version 3: an engine error's script error payload carries its kind
  and name in fields of their own, before the message, which is now the
  Redis-worded error the script saw instead of `<kind>[:<name>]` (#87). See
  `docs/abi.md`.
- The WASM module links with `-sABORTING_MALLOC=0`: an exhausted heap makes
  `malloc` return 0 instead of aborting the module (#40).

### Deprecated

- `LuaWasmEngine`: now an alias of `LuaEngine` (its statics work unchanged and
  return a `LuaEngine`), to be removed in a future major version. Use
  `LuaEngine.create()` / `LuaEngine.createStandalone()` (#55).

### Removed

- `EngineLimits.maxMemoryBytes` (was never enforced) (#54).
- `cjson.decode_array_with_array_mt`, a Redis 8.x-only addition (redis/redis#14296)
  that Valkey does not have, is gone along with its encoder side: a table whose
  metatable has `__is_cjson_array` no longer encodes as a JSON array, so an empty
  one encodes as `{}` again, as in Valkey and Redis 7.x.

### Fixed

- The browser build no longer throws `ReferenceError: Buffer is not defined`
  when imported without a global `Buffer`: no `Buffer` is created when the
  module loads, so a static `import { LuaEngine } from "lua-redis-wasm"` works
  and the `Buffer` polyfill can be installed afterwards, before the first call
  (#90).
- A script that returns several values replies with the first one, like Redis
  (`return 1, 2` → `1`, was `2`); a script that returns nothing still replies
  nil (#36). `eval` and `eval_with_args` share one code path in the runtime
  (#51).
- The finished reply buffer is handed to the host instead of being copied, so
  a reply no longer needs a second copy in the WASM heap and larger replies fit
  (returning an 11 MB string ran out of memory before) (#42).
- After `redis.setresp(3)`, a null reply from the host reaches the script as
  `nil` instead of `false`, and a null inside an array reply ends the Lua table
  there, as in Redis 7.2/8.0 (RESP2 still gives `false`). A raised
  `redis.call` error no longer leaks the reply buffer (#30).
- `{ok=}` / `{err=}` reply strings are sanitized like Redis: cut at the first
  NUL, and CR/LF mapped to spaces (`{err=}` also has trailing CR/LF trimmed).
  Script-aborting errors get the same treatment so hosts can write them to RESP
  as is (#33).
- Typed reply tables (`{double=}`, `{big_number=}`, `{map=}`, `{set=}`,
  `{verbatim_string=}`) in a script's return value now convert at any protocol
  level, matching real Redis 7.x/8.x. Previously they encoded as an empty array
  unless the script called `redis.setresp(3)`. Hosts serving RESP2 clients must
  convert these typed replies themselves (see README). Typed-table lookups now
  use raw access and exact type checks like Redis (`{double='1.5'}`, `{err=42}`
  and `{ok=1}` are no longer converted, `__index` metamethods are ignored),
  `\r`/`\n` in `big_number` are replaced with spaces, and `verbatim_string`
  formats are truncated or space-padded to exactly 3 bytes (#29).
- `redis.status_reply` checks its arguments like Redis: anything but exactly one
  string argument returns (no longer raises `bad argument #1`) the error table
  `redis.error_reply` returns for a bad call, `{err='ERR wrong number or type of
  arguments'}`, or `{err='@user_script: <line>: wrong number or type of
  arguments'}` without table errors (`redis-6.2`). A number is no longer
  converted (`redis.status_reply(5)` was `{ok='5'}`) and extra arguments are no
  longer ignored (#82).
- `redis.pcall` with an argument that is not a string or number
  (`redis.pcall('set', 'k', {})`) returns the error table instead of aborting
  the script, as in Redis: `ERR Lua redis lib command arguments must be strings
  or integers` (Redis 7.x/8.0 profiles and no profile), `ERR Command arguments
  must be strings or integers` (Valkey profiles), or `@user_script: <line>: Lua
  redis() command arguments must be strings or integers` without table errors
  (`redis-6.2`). The engine words it, so it carries no `meta.kind` when returned
  or rethrown. `redis.call` still raises the `command-arg-type` engine error
  (#84).
- Engine errors (globals protection, a bad `redis.call` argument) are no longer
  recognized by the `__RLUA_E__:` text in the message. A script
  (`error('__RLUA_E__:x\r\n+OK')`) or a host command error echoing a key could
  use that text to skip the CR/LF sanitization of script errors and to pass
  itself off as a globals-protection error with any `kind`/`name`. The engine
  now records the error it raised and flags only that one over the ABI; any
  other text is sanitized and reported as an ordinary error (#59).
- A script that catches an engine error no longer sees the internal
  `__RLUA_E__:<kind>` marker but Redis's message for its profile:
  `pcall(redis.call, 'set', 'k', {})` gives `ERR Lua redis lib command
  arguments must be strings or integers` (Redis 7.x/8.0 profiles and no
  profile), `ERR Command arguments must be strings or integers` (Valkey
  profiles) or `=[C]: -1: Lua redis() command arguments must be strings or
  integers` (`redis-6.2`), the error `redis.pcall` returns; a caught read of a
  nonexistent global gives `user_script:<line>: Script attempted to access
  nonexistent global variable '<name>'`. `redis.call` raises that error as an
  `{err=...}` table in the Redis 7 error model, so an `xpcall` handler gets the
  table. Uncaught, or rethrown unchanged (`error(e, 0)`, or the error table
  itself with its `err` untouched), it still reaches the host with
  `meta.kind` / `meta.name`; a changed or lookalike error table never does,
  nor does a host command error in the Redis 7 error model. A string equal to
  the exact message of an engine error raised earlier in the same eval (from
  the script, or a host command error in the `redis-6.2` string model) cannot
  be told apart from `error(e, 0)` and is flagged, as the marker text was.
  `error(e)` raises a new, position-prefixed error and is reported as an
  ordinary string error, as Redis reports it. Indexing the globals with a key
  that is not a string or number (`_G[true]`) raises Redis's `Second argument
  to luaProtectedTableError must be a string or number` instead of a
  `global-read` error named `?`, and `meta.name` keeps a global's name past a
  NUL byte (#87).
- `error({err='MY custom'})` and `error(redis.error_reply('boom'))` report the
  table's `err` field (`MY custom`, `ERR boom`) instead of
  `ERR script execution failed`, like Redis's `luaExtractErrorInformation`
  (`ERR unknown error` when `err` is not a string); other non-string error values
  are reported as Lua's `tostring` renders them (`nil`, `true`, ...) (#37). This
  is Redis 7.0+ behavior, applied to every profile (Redis 6.2 fails on a table
  error).
- The fuel limit can no longer be bypassed with `pcall` (#38): like Redis after
  `SCRIPT KILL`, a spent budget switches the hook to fire on every instruction
  and line, so the kill is raised again after any `pcall` / `xpcall` catches it
  until it escapes the script. No `xpcall` message handler runs for the kill, and
  a kill inside a coroutine stops the whole script even if `coroutine.resume`
  returned it as a value. The counting hook is restored before the next
  evaluation. Coroutines that finish within 1000 instructions are still not
  charged (#75).
- `cjson.encode` of a value that expands into a document too large for the heap
  (e.g. a table holding the same subtable many times) raises `not enough memory`
  instead of aborting the module and leaving the engine unusable. cjson's string
  buffers (`strbuf`) now raise Lua's memory error like any failed allocation;
  the buffers of `cjson.encode` / `cjson.decode` calls that such an error
  interrupts are freed after the script, and the encode buffer cjson keeps
  between calls is shrunk back after each script (#74).
- Nested C calls no longer overflow the WASM C stack: string.gsub callbacks
  nested 60-70 deep or an erroring `xpcall` handler inside ~30 of them used to
  corrupt memory (a trap that made the engine unusable, or a hang), and so did
  `cjson.decode` of arrays nested ~700 deep. The C stack is now 2 MB (was
  Emscripten's 64 KB default; it is taken from the fixed 64 MB heap, so the
  memory left for Lua drops by about 2 MB), enough for Lua's own limit of 200
  nested C calls, so scripts get the `C stack overflow` error as in Redis, and
  it is placed below static data, so an overflow past that traps instead of
  overwriting memory. cjson's nesting is capped at about 4000 levels (2000 for
  objects) even when a script raises `encode_max_depth` / `decode_max_depth`,
  giving cjson's usual nesting error: deeper values exhausted the JavaScript
  engine's own stack and made the engine unusable (#77).
- `maxReplyBytes` is checked while the reply is encoded instead of after it is
  built in full: a small value that expands into a huge reply (a table holding
  the same subtable many times) fails straight away with
  `ERR reply exceeds configured limit` instead of first exhausting the heap
  (#69).
- `load()` (and `LuaEngine.create`) now rejects with
  `Failed to instantiate redis_lua.wasm: ...` when WebAssembly instantiation fails
  (truncated/corrupt `.wasm`, unresolvable import) instead of hanging forever (#44).
- The WASM build links with undefined-symbol errors enabled: host imports are
  declared explicitly (`import_module("env")` in `abi.h` plus an Emscripten JS
  library), and the loader no longer aliases the `wasi_snapshot_preview1` import
  namespace to `env` (#56).
- Returning a deeply nested or cyclic table no longer hangs the host: the reply
  encoder grows the Lua stack with `lua_checkstack` like Redis and caps nesting
  at 1000 levels, replying `ERR reached lua stack limit` instead (#35). Redis
  places that error at the too-deep element; here it replaces the whole reply.
- The WASM decoder for host replies now grows the Lua stack with
  `lua_checkstack` and caps nesting at 1000 levels: a deeper reply raises
  `ERR reached lua stack limit` from `redis.call`/`redis.pcall` instead of
  overrunning the Lua stack (#50). The JS reply encoder (`encodeReplyValue`) is
  recursive, so a very deep host reply (about 3000 levels for arrays, less for
  `{map=}` replies or under nested `pcall` frames) can still overflow the JS
  stack before it reaches the decoder; that overflow surfaces as an error reply
  (see below). See `docs/limits.md`.
- Lua numbers outside the int64 range (including NaN and `±math.huge`) now
  convert to the integer reply `-9223372036854775808`, matching Redis on x86-64,
  instead of saturating (#46).
- A JS exception from a host callback no longer unwinds through the WASM frames
  and corrupts the Lua VM (#39). A throw from `log` / `onSetResp` is raised in the
  script as a Lua error (`onSetResp` then keeps the protocol); a malformed host
  `ReplyValue` (including one nested too deeply to encode) or a failure decoding
  arguments becomes an error reply for `redis.call` / `redis.pcall`.
  `eval` / `evalWithArgs` always free their buffers, and an exception that still
  escapes WASM marks the engine unusable (later calls throw
  `LuaEngine is unusable: ...`). A throwing `_alloc` is reported as the new
  exported `WasmFault` error class.
- WASM allocation failures are checked (#40): a script, KEYS/ARGV or host buffer
  that does not fit the 64 MB heap throws a `RangeError` (the engine stays usable)
  instead of writing at address 0. A Lua script exhausting the heap now gets an
  ordinary `not enough memory` error instead of aborting the module, and a full
  garbage collection runs after any evaluation that leaves more than 16 MB of
  Lua memory in use, so one heavy script's garbage cannot make the next one run
  out of memory. `cmsgpack.pack` still aborts when it runs out of heap (as with
  Redis's aborting allocator), which marks the engine unusable, instead of
  writing through a NULL buffer.
- Running out of memory outside the script body no longer aborts the module
  through Lua's panic handler (#41). KEYS/ARGV setup runs in protected mode (a
  huge ARGV replies `ERR not enough memory to set KEYS/ARGV`), as do VM setup
  (library loading), reply encoding and the post-run collection. A Lua error
  that still escapes protection is caught by a `lua_atpanic` handler: the VM is
  rebuilt and the call replies `ERR unprotected Lua error (...); the Lua VM was
  reset`. The VM is also rebuilt when the post-run collection itself runs out
  of memory (Lua 5.1 shrinks the string table by allocating first, which can
  keep failing on a full heap), and an eval whose reply could not be allocated
  now replies `ERR not enough memory for the script reply` instead of `null`.
  An `eval` / `evalWithArgs` called from inside a host callback while a script
  is running now replies `ERR nested eval is not supported: a script is
  already running` instead of running on (and possibly closing) the VM under
  the outer script.
- Returning a function, coroutine or userdata (e.g. `cjson.null`) now replies
  nil in its place, at any depth (array elements, `{map=}` keys/values, `{set=}`
  members), like Redis, instead of failing the whole script with
  `ERR unsupported Lua return type`. That error is gone; the only remaining
  reply encoding failure (out of memory) reports `ERR reply encoding failed`
  (#66).
- Number arguments to `redis.call`/`redis.pcall` are formatted like Redis 7.4+
  instead of with Lua's lossy `%.14g`: integral values up to 2^62 in magnitude as
  integers (`1e15` → `1000000000000000`), others in the shortest round-trip form
  via Redis's `fpconv_dtoa` (`0.1+0.2` → `0.30000000000000004`). The same for
  every compat profile; the `redis-7.2` profile thus matches Redis 7.2.5+
  (7.2.0–7.2.4 sent `1e15` as `1e+15`) (#68).
- `math.random` / `math.randomseed` now use Redis's PRNG (the rand48 generator
  from `rand.c`, `redisLrand48` / `redisSrand48` in Redis, `serverLrand48` /
  `serverSrand48` in the vendored Valkey sources) instead of libc
  `rand()`/`srand()`, so they return the same numbers as a real server (#45).
  As in Redis 7.0+ and Valkey, one sequence runs across scripts for the life of
  the engine (a new engine's first `math.random(1,1000000)` is `396465`, like a
  freshly started server), and a `math.randomseed` carries over to later
  scripts. The `redis-6.2` profile reseeds with 0 before every script, like
  Redis 6.2 (`170829` every time).

## [1.5.0] - 2026-06-30

### Added

- Redis/Valkey compatibility profiles: `load({ profile, compat })` (and the
  engine factories) take a `profile` (`redis-6.2`, `redis-7.0`, `redis-7.2`,
  `redis-7.4`, `redis-8.0`, `valkey-8.0`, `valkey-9.0`) selecting the Lua
  sandbox behaviors that differ across versions: the `print` global (Redis 6.2
  only), the sandboxed `os` library (Redis 7.4+ / Valkey 8.0+) and the `server`
  alias of `redis` (Valkey 8.0+). `compat` overrides single flags
  (`print`, `os`, `serverAlias`). With no profile the behavior is unchanged
  (≈ `valkey-8.0`). New WASM export `set_compat` (#25).

## [1.4.1] - 2026-06-30

### Added

- `redisProps` option: host-injected `redis.*` constants (`{ value }`) and stub
  functions (`{ returns }`), such as `REDIS_VERSION` or `replicate_commands`,
  applied at VM init/reset before the globals are locked. `server` is created
  as an alias of `redis` (#12).
- RESP3 in `redis.setresp(3)`: booleans, doubles, maps, sets, big numbers and
  verbatim strings, in script returns and host replies (`ReplyValue` gained the
  matching variants). Unsupported protocol versions are rejected (#22).
- Optional `RedisHost.onSetResp(version)` hook, called when a script switches
  protocol with `redis.setresp()`, so the host can match the reply shapes it
  returns (#24).
- Structured error details on script-aborting errors: an explicit `code` (a
  propagated command code such as `WRONGTYPE`, otherwise `ERR`) and `meta`
  (`{ kind, name, line, sha }`), with `kind` set for errors the engine raises
  itself (`global-read`, `command-arg-type`) so the host picks the wording (#5).

### Changed

- The Lua sandbox follows Redis's globals protection: reading a nonexistent
  global raises an error, and the globals are read-only (writing one raises
  `Attempt to modify a readonly table`). `setfenv` / `getfenv` are removed (#5).
- The allowed builtins mirror Redis's allow lists: `loadstring`, `load`,
  `collectgarbage`, `gcinfo`, `coroutine` and `os` (sandboxed to `os.clock`) are
  available again; `print`, `dofile`, `loadfile` and the `io`, `debug` and
  `package` libraries are not (#16).
- Script return values convert like Redis: a script without `return` replies
  nil (was `OK`), Lua numbers are truncated to integers (`return 3.7` → `3`),
  a table with both `ok` and `err` is an error, arrays stop at the first nil,
  and `redis.call` / `redis.pcall` reject arguments that are not strings or
  numbers. A null host reply reaches the script as `false`, and
  `redis.error_reply` prepends `ERR ` only when the message has no code (#5).
- Removed the unused top-level `lua` submodule; the build already took the
  Lua 5.1 sources from `vendor/redis/deps/lua` (#5).

### Fixed

- A script with no explicit `return` replied with an empty array, because
  opening the base library leaked a table onto the Lua stack (#5).
- Command errors propagated out of `redis.call` report the script line that
  issued the call instead of line 1, like Redis's error handler (#13).
- `math.random` is deterministic: every new or reset VM starts from seed 0 and
  the sequence advances across scripts, as in Redis (#21).

## [1.4.0] - 2026-06-28

### Added

- Dedicated **browser** build with no `node:*` imports, selected automatically via
  the `browser` condition in `package.json` `exports`. Browser bundlers (Vite,
  webpack, Rollup) now resolve the package without aliasing or stubbing `node:fs`,
  `node:fs/promises`, `node:path`, `node:url`, or `node:crypto`. The Node build is
  unchanged in behavior and selected via the `node` condition.

### Changed

- The loader is split into `loader.ts` (Node: reads glue/`.wasm` from disk) and
  `loader.browser.ts` (browser: `fetch`), over a shared platform-agnostic
  `loader-core.ts`. The browser build aliases `./loader.js` to the browser loader,
  so no Node builtin enters the browser graph.
- SHA-1 (for EVALSHA digests) now uses a dependency-free synchronous implementation
  (`sha1.ts`) instead of `node:crypto`, so the browser build needs no `crypto`
  polyfill. Output is byte-for-byte identical to `crypto.createHash("sha1")`.
- Build outputs renamed: `dist/index.node.{mjs,cjs}` (Node) and
  `dist/index.browser.mjs` (browser). The package entry (`import "lua-redis-wasm"`)
  is unchanged; only internal file names moved.

## [1.3.0] - 2026-06-08

### Added

- `REPLY_SCRIPT_ERROR` (0x06) ABI reply tag, emitted by the `eval` / `eval_with_args`
  abort paths (load and runtime failures). The engine decorates **only** this tag with
  `script: <sha>, on @user_script:<line>.`, so errors that abort a script (a propagated
  `redis.call` error or an uncaught runtime error) are decorated while error values a
  script returns (e.g. `return redis.pcall(...)`) are passed through untouched — matching
  Redis.
- Structured error code on the error reply: the `ReplyValue` error variant is now
  `{ err: Buffer; code?: Buffer }`. The codec splits the leading Redis error code
  (`[A-Z][A-Z0-9]*`) out of the payload on decode and re-joins it on encode, so hosts can
  read `code` directly instead of parsing the message string.

### Changed

- `redis.call()` / `redis.pcall()` with no arguments are now dispatched to the host with
  an empty argument list instead of short-circuiting in C. The host owns the exact error
  message, and the call/pcall distinction is preserved natively.

### Notes

- These changes are additive (`code` is optional) and behavior-only for the zero-arg case,
  but consumers that previously parsed `{ err }` strings to recover an error code should
  read the new `code` field instead.

## [1.2.2] - 2026-01-18

- Baseline published release: WebAssembly Redis Lua 5.1 engine with `redis.call` /
  `redis.pcall` / `redis.log` host integration, `cjson` / `cmsgpack` / `struct` / `bit`
  modules, resource limits, and binary-safe replies.

[Unreleased]: https://github.com/fatal10110/lua-redis-wasm/compare/v2.2.0...HEAD
[2.2.0]: https://github.com/fatal10110/lua-redis-wasm/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/fatal10110/lua-redis-wasm/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/fatal10110/lua-redis-wasm/compare/v1.5.0...v2.0.0
[1.5.0]: https://github.com/fatal10110/lua-redis-wasm/compare/v1.4.1...v1.5.0
[1.4.1]: https://github.com/fatal10110/lua-redis-wasm/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/fatal10110/lua-redis-wasm/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/fatal10110/lua-redis-wasm/compare/v1.2.2...v1.3.0
[1.2.2]: https://github.com/fatal10110/lua-redis-wasm/releases/tag/v1.2.2
