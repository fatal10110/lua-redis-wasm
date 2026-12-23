# Binary ABI

This page is for contributors, and for hosts that use `redis_lua.wasm` without the
JavaScript package. Applications that use `LuaEngine` don't need it.

## Overview
This document defines the ABI between the JavaScript host and the Lua 5.1 WASM module.
All data is binary-safe and passed as pointer + length pairs into WASM linear memory.
No null-termination or UTF-16 string conversion is permitted.

## Memory Model
- WASM linear memory is the single shared data exchange space.
- The host writes input buffers into linear memory via `alloc`.
- The WASM module reads input using pointer + length values.
- The WASM module writes outputs into linear memory and returns a pointer + length.
- The host is responsible for freeing buffers allocated via `alloc`.

## Ownership Rules
- Host allocations: created by calling exported `alloc`; freed by calling `free`.
- WASM allocations for replies: allocated by WASM, freed by host via `free`.
- No buffer is reused without explicit `free`.

## Reply Encoding
Replies are encoded as a flat byte buffer with the following layout:

```
struct Reply {
  uint8_t type;
  uint32_t count_or_len;
  // Followed by payload depending on type.
}
```

Reply `type` values:
- 0x00: null
- 0x01: integer (payload: int64)
- 0x02: bulk string (payload: bytes)
- 0x03: array (payload: repeated Reply)
- 0x04: status (payload: bytes)
- 0x05: error (payload: bytes)
- 0x06: script error (payload: line u32, flags u8, message bytes; see below)
- 0x07: boolean (payload: 1 byte, 0 or 1)
- 0x08: double (payload: float64 little-endian)
- 0x09: map (payload: repeated key Reply, value Reply pairs)
- 0x0a: set (payload: repeated Reply entries)
- 0x0b: big number (payload: bytes)
- 0x0c: verbatim string (payload: format length u32, format bytes, string bytes)

Encoding details:
- `count_or_len` is byte length for string-like payloads, array/set element
  count for arrays/sets, and pair count for maps.
- Integers are little-endian int64.
- Doubles are little-endian float64.
- Arrays, sets, and maps are encoded as concatenated Reply entries.
- All string-like payloads are raw bytes and may include null bytes.

### Script errors
A script error (0x06) is an error that aborted the script: a compile (load) or
runtime error, including one that propagated out of `redis.call`. Error *values* the
script returns (e.g. `return redis.pcall(...)`) are plain errors (0x05).
`count_or_len` covers the whole payload:

```
struct ScriptErrorPayload {
  uint32_t line;   // script line at the error point, 0 = unknown
  uint8_t flags;   // SCRIPT_ERROR_* below
  // Only with SCRIPT_ERROR_ENGINE:
  uint32_t kind_len;
  uint8_t kind[kind_len];
  uint32_t name_len; // 0xFFFFFFFF (ENGINE_ERROR_NO_NAME): no name, no bytes
  uint8_t name[name_len];
  // Always:
  uint8_t message[]; // the rest of the payload
}
```

- `line` 0 means the error handler did not run (compile errors); the line is
  then parsed from the message's `user_script:N:` prefix.
- `flags` is set by the engine and never inferred from the message text, which
  scripts and host command errors control:
  - `0x01` `SCRIPT_ERROR_ENGINE`: the engine raised the error itself (globals
    protection, a bad `redis.call` argument). Its `kind` (`global-read`,
    `command-arg-type`) and `name` (the global's name; `command-arg-type` has
    none) come in their own fields, so the host never reads them from
    `message`. `name` is data, unsanitized (a global's name may contain CR/LF).
    `message` is the Redis-worded error the script saw (e.g. `user_script:1:
    Script attempted to access nonexistent global variable 'x'`, `ERR Lua redis
    lib command arguments must be strings or integers`). Only the error the
    engine raised in the current eval carries the flag: uncaught, or rethrown
    unchanged (`error(e, 0)`, or the error table itself with its `err`
    untouched). `error(e)` raises a new, position-prefixed string, which is an
    ordinary error; so is an error table whose `err` the script changed, a
    lookalike error table, a host command error in the Redis 7 error model
    (a table), and any text that is not the message of an engine error raised
    earlier in the same eval.
    Known limit: a *string* equal to that exact message cannot be told apart
    from rethrowing it with `error(e, 0)`, so it is flagged. A script can raise
    one, and so can a host command error in the Redis 6.2 error model
    (`redis-6.2`, or `compat.tableErrors: false`), where `redis.call` raises the
    host's error text as a plain string. Without a real engine error earlier in
    the eval, no text is ever flagged.
  - `0x02` `SCRIPT_ERROR_FROM_TABLE`: `message` is the `err` field of an error
    table (`error({err=...})`, a `redis.call` error, the fuel kill). Redis 7
    sends it as-is (`-<err>`), so the host must not add a default error code.
    Set only in the Redis 7 error model (compat flag `0x10`): Redis 6.2 sends
    `-ERR ...` for every script error.
  - `0x04` `SCRIPT_ERROR_COMPILE`: the script failed to compile
    (`luaL_loadbuffer` rejected it), so none of it ran. `message` is Lua's
    (`user_script:1: unexpected symbol near '+'`, or `not enough memory` when
    the heap ran out while loading), sent as a string error (code `ERR`, as
    below). Redis replies `-ERR Error compiling script (new function):
    <message>` for any load failure, with no `script: <sha>, on
    @user_script:N.` suffix; the host adds that wording. Set where the load
    fails, by `eval`, `eval_with_args` and `compile`, never with the other
    flags, and never for a runtime error, whatever its text (a `loadstring`
    failure inside the script is the script's runtime error).
  - `0x08` `SCRIPT_ERROR_HANDLER`: Redis 6.2's error handler failed on the error
    value, one it cannot concatenate (`nil`, a boolean, a table, ...). `line` (9)
    and `message` (`err_handler_def:9: attempt to concatenate local 'err' (a nil
    value)`) are the handler's own, in the chunk `@err_handler_def`. Set only in
    the Redis 6.2 error model (no compat flag `0x10`), never with the other
    flags. A string error (code `ERR`, as below).
  - none of these: a string (or other value) error, or any error in the Redis 6.2
    error model but the `0x08` one. Redis sends it as `-ERR <message>` (Redis
    7's error handler wraps it as `{err='ERR ' .. tostring(err)}`; Redis 6.2 replies
    `-ERR Error running script ...`), so the host reports code `ERR` and the
    whole message, whatever its first word, `ERR` included (`error('ERR x', 0)`
    → `-ERR ERR x`, as Redis 7 sends it). The engine's own errors carry no
    `ERR ` of their own here: in the Redis 7 model they are error tables
    (`0x02`), and in Redis 6.2's they are bare (`reached lua stack limit`,
    `Script killed by fuel limit`, ...).
- `message` is cut at the first NUL, has trailing CR/LF trimmed and every
  other CR/LF mapped to a space, so it can be written into RESP as is.

## Calling Convention
`ptr_len` is the C struct `PtrLen { uint32_t ptr; uint32_t len; }`. clang's
wasm32 C ABI returns it through a hidden struct-return pointer, so at the WASM
level every `-> ptr_len` function takes an extra leading `ret_ptr` argument and
returns nothing: `eval(ptr, len)` is `eval(ret_ptr, ptr, len)`, and the host
import `host_redis_call(ptr, len)` is called as `host_redis_call(ret_ptr, ptr, len)`
and must write the 8-byte result (`ptr` then `len`, little-endian) at `ret_ptr`.

## Host Imports
The WASM module imports the following functions from the host. A host import
must never throw: an exception would unwind through the running Lua VM's WASM
frames and corrupt it. Failures are reported through the return value instead,
and the C side raises them as ordinary Lua errors.

- `host_redis_call(ptr, len) -> ptr_len`
  - Input: encoded argument array buffer.
  - Output: encoded Reply buffer. An error reply is raised as a Lua error.
    `{0,0}` raises `empty reply from host` (`{err='ERR empty reply from
    host'}` in the Redis 7 error model).

- `host_redis_pcall(ptr, len) -> ptr_len`
  - Input: encoded argument array buffer.
  - Output: encoded Reply buffer; errors are returned as error replies.

- `host_redis_log(level, ptr, len) -> ptr_len`
  - Input: log level and message bytes.
  - Output: `{0,0}` on success. On failure `len != 0` and `ptr` is an
    `alloc`'d error message (or 0 when none could be allocated); WASM frees it
    and raises it as a Lua error (in the Redis 7 error model an `{err=...}`
    table, with `ERR ` added when the message does not start with a code).

- `host_redis_setresp(version) -> ptr_len`
  - Input: the RESP version the script switched to (2 or 3), or 2 when an eval
    starts after a script that left RESP3.
  - Output: as `host_redis_log`. On failure the protocol is not switched, except
    at the start of an eval: that switch to RESP2 always happens, and WASM frees
    the message and ignores the failure.

- `host_sha1hex(ptr, len) -> ptr_len`
  - Input: raw bytes.
  - Output: 40-byte lowercase hex string as bytes. `{0,0}` raises
    `sha1hex failed`, like `host_redis_call`'s `{0,0}`.

- `host_redis_props() -> ptr_len`
  - Output: encoded redisProps blob applied to the `redis` table at `init`/
    `reset`, or `{0,0}` for none (see [redisProps Encoding](#redisprops-encoding)).

- `host_redis_prop_call(id, ptr, len) -> ptr_len`
  - Calls a host function of the redisProps blob.
  - Input: the function's id and the encoded arguments (see
    [redisProps Encoding](#redisprops-encoding)).
  - Output: encoded Reply buffer. An error reply is raised as a Lua error, like
    a `host_redis_log` failure. `{0,0}` means the function returns no value.
    `ptr == 0` with `len != 0` raises `host callback failed`.

## WASM Exports
The WASM module exports the following functions:

- `abi_version() -> int`
  - Returns the ABI version of the binary (see [Versioning](#versioning)).
    Works at any time, without a VM. Its name and signature never change, so
    that every loader can ask any binary.

- `init() -> int`
  - Initializes the Lua VM and preloads modules. Returns 0, or -1 while an
    eval is active or when the VM could not be built.

- `reset() -> int`
  - Replaces the Lua VM with a fresh one (`LuaEngine.reset()`). Limits and
    compat flags are kept, props are fetched again through `host_redis_props`,
    and a missing VM (a failed build, or after `close_vm`) is rebuilt. Returns
    0, or -1 while an eval is active or when the VM could not be built.

- `close_vm() -> int`
  - Closes the Lua VM for good (`LuaEngine.dispose()`); later evals reply
    `ERR Lua VM not initialized`. Idempotent. Returns 0, or -1 while an eval
    is active.

- `eval(ptr, len) -> ptr_len`
  - Evaluates a Lua script buffer and returns encoded Reply.

- `eval_with_args(script_ptr, script_len, args_ptr, args_len, keys_count) -> ptr_len`
  - Evaluates a Lua script buffer with binary-safe KEYS/ARGV provided by the host.

- `compile(ptr, len) -> ptr_len`
  - Compiles a Lua script buffer without running it (`LuaEngine.compile()`,
    for a host's `SCRIPT LOAD`). Returns an encoded null (0x00) when it
    compiles, else the script error `eval` would give for it (0x06 with
    `SCRIPT_ERROR_COMPILE`). The compiled script is kept in the engine's script
    cache, as `eval` does, so a later `eval` of the same bytes does not parse it
    again (see [limits.md](limits.md#script-cache)). No script code runs, no
    fuel is charged, KEYS/ARGV and the Lua stack are untouched. Like
    `eval`, it replies with a plain error (0x05) for a bad shebang line
    (`ERR Unexpected flag in script shebang: x`), while an eval is active
    (`ERR nested eval is not supported: a script is already running`) or when
    there is no VM (`ERR Lua VM not initialized`).

- `script_flags(ptr, len) -> int`
  - Parses the shebang line of a Lua script buffer (`LuaEngine.scriptFlags()`).
    Returns a bitmask of its flags: `0x01` `no-writes`, `0x02` `allow-oom`,
    `0x04` `allow-stale`, `0x08` `no-cluster`, `0x10` `allow-cross-slot-keys`
    (0 for a shebang without flags). Returns -1 when the script has no shebang
    line, a bad one, or the compat flags have no `0x80`; -2 when the heap has no
    room to parse the line. Does not touch the VM, so it works while an eval is
    active and without a VM.

- `alloc(size) -> ptr`
  - Allocates `size` bytes in linear memory. The heap is fixed-size (64 MB)
    and the module is linked with `-sABORTING_MALLOC=0`, so an exhausted heap
    returns 0, which callers must treat as an allocation failure (the engine
    throws a recoverable `RangeError`). A Lua script exhausting the heap gets
    an ordinary `not enough memory` error; the runtime runs a full garbage
    collection after any `eval` that leaves more than 16 MB of Lua memory in
    use (and rebuilds the VM if that collection runs out of memory). Every Lua
    call on the eval path runs protected; a `lua_atpanic` handler turns an
    error that still escapes into an error reply and a rebuilt VM. `cmsgpack`
    allocates without NULL checks, so it is compiled
    (`wasm/src/lua_cmsgpack_checked.c`) against an allocator that raises the
    same `not enough memory` error. An exception thrown *from* `alloc` (or any
    other export) unwound WASM frames without their cleanup, so the engine
    treats it as fatal and refuses further evaluations.

- `free_mem(ptr)`
  - Frees memory allocated by `alloc` or reply buffers.

- `set_limits(max_fuel, max_reply_bytes, max_arg_bytes) -> void`
  - Sets optional runtime limits. A `max_reply_bytes` or `max_arg_bytes` of 0
    disables that limit; a `max_fuel` of 0 keeps the current fuel budget
    (10,000,000 instructions by default).

- `set_compat(flags) -> void`
  - Selects the version-dependent behaviors, as a bitmask of the flags below. Call it
    before `init`.

    | Flag | Behavior | `compat` key |
    |---|---|---|
    | `0x01` | `print` global | `print` |
    | `0x02` | sandboxed `os` library | `os` |
    | `0x04` | `server` alias of `redis` | `serverAlias` |
    | `0x08` | reseed `math.random` before every script | `reseedRandom` |
    | `0x10` | Redis 7 error model | `tableErrors` |
    | `0x20` | `Invalid debug level.` wording (`redis-6.2`, `redis-7.0`, `redis-7.2`) | none |
    | `0x40` | Valkey wording | none |
    | `0x80` | `#!lua` shebang line | `shebang` |
    | `0x100` | Valkey 9.0 shebang rules | none |
    | `0x200` | `%.17g` number arguments | `numberArgFormat: "%.17g"` |
    | `0x400` | shortest number arguments, integers too | `numberArgFormat: "shortest-no-int"` |

## Argument Encoding
Arguments to `host_redis_call`, `host_redis_pcall`, and `eval_with_args` are encoded as:

```
struct ArgArray {
  uint32_t count;
  ArgEntry entries[count];
}

struct ArgEntry {
  uint32_t len;
  uint8_t bytes[len];
}
```

- Argument values are raw byte arrays.
- No UTF-8 validation is performed.

## redisProps Encoding
The `host_redis_props` blob is a u32 count, then one entry per member:

```
struct PropEntry {
  uint32_t name_len;
  uint8_t name[name_len];
  uint8_t kind;   // 0 = field, 1 = function
  uint8_t vtype;
  uint8_t payload[];
}
```

The arguments of `host_redis_prop_call` are a u32 count, then a `vtype` and its
payload per argument.

| vtype | Value | Payload | Where |
|---|---|---|---|
| 0 | none (`nil`) | empty | both |
| 1 | boolean | u8 | both |
| 2 | number | f64 | both |
| 3 | string | u32 length, bytes | both |
| 4 | host function | u32 id, passed to `host_redis_prop_call` | blob, kind 1 only |
| 5 | any other Lua value | its type name: u32 length, bytes | arguments only |

A function (kind 1) with vtype 0 to 3 ignores its arguments and returns the value
(nothing for vtype 0). A malformed blob, an unknown vtype included, makes `init` /
`reset` return -1.

## Endianness
- All integers are little-endian.

## Errors
- Errors inside Lua script must be returned as `error` reply type.
- Host-side failures must map to `error` replies with Redis-like error strings.

## Versioning
- ABI version: 6
  - 6: the `host_redis_prop_call` import, and vtype 4 (host function) in the
    `host_redis_props` blob. The compat flags `0x200` and `0x400` select the
    format of number arguments (see [compat.md](compat.md#number-arguments)); a
    module that does not know them ignores them. The script error flag
    `SCRIPT_ERROR_HANDLER` (`0x08`); a module that does not know it never sets
    it. The `abi_version` export, for the check below.
  - 5: the `script_flags` export. With compat flag `0x80`, `eval`,
    `eval_with_args` and `compile` skip a `#!lua` shebang line, and reply with a
    plain error (0x05) when it is bad.
  - 4: compile errors carry `SCRIPT_ERROR_COMPILE` (`0x04`), and the `compile`
    export compiles a script without running it.
  - 3: an engine error (`SCRIPT_ERROR_ENGINE`) carries its kind and name in
    fields of their own, and its message is the Redis-worded one.
  - 2: the script error (0x06) payload carries a `flags` byte after `line`.
  - 1: `host_redis_log`/`host_redis_setresp` return a failure `ptr_len`.
- Breaking changes require incrementing ABI version and updating `abi.h`,
  together with `SUPPORTED_ABI_VERSION` in `src/loader-core.ts`.
- When a binary is loaded, the loader calls `abi_version` before any other
  export:
  - a version newer than `SUPPORTED_ABI_VERSION` is rejected: creating the
    engine throws an `Error` that names both versions;
  - an older version is accepted, and so is a binary without the export (built
    before it existed). The engine detects the optional exports such a binary
    lacks, but does not translate an older encoding. An older binary also needs the
    `redis_lua.mjs` it was built with: the glue of another build may not provide its
    imports.
- The check needs an instance, so a newer binary with an import that this
  package does not provide fails to instantiate instead (`Failed to instantiate
  redis_lua.wasm: ...`).
