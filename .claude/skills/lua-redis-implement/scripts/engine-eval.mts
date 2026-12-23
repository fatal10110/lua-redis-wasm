/**
 * Run one Lua script on this engine under every compat profile and print each
 * reply: the engine-side counterpart of real-redis.sh.
 *
 *   node --import tsx <this file> "error('ERR x', 0)"
 *   node --import tsx <this file> -c load "return +"     # compile() only
 *   node --import tsx <this file> -f script.lua
 *
 * Run it from the root of the checkout to test: it loads src/ and the built
 * WASM from the current directory, not from where this file is.
 * Standalone engine: redis.call and redis.pcall have no host here.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PROFILES = [
  undefined,
  "redis-6.2",
  "redis-7.0",
  "redis-7.2",
  "redis-7.4",
  "redis-8.0",
  "valkey-8.0",
  "valkey-9.0",
];

const args = process.argv.slice(2);
let mode = "eval";
if (args[0] === "-c") {
  mode = args[1];
  args.splice(0, 2);
}
const script = args[0] === "-f" ? readFileSync(args[1]) : args[0];
if (script === undefined || (mode !== "eval" && mode !== "load")) {
  console.error("usage: engine-eval.mts [-c eval|load] <script> | -f <file>");
  process.exit(2);
}

const loaded = await import(pathToFileURL(path.resolve("src/index.ts")).href);
const { LuaEngine } = loaded.LuaEngine ? loaded : loaded.default;

/** Buffers as latin1 strings, so every byte shows (NUL as \u0000). */
function show(value: unknown): unknown {
  if (Buffer.isBuffer(value)) return value.toString("latin1");
  if (typeof value === "bigint") return `${value}n`;
  if (value instanceof Map)
    return { map: [...value].map(([k, v]) => [show(k), show(v)]) };
  if (value instanceof Set) return { set: [...value].map(show) };
  if (Array.isArray(value)) return value.map(show);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, show(v)]));
  }
  return value;
}

// One write at the end, so `| head` cannot break the pipe halfway.
const lines: string[] = [];
for (const profile of PROFILES) {
  const engine = await LuaEngine.createStandalone({ profile });
  const reply = mode === "load" ? engine.compile(script) : engine.eval(script);
  lines.push(`== ${profile ?? "(no profile)"}`, JSON.stringify(show(reply)));
  engine.dispose();
}
console.log(lines.join("\n"));
