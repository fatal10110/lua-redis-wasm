/* redis.* bindings (redis.call/pcall/log/sha1hex/...) for lua-redis-wasm.
 *
 * Portions derived from Valkey / Redis 7.2.4 (BSD-3-Clause, see
 * THIRD_PARTY_NOTICES.md), mainly Valkey 8.0's src/script_lua.c and double2ll
 * from src/util.c, and from Redis 6.2's src/scripting.c (BSD-3-Clause) for the
 * redis-6.2 profile's error_reply / status_reply / log / setresp / call / pcall
 * / sha1hex errors. */
#include "../include/abi.h"
#include "redis_api.h"
#include "../../vendor/valkey/deps/fpconv/fpconv_dtoa.h"
#include <lauxlib.h>
#include <limits.h>
#include <lua.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LOG_DEBUG 0
#define LOG_VERBOSE 1
#define LOG_NOTICE 2
#define LOG_WARNING 3

static uint32_t g_resp_version = 2;
/* Redis 7 error model (compat flag, snapshot by register_redis_api): errors are
 * raised as {err=...} tables and the global pcall unwraps them. Off, errors are
 * plain strings as in Redis 6.2. */
static int g_table_errors = 0;
/* Error wording of the profile (compat flags, snapshot by register_redis_api):
 * "Invalid debug level." (Redis 6.2-7.2) instead of "Invalid log level.", and
 * the Valkey 8.0+ wording: "server.log()" / "server.setresp()" instead of
 * "redis.log()" / "redis.setresp()" in their arity errors and, with table
 * errors, "Command arguments must be strings or integers" for a bad redis.call /
 * redis.pcall argument. */
static int g_log_debug_level = 0;
static int g_valkey_wording = 0;
/* Format of number arguments (compat flags, snapshot by register_redis_api):
 * "%.17g" (Redis 6.2, 7.0), or the shortest form without the integer path
 * (Redis 7.2.0-7.2.4). Neither: Redis 7.2.5+ / Valkey, see number_to_arg. */
static int g_number_arg_17g = 0;
static int g_number_arg_no_int = 0;
/* Caller of the redis.call/redis.pcall, or the redisProps host function,
 * currently dispatched to the host: the chunk source (NUL-terminated, NULL when
 * unknown) and line. Read by the host via
 * current_call_source()/current_call_line() from inside its callback, e.g. to
 * build Redis 6.2's "<source>: <line>: " pcall error prefix. */
static const char *g_call_source = NULL;
static int32_t g_call_line = 0;

uint32_t current_call_source(void) {
  return (uint32_t)(uintptr_t)g_call_source;
}

int32_t current_call_line(void) {
  return g_call_line;
}

static void clear_caller(void) {
  g_call_source = NULL;
  g_call_line = 0;
}

int redis_table_errors(void) {
  return g_table_errors;
}

uint32_t redis_resp_version(void) {
  return g_resp_version;
}

/* Every script starts in RESP2. A host that followed the last script to RESP3
 * is told about the switch back (#114). It cannot refuse it, and no script runs
 * yet that could get the error, so a failure is dropped. */
void redis_reset_resp_version(void) {
  if (g_resp_version == 2) {
    return;
  }
  g_resp_version = 2;
  PtrLen failure = host_redis_setresp(2);
  free_mem(failure.ptr); /* the message, or 0 */
}

/* Raises `msg` without luaL_error's "user_script:N:" position prefix; the
 * script line reaches the host through the error handler instead. In
 * table-error mode the error object is {err=msg}, like Redis 7's luaPushError +
 * luaError; otherwise it is the plain string, like Redis 6.2. `msg` is raised
 * as given: in table-error mode it should be a complete "CODE message" string,
 * while a Redis 6.2 error may have no code (see raise_api_error).
 * Derived from luaPushError / luaError in Valkey 8.0's src/script_lua.c
 * (same in Redis 7.2.4), BSD-3-Clause. */
int redis_raise_error(lua_State *L, const char *msg) {
  if (g_table_errors) {
    lua_createtable(L, 0, 1);
    lua_pushstring(L, msg);
    lua_setfield(L, -2, "err");
  } else {
    lua_pushstring(L, msg);
  }
  return lua_error(L);
}

/* Raises an error of the redis.* API given without a code (a bad argument to
 * redis.log / redis.setresp / redis.sha1hex, or a failure of the engine's own).
 * Redis 7.0+ raises these with luaPushError, which adds the generic ERR code;
 * Redis 6.2 raised the bare message string (lua_pushstring + lua_error), so
 * without table errors there is no code. Either way the engine's own errors
 * never reach the host as a string that starts with "ERR " (#93): a string
 * error is reported with the ERR code in front of its whole message.
 * Derived from luaLogCommand / luaSetResp / luaRedisSha1hexCommand in Valkey
 * 8.0's src/script_lua.c (same in Redis 7.2.4) and Redis 6.2's
 * src/scripting.c, BSD-3-Clause. */
static int raise_api_error(lua_State *L, const char *msg) {
  return redis_raise_error(L, g_table_errors ? lua_pushfstring(L, "ERR %s", msg) : msg);
}

static void write_u32_le(uint8_t *dst, uint32_t value) {
  dst[0] = (uint8_t)(value & 0xFF);
  dst[1] = (uint8_t)((value >> 8) & 0xFF);
  dst[2] = (uint8_t)((value >> 16) & 0xFF);
  dst[3] = (uint8_t)((value >> 24) & 0xFF);
}

static uint32_t read_u32_le(const uint8_t *src) {
  return (uint32_t)src[0] | ((uint32_t)src[1] << 8) | ((uint32_t)src[2] << 16) |
         ((uint32_t)src[3] << 24);
}

static int64_t read_i64_le(const uint8_t *src) {
  uint64_t value = 0;
  value |= (uint64_t)src[0];
  value |= (uint64_t)src[1] << 8;
  value |= (uint64_t)src[2] << 16;
  value |= (uint64_t)src[3] << 24;
  value |= (uint64_t)src[4] << 32;
  value |= (uint64_t)src[5] << 40;
  value |= (uint64_t)src[6] << 48;
  value |= (uint64_t)src[7] << 56;
  return (int64_t)value;
}

static double read_f64_le(const uint8_t *src) {
  double d;
  memcpy(&d, src, sizeof(d)); /* wasm is little-endian */
  return d;
}

typedef struct ArgBuffer {
  uint8_t *data;
  size_t len;
  size_t cap;
} ArgBuffer;

static void ab_init(ArgBuffer *ab, uint32_t count) {
  ab->cap = 256;
  ab->len = 0;
  ab->data = (uint8_t *)malloc(ab->cap);
  if (!ab->data) {
    ab->cap = 0;
    return;
  }
  uint8_t header[4];
  write_u32_le(header, count);
  memcpy(ab->data, header, sizeof(header));
  ab->len = sizeof(header);
}

static int ab_reserve(ArgBuffer *ab, size_t extra) {
  size_t needed = ab->len + extra;
  if (needed <= ab->cap) {
    return 0;
  }
  size_t new_cap = ab->cap == 0 ? 256 : ab->cap;
  while (new_cap < needed) {
    new_cap *= 2;
  }
  uint8_t *next = (uint8_t *)realloc(ab->data, new_cap);
  if (!next) {
    return -1;
  }
  ab->data = next;
  ab->cap = new_cap;
  return 0;
}

static int ab_append(ArgBuffer *ab, const void *data, size_t len) {
  if (ab_reserve(ab, len) != 0) {
    return -1;
  }
  memcpy(ab->data + ab->len, data, len);
  ab->len += len;
  return 0;
}

static int ab_append_string(ArgBuffer *ab, const char *str, size_t len) {
  uint8_t header[4];
  write_u32_le(header, (uint32_t)len);
  if (ab_append(ab, header, sizeof(header)) != 0) {
    return -1;
  }
  return ab_append(ab, str, len);
}

/* Redis's double2ll (src/util.c): integral values with |d| <= LLONG_MAX/2 are
 * safe to print as integers. -0.0 passes (and prints as "0"); NaN fails. */
static int double2ll(double d, long long *out) {
  if (d < (double)(-LLONG_MAX / 2) || d > (double)(LLONG_MAX / 2)) {
    return 0;
  }
  long long ll = (long long)d;
  if (ll == d) {
    *out = ll;
    return 1;
  }
  return 0;
}

#define NUMBER_ARG_BUF 32 /* > fpconv_dtoa's 24 bytes, any %lld and any %.17g */

/* Number argument -> string like luaArgsToRedisArgv in Valkey 8.0's
 * src/script_lua.c, not lua_tolstring (whose "%.14g" loses precision):
 * integral values print as integers (1e15 -> "1000000000000000"), anything
 * else in the shortest round-trip form (fpconv_dtoa: 0.1+0.2 -> "0.30000000000000004",
 * 1e300 -> "1e+300", 1/0 -> "inf"). Redis 7.2.0-7.2.4 had no integer path
 * (1e15 -> "1e+15", -0 -> "-0"), and Redis 6.2 and 7.0 print "%.17g"
 * (0.1 -> "0.10000000000000001") (#103). */
static size_t number_to_arg(lua_Number num, char buf[NUMBER_ARG_BUF]) {
  long long lvalue;
  if (g_number_arg_17g) {
    return (size_t)snprintf(buf, NUMBER_ARG_BUF, "%.17g", (double)num);
  }
  if (!g_number_arg_no_int && double2ll((double)num, &lvalue)) {
    return (size_t)snprintf(buf, NUMBER_ARG_BUF, "%lld", lvalue);
  }
  return (size_t)fpconv_dtoa((double)num, buf);
}

static int arg_to_bytes(lua_State *L, int idx, char numbuf[NUMBER_ARG_BUF], const char **out,
                        size_t *len) {
  int type = lua_type(L, idx);
  switch (type) {
    case LUA_TNUMBER:
      *len = number_to_arg(lua_tonumber(L, idx), numbuf);
      *out = numbuf;
      return 0;
    case LUA_TSTRING:
      // Real Redis accepts only strings and numbers as command arguments.
      // Booleans, nil and tables are rejected by the caller.
      *out = lua_tolstring(L, idx, len);
      return 0;
    default:
      return -1;
  }
}

#define ENCODE_ARGS_BAD_TYPE -1  /* an argument is not a string or number */
#define ENCODE_ARGS_NO_MEMORY -2 /* the buffer does not fit the heap */

/* Returns 0 or an ENCODE_ARGS_* failure; the caller frees ab->data either way. */
static int encode_args(lua_State *L, int start, int argc, ArgBuffer *ab) {
  ab_init(ab, (uint32_t)argc);
  if (!ab->data) {
    return ENCODE_ARGS_NO_MEMORY;
  }
  for (int i = 0; i < argc; i++) {
    char numbuf[NUMBER_ARG_BUF];
    const char *data = NULL;
    size_t len = 0;
    if (arg_to_bytes(L, start + i, numbuf, &data, &len) != 0) {
      return ENCODE_ARGS_BAD_TYPE;
    }
    if (ab_append_string(ab, data, len) != 0) {
      return ENCODE_ARGS_NO_MEMORY;
    }
  }
  return 0;
}

static int push_status_table(lua_State *L, const uint8_t *data, uint32_t len) {
  lua_createtable(L, 0, 1);
  lua_pushlstring(L, (const char *)data, len);
  lua_setfield(L, -2, "ok");
  return 1;
}

static int push_error_table(lua_State *L, const uint8_t *data, uint32_t len) {
  lua_createtable(L, 0, 1);
  lua_pushlstring(L, (const char *)data, len);
  lua_setfield(L, -2, "err");
  return 1;
}

static int is_crlf(char c) {
  return c == '\r' || c == '\n';
}

/* Pushes {err="CODE message"} for an error reply in Redis's "-CODE message"
 * form, with the leading '-' already removed. Mirrors luaPushErrorBuff on that
 * form (derived from Valkey 8.0's src/script_lua.c, same in Redis 7.2.4,
 * BSD-3-Clause):
 * - with no space, the generic "ERR " code is prepended; otherwise the token
 *   before the first space is the error code, taken as-is (no case check);
 * - the text after the code is trimmed of '\r'/'\n' at both ends (sdstrim). */
static int push_error_reply(lua_State *L, const char *err, size_t len) {
  const char *code = "ERR";
  size_t code_len = 3;
  const char *msg = err;
  size_t msg_len = len;
  const char *space = memchr(err, ' ', len);
  if (space != NULL) {
    code = err;
    code_len = (size_t)(space - err);
    msg = space + 1;
    msg_len = len - code_len - 1;
  }
  while (msg_len > 0 && is_crlf(msg[0])) {
    msg++;
    msg_len--;
  }
  while (msg_len > 0 && is_crlf(msg[msg_len - 1])) {
    msg_len--;
  }

  luaL_Buffer b;
  luaL_buffinit(L, &b);
  luaL_addlstring(&b, code, code_len);
  luaL_addchar(&b, ' ');
  luaL_addlstring(&b, msg, msg_len);
  luaL_pushresult(&b);
  size_t out_len = 0;
  const char *out = lua_tolstring(L, -1, &out_len);
  push_error_table(L, (const uint8_t *)out, (uint32_t)out_len);
  lua_remove(L, -2); /* the message: decode_reply stores exactly one value */
  return 1;
}

/* Pushes (does not raise) the error table for a bad call to a redis.*
 * function, as each version's luaPushError does for a code-less message:
 * - with table errors (Redis 7.0+ / Valkey) the generic code is added,
 *   {err="ERR <msg>"} (luaPushErrorBuff on a message with no leading '-');
 * - otherwise (Redis 6.2) there is no code, and the message is positioned at
 *   stack level 1 as-is, {err="<source>: <line>: <msg>"}: the script line, or
 *   "=[C]: -1: " for a C caller such as pcall.
 * `msg` is a constant without CR/LF (luaPushErrorBuff would trim those).
 * Derived from luaPushError / luaPushErrorBuff in Valkey 8.0's src/script_lua.c
 * (same in Redis 7.2.4) and luaPushError in Redis 6.2's src/scripting.c,
 * BSD-3-Clause. */
static int push_bad_call_error(lua_State *L, const char *msg) {
  lua_createtable(L, 0, 1);
  if (g_table_errors) {
    lua_pushfstring(L, "ERR %s", msg);
  } else {
    lua_Debug ar;
    if (lua_getstack(L, 1, &ar) && lua_getinfo(L, "Sl", &ar)) {
      lua_pushfstring(L, "%s: %d: %s", ar.source, ar.currentline, msg);
    } else {
      lua_pushstring(L, msg);
    }
  }
  lua_setfield(L, -2, "err");
  return 1;
}

/* A redis.call / redis.pcall argument that is not a string or number. The
 * error is the table luaPushError builds, worded by profile: Redis 7.0-8.0
 * "ERR Lua redis lib command arguments ...", Valkey 8.0+ "ERR Command
 * arguments ...", and Redis 6.2 "Lua redis() command arguments ..." in its
 * positioned, code-less form (push_bad_call_error). redis.pcall returns it
 * (`return raise_error ? luaError(lua) : 1;`) and the script goes on.
 * redis.call raises it, like luaError (the table) with table errors and like
 * Redis 6.2's luaRaiseError (its `err` string) without, so a script that
 * catches it sees Redis's message; it is recorded as the command-arg-type
 * engine error (no name: Redis's wording takes no variable), which the host is
 * told about if it goes uncaught.
 * Derived from luaRedisGenericCommand / luaArgsToRedisArgv / luaError in
 * Valkey 8.0's src/script_lua.c (same in Redis 7.2.4 but for the wording) and
 * luaRedisGenericCommand / luaRaiseError in Redis 6.2's src/scripting.c,
 * BSD-3-Clause. */
static int bad_command_args(lua_State *L, int raise_on_error) {
  const char *msg = !g_table_errors ? "Lua redis() command arguments must be strings or integers"
                    : g_valkey_wording
                        ? "Command arguments must be strings or integers"
                        : "Lua redis lib command arguments must be strings or integers";
  push_bad_call_error(L, msg);
  if (!raise_on_error) {
    return 1;
  }
  if (!g_table_errors) {
    lua_getfield(L, -1, "err"); /* raise the string */
  }
  redis_mark_engine_error(L, ENGINE_ERROR_COMMAND_ARG_TYPE, -1, 0);
  return lua_error(L);
}

/* redis.call() / redis.pcall() without arguments: there is no command, so the
 * host is not called (#113). The error has the same form as bad_command_args'
 * and is returned or raised the same way, but it is an ordinary error with its
 * complete message, not an engine error kind. Redis 6.2 names redis.call() for
 * redis.pcall() too.
 * Derived from the argc == 0 checks of luaArgsToRedisArgv in Valkey 8.0's
 * src/script_lua.c (same in Redis 7.2.4 but for the wording) and of
 * luaRedisGenericCommand in Redis 6.2's src/scripting.c, BSD-3-Clause. */
static int no_command_args(lua_State *L, int raise_on_error) {
  const char *msg = !g_table_errors ? "Please specify at least one argument for redis.call()"
                    : g_valkey_wording
                        ? "Please specify at least one argument for this call"
                        : "Please specify at least one argument for this redis lib call";
  push_bad_call_error(L, msg);
  if (!raise_on_error) {
    return 1;
  }
  if (!g_table_errors) {
    lua_getfield(L, -1, "err"); /* raise the string */
  }
  return lua_error(L);
}

/* A command error reply from the host. Table-error mode builds it like Redis
 * 7's redisProtocolToLuaType_Error: luaPushErrorBuff's form plus
 * ignore_error_stats_update=true, the same table whether redis.call raises it
 * or redis.pcall returns it. Otherwise it is kept verbatim: raised as a string
 * or returned as {err=...}, as in Redis 6.2.
 * Derived from redisProtocolToLuaType_Error in Valkey 8.0's src/script_lua.c
 * (same in Redis 7.2.4), BSD-3-Clause. */
static int push_command_error(lua_State *L, const uint8_t *data, uint32_t len,
                              int raise_on_error) {
  if (g_table_errors) {
    push_error_reply(L, (const char *)data, len);
    lua_pushboolean(L, 1);
    lua_setfield(L, -2, "ignore_error_stats_update");
    return raise_on_error ? lua_error(L) : 1;
  }
  if (raise_on_error) {
    lua_pushlstring(L, (const char *)data, len);
    return lua_error(L);
  }
  return push_error_table(L, data, len);
}

static int decode_reply(lua_State *L, const uint8_t *buf, size_t len, size_t *offset,
                        int raise_on_error, int depth) {
  /* Each level pushes up to 3 slots (a map's wrapper table, inner table and
   * key) before recursing: grow the Lua stack like redisProtocolToLuaType
   * instead of writing past its end, and cap the recursion depth. Redis panics
   * here; this runs under decode_reply_protected, so it surfaces as a normal
   * script error instead, raised like the engine's other redis.call failures
   * (raise_api_error): Redis's "reached lua stack limit" wording, ERR-coded
   * with table errors. */
  if (depth > REDIS_REPLY_MAX_DEPTH || !lua_checkstack(L, 3)) {
    return raise_api_error(L, "reached lua stack limit");
  }
  if (*offset + 5 > len) {
    return raise_api_error(L, "reply decoding failed");
  }
  uint8_t type = buf[*offset];
  uint32_t count_or_len = read_u32_le(buf + *offset + 1);
  *offset += 5;
  switch (type) {
    case REPLY_NULL:
      /* RESP null maps to Lua false at RESP2 and to nil after
       * redis.setresp(3), matching real Redis (redisProtocolToLuaType). */
      if (redis_resp_version() == 3) {
        lua_pushnil(L);
      } else {
        lua_pushboolean(L, 0);
      }
      return 1;
    case REPLY_INT: {
      if (*offset + 8 > len) {
        return raise_api_error(L, "reply decoding failed");
      }
      int64_t value = read_i64_le(buf + *offset);
      *offset += 8;
      lua_pushnumber(L, (lua_Number)value);
      return 1;
    }
    case REPLY_BULK: {
      if (*offset + count_or_len > len) {
        return raise_api_error(L, "reply decoding failed");
      }
      lua_pushlstring(L, (const char *)(buf + *offset), count_or_len);
      *offset += count_or_len;
      return 1;
    }
    case REPLY_STATUS: {
      if (*offset + count_or_len > len) {
        return raise_api_error(L, "reply decoding failed");
      }
      int result = push_status_table(L, buf + *offset, count_or_len);
      *offset += count_or_len;
      return result;
    }
    case REPLY_ERROR: {
      if (*offset + count_or_len > len) {
        return raise_api_error(L, "reply decoding failed");
      }
      const uint8_t *data = buf + *offset;
      *offset += count_or_len;
      return push_command_error(L, data, count_or_len, raise_on_error);
    }
    case REPLY_ARRAY: {
      /* At RESP3, lua_newtable like real Redis: with a nil hole, later
       * elements land in the hash part so # and unpack stop at the hole.
       * RESP2 has no nil holes, so preallocate to avoid rehashing. */
      if (redis_resp_version() == 3) {
        lua_newtable(L);
      } else {
        lua_createtable(L, (int)count_or_len, 0);
      }
      for (uint32_t i = 1; i <= count_or_len; i++) {
        if (decode_reply(L, buf, len, offset, raise_on_error, depth + 1) != 1) {
          return raise_api_error(L, "reply decoding failed");
        }
        lua_rawseti(L, -2, (int)i);
      }
      return 1;
    }
    case REPLY_BOOL:
      if (*offset + 1 > len) {
        return raise_api_error(L, "reply decoding failed");
      }
      lua_pushboolean(L, buf[*offset] != 0);
      *offset += 1;
      return 1;
    case REPLY_DOUBLE:
      if (*offset + 8 > len) {
        return raise_api_error(L, "reply decoding failed");
      }
      lua_createtable(L, 0, 1);
      lua_pushnumber(L, (lua_Number)read_f64_le(buf + *offset));
      lua_setfield(L, -2, "double");
      *offset += 8;
      return 1;
    case REPLY_BIG_NUMBER:
      if (*offset + count_or_len > len) {
        return raise_api_error(L, "reply decoding failed");
      }
      lua_createtable(L, 0, 1);
      lua_pushlstring(L, (const char *)(buf + *offset), count_or_len);
      lua_setfield(L, -2, "big_number");
      *offset += count_or_len;
      return 1;
    case REPLY_VERBATIM: {
      size_t payload_end = *offset + count_or_len;
      if (count_or_len < 4 || payload_end > len) {
        return raise_api_error(L, "reply decoding failed");
      }
      uint32_t format_len = read_u32_le(buf + *offset);
      *offset += 4;
      if (*offset + format_len > payload_end) {
        return raise_api_error(L, "reply decoding failed");
      }
      size_t string_len = payload_end - *offset - format_len;
      lua_createtable(L, 0, 1);
      lua_createtable(L, 0, 2);
      lua_pushlstring(L, (const char *)(buf + *offset), format_len);
      lua_setfield(L, -2, "format");
      *offset += format_len;
      if (*offset + string_len > len) {
        return raise_api_error(L, "reply decoding failed");
      }
      lua_pushlstring(L, (const char *)(buf + *offset), string_len);
      lua_setfield(L, -2, "string");
      *offset = payload_end;
      lua_setfield(L, -2, "verbatim_string");
      return 1;
    }
    case REPLY_MAP:
      lua_createtable(L, 0, 1);
      lua_createtable(L, 0, (int)count_or_len);
      for (uint32_t i = 0; i < count_or_len; i++) {
        if (decode_reply(L, buf, len, offset, raise_on_error, depth + 1) != 1 ||
            decode_reply(L, buf, len, offset, raise_on_error, depth + 1) != 1) {
          return raise_api_error(L, "reply decoding failed");
        }
        lua_settable(L, -3);
      }
      lua_setfield(L, -2, "map");
      return 1;
    case REPLY_SET:
      lua_createtable(L, 0, 1);
      lua_createtable(L, 0, (int)count_or_len);
      for (uint32_t i = 0; i < count_or_len; i++) {
        if (decode_reply(L, buf, len, offset, raise_on_error, depth + 1) != 1) {
          return raise_api_error(L, "reply decoding failed");
        }
        lua_pushboolean(L, 1);
        lua_settable(L, -3);
      }
      lua_setfield(L, -2, "set");
      return 1;
    default:
      return raise_api_error(L, "unknown reply type");
  }
}

typedef struct {
  const uint8_t *buf;
  size_t len;
  int raise_on_error;
} DecodeCtx;

static int decode_reply_protected(lua_State *L) {
  DecodeCtx *ctx = (DecodeCtx *)lua_touserdata(L, 1);
  size_t offset = 0;
  return decode_reply(L, ctx->buf, ctx->len, &offset, ctx->raise_on_error, 0);
}

/* Records the caller exactly as Redis 6.2's luaPushError does: stack level 1
 * as-is, without skipping C frames, so pcall(redis.pcall, ...) reports
 * "=[C]" and line -1. ar.source stays valid for the duration of the call. */
static void record_caller(lua_State *L) {
  lua_Debug ar;
  clear_caller();
  if (lua_getstack(L, 1, &ar) && lua_getinfo(L, "Sl", &ar)) {
    g_call_source = ar.source;
    g_call_line = (int32_t)ar.currentline;
  }
}

/* Decodes a host reply and frees it. Decoding runs in protected mode so the
 * reply is freed before any error (command error, nil table key, decode
 * failure) propagates to the script. Upvalue 1 of the running C function must
 * be decode_reply_protected (created once, so this allocates no closure). */
static int push_host_reply(lua_State *L, PtrLen reply, int raise_on_error) {
  DecodeCtx ctx = {(const uint8_t *)(uintptr_t)reply.ptr, reply.len, raise_on_error};
  lua_pushvalue(L, lua_upvalueindex(1));
  lua_pushlightuserdata(L, &ctx);
  int status = lua_pcall(L, 1, 1, 0);
  free_mem(reply.ptr);
  if (status != 0) {
    return lua_error(L);
  }
  return 1;
}

static int redis_call_common(lua_State *L, int raise_on_error) {
  int argc = lua_gettop(L);
  if (argc == 0) {
    return no_command_args(L, raise_on_error);
  }
  ArgBuffer ab;
  int rc = encode_args(L, 1, argc, &ab);
  if (rc != 0) {
    free(ab.data);
    if (rc == ENCODE_ARGS_NO_MEMORY) {
      /* What Lua's own memory error leaves the script with: this string,
       * without an ERR code, raised by redis.pcall too (#106). Lua keeps it
       * interned, so pushing it needs no memory. */
      lua_pushliteral(L, "not enough memory");
      return lua_error(L);
    }
    return bad_command_args(L, raise_on_error);
  }
  record_caller(L);
  PtrLen reply = raise_on_error ? host_redis_call((uint32_t)(uintptr_t)ab.data, (uint32_t)ab.len)
                                : host_redis_pcall((uint32_t)(uintptr_t)ab.data, (uint32_t)ab.len);
  clear_caller();
  free(ab.data);
  if (reply.ptr == 0 || reply.len == 0) {
    return raise_api_error(L, "empty reply from host");
  }
  return push_host_reply(L, reply, raise_on_error);
}

static int l_redis_call(lua_State *L) {
  return redis_call_common(L, 1);
}

static int l_redis_pcall(lua_State *L) {
  return redis_call_common(L, 0);
}

/* Registry slot (keyed by this variable's address) that carries a host failure
 * message out of stash_host_failure's protected call. */
static char g_host_failure_key;

typedef struct {
  const char *msg;
  size_t len;
} HostFailure;

/* lua_cpcall body: interns the host's message into the registry slot. */
static int stash_host_failure(lua_State *L) {
  HostFailure *failure = (HostFailure *)lua_touserdata(L, 1);
  lua_pushlightuserdata(L, &g_host_failure_key);
  lua_pushlstring(L, failure->msg, failure->len);
  lua_rawset(L, LUA_REGISTRYINDEX);
  return 0;
}

/* Whether `msg` starts with a Redis error code followed by a space: a token
 * matching [A-Z][A-Z0-9]*, as the host side reads a thrown host exception's
 * message (failureErrorReply / isErrorCode in src/codec.ts). */
static int has_error_code(const char *msg, size_t len) {
  if (len == 0 || msg[0] < 'A' || msg[0] > 'Z') {
    return 0;
  }
  for (size_t i = 1; i < len; i++) {
    char c = msg[i];
    if (c == ' ') {
      return 1;
    }
    if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))) {
      return 0;
    }
  }
  return 0;
}

/* Raises a host error message (a failed log / setresp, or the error reply of a
 * redisProps host function) as a normal Lua error. `msg` lies in the host's
 * buffer `owned`, which is freed here. The message is copied into Lua in
 * protected mode so a memory error cannot skip freeing that buffer; if the copy
 * fails, that memory error is raised instead.
 * With table errors it is raised like a host exception thrown from redis.call
 * (#93): the generic ERR code is added when the message has none, and the
 * error is push_error_reply's {err="CODE message"} table, so a message that
 * starts with "ERR " is not reported as "ERR ERR ...". Without table errors
 * the message is raised as the string it is, like a Redis 6.2 host error. */
static int raise_host_message(lua_State *L, uint32_t owned, const char *msg_bytes,
                              size_t msg_len) {
  HostFailure copy = {msg_bytes, msg_len};
  int status = lua_cpcall(L, stash_host_failure, &copy);
  free_mem(owned);
  if (status != 0) {
    return lua_error(L); /* the memory error is on the stack */
  }
  /* Move the message from the registry slot to the stack; neither step
   * allocates (the slot's key already exists). */
  lua_pushlightuserdata(L, &g_host_failure_key);
  lua_rawget(L, LUA_REGISTRYINDEX);
  lua_pushlightuserdata(L, &g_host_failure_key);
  lua_pushnil(L);
  lua_rawset(L, LUA_REGISTRYINDEX);
  if (!g_table_errors) {
    return lua_error(L);
  }
  size_t len = 0;
  const char *msg = lua_tolstring(L, -1, &len);
  if (!has_error_code(msg, len)) {
    lua_pushliteral(L, "ERR ");
    lua_insert(L, -2);
    lua_concat(L, 2);
    msg = lua_tolstring(L, -1, &len);
  }
  push_error_reply(L, msg, len); /* the message stays below it on the stack */
  return lua_error(L);
}

/* Raises the failure returned by a void-result host import (log, setresp). See
 * the host import contract in abi.h. */
static int raise_host_failure(lua_State *L, PtrLen failure) {
  if (failure.ptr == 0) {
    return raise_api_error(L, "host callback failed");
  }
  return raise_host_message(L, failure.ptr, (const char *)(uintptr_t)failure.ptr, failure.len);
}

/* redis.log(level, ...). Mirrors Redis's luaLogCommand (src/script_lua.c): the
 * level must be a number (numeric strings count, like lua_isnumber) truncated to
 * an int in 0..3, and every argument after it is converted with lua_tolstring
 * and joined with " ". Values lua_tolstring cannot convert (nil, booleans,
 * tables, ...) are skipped, with no separator of their own; a separator is
 * written before every converted argument except the first one after the level,
 * exactly as Redis does. Verbosity filtering is left to the host, which receives
 * every message.
 * The argument errors follow the profile's wording: Valkey 8.0+ names
 * "server.log()" in the arity error, and Redis 6.2-7.2 say "Invalid debug
 * level." (Redis 7.4 changed it to "Invalid log level.", as Valkey 8.0 did). */
static int l_redis_log(lua_State *L) {
  int argc = lua_gettop(L);
  if (argc < 2) {
    return raise_api_error(L, g_valkey_wording ? "server.log() requires two arguments or more."
                                                : "redis.log() requires two arguments or more.");
  }
  if (!lua_isnumber(L, 1)) {
    return raise_api_error(L, "First argument must be a number (log level).");
  }
  /* Redis assigns the number to an int (truncation toward zero) and then checks
   * LL_DEBUG..LL_WARNING. Range-check the double first so NaN / huge values
   * never reach the float-to-int conversion (which traps in WASM). */
  lua_Number raw_level = lua_tonumber(L, 1);
  if (!(raw_level > -1 && raw_level < 4)) {
    return raise_api_error(L, g_log_debug_level ? "Invalid debug level." : "Invalid log level.");
  }
  int level = (int)raw_level;

  luaL_Buffer b;
  luaL_buffinit(L, &b);
  for (int j = 2; j <= argc; j++) {
    size_t len = 0;
    const char *s = lua_tolstring(L, j, &len);
    if (s) {
      if (j != 2) {
        luaL_addchar(&b, ' ');
      }
      luaL_addlstring(&b, s, len);
    }
  }
  luaL_pushresult(&b);
  size_t len = 0;
  const char *msg = lua_tolstring(L, -1, &len);
  PtrLen failure = host_redis_log((uint32_t)level, (uint32_t)(uintptr_t)msg, (uint32_t)len);
  if (failure.len != 0) {
    return raise_host_failure(L, failure);
  }
  return 0;
}

#define SHA1_HEX_LEN 40

/* redis.sha1hex(s). Like luaRedisSha1hexCommand, anything but exactly one
 * argument raises "wrong number of arguments" (#95): {err="ERR ..."} with
 * table errors, the bare string in Redis 6.2 (lua_pushstring + lua_error, no
 * position). The one argument is read with lua_tolstring, as Redis does: a
 * number hashes its string form, and a value with no string form (nil, a
 * boolean, a table) hashes as the empty string (lua_tolstring gives NULL and
 * length 0, and Redis's sha1hex hashes zero bytes).
 * Derived from luaRedisSha1hexCommand in Valkey 8.0's src/script_lua.c (same
 * in Redis 7.2.4) and Redis 6.2's src/scripting.c, BSD-3-Clause. */
static int l_redis_sha1hex(lua_State *L) {
  if (lua_gettop(L) != 1) {
    return raise_api_error(L, "wrong number of arguments");
  }
  size_t len = 0;
  const char *data = lua_tolstring(L, 1, &len);
  if (!data) {
    data = "";
    len = 0;
  }
  PtrLen out = host_sha1hex((uint32_t)(uintptr_t)data, (uint32_t)len);
  /* Free the host's buffer before pushing: a memory error raised by the push
   * would skip it (#115). */
  char digest[SHA1_HEX_LEN];
  int ok = out.ptr != 0 && out.len == sizeof(digest);
  if (ok) {
    memcpy(digest, (const void *)(uintptr_t)out.ptr, sizeof(digest));
  }
  free_mem(out.ptr);
  if (!ok) {
    return raise_api_error(L, "sha1hex failed");
  }
  lua_pushlstring(L, digest, sizeof(digest));
  return 1;
}

static const char BAD_REPLY_ARGS[] = "wrong number or type of arguments";

/* Anything but exactly one argument whose lua_type is a string (so a number is
 * refused) is a bad redis.error_reply / redis.status_reply call. */
static int is_bad_reply_call(lua_State *L) {
  return lua_gettop(L) != 1 || lua_type(L, 1) != LUA_TSTRING;
}

/* {field=arg} for one string argument, returned unchanged (binary-safe). A bad
 * call returns (does not raise) the "wrong number or type of arguments" error
 * table of push_bad_call_error: {err="ERR ..."} with table errors,
 * {err="<source>: <line>: ..."} without.
 * Derived from luaRedisReturnSingleFieldTable in Valkey 8.0's src/script_lua.c
 * (same in Redis 7.2.4) and in Redis 6.2's src/scripting.c, BSD-3-Clause. */
static int return_single_field_table(lua_State *L, const char *field) {
  if (is_bad_reply_call(L)) {
    return push_bad_call_error(L, BAD_REPLY_ARGS);
  }
  lua_createtable(L, 0, 1);
  lua_pushvalue(L, 1);
  lua_setfield(L, -2, field);
  return 1;
}

/* redis.error_reply(msg). With table errors (Redis 7.0+ / Valkey), mirrors
 * luaRedisErrorReplyCommand + luaPushErrorBuff in Valkey 8.0's
 * src/script_lua.c (same in Redis 7.2.4), BSD-3-Clause; both came with the
 * Redis 7 error model (redis/redis#10329):
 * - anything but exactly one string argument returns (does not raise)
 *   {err="ERR wrong number or type of arguments"};
 * - the message is read as a C string (cut at the first NUL) and one leading
 *   '-' is dropped;
 * - the rest is split into code and message by push_error_reply.
 * Without table errors it behaves like Redis 6.2's luaRedisErrorReplyCommand
 * (luaRedisReturnSingleFieldTable(lua, "err") in src/scripting.c): the string
 * is returned unchanged as {err=msg}, no code added, no '-' dropped. */
static int l_redis_error_reply(lua_State *L) {
  if (!g_table_errors) {
    return return_single_field_table(L, "err");
  }
  if (is_bad_reply_call(L)) {
    return push_bad_call_error(L, BAD_REPLY_ARGS);
  }
  const char *err = lua_tostring(L, 1);
  size_t len = strlen(err);
  if (err[0] == '-') {
    err++;
    len--;
  }
  return push_error_reply(L, err, len);
}

/* redis.status_reply(msg): {ok=msg} for one string argument; any other call
 * returns the error table (see return_single_field_table), in both error
 * models. Derived from luaRedisStatusReplyCommand in Valkey 8.0's
 * src/script_lua.c (same in Redis 7.2.4 and Redis 6.2's src/scripting.c),
 * BSD-3-Clause. */
static int l_redis_status_reply(lua_State *L) {
  return return_single_field_table(L, "ok");
}

/* redis.setresp(2|3). Mirrors Redis's luaSetResp: exactly one argument, read
 * with lua_tonumber (0 for anything that is not a number or a numeric string)
 * and truncated to an int. The errors are ERR-coded with table errors (Redis
 * 7.0+) and bare as in Redis 6.2 (see raise_api_error); Valkey 8.0+ names
 * "server.setresp()" in the arity error. */
static int l_redis_setresp(lua_State *L) {
  if (lua_gettop(L) != 1) {
    return raise_api_error(L, g_valkey_wording ? "server.setresp() requires one argument."
                                                : "redis.setresp() requires one argument.");
  }
  /* Range-check the double before the conversion, as in l_redis_log. */
  lua_Number raw_version = lua_tonumber(L, 1);
  if (!(raw_version >= 2 && raw_version < 4)) {
    return raise_api_error(L, "RESP version must be 2 or 3.");
  }
  uint32_t next = (uint32_t)raw_version;
  /* Notify the host so it can match reply shapes; switch only if it accepted. */
  PtrLen failure = host_redis_setresp(next);
  if (failure.len != 0) {
    return raise_host_failure(L, failure);
  }
  g_resp_version = next;
  return 0;
}

static void set_log_constants(lua_State *L) {
  lua_pushnumber(L, LOG_DEBUG);
  lua_setfield(L, -2, "LOG_DEBUG");
  lua_pushnumber(L, LOG_VERBOSE);
  lua_setfield(L, -2, "LOG_VERBOSE");
  lua_pushnumber(L, LOG_NOTICE);
  lua_setfield(L, -2, "LOG_NOTICE");
  lua_pushnumber(L, LOG_WARNING);
  lua_setfield(L, -2, "LOG_WARNING");
}

/* Stub function bodies for host-injected props. l_const_return returns its single
 * upvalue (the configured constant); l_noop returns nothing. */
static int l_const_return(lua_State *L) {
  lua_pushvalue(L, lua_upvalueindex(1));
  return 1;
}

static int l_noop(lua_State *L) {
  (void)L;
  return 0;
}

/* redisProps wire kinds/value types. Mirrors src/codec.ts. The value types also
 * encode the arguments of a host function (encode_prop_args). */
#define PROP_KIND_FIELD 0
#define PROP_KIND_STUB 1
#define PROP_VTYPE_NONE 0
#define PROP_VTYPE_BOOL 1
#define PROP_VTYPE_NUMBER 2
#define PROP_VTYPE_STRING 3
#define PROP_VTYPE_HOST_FN 4 /* props blob only: u32 id of a host function */
#define PROP_VTYPE_OTHER 5   /* arguments only: the type name of any other value */

/* Encodes the running function's arguments with their Lua types, unlike
 * encode_args: a function of the redis table such as set_repl counts its
 * arguments and accepts any value (Redis reads them with lua_gettop and
 * lua_tonumber), so what to reject is up to the host. Raises nothing. */
static int encode_prop_args(lua_State *L, int argc, ArgBuffer *ab) {
  ab_init(ab, (uint32_t)argc);
  if (!ab->data) {
    return -1;
  }
  for (int i = 1; i <= argc; i++) {
    int type = lua_type(L, i);
    uint8_t vtype = type == LUA_TNIL       ? PROP_VTYPE_NONE
                    : type == LUA_TBOOLEAN ? PROP_VTYPE_BOOL
                    : type == LUA_TNUMBER  ? PROP_VTYPE_NUMBER
                    : type == LUA_TSTRING  ? PROP_VTYPE_STRING
                                           : PROP_VTYPE_OTHER;
    int rc = ab_append(ab, &vtype, 1);
    if (rc == 0 && vtype == PROP_VTYPE_BOOL) {
      uint8_t value = (uint8_t)lua_toboolean(L, i);
      rc = ab_append(ab, &value, 1);
    } else if (rc == 0 && vtype == PROP_VTYPE_NUMBER) {
      double value = (double)lua_tonumber(L, i);
      rc = ab_append(ab, &value, sizeof(value)); /* wasm is little-endian */
    } else if (rc == 0 && vtype == PROP_VTYPE_STRING) {
      size_t len = 0;
      const char *value = lua_tolstring(L, i, &len);
      rc = ab_append_string(ab, value, len);
    } else if (rc == 0 && vtype == PROP_VTYPE_OTHER) {
      const char *name = lua_typename(L, type);
      rc = ab_append_string(ab, name, strlen(name));
    }
    if (rc != 0) {
      return -1;
    }
  }
  return 0;
}

/* A redisProps host function: upvalue 1 is decode_reply_protected, upvalue 2
 * the function's id. An error reply is raised as the redis.* functions raise
 * their own errors (luaPushError + luaError in Redis 7.0+, a bare string in 6.2;
 * see raise_host_message), not as a command error of redis.call. Any other reply
 * is converted like a redis.pcall reply, so an error inside an array stays a
 * table. */
static int l_host_prop(lua_State *L) {
  ArgBuffer ab;
  if (encode_prop_args(L, lua_gettop(L), &ab) != 0) {
    free(ab.data);
    return raise_api_error(L, "not enough memory");
  }
  uint32_t id = (uint32_t)lua_tonumber(L, lua_upvalueindex(2));
  record_caller(L);
  PtrLen reply = host_redis_prop_call(id, (uint32_t)(uintptr_t)ab.data, (uint32_t)ab.len);
  clear_caller();
  free(ab.data);
  if (reply.ptr == 0) {
    return reply.len == 0 ? 0 : raise_api_error(L, "host callback failed");
  }
  const uint8_t *buf = (const uint8_t *)(uintptr_t)reply.ptr;
  if (reply.len >= 5 && buf[0] == REPLY_ERROR && read_u32_le(buf + 1) <= reply.len - 5) {
    return raise_host_message(L, reply.ptr, (const char *)buf + 5, read_u32_le(buf + 1));
  }
  return push_host_reply(L, reply, 0);
}

int apply_redis_props(lua_State *L, const uint8_t *buf, size_t len) {
  if (len < 4) {
    return 0; /* nothing to apply */
  }
  size_t off = 0;
  uint32_t count = read_u32_le(buf);
  off += 4;

  lua_getglobal(L, "redis");
  if (!lua_istable(L, -1)) {
    lua_pop(L, 1);
    return -1;
  }
  int redis_idx = lua_gettop(L);

  for (uint32_t i = 0; i < count; i++) {
    if (off > len || 4 > len - off) {
      lua_pop(L, 1);
      return -1;
    }
    uint32_t name_len = read_u32_le(buf + off);
    off += 4;
    if (off > len || name_len > len - off) {
      lua_pop(L, 1);
      return -1;
    }
    const char *name = (const char *)(buf + off);
    off += name_len;

    if (off > len || 2 > len - off) {
      lua_pop(L, 1);
      return -1;
    }
    uint8_t kind = buf[off++];
    uint8_t vtype = buf[off++];

    /* Push the value (constant, or the stub's return value). */
    switch (vtype) {
      case PROP_VTYPE_NONE:
        lua_pushnil(L);
        break;
      case PROP_VTYPE_BOOL:
        if (off > len || 1 > len - off) { lua_pop(L, 1); return -1; }
        lua_pushboolean(L, buf[off] != 0);
        off += 1;
        break;
      case PROP_VTYPE_NUMBER:
        if (off > len || 8 > len - off) { lua_pop(L, 1); return -1; }
        lua_pushnumber(L, (lua_Number)read_f64_le(buf + off));
        off += 8;
        break;
      case PROP_VTYPE_STRING: {
        if (off > len || 4 > len - off) { lua_pop(L, 1); return -1; }
        uint32_t vlen = read_u32_le(buf + off);
        off += 4;
        if (off > len || vlen > len - off) { lua_pop(L, 1); return -1; }
        lua_pushlstring(L, (const char *)(buf + off), vlen);
        off += vlen;
        break;
      }
      case PROP_VTYPE_HOST_FN:
        if (kind != PROP_KIND_STUB || off > len || 4 > len - off) { lua_pop(L, 1); return -1; }
        lua_pushcfunction(L, decode_reply_protected);
        lua_pushnumber(L, (lua_Number)read_u32_le(buf + off));
        lua_pushcclosure(L, l_host_prop, 2);
        off += 4;
        break;
      default:
        /* Pops the redis table itself; nothing else is on the stack here. */
        lua_pop(L, 1);
        return -1;
    }

    /* Stack: [redis, value]. For a stub, replace value with a closure (a host
     * function already is one). */
    if (kind == PROP_KIND_STUB && vtype != PROP_VTYPE_HOST_FN) {
      if (vtype == PROP_VTYPE_NONE) {
        lua_pop(L, 1); /* drop the nil placeholder */
        lua_pushcclosure(L, l_noop, 0);
      } else {
        lua_pushcclosure(L, l_const_return, 1); /* consumes value as upvalue */
      }
    }

    /* redis[name] = top-of-stack, binary-safe name. */
    lua_pushlstring(L, name, name_len); /* [redis, val, name] */
    lua_insert(L, -2);                  /* [redis, name, val] */
    lua_settable(L, redis_idx);         /* pops name+val */
  }

  lua_pop(L, 1); /* pop redis */
  return 0;
}

/* Global pcall in table-error mode. Derived from luaRedisPcall in Valkey 8.0's
 * src/script_lua.c (same in Redis 7.2.4), BSD-3-Clause: errors are {err=...}
 * tables there, so for backward compatibility a caught table error whose `err`
 * is a string is returned as that string. Any other error value, and every
 * success, is returned as the stock pcall would. Unlike Redis, a table error without a string `err` is
 * returned alone, without the extra nil Redis leaves behind, and a call with no
 * arguments is rejected like the stock pcall instead of calling past the stack.
 * xpcall is untouched, as in Redis: its handler sees the raw table. */
static int l_pcall_unwrap(lua_State *L) {
  luaL_checkany(L, 1);
  int argc = lua_gettop(L);
  lua_pushboolean(L, 1); /* result placeholder */
  lua_insert(L, 1);
  if (lua_pcall(L, argc - 1, LUA_MULTRET, 0) != 0) {
    lua_remove(L, 1); /* the placeholder: room for at least one element */
    if (lua_istable(L, -1)) {
      lua_getfield(L, -1, "err");
      if (lua_isstring(L, -1)) {
        lua_replace(L, -2); /* replace the error table with its message */
      } else {
        lua_pop(L, 1);
      }
    }
    lua_pushboolean(L, 0);
    lua_insert(L, 1);
  }
  return lua_gettop(L);
}

void register_redis_api(lua_State *L) {
  g_table_errors = compat_table_errors();
  g_log_debug_level = compat_log_debug_level();
  g_valkey_wording = compat_valkey_wording();
  g_number_arg_17g = compat_number_arg_17g();
  g_number_arg_no_int = compat_number_arg_no_int();
  if (g_table_errors) {
    lua_pushcfunction(L, l_pcall_unwrap);
    lua_setglobal(L, "pcall");
  }

  lua_newtable(L);

  lua_pushcfunction(L, decode_reply_protected);
  lua_pushvalue(L, -1);
  lua_pushcclosure(L, l_redis_call, 1);
  lua_setfield(L, -3, "call");
  lua_pushcclosure(L, l_redis_pcall, 1);
  lua_setfield(L, -2, "pcall");

  lua_pushcfunction(L, l_redis_log);
  lua_setfield(L, -2, "log");

  lua_pushcfunction(L, l_redis_sha1hex);
  lua_setfield(L, -2, "sha1hex");

  lua_pushcfunction(L, l_redis_error_reply);
  lua_setfield(L, -2, "error_reply");

  lua_pushcfunction(L, l_redis_status_reply);
  lua_setfield(L, -2, "status_reply");

  lua_pushcfunction(L, l_redis_setresp);
  lua_setfield(L, -2, "setresp");

  set_log_constants(L);

  lua_setglobal(L, "redis");
}
