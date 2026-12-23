/**
 * Host-boundary safety: exceptions from host callbacks, malformed host replies
 * and WASM heap exhaustion must surface as ordinary Lua errors (or a clear JS
 * exception) and never leave the engine in a corrupted state.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { load, LuaEngine, LuaWasmModule } from "../src/index.js";
import type { RedisHost, ReplyValue } from "../src/types.js";
import type { WasmExports } from "../src/loader-core.js";
import { WasmFault } from "../src/index.js";

type ErrReply = { err: Buffer; code?: Buffer; meta?: { line: number } };

function host(overrides: Partial<RedisHost> = {}): RedisHost {
  return {
    redisCall: () => ({ ok: Buffer.from("OK") }),
    redisPcall: () => ({ ok: Buffer.from("OK") }),
    log: () => {},
    ...overrides,
  };
}

function exportsOf(target: LuaEngine | LuaWasmModule): WasmExports {
  return (target as unknown as { exports: WasmExports }).exports;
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

// =============================================================================
// Throwing host callbacks
// =============================================================================

test("host boundary: a throwing log handler raises a Lua error; the engine stays usable", async () => {
  const engine = (await load()).create(
    host({
      log() {
        throw new Error("log sink down");
      },
    }),
  );

  const reply = assertErr(engine.eval("redis.log(redis.LOG_NOTICE, 'x')\nreturn 'unreached'"), "log sink down");
  assert.equal(reply.meta?.line, 1);

  // It is an ordinary Lua error: pcall catches it and the script continues.
  // Like a redisCall throw, it gets the ERR code in the Redis 7 model (#93).
  assert.deepEqual(engine.eval("local ok, e = pcall(redis.log, redis.LOG_NOTICE, 'x') return {tostring(ok), e}"), [
    Buffer.from("false"),
    Buffer.from("ERR log sink down"),
  ]);
  assertUsable(engine);
});

test("host boundary: a non-Error throw or an empty message from log still raises", async () => {
  let thrown: unknown = "plain string";
  const engine = (await load()).create(
    host({
      log() {
        throw thrown;
      },
    }),
  );
  assertErr(engine.eval("redis.log(redis.LOG_NOTICE, 'x')"), "plain string");

  thrown = new Error("");
  assertErr(engine.eval("redis.log(redis.LOG_NOTICE, 'x')"), "host callback failed");
  assertUsable(engine);
});

test("host boundary: a throwing onSetResp raises a Lua error and keeps the protocol", async () => {
  const engine = (await load()).create(
    host({
      redisCall: () => null,
      onSetResp() {
        throw new Error("setresp rejected");
      },
    }),
  );

  assertErr(engine.eval("redis.setresp(3)"), "setresp rejected");
  // The switch was refused: a RESP null still decodes as false (RESP2), not nil.
  assert.deepEqual(
    engine.eval("local ok, e = pcall(redis.setresp, 3) return {tostring(ok), e, redis.call('GET', 'k') == false}"),
    [Buffer.from("false"), Buffer.from("ERR setresp rejected"), 1],
  );
  assertUsable(engine);
});

// A log / onSetResp exception is raised like a redisCall one (#93): in the
// Redis 7 model an {err=...} table, ERR added when the message has no code, so
// the host never gets "ERR ERR"; in Redis 6.2's the message as it is.
for (const profile of ["redis-6.2", "redis-7.0", "redis-8.0", "valkey-9.0"] as const) {
  test(`host boundary (${profile}): a log / onSetResp exception is raised like a redisCall one`, async () => {
    let message = "";
    const engine = (await load({ profile })).create(
      host({
        redisCall: () => {
          throw new Error(message);
        },
        log() {
          throw new Error(message);
        },
        onSetResp() {
          throw new Error(message);
        },
      }),
    );
    const v62 = profile === "redis-6.2";
    // [thrown message, uncaught code, uncaught err, what a pcall sees]
    const cases: Array<[string, string, string, string]> = v62
      ? [
          ["ERR log failed", "ERR", "ERR log failed", "ERR log failed"],
          ["WRONGTYPE x", "ERR", "WRONGTYPE x", "WRONGTYPE x"],
          ["log sink down", "ERR", "log sink down", "log sink down"],
        ]
      : [
          ["ERR log failed", "ERR", "log failed", "ERR log failed"],
          ["WRONGTYPE x", "WRONGTYPE", "x", "WRONGTYPE x"],
          ["log sink down", "ERR", "log sink down", "ERR log sink down"],
        ];
    for (const [thrown, code, err, caught] of cases) {
      message = thrown;
      for (const script of ["redis.log(redis.LOG_NOTICE, 'x')", "redis.setresp(3)", "redis.call('get', 'k')"]) {
        // The one difference: a redisCall throw with no code always gets ERR
        // (failureErrorReply), which Redis 6.2's redis.call then raises whole.
        const callPrefix = v62 && thrown === "log sink down" && script.startsWith("redis.call") ? "ERR " : "";
        const reply = assertErr(engine.eval(script), callPrefix + err);
        assert.equal(reply.code?.toString("utf8"), code, `${script}: ${thrown}`);
        assert.equal(reply.meta?.line, 1);
        assert.deepEqual(
          engine.eval(`return select(2, pcall(function() ${script} end))`),
          Buffer.from(callPrefix + caught),
          `${script}: ${thrown}`,
        );
      }
    }
    assertUsable(engine);
  });
}

// =============================================================================
// RESP version at the start of an eval (#114)
// =============================================================================

/** A host that tracks the protocol with onSetResp and records each call. */
function respHost(onSetResp?: (version: 2 | 3) => void) {
  const seen: number[] = [];
  return {
    seen,
    host: host({
      redisCall: () => null,
      onSetResp(version) {
        seen.push(version);
        onSetResp?.(version);
      },
    }),
  };
}

// RESP2 converts a null reply to false, RESP3 to nil.
const IS_RESP2 = "return redis.call('GET', 'k') == false";

test("host boundary: onSetResp(2) is called when an eval starts after a script left RESP3", async () => {
  const { seen, host } = respHost();
  const engine = (await load()).create(host);

  assert.equal(engine.eval(IS_RESP2), 1);
  assert.deepEqual(seen, [], "a new engine is in RESP2 already");

  engine.eval("redis.setresp(3)");
  assert.deepEqual(seen, [3], "not when the script ends");
  assert.equal(engine.eval(IS_RESP2), 1);
  assert.deepEqual(seen, [3, 2]);
  engine.eval(IS_RESP2);
  assert.deepEqual(seen, [3, 2], "once");

  engine.eval("redis.setresp(3) redis.setresp(2)");
  engine.eval(IS_RESP2);
  assert.deepEqual(seen, [3, 2, 3, 2], "not after a script that switched back");

  engine.eval("redis.setresp(3) error('x')");
  assert.deepEqual(engine.evalWithArgs(IS_RESP2, ["k"], []), 1);
  assert.deepEqual(seen, [3, 2, 3, 2, 3, 2], "after a script that failed, and in evalWithArgs");
});

test("host boundary: onSetResp(2) comes before the script's own callbacks", async () => {
  const calls: string[] = [];
  const engine = (await load()).create(
    host({
      redisCall: () => (calls.push("call"), null),
      onSetResp: (version) => void calls.push(`setresp ${version}`),
    }),
  );
  engine.eval("redis.setresp(3)");
  engine.eval("redis.call('GET', 'k') redis.setresp(3)");
  assert.deepEqual(calls, ["setresp 3", "setresp 2", "call", "setresp 3"]);
});

test("host boundary: reset() and compile() leave the onSetResp(2) call to the next eval", async () => {
  const { seen, host } = respHost();
  const engine = (await load()).create(host);
  engine.eval("redis.setresp(3)");
  assert.equal(engine.compile("return 1"), null);
  engine.reset();
  assert.deepEqual(seen, [3]);
  assert.equal(engine.eval(IS_RESP2), 1);
  assert.deepEqual(seen, [3, 2]);
});

test("host boundary: an onSetResp that throws when an eval starts does not break the eval", async () => {
  for (const message of ["setresp rejected", ""]) {
    const { seen, host } = respHost((version) => {
      if (version === 2) {
        throw new Error(message);
      }
    });
    const engine = (await load()).create(host);
    for (let i = 1; i <= 3; i++) {
      assert.equal(engine.eval("redis.setresp(3) return redis.call('GET', 'k') == nil"), true);
      assert.equal(engine.eval(IS_RESP2), 1, "the script runs in RESP2");
      assert.equal(engine.eval(IS_RESP2), 1);
      assert.equal(seen.length, 2 * i, "the failed call is not repeated");
    }
    assertUsable(engine);
  }
});

test("host boundary: the engine cannot be re-entered from the onSetResp(2) call of an eval start", async () => {
  const seen: unknown[] = [];
  const engine: LuaEngine = (await load()).create(
    host({
      onSetResp(version) {
        if (version === 2) {
          seen.push(engine.eval("return 1"));
          engine.reset();
        }
      },
    }),
  );
  engine.eval("redis.setresp(3)");
  assert.equal(engine.eval("return 7"), 7);
  assert.equal(seen.length, 1);
  assertErr(seen[0] as ReplyValue, /nested eval is not supported/);
  assertUsable(engine);
});

// =============================================================================
// Malformed host replies
// =============================================================================

const malformedReplies: Array<[string, () => ReplyValue, RegExp]> = [
  ["{ map: 'x' }", () => ({ map: "x" }) as unknown as ReplyValue, /flatMap is not a function/],
  ["non-Buffer ok", () => ({ ok: 123 }) as unknown as ReplyValue, /status reply must be a Buffer/],
  ["nested non-Buffer err", () => [1, { err: {} }] as unknown as ReplyValue, /error reply must be a Buffer/],
  ...[1.5, NaN, Infinity, 1e300, 2n ** 63n].map((value): [string, () => ReplyValue, RegExp] => [
    `${value}${typeof value === "bigint" ? "n" : ""}`,
    () => value,
    /^number reply must be an integer in the signed 64-bit range; return any other number as a Buffer or \{ double \}$/,
  ]),
  [
    "a Promise",
    () => Promise.resolve(1) as unknown as ReplyValue,
    /^reply must not be a Promise: host callbacks are synchronous$/,
  ],
  [
    "a Promise in an array",
    () => [Promise.resolve(1)] as unknown as ReplyValue,
    /^reply must not be a Promise: host callbacks are synchronous$/,
  ],
  [
    "a reply nested deeper than the JS stack",
    () => {
      let value: ReplyValue = null;
      for (let i = 0; i < 200_000; i++) {
        value = [value];
      }
      return value;
    },
    /Maximum call stack size exceeded/,
  ],
];

for (const [label, reply, message] of malformedReplies) {
  test(`host boundary: malformed redis.call reply (${label}) raises a Lua error`, async () => {
    const engine = (await load()).create(host({ redisCall: reply }));
    const result = assertErr(engine.eval("return redis.call('GET', 'k')"), message);
    assert.equal(result.meta?.line, 1); // a script-aborting error
    assertUsable(engine);
  });

  test(`host boundary: malformed redis.pcall reply (${label}) is returned as an error table`, async () => {
    const engine = (await load()).create(host({ redisPcall: reply }));
    assert.deepEqual(engine.eval("local r = redis.pcall('GET', 'k') return {type(r), type(r.err)}"), [
      Buffer.from("table"),
      Buffer.from("string"),
    ]);
    const result = assertErr(engine.eval("return redis.pcall('GET', 'k')"), message);
    assert.equal(result.meta, undefined); // returned by the script, not aborted
    assertUsable(engine);
  });
}

// =============================================================================
// Heap exhaustion
// =============================================================================

test("host boundary: KEYS/ARGV larger than the WASM heap throw RangeError", async () => {
  const engine = (await load()).createStandalone();
  const huge = Buffer.alloc(70 * 1024 * 1024, 0x61); // the heap is 64 MB

  assert.throws(() => engine.evalWithArgs("return #ARGV[1]", [], [huge]), RangeError);
  assertUsable(engine);
  // Still room for a large (but fitting) argument afterwards.
  assert.equal(engine.evalWithArgs("return #ARGV[1]", [], [huge.subarray(0, 8 * 1024 * 1024)]), 8 * 1024 * 1024);
});

const HOG = "local t = {} for i = 1, 200 do t[i] = string.rep('x', 1024 * 1024) .. i end return #t";

const heapHeavyScripts: Array<[string, string, (result: ReplyValue) => void]> = [
  ["exhausts the heap", HOG, (r) => void assertErr(r, /not enough memory/)],
  [
    "catches the out-of-memory error and rethrows it",
    `local ok, e = pcall(function() ${HOG} end) error(e, 0)`,
    (r) => void assertErr(r, /not enough memory/),
  ],
  [
    "succeeds after allocating half the heap",
    "local t = {} for i = 1, 32 do t[i] = string.rep('x', 1024 * 1024) .. i end return #t",
    (r) => assert.equal(r, 32),
  ],
];

for (const [label, script, check] of heapHeavyScripts) {
  test(`host boundary: a script that ${label} leaves the heap reusable`, async () => {
    const engine = (await load()).createStandalone();
    for (let round = 0; round < 2; round++) {
      check(engine.eval(script));
      assertUsable(engine);
      // Its garbage is reclaimed: a large allocation fits right away.
      assert.equal(engine.eval("return #string.rep('y', 16 * 1024 * 1024)"), 16 * 1024 * 1024);
    }
  });
}

// cmsgpack grows its pack buffer through the raw Lua allocator without a NULL
// check; an allocation failure there must raise "not enough memory" (#117),
// never write through a NULL buffer and hand back corrupted bytes. `n` comes from ARGV[1].
const CMSGPACK_SHAPES: Record<string, string> = {
  // Pack straight after building the input: the unchecked build traps.
  grow: `
    local n = tonumber(ARGV[1])
    local t = {}
    for i = 1, n do t[i] = string.rep(string.char(i % 256), 1023) .. i end
    local u = cmsgpack.unpack(cmsgpack.pack(t))
    if #u ~= #t then return 'length mismatch' end
    for i = 1, #t do if u[i] ~= t[i] then return 'mismatch at ' .. i end end
    return 'ok'`,
  // Collect first so the pack buffer lands in freed space: the unchecked
  // build silently returns wrong bytes here.
  silent: `
    local n = tonumber(ARGV[1])
    local t = {}
    for i = 1, n do t[i] = string.rep('x', 1024) end
    collectgarbage()
    local ok, p = pcall(cmsgpack.pack, t)
    if not ok then error(p, 0) end
    local u = cmsgpack.unpack(p)
    if #u ~= #t then return 'length mismatch' end
    for i = 1, #t do if u[i] ~= t[i] then return 'mismatch at ' .. i end end
    return 'ok'`,
};

const cmsgpackCases: Array<[shape: string, n: number, via: "eval" | "evalWithArgs"]> = [
  ["grow", 2000, "eval"],
  ["grow", 18000, "eval"],
  ["grow", 21000, "evalWithArgs"],
  ["grow", 24000, "eval"],
  ["silent", 2000, "evalWithArgs"],
  ["silent", 18000, "eval"],
  ["silent", 18000, "evalWithArgs"],
  ["silent", 20000, "eval"],
  ["silent", 20000, "evalWithArgs"],
  ["silent", 24000, "eval"],
  ["silent", 24000, "evalWithArgs"],
];

for (const [shape, n, via] of cmsgpackCases) {
  test(`host boundary: cmsgpack round trip (${shape}, n=${n}, ${via}) never returns corrupted bytes`, async () => {
    const engine = (await load()).createStandalone();
    const script = CMSGPACK_SHAPES[shape];
    const result: ReplyValue =
      via === "eval"
        ? engine.eval(script.replace("tonumber(ARGV[1])", String(n)))
        : engine.evalWithArgs(script, [], [String(n)]);
    if (n === 2000 || Buffer.isBuffer(result)) {
      assert.deepEqual(result, Buffer.from("ok"));
    } else {
      assertErr(result, /not enough memory/);
      assertUsable(engine);
    }
  });
}

test("host boundary: eval/evalWithArgs throw RangeError when _alloc returns 0", async () => {
  const engine = (await load()).createStandalone();
  const exports = exportsOf(engine);
  const realAlloc = exports._alloc;

  exports._alloc = () => 0;
  assert.throws(() => engine.eval("return 1"), RangeError);
  assert.throws(() => engine.evalWithArgs("return 1", ["k"], ["a"]), RangeError);

  exports._alloc = realAlloc;
  assertUsable(engine);
});

test("host boundary: a throwing _alloc marks the engine unusable", async () => {
  const engine = (await load()).createStandalone();
  const exports = exportsOf(engine);
  const abort = new Error("Aborted(OOM)");

  exports._alloc = () => {
    throw abort;
  };
  assert.throws(
    () => engine.eval("return 1"),
    (err: unknown) => err instanceof WasmFault && err.cause === abort,
  );
  assert.throws(
    () => engine.eval("return 1"),
    (err: unknown) => err instanceof Error && /LuaEngine is unusable/.test(err.message),
  );
});

test("host boundary: a throwing _alloc inside a host import marks the engine unusable", async () => {
  const abort = new Error("Aborted(OOM)");
  let exports: WasmExports | undefined;
  const engine = (await load()).create(
    host({
      redisCall: () => {
        exports!._alloc = () => {
          throw abort;
        };
        return Buffer.from("value");
      },
    }),
  );
  exports = exportsOf(engine);
  const realAlloc = exports._alloc;

  assert.throws(
    () => engine.eval("return redis.call('GET', 'k')"),
    (err: unknown) => err instanceof WasmFault && err.cause === abort,
  );
  exports._alloc = realAlloc;
  assert.throws(() => engine.eval("return 1"), /LuaEngine is unusable/);
});

test("host boundary: a failed return-slot allocation frees the script buffers", async () => {
  const engine = (await load()).createStandalone();
  const exports = exportsOf(engine);
  const realAlloc = exports._alloc;
  const realFree = exports._free_mem;
  const allocated: number[] = [];
  const freed = new Set<number>();
  let failAt = Infinity;

  exports._alloc = (size: number) => {
    if (allocated.length === failAt) {
      return 0;
    }
    const ptr = realAlloc(size);
    allocated.push(ptr);
    return ptr;
  };
  exports._free_mem = (ptr: number) => {
    freed.add(ptr);
    realFree(ptr);
  };

  failAt = 1; // script ok, return slot fails
  assert.throws(() => engine.eval("return 1"), RangeError);
  assert.deepEqual(
    allocated.map((p) => freed.has(p)),
    [true],
  );

  allocated.length = 0;
  failAt = 2; // script + KEYS/ARGV ok, return slot fails
  assert.throws(() => engine.evalWithArgs("return 1", ["k"], ["a"]), RangeError);
  assert.deepEqual(
    allocated.map((p) => freed.has(p)),
    [true, true],
  );

  allocated.length = 0;
  failAt = 1; // script ok, KEYS/ARGV fails
  assert.throws(() => engine.evalWithArgs("return 1", ["k"], ["a"]), RangeError);
  assert.deepEqual(
    allocated.map((p) => freed.has(p)),
    [true],
  );

  exports._alloc = realAlloc;
  exports._free_mem = realFree;
  assertUsable(engine);
});

test("host boundary: script buffers are freed when the script raises a host error", async () => {
  const engine = (await load()).create(
    host({
      log() {
        throw new Error("boom");
      },
    }),
  );
  const exports = exportsOf(engine);
  const realAlloc = exports._alloc;
  const realFree = exports._free_mem;
  const allocated: number[] = [];
  const freed = new Set<number>();
  exports._alloc = (size: number) => {
    const ptr = realAlloc(size);
    allocated.push(ptr);
    return ptr;
  };
  exports._free_mem = (ptr: number) => {
    freed.add(ptr);
    realFree(ptr);
  };

  assertErr(engine.evalWithArgs("redis.log(redis.LOG_NOTICE, KEYS[1])", ["k"], []), "boom");
  // script, KEYS/ARGV and the return slot are freed by JS; the error message
  // handed to C (allocated last) is freed by C.
  assert.equal(allocated.length, 4);
  assert.deepEqual(
    allocated.slice(0, 3).map((p) => freed.has(p)),
    [true, true, true],
  );

  exports._alloc = realAlloc;
  exports._free_mem = realFree;
});

for (const profile of [undefined, "redis-6.2"] as const) {
  const name = profile ?? "default";

  test(`host boundary (${name}): heap exhaustion while encoding a host reply raises a Lua error`, async () => {
    let failAlloc = false;
    const engine = (await load({ profile })).create(
      host({
        redisCall: () => {
          failAlloc = true;
          return Buffer.from("value");
        },
        log() {
          failAlloc = true;
          throw new Error("boom");
        },
      }),
    );
    const exports = exportsOf(engine);
    const realAlloc = exports._alloc;
    exports._alloc = (size: number) => (failAlloc ? 0 : realAlloc(size));
    // The engine's own errors reach the host with code ERR and their message,
    // never as "ERR ERR ..." (#93); a script that catches one sees it ERR-coded
    // in the Redis 7 error model, bare in Redis 6.2's.
    const engineErr = (value: ReplyValue, message: string) => {
      const reply = assertErr(value, message);
      assert.equal(reply.code?.toString("utf8"), "ERR");
      assert.equal(reply.meta?.line, 1);
    };
    const caught = (message: string) => Buffer.from(profile === "redis-6.2" ? message : `ERR ${message}`);

    // Neither the reply nor the fallback error reply can be allocated.
    engineErr(engine.eval("return redis.call('GET', 'k')"), "empty reply from host");
    failAlloc = false;
    assert.deepEqual(engine.eval("return select(2, pcall(redis.call, 'GET', 'k'))"), caught("empty reply from host"));
    failAlloc = false;
    // The log error message cannot be allocated: C raises a generic error.
    engineErr(engine.eval("redis.log(redis.LOG_NOTICE, 'x')"), "host callback failed");
    failAlloc = false;
    assert.deepEqual(
      engine.eval("return select(2, pcall(redis.log, redis.LOG_NOTICE, 'x'))"),
      caught("host callback failed"),
    );
    failAlloc = false;
    // The 40-byte sha1hex digest cannot be allocated.
    exports._alloc = (size: number) => (size === 40 ? 0 : realAlloc(size));
    engineErr(engine.eval("return redis.sha1hex('x')"), "sha1hex failed");
    assert.deepEqual(engine.eval("return select(2, pcall(redis.sha1hex, 'x'))"), caught("sha1hex failed"));

    exports._alloc = realAlloc;
    assertUsable(engine);
  });
}

test("host boundary: a redisProps allocation failure fails create()", async () => {
  const module = await load({ redisProps: { V: { value: "7.4.0" } } });
  exportsOf(module)._alloc = () => 0;
  assert.throws(() => module.create(host()), RangeError);
});

// =============================================================================
// Unexpected exceptions escaping WASM
// =============================================================================

test("host boundary: an exception escaping WASM marks the engine unusable", async () => {
  const engine = (await load()).createStandalone();
  const exports = exportsOf(engine);
  const boom = new Error("trap");
  exports._eval = () => {
    throw boom;
  };

  assert.throws(
    () => engine.eval("return 1"),
    (err: unknown) => err === boom,
  );
  for (const run of [() => engine.eval("return 1"), () => engine.evalWithArgs("return 1")]) {
    assert.throws(
      run,
      (err: unknown) => err instanceof Error && /LuaEngine is unusable/.test(err.message) && err.cause === boom,
    );
  }
});
