/**
 * @fileoverview Building blocks of the WASM host imports: the guards that keep
 * JS exceptions out of WASM frames, the redisProps import, the call context
 * and the swappable handlers. `load()` in engine.ts builds the import table.
 *
 * @module host-imports
 */

import type { ReplyValue, RedisCallContext, RedisPropArg } from "./types.js";
import { failureErrorReply } from "./codec.js";
import type { WasmExports } from "./loader.js";
import {
  readBytes,
  allocAndWrite,
  encodeReplyToPtrLen,
  writePtrLen,
  computeSha1Hex,
  WasmFault,
  type PtrLen,
} from "./helpers.js";

/**
 * Builds the `host_redis_props` handler. The import takes only the struct-return
 * pointer and writes the encoded redisProps blob's PtrLen there. A `count == 0`
 * blob (length 4) is treated as "no props" and yields a zero PtrLen so C skips
 * application.
 *
 * @internal exported for testing.
 */
export function makePropsHandler(
  exports: WasmExports,
  blob: Buffer,
): (retPtr: number) => void {
  const empty = blob.length <= 4; // only the u32 count, zero entries
  return (retPtr: number): void => {
    const ptrLen = empty
      ? NULL_PTR_LEN
      : { ptr: allocAndWrite(exports, blob), len: blob.length };
    writePtrLen(exports.HEAPU8, retPtr, ptrLen);
  };
}

// =============================================================================
// Host import guards
// =============================================================================
//
// A JS exception must never unwind out of a host import: it would tear through
// the WASM frames of the running lua_pcall, skipping every C cleanup and leaving
// the Lua VM corrupted. Each import therefore catches everything and reports the
// failure through its return value, which C turns into an ordinary Lua error.
// The one exception is a WasmFault (a throwing `_alloc`): the module is already
// untrusted, so it propagates and the running eval marks the engine unusable.

/** Rethrows a WasmFault; every other error is for the caller to report. */
function rethrowFault(err: unknown): void {
  if (err instanceof WasmFault) {
    throw err;
  }
}

/** The empty result of an import: no value, or nothing to report. */
export const NULL_PTR_LEN: PtrLen = { ptr: 0, len: 0 };

/** The message of a thrown value, without letting a hostile value throw again. */
function errorMessage(err: unknown): string {
  try {
    return err instanceof Error ? String(err.message) : String(err);
  } catch {
    return "host callback threw";
  }
}

/**
 * Completes a redis.call/redis.pcall import by writing the encoded reply to
 * `retPtr`. A throw anywhere (argument decoding, the host handler, encoding a
 * malformed ReplyValue, heap exhaustion) becomes an error reply carrying the
 * exception message, which C raises (call) or returns as an error table
 * (pcall). A thrown exception is a host failure, not a reply the host built,
 * so it gets the generic `ERR` code when its message has none (a returned
 * `{ err }` is passed on as is). If even that cannot be allocated, the zero
 * PtrLen makes C raise "empty reply from host" (code ERR).
 */
export function writeReplyImport(
  exports: WasmExports,
  retPtr: number,
  produce: () => ReplyValue,
): void {
  let out: PtrLen;
  try {
    out = encodeReplyToPtrLen(exports, produce());
  } catch (err) {
    rethrowFault(err);
    try {
      out = encodeReplyToPtrLen(
        exports,
        failureErrorReply(Buffer.from(errorMessage(err), "utf8")),
      );
    } catch (fallbackErr) {
      rethrowFault(fallbackErr);
      out = NULL_PTR_LEN;
    }
  }
  writePtrLen(exports.HEAPU8, retPtr, out);
}

/**
 * Completes the import behind the `{ call }` members of redisProps: the encoded
 * reply, or a zero PtrLen when the function returned `undefined` (no Lua value).
 * Any throw becomes an error reply with the bare exception message; C raises it
 * in the profile's error model, which decides whether it gets the `ERR` code. If
 * no reply can be allocated, `{0, 1}` makes C raise "host callback failed".
 */
export function writePropImport(
  exports: WasmExports,
  retPtr: number,
  produce: () => ReplyValue | void,
): void {
  let out: PtrLen;
  try {
    const value = produce();
    out = value === undefined ? NULL_PTR_LEN : encodeReplyToPtrLen(exports, value);
  } catch (err) {
    rethrowFault(err);
    try {
      out = encodeReplyToPtrLen(exports, {
        err: Buffer.from(errorMessage(err), "utf8"),
      });
    } catch (fallbackErr) {
      rethrowFault(fallbackErr);
      out = { ptr: 0, len: 1 };
    }
  }
  writePtrLen(exports.HEAPU8, retPtr, out);
}

/**
 * Completes a void host import (redis.log, redis.setresp): a zero PtrLen on
 * success; on failure `len != 0` with `ptr` holding the exception message (or 0
 * when it could not be allocated), which C raises as a Lua error (see abi.h),
 * or ignores for the setresp(2) call at the start of an eval.
 */
export function writeStatusImport(
  exports: WasmExports,
  retPtr: number,
  run: () => void,
): void {
  let out = NULL_PTR_LEN;
  try {
    run();
  } catch (err) {
    rethrowFault(err);
    out = { ptr: 0, len: 1 };
    try {
      const message = Buffer.from(errorMessage(err), "utf8");
      if (message.length > 0) {
        out = { ptr: allocAndWrite(exports, message), len: message.length };
      }
    } catch (fallbackErr) {
      // Keep the message-less failure; C substitutes a generic one.
      rethrowFault(fallbackErr);
    }
  }
  writePtrLen(exports.HEAPU8, retPtr, out);
}

/**
 * Completes the redis.sha1hex import. On failure (heap exhaustion) the zero
 * PtrLen makes C raise "sha1hex failed" (code ERR).
 */
export function writeSha1Import(
  exports: WasmExports,
  retPtr: number,
  ptr: number,
  len: number,
): void {
  let out = NULL_PTR_LEN;
  try {
    const digest = computeSha1Hex(readBytes(exports.HEAPU8, ptr, len));
    out = { ptr: allocAndWrite(exports, digest), len: digest.length };
  } catch (err) {
    rethrowFault(err);
    // Otherwise report the zero PtrLen.
  }
  writePtrLen(exports.HEAPU8, retPtr, out);
}

/**
 * Runs a host handler with the RedisCallContext of the Lua call being
 * dispatched. `handler` names it in the error of a late `ctx.source` read.
 */
export function withCallContext<T>(
  exports: WasmExports,
  handler: string,
  run: (ctx: RedisCallContext) => T,
): T {
  // source is copied lazily: for loadstring code it is the whole chunk, and
  // most handlers never read it. The pointer is only valid during the
  // handler, so a first read after it returns throws instead of reading
  // memory the chunk may no longer own.
  const sourcePtr = exports._current_call_source?.() ?? 0;
  let source: Buffer | undefined;
  let done = false;
  const ctx: RedisCallContext = {
    line: exports._current_call_line?.() ?? 0,
    get source() {
      if (source === undefined && done) {
        throw new Error(`ctx.source read after the ${handler} handler returned`);
      }
      const heap = exports.HEAPU8;
      return (source ??= sourcePtr
        ? readBytes(heap, sourcePtr, heap.indexOf(0, sourcePtr) - sourcePtr)
        : Buffer.alloc(0));
    },
  };
  try {
    return run(ctx);
  } finally {
    done = true;
  }
}

/**
 * Mutable handlers that can be swapped after WASM instantiation. The WASM
 * imports built in `load()` own the memory marshalling and exception
 * containment and delegate the host-facing work to these, which may throw.
 */
export type MutableHandlers = {
  log: (level: number, message: Buffer) => void;
  setresp: (version: number) => void;
  call: (args: Buffer[]) => ReplyValue;
  pcall: (args: Buffer[]) => ReplyValue;
  props: (retPtr: number) => void;
  /** Calls the redisProps host function with this id (see encodeRedisProps). */
  propCall: (id: number, args: RedisPropArg[]) => ReplyValue | void;
  /**
   * Set when the props import failed during `_init` / `_reset`; rethrown by
   * create() / reset().
   */
  propsFault?: { error: unknown };
};

/** Handlers with no host attached: before create() and after dispose(). */
export function idleHandlers(): Omit<MutableHandlers, "propsFault"> {
  return {
    log: () => {},
    setresp: () => {},
    call: () => null,
    pcall: () => null,
    props: () => {},
    propCall: () => {},
  };
}
