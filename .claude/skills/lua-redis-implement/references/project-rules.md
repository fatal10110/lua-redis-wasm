# Project rules

The rules a change to lua-redis-wasm is written and reviewed against. `lua-redis-implement`,
`lua-redis-review` and `lua-redis-fix-comments` cite them by ID. `AGENTS.md` explains the
architecture; the files in `docs/` are the specs. Where this file and a spec disagree, the spec wins.

## Hard rules

| ID | Rule |
|---|---|
| R1 | **Real servers define the behavior.** What Redis or Valkey does is shown by a real server or by the version's source, never by memory or by this engine's own output. State which versions you checked. |
| R2 | **`vendor/` is never edited.** It is a submodule pinned to a Valkey release. Changed behavior of a vendored file goes in a wrapper in `wasm/src/`, as `lua_cjson_checked.c` and `lua_cmsgpack_checked.c` do. Moving the pin, or compiling another vendored file, needs an issue that asks for it and a check of `THIRD_PARTY_NOTICES.md`. |
| R3 | **Binary-safe throughout.** Script, KEYS, ARGV, replies, errors and log messages are bytes: `Buffer` in TypeScript, pointer and length in C. No `strlen`, `%s` or string round trip on script or host data. A deliberate cut at NUL (as in error messages, see `docs/abi.md`) matches Redis and is documented. |
| R4 | **Host imports never throw.** An exception that unwinds through the VM's WASM frames corrupts it. Each import catches everything and reports through its return value, which C raises as a Lua error. The one exception is a `WasmFault`, which marks the engine unusable. |
| R5 | **Lua errors stay inside protected calls.** Anything on the eval path that can raise or allocate runs under `lua_pcall` or `lua_cpcall`; out of memory is an ordinary error, not a panic. Recursion over data is depth-limited and calls `lua_checkstack`. `malloc` and `alloc` results are checked, and sizes from outside are checked for overflow. |
| R6 | **Flags, not text.** The host learns what kind of error it has from ABI flags set where the error is raised, never by matching message text, which scripts and hosts control. |
| R7 | **Version differences go through the compat profile.** No behavior that differs between versions is hard-coded for one of them. With no profile the behavior is `valkey-8.0`'s, except for the wording listed in `docs/compat.md`. |
| R8 | **Limits are enforced in WASM only** (`maxFuel`, `maxReplyBytes`, `maxArgBytes`), and a script cannot catch the fuel kill. |
| R9 | **Browser-safe.** `src/` has no static `node:` import, and touches no `Buffer`, `process` or `global` while the module loads. Node-only code lives in `src/loader.ts`; a loader change is made in `src/loader.browser.ts` too, or shared through `src/loader-core.ts`. |
| R10 | **No runtime dependencies.** `package.json` has only `devDependencies`. A new one needs a stated reason. |
| R11 | **The public API is semver.** What `src/index.ts` exports, and the shape of `ReplyValue`, change compatibly unless the issue asks for a break. A break is listed in the PR and the changelog. |
| R12 | **Every behavior has a test that fails without the change**, unhappy paths included. No skipped tests and no loosened assertions. |
| R13 | **One issue, no scope creep.** No unrelated refactoring, no version bump (releases are their own PR), no edits to `CLAUDE.md` or `AGENTS.md` unless the issue asks: say in the PR when they went stale. |

## What changes together

A change to the left column is incomplete without the right one.

| Change | Also |
|---|---|
| Encoding, reply tag, script error flag | `wasm/include/abi.h`, `src/codec.ts`, `docs/abi.md`; the smoke test that reads the layout (`wasm/src/tests/runtime_panic_smoke.c`); both directions in `test/codec.test.ts` |
| Any breaking ABI change | `REDIS_LUA_WASM_ABI_VERSION` in `abi.h`, the Versioning list in `docs/abi.md`, the `_Static_assert` in `runtime_panic_smoke.c`, the ABI version named in `src/` comments, the changelog |
| New WASM export | `abi.h`, `EXPORTED_FUNCTIONS` in `wasm/build/build.sh`, `WasmExports` in `src/loader-core.ts` (optional if an older custom `.wasm` must keep working), `docs/abi.md` |
| New or changed host import | `abi.h`, `wasm/src/library_host.js`, `wasm/src/tests/test_host_stubs.c`, the import table in `src/engine.ts` (`load()`) and its guards in `src/host-imports.ts`, `docs/abi.md`; `docs/host-interface.md` if the host sees it |
| New C file | the source lists of both `wasm/build/build.sh` and `wasm/build/run-smoke-tests.sh` |
| Compat flag or profile | the `COMPAT_*` macros in `wasm/src/runtime.c`, the same constants and the profile tables in `src/compat.ts`, the types in `src/types.ts`, the tables in `docs/compat.md`, tests for every profile |
| Error text, code or `meta` | `docs/errors.md`, and `docs/compat.md` when it differs by version; `test/error-model.test.ts` or `test/profile-wording.test.ts` |
| Limits, memory or stack behavior | `docs/limits.md`, `test/limits.test.ts` or `test/vm-robustness.test.ts` |
| Public API | JSDoc, `src/index.ts`, the README (guide and API table) |
| Anything a user can notice | `CHANGELOG.md` under `[Unreleased]` |

`test/shared-constants.test.ts` compares the constants that C and TypeScript both define (compat bits,
reply tags, script error and script flags, redisProps kinds and value types, the ABI version) and fails
when one side is missing one. A new group of them needs its name prefix in that test.

## Comparing with real servers

Two scripts next to this file print the reply of every supported version. Paths are relative to
the `lua-redis-implement` skill directory; run them from the root of the checkout you are testing.

```bash
<skill>/scripts/real-redis.sh "error('ERR x', 0)"                             # real servers, raw RESP
node --import tsx <skill>/scripts/engine-eval.mts "error('ERR x', 0)"         # this engine, every profile
```

Both take `-c load` (`SCRIPT LOAD`, `compile()`) and `-f <file>`. `SERVERS="redis:7.4"` limits the
first one. It needs Docker.

The replies are not meant to be byte-identical for script errors. The engine returns `err`, `code`
and `meta`, and the host adds the wording and the `script: <sha>, on @user_script:<line>.` suffix.
`docs/errors.md` says which part is whose. For the reason behind a behavior, read
`vendor/valkey/src/script_lua.c`, `eval.c` and `script.c` (Valkey 8.0 only; Redis 6.2 has it in
`src/scripting.c`, which is not vendored).

## Verification

The steps of `.github/workflows/ci.yml`:

```bash
git submodule update --init --depth 1   # once per checkout
npm ci                                  # once per checkout
./wasm/build/docker-build.sh            # after any change in wasm/ (seconds, once the image is pulled)
./wasm/build/docker-test.sh             # native smoke tests, after any change in wasm/
npm run lint
npm run format:check                    # `npm run format` fixes what it reports
npm run typecheck                       # src/ and test/
npm run build:ts                        # before the tests: they check the built browser bundle
npm run test:skip-wasm
```

- Most tests load the built WASM. "File not found" or "Cannot find module" for `redis_lua.wasm` or
  `redis_lua.mjs` means it was not built, not that the code is wrong. A build from before your last
  C change tests old code.
- One file: `node --test --test-timeout=60000 --import tsx test/<name>.test.ts`.
- Docker is required. If `docker info` fails and `dockerd` is installed (cloud containers), start
  it: `nohup dockerd >/tmp/dockerd.log 2>&1 &`. If there is no Docker at all, only CI can verify the
  change: say so in the PR and do not report the tests as passed.

## Style

- TypeScript: strict, no `any` without a reason, JSDoc on exports, double quotes, semicolons.
- C: the style of the file you are in. A comment says why, and names the Redis function or issue
  when behavior is copied on purpose.
- Tests: `node:test` and `node:assert/strict`, in the `test/` file of that topic; a new topic gets a
  new file.
- PR titles become the squash commit: `fix(runtime): keep a script's leading ERR (#93)`. The types and
  scopes in use are in `git log --oneline`.
