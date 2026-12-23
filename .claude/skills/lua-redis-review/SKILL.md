---
name: lua-redis-review
description: Strict review of a lua-redis-wasm PR or branch - checks each claim of the linked issue, rebuilds the WASM and reruns the tests, compares the behavior with real Redis and Valkey servers on every compat profile, checks C memory safety, the ABI, binary safety and browser safety, and posts findings as inline PR comments. Use when the user asks to review, check or validate a PR, a branch or an implementation in this repository ("review PR 97", "is #98 really fixed?", "check my branch before merge"). Prefer it over a generic code review here. Review only - fixes belong to lua-redis-fix-comments.
argument-hint: <pr-number | issue-number | empty for current branch>
---

# Review a change

You stand between "done" and `main`. The PR description is a claim; evidence is the diff, a test run you did yourself, and a real server's reply. Do not fix code, push or merge.

Read [the project rules](../lua-redis-implement/references/project-rules.md) first, in full. Findings cite its rule IDs (R1-R13) and its "What changes together" table.

## 1. Collect

```bash
gh api repos/fatal10110/lua-redis-wasm/pulls/<PR> --jq '{number,title,state,head:.head.sha,branch:.head.ref,base:.base.ref,body}'
gh api 'repos/fatal10110/lua-redis-wasm/pulls/<PR>/files?per_page=100' --jq '.[]|[.status,.additions,.deletions,.filename]|@tsv'
```

Read the issues it closes, with comments, and the `docs/` specs of the area. Check out the head in a separate worktree, so your build does not disturb other work. For a PR from a fork you do not know, read the diff for changes to scripts, build files and dependencies before you run anything from it.

## 2. Verify it yourself

Run the verification block of the rules file at the head, starting with the WASM build: a stale `redis_lua.wasm` makes the tests check old code. A failure is a blocker; keep the output.

Check that new tests prove something: with the source change reverted and the WASM rebuilt, they must fail. Do this for the main behavior at least.

## 3. Check the issue

One row for each claim or requirement of the issue: **met** (code and a test that would fail), **partial** (no test, or a test that misses the claim) or **unmet**. Name the code and the test.

## 4. Compare with real servers

Run the issue's scripts and your own edge cases through `real-redis.sh` and `engine-eval.mts` (see the rules file). Choose cases the author did not list: other argument types and counts, NUL bytes, the error caught and rethrown, a coroutine, RESP3, the profile nobody mentioned. A difference that `docs/compat.md` or an open issue does not already record is a finding even when every test passes.

## 5. Read the diff

Go through R1-R13 one at a time, then the "What changes together" table for each file touched. Look for:

- **C memory (R5):** unchecked `malloc`; a leak or double free on the error path; a `lua_error` that jumps over a `free`; `uint32_t` overflow in a size sum; recursion without a depth limit or `lua_checkstack`; an unbalanced Lua stack; a pointer from `lua_tolstring` used after its value left the stack.
- **Unprotected calls (R5):** a Lua API call that can raise or allocate outside `lua_pcall` or `lua_cpcall`.
- **Buffer ownership:** every `PtrLen` freed once, by the side `docs/abi.md` names. A `HEAPU8` view used after its buffer was freed.
- **Fuel (R8):** a way for a script to loop without being charged, or to catch the kill.
- **Error origin (R6):** a script or host that can forge the new error kind with a lookalike string or table.
- **Decoding:** lengths and counts from the wire checked against the buffer before use.
- **Compat (R7):** the bits in `runtime.c` and `compat.ts` agree; aliased profiles still behave the same.
- **State:** globals, registry entries or C statics that survive into the next `eval`, or are not cleared by `reset()`.
- **Browser (R9):** the change was made in one loader only.
- **Docs:** a spec, the README or the changelog that now says something false.

## 6. Report

Severity:

- **blocker** - wrong behavior against a real server, memory unsafety, a sandbox or limit escape, failed verification, an unmet requirement, an undeclared breaking change.
- **major** - a missing test for a claim, a missed row of "What changes together", a broken rule without a stated reason, scope creep.
- **minor** - naming, comments, wording. Write "(optional)" on one that need not hold up the merge.

Each finding has `path:line`, the rule or requirement, what is wrong with the input that shows it, and the fix. Confirm it before you post it: run it or trace it. Drop what you cannot confirm. No praise and no summary of the diff.

Show the user the report, then post it as one review. Inline comments go on lines that are in the diff; the rest goes in the body.

```bash
gh api repos/fatal10110/lua-redis-wasm/pulls/<PR>/reviews --method POST --input review.json
```

```json
{
  "event": "COMMENT",
  "commit_id": "<head sha>",
  "body": "Review: changes needed\n\n<requirement table>\n\n<findings without a line>",
  "comments": [
    { "path": "wasm/src/redis_api.c", "line": 120, "side": "RIGHT", "body": "**blocker, R5** ..." }
  ]
}
```

Always use `COMMENT`: author and reviewer are often the same account, and GitHub refuses to approve or request changes on your own PR. The first line of the body is the verdict, `Review: approved` or `Review: changes needed`. Approve only when verification passed, every row is **met**, and nothing but optional minors is open.

On a later round, review what changed since the head you last reviewed, and check that each earlier finding is fixed or answered with evidence.
