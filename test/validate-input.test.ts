/**
 * Bad options and hosts are rejected when the engine is created, with a message
 * that names the problem, instead of changing the behavior or failing in a script.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { load, LuaEngine } from "../src/index.js";
import type { CompatOverrides, CompatProfile, RedisHost } from "../src/types.js";

const PROFILES: CompatProfile[] = [
  "redis-6.2",
  "redis-7.0",
  "redis-7.2",
  "redis-7.4",
  "redis-8.0",
  "valkey-8.0",
  "valkey-9.0",
];

const FLAGS = ["print", "os", "serverAlias", "reseedRandom", "tableErrors", "shebang"] as const;

function host(overrides: Record<string, unknown> = {}): RedisHost {
  return {
    redisCall: () => ({ ok: Buffer.from("OK") }),
    redisPcall: () => ({ ok: Buffer.from("OK") }),
    log: () => {},
    ...overrides,
  } as RedisHost;
}

/** What a script can see of every compat key; the engine must be a fresh one. */
function observe(engine: LuaEngine): unknown {
  return [
    "return {type(rawget(_G, 'print')), type(rawget(_G, 'os')), type(rawget(_G, 'server'))}",
    // Reseeded: the same number in two scripts.
    "return tostring(math.random())",
    "return tostring(math.random())",
    "return type(select(2, pcall(redis.call)))",
    "return redis.error_reply('foo')",
    "#!lua\nreturn 1",
  ].map((script) => engine.eval(script));
}

// =============================================================================
// profile (#107)
// =============================================================================

test("validate input: an unknown profile is rejected with the valid ones", async () => {
  for (const value of ["redis-7.1", "Redis-7.2", "", "toString", "__proto__", null, 7]) {
    const options = { profile: value as CompatProfile };
    const expected = {
      name: "RangeError",
      message: `profile must be one of ${PROFILES.map((name) => `"${name}"`).join(", ")}, got ${String(value)}`,
    };
    await assert.rejects(load(options), expected);
    await assert.rejects(LuaEngine.create({ ...options, host: host() }), expected);
    await assert.rejects(LuaEngine.createStandalone(options), expected);
  }
});

test("validate input: profile undefined is no profile", async () => {
  assert.deepEqual(
    observe(await LuaEngine.createStandalone({ profile: undefined })),
    observe(await LuaEngine.createStandalone()),
  );
});

// =============================================================================
// compat (#108)
// =============================================================================

for (const profile of [undefined, ...PROFILES]) {
  test(`validate input (${profile ?? "no profile"}): an undefined compat key keeps the profile's value`, async () => {
    const compat: CompatOverrides = { numberArgFormat: undefined };
    for (const flag of FLAGS) {
      compat[flag] = undefined;
    }
    assert.deepEqual(
      observe(await LuaEngine.createStandalone({ profile, compat })),
      observe(await LuaEngine.createStandalone({ profile })),
    );
  });
}

test("validate input: a defined compat key still overrides next to an undefined one", async () => {
  const engine = await LuaEngine.createStandalone({
    profile: "redis-6.2",
    compat: { print: undefined, os: true },
  });
  assert.deepEqual(engine.eval("return {type(print), type(os)}"), [
    Buffer.from("function"),
    Buffer.from("table"),
  ]);
  const off = await LuaEngine.createStandalone({ profile: "redis-6.2", compat: { print: false } });
  assert.deepEqual(off.eval("return type(rawget(_G, 'print'))"), Buffer.from("nil"));
});

test("validate input: a compat flag that is not a boolean is rejected", async () => {
  for (const flag of FLAGS) {
    for (const value of ["false", "", 0, 1, null, {}]) {
      const compat = { [flag]: value } as CompatOverrides;
      await assert.rejects(load({ compat }), {
        name: "RangeError",
        message: `compat.${flag} must be a boolean, got ${String(value)}`,
      });
    }
  }
});

// =============================================================================
// host (#112)
// =============================================================================

const SHAPE = "host must be an object with redisCall, redisPcall and log functions, got";
const badHosts: Array<[string, unknown, string]> = [
  ["undefined", undefined, `${SHAPE} undefined`],
  ["null", null, `${SHAPE} null`],
  ["a string", "redis", `${SHAPE} string`],
  ["{}", {}, "host.redisCall must be a function, got undefined"],
  ["no redisPcall", host({ redisPcall: undefined }), "host.redisPcall must be a function, got undefined"],
  ["log: null", host({ log: null }), "host.log must be a function, got null"],
  ["redisCall: {}", host({ redisCall: {} }), "host.redisCall must be a function, got object"],
  ["onSetResp: true", host({ onSetResp: true }), "host.onSetResp must be a function, got boolean"],
  ["onSetResp: null", host({ onSetResp: null }), "host.onSetResp must be a function, got null"],
];

test("validate input: create() rejects a bad host and does not use up the module", async () => {
  const module = await load();
  for (const [label, bad, message] of badHosts) {
    assert.throws(() => module.create(bad as RedisHost), { name: "TypeError", message }, label);
  }
  const engine = module.create(host());
  assert.deepEqual(engine.eval("return redis.call('PING')"), { ok: Buffer.from("OK") });
});

test("validate input: LuaEngine.create rejects a bad host, or no options at all", async () => {
  for (const [label, bad, message] of badHosts) {
    await assert.rejects(LuaEngine.create({ host: bad as RedisHost }), { name: "TypeError", message }, label);
  }
  const create = LuaEngine.create as unknown as () => Promise<LuaEngine>;
  await assert.rejects(create.call(LuaEngine), { name: "TypeError", message: `${SHAPE} undefined` });
});

test("validate input: a class instance with prototype methods is a valid host", async () => {
  class Host {
    reply = Buffer.from("pong");
    redisCall() {
      return this.reply;
    }
    redisPcall() {
      return this.reply;
    }
    log() {}
    onSetResp() {}
  }
  const engine = await LuaEngine.create({ host: new Host() });
  assert.deepEqual(engine.eval("redis.setresp(3) return redis.call('PING')"), Buffer.from("pong"));
});

test("validate input: an onSetResp set to undefined is left out", async () => {
  const engine = await LuaEngine.create({ host: host({ onSetResp: undefined }) });
  assert.equal(engine.eval("redis.setresp(3) return 1"), 1);
});

// =============================================================================
// Promise replies outside redisCall / redisPcall (#112)
// =============================================================================

test("validate input: a Promise from a redisProps function is named as such", async () => {
  const engine = await LuaEngine.createStandalone({
    redisProps: { later: { call: (async () => 1) as unknown as () => number } },
  });
  const reply = engine.eval("return redis.later()") as { err: Buffer };
  assert.equal(String(reply.err), "reply must not be a Promise: host callbacks are synchronous");
  assert.equal(engine.eval("return 1"), 1);
});

test("validate input: an async log handler is still accepted", async () => {
  const messages: string[] = [];
  const engine = await LuaEngine.create({
    host: host({
      log: async (_level: number, message: Buffer) => {
        messages.push(String(message));
      },
    }),
  });
  assert.equal(engine.eval("redis.log(redis.LOG_NOTICE, 'x') return 1"), 1);
  assert.deepEqual(messages, ["x"]);
});
