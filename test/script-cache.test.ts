/**
 * The cache of compiled scripts (#121, wasm/src/script_cache.c): a script the
 * engine has seen runs from its compiled form. Nothing a script or the host sees
 * may depend on it, and it may not take heap a script needs. Its bounds and its
 * eviction order are tested in wasm/src/tests/script_cache_smoke.c.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { LuaEngine } from "../src/index.js";
import type { CompatProfile, RedisHost, ReplyValue } from "../src/types.js";

const PROFILES: Array<CompatProfile | undefined> = [
  undefined,
  "redis-6.2",
  "redis-7.0",
  "redis-7.2",
  "redis-7.4",
  "redis-8.0",
  "valkey-8.0",
  "valkey-9.0",
];
const MB = 1024 * 1024;

function host(overrides: Partial<RedisHost> = {}): RedisHost {
  return {
    redisCall: (args) => args[args.length - 1] ?? null,
    redisPcall: (args) => args[args.length - 1] ?? null,
    log: () => {},
    ...overrides,
  };
}

/** Scripts whose reply shows what the compiled form must keep, or what a run could leave behind. */
const SCRIPTS: Array<string | Buffer> = [
  "",
  "return {KEYS[1], ARGV[1], #KEYS, #ARGV, select('#', ...)}",
  "return {1, -7, 0.1 * 30, 2^53, 'x', true, false}",
  Buffer.from("return 'a\0b\xff' .. \"\\0\"", "latin1"),
  "-- two lines\n\nerror('boom')",
  "local t = nil\nlocal u = 1\nreturn t.field",
  "local up = {}\nlocal function f()\n  return up.a.b\nend\nreturn f()",
  "local obj = {}\nobj:missing()",
  "return 1 +\n  {}",
  "return\nundefined_global",
  "x = 1",
  "KEYS[1] = 'changed' ARGV = nil",
  "error({err = 'MYERR table'})",
  "local n = 0 local function f() n = n + 1 return n end f() f() return f()",
  "local t = {n = 0} t.n = t.n + 1 t[#t + 1] = 'a' return {t.n, #t}",
  "local co = coroutine.wrap(function(a) local b = coroutine.yield(a + 1) return b * 2 end) return {co(1), co(5)}",
  "local f = function(a) return a + 1 end return loadstring(string.dump(f)) == nil",
  "local f = function(a) local b = a return function() return b .. 'x' end end return string.dump(f)",
  "return {type(rawget(_G, 'setfenv')), type(rawget(_G, 'getfenv')), type(rawget(_G, 'debug'))}",
  "return {pcall(function() error('in\\npcall') end)}",
  "return redis.call('ECHO', 'v')",
  "#!lua flags=no-writes\nreturn 5",
  "#!lua\n\nerror('third line')",
  "#!lua flags=bad\nreturn 1",
  "return +",
];

for (const profile of PROFILES) {
  const name = profile ?? "default";

  test(`script cache (${name}): every run of a script replies like the first run on a new engine`, async () => {
    const engine = await LuaEngine.create({ host: host(), profile });
    const compiled = await LuaEngine.create({ host: host(), profile });
    for (const script of SCRIPTS) {
      const fresh = await LuaEngine.create({ host: host(), profile });
      const expected = fresh.evalWithArgs(script, ["k"], ["a"]);
      compiled.compile(script);
      assert.deepEqual(compiled.evalWithArgs(script, ["k"], ["a"]), expected, `compiled: ${script}`);
      for (let run = 0; run < 3; run++) {
        assert.deepEqual(engine.evalWithArgs(script, ["k"], ["a"]), expected, `run ${run}: ${script}`);
      }
      assert.deepEqual(engine.compile(script), fresh.compile(script), `compile: ${script}`);
    }
  });

  test(`script cache (${name}): fuel is charged the same for every run`, async () => {
    let calls = 0;
    const counting = host({ redisCall: () => ((calls += 1), null) });
    const engine = await LuaEngine.create({ host: counting, profile, limits: { maxFuel: 20_000 } });
    const script = "local i = 0\nwhile true do\n  i = i + 1\n  redis.call('PING')\nend";
    const runs: Array<{ calls: number; reply: ReplyValue }> = [];
    for (let run = 0; run < 3; run++) {
      calls = 0;
      const reply = engine.eval(script);
      runs.push({ calls, reply });
    }
    assert.ok(runs[0].calls > 0);
    assert.match(String((runs[0].reply as { err: Buffer }).err), /Script killed by fuel limit/);
    assert.deepEqual(runs[1], runs[0]);
    assert.deepEqual(runs[2], runs[0]);
  });
}

test("script cache: scripts that differ in one byte, or only in the shebang line, are kept apart", async () => {
  const engine = await LuaEngine.createStandalone();
  for (let round = 0; round < 2; round++) {
    for (let i = 10; i < 100; i++) {
      assert.equal(engine.eval(`return ${i}`), i);
    }
    assert.deepEqual(engine.eval(Buffer.from("return 'a\0b'")), Buffer.from("a\0b"));
    assert.deepEqual(engine.eval(Buffer.from("return 'a\0c'")), Buffer.from("a\0c"));
    assert.equal(engine.eval("#!lua\nreturn 1"), 1);
    assert.match(String((engine.eval("#!lux\nreturn 1") as { err: Buffer }).err), /Unexpected engine/);
  }
});

/** Replies with the Lua memory in use (KB) once it is loaded; parsing its many constants leaves garbage. */
const MEASURE = `local count = collectgarbage('count') local t = {${Array.from(
  { length: 2000 },
  (_, i) => `'constant ${i}'`,
).join(",")}} return count`;

/** What loading MEASURE adds (KB) to the Lua memory of a VM without garbage. */
function loadCost(engine: LuaEngine): number {
  // Stopped, so that no collection falls between the two readings.
  const before = engine.eval("collectgarbage('collect') collectgarbage('stop') return collectgarbage('count')");
  return (engine.eval(MEASURE) as number) - (before as number);
}

test("script cache: a repeated script is not parsed again until reset()", async () => {
  const engine = await LuaEngine.createStandalone();
  const parsed = loadCost(engine);
  for (let run = 0; run < 3; run++) {
    const cached = loadCost(engine);
    assert.ok(cached < parsed * 0.75, `loading took ${cached} KB cached, ${parsed} KB parsed`);
  }
  engine.reset();
  const afterReset = loadCost(engine);
  assert.ok(afterReset > parsed * 0.9, `loading took ${afterReset} KB after reset(), ${parsed} KB parsed`);
});

/** Fills the cache to its size limit with scripts no test runs. */
function fillCache(engine: LuaEngine): void {
  for (let i = 0; i < 200; i++) {
    assert.equal(engine.compile(`return '${String(i).padStart(16 * 1024, "x")}'`), null);
  }
}

// Each needs nearly the whole heap: the sizes are just below the largest that fit
// after fillCache in the engine before it had a cache, and none fits next to a
// full cache that keeps its memory.
const HEAP_CASES: Array<[string, (engine: LuaEngine) => ReplyValue, ReplyValue]> = [
  [
    "small tables",
    (engine) => engine.eval("local t = {} for i = 1, 30 * 2^15 do t[i] = {} end return #t"),
    30 * 2 ** 15,
  ],
  [
    "strings, after a host call",
    (engine) =>
      engine.eval(
        "redis.call('PING') local t = {} for i = 1, 58 * 2^10 do t[i] = string.rep('x', 1000) .. i end return #t",
      ),
    58 * 2 ** 10,
  ],
  [
    "a cjson document",
    (engine) => engine.eval(`local s = string.rep('x', ${36.25 * MB} / 8) return #cjson.encode({s, s})`),
    (36.25 * MB) / 4 + 7,
  ],
  [
    "a cmsgpack document",
    (engine) => engine.eval(`local s = string.rep('x', ${62 * MB} / 8) return #cmsgpack.pack({s, s})`),
    (62 * MB) / 4 + 11,
  ],
  ["ARGV", (engine) => engine.evalWithArgs("return #ARGV[1]", [], [Buffer.alloc(30 * MB, 0x61)]), 30 * MB],
  ["the script text", (engine) => engine.compile(Buffer.alloc(61 * MB, 0x20)), null],
];

for (const [what, run, expected] of HEAP_CASES) {
  test(`script cache: a full cache leaves the whole heap to ${what}`, async () => {
    const engine = await LuaEngine.create({ host: host(), limits: { maxFuel: 1_000_000_000 } });
    fillCache(engine);
    assert.deepEqual(run(engine), expected);
    // The dropped scripts still run.
    fillCache(engine);
    assert.deepEqual(
      engine.eval(`return '${"0".padStart(16 * 1024, "x")}'`),
      Buffer.from("0".padStart(16 * 1024, "x")),
    );
  });
}

// The largest string that fits depends on malloc extending its last free block, which
// it stops doing for good once a request fails. The heap ends just below the cache
// when the script is loaded, so loading it from the cache must not run into that.
for (const [constantKb, argMb] of [
  [1900, 26.5],
  [1200, 27.25],
]) {
  test(`script cache: a ${constantKb} KB script with ${argMb} MB of ARGV has the same heap left, cached or not`, async () => {
    const script = `local c = '${"k".repeat(constantKb * 1024)}' local s = string.rep('x', tonumber(ARGV[2])) return #s + #c`;
    const arg = Buffer.alloc(argMb * MB, 0x61);
    // All of these fit without a cache; the limit is 1215 KB and 1147 KB.
    for (const kb of [768, 896, 1024, 1088]) {
      for (const compileFirst of [false, true]) {
        const engine = await LuaEngine.createStandalone();
        if (compileFirst) {
          assert.equal(engine.compile(script), null);
        }
        const reply = engine.evalWithArgs(script, [], [arg, Buffer.from(String(kb * 1024))]);
        assert.equal(reply, (kb + constantKb) * 1024, `string.rep of ${kb} KB, compiled first: ${compileFirst}`);
      }
    }
  });
}
