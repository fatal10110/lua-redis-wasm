# Host Interface Contract

This document describes the callbacks a host implements for the engine. The
README's [Connect `redis.call` to your data](../README.md#connect-rediscall-to-your-data)
section is the short version.

## Overview
- The engine calls host functions to implement `redis.call`, `redis.pcall`,
  `redis.log` and (optionally) to report `redis.setresp`.
- All arguments are binary-safe and passed as `Buffer` values.
- Replies must be shaped as Redis-compatible reply values (`ReplyValue`).
- Host callbacks run synchronously, inside the running script.
- `redisProps` can add host functions to the `redis` table (see
  [Host functions on the `redis` table](#host-functions-on-the-redis-table)).

## RedisHost

```ts
export type RedisCallContext = {
  readonly source: Buffer; // caller's chunk source, e.g. "@user_script"
  line: number;            // caller's line; -1 for a C caller, 0 when unknown
};

export type RedisCallHandler = (args: Buffer[], ctx?: RedisCallContext) => ReplyValue;
export type RedisLogHandler = (level: number, message: Buffer) => void;

export type RedisHost = {
  redisCall: RedisCallHandler;
  redisPcall: RedisCallHandler;
  log: RedisLogHandler;
  onSetResp?: (version: 2 | 3) => void;
};
```

`LuaEngine.create` and the deprecated `module.create` check the host first: they
throw a `TypeError` that names the problem when it is missing, when `redisCall`,
`redisPcall` or `log` is not a function, or when `onSetResp` is set and is not
one (`host.redisPcall must be a function, got undefined`). The module is not used
up by that, so `create` can be called again.

The host reply ABI supports RESP2 replies plus RESP3 booleans, doubles, maps,
sets, big numbers, and verbatim strings. Push replies are not representable.

### redisCall
- Invoked for `redis.call(...)`.
- Receives the command name and arguments as `Buffer[]`.
- Returns a `ReplyValue`. To fail the command, return `{ err, code? }` or
  throw. `redis.call` raises the error in the script (see
  [errors.md](errors.md#errors-inside-the-script)).
- A thrown exception becomes an error reply carrying its message. When the
  message does not start with an uppercase error code, the generic `ERR` code
  is added (`throw new Error("oops")` → `ERR oops`, like Redis's
  `addReplyError`). A returned `{ err }` reply is passed on as is.
- `args` is never empty. A `redis.call()` / `redis.pcall()` without arguments
  does not reach the host: the engine raises (or, for `redis.pcall`, returns)
  the server's `Please specify at least one argument ...` error, worded by the
  profile (see [compat.md](compat.md)).

Number arguments are formatted like Redis 7.2.5+ and Valkey (`luaArgsToRedisArgv`),
not with Lua's lossy `%.14g`: integral values up to 2^62 in magnitude as plain
integers (`1e15` → `1000000000000000`, `-0.0` → `0`), everything else in the
shortest round-trip form (`0.1+0.2` → `0.30000000000000004`, `1e300` → `1e+300`,
`1/0` → `inf`, `0/0` → `nan` or `-nan`). The `redis-6.2` and `redis-7.0` profiles
use `%.17g` as those versions do (`3.3` → `3.2999999999999998`), and
`compat.numberArgFormat` selects a format directly, including the one of Redis
7.2.0–7.2.4 (`1e15` → `1e+15`). See [compat.md](compat.md#number-arguments).

### redisPcall
- Invoked for `redis.pcall(...)`.
- Receives the command name and arguments as `Buffer[]`.
- Should return `{ err: Buffer, code?: Buffer }` instead of throwing, to match
  Redis. A throw is still caught and returned to the script as an error table.

### Call context
Both handlers, and `redisProps` host functions, receive `ctx: { source, line }`,
the caller of `redis.call`/`redis.pcall` or of the function, exactly as Redis
6.2's `luaPushError` sees it (stack level 1): `source` (a `Buffer`) is
`"@user_script"` for the script, the chunk for `loadstring` code, or `"=[C]"`
(line `-1`) for a C caller such as `pcall(redis.pcall, ...)`. `source` is empty
when unknown.

Use it to emit Redis 6.2's pcall error prefix, keeping `source` as bytes (a
template literal would UTF-8-decode it):

```ts
const prefixed = Buffer.concat([ctx.source, Buffer.from(`: ${ctx.line}: `), message]);
```

`source` is copied from WASM memory on first access: read it inside the
handler, since a first read after the handler has returned throws. When
delegating between handlers, pass `ctx` along (`this.redisCall(args, ctx)`).

### log
- Invoked for `redis.log(level, ...)`.
- `level` is the numeric Redis log level (`redis.LOG_DEBUG` 0,
  `redis.LOG_VERBOSE` 1, `redis.LOG_NOTICE` 2, `redis.LOG_WARNING` 3), truncated
  to an integer, which must be 0..3.
- As in Redis, every argument after the level is joined with a space into
  `message` (a binary-safe `Buffer`). Arguments `lua_tolstring` cannot convert
  (nil, booleans, tables) are skipped and get no separator of their own.
- The handler receives every message; filtering by verbosity is up to the
  host.
- Argument errors are raised in the script (default wording):
  - fewer than two arguments: `ERR redis.log() requires two arguments or more.`
  - a level that is not a number: `ERR First argument must be a number (log level).`
  - a level outside 0..3: `ERR Invalid log level.`

  The wording follows the `profile` (see
  [compat.md](compat.md#redislog-wording)).

### onSetResp
- Optional. Invoked when the script calls `redis.setresp(n)` with the new
  version (`2` or `3`).
- The WASM encoder flips its own RESP mode regardless; this hook only lets the
  host mirror the protocol when choosing reply shapes for
  `redisCall`/`redisPcall`.
- Fires after validation, so it only ever receives `2` or `3`.
- Every script starts in RESP2, as in Redis. When a script leaves the engine in
  RESP3 (also by failing), the host gets `onSetResp(2)` when the next `eval` or
  `evalWithArgs` starts, before any other callback of that script. It is not
  called at the end of the script that switched, nor before a script when the
  engine is in RESP2 already. `reset()` and `compile()` do not call it either:
  after a `reset()` the call still comes with the next eval.
- A throw from this call at the start of an eval is ignored: there is no script
  yet to raise it in. The script runs in RESP2, and the call is not repeated.

### Host callback failures
A host callback never breaks the engine:

- A throw from `redisCall` / `redisPcall`, or a malformed `ReplyValue` (e.g.
  `{ map: "x" }`, a non-Buffer `ok`, or a reply nested too deeply to encode),
  becomes an error reply carrying the exception message (with `ERR` added as
  described above): `redis.call` raises it, `redis.pcall` returns it as an
  error table.
- A Promise is a malformed reply too, so `redisCall` and `redisPcall` cannot be
  `async`: `reply must not be a Promise: host callbacks are synchronous`. What
  `log` and `onSetResp` return is ignored.
- A throw from `log` or `onSetResp` is raised in the script as an ordinary Lua
  error with the exception message (a script can catch it with `pcall`); this
  differs from Redis, where `redis.log` cannot fail. It is raised like a
  `redisCall` throw: in the Redis 7 error model as an `{err=...}` table, with
  `ERR` added when the message has no code (`log sink down` →
  `ERR log sink down`, `ERR x` and `WRONGTYPE x` kept), so the host never gets
  `ERR ERR`; with `redis-6.2` as the message itself. A throwing `onSetResp`
  also leaves the protocol unchanged. The exception is the `onSetResp(2)` call
  at the start of an eval, whose throw is ignored (see [above](#onsetresp)).
- A throw from a `redisProps` host function, or a malformed reply, is raised in
  the script the same way (see
  [below](#host-functions-on-the-redis-table)).

If an exception still escapes the WASM module, the engine becomes unusable; see
[errors.md](errors.md#exceptions-thrown-by-the-engine).

### Nested evaluation
A handler must not evaluate another script on the same engine: while a script
is running, `eval` / `evalWithArgs` / `compile` reply
`ERR nested eval is not supported: a script is already running` (Redis likewise
refuses `EVAL` and `SCRIPT LOAD` from inside a script), and `reset()` /
`dispose()` throw. Use a second engine, or run the script after the current
one returns.

## Host functions on the `redis` table

`redisProps` adds members to the `redis` table that the engine does not define.
Besides constants (`{ value }`) and stubs (`{ returns }`), a member can be a
host function, for one that checks its arguments or depends on what the script
did:

```ts
export type RedisPropArg =
  | null | boolean | number | Buffer
  | { type: "table" | "function" | "thread" | "userdata" };

export type RedisPropHandler =
  (args: RedisPropArg[], ctx: RedisCallContext) => ReplyValue | void;

// redisProps: { name: { call: RedisPropHandler } }
```

For example, `set_repl` as in Redis 7.2+, and `replicate_commands` as in Redis
6.2, where it returns false once the script has written:

```ts
let written = false; // set by redisCall / redisPcall, cleared before each eval

const engine = await LuaEngine.create({
  host,
  redisProps: {
    set_repl: {
      call(args) {
        if (args.length !== 1) {
          throw new Error("redis.set_repl() requires one argument.");
        }
        // Redis reads the flags with lua_tonumber: a value that is not a number is 0.
        const flags = Buffer.isBuffer(args[0]) ? Number(args[0].toString()) || 0 : args[0];
        // Truncated to 0..3. Not a bit test: `&` would wrap 2^32 to 0.
        if (typeof flags === "number" && !(flags > -1 && flags < 4)) {
          throw new Error(
            "Invalid replication flags. Use REPL_AOF, REPL_REPLICA, REPL_ALL or REPL_NONE.",
          );
        }
      },
    },
    replicate_commands: { call: () => !written },
  },
});
```

- `args` has every argument of the Lua call, with its type: `null` for `nil`, a
  number as it is (a Lua number is a double), a `Buffer` for a string. A table,
  function, thread or userdata has no JavaScript form and arrives as its type
  name, `{ type: "table" }`. Unlike `redis.call`, the engine rejects no argument.
- `ctx` is the caller, as in [Call context](#call-context).
- The result is converted like a `redis.pcall` reply, so `null` is `false` (`nil`
  after `redis.setresp(3)`), and an error inside an array or a map is an error
  table. A function that returns `undefined` returns no value to Lua, like Redis's
  `set_repl`.
- An error is raised in the script like the ones of `redis.log` or
  `redis.setresp`, whether the function returns `{ err }` or throws. In the Redis
  7 error model it is an `{err=...}` table, with `ERR` added when the message has
  no code; with `redis-6.2` it is the message itself, with nothing added. So one
  message without a code fits every version. Uncaught, it reaches the host with
  code `ERR` and the script line in `meta.line`.
- A malformed reply is raised the same way, with the encoder's message. A promise
  is a malformed reply: the function must be synchronous.
- [Nested evaluation](#nested-evaluation) applies here too.
- The functions belong to the module, not to `RedisHost`: they also work in a
  standalone engine, and stay after `engine.reset()`. They are read once, when
  the module is loaded.

## SCRIPT LOAD and compile

`engine.compile(script)` compiles a script without running it: it returns
`null` when the script is valid Lua, or the compile error reply `eval` would
give (`meta.kind` `"compile"`, see
[errors.md](errors.md#compile-errors)). No script code runs, so no host
callback is called, no global is set and no fuel is spent; the Lua VM is left
as it was. It works in standalone engines too. No limit applies to the
script's size other than the WASM heap, as for `eval` (`maxArgBytes` covers
`KEYS`/`ARGV` only).

The engine has no `EVALSHA`: the host keeps the scripts by SHA1 and runs them
with `eval`. The engine caches compiled scripts internally, so that `eval` does
not parse the script again (see [limits.md](limits.md#script-cache)). A host's
`SCRIPT LOAD`:

```ts
import { createHash } from "node:crypto";

const scripts = new Map<string, Buffer>();

function scriptLoad(body: Buffer): string {
  const reply = engine.compile(body);
  if (reply) {
    if (reply.meta?.kind === "compile") {
      throw new Error(`ERR Error compiling script (new function): ${reply.err}`);
    }
    throw new Error(`${reply.code ?? "ERR"} ${reply.err}`); // bad shebang, no VM, nested call
  }
  const sha = createHash("sha1").update(body).digest("hex");
  scripts.set(sha, body);
  return sha;
}
```

For `EVAL` / `EVALSHA`, render a reply whose `meta.kind` is `"compile"` the
same way: `-ERR Error compiling script (new function): <err>`, without the
`script: <sha>, on @user_script:<line>.` suffix other script errors get. This
is Redis's wording on every version (6.2 to 8.x, Valkey 8.0 and 9.0).

A reply from `compile` without `meta` means nothing was compiled: the script has
a bad [`#!lua` line](errors.md#shebang-errors), `compile` was called from a host
callback (see above), or there is no Lua VM (`ERR Lua VM not initialized`, after
a failed `reset()`).

## Script flags

A script can declare flags in a shebang line, `#!lua flags=no-writes,allow-oom`
(see [compat.md](compat.md#shebang-lines)). The engine checks the line and skips
it, but enforces no flag: only the host knows which commands write, whether it is
out of memory, or whether it is a cluster. `engine.scriptFlags(script)` returns
the flags, so the host can store them with the script:

```ts
const flags = engine.scriptFlags(body); // ["no-writes", "allow-oom"], [] or null

// in redisCall / redisPcall, for the script that is running:
if (flags?.includes("no-writes") && isWriteCommand(args)) {
  throw new Error("ERR Write commands are not allowed from read-only scripts.");
}
```

- `null` means no shebang, a bad one, or a profile without shebangs
  (`redis-6.2`). `[]` means a shebang without flags. Redis treats the two
  differently: a script without a shebang runs in a backwards compatible mode, one
  with a shebang gets the stricter rules unless a flag relaxes them.
- Checks Redis makes before it runs the script (`scriptPrepareForRun` in Valkey
  8.0's `src/script.c`) belong before `eval`.
- It does not use the Lua VM, so it can be called from a host callback.

## ReplyValue

```ts
export type ReplyValue =
  | null
  | number
  | bigint
  | boolean
  | Buffer
  | { ok: Buffer }
  | { err: Buffer; code?: Buffer; meta?: ReplyErrorMeta }
  | { double: number }
  | { big_number: Buffer }
  | { verbatim_string: { format: Buffer; string: Buffer } }
  | { map: [ReplyValue, ReplyValue][] }
  | { set: ReplyValue[] }
  | ReplyValue[];
```

A `number` or `bigint` is an integer reply, so it must be an integer in the signed
64-bit range. Return any other number (`1.5`, `NaN`, `Infinity`, `1e300`) as a
`Buffer` with its text, as Redis's `INCRBYFLOAT` does, or as `{ double }`.
Otherwise the reply is malformed: `number reply must be an integer in the signed
64-bit range; return any other number as a Buffer or { double }`.

On decode, an error payload of the form `CODE message` is split into `err` (the
message) and `code` (the leading `[A-Z][A-Z0-9]*` token, when present). On
encode the `code` is prepended back, so the wire form is always Redis's
`CODE message`. `meta` is only set on the error replies `eval` returns (see
[errors.md](errors.md#meta)).

Typed tables (`{double=}`, `{big_number=}`, `{map=}`, `{set=}`,
`{verbatim_string=}`) in a script's return value convert at any protocol level,
like real Redis; `redis.setresp(3)` only changes how booleans and `redis.call`
replies are converted for the current script. Hosts serving RESP2 clients must
therefore convert typed replies themselves, even when `onSetResp(3)` was never
called. Real Redis sends a RESP2 client a bulk string for `double`,
`big_number` and `verbatim_string`, a flat key/value array for `map`, and a
plain array for `set`.

## Binary safety
- No string coercion is applied to arguments.
- If you need strings, decode them from `Buffer` with an explicit encoding.
- To return binary data, return a `Buffer` or `{ ok: Buffer }`.
