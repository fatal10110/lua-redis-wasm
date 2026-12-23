/* The compiled scripts kept between evals (#121), so running a script again does
 * not parse it again. */
#ifndef REDIS_LUA_WASM_SCRIPT_CACHE_H
#define REDIS_LUA_WASM_SCRIPT_CACHE_H

#include <lua.h>
#include <stddef.h>

/* Bounds of the cache; the oldest scripts make room for a new one. The byte bound
 * covers the source and the compiled form of every script. */
#define SCRIPT_CACHE_MAX_ENTRIES 256
#define SCRIPT_CACHE_MAX_BYTES (4 * 1024 * 1024)

/* Prepares the empty cache for a new VM. Call in protected mode: it may raise a
 * memory error. */
void script_cache_open(lua_State *L);

/* Pushes a new function made from the cached form of the script and returns 1, or
 * pushes nothing and returns 0 when the script is not cached or the heap is too
 * close to the cache's memory to make one. Raises no error. */
int script_cache_load(lua_State *L, const char *script, size_t script_len);

/* Caches the function on top of the stack, just compiled from the script and not
 * yet run. Does nothing when it is there already or too large, or the heap has
 * grown into the cache's memory. Raises no error and leaves the stack alone. */
void script_cache_store(lua_State *L, const char *script, size_t script_len);

/* Drops every cached script. */
void script_cache_clear(void);

#ifdef LUA_REDIS_WASM_TESTING
typedef struct ScriptCacheStats {
  size_t count;
  size_t bytes;
  size_t hits; /* successful script_cache_load calls since the program started */
  size_t overruns; /* reads that took more heap than script_cache.c allows for */
} ScriptCacheStats;

ScriptCacheStats script_cache_stats(void);
#endif

#endif /* REDIS_LUA_WASM_SCRIPT_CACHE_H */
