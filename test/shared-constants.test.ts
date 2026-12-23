/**
 * Constants that TypeScript and C each define by hand: compat bits, reply tags,
 * script error flags, script flags, redisProps kinds and value types, and the
 * ABI version (#122). The definitions are read from the sources, by name
 * prefix, so a constant that exists on one side only fails as well as one whose
 * values differ. The forms read are numeric macros and enum members in C, and
 * top-level `const NAME = <number>;` declarations in TypeScript: write a shared
 * constant in one of them, others (a TypeScript enum, a C `static const`) are
 * not seen. The error-code shape is a rule, not a constant, so its two
 * implementations are compared by what they do.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { load } from "../src/index.js";
import { failureErrorReply } from "../src/codec.js";
import { SUPPORTED_ABI_VERSION } from "../src/loader-core.js";

type Constants = Map<string, number>;

/** The text of every file in `dirs` with one of the `extensions`. */
function readSources(dirs: string[], extensions: string[]): string {
  return dirs
    .flatMap((dir) =>
      fs
        .readdirSync(path.resolve(process.cwd(), dir))
        .filter((file) => extensions.includes(path.extname(file)))
        .map((file) => fs.readFileSync(path.resolve(process.cwd(), dir, file), "utf8")),
    )
    .join("\n");
}

/** Removes C comments; a comment marker inside a literal is left alone. */
function stripCComments(source: string): string {
  return source.replace(
    /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (token) => (token.startsWith("/") ? " " : token),
  );
}

const C_SOURCE = stripCComments(readSources(["wasm/include", "wasm/src"], [".h", ".c"]));
const TS_SOURCE = readSources(["src"], [".ts"]);

/** Name prefixes of the constants that both sides define under the same names. */
const SHARED_PREFIXES = [
  "COMPAT_",
  "REPLY_",
  "SCRIPT_ERROR_",
  "ENGINE_ERROR_",
  "SCRIPT_FLAGS_",
  "PROP_KIND_",
  "PROP_VTYPE_",
];

/** TypeScript constants with a shared prefix that are tables, not wire values. */
const TS_ONLY = new Set([
  "COMPAT_PROFILES",
  "COMPAT_DEFAULT",
  "COMPAT_PROFILE_WORDING",
  "COMPAT_BOOLEAN_KEYS",
]);

/**
 * Adds a constant. A value that is no plain number is an error, not a constant
 * to leave out: skipping it would hide it from the comparison.
 */
function addConstant(constants: Constants, name: string, text: string): void {
  const literal = /^\(?(-?\d+|0x[\da-f]+)u?\)?$/i.exec(text.trim().replaceAll("_", ""));
  assert.ok(literal, `${name}: cannot read the value "${text.trim()}"; write it as a number`);
  const value = Number(literal[1]);
  assert.equal(constants.get(name) ?? value, value, `${name} is defined twice, with different values`);
  constants.set(name, value);
}

/** The numeric macros and enum members of a C source whose name has the prefix. */
function cConstants(source: string, prefix: string): Constants {
  const constants: Constants = new Map();
  // A function-like macro has "(" right after its name, so it does not match.
  const macros = new RegExp(`^[ \\t]*#[ \\t]*define[ \\t]+(${prefix}\\w*)(?=\\s)(.*)$`, "gm");
  for (const [, name, value] of source.matchAll(macros)) {
    // Text such as the ENGINE_ERROR_* kinds goes to the host as it is.
    if (!value.trim().startsWith('"')) {
      addConstant(constants, name, value);
    }
  }
  for (const [, body] of source.matchAll(/\benum\b[^{};]*\{([^}]*)\}/g)) {
    for (const member of body.split(",")) {
      const [name, value = ""] = member.split("=");
      assert.match(name, /^\s*\w*\s*$/, "cannot read an enum member");
      if (name.trim().startsWith(prefix)) {
        addConstant(constants, name.trim(), value);
      }
    }
  }
  return constants;
}

/** The top-level numeric constants of a TypeScript source whose name has the prefix. */
function tsConstants(source: string, prefix: string): Constants {
  const constants: Constants = new Map();
  const declarations = new RegExp(`^(?:export\\s+)?const\\s+(${prefix}\\w*)\\s*(?::[^=]+)?=([^;]*);`, "gm");
  for (const [, name, value] of source.matchAll(declarations)) {
    if (!TS_ONLY.has(name)) {
      addConstant(constants, name, value);
    }
  }
  return constants;
}

/** What differs between the two sides; empty when they define the same constants. */
function differences(c: Constants, ts: Constants): string[] {
  return [...new Set([...c.keys(), ...ts.keys()])]
    .filter((name) => c.get(name) !== ts.get(name))
    .map((name) => `${name}: C ${c.get(name) ?? "has none"}, TypeScript ${ts.get(name) ?? "has none"}`);
}

/** The one match of `pattern`'s first group in `source`. */
function matchOne(source: string, pattern: RegExp): string {
  const matches = [...source.matchAll(pattern)];
  assert.equal(matches.length, 1, `expected one match of ${String(pattern)}`);
  return matches[0][1];
}

/**
 * The entries of a table's text, as the groups of `entry`. Text that is no
 * entry, separator or comment is an error: it would hide a new entry.
 */
function tableEntries(table: string, entry: RegExp): string[][] {
  const text = stripCComments(table);
  const rest = text.replace(entry, "").replace(/[\s,]+/g, " ").trim();
  assert.equal(rest, "", "cannot read a table entry");
  return [...text.matchAll(entry)].map(([, ...groups]) => groups);
}

const C_FLAG_ENTRY = /\{\s*"([^"]*)"\s*,\s*(\w+)\s*\}/g;
const TS_FLAG_ENTRY = /\[\s*(\w+)\s*,\s*"([^"]*)"\s*\]/g;

for (const prefix of SHARED_PREFIXES) {
  test(`shared constants: ${prefix}* is the same in C and TypeScript`, () => {
    const c = cConstants(C_SOURCE, prefix);
    const ts = tsConstants(TS_SOURCE, prefix);
    assert.ok(c.size > 0, `no ${prefix}* constant found in C`);
    assert.deepEqual(differences(c, ts), []);
  });

  test(`shared constants: a ${prefix}* constant on one side only is a difference`, () => {
    const c = cConstants(C_SOURCE, prefix);
    const ts = tsConstants(TS_SOURCE, prefix);
    // Each side is compared with itself plus one constant.
    const added = `${prefix}ADDED`;
    assert.deepEqual(
      differences(cConstants(`${C_SOURCE}\n#define ${added} 0x7fu\n`, prefix), c),
      [`${added}: C 127, TypeScript has none`],
    );
    assert.deepEqual(
      differences(cConstants(`${C_SOURCE}\nenum { ${added} = 0x7f };\n`, prefix), c),
      [`${added}: C 127, TypeScript has none`],
    );
    assert.deepEqual(
      differences(ts, tsConstants(`${TS_SOURCE}\nconst ${added} = 0x7f;\n`, prefix)),
      [`${added}: C has none, TypeScript 127`],
    );
  });
}

test("shared constants: a different value is a difference, an unreadable one an error", () => {
  const c = cConstants("#define COMPAT_X 0x1u\n", "COMPAT_");
  assert.deepEqual(differences(c, tsConstants("const COMPAT_X = 0x1;", "COMPAT_")), []);
  assert.deepEqual(differences(c, tsConstants("const COMPAT_X = 0x2;", "COMPAT_")), [
    "COMPAT_X: C 1, TypeScript 2",
  ]);
  assert.throws(() => cConstants("#define COMPAT_X (1u << 3)\n", "COMPAT_"), /COMPAT_X: cannot read/);
  assert.throws(() => cConstants("enum { REPLY_X };", "REPLY_"), /REPLY_X: cannot read/);
  assert.throws(() => tsConstants("const COMPAT_X = 1 << 3;", "COMPAT_"), /COMPAT_X: cannot read/);
  assert.throws(() => cConstants("enum {\n#if 1\nREPLY_X = 1\n};", "REPLY_"), /cannot read an enum/);
});

test("shared constants: the spacing of a TypeScript declaration does not matter", () => {
  for (const source of [
    "const COMPAT_X=0x800;",
    "export const COMPAT_X:number=0x800;",
    "const  COMPAT_X : number  =  0x800 ;",
    "const COMPAT_X =\n  0x800;",
  ]) {
    assert.deepEqual([...tsConstants(source, "COMPAT_")], [["COMPAT_X", 0x800]], source);
  }
});

test("shared constants: a script flag entry that cannot be read is an error", () => {
  assert.deepEqual(tableEntries('\n  [0x01, "a"], // one\n  [ 2,"b" ],', TS_FLAG_ENTRY), [
    ["0x01", "a"],
    ["2", "b"],
  ]);
  assert.deepEqual(tableEntries('{"a", FLAG_A}, { "b",FLAG_B },', C_FLAG_ENTRY), [
    ["a", "FLAG_A"],
    ["b", "FLAG_B"],
  ]);
  for (const entry of ['[1 << 5, "new"]', "[0x20, 'new']", "...MORE_FLAGS"]) {
    assert.throws(() => tableEntries(`[0x01, "a"], ${entry},`, TS_FLAG_ENTRY), /cannot read a table/);
  }
  for (const entry of ['{"new", 1u << 5}', "{NEW_NAME, FLAG_NEW}"]) {
    assert.throws(() => tableEntries(`{"a", FLAG_A}, ${entry},`, C_FLAG_ENTRY), /cannot read a table/);
  }
});

test("shared constants: the script flags are the same in C and TypeScript", () => {
  const macros = cConstants(C_SOURCE, "SCRIPT_FLAG_");
  const cNames = matchOne(C_SOURCE, /\bflag_names\[\] = \{([\s\S]*?)\n\};/g);
  const cTable = tableEntries(cNames, C_FLAG_ENTRY);
  // Each macro has a name in C's table, so comparing the tables covers them all.
  assert.deepEqual(cTable.map(([, macro]) => macro).sort(), [...macros.keys()].sort());

  const tsNames = matchOne(TS_SOURCE, /^const SCRIPT_FLAGS\b[^=]*= \[([\s\S]*?)\n\];/gm);
  assert.deepEqual(
    tableEntries(tsNames, TS_FLAG_ENTRY).map(([bit, name]) => [name, Number(bit)]),
    cTable.map(([name, macro]) => [name, macros.get(macro)]),
  );
});

test("shared constants: SUPPORTED_ABI_VERSION is the version in abi.h", () => {
  const versions = cConstants(C_SOURCE, "REDIS_LUA_WASM_ABI_VERSION");
  assert.deepEqual([...versions], [["REDIS_LUA_WASM_ABI_VERSION", SUPPORTED_ABI_VERSION]]);
});

/** Failure messages, and whether each starts with an error code. */
const ERROR_CODE_SHAPES: Array<[message: string, hasCode: boolean]> = [
  ["ERR x", true],
  ["WRONGTYPE x", true],
  ["E x", true],
  ["A x", true],
  ["Z x", true],
  ["EA x", true],
  ["EZ x", true],
  ["E0 x", true],
  ["E9 x", true],
  ["E2BIG x", true],
  ["ERR  x", true],
  ["ERR ", true],
  // No space: the message is one word, whatever it looks like.
  ["ERR", false],
  ["E", false],
  ["x", false],
  // Nothing before the space.
  [" x", false],
  [" ERR x", false],
  // A first character other than A-Z, the neighbors of the range included.
  ["@RR x", false],
  ["[RR x", false],
  ["eRR x", false],
  ["1RR x", false],
  ["-ERR x", false],
  ["\u00c9RR x", false],
  // A later character other than A-Z and 0-9, the neighbors included.
  ["E@R x", false],
  ["E[R x", false],
  ["E/R x", false],
  ["E:R x", false],
  ["Err x", false],
  ["ERr x", false],
  ["ERR: x", false],
  ["MY_CODE x", false],
  ["MY-CODE x", false],
  ["ER\u00c9 x", false],
  ["ERR\tx y", false],
  ["ERR\0 x", false],
];

test("shared constants: C and TypeScript read the same messages as having an error code", async () => {
  let message = "";
  // A failed redis.log is raised by raise_host_message, which adds "ERR " when
  // has_error_code finds no code; pcall shows its result before TypeScript
  // splits anything.
  const engine = (await load({ profile: "redis-7.0" })).create({
    redisCall: () => null,
    redisPcall: () => null,
    log() {
      throw new Error(message);
    },
  });
  for (const [shape, hasCode] of ERROR_CODE_SHAPES) {
    message = shape;
    const label = JSON.stringify(shape);
    assert.deepEqual(
      engine.eval("return select(2, pcall(redis.log, redis.LOG_NOTICE, 'x'))"),
      Buffer.from(hasCode ? shape : `ERR ${shape}`),
      `has_error_code in C: ${label}`,
    );
    const space = shape.indexOf(" ");
    assert.deepEqual(
      failureErrorReply(Buffer.from(shape)),
      hasCode
        ? { code: Buffer.from(shape.slice(0, space)), err: Buffer.from(shape.slice(space + 1)) }
        : { code: Buffer.from("ERR"), err: Buffer.from(shape) },
      `isErrorCode in TypeScript: ${label}`,
    );
  }
});
