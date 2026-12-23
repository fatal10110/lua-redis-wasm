# Resource Limits

This page is the detailed reference behind the README's
[Limit script runtime and size](../README.md#limit-script-runtime-and-size)
section.

## Configurable limits

Pass `limits` to `LuaEngine.create` / `LuaEngine.createStandalone` (or to the
deprecated `load()`).
All limits are enforced by the WASM runtime.

| Limit | Default | Meaning | On overflow |
|---|---|---|---|
| `maxFuel` | 10,000,000 | Lua VM instructions per evaluation, plus the work of pattern matching and `string.find` | `ERR Script killed by fuel limit` |
| `maxReplyBytes` | no limit | Size of the encoded script reply | `ERR reply exceeds configured limit` |
| `maxArgBytes` | no limit | Size of the encoded KEYS + ARGV array | `ERR KEYS/ARGV exceeds configured limit` |

- Each limit must be a non-negative integer: creating an engine throws a
  `RangeError` for negative, fractional, non-finite or non-numeric values (so
  e.g. `0.5` cannot silently mean "no limit"). Values above 2^32 - 1 are capped
  to it.
- `0` or unset means no limit for `maxReplyBytes` and `maxArgBytes`. For
  `maxFuel` it means the default budget: the fuel limit cannot be turned off,
  only raised (up to 2^32 - 1 instructions).
- `maxReplyBytes` is checked while the reply is encoded, so a small value that
  expands into a huge reply (e.g. a table referencing the same subtable many
  times) fails as soon as it crosses the limit. It covers the script's return
  value (including returned `{err=}` / `{ok=}` tables), not script errors or
  `redis.call` replies.
- `maxArgBytes` counts the ABI encoding: 4 bytes, plus 4 bytes and the data of
  each key and argument. A larger KEYS/ARGV fails without running the script.

## Execution limits (fuel)
- `maxFuel` is a deterministic budget of Lua VM instructions, charged in steps
  of 1000, not Redis's wall-clock `lua-time-limit` / `busy-reply-threshold`. The
  engine runs one script synchronously, so there is no `BUSY` reply,
  `SCRIPT KILL` or `SHUTDOWN NOSAVE`, and time spent in host callbacks or inside
  C functions other than for matching and searching is not charged (see
  [Limit wall-clock time](#limit-wall-clock-time)).
- Each evaluation starts with the full budget.
- A script that spends the budget aborts with
  code `ERR` and `err` `Script killed by fuel limit`, plus the usual `meta`
  (`line`, `sha`), where a killed Redis script reports
  `ERR Script killed by user with SCRIPT KILL...`.
- Like a Redis `SCRIPT KILL`, it cannot be caught: after a `pcall`/`xpcall`
  catches it, it is raised again at the next instruction until it escapes the
  script. No `xpcall` message handler runs for it, and a kill inside a
  coroutine stops the whole script.
- Every coroutine costs at least 1000 instructions: `coroutine.create` and
  `coroutine.wrap` charge 1000 up front, and the coroutine is charged another
  1000 after every 1000 it runs. Work spread over many short coroutines is
  therefore bounded by the budget too; the default one allows just under 10,000
  coroutines per evaluation.
- Pattern matching costs fuel for the work it does, so a pattern that backtracks
  heavily, such as `('a*'):rep(20) .. 'b'`, is killed like an endless loop. This
  covers `string.find` with a pattern, `string.match`, `string.gmatch` (and its
  alias `gfind`) and `string.gsub`. Ten steps of the matcher cost one
  instruction, charged 1000 instructions at a time; a step is an attempt to match
  the rest of the pattern, a pattern item read, or a character compared with an
  item. Long `[sets]`, `%b()` and `gsub` replacement strings add steps for their
  length, and back-references (`%1`) for the bytes that are equal.
- An ordinary pattern costs about 0.1 to 1.5 instructions per byte of the subject:
  on 1.1 MB of text, `s:gsub('%s+', ' ')` costs 391,000 and
  `s:gmatch('(%w+)=(%w+)')` with its loop 1,365,000. A script that runs patterns
  over many megabytes may need a higher `maxFuel`.
- A plain `string.find` (`plain` set to `true`, or no special characters in the
  pattern) costs fuel in the same steps: one for each place where the first
  character of the searched string is found, and one for every 8 bytes passed over
  or found equal. An ordinary search costs about 0.01 to 0.1 instructions per
  byte of the subject; one that compares long equal parts again and again, such as
  looking for `('a'):rep(1e5) .. 'b'` in `('a'):rep(2e5)`, is killed.
- Without `plain`, `string.find` first reads the pattern up to its first special
  character, which costs one step for every 8 bytes.

## Limit wall-clock time
`maxFuel` does not bound time. These are not charged:
- host callbacks;
- C functions, except for the matching and searching done by `string.find`,
  `match`, `gmatch` and `gsub`. Copying a result is not charged, also when `gsub`
  does it. Many C functions take time in proportion to the data they handle, so a
  loop that calls one on a long string can run for hours within the default
  budget: each call costs a few instructions, whatever the length.

The engine runs on the calling thread and cannot be interrupted from it, so a
timer in that thread does not fire while a script runs. For a hard deadline, run
the engine in a `Worker` and terminate the worker:

```js
// lua-worker.mjs
import { parentPort, workerData } from "node:worker_threads";
import { LuaEngine } from "lua-redis-wasm";

const engine = await LuaEngine.createStandalone({ limits: { maxFuel: 10_000_000 } });
parentPort.postMessage(engine.eval(workerData.script));
```

```js
// run-script.mjs
import { Worker } from "node:worker_threads";

export function runScript(script, timeoutMs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./lua-worker.mjs", import.meta.url), { workerData: { script } });
    const timer = setTimeout(() => {
      worker.terminate(); // stops the thread even inside a running script
      reject(new Error(`script stopped after ${timeoutMs} ms`));
    }, timeoutMs);
    worker.once("message", (reply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    worker.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
```

```js
import { runScript } from "./run-script.mjs";

console.log(await runScript("return 1 + 1", 5000)); // 2

// Would take hours: each call copies 10 MB but costs a few instructions.
const slow = "local s = string.rep('a', 1e7) for i = 1, 1e6 do s:reverse() end";
await runScript(slow, 5000).catch((error) => console.log(error.message)); // script stopped after 5000 ms
```

- The time includes starting the worker and loading the engine. To avoid that
  cost for each script, keep a worker and send it scripts as messages, and start
  a new one after `terminate()`: the engine is lost with its thread.
- Replies are copied between threads, so a `Buffer` arrives as a `Uint8Array`.
- Host callbacks are synchronous functions and cannot be sent to a worker: create
  the engine with its `host` inside the worker, with the data it needs.
- Browsers have the same `Worker` and `terminate()`, with `onmessage` and
  `postMessage` in place of `node:worker_threads`.

## Memory
- The WASM heap is fixed at 64 MiB, of which 2 MiB is the C stack, leaving
  about 62 MiB for Lua and the engine's buffers. It does not grow, and it is
  per engine.
- A script that exhausts the heap fails with an ordinary `not enough memory`
  error and the engine stays usable; this includes `cjson.encode` of a value
  that expands into a document too large for the heap, and `cmsgpack.pack`,
  which builds each argument in a buffer of up to twice its packed size before
  Lua copies it into the result.
- Because Lua 5.1 has no emergency garbage collection, the engine runs a full
  collection after any evaluation that leaves more than 16 MiB of Lua memory in
  use, so a heavy script's garbage (whether it succeeded, failed, or caught and
  rethrew an out-of-memory error) does not make the next script run out of
  memory. If that collection itself runs out of memory, the Lua VM is
  discarded and rebuilt.
- A script, KEYS or ARGV too large to copy into the heap makes `eval` /
  `evalWithArgs` throw a `RangeError`; KEYS/ARGV that fit as bytes but not as
  Lua strings reply `ERR not enough memory to set KEYS/ARGV`. In both cases the
  engine stays usable.

## Script cache
The engine keeps the compiled form of the scripts it has run or checked with
`compile()`, so running the same bytes again does not parse them again. There is
no API for it, and no run differs: each gets a function of its own, and errors,
fuel and globals protection are the same. Only `collectgarbage('count')` can show
it, as parsing leaves garbage that a cached script does not.
- It holds at most 256 scripts and 4 MiB, source and compiled form together. The
  oldest scripts make room for new ones; a script that does not fit is parsed on
  every eval.
- It is in the last 4 MiB of the heap, which are used last. A script that needs
  that memory gets it, in the middle of its run too: the cache is dropped and
  the script goes on. The heap never shrinks, so from then on the engine runs
  without the cache; only a new engine has one again. Shortly before that point
  a cached script is already parsed again, when making its function from the
  compiled form could need that memory.
- `reset()` and `dispose()` empty it. Scripts that fail to compile are not kept.

## Stack limits
These come from the Lua 5.1 build in `vendor/valkey/deps/lua` (`luaconf.h`):
- Lua stack slots usable by a C function (`lua_checkstack`): 8000
  (`LUAI_MAXCSTACK`).
- Nested Lua calls: 20000 (`LUAI_MAXCALLS`).
- Nested C calls (C functions, metamethods, `pcall`, `string.gsub` callbacks,
  `table.sort` comparators, coroutines) and parser nesting: 200
  (`LUAI_MAXCCALLS`). Past that the script gets Lua's `C stack overflow` error,
  as in Redis, and the engine stays usable. The module's 2 MiB C stack has room
  for that limit.

cjson nesting:
- `cjson.encode` / `cjson.decode` nest once per level of the value, up to
  `encode_max_depth` / `decode_max_depth` (1000 by default). A script may raise
  those limits, but the engine additionally stops cjson at about 4000 levels
  (about 2000 for objects) with the same catchable nesting error, because a few
  thousand more would exhaust the JavaScript engine's own stack, which throws a
  `RangeError` and leaves the engine unusable.

Reply nesting:
- Script return values: nested at most 1000 levels deep. Deeper (or cyclic)
  tables reply `ERR reached lua stack limit` instead of the value.
- Host replies decoded by `redis.call`/`redis.pcall`: the WASM decoder accepts
  up to 1000 levels, and deeper replies raise `ERR reached lua stack limit` in
  the script. The JS side encodes the host's `ReplyValue` recursively
  (`encodeReplyValue`), though, and that can overflow the JS stack before the
  WASM limit is reached: from about 3000 levels for arrays, and at lower depths
  for `{map=}` replies or when `redis.call` runs under many nested Lua `pcall`
  frames, because WASM frames share the JS stack. That failure surfaces as an
  error reply carrying `Maximum call stack size exceeded` (raised by
  `redis.call`, returned by `redis.pcall`), not as `ERR reached lua stack
  limit`. Keep host replies shallow.

## Safety Notes
- Limits are enforced consistently across all entrypoints.
- Limits are set when the module is loaded and apply to the engine created
  from it; `reset()` keeps them.
