/* Cache of compiled scripts (#121).
 *
 * An entry is the script's source and its bytecode (lua_dump, debug information
 * included), not a Lua function in the registry. That gives two things a function
 * cannot:
 *
 * - Every run gets a function of its own, as after a parse, so nothing a script
 *   does to its main function can reach a later run.
 * - The memory can be given back in the middle of a script. Lua 5.1 has no
 *   emergency collection: a function would stay until the next collection,
 *   which cannot run inside the allocation that needs its memory.
 *
 * The entries are in the last SCRIPT_CACHE_MAX_BYTES of the WASM memory, the
 * arena, which malloc does not own until its heap has grown that far. malloc
 * grows the heap with sbrk only when nothing below fits, and never shrinks it, so
 * the heap is laid out as if there were no cache, and __wrap_sbrk drops the
 * cache when a script needs the arena. From then on malloc owns that memory and
 * scripts are parsed on every eval. (Taking the entries from malloc instead
 * leaves a fragmented heap when they are freed: a large string that used to fit
 * no longer does.)
 *
 * The arena is a ring: a new entry takes the place of the oldest ones.
 *
 * The bytecode never leaves this file and is read back by the same build, so
 * scripts still cannot load bytecode (load and loadstring only parse). */
#include "script_cache.h"

#include <emscripten/heap.h>
#include <lauxlib.h>
#include <stdint.h>
#include <string.h>

/* Lua internals: lua_load only parses in Valkey's Lua, so the function is made
 * from the bytecode here, as f_parser (ldo.c) makes it from a parsed script. */
#include <ldo.h>
#include <lfunc.h>
#include <lgc.h>
#include <lobject.h>
#include <lstate.h>
#include <lundump.h>
#include <lzio.h>

typedef struct CacheEntry {
  uint64_t hash;   /* of the script, see hash_script */
  uint32_t offset; /* in the arena: the script, then the bytecode */
  uint32_t script_len;
  uint32_t code_len;
} CacheEntry;

static CacheEntry g_entries[SCRIPT_CACHE_MAX_ENTRIES]; /* a ring */
static size_t g_first = 0;                             /* index of the oldest entry */
static size_t g_count = 0;
/* Set while the bytecode of an entry is read, when malloc may not take the
 * arena. */
static int g_reading = 0;
/* Registry reference to undump, created with the VM: pushing a new C closure
 * allocates and so could raise an error outside a protected call. */
static int g_undump_ref = LUA_NOREF;

/* The i-th oldest entry. */
static CacheEntry *entry_at(size_t i) {
  return &g_entries[(g_first + i) % SCRIPT_CACHE_MAX_ENTRIES];
}

#ifdef LUA_REDIS_WASM_TESTING
static size_t g_hits = 0;

ScriptCacheStats script_cache_stats(void) {
  ScriptCacheStats stats = {g_count, 0, g_hits};
  for (size_t i = 0; i < stats.count; i++) {
    const CacheEntry *entry = entry_at(i);
    stats.bytes += entry->script_len + entry->code_len;
  }
  return stats;
}
#endif

/* The bytes of the entries. The memory has a fixed size (build.sh). */
static char *arena(void) {
  return (char *)(emscripten_get_heap_size() - SCRIPT_CACHE_MAX_BYTES);
}

void *__real_sbrk(intptr_t increment);

/* malloc's sbrk (linked with --wrap=sbrk), which moves the end of the heap. A
 * request that fails anyway leaves the cache alone. */
void *__wrap_sbrk(intptr_t increment) {
  char *end = (char *)__real_sbrk(0);
  if (g_reading && (uintptr_t)increment > (uintptr_t)(arena() - end)) {
    return (void *)-1;
  }
  void *old_end = __real_sbrk(increment);
  if ((char *)__real_sbrk(0) > arena()) {
    script_cache_clear();
  }
  return old_end;
}

void script_cache_clear(void) {
  g_first = 0;
  g_count = 0;
}

/* Spares comparing the bytes of scripts of the same length. Not relied on for
 * equality: a script is only found by comparing all of it. */
static uint64_t hash_script(const char *script, size_t len) {
  const uint64_t prime = 0x9E3779B97F4A7C15u;
  uint64_t hash = len;
  uint64_t word;
  for (; len >= sizeof(word); script += sizeof(word), len -= sizeof(word)) {
    memcpy(&word, script, sizeof(word));
    hash = (hash ^ word) * prime;
    hash ^= hash >> 32;
  }
  word = 0;
  memcpy(&word, script, len);
  hash = (hash ^ word) * prime;
  return hash ^ (hash >> 32);
}

static const CacheEntry *find_entry(const char *script, size_t script_len) {
  if (g_count == 0 || script_len > SCRIPT_CACHE_MAX_BYTES) {
    return NULL;
  }
  uint64_t hash = hash_script(script, script_len);
  for (size_t i = g_count; i-- > 0;) {
    const CacheEntry *entry = entry_at(i);
    if (entry->hash == hash && entry->script_len == script_len &&
        memcmp(arena() + entry->offset, script, script_len) == 0) {
      return entry;
    }
  }
  return NULL;
}

/* Drops the oldest entries until `size` bytes (at most the arena) and an entry
 * are free, and returns the offset of the bytes. */
static size_t make_room(size_t size) {
  while (g_count > 0) {
    if (g_count < SCRIPT_CACHE_MAX_ENTRIES) {
      const CacheEntry *newest = entry_at(g_count - 1);
      size_t start = entry_at(0)->offset;
      size_t end = (size_t)newest->offset + newest->script_len + newest->code_len;
      /* Used: start to end or, if end <= start, all but end to start. */
      size_t free_end = end > start ? SCRIPT_CACHE_MAX_BYTES : start;
      if (size <= free_end - end) {
        return end;
      }
      if (end > start && size <= start) {
        return 0;
      }
    }
    g_first = (g_first + 1) % SCRIPT_CACHE_MAX_ENTRIES;
    g_count--;
  }
  return 0;
}

typedef struct UndumpCtx {
  const char *code;
  size_t len;
  Mbuffer buff; /* luaU_undump's string buffer; outlives an error */
} UndumpCtx;

/* lua_Reader over the bytecode: all of it, then the end. */
static const char *read_code(lua_State *L, void *ud, size_t *size) {
  UndumpCtx *ctx = (UndumpCtx *)ud;
  (void)L;
  *size = ctx->len;
  ctx->len = 0;
  return *size > 0 ? ctx->code : NULL;
}

/* Protected body of script_cache_load: returns the function. */
static int undump(lua_State *L) {
  UndumpCtx *ctx = (UndumpCtx *)lua_touserdata(L, 1);
  ZIO z;
  luaC_checkGC(L);
  luaZ_init(L, &z, read_code, ctx);
  Proto *proto = luaU_undump(L, &z, &ctx->buff, "@user_script");
  /* A main chunk has no upvalues. Nothing collects before cl is on the stack. */
  Closure *cl = luaF_newLclosure(L, 0, hvalue(gt(L)));
  cl->l.p = proto;
  setclvalue(L, L->top, cl);
  incr_top(L);
  return 1;
}

int script_cache_load(lua_State *L, const char *script, size_t script_len) {
  const CacheEntry *entry = find_entry(script, script_len);
  if (!entry) {
    return 0;
  }
  UndumpCtx ctx = {arena() + entry->offset + entry->script_len, entry->code_len, {0}};
  luaZ_initbuffer(L, &ctx.buff);
  lua_rawgeti(L, LUA_REGISTRYINDEX, g_undump_ref);
  lua_pushlightuserdata(L, &ctx);
  g_reading = 1;
  int status = lua_pcall(L, 1, 1, 0);
  g_reading = 0;
  luaZ_freebuffer(L, &ctx.buff);
  if (status != 0) {
    /* Out of memory: the caller parses the script, and may need the arena. */
    lua_pop(L, 1);
    script_cache_clear();
    return 0;
  }
#ifdef LUA_REDIS_WASM_TESTING
  g_hits++;
#endif
  return 1;
}

/* lua_Writer that only adds up the size. */
static int count_code(lua_State *L, const void *p, size_t size, void *ud) {
  (void)L;
  (void)p;
  *(size_t *)ud += size;
  return 0;
}

/* lua_Writer that copies to *ud and moves it on. */
static int copy_code(lua_State *L, const void *p, size_t size, void *ud) {
  char **out = (char **)ud;
  (void)L;
  memcpy(*out, p, size);
  *out += size;
  return 0;
}

void script_cache_store(lua_State *L, const char *script, size_t script_len) {
  size_t code_len = 0;
  if (script_len > SCRIPT_CACHE_MAX_BYTES || (char *)__real_sbrk(0) > arena()) {
    return;
  }
  lua_dump(L, count_code, &code_len);
  if (code_len > SCRIPT_CACHE_MAX_BYTES - script_len) {
    return;
  }
  size_t offset = make_room(script_len + code_len);
  char *out = arena() + offset;
  memcpy(out, script, script_len);
  out += script_len;
  lua_dump(L, copy_code, &out);
  g_count++;
  CacheEntry *entry = entry_at(g_count - 1);
  entry->hash = hash_script(script, script_len);
  entry->offset = (uint32_t)offset;
  entry->script_len = (uint32_t)script_len;
  entry->code_len = (uint32_t)code_len;
}

void script_cache_open(lua_State *L) {
  script_cache_clear();
  lua_pushcfunction(L, undump);
  g_undump_ref = luaL_ref(L, LUA_REGISTRYINDEX);
}
