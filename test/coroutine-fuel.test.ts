/**
 * Fuel for coroutines (#75): each one is charged when it is created, so work
 * spread over many short coroutines is bounded by maxFuel, and the charged
 * coroutine.create / coroutine.wrap behave as the server's.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { load, LuaEngine } from "../src/index.js";
import type { CompatProfile, EngineLimits, RedisHost, ReplyValue } from "../src/types.js";

type ErrReply = { err: Buffer; code?: Buffer; meta?: { line: number; sha: string } };

// A regression hangs rather than fails, so every test carries a timeout.
const TIMEOUT = { timeout: 30_000 };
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
const MAX_FUEL = 100_000;

const host: RedisHost = {
  redisCall: () => ({ ok: Buffer.from("OK") }),
  redisPcall: () => ({ ok: Buffer.from("OK") }),
  log: () => {},
};

async function engineFor(profile?: CompatProfile, limits: EngineLimits = { maxFuel: MAX_FUEL }): Promise<LuaEngine> {
  return (await load({ limits, profile })).create(host);
}

function assertKilled(value: ReplyValue, line?: number): void {
  assert.ok(value && typeof value === "object" && "err" in value, `expected the kill, got ${String(value)}`);
  const reply = value as ErrReply;
  assert.equal(reply.err.toString("utf8"), "Script killed by fuel limit");
  assert.equal(reply.code?.toString("utf8"), "ERR");
  if (line !== undefined) {
    assert.equal(reply.meta?.line, line);
  }
}

const SPAWN = `local count = 0
local function spawn(depth)
  count = count + 1
  if depth == 0 then return end
  for i = 1, 8 do
    local co = coroutine.create(spawn)
    coroutine.resume(co, depth - 1)
  end
end
`;

for (const profile of PROFILES) {
  const name = profile ?? "default";

  test(`coroutine fuel (${name}): a tree of short coroutines is killed`, TIMEOUT, async () => {
    const engine = await engineFor(profile);
    assertKilled(engine.eval(`${SPAWN}coroutine.resume(coroutine.create(spawn), 7)\nreturn count`));
    assert.equal(engine.eval("return 1 + 1"), 2);
  });

  test(`coroutine fuel (${name}): a driver of yielding coroutines is killed`, TIMEOUT, async () => {
    const engine = await engineFor(profile);
    const driver = `${SPAWN}while true do
  local co = coroutine.create(function() while true do spawn(6) coroutine.yield() end end)
  coroutine.resume(co)
end`;
    assertKilled(engine.eval(driver));
    assert.equal(engine.eval("return 1 + 1"), 2);
  });
}

test("coroutine fuel: create and wrap each charge 1000 instructions", TIMEOUT, async () => {
  const engine = await engineFor();
  for (const fn of ["create", "wrap"]) {
    const script = (n: number) => `local f = function() end for i = 1, ${n} do coroutine.${fn}(f) end return 'done'`;
    // The loop itself runs under 1000 instructions, so only coroutines count.
    assert.equal(String(engine.eval(script(99))), "done", fn);
    assertKilled(engine.eval(script(100)), 1);
    // Each evaluation starts with the full budget.
    assert.equal(String(engine.eval(script(99))), "done", fn);
  }
});

test("coroutine fuel: a rejected argument creates no coroutine and is not charged", TIMEOUT, async () => {
  const engine = await engineFor();
  assert.equal(
    engine.eval("local n = 0 for i = 1, 110 do if not pcall(coroutine.create, 1) then n = n + 1 end end return n"),
    110,
  );
});

test("coroutine fuel: the kill at a creation cannot be caught", TIMEOUT, async () => {
  const engine = await engineFor();
  const scripts = [
    "while true do pcall(coroutine.create, function() end) end",
    "while true do pcall(coroutine.wrap, function() end) end",
    "while true do xpcall(function() coroutine.wrap(function() end)() end, function(e) while true do end end) end",
    // Spent inside a coroutine: the resumer is stopped too.
    "local co = coroutine.wrap(function() while true do pcall(coroutine.create, function() end) end end)\nwhile true do pcall(co) end",
    "for i = 1, 100 do pcall(coroutine.create, function() end) end\nreturn 'returned normally'",
  ];
  for (const script of scripts) {
    assertKilled(engine.eval(script));
    assert.equal(engine.eval("return 1 + 1"), 2, script);
  }
});

test("coroutine fuel: the kill line is the line of the creating call", TIMEOUT, async () => {
  const engine = await engineFor(undefined, { maxFuel: 2000 });
  assertKilled(
    engine.eval("local f = function() end\nlocal a = coroutine.create(f)\n\nlocal b = coroutine.wrap(f)\nreturn 1"),
    4,
  );
});

// Errors, readonly protection and coroutine behavior in one script. The replies
// are those of redis 6.2, 7.0, 7.2, 7.4, 8.0 and valkey 8.0, 9.0, which all
// answer the same.
const LIBRARY = `local out = {}
local function add(...)
  local t = {}
  for i = 1, select('#', ...) do
    local v = select(i, ...)
    t[i] = type(v) == 'table' and tostring(v.err) or tostring(v)
  end
  out[#out + 1] = table.concat(t, '|')
end
local f = function() end
add(pcall(coroutine.create))
add(pcall(coroutine.wrap, 1))
add(pcall(coroutine.create, tostring))
add(pcall(coroutine.wrap, coroutine.create))
add(pcall(function() coroutine.create('x') end))
add(pcall(function() local w = coroutine.wrap w({}) end))
add(pcall(function() coroutine.create = 1 end))
add(pcall(function() coroutine.wrap = nil end))
add(pcall(rawset, coroutine, 'create', 1))
add(type(coroutine.create), type(coroutine.wrap), type(coroutine.create(f)), type(coroutine.wrap(f)))
add(pcall(coroutine.create, f, 1, 2) == true, select('#', coroutine.create(f, 1, 2)), select('#', coroutine.wrap(f, 1)))
local co = coroutine.create(function(a, b) local c = coroutine.yield(a + b) error('boom' .. c) end)
add(coroutine.status(co))
add(coroutine.resume(co, 1, 2))
add(coroutine.status(co))
add(coroutine.resume(co, 'x'))
add(coroutine.status(co))
add(coroutine.resume(co))
local w = coroutine.wrap(function(a) local b = coroutine.yield(a, 2) return b, coroutine.running() ~= nil end)
add(w(1))
add(w('z'))
add(pcall(w))
add(pcall(coroutine.wrap(function() error('in wrap') end)))
add(pcall(coroutine.wrap(function() error({err = 'ERR table'}) end)))
local n = {}
for k in pairs(coroutine) do n[#n + 1] = k end
table.sort(n)
add(unpack(n))
return out
`;
const LIBRARY_REPLY = [
  "false|bad argument #1 to '?' (Lua function expected)",
  "false|bad argument #1 to '?' (Lua function expected)",
  "false|bad argument #1 to '?' (Lua function expected)",
  "false|bad argument #1 to '?' (Lua function expected)",
  "false|user_script:15: bad argument #1 to 'create' (Lua function expected)",
  "false|user_script:16: bad argument #1 to 'w' (Lua function expected)",
  "false|user_script:17: Attempt to modify a readonly table",
  "false|user_script:18: Attempt to modify a readonly table",
  "false|Attempt to modify a readonly table",
  "function|function|thread|function",
  "true|1|1",
  "suspended",
  "true|3",
  "suspended",
  "false|user_script:22: boomx",
  "dead",
  "false|cannot resume dead coroutine",
  "1|2",
  "z|true",
  "false|cannot resume dead coroutine",
  "false|user_script:33: in wrap",
  "false|ERR table",
  "create|resume|running|status|wrap|yield",
];

for (const profile of PROFILES) {
  test(`coroutine library (${profile ?? "default"}): create and wrap behave as on the server`, TIMEOUT, async () => {
    const engine = await engineFor(profile);
    const reply = engine.eval(LIBRARY);
    assert.ok(Array.isArray(reply), `expected an array, got ${JSON.stringify(reply)}`);
    assert.deepEqual(reply.map(String), LIBRARY_REPLY);
  });
}
