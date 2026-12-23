/**
 * redis.setresp arguments (#109), like luaSetResp: exactly one argument, read
 * with lua_tonumber and truncated to an int, which must be 2 or 3. Checked
 * against Redis 6.2, 7.0, 7.2, 7.4, 8.0 and Valkey 8.0, 9.0, which accept and
 * reject the same values. The arity wording per profile is in
 * profile-wording.test.ts; a throwing onSetResp in host-boundary.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { load } from "../src/index.js";
import type { LuaEngine } from "../src/index.js";
import type { CompatProfile } from "../src/types.js";

async function engineWith(seen: number[], profile?: CompatProfile): Promise<LuaEngine> {
  return (await load({ profile })).create({
    redisCall: () => null,
    redisPcall: () => null,
    log: () => {},
    onSetResp: (version) => void seen.push(version),
  });
}

/** What `pcall(redis.setresp, <args>)` gives: "ok", or the message. */
function setresp(engine: LuaEngine, args: string): string {
  const reply = engine.eval(`local ok, e = pcall(redis.setresp${args}) return ok and 'ok' or e`);
  assert.ok(Buffer.isBuffer(reply));
  return reply.toString("utf8");
}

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

for (const profile of PROFILES) {
  const name = profile ?? "no profile";
  const versionError = `${profile === "redis-6.2" ? "" : "ERR "}RESP version must be 2 or 3.`;

  test(`redis.setresp (${name}): a number or numeric string is truncated to the version`, async () => {
    for (const [arg, version] of [
      ["2", 2],
      ["2.9", 2],
      ["3", 3],
      ["3.7", 3],
      ["'3'", 3],
      ["'0x3'", 3],
      ["' 2.9 '", 2],
      ["'3\\0x'", 3], // read up to the NUL, as on every server
    ] as const) {
      const seen: number[] = [];
      const engine = await engineWith(seen, profile);
      assert.equal(setresp(engine, `, ${arg}`), "ok", arg);
      assert.deepEqual(seen, [version], arg);
    }
  });

  test(`redis.setresp (${name}): any other value is not a RESP version`, async () => {
    const seen: number[] = [];
    const engine = await engineWith(seen, profile);
    for (const arg of [
      "nil",
      "true",
      "{}",
      "'abc'",
      "''",
      "1.9",
      "4",
      "-2",
      "0/0",
      "1/0",
      "-1/0",
      "1e300",
      "2^32+3",
    ]) {
      assert.equal(setresp(engine, `, ${arg}`), versionError, arg);
    }
    assert.deepEqual(seen, []);
  });
}

test("redis.setresp: a wrong argument count changes nothing", async () => {
  const seen: number[] = [];
  const engine = await engineWith(seen);
  for (const args of ["", ", 3, 'x'", ", 3, nil"]) {
    assert.equal(setresp(engine, args), "ERR redis.setresp() requires one argument.", args);
  }
  // Still RESP2: a null reply is false, not nil.
  assert.equal(engine.eval("pcall(redis.setresp, 3, 'x') return redis.call('GET', 'k') == false"), 1);
  assert.deepEqual(seen, []);
});
