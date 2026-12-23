export { load, LuaWasmModule, LuaEngine, LuaWasmEngine } from "./engine.js";
export { WasmFault } from "./helpers.js";
export type {
  EngineOptions,
  EngineLimits,
  LoadOptions,
  ReplyValue,
  ReplyError,
  ReplyErrorMeta,
  RedisCallHandler,
  RedisCallContext,
  RedisHost,
  RedisLogHandler,
  StandaloneOptions,
  RedisProp,
  RedisProps,
  RedisPropArg,
  RedisPropHandler,
  CompatProfile,
  CompatOverrides,
  NumberArgFormat,
  ScriptFlag,
} from "./types.js";
import { encodeReplyValue, decodeReply, encodeArgArray } from "./codec.js";
import type { ReplyValue as ReplyValueType } from "./types.js";

export function encodeReply(value: ReplyValueType) {
  return encodeReplyValue(value);
}

export function decodeReplyBuffer(buffer: Buffer) {
  return decodeReply(buffer).value;
}

export function encodeArgs(args: Array<Buffer | Uint8Array | string>) {
  return encodeArgArray(args);
}
