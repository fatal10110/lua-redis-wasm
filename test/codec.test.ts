/**
 * Unit tests for codec.ts - Binary encoding/decoding for the Redis Lua WASM ABI.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  ensureBuffer,
  encodeReplyValue,
  decodeReply,
  encodeArgArray,
  encodeRedisProps,
  decodePropArgs
} from "../src/codec.js";
import type { RedisPropHandler, RedisProps, ReplyValue } from "../src/types.js";

// -----------------------------------------------------------------------------
// ensureBuffer tests
// -----------------------------------------------------------------------------

test("ensureBuffer: accepts Buffer", () => {
  const buf = Buffer.from([1, 2, 3]);
  const result = ensureBuffer(buf, "test");
  assert.ok(Buffer.isBuffer(result));
  assert.deepEqual(result, buf);
});

test("ensureBuffer: accepts Uint8Array", () => {
  const arr = new Uint8Array([4, 5, 6]);
  const result = ensureBuffer(arr, "test");
  assert.ok(Buffer.isBuffer(result));
  assert.deepEqual([...result], [4, 5, 6]);
});

test("ensureBuffer: accepts string", () => {
  const result = ensureBuffer("hello", "test");
  assert.ok(Buffer.isBuffer(result));
  assert.equal(result.toString("utf8"), "hello");
});

test("ensureBuffer: accepts string with unicode", () => {
  const result = ensureBuffer("héllo 世界", "test");
  assert.ok(Buffer.isBuffer(result));
  assert.equal(result.toString("utf8"), "héllo 世界");
});

test("ensureBuffer: throws on number", () => {
  assert.throws(
    () => ensureBuffer(123, "test"),
    { message: "test must be a Buffer, Uint8Array, or string" }
  );
});

test("ensureBuffer: throws on object", () => {
  assert.throws(
    () => ensureBuffer({ foo: "bar" }, "test"),
    { message: "test must be a Buffer, Uint8Array, or string" }
  );
});

test("ensureBuffer: throws on null", () => {
  assert.throws(
    () => ensureBuffer(null, "test"),
    { message: "test must be a Buffer, Uint8Array, or string" }
  );
});

// -----------------------------------------------------------------------------
// encodeReplyValue tests
// -----------------------------------------------------------------------------

test("encodeReplyValue: null", () => {
  const encoded = encodeReplyValue(null);
  assert.equal(encoded[0], 0x00); // REPLY_NULL
  assert.equal(encoded.length, 5);
});

test("encodeReplyValue: undefined treated as null", () => {
  const encoded = encodeReplyValue(undefined as unknown as null);
  assert.equal(encoded[0], 0x00); // REPLY_NULL
});

test("encodeReplyValue: positive integer", () => {
  const encoded = encodeReplyValue(42);
  assert.equal(encoded[0], 0x01); // REPLY_INT
  assert.equal(encoded.readUInt32LE(1), 8); // int64 length
  assert.equal(encoded.readBigInt64LE(5), 42n);
});

test("encodeReplyValue: negative integer", () => {
  const encoded = encodeReplyValue(-100);
  assert.equal(encoded[0], 0x01); // REPLY_INT
  assert.equal(encoded.readBigInt64LE(5), -100n);
});

test("encodeReplyValue: bigint", () => {
  const big = BigInt("9223372036854775807"); // Max int64
  const encoded = encodeReplyValue(big);
  assert.equal(encoded[0], 0x01); // REPLY_INT
  assert.equal(encoded.readBigInt64LE(5), big);
});

test("encodeReplyValue: bigint negative", () => {
  const big = BigInt("-9223372036854775808"); // Min int64
  const encoded = encodeReplyValue(big);
  assert.equal(encoded[0], 0x01); // REPLY_INT
  assert.equal(encoded.readBigInt64LE(5), big);
});

test("encodeReplyValue: Buffer (bulk string)", () => {
  const buf = Buffer.from("hello");
  const encoded = encodeReplyValue(buf);
  assert.equal(encoded[0], 0x02); // REPLY_BULK
  assert.equal(encoded.readUInt32LE(1), 5); // length
  assert.equal(encoded.subarray(5).toString("utf8"), "hello");
});

test("encodeReplyValue: Buffer with null bytes", () => {
  const buf = Buffer.from([0x00, 0x01, 0x00, 0x02]);
  const encoded = encodeReplyValue(buf);
  assert.equal(encoded[0], 0x02); // REPLY_BULK
  assert.equal(encoded.readUInt32LE(1), 4);
  assert.deepEqual([...encoded.subarray(5)], [0x00, 0x01, 0x00, 0x02]);
});

test("encodeReplyValue: empty Buffer", () => {
  const buf = Buffer.alloc(0);
  const encoded = encodeReplyValue(buf);
  assert.equal(encoded[0], 0x02); // REPLY_BULK
  assert.equal(encoded.readUInt32LE(1), 0);
  assert.equal(encoded.length, 5);
});

test("encodeReplyValue: status reply (ok)", () => {
  const encoded = encodeReplyValue({ ok: Buffer.from("PONG") });
  assert.equal(encoded[0], 0x04); // REPLY_STATUS
  assert.equal(encoded.readUInt32LE(1), 4);
  assert.equal(encoded.subarray(5).toString("utf8"), "PONG");
});

test("encodeReplyValue: error reply (err)", () => {
  const encoded = encodeReplyValue({ err: Buffer.from("ERR unknown") });
  assert.equal(encoded[0], 0x05); // REPLY_ERROR
  assert.equal(encoded.readUInt32LE(1), 11);
  assert.equal(encoded.subarray(5).toString("utf8"), "ERR unknown");
});

test("encodeReplyValue: error reply prepends code", () => {
  const encoded = encodeReplyValue({
    err: Buffer.from("Operation against a key holding the wrong kind of value"),
    code: Buffer.from("WRONGTYPE"),
  });
  assert.equal(encoded[0], 0x05); // REPLY_ERROR
  assert.equal(
    encoded.subarray(5).toString("utf8"),
    "WRONGTYPE Operation against a key holding the wrong kind of value",
  );
});

test("encodeReplyValue: empty array", () => {
  const encoded = encodeReplyValue([]);
  assert.equal(encoded[0], 0x03); // REPLY_ARRAY
  assert.equal(encoded.readUInt32LE(1), 0); // count
  assert.equal(encoded.length, 5);
});

test("encodeReplyValue: array with integers", () => {
  const encoded = encodeReplyValue([1, 2, 3]);
  assert.equal(encoded[0], 0x03); // REPLY_ARRAY
  assert.equal(encoded.readUInt32LE(1), 3); // count
});

test("encodeReplyValue: nested array", () => {
  const encoded = encodeReplyValue([[1, 2], [3, 4]]);
  assert.equal(encoded[0], 0x03); // REPLY_ARRAY
  assert.equal(encoded.readUInt32LE(1), 2); // outer count
});

test("encodeReplyValue: mixed array", () => {
  const value = [
    1,
    Buffer.from("hello"),
    null,
    { ok: Buffer.from("OK") },
    [1, 2]
  ];
  const encoded = encodeReplyValue(value);
  assert.equal(encoded[0], 0x03); // REPLY_ARRAY
  assert.equal(encoded.readUInt32LE(1), 5); // count
});

test("encodeReplyValue/decodeReply: RESP3 values roundtrip", () => {
  const value: ReplyValue = [
    true,
    false,
    { double: 3.5 },
    { big_number: Buffer.from("123456789012345678901234567890") },
    { verbatim_string: { format: Buffer.from("txt"), string: Buffer.from("hello") } },
    { map: [[Buffer.from("a"), 1], [Buffer.from("b"), Buffer.from("two")]] },
    { set: [Buffer.from("a"), Buffer.from("b")] },
  ];

  const { value: decoded } = decodeReply(encodeReplyValue(value));
  assert.deepEqual(decoded, value);
});

// -----------------------------------------------------------------------------
// decodeReply tests
// -----------------------------------------------------------------------------

test("decodeReply: null", () => {
  const buf = Buffer.from([0x00, 0, 0, 0, 0]);
  const { value, offset } = decodeReply(buf);
  assert.equal(value, null);
  assert.equal(offset, 5);
});

test("decodeReply: a script error's 6.2 handler flag (0x08) keeps its line and message", () => {
  // [0x06][length u32][line u32][flags u8][message]
  const message = Buffer.from("err_handler_def:9: x\0\xff", "latin1");
  const buf = Buffer.concat([Buffer.from([0x06, 5 + message.length, 0, 0, 0, 9, 0, 0, 0, 0x08]), message]);
  const { value, offset } = decodeReply(buf);
  assert.deepEqual(value, { err: message, code: Buffer.from("ERR"), line: 9, flags: 0x08 });
  assert.equal(offset, buf.length);
});

test("decodeReply: positive integer", () => {
  const buf = Buffer.alloc(13);
  buf[0] = 0x01; // REPLY_INT
  buf.writeUInt32LE(8, 1);
  buf.writeBigInt64LE(42n, 5);
  const { value, offset } = decodeReply(buf);
  assert.equal(value, 42);
  assert.equal(offset, 13);
});

test("decodeReply: large integer returns bigint", () => {
  const buf = Buffer.alloc(13);
  buf[0] = 0x01; // REPLY_INT
  buf.writeUInt32LE(8, 1);
  buf.writeBigInt64LE(BigInt("9223372036854775807"), 5);
  const { value } = decodeReply(buf);
  assert.equal(typeof value, "bigint");
  assert.equal(value, BigInt("9223372036854775807"));
});

test("decodeReply: small negative integer returns number", () => {
  const buf = Buffer.alloc(13);
  buf[0] = 0x01;
  buf.writeUInt32LE(8, 1);
  buf.writeBigInt64LE(-100n, 5);
  const { value } = decodeReply(buf);
  assert.equal(typeof value, "number");
  assert.equal(value, -100);
});

test("decodeReply: bulk string", () => {
  const content = Buffer.from("hello");
  const buf = Buffer.alloc(5 + content.length);
  buf[0] = 0x02; // REPLY_BULK
  buf.writeUInt32LE(content.length, 1);
  content.copy(buf, 5);
  const { value } = decodeReply(buf);
  assert.ok(Buffer.isBuffer(value));
  assert.equal((value as Buffer).toString("utf8"), "hello");
});

test("decodeReply: bulk string with null bytes", () => {
  const content = Buffer.from([0x00, 0x01, 0x00]);
  const buf = Buffer.alloc(5 + content.length);
  buf[0] = 0x02;
  buf.writeUInt32LE(content.length, 1);
  content.copy(buf, 5);
  const { value } = decodeReply(buf);
  assert.ok(Buffer.isBuffer(value));
  assert.deepEqual([...(value as Buffer)], [0x00, 0x01, 0x00]);
});

test("decodeReply: status reply", () => {
  const content = Buffer.from("OK");
  const buf = Buffer.alloc(5 + content.length);
  buf[0] = 0x04; // REPLY_STATUS
  buf.writeUInt32LE(content.length, 1);
  content.copy(buf, 5);
  const { value } = decodeReply(buf);
  assert.ok(value && typeof value === "object" && "ok" in value);
  assert.equal((value as { ok: Buffer }).ok.toString("utf8"), "OK");
});

test("decodeReply: error reply splits leading code", () => {
  const content = Buffer.from("ERR boom");
  const buf = Buffer.alloc(5 + content.length);
  buf[0] = 0x05; // REPLY_ERROR
  buf.writeUInt32LE(content.length, 1);
  content.copy(buf, 5);
  const { value } = decodeReply(buf);
  assert.ok(value && typeof value === "object" && "err" in value);
  assert.equal((value as { err: Buffer }).err.toString("utf8"), "boom");
  assert.equal((value as { code?: Buffer }).code?.toString("utf8"), "ERR");
});

test("decodeReply: error reply without a code is left whole", () => {
  const content = Buffer.from("lowercase message");
  const buf = Buffer.alloc(5 + content.length);
  buf[0] = 0x05; // REPLY_ERROR
  buf.writeUInt32LE(content.length, 1);
  content.copy(buf, 5);
  const { value } = decodeReply(buf);
  assert.ok(value && typeof value === "object" && "err" in value);
  assert.equal((value as { err: Buffer }).err.toString("utf8"), "lowercase message");
  assert.equal((value as { code?: Buffer }).code, undefined);
});

test("decodeReply: empty array", () => {
  const buf = Buffer.from([0x03, 0, 0, 0, 0]);
  const { value } = decodeReply(buf);
  assert.ok(Array.isArray(value));
  assert.equal((value as unknown[]).length, 0);
});

test("decodeReply: array with integers", () => {
  // Encode [1, 2, 3] manually
  const items = [1, 2, 3].map((n) => {
    const item = Buffer.alloc(13);
    item[0] = 0x01;
    item.writeUInt32LE(8, 1);
    item.writeBigInt64LE(BigInt(n), 5);
    return item;
  });
  const header = Buffer.alloc(5);
  header[0] = 0x03;
  header.writeUInt32LE(3, 1);
  const buf = Buffer.concat([header, ...items]);
  const { value } = decodeReply(buf);
  assert.ok(Array.isArray(value));
  assert.deepEqual(value, [1, 2, 3]);
});

test("decodeReply: throws on truncated buffer", () => {
  const buf = Buffer.from([0x01]); // Too short
  assert.throws(() => decodeReply(buf), { message: "ERR reply decoding failed" });
});

test("decodeReply: throws on truncated big number payload", () => {
  // REPLY_BIG_NUMBER (0x0b) claims 4 bytes but only 2 follow.
  const buf = Buffer.from([0x0b, 4, 0, 0, 0, 0x31, 0x32]);
  assert.throws(() => decodeReply(buf), { message: "ERR reply decoding failed" });
});

test("decodeReply: throws on a truncated bulk, status or error payload, nested too", () => {
  const replies: ReplyValue[] = [
    Buffer.from("hello world"),
    { ok: Buffer.from("OK") },
    { err: Buffer.from("boom"), code: Buffer.from("ERR") },
  ];
  for (const reply of replies) {
    for (const value of [reply, [1, reply], { map: [[1, reply]] } as ReplyValue]) {
      const encoded = encodeReplyValue(value);
      assert.deepEqual(decodeReply(encoded).value, value);
      for (let end = 0; end < encoded.length; end += 1) {
        assert.throws(
          () => decodeReply(encoded.subarray(0, end)),
          { message: "ERR reply decoding failed" },
          `${end} of ${encoded.length} bytes`,
        );
      }
    }
  }
});

test("encodeReplyValue: accepts every int64, rejects other numbers", () => {
  const max = 2n ** 63n - 1n;
  for (const value of [0, -5, Number.MAX_SAFE_INTEGER, max, -max - 1n]) {
    assert.equal(decodeReply(encodeReplyValue(value)).value, value);
  }
  assert.equal(decodeReply(encodeReplyValue(-(2 ** 63))).value, -max - 1n);

  for (const value of [1.5, NaN, Infinity, -Infinity, 1e300, 2 ** 63, max + 1n, -max - 2n]) {
    assert.throws(
      () => encodeReplyValue([value]),
      {
        name: "RangeError",
        message:
          "number reply must be an integer in the signed 64-bit range; return any other number as a Buffer or { double }",
      },
      String(value),
    );
  }
});

test("decodeReply: throws on unknown type", () => {
  const buf = Buffer.from([0xff, 0, 0, 0, 0]);
  assert.throws(() => decodeReply(buf), { message: "ERR unknown reply type" });
});

test("decodeReply: roundtrip - complex value", () => {
  const original = [
    1,
    Buffer.from("test"),
    null,
    { ok: Buffer.from("OK") },
    { err: Buffer.from("ERR") },
    [10, 20, 30]
  ];
  const encoded = encodeReplyValue(original);
  const { value } = decodeReply(encoded);

  assert.ok(Array.isArray(value));
  const arr = value as unknown[];
  assert.equal(arr[0], 1);
  assert.ok(Buffer.isBuffer(arr[1]));
  assert.equal((arr[1] as Buffer).toString(), "test");
  assert.equal(arr[2], null);
  assert.deepEqual((arr[3] as { ok: Buffer }).ok.toString(), "OK");
  assert.deepEqual((arr[4] as { err: Buffer }).err.toString(), "ERR");
  assert.deepEqual(arr[5], [10, 20, 30]);
});

// -----------------------------------------------------------------------------
// encodeArgArray tests
// -----------------------------------------------------------------------------

test("encodeArgArray: empty array", () => {
  const encoded = encodeArgArray([]);
  assert.equal(encoded.readUInt32LE(0), 0); // count
  assert.equal(encoded.length, 4);
});

test("encodeArgArray: single Buffer", () => {
  const encoded = encodeArgArray([Buffer.from("hello")]);
  assert.equal(encoded.readUInt32LE(0), 1); // count
  assert.equal(encoded.readUInt32LE(4), 5); // length of "hello"
  assert.equal(encoded.subarray(8).toString("utf8"), "hello");
});

test("encodeArgArray: multiple Buffers", () => {
  const encoded = encodeArgArray([
    Buffer.from("GET"),
    Buffer.from("key:1"),
  ]);
  assert.equal(encoded.readUInt32LE(0), 2); // count
});

test("encodeArgArray: accepts strings", () => {
  const encoded = encodeArgArray(["GET", "key"]);
  assert.equal(encoded.readUInt32LE(0), 2);
});

test("encodeArgArray: accepts Uint8Array", () => {
  const encoded = encodeArgArray([new Uint8Array([1, 2, 3])]);
  assert.equal(encoded.readUInt32LE(0), 1);
  assert.equal(encoded.readUInt32LE(4), 3);
});

test("encodeArgArray: binary-safe with null bytes", () => {
  const arg = Buffer.from([0x00, 0x01, 0x00]);
  const encoded = encodeArgArray([arg]);
  assert.equal(encoded.readUInt32LE(0), 1);
  assert.equal(encoded.readUInt32LE(4), 3);
  assert.deepEqual([...encoded.subarray(8)], [0x00, 0x01, 0x00]);
});

// -----------------------------------------------------------------------------
// encodeRedisProps tests
// -----------------------------------------------------------------------------

test("encodeRedisProps: encodes empty/undefined as a zero-count blob", () => {
  const a = encodeRedisProps(undefined);
  const b = encodeRedisProps({});
  assert.equal(a.length, 4);
  assert.equal(a.readUInt32LE(0), 0);
  assert.deepEqual([...a], [...b]);
});

test("encodeRedisProps: encodes a string field", () => {
  const buf = encodeRedisProps({ REDIS_VERSION: { value: "7.4.0" } });
  assert.equal(buf.readUInt32LE(0), 1); // count
  let off = 4;
  assert.equal(buf.readUInt32LE(off), 13); // name len ("REDIS_VERSION")
  off += 4;
  assert.equal(buf.subarray(off, off + 13).toString(), "REDIS_VERSION");
  off += 13;
  assert.equal(buf[off++], 0); // kind = field
  assert.equal(buf[off++], 3); // vtype = string
  assert.equal(buf.readUInt32LE(off), 5); // value len
  off += 4;
  assert.equal(buf.subarray(off, off + 5).toString(), "7.4.0");
});

test("encodeRedisProps: encodes a number field as f64 le", () => {
  const buf = encodeRedisProps({ N: { value: 0x070400 } });
  // count(4) + nameLen(4) + "N"(1) + kind(1) + vtype(1) + f64(8)
  assert.equal(buf.length, 4 + 4 + 1 + 1 + 1 + 8);
  const vstart = 4 + 4 + 1 + 1 + 1;
  assert.equal(buf[4 + 4 + 1], 0); // kind field
  assert.equal(buf[4 + 4 + 1 + 1], 2); // vtype number
  assert.equal(buf.readDoubleLE(vstart), 0x070400);
});

test("encodeRedisProps: encodes a boolean field", () => {
  const buf = encodeRedisProps({ T: { value: true } });
  const k = 4 + 4 + 1;
  assert.equal(buf[k], 0); // kind field
  assert.equal(buf[k + 1], 1); // vtype bool
  assert.equal(buf[k + 2], 1); // true
});

test("encodeRedisProps: encodes a stub returning a constant", () => {
  const buf = encodeRedisProps({ replicate_commands: { returns: true } });
  const k = 4 + 4 + "replicate_commands".length;
  assert.equal(buf[k], 1); // kind stub
  assert.equal(buf[k + 1], 1); // vtype bool
  assert.equal(buf[k + 2], 1); // true
});

test("encodeRedisProps: encodes a noop stub (returns null) with vtype none and no payload", () => {
  const buf = encodeRedisProps({ set_repl: { returns: null } });
  const k = 4 + 4 + "set_repl".length;
  assert.equal(buf[k], 1); // kind stub
  assert.equal(buf[k + 1], 0); // vtype none
  assert.equal(buf.length, k + 2); // no payload after vtype
});

test("encodeRedisProps: throws when an entry has neither value nor returns", () => {
  assert.throws(() => encodeRedisProps({ X: {} as never }), TypeError);
});

test("encodeRedisProps: throws when an entry has both value and returns", () => {
  assert.throws(
    () => encodeRedisProps({ X: { value: 1, returns: 2 } as never }),
    TypeError,
  );
});

test("encodeRedisProps: encodes a host function as its id and collects it, bound to its prop", () => {
  const functions: RedisPropHandler[] = [];
  const prop = {
    value2: 7,
    call(): number {
      return this.value2;
    },
  };
  const buf = encodeRedisProps({ a: { call: () => 1 }, bb: prop }, functions);
  assert.deepEqual(
    [...buf],
    [
      ...[2, 0, 0, 0],
      ...[1, 0, 0, 0, 0x61, 1, 4, 0, 0, 0, 0], // kind stub, vtype host function, id 0
      ...[2, 0, 0, 0, 0x62, 0x62, 1, 4, 1, 0, 0, 0], // id 1
    ],
  );
  const ctx = { source: Buffer.alloc(0), line: 0 };
  assert.deepEqual(functions.map((fn) => fn([], ctx)), [1, 7]);
});

test("encodeRedisProps: throws when call is not a function or not alone", () => {
  assert.throws(() => encodeRedisProps({ X: { call: 1 } as never }), TypeError);
  assert.throws(
    () => encodeRedisProps({ X: { call: () => 1, returns: 2 } as never }),
    TypeError,
  );
});

test("decodePropArgs: decodes each value type", () => {
  const number = Buffer.alloc(8);
  number.writeDoubleLE(1.5, 0);
  const encoded = Buffer.concat([
    Buffer.from([5, 0, 0, 0]),
    Buffer.from([0]),
    Buffer.from([1, 1]),
    Buffer.from([2]),
    number,
    Buffer.from([3, 2, 0, 0, 0, 0x00, 0xff]),
    Buffer.from([5, 5, 0, 0, 0]),
    Buffer.from("table"),
  ]);
  assert.deepEqual(decodePropArgs(encoded), [
    null,
    true,
    1.5,
    Buffer.from([0x00, 0xff]),
    { type: "table" },
  ]);
});

test("decodePropArgs: throws on truncated input and on an unknown type", () => {
  assert.throws(() => decodePropArgs(Buffer.from([1, 0, 0, 0])), RangeError);
  assert.throws(() => decodePropArgs(Buffer.from([1, 0, 0, 0, 3, 9, 0, 0, 0, 1])), /truncated/);
  assert.throws(() => decodePropArgs(Buffer.from([1, 0, 0, 0, 4])), /Unknown/);
});
