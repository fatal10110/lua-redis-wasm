# Errors

What your host receives when a script fails, how to write it to a client, how scripts see
errors, and what `eval` throws. The README's
[Handle errors](../README.md#handle-errors) section is the short version.

- [Error replies](#error-replies): `err`, `code` and `meta`
- [Write the error a server sends](#write-the-error-a-server-sends): complete functions for
  Redis 7, Valkey and Redis 6.2
- [Compile errors](#compile-errors), [shebang errors](#shebang-errors) and
  [error values Redis 6.2 cannot report](#error-values-redis-62-cannot-report)
- [Errors inside the script](#errors-inside-the-script)
- [Exceptions thrown by the engine](#exceptions-thrown-by-the-engine)

## Error replies

`eval` and `evalWithArgs` do not throw when a script fails. They return an error reply:

```ts
{ err: Buffer; code?: Buffer; meta?: ReplyErrorMeta }
```

| What happened | `err` and `code` | `meta` |
|---|---|---|
| The script was aborted: `error(...)`, a runtime error, an uncaught `redis.call` error, no memory left | the message and its code | `line`, `sha` |
| The fuel limit stopped the script | `Script killed by fuel limit`, `ERR` | `line`, `sha` |
| The script read an undefined global | `global-read`, `ERR` | `kind`, `name`, `line`, `sha` |
| A `redis.call` argument was not a string or number | `command-arg-type`, `ERR` | `kind`, `line`, `sha` |
| The script is not valid Lua | Lua's message, `ERR` | `kind` (`compile`), `line`, `sha` |
| The `#!lua` line is bad | the server's message, `ERR` | none |
| The engine could not start the script: `maxArgBytes` exceeded, no memory left to build `KEYS` and `ARGV` (larger ones [throw](#exceptions-thrown-by-the-engine)), a [nested evaluation](host-interface.md#nested-evaluation), no Lua VM after a failed `reset()` | the reason, `ERR` | none |
| The engine could not return the script's result: `maxReplyBytes` exceeded, nested deeper than 1000 levels, too large for the heap | the reason, `ERR` | none |
| The script returned an error: `return redis.pcall(...)`, `return redis.error_reply('x')` | the returned error, unchanged | none |

Return messages with their code from `redisCall` and `redisPcall`, such as
`ERR unknown command 'x'`. Do not add the line and the SHA1 of the script: they are added
when the error is written.

### `code` and `err`

Redis sends an error as `-<code> <message>`. The engine splits the code off, so write
`-<code> <err>`, or `-<err>` when `code` is missing. A code is the first word when it is
in capitals (`[A-Z][A-Z0-9]*`).

| Script | `code` | `err` |
|---|---|---|
| `error('boom')` | `ERR` | `user_script:1: boom` |
| `error('MY boom', 0)` | `ERR` | `MY boom` |
| `error('ERR x', 0)` | `ERR` | `ERR x` |
| `error({err='MY boom'})` | `MY` | `boom` |
| `error({err='boom'})` | none | `boom` |
| `error(nil)` | `ERR` | `nil` |
| `redis.call(...)` that fails with `WRONGTYPE bad` | `WRONGTYPE` | `bad` |

- **A string error** always has the code `ERR` and its whole message as `err`, because
  Redis puts `-ERR ` before it. So `error('ERR x', 0)` is written as `-ERR ERR x`, as Redis
  does.
- **An error table** is reported by its `err` field, which Redis sends as it is. It has a
  code only when the text starts with one. `err` is `unknown error` when the field is not a
  string.
- **With `redis-6.2`** (or `compat.tableErrors: false`) every script error is a string error:
  `WRONGTYPE bad` from `redis.call` has the code `ERR` and the whole text as `err`.
  Tables and `nil` are reported [differently](#error-values-redis-62-cannot-report).
- The message of an aborted script ends at the first NUL. CR and LF become spaces, and are
  removed at the end, so the message can be written into RESP. In the Redis 7 model, an
  error from your host also loses those before its message.
- The engine has a few errors of its own, always with the code `ERR`: `reached lua stack
  limit` (a reply nested too deeply), `reply decoding failed`, `empty reply from host`,
  `host callback failed` and `sha1hex failed`.

### `meta`

- `line` is the line that failed, counted from 1, and `sha` the script's SHA1. Both are
  always set.
- `source` is set in one case only: to `@err_handler_def`, when `line` is a line of Redis
  6.2's error handler; see [below](#error-values-redis-62-cannot-report).
- For an error in code that the script loaded with `loadstring`, `line` is the line in that
  code, and nothing marks it. A server names that code instead of `@user_script` in its
  reply; the functions below cannot.
- `kind` marks the three errors that need the server's own wording:

  | `kind` | Raised for | What Redis says |
  |---|---|---|
  | `compile` | a script that is not valid Lua | see [Compile errors](#compile-errors) |
  | `global-read` | reading an undefined global, named in `name` | `user_script:<line>: Script attempted to access nonexistent global variable '<name>'` |
  | `command-arg-type` | a `redis.call` argument that is not a string or number | Redis 7.0 and later: `Lua redis lib command arguments must be strings or integers`; Valkey: `Command arguments must be strings or integers`; Redis 6.2: `@user_script: <line>: Lua redis() command arguments must be strings or integers` |

- For `global-read` and `command-arg-type`, `err` is only the `kind`. `name` is the
  name decoded as UTF-8, and may contain CR, LF or NUL.

The engine sets `kind` where it raises the error, never from the text. A script that raises
the same text itself gets no `kind`, with one exception: a string equal to the message of an
engine error raised earlier in the same run cannot be told apart from rethrowing it. A
script that catches one of these errors sees Redis's message. Rethrown unchanged
(`error(e, 0)`), it keeps its `kind`; `error(e)` makes a new error without one.

Writing a global has no `kind`: it fails with
`user_script:1: Attempt to modify a readonly table`, as in Redis.

### Write the error a server sends

For Redis 7.0 and later, and Valkey:

```ts
import type { ReplyError } from "lua-redis-wasm";

function errorLine({ err, code, meta }: ReplyError): string {
  if (!meta) {
    return code ? `-${code} ${err}` : `-${err}`;
  }
  if (meta.kind === "compile") {
    return `-ERR Error compiling script (new function): ${err}`;
  }
  let message = `${err}`;
  if (meta.kind === "global-read") {
    const name = (meta.name ?? "").split("\0")[0].replace(/[\r\n]/g, " ");
    message = `user_script:${meta.line}: Script attempted to access nonexistent global variable '${name}'`;
  } else if (meta.kind === "command-arg-type") {
    // Valkey: "Command arguments must be strings or integers"
    message = "Lua redis lib command arguments must be strings or integers";
  }
  const text = code ? `${code} ${message}` : message;
  return `-${text} script: ${meta.sha}, on @user_script:${meta.line}.`;
}
```

For Redis 6.2, with `profile: "redis-6.2"`:

```ts
function errorLine62({ err, code, meta }: ReplyError): string {
  if (!meta) {
    return code ? `-${code} ${err}` : `-${err}`;
  }
  if (meta.kind === "compile") {
    return `-ERR Error compiling script (new function): ${err}`;
  }
  const { source = "@user_script", line, sha } = meta;
  let message = `${err}`;
  if (meta.kind === "global-read") {
    const name = (meta.name ?? "").split("\0")[0].replace(/[\r\n]/g, " ");
    message = `user_script:${line}: Script attempted to access nonexistent global variable '${name}'`;
  } else if (meta.kind === "command-arg-type") {
    message = `@user_script: ${line}: Lua redis() command arguments must be strings or integers`;
  }
  return `-ERR Error running script (call to f_${sha}): ${source}:${line}: ${message}`;
}
```

Both decode the message as UTF-8. If your messages may hold other bytes, join `Buffer`s
instead.

### Compile errors

A script that is not valid Lua fails before any of it runs. `eval`, `evalWithArgs` and
[`compile`](host-interface.md#script-load-and-compile) return the same reply for it:

```ts
engine.eval("local a = 1\nreturn +");
// {
//   err: Buffer.from("user_script:2: unexpected symbol near '+'"),
//   code: Buffer.from("ERR"),
//   meta: { kind: "compile", line: 2, sha: "..." },
// }
```

- Redis and Valkey answer both `EVAL` and `SCRIPT LOAD` with
  `-ERR Error compiling script (new function): <err>`, without the script's SHA1 and line,
  in every version.
- Running out of memory while compiling a very large script is a compile error too, with
  `err` `not enough memory` and line 1.
- An error of `loadstring` inside a script is a normal script error, without a `kind`.

### Error values Redis 6.2 cannot report

Redis 6.2's error handler concatenates the error value to its position. That
fails for anything but a string or a number, and Redis 6.2 then reports the
handler's failure instead of the script's error. With `redis-6.2` (or
`compat.tableErrors: false`) so does the engine:

```ts
// with profile: "redis-6.2"
engine.eval("error({err='WRONGTYPE x'})");
// {
//   err: Buffer.from("err_handler_def:9: attempt to concatenate local 'err' (a table value)"),
//   code: Buffer.from("ERR"),
//   meta: { source: "@err_handler_def", line: 9, sha: "..." },
// }
```

`error()` and `error(nil)` give `(a nil value)`, `error(true)` gives
`(a boolean value)`, and so on. `meta.source` holds the chunk Redis 6.2 names in its
reply; `errorLine62` [above](#write-the-error-a-server-sends) uses it.

The line is the one of Redis 6.2.7 and later. Only an uncaught error is affected:
`pcall` and `xpcall` give the script the value it raised. One difference remains:
Redis 6.2 calls the `__concat` metamethod of an error table that has one, and the
engine reports the failure for that table too.

### Shebang errors

A script whose [`#!lua` line](compat.md#shebang-lines) is bad is rejected before
it is compiled. `eval`, `evalWithArgs` and `compile` return the same reply:

```ts
engine.eval("#!lua flags=no-write\nreturn 1");
// {
//   err: Buffer.from("Unexpected flag in script shebang: no-write"),
//   code: Buffer.from("ERR"),
// }
```

`err` is the server's complete message, so send `-<code> <err>` and add nothing. There
is no `meta`.

| `err` | When |
|---|---|
| `Invalid script shebang` | `#!` with no newline after it |
| `Invalid engine in script shebang` | unbalanced quotes in the line |
| `Unexpected engine in script shebang: #!<name>` | the engine is not `lua` |
| `Could not find scripting engine '<name>'` | the same, with `valkey-9.0` |
| `Unexpected flag in script shebang: <flag>` | an unknown flag in `flags=` |
| `Unknown lua shebang option: <option>` | anything but `flags=` |

Escapes in the line can put a CR or LF into the message. Redis sends them raw;
here they become spaces, as in every other error.

## Errors inside the script

What a script sees when it catches an error depends on the error model.

| | Redis 7 model (default, all profiles but `redis-6.2`) | Redis 6.2 model (`redis-6.2`, `compat.tableErrors: false`) |
|---|---|---|
| `redis.call` and other `redis.*` functions raise | a table, `{err='WRONGTYPE bad'}` | a string, `'WRONGTYPE bad'` |
| `pcall(...)` returns | the text of `err` | the string |
| the handler of `xpcall` gets | the table | the string |
| `redisCall` or `redisPcall` throws an error without a code | `ERR` is added | `ERR` is added |
| `redisCall` or `redisPcall` returns `{ err }` without a code | `ERR` is added to a single word: `oops` → `ERR oops`, but `oops something` stays | nothing is added |
| `redis.pcall` returns | `{err='...'}` | `{err='...'}` |

- In the Redis 7 model, a host command error becomes
  `{err='CODE message', ignore_error_stats_update=true}`, as in Redis.
- An exception from your `log` or `onSetResp`, and an error thrown or returned by a
  [`redisProps` function](host-interface.md#host-functions-on-the-redis-table), is raised in
  the script too. In the Redis 7 model `log sink down` becomes `ERR log sink down`, while
  `ERR x` and `WRONGTYPE x` are kept. In the Redis 6.2 model nothing is added.
- The engine's own errors, such as `reached lua stack limit`, follow the model too.
- The fuel limit cannot be caught.
- `redis.pcall` with an argument that is not a string or number returns an error table, and
  the script goes on. `redis.call` raises the same error.

[compat.md](compat.md#errors) lists the messages of each version.

### `redis.error_reply` and `redis.status_reply`

| Call | Redis 7 model | Redis 6.2 model |
|---|---|---|
| `redis.error_reply('foo')` | `{err='ERR foo'}` | `{err='foo'}` |
| `redis.error_reply('My Error')` | `{err='My Error'}` | `{err='My Error'}` |
| `redis.error_reply('-ERR x')` | `{err='ERR x'}` | `{err='-ERR x'}` |
| `redis.status_reply('FINE')` | `{ok='FINE'}` | `{ok='FINE'}` |
| either one without exactly one string argument | `{err='ERR wrong number or type of arguments'}` | `{err='@user_script: <line>: wrong number or type of arguments'}` |

In the Redis 7 model, a message of one word gets the code `ERR`. In a longer message the
first word counts as the code, whatever its case, so `My Error` stays as it is. Your host
receives it as `err` without a `code`, because `My` is not in capitals; the reply it writes
is the same.

## Exceptions thrown by the engine

`eval`, `evalWithArgs` and `compile` throw only when the engine itself cannot run the
script:

| Exception | Cause | Engine afterwards |
|---|---|---|
| `RangeError` | the script, KEYS or ARGV does not fit in the 64 MB WASM heap | usable |
| `TypeError` | the script, a key or an argument is not a `Buffer`, `Uint8Array` or string | usable |
| `WasmFault` (exported) | the module's `_alloc` threw | unusable |
| other `Error` | a WASM trap or abort (a script running out of heap is not one: it replies `not enough memory`, `cmsgpack.pack` included) | unusable |
| `Error: LuaEngine is unusable: ...` | an earlier call threw one of the two errors above (`cause` holds the original error) | unusable |
| `Error: LuaEngine has been disposed` | `dispose()` was called | disposed |

`LuaEngine.create` and `LuaEngine.createStandalone` throw for bad options:

- a `RangeError` for an invalid [limit](limits.md), or an invalid
  [`profile` or `compat` value](compat.md#compatibility-profiles);
- a `TypeError` for a missing or incomplete [host](host-interface.md#redishost), or an
  invalid member of `redisProps`.

The deprecated `load()` and `module.create()` throw the same errors for the options they
take.

`LuaEngine.create`, `LuaEngine.createStandalone` and `load()` also throw an
`Error` when the WASM binary cannot be loaded, or when its ABI version is newer
than the package supports. In the second case the message names both versions
(see [abi.md](abi.md#versioning)).

`compile` also throws when a custom WASM binary built before it existed (ABI
version 3 or older) has no `compile` export; the engine stays usable.

`reset()` throws the same way (and also when called from a host callback). If
it cannot build the new Lua VM (out of memory, or the `redisProps` cannot be
applied), it throws and the engine keeps no VM: every `eval` replies
`ERR Lua VM not initialized` until a later `reset()` succeeds.

An unusable engine cannot be trusted any more: create a new one. Host callback
exceptions never make an engine unusable; see
[Host callback failures](host-interface.md#host-callback-failures).

```ts
import { WasmFault } from "lua-redis-wasm";

try {
  engine.eval(script);
} catch (err) {
  if (err instanceof RangeError) {
    // The script or KEYS/ARGV did not fit in the WASM heap; the engine is fine.
  } else if (err instanceof WasmFault) {
    // _alloc threw inside the module: the engine is now unusable, recreate it.
  } else {
    // A WASM trap/abort, or "LuaEngine is unusable" from an earlier fault:
    // recreate the engine too.
  }
}
```
