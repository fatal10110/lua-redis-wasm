/**
 * Arguments of redis.call / redis.pcall, and the redis.sha1hex buffer:
 * - without arguments the engine raises (redis.call) or returns (redis.pcall)
 *   the server's error and does not call the host (#113). The wording was read
 *   from Redis 6.2, 7.0, 7.2, 7.4 and 8.0 and Valkey 8.0 and 9.0;
 * - arguments that do not fit the heap are a memory error, not the
 *   command-arg-type engine error (#106);
 * - redis.sha1hex frees the host's digest buffer before it pushes the digest,
 *   which can raise a memory error (#115).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { load, LuaEngine } from "../src/index.js";
import type { WasmExports } from "../src/loader-core.js";
import type { CompatOverrides, CompatProfile, RedisHost, ReplyValue } from "../src/types.js";

type ErrReply = { err: Buffer; code?: Buffer; meta?: { line: number; kind?: string } };

const MB = 1024 * 1024;

/** A host written like the README's, counting its calls. */
function readmeHost(): RedisHost & { calls: number } {
  return {
    calls: 0,
    redisCall(args) {
      this.calls++;
      const cmd = args[0].toString().toUpperCase();
      return cmd === "PING" ? { ok: Buffer.from("PONG") } : null;
    },
    redisPcall(args, ctx) {
      try {
        return this.redisCall(args, ctx);
      } catch (e) {
        return { err: Buffer.from((e as Error).message) };
      }
    },
    log() {},
  };
}

function assertErr(value: ReplyValue, err: string, code: string | undefined, line?: number): void {
  assert.ok(value && typeof value === "object" && "err" in value, `expected an error reply, got ${String(value)}`);
  const reply = value as ErrReply;
  assert.equal(reply.err.toString("utf8"), err);
  assert.equal(reply.code?.toString("utf8"), code);
  assert.equal(reply.meta?.line, line);
  assert.equal(reply.meta?.kind, undefined);
}

function strings(value: ReplyValue): string[] {
  assert.ok(Array.isArray(value), `expected an array, got ${String(value)}`);
  return value.map((item) => (Buffer.isBuffer(item) ? item.toString("utf8") : String(item)));
}

function assertUsable(engine: LuaEngine): void {
  assert.equal(engine.eval("return 1 + 1"), 2);
  assert.deepEqual(engine.eval("return redis.call('PING')"), { ok: Buffer.from("PONG") });
}

// =============================================================================
// No arguments (#113)
// =============================================================================

const REDIS_62 = "Please specify at least one argument for redis.call()";
const REDIS_7 = "Please specify at least one argument for this redis lib call";
const VALKEY = "Please specify at least one argument for this call";

const NO_ARGS: Array<[string, CompatProfile | undefined, CompatOverrides | undefined, string]> = [
  ["default", undefined, undefined, REDIS_7],
  ["redis-6.2", "redis-6.2", undefined, REDIS_62],
  ["redis-7.0", "redis-7.0", undefined, REDIS_7],
  ["redis-7.2", "redis-7.2", undefined, REDIS_7],
  ["redis-7.4", "redis-7.4", undefined, REDIS_7],
  ["redis-8.0", "redis-8.0", undefined, REDIS_7],
  ["valkey-8.0", "valkey-8.0", undefined, VALKEY],
  ["valkey-9.0", "valkey-9.0", undefined, VALKEY],
  // The 6.2 form belongs to its error model, as for a bad argument type.
  ["valkey-8.0, tableErrors: false", "valkey-8.0", { tableErrors: false }, REDIS_62],
  ["redis-6.2, tableErrors: true", "redis-6.2", { tableErrors: true }, REDIS_7],
];

for (const [name, profile, compat, message] of NO_ARGS) {
  test(`redis.call() / redis.pcall() without arguments (${name}) (#113)`, async () => {
    const host = readmeHost();
    const engine = (await load({ profile, compat })).create(host);
    const table = message !== REDIS_62;
    const at = (where: string) => (table ? `ERR ${message}` : `${where}: ${message}`);

    // Uncaught, redis.call aborts the script; redis.pcall returns the error.
    assertErr(engine.eval("\nreturn redis.call()"), table ? message : at("@user_script: 2"), "ERR", 2);
    assertErr(
      engine.eval("\nreturn redis.pcall()"),
      table ? message : at("@user_script: 2"),
      table ? "ERR" : undefined,
    );

    // What a script sees.
    assert.deepEqual(
      strings(engine.eval("local e = redis.pcall() return {type(e), e.err, tostring(e.ignore_error_stats_update)}")),
      ["table", at("@user_script: 1"), "nil"],
    );
    assert.deepEqual(strings(engine.eval("local ok, e = pcall(redis.call) return {tostring(ok), type(e), e}")), [
      "false",
      "string",
      at("=[C]: -1"),
    ]);
    assert.deepEqual(
      strings(
        engine.eval("\nlocal ok, e = pcall(function() return redis.call() end) return {tostring(ok), type(e), e}"),
      ),
      ["false", "string", at("@user_script: 2")],
    );
    assert.deepEqual(strings(engine.eval("local ok, e = pcall(redis.pcall) return {tostring(ok), type(e), e.err}")), [
      "true",
      "table",
      at("=[C]: -1"),
    ]);

    assert.equal(host.calls, 0);
    // The script goes on after a redis.pcall().
    assert.deepEqual(engine.eval("redis.pcall() return redis.call('PING')"), { ok: Buffer.from("PONG") });
    assertUsable(engine);
  });
}

// =============================================================================
// Arguments that do not fit the heap (#106)
// =============================================================================

for (const profile of [undefined, "redis-6.2", "valkey-8.0"] as const) {
  test(`arguments larger than the heap are a memory error (${profile ?? "default"}) (#106)`, async () => {
    const host = readmeHost();
    const engine = (await load({ profile })).create(host);
    for (const fn of ["call", "pcall"]) {
      for (const [count, size] of [
        [2, 12 * MB],
        [4, 8 * MB],
        [6, 6 * MB],
        [3, 10 * MB],
        [2, 15 * MB],
      ]) {
        const args = Array(count).fill("s").join(", ");
        const script = `local s = string.rep('x', ${size})\nreturn redis.${fn}('SET', ${args})`;
        assertErr(engine.eval(script), "not enough memory", "ERR", 2);
      }
      // The same value as Lua's own memory error, and the script can go on.
      assert.deepEqual(
        strings(
          engine.eval(
            `local s = string.rep('x', ${12 * MB})
             local ok, e = pcall(redis.${fn}, 'SET', s, s)
             return {tostring(ok), type(e), e, redis.call('PING').ok}`,
          ),
        ),
        ["false", "string", "not enough memory", "PONG"],
      );
      assertUsable(engine);
    }
    // Arguments of a wrong type are still the engine error.
    const bad = engine.eval("return redis.call('SET', 'k', {})") as ErrReply;
    assert.equal(bad.err.toString("utf8"), "command-arg-type");
    assert.equal(bad.meta?.kind, "command-arg-type");
  });
}

// =============================================================================
// The redis.sha1hex digest buffer (#115)
// =============================================================================

test("redis.sha1hex frees the host's digest buffer before pushing the digest (#115)", async () => {
  const engine = (await load()).create(readmeHost());
  const exports = (engine as unknown as { exports: WasmExports }).exports;
  const realAlloc = exports._alloc;
  const fillers: number[] = [];

  // Give the 40-byte digest a 1 MB block, then take all the memory left: the
  // digest can only be pushed into what freeing that block gives back.
  exports._alloc = (size: number) => {
    if (size !== 40) {
      return realAlloc(size);
    }
    const digest = realAlloc(MB);
    for (let block = 16 * MB; block >= 1; block = Math.floor(block / 2)) {
      for (let ptr = realAlloc(block); ptr !== 0; ptr = realAlloc(block)) {
        fillers.push(ptr);
      }
    }
    return digest;
  };
  const result = engine.eval("return redis.sha1hex('a')");
  exports._alloc = realAlloc;
  fillers.forEach((ptr) => exports._free_mem(ptr));

  assert.ok(fillers.length > 0);
  assert.deepEqual(result, Buffer.from("86f7e437faa5a7fce15d1ddcb9eaeaea377667b8"));
  assertUsable(engine);
});
