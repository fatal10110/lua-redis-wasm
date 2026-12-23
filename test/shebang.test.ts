/**
 * `#!lua` shebang lines (#98). The expected replies were read from real servers
 * with EVAL and SCRIPT LOAD (Redis 6.2, 7.0, 7.2, 7.4, 8.0, Valkey 8.0, 9.0):
 *
 * - Redis 7.0 to 8.0 and Valkey 8.0 agree on every case here
 *   (evalExtractShebangFlags in Valkey 8.0's src/eval.c);
 * - Valkey 9.0 looks the engine up by name, ignoring case, after it checked the
 *   options, words an unknown engine differently, and lets text follow a
 *   closing quote (src/eval.c and sdssplitargs in src/sds.c, 9.0);
 * - Redis 6.2 has no shebangs: the line is a syntax error.
 *
 * A bad shebang is a plain `-ERR <message>`, not a compile error.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { load, LuaEngine } from "../src/index.js";
import type { CompatOverrides, CompatProfile, RedisHost, ReplyError, ReplyValue, ScriptFlag } from "../src/types.js";
import type { WasmExports } from "../src/loader-core.js";

const SHEBANG_PROFILES: Array<CompatProfile | undefined> = [
  undefined,
  "redis-7.0",
  "redis-7.2",
  "redis-7.4",
  "redis-8.0",
  "valkey-8.0",
  "valkey-9.0",
];

const ALL_FLAGS: ScriptFlag[] = ["no-writes", "allow-oom", "allow-stale", "no-cluster", "allow-cross-slot-keys"];

type Script = string | Buffer;

/** Scripts that return 1, with the flags they declare. */
const VALID: Array<[Script, ScriptFlag[]]> = [
  ["#!lua\nreturn 1", []],
  ["#!lua   \nreturn 1", []],
  ["#!lua\r\nreturn 1", []],
  ["#!lua flags=no-writes\nreturn 1", ["no-writes"]],
  ["#!lua\tflags=no-writes\nreturn 1", ["no-writes"]],
  ["#!lua \vflags=no-writes\nreturn 1", ["no-writes"]],
  [`#!lua flags=${ALL_FLAGS.join(",")}\nreturn 1`, ALL_FLAGS],
  ["#!lua flags=allow-oom,no-writes,allow-oom\nreturn 1", ["no-writes", "allow-oom"]],
  ["#!lua flags=no-writes flags=allow-oom\nreturn 1", ["no-writes", "allow-oom"]],
  ["#!lua flags=\nreturn 1", []],
  // Split like command arguments: quotes and escapes.
  ['#!lua "flags=no-writes"\nreturn 1', ["no-writes"]],
  ["#!lua 'flags=no-writes'\nreturn 1", ["no-writes"]],
  ['#!lua flags="no-writes"\nreturn 1', ["no-writes"]],
  ['#!"lua"\nreturn 1', []],
  ['#!"\\x6cua"\nreturn 1', []],
  // Compared as C strings: an escaped NUL ends the engine and flag names.
  ['#!"lua\\x00x"\nreturn 1', []],
  ['#!lua "flags=no-writes\\x00junk"\nreturn 1', ["no-writes"]],
];

/** Bad shebangs: the message, and Valkey 9.0's (null: it runs) where it differs. */
const INVALID: Array<[Script, string | Buffer, (string | null)?]> = [
  ["#!", "Invalid script shebang"],
  ["#!lua", "Invalid script shebang"],
  ["#!lua flags=no-writes", "Invalid script shebang"],
  // The newline is searched in a C string, so a NUL hides it.
  ["#!lua\0x\nreturn 1", "Invalid script shebang"],
  ['#!lua "flags=no-writes\nreturn 1', "Invalid engine in script shebang"],
  ["#!lua 'flags=no-writes\nreturn 1", "Invalid engine in script shebang"],
  ["#!\nreturn 1", "Unexpected engine in script shebang: #!", "Could not find scripting engine ''"],
  ["#!python\nreturn 1", "Unexpected engine in script shebang: #!python", "Could not find scripting engine 'python'"],
  ["#!LUA\nreturn 1", "Unexpected engine in script shebang: #!LUA", null],
  ["#! lua\nreturn 1", "Unexpected engine in script shebang: #!", "Unknown lua shebang option: lua"],
  // \v separates arguments only where blanks are skipped.
  [
    "#!lua\vflags=no-writes\nreturn 1",
    "Unexpected engine in script shebang: #!lua\vflags=no-writes",
    "Could not find scripting engine 'lua\vflags=no-writes'",
  ],
  // Valkey 9.0 checks the options before the engine.
  [
    "#!python flags=bad\nreturn 1",
    "Unexpected engine in script shebang: #!python",
    "Unexpected flag in script shebang: bad",
  ],
  // ... and lets text follow a closing quote.
  [
    '#!lua "flags=no-writes"x\nreturn 1',
    "Invalid engine in script shebang",
    "Unexpected flag in script shebang: no-writesx",
  ],
  ['#!lua "flags="no-writes\nreturn 1', "Invalid engine in script shebang", null],
  ["#!lua flags=no-writes,bad\nreturn 1", "Unexpected flag in script shebang: bad"],
  ["#!lua flags=NO-WRITES\nreturn 1", "Unexpected flag in script shebang: NO-WRITES"],
  ["#!lua flags=no-writes,\nreturn 1", "Unexpected flag in script shebang: "],
  ["#!lua flags=,\nreturn 1", "Unexpected flag in script shebang: "],
  ['#!lua "flags=no-writes\\x00junk,bad"\nreturn 1', "Unexpected flag in script shebang: bad"],
  ["#!lua 'flags=a\\\\'b'\nreturn 1", "Unexpected flag in script shebang: a\\'b"],
  ["#!lua foo=bar\nreturn 1", "Unknown lua shebang option: foo=bar"],
  ["#!lua name=foo\nreturn 1", "Unknown lua shebang option: name=foo"],
  ["#!lua Flags=no-writes\nreturn 1", "Unknown lua shebang option: Flags=no-writes"],
  ['#!lua ""\nreturn 1', "Unknown lua shebang option: "],
  ['#!lua "foo\\x00bar"\nreturn 1', "Unknown lua shebang option: foo"],
  ['#!lua "\\xzz"\nreturn 1', "Unknown lua shebang option: xzz"],
  [Buffer.from("#!lua \xfe\nreturn 1", "latin1"), Buffer.from("Unknown lua shebang option: \xfe", "latin1")],
];

function host(overrides: Partial<RedisHost> = {}): RedisHost {
  return {
    redisCall: () => ({ ok: Buffer.from("OK") }),
    redisPcall: () => ({ ok: Buffer.from("OK") }),
    log: () => {},
    ...overrides,
  };
}

async function engineFor(profile?: CompatProfile, compat?: CompatOverrides): Promise<LuaEngine> {
  return (await load({ profile, compat })).create(host());
}

function shebangError(message: string | Buffer): ReplyError {
  return { err: Buffer.from(message), code: Buffer.from("ERR") };
}

function asError(value: ReplyValue): ReplyError {
  assert.ok(value && typeof value === "object" && "err" in value, `expected an error reply, got ${String(value)}`);
  return value as ReplyError;
}

const label = (script: Script) => JSON.stringify(Buffer.from(script as string).toString("latin1"));

for (const profile of SHEBANG_PROFILES) {
  const name = profile ?? "default";

  test(`shebang (${name}): a valid line is skipped and its flags are reported`, async () => {
    const engine = await engineFor(profile);
    for (const [script, flags] of VALID) {
      assert.equal(engine.eval(script), 1, label(script));
      assert.equal(engine.evalWithArgs(script, ["k"], ["a"]), 1, label(script));
      assert.equal(engine.compile(script), null, label(script));
      assert.deepEqual(engine.scriptFlags(script), flags, label(script));
    }
    assert.equal(engine.eval("#!lua\n"), null);
  });

  test(`shebang (${name}): a bad line is a plain error with the server's wording`, async () => {
    const engine = await engineFor(profile);
    for (const [script, message, valkey9] of INVALID) {
      const expected = profile === "valkey-9.0" && valkey9 !== undefined ? valkey9 : message;
      if (expected === null) {
        assert.equal(engine.eval(script), 1, label(script));
        assert.equal(engine.compile(script), null, label(script));
        assert.notEqual(engine.scriptFlags(script), null, label(script));
        continue;
      }
      assert.deepEqual(engine.eval(script), shebangError(expected), label(script));
      assert.deepEqual(engine.evalWithArgs(script, ["k"], ["a"]), shebangError(expected), label(script));
      assert.deepEqual(engine.compile(script), shebangError(expected), label(script));
      assert.equal(engine.scriptFlags(script), null, label(script));
    }
    assert.equal(engine.eval("return 1"), 1);
  });

  test(`shebang (${name}): errors after the line keep the script's line numbers`, async () => {
    const engine = await engineFor(profile);
    const syntax = asError(engine.eval("#!lua\nreturn +"));
    assert.equal(syntax.err.toString(), "user_script:2: unexpected symbol near '+'");
    assert.equal(syntax.meta?.kind, "compile");
    assert.equal(syntax.meta?.line, 2);

    const runtime = asError(engine.eval('#!lua\nerror("x")'));
    assert.equal(runtime.err.toString(), "user_script:2: x");
    assert.equal(runtime.meta?.line, 2);
    // The SHA is that of the whole body, shebang included, as on real servers.
    assert.equal(runtime.meta?.sha, "23ade40b599317f18975e8cce62f1fabc797480f");
  });

  test(`shebang (${name}): only the first line, from the first byte, is a shebang`, async () => {
    const engine = await engineFor(profile);
    for (const [script, line] of [
      ["#!lua\n#!lua\nreturn 1", 2],
      [" #!lua\nreturn 1", 1],
      ["#\nreturn 1", 1],
      ["#", 1],
    ] as const) {
      const reply = asError(engine.eval(script));
      assert.equal(reply.err.toString(), `user_script:${line}: unexpected symbol near '#'`, label(script));
      assert.equal(reply.meta?.kind, "compile");
    }
    // loadstring is plain Lua: it knows no shebang.
    assert.equal(String(engine.eval('return tostring(loadstring("#!lua\\nreturn 1"))')), "nil");
  });
}

test("shebang (redis-6.2): the line is a syntax error, as before", async () => {
  const engine = await engineFor("redis-6.2");
  for (const script of ["#!lua\nreturn 1", "#!lua flags=no-writes\nreturn 1", "#!python\nreturn 1", "#!"]) {
    const reply = asError(engine.eval(script));
    assert.equal(reply.err.toString(), "user_script:1: unexpected symbol near '#'", label(script));
    assert.equal(reply.meta?.kind, "compile");
    assert.deepEqual(engine.compile(script), reply);
    assert.equal(engine.scriptFlags(script), null);
  }
});

test("shebang: compat.shebang overrides the profile", async () => {
  const on = await engineFor("redis-6.2", { shebang: true });
  assert.equal(on.eval("#!lua\nreturn 1"), 1);
  assert.deepEqual(on.eval("#!python\nreturn 1"), shebangError("Unexpected engine in script shebang: #!python"));

  const off = await engineFor("valkey-9.0", { shebang: false });
  assert.equal(asError(off.eval("#!lua\nreturn 1")).meta?.kind, "compile");
  assert.equal(off.scriptFlags("#!lua\nreturn 1"), null);
});

test("shebang: an escaped CR/LF in the message cannot break RESP framing", async () => {
  // Redis sends these bytes raw, which corrupts its reply. The engine maps them
  // to spaces, as in every other error it returns (docs/abi.md).
  const engine = await engineFor();
  assert.deepEqual(
    engine.eval('#!lua "flags=a\\r\\nb"\nreturn 1'),
    shebangError("Unexpected flag in script shebang: a  b"),
  );
});

test("shebang: a bad line runs nothing and leaves the engine as it was", async () => {
  let calls = 0;
  const count = () => {
    calls += 1;
    return null;
  };
  const engine = (await load()).create(host({ redisCall: count, redisPcall: count }));
  for (let i = 0; i < 1000; i += 1) {
    engine.eval("#!lua flags=bad\nredis.call('PING')");
    engine.compile("#!lua flags=bad\nredis.call('PING')");
  }
  assert.equal(calls, 0);
  assert.equal(engine.eval("#!lua\nredis.call('PING') return 7"), 7);
  assert.equal(calls, 1);
});

test("shebang: a line of several megabytes is handled", async () => {
  const engine = await engineFor();
  const option = "x".repeat(4 * 1024 * 1024);
  // 30 rounds of 4 MB do not fit in the 64 MB heap if a round leaks its buffers.
  for (let i = 0; i < 30; i += 1) {
    const reply = asError(engine.eval(`#!lua ${option}\nreturn 1`));
    assert.equal(reply.err.length, "Unknown lua shebang option: ".length + option.length);
    assert.deepEqual(engine.scriptFlags(`#!lua ${"flags=no-writes ".repeat(250_000)}\n`), ["no-writes"]);
  }
  const manyFlags = `#!lua ${"flags=no-writes ".repeat(200_000)}\nreturn 1`;
  assert.equal(engine.eval(manyFlags), 1);
  assert.deepEqual(engine.scriptFlags(manyFlags), ["no-writes"]);
});

test("shebang: a line too large to parse is an error, and the engine stays usable", async () => {
  const engine = await engineFor();
  // The script fits in the 64 MB heap, a second copy of its line does not.
  const script = Buffer.alloc(40 * 1024 * 1024, "x");
  script.write("#!lua ");
  script.write("\nreturn 1", script.length - 9);
  const reply = asError(engine.eval(script));
  assert.equal(reply.err.toString(), "not enough memory");
  assert.throws(() => engine.scriptFlags(script), RangeError);
  assert.equal(engine.eval("#!lua\nreturn 1"), 1);
});

test("scriptFlags: null without a shebang, which differs from a shebang without flags", async () => {
  const engine = await engineFor();
  assert.equal(engine.scriptFlags("return 1"), null);
  assert.equal(engine.scriptFlags(""), null);
  assert.deepEqual(engine.scriptFlags("#!lua\nreturn +"), []);
  assert.deepEqual(engine.scriptFlags(new Uint8Array(Buffer.from("#!lua flags=allow-stale\n"))), ["allow-stale"]);
});

test("scriptFlags: works in a standalone engine and from a host callback", async () => {
  const standalone = await LuaEngine.createStandalone();
  assert.deepEqual(standalone.scriptFlags("#!lua flags=no-cluster\n"), ["no-cluster"]);

  const script = "#!lua flags=no-writes\nreturn redis.pcall('SET', 'k', 'v')";
  const seen: unknown[] = [];
  const engine: LuaEngine = (await load()).create(
    host({
      redisPcall: () => {
        seen.push(engine.scriptFlags(script));
        return 5;
      },
    }),
  );
  assert.equal(engine.eval(script), 5);
  assert.deepEqual(seen, [["no-writes"]]);
});

test("scriptFlags: throws after dispose() and with a binary that lacks the export", async () => {
  const engine = await engineFor();
  const exports = (engine as unknown as { exports: WasmExports }).exports;
  const scriptFlags = exports._script_flags;
  exports._script_flags = undefined;
  assert.throws(() => engine.scriptFlags("return 1"), /not supported by this WASM binary \(built before ABI 5\)/);
  exports._script_flags = scriptFlags;
  engine.dispose();
  assert.throws(() => engine.scriptFlags("return 1"), /disposed/);
});
