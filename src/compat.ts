/**
 * @fileoverview Compat profiles: the flags of each Redis/Valkey version, their
 * validation, and their resolution to the bitmask the WASM runtime takes.
 *
 * @module compat
 */

import type {
  CompatProfile,
  CompatOverrides,
  NumberArgFormat,
} from "./types.js";

// Compatibility flag bits — must match the COMPAT_* macros in wasm/src/runtime.c
// (checked by test/shared-constants.test.ts).
const COMPAT_PRINT = 0x1;
const COMPAT_OS = 0x2;
const COMPAT_SERVER_ALIAS = 0x4;
const COMPAT_RESEED_RANDOM = 0x8;
const COMPAT_TABLE_ERRORS = 0x10;
const COMPAT_LOG_DEBUG_LEVEL = 0x20;
const COMPAT_VALKEY_WORDING = 0x40;
const COMPAT_SHEBANG = 0x80;
const COMPAT_VALKEY9_SHEBANG = 0x100;
const COMPAT_NUMBER_ARG_17G = 0x200;
const COMPAT_NUMBER_ARG_NO_INT = 0x400;

/** The bits of each `compat.numberArgFormat` value. */
const NUMBER_ARG_FORMAT_BITS: Record<NumberArgFormat, number> = {
  "%.17g": COMPAT_NUMBER_ARG_17G,
  "shortest-no-int": COMPAT_NUMBER_ARG_NO_INT,
  shortest: 0,
};

/**
 * Profile presets -> the Lua behavior flags. Mirrors the
 * Redis/Valkey version matrix (see redis-version-lua-behavior-matrix).
 */
// One row per profile, so that the columns can be compared.
// prettier-ignore
export const COMPAT_PROFILES: Record<CompatProfile, Required<CompatOverrides>> = {
  "redis-6.2": { print: true, os: false, serverAlias: false, reseedRandom: true, tableErrors: false, shebang: false, numberArgFormat: "%.17g" },
  "redis-7.0": { print: false, os: false, serverAlias: false, reseedRandom: false, tableErrors: true, shebang: true, numberArgFormat: "%.17g" },
  "redis-7.2": { print: false, os: false, serverAlias: false, reseedRandom: false, tableErrors: true, shebang: true, numberArgFormat: "shortest" },
  "redis-7.4": { print: false, os: true, serverAlias: false, reseedRandom: false, tableErrors: true, shebang: true, numberArgFormat: "shortest" },
  "redis-8.0": { print: false, os: true, serverAlias: false, reseedRandom: false, tableErrors: true, shebang: true, numberArgFormat: "shortest" },
  "valkey-8.0": { print: false, os: true, serverAlias: true, reseedRandom: false, tableErrors: true, shebang: true, numberArgFormat: "shortest" },
  "valkey-9.0": { print: false, os: true, serverAlias: true, reseedRandom: false, tableErrors: true, shebang: true, numberArgFormat: "shortest" },
};

// Default when no profile is given: preserve the historical behavior (≈ valkey-8.0).
const COMPAT_DEFAULT: Required<CompatOverrides> = COMPAT_PROFILES["valkey-8.0"];

/**
 * Error wording that differs by version but is no behavior of its own, so it
 * follows the profile only (no override): `redis.log` says "Invalid debug
 * level." up to Redis 7.2, and Valkey names `server.log()` and
 * `server.setresp()` in their arity errors and says "Command arguments must be
 * ..." for a bad `redis.call` / `redis.pcall` argument. No profile keeps the historical Redis 7.4+ wording.
 * Valkey 9.0's reading of a `#!lua` shebang line is profile-only too.
 * Only these bits are profile-only: the Redis 6.2 forms (e.g. the bad-argument
 * "@user_script: <line>: Lua redis() ..." text) follow `compat.tableErrors`,
 * so the override changes them.
 */
const COMPAT_PROFILE_WORDING: Record<CompatProfile, number> = {
  "redis-6.2": COMPAT_LOG_DEBUG_LEVEL,
  "redis-7.0": COMPAT_LOG_DEBUG_LEVEL,
  "redis-7.2": COMPAT_LOG_DEBUG_LEVEL,
  "redis-7.4": 0,
  "redis-8.0": 0,
  "valkey-8.0": COMPAT_VALKEY_WORDING,
  "valkey-9.0": COMPAT_VALKEY_WORDING | COMPAT_VALKEY9_SHEBANG,
};

/** Resolve a profile + per-flag overrides to the bitmask the WASM expects. */
export function resolveCompatFlags(
  profile?: CompatProfile,
  overrides?: CompatOverrides,
): number {
  const base = profile ? COMPAT_PROFILES[profile] : COMPAT_DEFAULT;
  // A key set to undefined is not an override: it keeps the profile's value.
  const merged: Required<CompatOverrides> = {
    ...base,
    ...Object.fromEntries(
      Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined),
    ),
  };
  return (
    (merged.print ? COMPAT_PRINT : 0) |
    (merged.os ? COMPAT_OS : 0) |
    (merged.serverAlias ? COMPAT_SERVER_ALIAS : 0) |
    (merged.reseedRandom ? COMPAT_RESEED_RANDOM : 0) |
    (merged.tableErrors ? COMPAT_TABLE_ERRORS : 0) |
    (merged.shebang ? COMPAT_SHEBANG : 0) |
    NUMBER_ARG_FORMAT_BITS[merged.numberArgFormat] |
    (profile ? COMPAT_PROFILE_WORDING[profile] : 0)
  );
}

/** Rejects a value that is set but is no key of `known`. */
export function validateChoice(name: string, value: unknown, known: object): void {
  if (value !== undefined && !Object.hasOwn(known, value as PropertyKey)) {
    const choices = Object.keys(known).map((choice) => `"${choice}"`);
    throw new RangeError(
      `${name} must be one of ${choices.join(", ")}, got ${String(value)}`,
    );
  }
}

/** The on/off `compat` keys: all but the `numberArgFormat` choice. */
const COMPAT_BOOLEAN_KEYS = (
  Object.keys(COMPAT_DEFAULT) as Array<keyof CompatOverrides>
).filter((key) => key !== "numberArgFormat");

/**
 * Rejects override values that would silently select something else: an unknown
 * `numberArgFormat` ("shortest"), or a flag that is not a boolean (its
 * truthiness, so "false" would turn it on).
 */
export function validateCompat(compat: CompatOverrides | undefined): void {
  validateChoice(
    "compat.numberArgFormat",
    compat?.numberArgFormat,
    NUMBER_ARG_FORMAT_BITS,
  );
  for (const key of COMPAT_BOOLEAN_KEYS) {
    const value = compat?.[key];
    if (value !== undefined && typeof value !== "boolean") {
      throw new RangeError(
        `compat.${key} must be a boolean, got ${String(value)}`,
      );
    }
  }
}
