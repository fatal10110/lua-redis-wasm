/**
 * @fileoverview Builds the reply for an error that aborted a script.
 *
 * @module script-error
 */

import type { ReplyErrorMeta } from "./types.js";
import {
  SCRIPT_ERROR_COMPILE,
  SCRIPT_ERROR_ENGINE,
  SCRIPT_ERROR_HANDLER,
} from "./codec.js";
import { computeSha1Hex } from "./helpers.js";

/**
 * Builds a script-aborting error reply. The engine composes no user-facing prose:
 *
 * - Compile errors are flagged by the WASM runtime where the load fails
 *   (`SCRIPT_ERROR_COMPILE`), never from the text: `meta.kind` is `"compile"`
 *   and `err` keeps Lua's message (code `ERR`), which the host wraps in
 *   Redis's `Error compiling script (new function): ` wording (#94).
 * - Engine-originated errors (globals protection, a bad redis.call argument)
 *   are flagged by the WASM runtime (`SCRIPT_ERROR_ENGINE`), which sends their
 *   kind and name in fields of their own (`value.engine`); we forward
 *   `{ kind, name }` in `meta` and the host chooses the wording. `err` carries
 *   the bare `kind` as a machine-readable default. The message text alone never
 *   makes an engine error (#59), and the kind is never read from it (#87).
 * - An error value that Redis 6.2's error handler fails on is flagged by the
 *   WASM runtime (`SCRIPT_ERROR_HANDLER`): `err` and `line` are the handler's
 *   own, and `meta.source` names its chunk (#102).
 * - Lua runtime / redis.call errors already carry their own message (and code);
 *   they pass through untouched, with only `line`/`sha` attached for the host to
 *   decorate. A table error's `err` (`SCRIPT_ERROR_FROM_TABLE`, Redis 7 error
 *   model) is what Redis sends as-is (`-<err>`), so it has a `code` only if its
 *   first word is one (#76); any other error has code `ERR` and its whole
 *   message as `err`, as Redis prefixes `ERR ` (#83). The codec applies this.
 *
 * The line comes from the WASM error handler (`value.line`), which captures the
 * script frame at the error point — including command errors propagated out of
 * redis.call, which carry no `user_script:N:` text prefix. When the handler did
 * not run (compile errors), `value.line` is absent and the line is parsed
 * from the message's `user_script:N:` prefix, defaulting to 1.
 *
 * The script's SHA1 is computed here, for script errors only, rather than on
 * every evaluation.
 */
export function buildScriptError(
  value: {
    err: Buffer;
    code?: Buffer;
    line?: number;
    flags?: number;
    engine?: { kind: string; name?: string };
  },
  script: Buffer,
): { err: Buffer; code?: Buffer; meta: ReplyErrorMeta } {
  const sha = computeSha1Hex(script).toString("utf8");
  const flags = value.flags ?? 0;
  let line = value.line ?? 1;
  if (value.line === undefined) {
    const errStr = value.err.toString("utf8");
    if (errStr.startsWith("user_script:")) {
      const colonIdx = errStr.indexOf(":", 12); // after "user_script:"
      if (colonIdx > 12) {
        line = Number(errStr.substring(12, colonIdx)) || 1;
      }
    }
  }

  if (flags & SCRIPT_ERROR_ENGINE && value.engine) {
    const { kind, name } = value.engine;
    return {
      err: Buffer.from(kind, "utf8"),
      code: Buffer.from("ERR", "utf8"),
      meta: name === undefined ? { kind, line, sha } : { kind, name, line, sha },
    };
  }

  // The codec already applied the code rule (a table error keeps a propagated
  // code such as WRONGTYPE, or none; any other error, a compile error
  // included, has ERR).
  let meta: ReplyErrorMeta = { line, sha };
  if (flags & SCRIPT_ERROR_COMPILE) {
    meta = { kind: "compile", line, sha };
  } else if (flags & SCRIPT_ERROR_HANDLER) {
    meta = { source: "@err_handler_def", line, sha };
  }
  return value.code === undefined
    ? { err: value.err, meta }
    : { err: value.err, code: value.code, meta };
}
