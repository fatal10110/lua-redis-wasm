---
name: lua-redis-implement
description: Implement a change in lua-redis-wasm end to end - read the issue, confirm the behavior on real Redis and Valkey servers, change the C runtime, the TypeScript engine and the docs together, test every compat profile, verify with the WASM rebuilt, and open a PR. Use when the user asks to implement, fix or pick up an issue, bug or feature in this repository ("implement #98", "fix the shebang bug", "add a compat flag"). Not for reviewing a PR (lua-redis-review) or answering review comments (lua-redis-fix-comments).
argument-hint: <issue-number | description>
---

# Implement a change

The goal is a PR a strict reviewer can approve without discussion: it does what the issue asks, matches real servers, and proves both with tests.

Read [references/project-rules.md](references/project-rules.md) first, in full. It holds the rules (R1-R13), the table of files that change together, and the verification commands.

## 1. Understand the work

Read the issue and its comments:

```bash
gh api repos/fatal10110/lua-redis-wasm/issues/<N> --jq '{number,title,state,body,labels:[.labels[].name]}'
gh api repos/fatal10110/lua-redis-wasm/issues/<N>/comments --jq '.[]|{user:.user.login,created_at,body}'
```

Then read the spec of the area: `docs/abi.md`, `docs/errors.md`, `docs/compat.md`, `docs/host-interface.md` or `docs/limits.md`.

Issues here give a summary, evidence from real servers, and a proposal. The evidence is a claim to check, and the proposal is a suggestion: what must hold is the server behavior. If the proposal conflicts with a rule or a spec, say so and take the option the rules support.

## 2. Establish the behavior

Before writing code, run the issue's scripts, and the edge cases near them, on real servers and on the current engine with the two scripts in the rules file. This gives you three things:

- proof that the bug still exists;
- the expected value for every profile, which goes into the tests;
- the versions that differ, which decides whether it needs a compat flag (R7).

Edge cases worth a run: no argument and too many; `nil`, boolean, table and number arguments; NUL and `0xff` bytes; empty strings; the same error uncaught, under `pcall`, under `xpcall`, and rethrown; code inside a coroutine; RESP3 after `redis.setresp(3)`.

Commands that need data or a host reply cannot be compared this way. Read the version's source instead and cite the function.

## 3. Write the change

- Branch from an up-to-date `main`. If the working tree has someone else's changes, stop and ask.
- Write the failing test first, with the values from step 2.
- Fix the cause where it is. The C runtime decides Lua behavior; TypeScript encodes, decodes and calls the host. Do not patch in TypeScript what the runtime gets wrong.
- Go through "What changes together" row by row for what you touched.
- In C, for each new path ask: what if this allocation fails, what if this raises, how deep can it nest, who frees the buffer (R5)?
- Keep to the issue. Something adjacent that is wrong becomes a follow-up issue, not part of this diff (R13).

## 4. Test

- One test per claim in the issue, plus the unhappy paths.
- Behavior that a profile can change is tested on every profile, `undefined` included. `test/profile-wording.test.ts` shows the table form.
- New bytes on the wire: test NUL and non-UTF-8 content.
- Host callbacks: test a callback that throws and one that returns a malformed reply, and that the engine still works after it.
- C code that a script cannot reach from TypeScript is tested in `wasm/src/tests/`.

## 5. Verify

Run the whole verification block of the rules file and read the output. Then read your own diff against R1-R13.

If something fails that you cannot fix within the issue, report it. Do not skip the test or loosen it.

## 6. Open the PR

Add the `CHANGELOG.md` entry under `[Unreleased]` (Added, Changed or Fixed) in the style of the entries there: what a user sees now, what it was before, the issue number.

Push the branch and open one PR against `main`, ready for review:

```bash
gh api repos/fatal10110/lua-redis-wasm/pulls -f title='<type>(<scope>): <what> (#<N>)' -f head='<branch>' -f base=main -F body=@<file>
```

```markdown
## Summary
<what was wrong or missing, and what happens now>

Closes #<N>

## Public API / ABI changes
<None, or each one with its compatibility>

## Evidence
| Script | Servers checked | Reply | Engine |
|---|---|---|---|

## Tests
<what the new tests prove>

Verification:
- `docker-build.sh` / `docker-test.sh`: <result>
- `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run build:ts`: <result>
- `npm run test:skip-wasm`: <passed>/<total>

## Notes
<deviations from the issue and why, follow-ups, stale CLAUDE.md or AGENTS.md lines; or None>
```

Report only results you saw. Do not merge. Finish with the PR link, any deviation, and anything you could not verify.
