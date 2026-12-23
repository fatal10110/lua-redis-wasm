/**
 * redisProps host functions (`{ call }`): what the host receives, how its result
 * and its errors reach the script in each error model, and that nothing it does
 * breaks the engine (#104).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { load, LuaEngine, WasmFault } from "../src/index.js";
import type {
  CompatProfile,
  RedisCallContext,
  RedisHost,
  RedisPropArg,
  RedisPropHandler,
  RedisProps,
  ReplyValue,
} from "../src/index.js";
import type { WasmExports } from "../src/loader-core.js";

type ErrReply = { err: Buffer; code?: Buffer; meta?: { kind?: string; line: number } };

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

function host(overrides: Partial<RedisHost> = {}): RedisHost {
  return {
    redisCall: () => ({ ok: Buffer.from("OK") }),
    redisPcall: () => ({ ok: Buffer.from("OK") }),
    log: () => {},
    ...overrides,
  };
}

function create(redisProps: RedisProps, profile?: CompatProfile): Promise<LuaEngine> {
  return LuaEngine.create({ host: host(), redisProps, profile });
}

/** An engine whose `redis.f` is `call`. */
function withF(call: RedisPropHandler, profile?: CompatProfile): Promise<LuaEngine> {
  return create({ f: { call } }, profile);
}

/** `{ err, code, line }` of an error reply, as text. */
function errorOf(value: ReplyValue): { err: string; code?: string; line?: number } {
  assert.ok(
    value && typeof value === "object" && "err" in value,
    `expected an error reply, got ${String(value)}`,
  );
  const { err, code, meta } = value as ErrReply;
  return { err: err.toString("utf8"), code: code?.toString("utf8"), line: meta?.line };
}

function assertUsable(engine: LuaEngine): void {
  assert.equal(engine.eval("return 1 + 1"), 2);
}

const text = (value: ReplyValue): string => (value as Buffer).toString("utf8");

// The error value as the script sees it: its type, and its fields for a table.
const SHOW_ERROR = `
  local function show(e)
    if type(e) ~= 'table' then return type(e) .. ':' .. tostring(e) end
    local fields = {}
    for k, v in pairs(e) do fields[#fields + 1] = k .. '=' .. tostring(v) end
    table.sort(fields)
    return 'table:' .. table.concat(fields, ',')
  end
  local _, shown = xpcall(function() return redis.f() end, show)
  return shown`;

// =============================================================================
// Arguments and results
// =============================================================================

test("host props: the function receives every Lua argument with its type", async () => {
  let seen: RedisPropArg[] = [];
  const engine = await withF((args) => {
    seen = args;
  });
  const calls: [string, RedisPropArg[]][] = [
    ["", []],
    ["nil", [null]],
    ["1, nil, nil", [1, null, null]],
    ["true, false", [true, false]],
    ["0, -1, 1.5, 2^53, 1e300, 1/0", [0, -1, 1.5, 2 ** 53, 1e300, Infinity]],
    ["0/0", [NaN]],
    ["'', 'a\\0b\\255'", [Buffer.alloc(0), Buffer.from([0x61, 0, 0x62, 0xff])]],
    ["'99'", [Buffer.from("99")]],
    [
      "{}, redis.call, coroutine.create(function() end), cjson.null",
      [{ type: "table" }, { type: "function" }, { type: "thread" }, { type: "userdata" }],
    ],
  ];
  for (const [lua, expected] of calls) {
    assert.equal(engine.eval(`redis.f(${lua}) return 1`), 1);
    assert.deepEqual(seen, expected, `redis.f(${lua})`);
  }
});

test("host props: arguments larger than the initial buffer arrive whole", async () => {
  let seen: RedisPropArg[] = [];
  const engine = await withF((args) => {
    seen = args;
  });
  engine.eval("redis.f(string.rep('x', 100000), unpack({1, 2, 3}))");
  assert.deepEqual(seen, [Buffer.alloc(100000, "x"), 1, 2, 3]);
  engine.eval("local t = {} for i = 1, 5000 do t[i] = i end redis.f(unpack(t))");
  assert.deepEqual(seen, Array.from({ length: 5000 }, (_, i) => i + 1));
});

test("host props: the result is converted like a redis.call reply", async () => {
  let reply: ReplyValue = null;
  const engine = await withF(() => reply);
  const seen = (script: string, value: ReplyValue): ReplyValue => {
    reply = value;
    return engine.eval(script);
  };
  assert.equal(seen("return redis.f() + 1", 41), 42);
  assert.deepEqual(seen("return redis.f()", Buffer.from([0, 0xff])), Buffer.from([0, 0xff]));
  assert.equal(seen("return redis.f() == true and 1", true), 1);
  assert.equal(seen("return redis.f() == false and 1", false), 1);
  assert.deepEqual(seen("return redis.f().ok", { ok: Buffer.from("OK") }), Buffer.from("OK"));
  assert.equal(seen("return redis.f()[2][1]", [1, [7]]), 7);
  assert.equal(seen("return redis.f() == false and 1", null), 1);
  assert.equal(seen("redis.setresp(3) return redis.f() == nil and 1", null), 1);
});

test("host props: undefined returns no value, like Redis's set_repl", async () => {
  const engine = await withF(() => {});
  assert.equal(engine.eval("return select('#', redis.f(1))"), 0);
});

test("host props: each member calls its own function, bound to its prop", async () => {
  const counter = {
    count: 0,
    call(): number {
      return ++this.count;
    },
  };
  const engine = await create({
    VERSION: { value: "7.4.0" },
    first: counter,
    stub: { returns: 5 },
    second: { call: () => Buffer.from("second") },
  });
  assert.deepEqual(
    engine.eval("return {redis.first(), redis.first(), redis.stub(), redis.second(), redis.VERSION}"),
    [1, 2, 5, Buffer.from("second"), Buffer.from("7.4.0")],
  );
  assert.equal(engine.eval("return server.first == redis.first and 1"), 1);
  engine.reset();
  assert.deepEqual(engine.eval("return {redis.first(), redis.second()}"), [3, Buffer.from("second")]);
});

test("host props: they work in a standalone engine and in a coroutine", async () => {
  const engine = await LuaEngine.createStandalone({
    redisProps: { f: { call: ([n], ctx) => (n as number) * 10 + ctx.line } },
  });
  assert.equal(engine.eval("return redis.f(4)"), 41);
  assert.equal(engine.eval("return coroutine.wrap(function() return redis.f(5) end)()"), 51);
});

// =============================================================================
// Call context
// =============================================================================

test("host props: ctx is the caller of the function", async () => {
  let kept: RedisCallContext | undefined;
  const seen: [string, number][] = [];
  const engine = await withF((args, ctx) => {
    if (args.length > 0) {
      kept = ctx;
    } else {
      seen.push([ctx.source.toString("utf8"), ctx.line]);
    }
  });
  engine.eval("redis.f()\n\nredis.f()\npcall(redis.f)\nloadstring('\\nredis.f()', '@chunk')()");
  assert.deepEqual(seen, [
    ["@user_script", 1],
    ["@user_script", 3],
    ["=[C]", -1],
    ["@chunk", 2],
  ]);
  engine.eval("redis.f(1)");
  assert.throws(() => kept?.source, /after the redisProps handler returned/);
});

// =============================================================================
// Errors, per profile
// =============================================================================

/**
 * set_repl as Redis has it, the wording aside: the messages carry no code, and
 * the engine adds what the error model needs. Expected values from real servers
 * (redis 6.2, 7.0, 7.2, 7.4, 8.0, valkey 8.0, 9.0).
 */
const ARITY: Record<string, string> = {
  "redis-6.2": "redis.set_repl() requires two arguments.",
  "redis-7.0": "redis.set_repl() requires two arguments.",
  "redis-7.2": "redis.set_repl() requires one argument.",
  "redis-7.4": "redis.set_repl() requires one argument.",
  "redis-8.0": "redis.set_repl() requires one argument.",
  "valkey-8.0": "server.set_repl() requires one argument.",
  "valkey-9.0": "server.set_repl() requires one argument.",
  undefined: "server.set_repl() requires one argument.",
};
const BAD_FLAGS =
  "Invalid replication flags. Use REPL_AOF, REPL_REPLICA, REPL_ALL or REPL_NONE.";

for (const profile of PROFILES) {
  const name = profile ?? "no profile";
  const tableErrors = profile !== "redis-6.2";

  test(`host props: set_repl and replicate_commands as on the server (${name})`, async () => {
    let written = false;
    const engine = await LuaEngine.create({
      host: host({
        redisCall: () => {
          written = true;
          return { ok: Buffer.from("OK") };
        },
      }),
      profile,
      redisProps: {
        set_repl: {
          call: (args) => {
            if (args.length !== 1) {
              return { err: Buffer.from(ARITY[String(profile)]) };
            }
            // The example of docs/host-interface.md.
            const flags = Buffer.isBuffer(args[0]) ? Number(args[0].toString()) || 0 : args[0];
            if (typeof flags === "number" && !(flags > -1 && flags < 4)) {
              return { err: Buffer.from(BAD_FLAGS) };
            }
          },
        },
        replicate_commands: { call: () => tableErrors || !written },
      },
    });

    assert.deepEqual(errorOf(engine.eval("\nredis.set_repl()")), {
      err: ARITY[String(profile)],
      code: "ERR",
      line: 2,
    });
    for (const flags of ["99", "'99'", "4", "-1", "4294967296", "'4294967296'", "1/0", "0/0"]) {
      assert.deepEqual(errorOf(engine.eval(`redis.set_repl(${flags})`)), {
        err: BAD_FLAGS,
        code: "ERR",
        line: 1,
      });
    }
    for (const flags of ["1", "'1'", "1.5", "3.9", "-0.5", "'abc'", "nil", "{}"]) {
      assert.equal(engine.eval(`redis.set_repl(${flags}) return 1`), 1, flags);
    }
    // pcall sees Redis's message: with the ERR code from 7.0 on, bare in 6.2.
    assert.equal(
      text(engine.eval("local _, e = pcall(redis.set_repl) return e")),
      (tableErrors ? "ERR " : "") + ARITY[String(profile)],
    );

    assert.equal(engine.eval("return redis.replicate_commands()"), 1);
    assert.equal(
      engine.eval("redis.call('set', 'k', 'v') return redis.replicate_commands()"),
      tableErrors ? 1 : null,
    );
  });

  test(`host props: how an error is raised (${name})`, async () => {
    let fail: () => ReplyValue = () => null;
    const engine = await withF(() => fail(), profile);
    const shown = (next: () => ReplyValue): string => {
      fail = next;
      return text(engine.eval(SHOW_ERROR));
    };
    const thrower = (value: unknown) => (): ReplyValue => {
      throw value;
    };
    const raised = (message: string, bare = message): string =>
      tableErrors ? `table:err=${message}` : `string:${bare}`;

    // A returned error and a throw are the same.
    for (const make of [
      (m: string) => () => ({ err: Buffer.from(m) }),
      (m: string) => thrower(new Error(m)),
      (m: string) => thrower(m),
    ]) {
      assert.equal(shown(make("bad thing")), raised("ERR bad thing", "bad thing"));
      assert.equal(shown(make("ERR bad thing")), raised("ERR bad thing"));
      assert.equal(shown(make("WRONGTYPE x")), raised("WRONGTYPE x"));
    }
    assert.equal(
      shown(() => ({ err: Buffer.from("x"), code: Buffer.from("NOPERM") })),
      raised("NOPERM x"),
    );
    // Malformed replies.
    assert.match(
      shown(() => ({ map: "x" }) as unknown as ReplyValue),
      tableErrors ? /^table:err=ERR ./ : /^string:(?!ERR )./,
    );
    assertUsable(engine);
  });
}

test("host props: an error message is binary-safe", async () => {
  const message = Buffer.from([0x61, 0, 0xff, 0x62]);
  const engine = await withF(() => ({ err: message }));
  assert.deepEqual(
    engine.eval("local _, e = pcall(redis.f) return e"),
    Buffer.concat([Buffer.from("ERR "), message]),
  );
});

for (const profile of PROFILES) {
  test(`host props: an error inside a reply stays a table, as from redis.pcall (${profile ?? "no profile"})`, async () => {
    const inner = { err: Buffer.from("ERR inner") };
    let reply: ReplyValue = null;
    const engine = await LuaEngine.create({
      host: host({ redisPcall: () => reply }),
      profile,
      redisProps: { f: { call: () => reply } },
    });
    for (const call of ["redis.f()", "redis.pcall('x')"]) {
      reply = [1, inner, 3];
      assert.deepEqual(
        engine.eval(`local t = ${call} return {#t, t[1], t[2].err, t[3]}`),
        [3, 1, inner.err, 3],
      );
      reply = { map: [[Buffer.from("k"), inner]] };
      assert.deepEqual(engine.eval(`return ${call}.map.k.err`), inner.err);
    }
  });
}

// =============================================================================
// Misbehaving functions
// =============================================================================

test("host props: a malformed reply is a script error and the engine goes on", async () => {
  let deep: ReplyValue = 1;
  for (let i = 0; i < 20000; i++) {
    deep = [deep];
  }
  const cyclic: ReplyValue[] = [];
  cyclic.push(cyclic);
  const hostile = {
    get ok(): Buffer {
      throw { toString: () => { throw new Error("again"); } };
    },
  };
  const replies: unknown[] = [
    { map: "x" },
    {},
    Symbol("x"),
    Promise.resolve(1),
    deep,
    cyclic,
    hostile,
  ];
  let reply: unknown;
  const engine = await withF(() => reply as ReplyValue);
  for (reply of replies) {
    const { code, line } = errorOf(engine.eval("\nreturn redis.f()"));
    assert.deepEqual({ code, line }, { code: "ERR", line: 2 });
    assert.equal(engine.eval("return pcall(redis.f) and 1 or 0"), 0);
    assertUsable(engine);
  }
});

test("host props: a function that calls back into the engine", async () => {
  let back: (engine: LuaEngine) => ReplyValue = () => null;
  const engine: LuaEngine = await withF(() => back(engine));
  const nested = "nested eval is not supported: a script is already running";
  for (const call of [
    (e: LuaEngine) => e.eval("return 1"),
    (e: LuaEngine) => e.evalWithArgs("return 1", ["k"], []),
    (e: LuaEngine) => e.compile("return 1"),
  ]) {
    back = call;
    assert.deepEqual(errorOf(engine.eval("return redis.f()")), {
      err: nested,
      code: "ERR",
      line: 1,
    });
    assertUsable(engine);
  }
  for (const action of ["reset", "dispose"] as const) {
    back = (e) => {
      e[action]();
      return null;
    };
    assert.match(
      errorOf(engine.eval("return redis.f()")).err,
      new RegExp(`LuaEngine\\.${action}\\(\\) cannot be called while a script is running`),
    );
    assertUsable(engine);
  }
});

test("host props: a reply that does not fit the heap is a script error", async () => {
  let failures = 0;
  const target: { exports?: WasmExports } = {};
  const engine = await withF(() => {
    const exports = target.exports!;
    const real = exports._alloc;
    let left = failures;
    exports._alloc = (size) => {
      if (left-- > 0) {
        return 0;
      }
      exports._alloc = real;
      return real(size);
    };
    return Buffer.from("value");
  });
  target.exports = (engine as unknown as { exports: WasmExports }).exports;
  failures = 1; // the reply; its error message fits
  assert.match(errorOf(engine.eval("return redis.f()")).err, /alloc/i);
  failures = 2; // the error message too
  const real = target.exports._alloc;
  assert.deepEqual(errorOf(engine.eval("return redis.f()")), {
    err: "host callback failed",
    code: "ERR",
    line: 1,
  });
  target.exports._alloc = real;
  assertUsable(engine);
});

test("host props: a throwing _alloc marks the engine unusable", async () => {
  const abort = new Error("Aborted(OOM)");
  const target: { exports?: WasmExports } = {};
  const engine = await withF(() => {
    target.exports!._alloc = () => {
      throw abort;
    };
    return 1;
  });
  target.exports = (engine as unknown as { exports: WasmExports }).exports;
  assert.throws(
    () => engine.eval("return redis.f()"),
    (err: unknown) => err instanceof WasmFault && err.cause === abort,
  );
  assert.throws(() => engine.eval("return 1"), /LuaEngine is unusable/);
});

test("host props: repeated calls and errors leak no WASM memory", async () => {
  let fail = false;
  const big = Buffer.alloc(1024 * 1024, "x");
  const engine = await withF(() => (fail ? { err: big } : big));
  // 200 x (1 MB in + 1 MB out) is several times the 64 MB heap.
  const script = `
    local s = string.rep('x', 1024 * 1024)
    for i = 1, 200 do pcall(redis.f, s) end
    return 1`;
  assert.equal(engine.eval(script), 1);
  fail = true;
  assert.equal(engine.eval(script), 1);
  assert.equal(engine.eval("local ok, e = pcall(redis.f) return #e"), big.length + 4);
});

test("host props: load() rejects a call that is not a function", async () => {
  await assert.rejects(
    load({ redisProps: { f: { call: 1 as never } } }),
    (err: unknown) => err instanceof TypeError && /redisProps\["f"\]\.call/.test(err.message),
  );
});
