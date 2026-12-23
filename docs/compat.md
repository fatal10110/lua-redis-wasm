# Redis and Valkey compatibility

What scripts can use, and how the engine follows the differences between Redis 6.2 to
8.0 and Valkey 8.0 to 9.0. The README has the
[short version](../README.md#pick-a-redisvalkey-compatibility-profile).

- [What scripts can use](#what-scripts-can-use)
- [Compatibility profiles](#compatibility-profiles): the `profile` and `compat` options
- [Number arguments](#number-arguments) of `redis.call`
- [Shebang lines](#shebang-lines): `#!lua flags=...`
- [Random numbers](#random-numbers)
- [Members your host adds to `redis`](#members-your-host-adds-to-redis)
- [Errors](#errors): the wording of each version

## What scripts can use

The engine is the Lua 5.1 of Valkey 8.0.11, with the sandbox Redis and Valkey set up.

| | Members |
|---|---|
| `redis` | `call`, `pcall`, `log`, `sha1hex`, `error_reply`, `status_reply`, `setresp`, `LOG_DEBUG`, `LOG_VERBOSE`, `LOG_NOTICE`, `LOG_WARNING` |
| Redis libraries | `cjson`, `cmsgpack`, `struct`, `bit` |
| Lua libraries | `string`, `table`, `math`, `coroutine`; `os` with only `os.clock`, depending on the profile |
| Lua functions | `assert`, `collectgarbage`, `error`, `gcinfo`, `getmetatable`, `ipairs`, `load`, `loadstring`, `next`, `pairs`, `pcall`, `rawequal`, `rawget`, `rawset`, `select`, `setmetatable`, `tonumber`, `tostring`, `type`, `unpack`, `xpcall`; `print` with `redis-6.2` |
| Other globals | `KEYS`, `ARGV`, `_G`, `_VERSION`; `server`, depending on the profile |

As in Redis:

- Scripts have no file, network or operating system access.
- Globals are locked: a script can neither create nor change one, and reading one that
  does not exist is an error.
- All strings are bytes. Nothing is converted to or from UTF-16.

Not supported:

- Redis Functions: `redis.register_function` and related functions.
- The Lua debugger: `redis.debug` and `redis.breakpoint`.
- The Redis Modules API.
- RESP3 push replies. The other RESP3 types work in both directions: booleans, doubles,
  maps, sets, big numbers and verbatim strings.

A script is stopped by an instruction budget, not by a time limit such as
`busy-reply-threshold`; see [limits.md](limits.md).

## Compatibility profiles

`profile` selects a version, and `compat` changes single behaviors on top of it. Both are
options of `LuaEngine.create` and `LuaEngine.createStandalone`.

| Behavior | `compat` key | `redis-6.2` | `redis-7.0` | `redis-7.2` | `redis-7.4`, `redis-8.0` | `valkey-8.0`, `valkey-9.0` | no profile |
|---|---|---|---|---|---|---|---|
| `print` exists | `print` | yes | no | no | no | no | no |
| `os.clock` exists | `os` | no | no | no | yes | yes | yes |
| `server` is an alias of `redis` | `serverAlias` | no | no | no | no | yes | yes |
| `math.random` restarts with every script | `reseedRandom` | yes | no | no | no | no | no |
| errors are `{err=...}` tables in scripts | `tableErrors` | no | yes | yes | yes | yes | yes |
| `#!lua flags=...` lines | `shebang` | no | yes | yes | yes | yes | yes |
| `redis.call` number format | `numberArgFormat` | `"%.17g"` | `"%.17g"` | `"shortest"` | `"shortest"` | `"shortest"` | `"shortest"` |
| wording of some errors | none | [6.2](#errors) | [Redis](#errors) | [Redis](#errors) | [Redis](#errors) | [Valkey](#errors) | [Redis](#errors) |

- `redis-7.4` and `redis-8.0` behave the same. `valkey-9.0` differs from `valkey-8.0`
  only in how it reads a [shebang line](#shebang-lines).
- With no profile the engine behaves like `valkey-8.0`, but with the error wording of
  Redis 7.4 and later.
- An unknown `profile`, a `compat` flag that is not a boolean and an unknown
  `numberArgFormat` throw a `RangeError` when the engine is created. `undefined` means
  "not set": the default profile, or the profile's value.

## Number arguments

`redis.call` and `redis.pcall` turn a Lua number argument into text, and the text
depends on the version. The profile selects it, or `compat.numberArgFormat` directly:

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

## Random numbers

`math.random` and `math.randomseed` use Redis's own generator, so a seed gives the same
numbers as on a real server.

- **Redis 7.0 and later, Valkey, and no profile:** one sequence runs across scripts. A new
  engine starts where a freshly started server does (the first `math.random(1,1000000)` is
  `396465`), and `math.randomseed(n)` also sets the sequence for the scripts that follow.
  `engine.reset()` does not restart it.
- **`redis-6.2`** (or `compat.reseedRandom`): the generator is reseeded with `0` before
  every script, so every script sees the same numbers (the first
  `math.random(1,1000000)` is `170829`). Redis 6.2 also reseeds when a script calls
  `redis.replicate_commands()`; that is not emulated.

## Members your host adds to `redis`

Some members of `redis` depend on the server's version or state, so the engine defines
none of them. A script that needs one gets it through the
[`redisProps`](../README.md#add-redis-constants-and-functions) option:

| Member | Typical value |
|---|---|
| `REDIS_VERSION`, `REDIS_VERSION_NUM` | `{ value }` with the version you emulate |
| `REPL_ALL`, `REPL_AOF`, `REPL_SLAVE`, `REPL_REPLICA`, `REPL_NONE` | `{ value }` with the flag |
| `replicate_commands` | `{ returns: true }`. Redis 6.2 returns false once the script has written; that takes a host function (`{ call }`). |
| `set_repl` | `{ returns: null }`, which does nothing. Redis checks the argument; to do the same, use `{ call }`. |

- `{ value }` is a constant, `{ returns }` a function that ignores its arguments, and
  `{ call }` a function in your host (see
  [host-interface.md](host-interface.md#host-functions-on-the-redis-table)).
- `server`, where the profile has it, is the same table and shows the same members.
- A script that returns a number returns an integer, as in Redis. So a prop with the value
  `1.5` reads as `1.5` in the script but comes back as `1`.

## Errors

This section lists the messages scripts see. What your host receives for each error, and
how to write it to a client, is in [errors.md](errors.md).

Two things decide the text:

- **The error model** (`compat.tableErrors`). From Redis 7.0 on, `redis.call` and the
  other `redis.*` functions raise `{err=...}` tables, `pcall` gives the script their `err`
  text, and that text starts with an error code such as `ERR`. Redis 6.2 raises plain
  strings, without a code.
- **The profile's wording**, which has no `compat` key.

| In the script | `redis-6.2` | Redis 7.0 and later, no profile | Valkey |
|---|---|---|---|
| `redis.call()` or `redis.pcall()` without arguments | `@user_script: 1: Please specify at least one argument for redis.call()` | `ERR Please specify at least one argument for this redis lib call` | `ERR Please specify at least one argument for this call` |
| a `redis.call` or `redis.pcall` argument that is not a string or number | `@user_script: 1: Lua redis() command arguments must be strings or integers` | `ERR Lua redis lib command arguments must be strings or integers` | `ERR Command arguments must be strings or integers` |
| `redis.setresp()` without or with several arguments | `redis.setresp() requires one argument.` | `ERR redis.setresp() requires one argument.` | `ERR server.setresp() requires one argument.` |
| `redis.setresp(4)` | `RESP version must be 2 or 3.` | `ERR RESP version must be 2 or 3.` | same as Redis |
| `redis.sha1hex()` without or with several arguments | `wrong number of arguments` | `ERR wrong number of arguments` | same as Redis |
| `redis.error_reply(1)`, `redis.status_reply()` (returned, not raised) | `@user_script: 1: wrong number or type of arguments` | `ERR wrong number or type of arguments` | same as Redis |
| reading an undefined global `x` | `user_script:1: Script attempted to access nonexistent global variable 'x'` | same | same |

`1` stands for the line of the call.

- The texts in the `redis-6.2` column, and the missing `ERR`, follow
  `compat.tableErrors`, so any profile with `tableErrors: false` has them. The difference
  between the Redis and Valkey columns follows the profile; with a Valkey profile and
  `tableErrors: false`, `redis.setresp()` still says `server.setresp()`.
- `redis.pcall` returns the error of its row, `redis.call` raises it. In Redis 6.2 the
  position is that of the caller, so `pcall(redis.call, 'set', 'k', {})` gives
  `=[C]: -1: Lua redis() command arguments ...`.
- Your host is not called for the first two rows.
- `redis.setresp` converts its argument like Lua does and truncates it: `3.7` and `'3'`
  select RESP3.
- `redis.sha1hex` hashes a number as its text, and `nil`, a boolean or a table as the
  empty string.
- `redis.error_reply('foo')` gives `ERR foo`, and `redis.error_reply('-ERR x')` gives
  `ERR x`. Redis 6.2 returns the text unchanged.
- An undefined global whose name is not a string or number (`_G[true]`) raises
  `user_script:1: Second argument to luaProtectedTableError must be a string or number`.
- An uncaught `error()` with a table, `nil` or a boolean differs in Redis 6.2; see
  [errors.md](errors.md#error-values-redis-62-cannot-report).

### `redis.log` wording

| Profile | Fewer than two arguments | Level outside 0 to 3 |
|---|---|---|
| `redis-6.2` | `redis.log() requires two arguments or more.` | `Invalid debug level.` |
| `redis-7.0`, `redis-7.2` | `ERR redis.log() requires two arguments or more.` | `ERR Invalid debug level.` |
| `redis-7.4`, `redis-8.0`, no profile | `ERR redis.log() requires two arguments or more.` | `ERR Invalid log level.` |
| `valkey-8.0`, `valkey-9.0` | `ERR server.log() requires two arguments or more.` | `ERR Invalid log level.` |

A level that is not a number is `First argument must be a number (log level).` in every
version, with `ERR` from Redis 7.0 on. The `ERR` follows `compat.tableErrors`, the rest
the profile.
