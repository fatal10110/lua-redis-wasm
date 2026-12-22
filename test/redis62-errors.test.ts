/**
 * Redis 6.2 script errors, checked against Redis 6.2.7, 6.2.14 and 6.2.24:
 *
 * - its error handler (`__redis__err__handler`, src/scripting.c) concatenates
 *   the error value, so it fails on anything but a string or a number, and the
 *   server reports the handler's failure (#102);
 * - since 6.2.7 it compiles the script body as it is, like Redis 7 (6.2.0 to
 *   6.2.6 wrapped it in a function), so the compile errors are the same (#99).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { load, LuaEngine } from "../src/index.js";
import type { CompatOverrides, CompatProfile, RedisHost, ReplyError, ReplyValue } from "../src/types.js";

const host: RedisHost = {
  redisCall: () => ({ err: Buffer.from("ERR unknown command") }),
  redisPcall: () => ({ err: Buffer.from("ERR unknown command") }),
  log: () => {},
};

async function engineFor(profile?: CompatProfile, compat?: CompatOverrides): Promise<LuaEngine> {
  return (await load({ profile, compat })).create(host);
}

function sha1(script: string): string {
  return createHash("sha1").update(script).digest("hex");
}

function asError(value: ReplyValue): ReplyError {
  assert.ok(value && typeof value === "object" && "err" in value, `expected an error reply, got ${String(value)}`);
  return value as ReplyError;
}

/** The reply line a Redis 6.2 host writes, as docs/errors.md describes it. */
function render(value: ReplyValue): string {
  const { err, meta } = asError(value);
  assert.ok(meta);
  const { source = "@user_script", line, sha } = meta;
  return `-ERR Error running script (call to f_${sha}): ${source}:${line}: ${err.toString("utf8")}`;
}

/** Scripts whose error value Redis 6.2 cannot concatenate, with its type. */
const FAILING: Array<[script: string, type: string]> = [
  ["error()", "nil"],
  ["error(nil)", "nil"],
  ["\n\nerror(nil)", "nil"],
  ["coroutine.wrap(function() error() end)()", "nil"],
  ["error({err='WRONGTYPE x'})", "table"],
  ["error({})", "table"],
  ["error(redis.error_reply('boom'))", "table"],
  ["error(redis.pcall('nope'))", "table"],
  ["error(true)", "boolean"],
  ["error(false, 0)", "boolean"],
  ["error(function() end)", "function"],
  ["error(coroutine.create(function() end))", "thread"],
  ["error(cjson.null)", "userdata"],
];

const MODELS_62: Array<[name: string, profile: CompatProfile, compat?: CompatOverrides]> = [
  ["redis-6.2", "redis-6.2"],
  ["redis-7.2, tableErrors: false", "redis-7.2", { tableErrors: false }],
];

for (const [name, profile, compat] of MODELS_62) {
  test(`redis 6.2 errors (${name}): a value the error handler cannot concatenate (#102)`, async () => {
    const engine = await engineFor(profile, compat);
    for (const [script, type] of FAILING) {
      const message = `err_handler_def:9: attempt to concatenate local 'err' (a ${type} value)`;
      const reply = engine.eval(script);
      assert.deepEqual(
        reply,
        {
          err: Buffer.from(message),
          code: Buffer.from("ERR"),
          meta: { source: "@err_handler_def", line: 9, sha: sha1(script) },
        },
        script,
      );
      // Byte for byte the reply of redis:6.2.
      assert.equal(
        render(reply),
        `-ERR Error running script (call to f_${sha1(script)}): @err_handler_def:9: ${message}`,
        script,
      );
    }
    assert.equal(engine.eval("return 1 + 1"), 2);
  });

  test(`redis 6.2 errors (${name}): other errors are the script's, also after a handler failure`, async () => {
    const engine = await engineFor(profile, compat);
    const cases: Array<[script: string, message: string, line: number]> = [
      ["error('boom')", "user_script:1: boom", 1],
      ["\nerror(5)", "user_script:2: 5", 2],
      ["error(5, 0)", "5", 1],
      ["redis.call('nope')", "ERR unknown command", 1],
      ["pcall(error)\nerror('x', 0)", "x", 2],
    ];
    for (const [script, message, line] of cases) {
      engine.eval("error()");
      assert.deepEqual(
        engine.eval(script),
        { err: Buffer.from(message), code: Buffer.from("ERR"), meta: { line, sha: sha1(script) } },
        script,
      );
    }
    // An engine error keeps its kind, and does not mark a later handler failure.
    assert.deepEqual(asError(engine.eval("return nope")).meta, {
      kind: "global-read",
      name: "nope",
      line: 1,
      sha: sha1("return nope"),
    });
    assert.equal(asError(engine.eval("pcall(function() return nope end)\nerror()")).meta?.kind, undefined);
  });

  test(`redis 6.2 errors (${name}): a script catches the value it raised`, async () => {
    const engine = await engineFor(profile, compat);
    assert.deepEqual(engine.eval("local ok, e = pcall(error) return {tostring(ok), type(e)}"), [
      Buffer.from("false"),
      Buffer.from("nil"),
    ]);
    assert.deepEqual(engine.eval("return select(2, pcall(error, {err='MY x'})).err"), Buffer.from("MY x"));
    assert.deepEqual(
      engine.eval("local t; xpcall(function() error(true) end, function(e) t = type(e) end) return t"),
      Buffer.from("boolean"),
    );
  });
}

const MODELS_7: Array<[name: string, profile?: CompatProfile, compat?: CompatOverrides]> = [
  ["default"],
  ["redis-7.0", "redis-7.0"],
  ["redis-7.2", "redis-7.2"],
  ["redis-7.4", "redis-7.4"],
  ["redis-8.0", "redis-8.0"],
  ["valkey-8.0", "valkey-8.0"],
  ["valkey-9.0", "valkey-9.0"],
  ["redis-6.2, tableErrors: true", "redis-6.2", { tableErrors: true }],
];

for (const [name, profile, compat] of MODELS_7) {
  test(`redis 6.2 errors (${name}): the Redis 7 model reports the value, with no meta.source`, async () => {
    const engine = await engineFor(profile, compat);
    const reply = (script: string, code: string, message: string) =>
      assert.deepEqual(
        engine.eval(script),
        { err: Buffer.from(message), code: Buffer.from(code), meta: { line: 1, sha: sha1(script) } },
        script,
      );
    reply("error()", "ERR", "nil");
    reply("error(true)", "ERR", "true");
    reply("error({err='WRONGTYPE x'})", "WRONGTYPE", "x");
    reply("error({})", "ERR", "unknown error");
  });
}

test("redis 6.2 errors: compile errors are those of the unwrapped body, as in 6.2.7+ (#99)", async () => {
  const engine = await engineFor("redis-6.2");
  const cases: Array<[script: string, message: string]> = [
    ["return (", "user_script:1: unexpected symbol near '<eof>'"],
    ["if true then", "user_script:1: 'end' expected near '<eof>'"],
    ["return 1 return 2", "user_script:1: '<eof>' expected near 'return'"],
    ["return 1 end local x = 1 function f_y()", "user_script:1: '<eof>' expected near 'end'"],
  ];
  for (const [script, message] of cases) {
    const expected = {
      err: Buffer.from(message),
      code: Buffer.from("ERR"),
      meta: { kind: "compile", line: 1, sha: sha1(script) },
    };
    assert.deepEqual(engine.eval(script), expected, script);
    assert.deepEqual(engine.compile(script), expected, script);
  }
});
