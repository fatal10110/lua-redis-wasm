# lua-redis-wasm

[![npm version](https://img.shields.io/npm/v/lua-redis-wasm.svg)](https://www.npmjs.com/package/lua-redis-wasm)
[![CI](https://github.com/fatal10110/lua-redis-wasm/workflows/ci/badge.svg)](https://github.com/fatal10110/lua-redis-wasm/actions)
[![Node.js Version](https://img.shields.io/node/v/lua-redis-wasm.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Run Redis Lua scripts (`EVAL` / `EVALSHA`) in Node.js or the browser, without a Redis server.**

lua-redis-wasm is the Lua 5.1 scripting engine of Redis, compiled to
WebAssembly. You give it a script plus `KEYS` and `ARGV`; whenever the script
calls `redis.call(...)`, the engine calls a JavaScript function you provide, so
the script can work on your own data. Replies, errors and Lua libraries behave
the way they do in a real Redis or Valkey server.

> **Primary purpose:** this engine powers the Lua scripting (`EVAL`/`EVALSHA`)
> support in [js-redis-server](https://github.com/fatal10110/js-redis-server), an
> in-memory Redis-compatible server ([browser demo](https://fatal10110.github.io/js-redis-server/)).
> It is published as a standalone package so it can be reused, but its API and
> error semantics are driven by what js-redis-server needs to match real Redis.
> If you embed it directly, expect it to behave the way Redis behaves inside
> that server.

## Features

- **Redis-compatible Lua 5.1**: the Lua that Redis and Valkey embed, with their
  sandbox, globals protection and value conversions.
- **Your data, your commands**: `redis.call`, `redis.pcall` and `redis.log` call
  JavaScript functions you write.
- **Binary-safe**: scripts, `KEYS`, `ARGV` and replies are bytes (`Buffer`), null
  bytes included.
- **Resource limits**: a deterministic instruction budget that stops endless
  loops, reply and argument size caps, and a fixed-size memory heap per engine.
- **Redis standard libraries**: `cjson`, `cmsgpack`, `struct` and `bit`.
- **Version profiles**: emulate Redis 6.2 to 8.0 or Valkey 8.0 to 9.0.
- **Node.js and browsers**, with TypeScript types included.

## Contents

- [Install](#install) and [Quick start](#quick-start)
- Guide:
  [run a script](#run-a-script) ·
  [KEYS and ARGV](#pass-keys-and-argv) ·
  [connect your data](#connect-rediscall-to-your-data) ·
  [errors](#handle-errors) ·
  [compile only](#check-a-script-without-running-it) ·
  [script flags](#read-script-flags) ·
  [limits](#limit-script-runtime-and-size) ·
  [versions](#pick-a-redisvalkey-compatibility-profile) ·
  [`redis.*` members](#add-redis-constants-and-functions) ·
  [pure Lua](#run-pure-lua-without-a-host) ·
  [reset and dispose](#clean-up-an-engine) ·
  [browser](#use-in-the-browser)
- [What scripts can use](#what-scripts-can-use)
- [Reply values](#reply-values)
- [API reference](#api-reference), with [all options](#options)
- [Upgrading](#upgrading)
- [Detailed documentation](#documentation)

## Install

```bash
npm install lua-redis-wasm
```

Requires Node.js 22 or later. Browsers are supported through bundlers (see
[Use in the browser](#use-in-the-browser)).

## Quick start

```typescript
import { LuaEngine } from "lua-redis-wasm";

const data = new Map<string, Buffer>();

const engine = await LuaEngine.create({
  host: {
    // Called for redis.call(...). args[0] is the command name.
    redisCall(args) {
      const [cmd, key, value] = args;
      switch (cmd.toString().toUpperCase()) {
        case "GET":
          return data.get(key.toString()) ?? null;
        case "SET":
          data.set(key.toString(), value);
          return { ok: Buffer.from("OK") };
        default:
          throw new Error(`ERR unknown command '${cmd}'`);
      }
    },
    // Called for redis.pcall(...): return errors instead of throwing.
    redisPcall(args, ctx) {
      try {
        return this.redisCall(args, ctx);
      } catch (err) {
        return { err: Buffer.from((err as Error).message) };
      }
    },
    // Called for redis.log(level, ...).
    log(level, message) {
      console.log(`[redis.log ${level}] ${message.toString()}`);
    },
  },
});

engine.eval("return 1 + 1"); // 2

const reply = engine.evalWithArgs(
  "redis.call('SET', KEYS[1], ARGV[1]) return redis.call('GET', KEYS[1])",
  [Buffer.from("greeting")], // KEYS
  [Buffer.from("hello")], // ARGV
);
console.log(reply?.toString()); // "hello"

engine.dispose(); // free the engine's memory when you are done
```

## Guide

### Run a script

`engine.eval(script)` runs a Lua script and returns its result as a
[reply value](#reply-values). Lua strings come back as `Buffer`s, numbers as
integers, tables as arrays:

```typescript
engine.eval("return 'hello'"); // Buffer.from("hello")
engine.eval("return {1, 2, 3}"); // [1, 2, 3]
engine.eval("return 3.7"); // 3 (Redis truncates numbers to integers)
engine.eval("return nil"); // null
```

The script can be a `string`, `Buffer` or `Uint8Array`. Creating an engine is
asynchronous, running a script is not: `eval` returns when the script has
finished. One engine can run any number of scripts, one after the other.

### Pass KEYS and ARGV

`engine.evalWithArgs(script, keys, args)` sets the script's `KEYS` and `ARGV`
tables. Each entry is a `Buffer`, a `Uint8Array` or a `string` (sent as UTF-8),
and may contain any bytes. Leave out `args`, or both, when there are none.

```typescript
engine.evalWithArgs(
  "return {KEYS[1], ARGV[1], ARGV[2]}",
  [Buffer.from("key:1")],
  [Buffer.from("arg1"), Buffer.from("arg2\x00with-null")],
);
// [Buffer.from("key:1"), Buffer.from("arg1"), Buffer.from("arg2\x00with-null")]
```

### Connect `redis.call` to your data

The `host` object you pass to `LuaEngine.create` is how scripts reach your
data. It has three required callbacks and one optional one:

| Callback | Called for | What to do |
|---|---|---|
| `redisCall(args, ctx)` | `redis.call(...)` | Run the command and return a reply. Throw (or return `{ err }`) to fail it. |
| `redisPcall(args, ctx)` | `redis.pcall(...)` | Same, but return `{ err: Buffer }` instead of throwing, as Redis does. |
| `log(level, message)` | `redis.log(level, ...)` | Log the message. `level` is 0 (debug) to 3 (warning). |
| `onSetResp(version)` | `redis.setresp(2 \| 3)` | Optional. Switch the reply shapes you return to RESP2 or RESP3. Also called with `2` when a script starts after one that left RESP3. |

Things to know:

- `args` are `Buffer`s; `args[0]` is the command name. Lua numbers arrive
  formatted as the [profile](#pick-a-redisvalkey-compatibility-profile)'s version
  formats them (by default `1e15` → `"1000000000000000"`).
- Return a [reply value](#reply-values): `null`, an integer, a `Buffer`,
  `{ ok }` for a status reply, `{ err }` for an error, an array, or a RESP3
  type. Callbacks are synchronous: a Promise is an error.
- A thrown exception becomes an error reply. If its message does not start with
  an uppercase error code, `ERR` is added (`throw new Error("oops")` →
  `ERR oops`). To choose the code, throw `new Error("WRONGTYPE ...")` or return
  `{ err: Buffer.from("WRONGTYPE ...") }`.
- A callback that throws never breaks the engine. A `log` or `onSetResp` that
  throws raises a Lua error in the script; only a throw from the `onSetResp(2)`
  call before a script starts is ignored.
- `ctx` describes the Lua line that made the call (`ctx.source`, `ctx.line`),
  for hosts that need Redis 6.2's `@user_script: <line>:` error prefix. Read
  `ctx.source` inside the callback, and pass `ctx` along when one handler calls
  another.
- Don't run another script on the same engine from inside a callback: it is
  refused with `ERR nested eval is not supported: a script is already running`.

Details: [docs/host-interface.md](docs/host-interface.md).

### Handle errors

A script that fails does not make `eval` throw. `eval` returns an error reply
instead, the same way Redis sends an error to its client:

```typescript
engine.eval("return redis.call('NOPE')");
// {
//   err: Buffer.from("unknown command 'NOPE'"),
//   code: Buffer.from("ERR"),
//   meta: { line: 1, sha: "19965f96bed2e953a3424cfa591695dc2a3e81db" },
// }
```

| Field | Meaning |
|---|---|
| `err` | The message. |
| `code` | The error code (`ERR`, `WRONGTYPE`, ...). Missing when the error has none, as for `error({err='boom'})`. |
| `meta.line`, `meta.sha` | Where the script failed: the line, and the script's SHA1. |
| `meta.kind` | Set for three errors that need Redis's own wording: `compile` (not valid Lua, nothing ran), `global-read` (an undefined global, named in `meta.name`) and `command-arg-type` (a `redis.call` argument that is not a string or number). For the last two, `err` is just the kind. |
| `meta.source` | Set only with Redis 6.2 errors (`redis-6.2`, or `compat.tableErrors: false`), for error values that version [cannot report](docs/errors.md#error-values-redis-62-cannot-report). |

`meta` is present when the script was aborted. It is missing for an error the
script *returned* (for example `return redis.pcall(...)`), for a bad
[`#!lua` line](#read-script-flags), and when the engine could not start the script or
return its result, for example because of a byte limit.

To answer a client the way Redis 7 does:

```typescript
import type { ReplyError } from "lua-redis-wasm";

function errorLine({ err, code, meta }: ReplyError): string {
  const message = code ? `${code} ${err}` : `${err}`;
  if (!meta) return `-${message}`;
  if (meta.kind === "compile") return `-ERR Error compiling script (new function): ${err}`;
  return `-${message} script: ${meta.sha}, on @user_script:${meta.line}.`;
}
// -ERR unknown command 'NOPE' script: 19965f96bed2e953a3424cfa591695dc2a3e81db, on @user_script:1.
```

[docs/errors.md](docs/errors.md#write-the-error-a-server-sends) has the complete
version, with the wording for each `meta.kind` and for Redis 6.2.

**When `eval` throws.** Only when the engine itself cannot run the script:

- a script or `KEYS`/`ARGV` too large for the engine's memory throws a
  `RangeError`, and the engine keeps working;
- a failure inside the WebAssembly module throws an error, and the engine is unusable
  from then on: create a new one;
- a script, key or argument that is not a `Buffer`, `Uint8Array` or `string` throws a
  `TypeError`;
- any script call after `dispose()` throws an error.

**Inside a script**, errors of `redis.call` are Redis 7 `{err=...}` tables by
default; the `redis-6.2` [profile](#pick-a-redisvalkey-compatibility-profile) uses
plain strings.

Details: [docs/errors.md](docs/errors.md).

### Check a script without running it

`engine.compile(script)` only compiles the script, as Redis does for
`SCRIPT LOAD`. It returns `null` when the script is valid Lua, or the same
error reply `eval` would give. Nothing runs: no `redis.call`, no globals, no
fuel spent.

```typescript
engine.compile("return 1"); // null
engine.compile("return +");
// {
//   err: Buffer.from("user_script:1: unexpected symbol near '+'"),
//   code: Buffer.from("ERR"),
//   meta: { kind: "compile", line: 1, sha: "..." },
// }
```

The engine has no `EVALSHA`: keep the scripts by SHA1 yourself and pass the body to
`eval`. Running the same script again is fast, because the engine keeps its compiled
form ([script cache](docs/limits.md#script-cache)).

Details, with a complete `SCRIPT LOAD`:
[docs/host-interface.md](docs/host-interface.md#script-load-and-compile).

### Read script flags

Since Redis 7.0 a script can declare flags in its first line. The engine accepts
that line and skips it; `engine.scriptFlags(script)` tells you what it says:

```typescript
engine.scriptFlags("#!lua flags=no-writes,allow-stale\nreturn 1"); // ["no-writes", "allow-stale"]
engine.scriptFlags("#!lua\nreturn 1"); // [] (a flags line without flags)
engine.scriptFlags("return 1"); // null (no such line)
```

The flags are `no-writes`, `allow-oom`, `allow-stale`, `no-cluster` and
`allow-cross-slot-keys`. **The engine does not enforce them**, as only your host
knows which commands write. A bad line is an error reply from `eval` and `compile`,
and `null` here. The `redis-6.2` profile has no flags.

Details: [docs/host-interface.md](docs/host-interface.md#script-flags).

### Limit script runtime and size

Scripts run with an instruction budget ("fuel"), so an endless loop is stopped. Set
`limits` to change it, or to cap reply and argument sizes:

```typescript
const engine = await LuaEngine.create({
  host,
  limits: {
    maxFuel: 50_000_000, // Lua instructions per script
    maxReplyBytes: 2 * 1024 * 1024, // largest reply a script may return
    maxArgBytes: 1024 * 1024, // largest KEYS + ARGV
  },
});

engine.eval("while true do end");
// {
//   err: Buffer.from("Script killed by fuel limit"),
//   code: Buffer.from("ERR"),
//   meta: { line: 1, sha: "..." },
// }
```

| Limit | Default | When exceeded, the script replies |
|---|---|---|
| `maxFuel` | 10,000,000 instructions | `ERR Script killed by fuel limit` |
| `maxReplyBytes` | no limit | `ERR reply exceeds configured limit` |
| `maxArgBytes` | no limit | `ERR KEYS/ARGV exceeds configured limit` |

- Limits must be non-negative integers; anything else throws a `RangeError`.
- `0` means "no limit" for the byte limits and "the default" for `maxFuel`:
  the instruction budget can be raised but not switched off.
- A script cannot escape the budget with `pcall`, and the same script with the
  same input always stops at the same point.
- Each engine has a fixed 64 MB memory heap. A script that runs out of memory
  gets a `not enough memory` error, and the engine keeps working.

**The budget is not a time limit.** It counts Lua instructions and the work of
pattern matching and `string.find`, but not the time spent in your callbacks or in
other functions on long strings. If you run scripts you do not trust, also run the
engine in a `Worker` that you can terminate:
[docs/limits.md](docs/limits.md#limit-wall-clock-time) has the code.

Details: [docs/limits.md](docs/limits.md).

### Pick a Redis/Valkey compatibility profile

Redis versions differ slightly in what scripts can see. Set `profile` to match
the server you are emulating:

```typescript
const engine = await LuaEngine.create({ host, profile: "redis-7.2" });
```

| `profile` | `print` | `os` library | `server` alias | Errors inside scripts | `math.random` | `0.1` as a `redis.call` argument |
|---|---|---|---|---|---|---|
| `redis-6.2` | yes | no | no | strings | reseeded before every script | `0.10000000000000001` |
| `redis-7.0` | no | no | no | `{err=...}` tables | one sequence across scripts | `0.10000000000000001` |
| `redis-7.2` | no | no | no | `{err=...}` tables | one sequence across scripts | `0.1` |
| `redis-7.4`, `redis-8.0` | no | yes | no | `{err=...}` tables | one sequence across scripts | `0.1` |
| `valkey-8.0`, `valkey-9.0` | no | yes | yes | `{err=...}` tables | one sequence across scripts | `0.1` |
| none (default) | no | yes | yes | `{err=...}` tables | one sequence across scripts | `0.1` |

An unknown `profile` throws a `RangeError`.

Profiles also pick each version's wording for a few error messages. To change
a single behavior, add `compat` on top of the profile:

| `compat` key | Effect |
|---|---|
| `print` | Keep Lua's `print` global. |
| `os` | Expose the sandboxed `os` library (`os.clock` only). |
| `serverAlias` | Expose `server` as an alias of `redis`. |
| `reseedRandom` | Reseed `math.random` with 0 before every script. |
| `tableErrors` | Use Redis 7 error tables (`false` gives Redis 6.2 string errors). |
| `shebang` | Accept a `#!lua flags=...` first line (every profile but `redis-6.2`). |
| `numberArgFormat` | Format of `redis.call` number arguments: `"%.17g"` (`redis-6.2`, `redis-7.0`), `"shortest"` (the other profiles), or `"shortest-no-int"` (Redis 7.2.0–7.2.4). |

```typescript
// Redis 8.0, but with Redis 6.2 string errors
const engine = await LuaEngine.create({
  host,
  profile: "redis-8.0",
  compat: { tableErrors: false },
});
```

Details: [docs/compat.md](docs/compat.md).

### Add `redis.*` constants and functions

The engine does not define version-specific members such as
`redis.REDIS_VERSION` or `redis.replicate_commands()`. Add the ones your
scripts need with `redisProps`:

```typescript
const engine = await LuaEngine.create({
  host,
  redisProps: {
    REDIS_VERSION: { value: "7.4.0" }, // a constant
    REPL_ALL: { value: 3 },
    replicate_commands: { returns: true }, // function(...) return true end
    set_repl: {
      // a function that runs in your host
      call(args) {
        if (args.length !== 1) {
          throw new Error("redis.set_repl() requires one argument."); // raised in the script
        }
      },
    },
  },
});
```

| Shape | In the script |
|---|---|
| `{ value }` | A constant: a string, number or boolean. |
| `{ returns }` | A function that ignores its arguments and returns the given constant (`null` returns nothing). |
| `{ call }` | A function that calls yours with the Lua arguments and returns its [reply value](#reply-values). |

When the `server` alias is enabled, it sees the same members. Details:
[docs/host-interface.md](docs/host-interface.md#host-functions-on-the-redis-table).

### Run pure Lua without a host

`LuaEngine.createStandalone()` creates an engine with no host callbacks, for
scripts that only compute. `redis.call` raises
`ERR redis.call is not available in standalone mode`, and `redis.pcall`
returns `ERR redis.pcall is not available in standalone mode` as an error
table:

```typescript
const calc = await LuaEngine.createStandalone({ limits: { maxFuel: 1_000_000 } });
calc.eval("return math.sqrt(16)"); // 4
calc.eval("return cjson.encode({a = 1})"); // Buffer.from('{"a":1}')
calc.dispose();
```

It takes the same options as `LuaEngine.create`, without `host`.

### Clean up an engine

- `engine.reset()` replaces the Lua VM with a fresh one, discarding whatever
  earlier scripts changed (for example `cjson` settings). Limits, profile,
  `redisProps` and host callbacks are kept, and so is the `math.random`
  sequence, as on a real server.
- `engine.dispose()` releases the engine and its 64 MB of WebAssembly memory.
  Afterwards `eval`, `evalWithArgs`, `compile`, `scriptFlags` and `reset` throw. Calling
  `dispose()` twice is fine.

```typescript
const engine = await LuaEngine.createStandalone();
try {
  engine.eval("return 1");
} finally {
  engine.dispose();
}
```

Both throw when called from inside one of the engine's host callbacks; call
them after `eval` returns. If `reset()` cannot build the new VM (out of memory),
it throws, and every `eval` replies `ERR Lua VM not initialized` until a later
`reset()` succeeds.

### Use other WASM files

By default an engine runs the `redis_lua.wasm` and `redis_lua.mjs` files bundled
with the package. `LuaEngine.create` and `LuaEngine.createStandalone` take three
options to replace them:

- `wasmPath` points at another `redis_lua.wasm`: a file path or `file://` URL in
  Node, a URL in the browser.
- `wasmBytes` passes the binary directly (`Uint8Array` or `ArrayBuffer`).
- `modulePath` points at the matching `redis_lua.mjs`, the JavaScript file that starts
  the binary.

Use binaries built from the same release as the package. A binary with a newer ABI
version than the package supports is rejected when the engine is created.
`LuaEngine.defaultWasmPath()` and `LuaEngine.defaultModulePath()` return the
location of the bundled files, for example to copy or serve them.

The compiled WebAssembly code is cached for the process, so only the first
engine that uses a binary reads and compiles it. Engines never share state.

### Use in the browser

Bundlers such as Vite, webpack and Rollup pick the package's browser build
automatically (through the `browser` export condition). The build itself has
no `node:*` imports and fetches `redis_lua.wasm` from next to the module; if
your bundler does not copy that file, serve it yourself and pass its URL as
`wasmPath`, or fetch it and pass `wasmBytes`.

The Emscripten glue it loads (`redis_lua.mjs`) is shared with Node, so it
still mentions `node:module`, `node:fs`, `node:path`, `node:url` and
`node:crypto`, behind a check that only runs them in Node. Bundlers only need
to leave them alone:

- **Vite** builds as is. It prints a "Module "node:module" has been
  externalized for browser compatibility" warning that you can ignore.
- **webpack 5** fails with `UnhandledSchemeError: Reading from "node:module"`
  unless you ignore those imports:

  ```js
  // webpack.config.js
  plugins: [new webpack.IgnorePlugin({ resourceRegExp: /^node:/ })],
  ```

The API uses `Buffer`, which browsers don't have. Install one as a global,
for example from the [`buffer`](https://www.npmjs.com/package/buffer)
package, before you create an engine:

```typescript
import { Buffer } from "buffer";
import { LuaEngine } from "lua-redis-wasm";

Object.assign(globalThis, { Buffer });

const engine = await LuaEngine.createStandalone();
engine.eval("return 1 + 1"); // 2
```

A bundler plugin that provides Node's `Buffer` globally works too.

## What scripts can use

| | Available |
|---|---|
| Commands | `redis.call`, `redis.pcall` |
| Replies | `redis.error_reply`, `redis.status_reply`, `redis.setresp` (RESP2 and RESP3) |
| Helpers | `redis.sha1hex`, `redis.log` with `redis.LOG_DEBUG`, `LOG_VERBOSE`, `LOG_NOTICE` and `LOG_WARNING` |
| Redis libraries | `cjson` (JSON), `cmsgpack` (MessagePack), `struct` (binary packing), `bit` (bitwise operations) |
| Lua 5.1 | `string`, `table`, `math`, `coroutine` and the base functions; `os` with only `os.clock`, `print` and the `server` alias depend on the [profile](#pick-a-redisvalkey-compatibility-profile) |
| Script input | `KEYS`, `ARGV` |

As in Redis, scripts have no file or network access and cannot create or change
globals. Other `redis.*` members can be
[added by your host](#add-redis-constants-and-functions). Not supported: Redis
Functions (`redis.register_function`), the Lua debugger (`redis.breakpoint`,
`redis.debug`), the Redis Modules API and RESP3 push replies.

Details: [docs/compat.md](docs/compat.md).

## Reply values

Script results and host replies use one type, `ReplyValue`:

```typescript
type ReplyValue =
  | null // Lua nil / Redis null
  | number // integer (safe range)
  | bigint // integer outside the safe range
  | boolean // RESP3 boolean
  | Buffer // bulk string
  | { ok: Buffer } // status reply, e.g. +OK
  | { err: Buffer; code?: Buffer; meta?: ReplyErrorMeta } // error reply
  | { double: number } // RESP3 double
  | { big_number: Buffer } // RESP3 big number
  | { verbatim_string: { format: Buffer; string: Buffer } } // RESP3 verbatim string
  | { map: [ReplyValue, ReplyValue][] } // RESP3 map
  | { set: ReplyValue[] } // RESP3 set
  | ReplyValue[]; // array
```

How Lua values come back, as in Redis:

| Lua value | Result |
|---|---|
| `nil`, or no `return` | `null` |
| number | integer, truncated (`3.7` → `3`); a `bigint` outside JavaScript's safe integer range (`2^62` → `4611686018427387904n`) |
| string | `Buffer` |
| `true` / `false` | `1` / `null` (RESP3 after `redis.setresp(3)`: `true` / `false`) |
| array table | array, up to the first `nil` |
| `{ok='...'}` / `redis.status_reply(...)` | `{ ok }` |
| `{err='...'}` / `redis.error_reply(...)` | `{ err, code? }` |
| `{double=}`, `{map=}`, `{set=}`, `{big_number=}`, `{verbatim_string=}` | the matching RESP3 variant |
| function, coroutine, userdata (e.g. `cjson.null`) | `null`, at any depth |

Status replies from your host stay tables inside the script:
`redis.call('SET', 'k', 'v')` gives `{ok='OK'}`, and
`redis.call('SET', 'k', 'v').ok` is `'OK'`.

Typed tables such as `{double=1.5}` and `{map={...}}` come back typed even if
the script never called `redis.setresp(3)`, as in Redis. If you serve RESP2
clients, convert them yourself: Redis sends a RESP2 client a bulk string for
`double`, `big_number` and `verbatim_string`, a flat key/value array for `map`,
and a plain array for `set`.

To tell reply types apart:

```typescript
function describe(reply: ReplyValue): string {
  if (reply === null) return "nil";
  if (typeof reply === "number" || typeof reply === "bigint") return `integer ${reply}`;
  if (typeof reply === "boolean") return `boolean ${reply}`;
  if (Buffer.isBuffer(reply)) return `bulk string ${reply.toString()}`;
  if (Array.isArray(reply)) return `array of ${reply.length}`;
  if ("ok" in reply) return `status ${reply.ok.toString()}`;
  if ("err" in reply) return `error ${reply.err.toString()}`;
  return `RESP3 ${Object.keys(reply)[0]}`;
}
```

## API reference

### Create an engine

| Method | Description |
|---|---|
| `await LuaEngine.create(options)` | An engine whose scripts call your `host`. |
| `await LuaEngine.createStandalone(options?)` | An engine without a host, for pure Lua. |

Both reject when an option is wrong (`TypeError` for `host` and `redisProps`,
`RangeError` for `limits`, `profile` and `compat`) or when the WebAssembly file cannot
be loaded.

### Options

| Option | Default | Description |
|---|---|---|
| `host` | required by `create` | Your callbacks: `redisCall`, `redisPcall`, `log` and optionally `onSetResp`. [Guide](#connect-rediscall-to-your-data) |
| `limits.maxFuel` | 10,000,000 | Instruction budget of each script. [Guide](#limit-script-runtime-and-size) |
| `limits.maxReplyBytes` | no limit | Largest reply a script may return. |
| `limits.maxArgBytes` | no limit | Largest `KEYS` and `ARGV` together. |
| `profile` | like `valkey-8.0`, with Redis wording in some errors | The version to emulate: `redis-6.2`, `redis-7.0`, `redis-7.2`, `redis-7.4`, `redis-8.0`, `valkey-8.0` or `valkey-9.0`. [Guide](#pick-a-redisvalkey-compatibility-profile) |
| `compat` | the profile's values | Changes single behaviors of the profile: `print`, `os`, `serverAlias`, `reseedRandom`, `tableErrors`, `shebang`, `numberArgFormat`. |
| `redisProps` | none | Extra members of the `redis` table. [Guide](#add-redis-constants-and-functions) |
| `wasmPath`, `wasmBytes` | the bundled file | Another `redis_lua.wasm`, by location or as bytes; `wasmBytes` wins. [Guide](#use-other-wasm-files) |
| `modulePath` | the bundled file | The `redis_lua.mjs` that belongs to it. |

### Use an engine

| Method | Description |
|---|---|
| `engine.eval(script)` | Run a script; returns a [reply value](#reply-values). |
| `engine.evalWithArgs(script, keys?, args?)` | Run a script with `KEYS` and `ARGV`. |
| `engine.compile(script)` | Compile a script without running it; returns `null` or the error reply. |
| `engine.scriptFlags(script)` | The flags of the script's `#!lua` line, or `null` without one. |
| `engine.getLimits()` | The `limits` the engine was created with, `undefined` without any. |
| `engine.reset()` | Replace the Lua VM with a fresh one. |
| `engine.dispose()` | Release the engine and its memory. |

### Other exports

| Export | Description |
|---|---|
| `LuaEngine.defaultWasmPath()`, `LuaEngine.defaultModulePath()` | Location of the bundled `redis_lua.wasm` and `redis_lua.mjs`. |
| `WasmFault` | An error `eval` can throw for a fault inside the WebAssembly module ([details](docs/errors.md#exceptions-thrown-by-the-engine)). |
| `encodeReply(value)`, `decodeReplyBuffer(buffer)`, `encodeArgs(args)` | Helpers for the [binary format](docs/abi.md) of replies and arguments. Most applications don't need them. |
| `load()`, `LuaWasmModule`, `LuaWasmEngine` | Deprecated: use `LuaEngine` ([how to replace them](docs/upgrading.md#replace-load-and-luawasmengine)). |

Types: `EngineOptions`, `StandaloneOptions`, `LoadOptions`, `EngineLimits`,
`RedisHost`, `RedisCallHandler`, `RedisCallContext`, `RedisLogHandler`,
`ReplyValue`, `ReplyError`, `ReplyErrorMeta`, `CompatProfile`, `CompatOverrides`,
`NumberArgFormat`, `ScriptFlag`, `RedisProp`, `RedisProps`, `RedisPropHandler`,
`RedisPropArg`.

## Upgrading

[docs/upgrading.md](docs/upgrading.md) lists what to check for each version:
[2.1 to 2.2](docs/upgrading.md#from-21-to-22),
[2.0 to 2.1](docs/upgrading.md#from-20-to-21) and
[1.x to 2.x](docs/upgrading.md#from-1x-to-2x).

## Documentation

- [Host interface](docs/host-interface.md): the callbacks in detail, call context, failures
- [Errors](docs/errors.md): error replies, codes, `meta`, errors inside scripts, exceptions
- [Resource limits](docs/limits.md): fuel, time, memory, stack and nesting limits
- [Compatibility](docs/compat.md): profiles, sandbox rules, per-version wording
- [Upgrading](docs/upgrading.md): what to check when you change versions
- [Binary ABI](docs/abi.md): the WebAssembly interface, for contributors

## Building from source

Clone with submodules (the Lua sources come from the `vendor/valkey`
submodule): `git clone --recursive`, or `git submodule update --init --recursive`.
Building the WebAssembly module needs Docker (it runs Emscripten in a
container).

```bash
npm ci

npm run build           # WASM + TypeScript + copy the .wasm into dist/
npm run build:wasm      # WASM only (Docker)
npm run build:ts        # TypeScript only

npm test                # rebuild the WASM, then run all tests
npm run test:skip-wasm  # run all tests against the current WASM build
npm run smoke           # native C smoke tests (Docker)

npm run typecheck       # type-check src/ and test/
npm run lint            # ESLint
npm run format          # format with Prettier (format:check only checks)

# a single test file
node --test --test-timeout=60000 --import tsx test/engine.test.ts
```

## Contributing

We welcome contributions! Please see our [Contributing Guide](CONTRIBUTING.md) for details on:

- How to report bugs
- How to suggest enhancements
- Development setup
- Pull request process
- Coding standards

Please read our [Code of Conduct](CODE_OF_CONDUCT.md) before contributing.

## Security

Security is important to us. If you discover a security vulnerability, please follow our [Security Policy](SECURITY.md) for responsible disclosure.

For general security considerations when using lua-redis-wasm, see the [Security Guide](SECURITY.md#security-considerations).

## Support

- **Issues and questions**: [GitHub Issues](https://github.com/fatal10110/lua-redis-wasm/issues)
- **Documentation**: [docs/](docs/)

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for a list of changes in each release.

## License

This package is licensed under the **MIT License**. See [LICENSE](LICENSE) for details.

### Third-Party Licenses

The WASM module is built from C sources vendored from
[Valkey](https://github.com/valkey-io/valkey) 8.0.11 (the `vendor/valkey`
submodule, pinned to a release tag), and parts of this project's C code are
derived from Valkey / Redis 7.2.4 and Redis 6.2. It includes third-party code
under the BSD 3-Clause License:

- **Valkey / Redis 7.2.4** (derived scripting code, Lua core modifications, `rand.c`) -
  Copyright (C) 2006-2020 Redis Ltd., (C) 2024-present Valkey contributors
- **Redis 6.2** (derived `redis-6.2` profile error behavior) -
  Copyright (C) 2009-2012 Salvatore Sanfilippo, Redis Ltd.

under the MIT License:

- **Lua 5.1** - Copyright (C) 1994-2012 Lua.org, PUC-Rio
- **lua_cjson**, **strbuf**, **fpconv** - Copyright (C) 2010-2012 Mark Pulford
- **lua_cmsgpack** - Copyright (C) 2012 Redis Ltd.
- **lua_struct** - Copyright (C) 2010-2018 Lua.org, PUC-Rio
- **lua_bit** - Copyright (C) 2008-2012 Mike Pall

and under the Boost Software License 1.0:

- **fpconv_dtoa** - Copyright (C) 2013-2019 night-shift, (C) 2009 Florian Loitsch,
  (C) 2021 Redis Ltd.

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full license texts.

## Acknowledgments

- Redis and Valkey teams for the Lua integration design
- Emscripten project for WebAssembly tooling
- Contributors and maintainers of the included Lua libraries
