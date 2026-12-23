# Upgrading

What to check when you move to a newer version. The full list of changes is in the
[changelog](../CHANGELOG.md).

## From 2.1 to 2.2

Nothing was removed and most applications need no change. Go through this list if
one of the points applies to you.

**If you set `profile`, `compat` or `host` from configuration.** Mistakes that were
ignored before now fail when the engine is created:

- an unknown `profile` (also `""` and `null`) throws a `RangeError`; leave it out for
  the default;
- a `compat` flag that is not `true` or `false`, such as `"false"`, throws a
  `RangeError`;
- a `host` without `redisCall`, `redisPcall` or `log` throws a `TypeError`.

**If your scripts do heavy work.** The [fuel budget](limits.md#execution-limits-fuel)
now covers work that was free before, so a script close to its limit can be stopped
with `Script killed by fuel limit`. Raise `limits.maxFuel` if it is a script you trust:

- pattern matching (`string.find`, `match`, `gmatch`, `gsub`) costs about 0.1 to 1.5
  instructions per byte;
- a plain `string.find` costs about 0.01 to 0.1 instructions per byte, and more when it
  compares long equal parts again and again;
- each coroutine costs at least 1000 instructions.

**If you use the `redis-6.2` or `redis-7.0` profile.**

- Number arguments of `redis.call` are formatted as those versions do: `0.1` reaches
  your host as `0.10000000000000001`. To keep the old form, set
  `compat: { numberArgFormat: "shortest" }`.
- With `redis-6.2`, an uncaught `error()` with a table, `nil` or a boolean reports what
  Redis 6.2 reports, the failure of its own error handler. See
  [errors.md](errors.md#error-values-redis-62-cannot-report).

**If your host implements `onSetResp`.** It is now also called with `2` when a script
starts after one that switched to RESP3. See
[host-interface.md](host-interface.md#onsetresp).

**If your host checks for a `redis.call()` without arguments.** That check is no longer
reached: the engine raises the server's error itself.

**If you use TypeScript.** The constructors of `LuaEngine` and `LuaWasmModule` are
private. Use `LuaEngine.create`, and write `LuaEngine` instead of
`InstanceType<typeof LuaEngine>`.

**If you load your own `redis_lua.wasm`.** Rebuild it, and the `redis_lua.mjs` that belongs
to it, from this version. A 2.1.0 binary works only together with its own `redis_lua.mjs`
(`modulePath`); without that, creating the engine fails with
`Failed to instantiate redis_lua.wasm`. Even then these are missing: `scriptFlags()`,
`#!lua` lines, `{ call }` members, `numberArgFormat`, `meta.source`, and the fuel charges
for patterns, `string.find` and short coroutines. A binary that is newer than the package is
rejected.

**If you use `load()`.** It is deprecated; see
[below](#replace-load-and-luawasmengine).

## Replace `load()` and `LuaWasmEngine`

`load()`, the `LuaWasmModule` it returns and the name `LuaWasmEngine` are deprecated.
They still work and will be removed in a future major version. A module creates exactly
one engine, so `load()` prepares nothing that a second engine could reuse. Where you
awaited `load()` early to create the engine synchronously later, await the engine itself
early. The options are the same:

| Deprecated | Use instead |
|---|---|
| `(await load(options)).create(host)` | `await LuaEngine.create({ ...options, host })` |
| `(await load(options)).createStandalone()` | `await LuaEngine.createStandalone(options)` |
| `LuaWasmModule.defaultWasmPath()` | `LuaEngine.defaultWasmPath()` |
| `LuaWasmModule.defaultModulePath()` | `LuaEngine.defaultModulePath()` |
| `LuaWasmEngine` | `LuaEngine` |

## From 2.0 to 2.1

If your host turns `meta.kind` into Redis's wording, handle the new kind `compile`
first. Unlike the other kinds, its `err` is a real message (Lua's), and Redis sends it as
`-ERR Error compiling script (new function): <err>`. See
[errors.md](errors.md#compile-errors).

## From 1.x to 2.x

Version 2.0 changes some behavior your host can see. Most applications only need to:

1. Replace `LuaWasmEngine` with `LuaEngine` (the old name still works but is
   deprecated).
2. Remove `maxMemoryBytes` from `limits`, and pass whole, non-negative numbers for the
   other limits.
3. Check the error handling: `code` can be missing, a string error's code is always
   `ERR`, and scripts see Redis 7 error tables. To keep 1.x-style string errors, use
   `profile: "redis-6.2"` or `compat: { tableErrors: false }`.

The full list, with what to do for each item, is in the
[changelog's breaking changes](../CHANGELOG.md#breaking-changes).
