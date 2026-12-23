# Redis Lua Compatibility Scope

## Target
- Redis version: the `valkey-8.0` behavior by default, with Redis wording in some
  errors; Redis 6.2–8.0 and Valkey 8.0–9.0 through
  [compatibility profiles](#compatibility-profiles)
- Lua version: 5.1 (from the vendored Valkey 8.0.11 sources)
- Host: Node.js and browsers

## Supported Redis Lua APIs
- `redis.call`
- `redis.pcall`
- `redis.log`
- `redis.sha1hex`
- `redis.error_reply`
- `redis.status_reply`
- `redis.setresp` (RESP2 and RESP3)

## Supported Redis Lua Modules
- `cjson`
- `cmsgpack`
- `struct`
- `bit`

## Exclusions
- Debug and REPL helpers: `redis.debug`, `redis.breakpoint`.
- Redis function library helpers: `redis.register_function` and related APIs.
- The Redis Modules API (not yet supported).
- Any OS, IO, or time-dependent Lua libraries (the `os` library, where a
  profile enables it, is sandboxed to `os.clock` as in Redis).

## Compatibility Profiles

The `profile` option (of `LuaEngine.create`, `LuaEngine.createStandalone` and the
deprecated `load()`) selects the Lua sandbox behaviors that differ across
Redis/Valkey versions, and `compat` overrides single flags on top of it. The
engine passes them to the WASM module as a bitmask (`set_compat`):

| Flag (`compat` key) | WASM bit | `redis-6.2` | `redis-7.0` / `redis-7.2` | `redis-7.4` / `redis-8.0` | `valkey-8.0` / `valkey-9.0` | no profile |
|---|---|---|---|---|---|---|
| `print` global (`print`) | `0x01` | on | off | off | off | off |
| sandboxed `os` library (`os`) | `0x02` | off | off | on | on | on |
| `server` alias of `redis` (`serverAlias`) | `0x04` | off | off | off | on | on |
| reseed `math.random` before every script (`reseedRandom`) | `0x08` | on | off | off | off | off |
| Redis 7 error model (`tableErrors`) | `0x10` | off | on | on | on | on |
| `#!lua` shebang line (`shebang`) | `0x80` | off | on | on | on | on |
| `Invalid debug level.` wording (profile only) | `0x20` | on | on | off | off | off |
| Valkey wording (profile only) | `0x40` | off | off | off | on | off |
| Valkey 9.0 shebang rules (profile only) | `0x100` | off | off | off | `valkey-9.0` only | off |
| `%.17g` number arguments (`numberArgFormat: "%.17g"`) | `0x200` | on | `redis-7.0` only | off | off | off |
| shortest number arguments, integers too (`numberArgFormat: "shortest-no-int"`) | `0x400` | off | off | off | off | off |

`LuaEngine.create`, `LuaEngine.createStandalone` and `load()` throw a
`RangeError` for an unknown `profile`, a flag that is not a boolean and an unknown
`numberArgFormat`. `undefined` means "not set": `profile: undefined` is no profile,
and a `compat` key set to `undefined` keeps the profile's value.

Profiles in the same column behave identically, except that `redis-7.0` formats
number arguments differently from `redis-7.2` (see
[Number arguments](#number-arguments)) and `valkey-9.0` reads a shebang line
differently (see [Shebang lines](#shebang-lines)). With no profile the behavior
is that of `valkey-8.0`, except for the wording: the `redis.log` arity error
names `redis.log()` and a bad `redis.call` / `redis.pcall` argument says `Lua
redis lib command arguments ...`, as in Redis 7.4+. The bits marked
"profile only" have no `compat` override.

## Number arguments

`redis.call` and `redis.pcall` turn a Lua number argument into text, and the text
depends on the version. `compat.numberArgFormat` selects it:

| Lua number | `"%.17g"` | `"shortest-no-int"` | `"shortest"` |
|---|---|---|---|
| used by | Redis 6.2, 7.0 | Redis 7.2.0–7.2.4 | Redis 7.2.5+, Valkey |
| profiles | `redis-6.2`, `redis-7.0` | none, override only | all others, and no profile |
| `3` | `3` | `3` | `3` |
| `0.1` | `0.10000000000000001` | `0.1` | `0.1` |
| `1/3` | `0.33333333333333331` | `0.3333333333333333` | `0.3333333333333333` |
| `1e15` | `1000000000000000` | `1e+15` | `1000000000000000` |
| `1e17` | `1e+17` | `1e+17` | `100000000000000000` |
| `2^53` | `9007199254740992` | `9007199254740992` | `9007199254740992` |
| `2^62` | `4.6116860184273879e+18` | `4611686018427388000` | `4611686018427387904` |
| `1e-7` | `9.9999999999999995e-08` | `1e-7` | `1e-7` |
| `-0` | `-0` | `-0` | `0` |
| `1/0`, `-1/0` | `inf`, `-inf` | `inf`, `-inf` | `inf`, `-inf` |
| `0/0` | `nan` or `-nan` | `nan` or `-nan` | `nan` or `-nan` |

- `"%.17g"` is C's `printf` format.
- `"shortest-no-int"` is the shortest text that reads back as the same number.
- `"shortest"` is the same, except that integral values up to 2^62 in magnitude
  are plain integers.
- `redis-7.2` follows 7.2.5 and later. To emulate 7.2.0–7.2.4, use
  `profile: "redis-7.2"` with `compat: { numberArgFormat: "shortest-no-int" }`.
- x86-64 servers send `-nan` for `0/0` and `nan` for `-(0/0)`. The engine sends one
  of each too, but which is which depends on the machine it runs on.
- `tostring` and `..` do not change: they use Lua's own `%.14g` in every version.

## Shebang lines

From Redis 7.0 on, a script may start with a line that names its engine and
flags:

```
#!lua flags=no-writes,allow-stale
return redis.call('get', KEYS[1])
```

- The script must start with `#!`. The line is skipped, and its newline is kept,
  so line numbers in errors count it. `meta.sha` covers the whole body.
- It is split like command arguments (quotes and escapes work). The only option is
  `flags=`, with `no-writes`, `allow-oom`, `allow-stale`, `no-cluster` and
  `allow-cross-slot-keys`.
- A bad line is an error of its own, see
  [errors.md](errors.md#shebang-errors).
- The engine does not enforce flags. The host reads them with
  `engine.scriptFlags(script)`, see
  [host-interface.md](host-interface.md#script-flags).
- `redis-6.2` has no shebangs: the line is a syntax error near `#`. Override with
  `compat.shebang`.

Redis 7.0 to 8.0 and Valkey 8.0 behave the same. `valkey-9.0` differs in the
following, and nothing overrides it:

| | up to Redis 8.0 / Valkey 8.0 | Valkey 9.0 |
|---|---|---|
| unknown engine | `Unexpected engine in script shebang: #!x` | `Could not find scripting engine 'x'` |
| engine name | exactly `lua` | any case (`#!LUA`) |
| checked first | the engine | the options |
| text right after a closing quote | `Invalid engine in script shebang` | part of the same argument |

One difference is not emulated. Valkey 9.0 drops every raw `0xff` byte from the
line before it checks the engine, the options and the flags (seen on x86-64; an
escaped `"\xff"` is kept). So it can accept a line that `valkey-9.0` rejects, such
as `flags=no-writes` with a `0xff` byte inside. The engine keeps the byte.

## Host-Injectable `redis.*` Props

The engine ships **none** of the version-specific `redis.*` members by default (a
blank slate) — there is no bundled `REDIS_VERSION`, and `redis.replicate_commands()`
etc. do not exist unless the host adds them. A host that needs them supplies the
`redisProps` option (see [README](../README.md#add-redis-constants-and-stubs)):

- `REDIS_VERSION`, `REDIS_VERSION_NUM` — version constants.
- `REPL_ALL`, `REPL_AOF`, `REPL_SLAVE`, `REPL_REPLICA`, `REPL_NONE` — replication
  flag constants.
- `replicate_commands` — stub function, typically `{ returns: true }`. Redis 6.2
  returns false once the script has written; that takes a host function (`{ call }`).
- `set_repl` / `get_repl` — stub functions, typically `{ returns: null }` (noop) /
  `{ returns: <flag> }`. Redis's `set_repl` checks its argument; to do the same, use
  `{ call }`.

`redisProps` supports three shapes per member: `{ value }` for a constant field,
`{ returns }` for a stub function that ignores its arguments and returns the given
constant (`returns: null` makes it return nothing), or `{ call }` for a host
function that gets the Lua arguments (see
[host-interface.md](host-interface.md#host-functions-on-the-redis-table)).
`server`, where the profile enables it (`serverAlias`), is an alias of `redis`
(same table, same injected props) — it is not configured through `redisProps`.
Numeric values follow Redis's number semantics: a Lua number returned from a script is truncated to
an integer, so a non-integer numeric prop reads back truncated.

## Determinism and Sandbox Rules
- No file, OS, or network access.
- No clock or time APIs available in Lua.
- `math.random` and `math.randomseed` use Redis's PRNG (the rand48 generator, `serverLrand48` in
  `vendor/valkey/src/rand.c`), so a given seed yields the same numbers as a real
  server. As in Redis 7.0+ and Valkey, one sequence runs across scripts: a new
  engine starts where a freshly started server does (the first
  `math.random(1,1000000)` is `396465`), `reset()` does not restart it, and
  `math.randomseed(n)` also sets it for the scripts that follow. The
  `redis-6.2` profile (`reseedRandom` override) reseeds with `0` before every
  script, like Redis 6.2, so every script sees the same sequence (first
  `math.random(1,1000000)` is `170829`). Redis 6.2's reseed from
  `redis.replicate_commands()` is not emulated (that function is not provided).
- No other randomness unless explicitly injected by the host.
- No native extensions beyond the supported Redis modules.

## Errors
- Redis 7.0+ error model (every profile except `redis-6.2`): `redis.call` and
  the other `redis.*` functions raise `{err=...}` tables, and the global `pcall`
  returns the `err` string of a caught error table. `redis-6.2` raises plain
  strings. Override with `compat.tableErrors`.
- `redis.error_reply`, `redis.status_reply`, `redis.call` / `redis.pcall`,
  `redis.log` and `redis.sha1hex` follow the profile, checked against each
  version's source (`src/scripting.c` in 6.2, `src/script_lua.c` later):
  - with the Redis 7.0+ error model, `redis.error_reply` derives the code
    (`'foo'` → `ERR foo`, `'-ERR x'` → `ERR x`), a bad `error_reply` /
    `status_reply` call (anything but one string argument) returns
    `{err='ERR wrong number or type of arguments'}`, and `redis.log`,
    `redis.setresp` and `redis.sha1hex` errors carry the `ERR` code; Redis 6.2
    returns the `error_reply` string unchanged, positions a bad `error_reply` /
    `status_reply` call as
    `@user_script: <line>: wrong number or type of arguments`, and raises
    `redis.log`, `redis.setresp` and `redis.sha1hex` argument errors without a
    code or position. These follow `compat.tableErrors`.
  - `redis.sha1hex` with no argument or more than one raises
    `wrong number of arguments` (`ERR`-coded in the Redis 7.0+ error model).
    Its one argument is read with `lua_tolstring` in every version, so `nil`,
    a boolean or a table hashes as the empty string, with no error.
  - a `redis.pcall` argument that is not a string or number returns (does not
    raise) `{err='ERR Lua redis lib command arguments must be strings or
    integers'}` (Redis 7.x/8.0 profiles, no profile), `{err='ERR Command
    arguments must be strings or integers'}` (Valkey profiles), or, without
    table errors, `{err='@user_script: <line>: Lua redis() command arguments
    must be strings or integers'}` (Redis 6.2). `redis.call` raises that error
    instead (the table, or Redis 6.2's string), so a script that catches it
    (`pcall(redis.call, 'set', 'k', {})`) sees the same message, `=[C]: -1: ...`
    in Redis 6.2 when `pcall` calls `redis.call` directly. Uncaught, the host
    gets it as the `command-arg-type` engine error, which it words.
  - `redis.call()` without arguments raises, and `redis.pcall()` returns, `ERR
    Please specify at least one argument for this redis lib call` (Redis
    7.x/8.0 profiles, no profile), `ERR Please specify at least one argument
    for this call` (Valkey profiles), or, without table errors, `@user_script:
    <line>: Please specify at least one argument for redis.call()` (Redis 6.2,
    which names `redis.call()` for `redis.pcall()` too). The host is not
    called, and the error is an ordinary one, with no `meta.kind`.
  - a read of a nonexistent global raises
    `user_script:<line>: Script attempted to access nonexistent global variable
    '<name>'` in every profile, which is what a script that catches it sees;
    uncaught, the host gets the `global-read` engine error. A key that is not
    a string or number (`_G[true]`) raises Redis's ordinary
    `user_script:<line>: Second argument to luaProtectedTableError must be a
    string or number` instead.
  - an invalid `redis.log` level is `Invalid debug level.` on `redis-6.2`,
    `redis-7.0` and `redis-7.2`, and `Invalid log level.` on `redis-7.4`,
    `redis-8.0` and the Valkey profiles (redis/redis#12636);
  - the Valkey profiles name `server.log()` in the arity error
    (`server.log() requires two arguments or more.`), the Redis ones
    `redis.log()`.
  - `redis.setresp` with no argument or more than one raises
    `server.setresp() requires one argument.` on the Valkey profiles and
    `redis.setresp() requires one argument.` on the Redis ones. Its one argument
    is read with `lua_tonumber` and truncated in every version, so `3.7` and
    `'3'` select RESP3, and anything that does not give 2 or 3 (`nil`, `'abc'`,
    `4`) raises `RESP version must be 2 or 3.`
  - The `Invalid debug level.` / `Invalid log level.` choice and the Valkey
    wording (`server.log()`, `server.setresp()`, `Command arguments ...`, `...
    for this call`) follow the profile only (there is no override); with no
    profile it is the Redis 7.4+ wording (`redis.log()`, `redis.setresp()`,
    `Invalid log level.`, `Lua redis lib command arguments ...`, `... for this
    redis lib call`). The Redis 6.2
    `redis.pcall` form (`@user_script: <line>: Lua redis() ...`, `... for
    redis.call()`) follows `compat.tableErrors` instead, like the other 6.2
    forms above: `redis-8.0` or `valkey-8.0` with `tableErrors: false` gets it,
    and `redis-6.2` with `tableErrors: true` gets `ERR Lua redis lib ...`.
- An uncaught error table is reported by its `err` field, like Redis 7.0+'s
  `luaExtractErrorInformation`, and `nil` or a boolean as `tostring` gives it.
  Redis 6.2's error handler fails on all of these, and `redis-6.2` reports that
  failure, as Redis 6.2.7+ does; see
  [errors.md](errors.md#error-values-redis-62-cannot-report). This follows
  `compat.tableErrors`.
- Script timeouts are an instruction budget (`maxFuel`), not a wall-clock
  `lua-time-limit`; see [limits](limits.md).
- What the host receives for each error, and the `meta` it carries, is in
  [errors.md](errors.md).

### `redis.log` wording

The `redis.log` argument errors follow the `profile`, as in each version's
source:

| profile | arity error | level error | `ERR` code |
|---|---|---|---|
| `redis-6.2` | `redis.log() requires ...` | `Invalid debug level.` | no |
| `redis-7.0`, `redis-7.2` | `redis.log() requires ...` | `Invalid debug level.` | yes |
| `redis-7.4`, `redis-8.0`, no profile | `redis.log() requires ...` | `Invalid log level.` | yes |
| `valkey-8.0`, `valkey-9.0` | `server.log() requires ...` | `Invalid log level.` | yes |

The `ERR` code came with the Redis 7 error model, so it follows
`compat.tableErrors`; the wording itself follows the profile only.

### Number arguments to `redis.call`

Number arguments are formatted like Redis 7.4+ for every profile; see
[host-interface.md](host-interface.md#rediscall) for the exact rules and how
older versions differ.

## Compatibility Criteria
- Return values and errors match Redis 7 behavior for the supported surface.
- All input and output are binary-safe (no UTF-16 string assumptions).
- Error messages and type coercion follow Redis 7 rules.
- RESP3 booleans, doubles, maps, sets, big numbers, and verbatim strings are
  supported for Lua returns and host replies. RESP3 push is not a Lua return type.
