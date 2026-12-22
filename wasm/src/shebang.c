/* The `#!lua flags=...` line of a script, as evalExtractShebangFlags parses it
 * (src/eval.c in Valkey 8.0; Redis 7.0 to 8.0 reply the same, checked on real
 * servers). Valkey 9.0 differs in three ways, selected with `valkey9`:
 *
 * - the engine is looked up by name, ignoring case, only after the options
 *   were checked;
 * - an unknown engine is "Could not find scripting engine '<name>'";
 * - text may follow a closing quote ("a"b is one argument, ab).
 *
 * The servers work on C strings, so a NUL ends the script when the newline is
 * searched, and an escaped one ("\x00") ends an engine, option or flag name. */
#include "shebang.h"

#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "../include/abi.h"

static const struct {
  const char *name;
  uint32_t flag;
} flag_names[] = {
    {"no-writes", SCRIPT_FLAG_NO_WRITES},
    {"allow-oom", SCRIPT_FLAG_ALLOW_OOM},
    {"allow-stale", SCRIPT_FLAG_ALLOW_STALE},
    {"no-cluster", SCRIPT_FLAG_NO_CLUSTER},
    {"allow-cross-slot-keys", SCRIPT_FLAG_ALLOW_CROSS_SLOT_KEYS},
};

/* isspace() in the C locale, without its undefined behavior for bytes >= 0x80. */
static int is_blank(char c) { return c == ' ' || (c >= '\t' && c <= '\r'); }

static int hex_value(char c) {
  if (c >= '0' && c <= '9') {
    return c - '0';
  }
  if (c >= 'a' && c <= 'f') {
    return c - 'a' + 10;
  }
  if (c >= 'A' && c <= 'F') {
    return c - 'A' + 10;
  }
  return -1;
}

/* Reads the next argument of [*cursor, end) into `out`, NUL-terminated, by the
 * rules of sdssplitargs (src/sds.c). An argument never decodes to more bytes
 * than it takes in the line, so `out` needs the line's length plus one. Returns
 * 1, 0 when no argument is left, or -1 for unbalanced quotes. */
static int next_argument(const char **cursor, const char *end, int valkey9, char *out,
                         size_t *out_len) {
  const char *p = *cursor;
  while (p < end && is_blank(*p)) {
    p++;
  }
  if (p == end) {
    *cursor = p;
    return 0;
  }
  size_t len = 0;
  char quote = 0;
  for (;;) {
    if (p == end) {
      if (quote) {
        return -1;
      }
      break;
    }
    char c = *p++;
    if (!quote) {
      /* Not is_blank: \v and \f are ordinary bytes inside an argument. */
      if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
        break;
      }
      if (c == '"' || c == '\'') {
        quote = c;
      } else {
        out[len++] = c;
      }
    } else if (c == quote) {
      if (valkey9) {
        quote = 0;
      } else if (p < end && !is_blank(*p)) {
        return -1;
      } else {
        break;
      }
    } else if (c == '\\' && quote == '\'' && p < end && *p == '\'') {
      out[len++] = *p++;
    } else if (c == '\\' && quote == '"' && p < end) {
      if (*p == 'x' && end - p >= 3 && hex_value(p[1]) >= 0 && hex_value(p[2]) >= 0) {
        out[len++] = (char)(hex_value(p[1]) * 16 + hex_value(p[2]));
        p += 3;
        continue;
      }
      c = *p++;
      switch (c) {
        case 'n': c = '\n'; break;
        case 'r': c = '\r'; break;
        case 't': c = '\t'; break;
        case 'b': c = '\b'; break;
        case 'a': c = '\a'; break;
        default: break;
      }
      out[len++] = c;
    } else {
      out[len++] = c;
    }
  }
  out[len] = '\0';
  *out_len = len;
  *cursor = p;
  return 1;
}

static ShebangStatus bad(Shebang *out, const char *error, const char *detail,
                         const char *error_end) {
  out->error = error;
  out->detail = detail;
  out->detail_len = strlen(detail);
  out->error_end = error_end;
  return SHEBANG_BAD;
}

/* Adds the flags of a "flags=a,b" argument's value, which is split at every
 * comma before each name is read as a C string. No flag at all is fine, an
 * empty name is not. */
static ShebangStatus parse_flags(char *value, size_t len, Shebang *out) {
  if (len == 0) {
    return SHEBANG_OK;
  }
  char *end = value + len;
  for (char *name = value; name <= end;) {
    char *comma = memchr(name, ',', (size_t)(end - name));
    char *name_end = comma ? comma : end;
    *name_end = '\0';
    uint32_t flag = 0;
    for (size_t i = 0; i < sizeof(flag_names) / sizeof(flag_names[0]); i++) {
      if (strcmp(name, flag_names[i].name) == 0) {
        flag = flag_names[i].flag;
        break;
      }
    }
    if (!flag) {
      return bad(out, "Unexpected flag in script shebang: ", name, "");
    }
    out->flags |= flag;
    name = name_end + 1;
  }
  return SHEBANG_OK;
}

ShebangStatus shebang_parse(const char *script, size_t script_len, int valkey9, Shebang *out) {
  memset(out, 0, sizeof(*out));
  if (script_len < 2 || script[0] != '#' || script[1] != '!') {
    return SHEBANG_NONE;
  }
  const char *end = memchr(script, '\n', script_len);
  if (!end || memchr(script, '\0', (size_t)(end - script))) {
    return bad(out, "Invalid script shebang", "", "");
  }
  size_t line_len = (size_t)(end - script);
  out->scratch = (char *)malloc(line_len + 1);
  if (!out->scratch) {
    return SHEBANG_NO_MEM;
  }
  char *arg = out->scratch;
  size_t arg_len = 0;

  /* The servers split the whole line first, so unbalanced quotes anywhere win
   * over every other error. */
  const char *cursor = script;
  int rc;
  while ((rc = next_argument(&cursor, end, valkey9, arg, &arg_len)) > 0) {
  }
  if (rc < 0) {
    return bad(out, "Invalid engine in script shebang", "", "");
  }

  /* The line starts with "#!", so there is a first argument and it does too. */
  cursor = script;
  next_argument(&cursor, end, valkey9, arg, &arg_len);
  const char *after_engine = cursor;
  if (!valkey9 && strcmp(arg, "#!lua") != 0) {
    return bad(out, "Unexpected engine in script shebang: ", arg, "");
  }
  while (next_argument(&cursor, end, valkey9, arg, &arg_len) > 0) {
    if (strncmp(arg, "flags=", 6) != 0) {
      return bad(out, "Unknown lua shebang option: ", arg, "");
    }
    if (parse_flags(arg + 6, arg_len - 6, out) != SHEBANG_OK) {
      return SHEBANG_BAD;
    }
  }
  if (valkey9) {
    cursor = script;
    next_argument(&cursor, after_engine, valkey9, arg, &arg_len);
    if (strcasecmp(arg + 2, "lua") != 0) {
      return bad(out, "Could not find scripting engine '", arg + 2, "'");
    }
  }
  out->len = line_len;
  return SHEBANG_OK;
}

void shebang_free(Shebang *shebang) {
  free(shebang->scratch);
  shebang->scratch = NULL;
}
