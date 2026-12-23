/**
 * Robustness of the C side of the module:
 * - cjson running out of memory raises Lua's "not enough memory" instead of
 *   aborting the module, without leaking its buffers (#74);
 * - cmsgpack.pack does the same (#117);
 * - nested C calls hit Lua's "C stack overflow" error instead of overflowing
 *   the WASM C stack (#77).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { load } from "../src/index.js";
import type { ReplyValue } from "../src/types.js";

const TIMEOUT = { timeout: 60_000 };

async function standalone() {
  return (await load()).createStandalone();
}

type Engine = Awaited<ReturnType<typeof standalone>>;

function assertErr(value: ReplyValue, message: RegExp, code = "ERR"): void {
  assert.ok(value && typeof value === "object" && "err" in value, `expected an error reply, got ${String(value)}`);
  const reply = value as { err: Buffer; code?: Buffer };
  assert.match(reply.err.toString("utf8"), message);
  assert.equal(String(reply.code), code);
}

function assertUsable(engine: Engine): void {
  assert.equal(engine.eval("return 1 + 1"), 2);
  assert.deepEqual(engine.eval("return cjson.encode({1, 'a', {b = true}})"), Buffer.from('[1,"a",{"b":true}]'));
  assert.equal(engine.eval("return cjson.decode('[1,[2,[3]]]')[2][2][1]"), 3);
}

/** Needs about 12 MB of contiguous heap (string.rep builds the result in pieces). */
function assertLargeAllocationSucceeds(engine: Engine): void {
  assert.equal(engine.eval("return #string.rep('y', 12 * 1024 * 1024)"), 12 * 1024 * 1024);
}

// =============================================================================
// cjson out of memory (#74)
// =============================================================================

/** A 22-level table of shared subtables: small in Lua, ~20 MB as JSON. */
const HUGE_ENCODE = "local t = {} for i = 1, 22 do t = {t, t} end return #cjson.encode(t)";

test("cjson: encoding a document too large for the heap raises 'not enough memory'", TIMEOUT, async () => {
  const engine = await standalone();
  for (let round = 0; round < 10; round++) {
    assertErr(engine.eval(HUGE_ENCODE), /^not enough memory$/);
    assertUsable(engine);
  }
  // Neither the failed encodes nor the buffer cjson keeps between calls hold
  // on to the memory.
  assertLargeAllocationSucceeds(engine);
});

test("cjson: the memory error can be caught, and cjson keeps working", TIMEOUT, async () => {
  const engine = await standalone();
  const reply = engine.eval(`
    local t = {} for i = 1, 22 do t = {t, t} end
    local ok, err = pcall(cjson.encode, t)
    return {tostring(ok), err, cjson.encode({1, 2, {x = 'y'}})}
  `);
  assert.deepEqual(reply, [Buffer.from("false"), Buffer.from("not enough memory"), Buffer.from('[1,2,{"x":"y"}]')]);

  // Raised on the coroutine running cjson: resume reports it.
  const inCoroutine = engine.eval(`
    local t = {} for i = 1, 22 do t = {t, t} end
    local co = coroutine.create(function() return cjson.encode(t) end)
    local ok, err = coroutine.resume(co)
    return {tostring(ok), err, coroutine.status(co), cjson.encode({true})}
  `);
  assert.deepEqual(inCoroutine, [
    Buffer.from("false"),
    Buffer.from("not enough memory"),
    Buffer.from("dead"),
    Buffer.from("[true]"),
  ]);
  assertUsable(engine);
  assertLargeAllocationSucceeds(engine);
});

test("cjson: the buffer cjson keeps between calls is shrunk after the script", TIMEOUT, async () => {
  const engine = await standalone();
  // A successful 12 MB encode grows the kept buffer to 16 MB.
  const encode =
    "local s = string.rep('a', 1000) local t = {} for i = 1, 12000 do t[i] = s end return #cjson.encode(t)";
  assert.equal(engine.eval(encode), 12036001);
  assertLargeAllocationSucceeds(engine);
  assertUsable(engine);
});

test("cjson: a failed encode with encode_keep_buffer off does not leak its buffer", TIMEOUT, async () => {
  const engine = await standalone();
  // The setting lives in the cjson config and so persists across scripts.
  engine.eval("cjson.encode_keep_buffer(false)");
  for (let round = 0; round < 5; round++) {
    assertErr(engine.eval(HUGE_ENCODE), /^not enough memory$/);
  }
  assertUsable(engine);
  assertLargeAllocationSucceeds(engine);
});

test("cjson: a decode that runs out of memory does not leak its scratch buffer", TIMEOUT, async () => {
  const engine = await standalone();
  // A 4.4 MB document (the size of decode's scratch buffer) whose 2 million
  // tables do not fit the heap.
  const script = "local s = '[' .. string.rep('[[[[[]]]]],', 4e5) .. '[]]' return #cjson.decode(s)";
  for (let round = 0; round < 5; round++) {
    assertErr(engine.eval(script), /^not enough memory$/);
  }
  assertUsable(engine);
  assertLargeAllocationSucceeds(engine);
});

// =============================================================================
// cmsgpack out of memory (#117)
// =============================================================================

/** Packs `count` copies of an `mb` MB string. */
const packCopies = (mb: number, count: number) =>
  `local s = string.rep('x', ${mb} * 1024 * 1024) return #cmsgpack.pack(${Array(count).fill("s").join(", ")})`;

for (const [what, script] of [
  // The pack buffer cannot grow.
  ["2 x 12 MB", packCopies(12, 2)],
  ["3 x 10 MB", packCopies(10, 3)],
  ["1 x 16 MB", packCopies(16, 1)],
  // The buffer fits, but the strings Lua builds from it do not.
  ["2 x 8 MB", packCopies(8, 2)],
] as const) {
  test(`cmsgpack: packing ${what} raises 'not enough memory' and leaks nothing`, TIMEOUT, async () => {
    const engine = await standalone();
    for (let round = 0; round < 10; round++) {
      assertErr(engine.eval(script), /^not enough memory$/);
      assert.equal(engine.eval("return cmsgpack.unpack(cmsgpack.pack({1, {2, 'a'}}))[2][1]"), 2);
    }
    assertUsable(engine);
    assertLargeAllocationSucceeds(engine);
  });
}

test("cmsgpack: the memory error can be caught, and cmsgpack keeps working", TIMEOUT, async () => {
  const engine = await standalone();
  // Several failures in one script: each failed call gives its buffer back.
  const reply = engine.eval(`
    local s = string.rep('x', 12 * 1024 * 1024)
    local failed, ok, err = 0
    for i = 1, 10 do
      ok, err = pcall(cmsgpack.pack, s, s)
      if not ok and err == 'not enough memory' then failed = failed + 1 end
    end
    return {failed, cmsgpack.pack({1, 'a'}, true)}
  `);
  assert.deepEqual(reply, [10, Buffer.from([0x92, 0x01, 0xa1, 0x61, 0xc3])]);

  // Raised on the coroutine running cmsgpack: resume reports it.
  const inCoroutine = engine.eval(`
    local s = string.rep('x', 12 * 1024 * 1024)
    local co = coroutine.create(function() return cmsgpack.pack(s, s) end)
    local ok, err = coroutine.resume(co)
    return {tostring(ok), err, coroutine.status(co), cmsgpack.pack(1)}
  `);
  assert.deepEqual(inCoroutine, [
    Buffer.from("false"),
    Buffer.from("not enough memory"),
    Buffer.from("dead"),
    Buffer.from([0x01]),
  ]);

  // Caught inside the coroutine, which goes on.
  const caughtInside = engine.eval(`
    local s = string.rep('x', 12 * 1024 * 1024)
    local co = coroutine.wrap(function()
      local ok, err = pcall(cmsgpack.pack, s, s)
      coroutine.yield(err)
      return cmsgpack.pack(2)
    end)
    return {co(), co()}
  `);
  assert.deepEqual(caughtInside, [Buffer.from("not enough memory"), Buffer.from([0x02])]);
  assertUsable(engine);
  assertLargeAllocationSucceeds(engine);
});

test("cmsgpack: an unpack that runs out of memory leaves the engine usable", TIMEOUT, async () => {
  const engine = await standalone();
  // An array of 4 million empty tables, 1 byte each packed.
  const script = "return #cmsgpack.unpack('\\221\\0\\61\\9\\0' .. string.rep('\\144', 4e6))";
  for (let round = 0; round < 5; round++) {
    assertErr(engine.eval(script), /^not enough memory$/);
  }
  assertUsable(engine);
  assertLargeAllocationSucceeds(engine);
});

// =============================================================================
// cjson output
// =============================================================================

test("cjson: encoding output is unchanged", TIMEOUT, async () => {
  const engine = await standalone();
  const encode = (script: string) => engine.eval(script) as Buffer;
  const sha1 = (buf: Buffer) => createHash("sha1").update(buf).digest("hex");

  assert.equal(encode("return cjson.encode({1, 2, 3, {a = 1}})").toString(), '[1,2,3,{"a":1}]');
  assert.equal(
    encode("return cjson.encode({a = 'x\"y\\\\z/\\n\\r\\t\\0\\1', b = {true, false, cjson.null}})").toString(),
    '{"a":"x\\"y\\\\z\\/\\n\\r\\t\\u0000\\u0001","b":[true,false,null]}',
  );
  assert.equal(
    encode("return cjson.encode({0.1, 1e300, 1/3, 123456789012345, -1.5e-7})").toString(),
    "[0.1,1e+300,0.33333333333333,1.2345678901234e+14,-1.5e-07]",
  );
  // Output that grows the buffer many times.
  assert.deepEqual(
    encode("return cjson.encode(string.rep('abc\\n', 50000))"),
    Buffer.from(`"${"abc\\n".repeat(50000)}"`),
  );
  const objects = encode("local t = {} for i = 1, 20000 do t[i] = {id = i, s = 'v' .. i} end return cjson.encode(t)");
  assert.equal(objects.length, 497789);
  assert.equal(sha1(objects), "6f969aa935dfb24044b3b16852f63a880d0089de");
  const shared = encode("local t = {} for i = 1, 16 do t = {t, t} end return cjson.encode(t)");
  assert.equal(shared.length, 327677);
  assert.equal(sha1(shared), "1ecb2be0ac18de41d4f7581772b9c2b3cad0ada8");

  // The kept buffer (the default) and a private one give the same output,
  // also for a buffer reused across calls and scripts.
  const sameBothWays = `
    local v = {x = string.rep('q', 70000), y = {1, 2}}
    local kept1, kept2 = cjson.encode(v), cjson.encode({1})
    cjson.encode_keep_buffer(false)
    local private1, private2 = cjson.encode(v), cjson.encode({1})
    cjson.encode_keep_buffer(true)
    return {tostring(kept1 == private1), kept2, private2, #kept1}
  `;
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(engine.eval(sameBothWays), [Buffer.from("true"), Buffer.from("[1]"), Buffer.from("[1]"), 70018]);
  }
  assert.deepEqual(
    engine.eval(`return cjson.encode(cjson.decode('{"k":[1,2,{"n":null}]}'))`),
    Buffer.from('{"k":[1,2,{"n":null}]}'),
  );
});

// =============================================================================
// Nested C calls and the C stack (#77)
// =============================================================================

/** Nests `depth` string.gsub callbacks, each one a nested C call. */
function nestedGsub(depth: number, bottom = "return 'bottom'"): string {
  return `
    local function f(n)
      if n == 0 then ${bottom} end
      return (string.gsub('x', 'x', function() return f(n - 1) end))
    end
    return f(${depth})`;
}

test("C stack: nested string.gsub callbacks up to Lua's limit run", TIMEOUT, async () => {
  const engine = await standalone();
  for (const depth of [60, 70, 100, 150, 198]) {
    assert.deepEqual(engine.eval(nestedGsub(depth)), Buffer.from("bottom"), `depth ${depth}`);
  }
  assertUsable(engine);
});

test("C stack: nesting past Lua's limit raises 'C stack overflow'", TIMEOUT, async () => {
  const engine = await standalone();
  for (const depth of [200, 1000]) {
    assertErr(engine.eval(nestedGsub(depth)), /^C stack overflow$/);
    assertUsable(engine);
  }
  // Caught inside the script like any other error.
  const caught = engine.eval(`
    local function f(n) return (string.gsub('x', 'x', function() return f(n + 1) end)) end
    local ok, err = pcall(f, 0)
    return {tostring(ok), err}
  `);
  assert.deepEqual(caught, [Buffer.from("false"), Buffer.from("C stack overflow")]);
  assertUsable(engine);
});

test("C stack: an xpcall handler that raises again terminates", TIMEOUT, async () => {
  const engine = await standalone();
  const bottom = "return xpcall(function() error('x') end, function(e) error(e) end)";
  // xpcall returns false (error in error handling); gsub keeps the match.
  for (const depth of [0, 30, 100]) {
    assert.deepEqual(engine.eval(nestedGsub(depth, bottom)), depth === 0 ? null : Buffer.from("x"), `depth ${depth}`);
  }
  assertErr(engine.eval(nestedGsub(199, bottom)), /^C stack overflow$/);
  assertUsable(engine);
});

test("C stack: cjson stops at the engine's depth cap even when a script raises its limits", TIMEOUT, async () => {
  const engine = await standalone();
  // Deeper than this exhausted the JS engine's native stack (RangeError, the
  // engine became unusable) from about 6500 levels, even at the top level.
  engine.eval("cjson.decode_max_depth(100000) cjson.encode_max_depth(100000)");
  const arrays = (depth: number) => `string.rep('[', ${depth}) .. string.rep(']', ${depth})`;
  const objects = (depth: number) => `string.rep('{"a":', ${depth}) .. '1' .. string.rep('}', ${depth})`;
  const nestedTable = (depth: number) => `local t = {} for i = 1, ${depth} do t = {t} end`;
  for (const depth of [7999, 9000]) {
    assertErr(engine.eval(`return cjson.decode(${arrays(depth)})`), /Found too many nested data structures/);
    assertErr(engine.eval(`return cjson.decode(${objects(depth)})`), /Found too many nested data structures/);
    assertErr(engine.eval(`${nestedTable(depth)} return cjson.encode(t)`), /Cannot serialise, excessive nesting/);
    // Also inside other nested C calls, and catchable.
    const caught = engine.eval(
      nestedGsub(190, `local ok, err = pcall(cjson.decode, ${arrays(depth)}) return tostring(ok) .. ' ' .. err`),
    ) as Buffer;
    assert.match(caught.toString(), /^false .*Found too many nested data structures/);
    assertUsable(engine);
  }
  // Raised limits below the cap still work.
  assert.equal(engine.eval(`return #cjson.decode(${arrays(3000)})`), 1);
  assert.equal(engine.eval(`${nestedTable(3000)} return #cjson.encode(t)`), 6002);
  assertUsable(engine);
});

test("C stack: other deep nesting that fits Lua's limits keeps working", TIMEOUT, async () => {
  const engine = await standalone();
  // cjson.decode at its default depth limit (1000); it overflowed from ~700.
  assert.equal(engine.eval("return #cjson.decode(string.rep('[', 1000) .. string.rep(']', 1000))"), 1);
  assertErr(engine.eval("return cjson.decode(string.rep('[', 1001) .. string.rep(']', 1001))"), /too many nested/);
  // Plain Lua recursion does not nest C calls.
  assert.equal(
    engine.eval("local function f(n) if n == 0 then return 0 end return 1 + f(n - 1) end return f(15000)"),
    15000,
  );
  const nested: Record<string, string> = {
    pcall:
      "local function f(n) if n == 0 then return 'bottom' end local ok, r = pcall(f, n - 1) return r end return f(190)",
    coroutine:
      "local function f(n) if n == 0 then return 'bottom' end local ok, r = coroutine.resume(coroutine.create(f), n - 1) return r end return f(190)",
    sort: "local function f(n) if n == 0 then return 'bottom' end local r table.sort({3, 1, 2}, function(a, b) r = r or f(n - 1) return a < b end) return r end return f(190)",
    tostring:
      "local mt = {} mt.__tostring = function(t) if t.n == 0 then return 'bottom' end return tostring(setmetatable({n = t.n - 1}, mt)) end return tostring(setmetatable({n = 190}, mt))",
  };
  for (const [name, script] of Object.entries(nested)) {
    assert.deepEqual(engine.eval(script), Buffer.from("bottom"), name);
  }
  assertUsable(engine);
});
