/**
 * The format of redis.call / redis.pcall number arguments follows the profile's
 * version (#103). The expected strings were read with GET after `SET k <n>` on
 * real servers:
 *
 * - "%.17g": Redis 6.2 and 7.0;
 * - "shortest-no-int": Redis 7.2.0 and 7.2.4 (no profile, `compat` only);
 * - "shortest": Redis 7.2.5, 7.2, 7.4, 8.0 and Valkey 7.2, 8.0, 9.0.
 *
 * test/value-conversion.test.ts covers the default format in more depth (#68).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { load } from "../src/index.js";
import type { CompatOverrides, CompatProfile, NumberArgFormat, ReplyValue } from "../src/types.js";

const FORMATS: NumberArgFormat[] = ["%.17g", "shortest-no-int", "shortest"];

/** Lua expression, then what the host gets in each format, in FORMATS order. */
const NUMBERS: Array<[lua: string, g17: string, noInt: string, shortest: string]> = [
  // The table of the issue.
  ["1/3", "0.33333333333333331", "0.3333333333333333", "0.3333333333333333"],
  ["0.1", "0.10000000000000001", "0.1", "0.1"],
  ["1e15", "1000000000000000", "1e+15", "1000000000000000"],
  ["3", "3", "3", "3"],
  ["-3", "-3", "-3", "-3"],
  ["3.3", "3.2999999999999998", "3.3", "3.3"],
  ["1e17", "1e+17", "1e+17", "100000000000000000"],
  ["1e21", "1e+21", "1e+21", "1e+21"],
  ["1e-7", "9.9999999999999995e-08", "1e-7", "1e-7"],
  ["5e-324", "4.9406564584124654e-324", "5e-324", "5e-324"],
  ["1e300", "1.0000000000000001e+300", "1e+300", "1e+300"],
  ["1/0", "inf", "inf", "inf"],
  ["-1/0", "-inf", "-inf", "-inf"],
  // Built at run time: Lua may fold a literal -0 into a constant 0 of the script.
  ["-tonumber('0')", "-0", "-0", "0"],
  ["2^53", "9007199254740992", "9007199254740992", "9007199254740992"],
  ["2^53+2", "9007199254740994", "9007199254740994", "9007199254740994"],
  ["2^62", "4.6116860184273879e+18", "4611686018427388000", "4611686018427387904"],
  ["-2^62", "-4.6116860184273879e+18", "-4611686018427388000", "-4611686018427387904"],
  ["2^62+1024", "4.6116860184273889e+18", "4611686018427389000", "4611686018427389000"],
  ["2^63", "9.2233720368547758e+18", "9223372036854776000", "9223372036854776000"],
];

const PROFILES: Array<[CompatProfile | undefined, NumberArgFormat]> = [
  [undefined, "shortest"],
  ["redis-6.2", "%.17g"],
  ["redis-7.0", "%.17g"],
  ["redis-7.2", "shortest"],
  ["redis-7.4", "shortest"],
  ["redis-8.0", "shortest"],
  ["valkey-8.0", "shortest"],
  ["valkey-9.0", "shortest"],
];

async function capturingEngine(profile?: CompatProfile, compat?: CompatOverrides) {
  const calls: string[][] = [];
  const handler = (args: Buffer[]): ReplyValue => {
    calls.push(args.map((arg) => arg.toString("latin1")));
    return null;
  };
  const module = await load({ profile, compat });
  const engine = module.create({ redisCall: handler, redisPcall: handler, log() {} });
  return { engine, calls };
}

type Capture = Awaited<ReturnType<typeof capturingEngine>>;

function assertFormat({ engine, calls }: Capture, format: NumberArgFormat): void {
  const column = FORMATS.indexOf(format);
  for (const fn of ["call", "pcall"]) {
    for (const [lua, ...expected] of NUMBERS) {
      calls.length = 0;
      engine.eval(`redis.${fn}('SET', 'k', ${lua})`);
      assert.deepEqual(calls, [["SET", "k", expected[column]]], `redis.${fn} ${lua}`);
    }
    // The sign of 0/0 depends on the CPU; negating it gives the other one.
    calls.length = 0;
    engine.eval(`local nan = 0/0 redis.${fn}('SET', nan, -nan)`);
    assert.deepEqual(calls[0].slice(1).sort(), ["-nan", "nan"], `redis.${fn} NaN`);
  }
}

for (const [profile, format] of PROFILES) {
  test(`number arguments: ${profile ?? "no profile"} uses ${format}`, async () => {
    const capture = await capturingEngine(profile);
    assertFormat(capture, format);
    capture.engine.reset();
    assertFormat(capture, format);
  });

  test(`number arguments: compat.numberArgFormat overrides ${profile ?? "no profile"}`, async () => {
    for (const override of FORMATS) {
      assertFormat(await capturingEngine(profile, { numberArgFormat: override }), override);
    }
    // Not set, or another key set: the profile's format stays.
    assertFormat(await capturingEngine(profile, { numberArgFormat: undefined }), format);
    assertFormat(await capturingEngine(profile, { os: true }), format);
  });
}

test("number arguments: the format leaves strings, tostring and the value alone", async () => {
  for (const numberArgFormat of FORMATS) {
    const { engine, calls } = await capturingEngine(undefined, { numberArgFormat });
    const type = engine.eval("local n = 0.1 redis.call('SET', '0.10', tostring(n), n .. '') return type(n)");
    assert.equal(String(type), "number", numberArgFormat);
    assert.deepEqual(calls, [["SET", "0.10", "0.1", "0.1"]], numberArgFormat);
  }
});

test("number arguments: an unknown format is rejected", async () => {
  for (const value of ["%.14g", "", "toString", null, 17]) {
    await assert.rejects(
      load({ compat: { numberArgFormat: value as NumberArgFormat } }),
      {
        name: "RangeError",
        message: `compat.numberArgFormat must be one of "%.17g", "shortest-no-int", "shortest", got ${String(value)}`,
      },
    );
  }
});
