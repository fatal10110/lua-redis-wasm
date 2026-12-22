#ifndef REDIS_LUA_WASM_SHEBANG_H
#define REDIS_LUA_WASM_SHEBANG_H

#include <stddef.h>
#include <stdint.h>

typedef enum ShebangStatus {
  SHEBANG_NONE,   /* the script does not start with "#!" */
  SHEBANG_OK,     /* `len` and `flags` are set */
  SHEBANG_BAD,    /* the message is `error`, `detail`, `error_end` */
  SHEBANG_NO_MEM, /* the scratch buffer could not be allocated */
} ShebangStatus;

typedef struct Shebang {
  /* Bytes to skip before compiling: the line without its "\n", which stays so
   * line numbers do not shift. */
  size_t len;
  uint32_t flags; /* SCRIPT_FLAG_* (abi.h) */
  const char *error;
  const char *detail; /* bytes from the script, points into `scratch` */
  size_t detail_len;
  const char *error_end;
  char *scratch; /* owned: release with shebang_free */
} Shebang;

/* Parses the "#!lua flags=..." line of a script. `valkey9` selects Valkey 9.0's
 * rules and wording over those of Redis 7.0-8.0 and Valkey 8.0. */
ShebangStatus shebang_parse(const char *script, size_t script_len, int valkey9, Shebang *out);

void shebang_free(Shebang *shebang);

#endif /* REDIS_LUA_WASM_SHEBANG_H */
