/**
 * EngineLimits: maxReplyBytes (enforced while the reply is encoded),
 * maxArgBytes, maxFuel for pattern matching and string.find, and limit
 * validation. All limits are enforced by the WASM runtime.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { load, LuaEngine } from "../src/index.js";
import type { CompatProfile, EngineLimits, RedisHost, ReplyValue } from "../src/types.js";

type ErrReply = { err: Buffer; code?: Buffer; meta?: { line: number; sha: string } };

const REPLY_LIMIT = "reply exceeds configured limit";
const ARG_LIMIT = "KEYS/ARGV exceeds configured limit";

function host(overrides: Partial<RedisHost> = {}): RedisHost {
  return {
    redisCall: () => ({ ok: Buffer.from("OK") }),
    redisPcall: () => ({ ok: Buffer.from("OK") }),
    log: () => {},
    ...overrides,
  };
}

async function engineWith(limits: EngineLimits, overrides: Partial<RedisHost> = {}): Promise<LuaEngine> {
  return (await load({ limits })).create(host(overrides));
}

function assertErr(value: ReplyValue, message: string | RegExp): ErrReply {
  assert.ok(value && typeof value === "object" && "err" in value, `expected an error reply, got ${String(value)}`);
  const reply = value as ErrReply;
  if (typeof message === "string") {
    assert.equal(reply.err.toString("utf8"), message);
  } else {
    assert.match(reply.err.toString("utf8"), message);
  }
  return reply;
}

function assertUsable(engine: LuaEngine): void {
  assert.equal(engine.eval("return 1 + 1"), 2);
  assert.deepEqual(engine.evalWithArgs("return {KEYS[1], ARGV[1]}", ["k"], ["a"]), [
    Buffer.from("k"),
    Buffer.from("a"),
  ]);
}

function sha1(script: string): string {
  return createHash("sha1").update(script).digest("hex");
}

// A small Lua value that expands into 2^n leaf arrays when encoded: every
// reference to the shared subtable is encoded again.
const shared = (n: number) => `local t = {} for i = 1, ${n} do t = {t, t} end return t`;

// =============================================================================
// maxReplyBytes (#69, #53)
// =============================================================================

test("maxReplyBytes: a shared-subtable reply fails at the limit, quickly (#69)", async () => {
  const engine = await engineWith({ maxReplyBytes: 1000 });
  const started = Date.now();
  assertErr(engine.eval(shared(21)), REPLY_LIMIT);
  assertErr(engine.eval(shared(30)), REPLY_LIMIT);
  // The encoder stops at the first write past 1000 bytes instead of building
  // millions of arrays first (which took ~0.75 s and then aborted with OOM).
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
  assertUsable(engine);
  assert.equal((engine.eval("return {1, 2, 3}") as unknown[]).length, 3);
});

test("maxReplyBytes: a reply of exactly the limit passes, one byte more fails", async () => {
  // A bulk reply is a 5-byte header plus the payload.
  const engine = await engineWith({ maxReplyBytes: 64 });
  assert.deepEqual(engine.eval("return string.rep('x', 59)"), Buffer.alloc(59, "x"));
  assertErr(engine.eval("return string.rep('x', 60)"), REPLY_LIMIT);

  // Nested: array header (5) + two integers (13 each) = 31 bytes.
  const nested = await engineWith({ maxReplyBytes: 31 });
  assert.deepEqual(nested.eval("return {1, 2}"), [1, 2]);
  const over = await engineWith({ maxReplyBytes: 30 });
  assertErr(over.eval("return {1, 2}"), REPLY_LIMIT);
  assertUsable(over);
});

test("maxReplyBytes: applies to returned {err=} and {ok=} tables but not to script errors", async () => {
  const engine = await engineWith({ maxReplyBytes: 16 });
  assertErr(engine.eval("return {err = 'ERR ' .. string.rep('e', 40)}"), REPLY_LIMIT);
  assertErr(engine.eval("return {ok = string.rep('o', 40)}"), REPLY_LIMIT);
  // A script-aborting error is reported in full, whatever its size.
  const reply = assertErr(engine.eval(`error('${"z".repeat(100)}')`), /z{100}/);
  assert.ok(reply.meta);
});

test("maxReplyBytes: a too-deep reply reports whichever limit it reaches first", async () => {
  const cyclic = "local t = {} t[1] = t return t";
  // 1000 levels of 5-byte array headers fit in 10 000 bytes: the depth guard fires.
  const roomy = await engineWith({ maxReplyBytes: 10_000 });
  assertErr(roomy.eval(cyclic), /reached lua stack limit/);
  assertUsable(roomy);
  // With 1000 bytes the reply limit is reached first.
  const tight = await engineWith({ maxReplyBytes: 1000 });
  assertErr(tight.eval(cyclic), REPLY_LIMIT);
  // And a depth-guard error reply larger than the limit is itself refused.
  const tiny = await engineWith({ maxReplyBytes: 8 });
  assertErr(tiny.eval(cyclic), REPLY_LIMIT);
  assertUsable(tight);
});

test("maxReplyBytes: without a limit, a reply too large for the heap is an error, not an abort", async () => {
  const engine = (await load()).createStandalone();
  assertErr(engine.eval(shared(21)), "reply encoding failed");
  assertUsable(engine);
});

test("maxReplyBytes: host replies to redis.call are not limited", async () => {
  const big = Buffer.alloc(4096, "h");
  const engine = await engineWith({ maxReplyBytes: 64 }, { redisCall: () => big });
  assert.equal(engine.eval("return #redis.call('GET', 'k')"), 4096);
});

// =============================================================================
// maxArgBytes (#53: enforced in WASM only)
// =============================================================================

test("maxArgBytes: the encoded KEYS/ARGV size is limited, inclusively", async () => {
  // count (4) + one entry: length (4) + 2 bytes = 10 bytes.
  const exact = await engineWith({ maxArgBytes: 10 });
  assert.deepEqual(exact.evalWithArgs("return KEYS[1]", ["ab"], []), Buffer.from("ab"));
  assertErr(exact.evalWithArgs("return KEYS[1]", ["abc"], []), ARG_LIMIT);
  assertErr(exact.evalWithArgs("return 1", ["a"], ["b"]), ARG_LIMIT);
  // eval (no KEYS/ARGV) is unaffected.
  assert.equal(exact.eval("return 1"), 1);
  assert.deepEqual(exact.evalWithArgs("return {KEYS[1]}", ["k"], []), [Buffer.from("k")]);
});

// =============================================================================
// maxFuel: pattern matching (#116)
// =============================================================================

const FUEL_KILL = "Script killed by fuel limit";
// Without the charge these scripts run for minutes or longer.
const FUEL_TIMEOUT = { timeout: 30_000 };
const PROFILES: (CompatProfile | undefined)[] = [
  undefined,
  "redis-6.2",
  "redis-7.0",
  "redis-7.2",
  "redis-7.4",
  "redis-8.0",
  "valkey-8.0",
  "valkey-9.0",
];

function assertFuelKill(value: ReplyValue, line: number): void {
  const reply = assertErr(value, FUEL_KILL);
  assert.equal(reply.code?.toString("utf8"), "ERR");
  assert.equal(reply.meta?.line, line);
}

// Exponential in the number of `a*`.
const BACKTRACK = "string.rep('a', 20), string.rep('a*', 20) .. 'b'";

for (const profile of PROFILES) {
  test(`maxFuel (${profile ?? "default"}): a backtracking pattern is killed`, FUEL_TIMEOUT, async () => {
    for (const limits of [{ maxFuel: 1000 }, {}]) {
      const engine = await LuaEngine.createStandalone({ limits, profile });
      assertFuelKill(engine.eval(`local x = 1\nreturn string.find(${BACKTRACK})`), 2);
      assert.equal(engine.eval("return 1 + 1"), 2);
    }
  });
}

test("maxFuel: every pattern function is charged", FUEL_TIMEOUT, async () => {
  const engine = await engineWith({ maxFuel: 100_000 });
  for (const script of [
    `return string.find(${BACKTRACK})`,
    `return string.match(${BACKTRACK})`,
    `return string.gsub(${BACKTRACK}, '')`,
    `for x in string.gmatch(${BACKTRACK}) do end`,
    `for x in string.gfind(${BACKTRACK}) do end`,
    `return string.rep('a', 20):find(string.rep('a*', 20) .. 'b')`,
    // The other repetitions, and captures.
    "return string.find(string.rep('a', 30), string.rep('a-', 30) .. 'b')",
    "return string.find(string.rep('a', 40), string.rep('a?', 40) .. 'b')",
    "return string.find(string.rep('a', 40), string.rep('(a+)', 20) .. 'b')",
    // Inside a callback of another match.
    `return string.gsub('x', 'x', function() return string.find(${BACKTRACK}) end)`,
  ]) {
    assertFuelKill(engine.eval(script), 1);
    assertUsable(engine);
  }
});

test("maxFuel: each loop of the matcher is charged for its length", FUEL_TIMEOUT, async () => {
  // 100,000 instructions are 1,000,000 matcher steps. In each script one kind of
  // work alone spends them, and the rest is far below.
  const engine = await engineWith({ maxFuel: 100_000 });
  const killed = {
    "characters repeated": "return string.find(string.rep('a', 1.1e6), '^a*$')",
    "start positions": "return string.find(string.rep('a', 1.1e6), '$')",
    "balanced scan": "return string.find('(' .. string.rep('a', 1.1e6), '^%b()')",
    "set per character": "return string.find(string.rep('a', 20), '^[' .. string.rep('b', 1e6) .. 'a]*$')",
    "set without a character": "local p = '^[' .. string.rep('b', 1e6) .. ']'\nfor i = 1, 20 do string.find('', p) end",
    "frontier set": "return string.find(string.rep('a', 20), '%f[' .. string.rep('b', 1e6) .. ']')",
    "back-reference":
      "local s = '(' .. string.rep('a', 5e5) .. ')'\nreturn string.find(string.rep(s, 12), '^(%b())' .. string.rep('%1', 11))",
    // Compares about 6000, 5999, 5998, ... bytes, and each comparison fails at the c.
    "back-reference that fails late":
      "return string.find(string.rep('a', 6000) .. 'b' .. string.rep('a', 5999) .. 'c' .. string.rep('d', 6000), '^(a*)b.-%1')",
    "replacement string": "return string.gsub(string.rep('a', 1000), '(b*)', string.rep('%1', 1000))",
    // Many short items, which the matcher passes over without calling itself.
    "back-references to an empty capture": "return string.find('x', '^(b*)' .. string.rep('%1', 1.1e6))",
    "back-references to one byte": "return string.find(string.rep('a', 1.2e6), '^(a)' .. string.rep('%1', 1.1e6))",
    "optional items at the end": "return string.find('', string.rep('a?', 1.1e6))",
    "short frontiers": "return string.find('a', '^a' .. string.rep('%f[%z]', 1.1e6))",
    // A set that is never closed is read to the end of the pattern, for an error
    // the script can catch.
    "unclosed set": "local p = '[' .. string.rep('a', 1e6)\nfor i = 1, 12 do pcall(string.match, 'a', p) end",
    "unclosed set, ] first":
      "local p = '[^]' .. string.rep('a', 1e6)\nfor i = 1, 12 do pcall(string.match, 'a', p) end",
    "unclosed set, ] escaped":
      "local p = '[' .. string.rep('a', 1e6) .. '%]'\nfor i = 1, 12 do pcall(string.match, 'a', p) end",
    "unclosed frontier set":
      "local p = '%f[' .. string.rep('a', 1e6)\nfor i = 1, 12 do pcall(string.match, 'a', p) end",
  };
  for (const [name, script] of Object.entries(killed)) {
    const reply = engine.eval(script);
    assert.ok(reply && typeof reply === "object" && "err" in reply, `${name}: ${String(reply)}`);
    assertErr(reply, FUEL_KILL);
    assertUsable(engine);
  }
  // A closed set is charged once each time it is read: twice would be too much here.
  const closed = "local p = '[' .. string.rep('b', 1e6) .. ']'\nfor i = 1, 7 do string.match('', p) end return 1";
  assert.equal(engine.eval(closed), 1);
  // The same back-reference pattern, with fewer comparisons.
  const few = "local s = '(' .. string.rep('a', 5e5) .. ')'\nreturn string.find(string.rep(s, 3), '^(%b())%1%1')";
  assert.equal(engine.eval(few), 1);
  // Long captures, but each comparison fails at its first byte and costs one step.
  const early = "return string.find('a' .. string.rep('b', 1e5), '^(.-)%1$')";
  assert.equal(engine.eval(early), null);
});

test("maxFuel: many short matches are charged too", FUEL_TIMEOUT, async () => {
  const engine = await engineWith({ maxFuel: 20_000 });
  const script = (n: number) =>
    `local s = string.rep('a', 1000) for i = 1, ${n} do string.find(s, '^a*$') end return 'done'`;
  assert.equal(String(engine.eval(script(100))), "done");
  assertFuelKill(engine.eval(script(300)), 1);
});

test("maxFuel: each evaluation counts its own matcher steps", FUEL_TIMEOUT, async () => {
  // 15,000 steps are charged as 1000 instructions, and 5000 steps are left over.
  const engine = await engineWith({ maxFuel: 2000 });
  for (let i = 0; i < 5; i++) {
    assert.equal(engine.eval("return string.find(string.rep('a', 15000), '^a*$')"), 1);
  }
  assertFuelKill(engine.eval("return string.find(string.rep('a', 20000), '^a*$')"), 1);
});

test("maxFuel: a script cannot catch the kill of a pattern", FUEL_TIMEOUT, async () => {
  const engine = await engineWith({ maxFuel: 100_000 });
  for (const script of [
    `while true do pcall(string.find, ${BACKTRACK}) end`,
    `pcall(string.gsub, ${BACKTRACK}, '') return 'returned normally'`,
    `xpcall(function() string.match(${BACKTRACK}) end, function() while true do end end) return 1`,
    `return coroutine.wrap(function() return string.find(${BACKTRACK}) end)()`,
    `local co = coroutine.create(function() for x in string.gmatch(${BACKTRACK}) do end end) coroutine.resume(co) return 1`,
    `local co = coroutine.wrap(function() while true do pcall(string.find, ${BACKTRACK}) end end) while true do pcall(co) end`,
    `return string.gsub('x', 'x', function() pcall(string.find, ${BACKTRACK}) return 'y' end)`,
  ]) {
    assertFuelKill(engine.eval(script), 1);
    assertUsable(engine);
  }
});

test("maxFuel: ordinary patterns over 1 MB of text fit the default budget together", FUEL_TIMEOUT, async () => {
  const engine = await engineWith({});
  const reply = engine.eval(`local s = string.rep('The quick brown fox, id=42; jumps over (the) lazy dog.\\n', 20000)
local words, pairs_ = 0, 0
for w in s:gmatch('%w+') do words = words + 1 end
for k, v in s:gmatch('(%w+)=(%w+)') do pairs_ = pairs_ + 1 end
return {
  words, pairs_, #s:match('^%s*(.-)%s*$'), #s:match('^.*$'),
  (select(2, s:gsub('%s+', ' '))), (select(2, s:gsub('[^%w_]', '_'))),
  (select(2, s:gsub('(.-)\\n', '%1;'))), (select(2, s:gsub('%b()', ''))),
}`);
  assert.deepEqual(reply, [220000, 20000, 1099999, 1100000, 200000, 320000, 20000, 20000]);
});

// =============================================================================
// maxFuel: plain string.find (#145)
// =============================================================================

// Compares 1e10 bytes.
const SLOW_FIND = "string.rep('a', 200000), string.rep('a', 100000) .. 'b'";

for (const profile of PROFILES) {
  test(`maxFuel (${profile ?? "default"}): a slow plain string.find is killed`, FUEL_TIMEOUT, async () => {
    const engine = await LuaEngine.createStandalone({ profile });
    // Plain on request, and because the pattern has no special characters.
    assertFuelKill(engine.eval(`local x = 1\nreturn string.find(${SLOW_FIND}, 1, true)`), 2);
    assertFuelKill(engine.eval(`local x = 1\nreturn string.find(${SLOW_FIND})`), 2);
    assert.equal(engine.eval("return 1 + 1"), 2);
  });
}

test("maxFuel: each part of a plain string.find is charged", FUEL_TIMEOUT, async () => {
  // 100,000 instructions are 1,000,000 steps. In each script one kind of work
  // alone spends them, and the rest is far below.
  const engine = await engineWith({ maxFuel: 100_000 });
  const killed = {
    "places where the first character is": "return string.find(string.rep('a', 1.1e6), 'ab', 1, true)",
    "bytes that are equal": "return string.find(string.rep('a', 1e6 + 11), string.rep('a', 1e6) .. 'b', 1, true)",
    "bytes passed over, no match": "local s = string.rep('a', 1e6)\nfor i = 1, 12 do string.find(s, 'b', 1, true) end",
    "bytes passed over, match":
      "local s = string.rep('a', 1e6) .. 'b'\nfor i = 1, 12 do string.find(s, 'b', 1, true) end",
    "bytes that are equal, match": "local s = string.rep('a', 1e6)\nfor i = 1, 12 do string.find(s, s, 1, true) end",
    // Without plain = true the pattern is first read for special characters.
    "pattern without special characters": "local p = string.rep('a', 1e6)\nfor i = 1, 12 do string.find('', p) end",
    "pattern with one at the end": "local p = string.rep('a', 1e6) .. '%a'\nfor i = 1, 12 do string.find('', p) end",
  };
  for (const [name, script] of Object.entries(killed)) {
    const reply = engine.eval(script);
    assert.ok(reply && typeof reply === "object" && "err" in reply, `${name}: ${String(reply)}`);
    assertErr(reply, FUEL_KILL);
    assertUsable(engine);
  }
  // The second script with fewer places to compare.
  const few = "return string.find(string.rep('a', 1e6 + 3), string.rep('a', 1e6) .. 'b', 1, true)";
  assert.equal(engine.eval(few), null);
});

test("maxFuel: a script cannot catch the kill of a plain string.find", FUEL_TIMEOUT, async () => {
  const engine = await engineWith({ maxFuel: 100_000 });
  for (const script of [
    `pcall(string.find, ${SLOW_FIND}) return 'returned normally'`,
    `while true do pcall(string.find, ${SLOW_FIND}) end`,
    `return coroutine.wrap(function() return string.find(${SLOW_FIND}) end)()`,
  ]) {
    assertFuelKill(engine.eval(script), 1);
    assertUsable(engine);
  }
});

test("maxFuel: ordinary plain searches over 1 MB cost little", FUEL_TIMEOUT, async () => {
  // Six searches in 2% of the default budget. The last one would cost all of it
  // if each place were charged for the whole length of the searched string.
  const engine = await engineWith({ maxFuel: 200_000 });
  const reply = engine.eval(`local s = string.rep('The quick brown fox, id=42; jumps over the lazy dog.\\n', 20000)
return {
  #s, s:find('nothing like this', 1, true) or 0, s:find('the lazy cat', 1, true) or 0,
  s:find('d', #s - 5, true) or 0, (s .. 'end'):find('end', 1, true), (s:find(s, 1, true)),
  s:find(string.rep('o', 10000), 1, true) or 0,
}`);
  assert.deepEqual(reply, [1060000, 0, 0, 1059996, 1060001, 1, 0]);
});

// =============================================================================
// Limit validation
// =============================================================================

test("limits: values that are not non-negative integers are rejected by load()", async () => {
  for (const limits of [
    { maxFuel: -1 },
    { maxFuel: Number.NaN },
    { maxReplyBytes: -5 },
    { maxArgBytes: "10" as unknown as number },
    // A fraction below 1 must not round down to 0 (no limit).
    { maxReplyBytes: 0.5 },
    { maxArgBytes: 0.9 },
    { maxFuel: 1000.5 },
    { maxArgBytes: Infinity },
  ]) {
    await assert.rejects(load({ limits }), RangeError, JSON.stringify(limits));
  }
});

test("limits: values beyond u32 saturate instead of wrapping", async () => {
  // 2^32 + 5 would wrap to 5 bytes.
  const engine = await engineWith({ maxArgBytes: 2 ** 32 + 5, maxReplyBytes: 2 ** 40 });
  assert.deepEqual(engine.evalWithArgs("return ARGV[1]", [], ["abcdef"]), Buffer.from("abcdef"));
  assert.deepEqual(engine.getLimits(), { maxArgBytes: 2 ** 32 + 5, maxReplyBytes: 2 ** 40 });
});

// =============================================================================
// Script SHA1 in error metadata (#57)
// =============================================================================

test("script errors carry the script's SHA1", async () => {
  const engine = await engineWith({});
  const script = "local x = 1\nerror('boom')";
  assert.equal(assertErr(engine.eval(script), /boom/).meta?.sha, sha1(script));
  assert.equal(assertErr(engine.evalWithArgs(script, ["k"], ["a"]), /boom/).meta?.sha, sha1(script));
  const syntax = "return +";
  assert.equal(assertErr(engine.eval(Buffer.from(syntax)), /user_script/).meta?.sha, sha1(syntax));
  // Error values the script returns are not decorated.
  assert.equal((engine.eval("return redis.error_reply('nope')") as ErrReply).meta, undefined);
});
