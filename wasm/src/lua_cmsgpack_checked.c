/* lua_cmsgpack with allocation failures raised as Lua's memory error.
 *
 * The vendored lua_cmsgpack.c (vendor/valkey/deps/lua/src, not modified here)
 * grows its pack buffer through the raw Lua allocator obtained from
 * lua_getallocf() and never checks for NULL. Redis gets away with that because
 * its allocator (zmalloc) aborts on OOM; this module is linked with
 * -sABORTING_MALLOC=0 so that Lua itself sees NULL and raises "not enough
 * memory", which would let cmsgpack.pack() write through a NULL buffer and
 * silently corrupt the heap.
 *
 * So compile cmsgpack against a lua_getallocf() that hands out a wrapper. The
 * differences:
 *
 * - A request that fails raises Lua's memory error ("not enough memory") on
 *   the thread running cmsgpack, like a failed Lua allocation, instead of
 *   aborting the module as Redis does (#117).
 *
 * - An error that unwinds cmsgpack.pack (this memory error, or one Lua raises
 *   while pack builds its result) skips mp_buf_free(). The buffer is tracked,
 *   and freed when the wrapper raises the error, when the next pack starts, or
 *   by cmsgpack_release_buffers(), which runtime.c calls once the script has
 *   finished.
 *
 * cmsgpack.unpack allocates only through the Lua API, which raises the error
 * itself. */
#include <stdlib.h>

#include "lua.h"
#include "ldo.h" /* luaD_throw: raise LUA_ERRMEM like a failed Lua allocation */

/* The blocks of the running pack call: its mp_buf and the bytes it points to.
 * No Lua code runs inside a pack call (it reads tables without metamethods, and
 * the only finalizer a collection can run is cjson's own C one), so one call's
 * two blocks are all there can be. */
#define PACK_BLOCKS 2

typedef struct PackBlock {
  void *ptr; /* NULL: free slot */
  size_t size;
} PackBlock;

static PackBlock g_pack_blocks[PACK_BLOCKS];
static lua_Alloc g_real_alloc;
static void *g_real_alloc_ud;

/* Frees what an error made cmsgpack.pack abandon. Called when no pack call is
 * running, or when the running one is about to be unwound. */
void cmsgpack_release_buffers(void) {
  for (int i = 0; i < PACK_BLOCKS; i++) {
    PackBlock *block = &g_pack_blocks[i];
    if (block->ptr) {
      g_real_alloc(g_real_alloc_ud, block->ptr, block->size, 0);
      block->ptr = NULL;
    }
  }
}

/* The allocator cmsgpack sees; its ud is the calling thread. */
static void *raising_alloc(void *ud, void *ptr, size_t osize, size_t nsize) {
  /* The slot holding ptr, or a free one when ptr is NULL. */
  PackBlock *block = NULL;
  for (int i = 0; i < PACK_BLOCKS && !block; i++) {
    if (g_pack_blocks[i].ptr == ptr) {
      block = &g_pack_blocks[i];
    }
  }
  if (!block) {
    abort(); /* not reached: a pack call has two blocks */
  }
  void *out = g_real_alloc(g_real_alloc_ud, ptr, osize, nsize);
  if (!out && nsize != 0) {
    cmsgpack_release_buffers(); /* a failed realloc left the old block */
    luaD_throw((lua_State *)ud, LUA_ERRMEM);
  }
  block->ptr = out;
  block->size = nsize;
  return out;
}

static lua_Alloc checked_getallocf(lua_State *L, void **ud) {
  g_real_alloc = lua_getallocf(L, &g_real_alloc_ud);
  *ud = L;
  return raising_alloc;
}

/* mp_pack is the only caller of lua_checkstack, right before it allocates its
 * mp_buf: drop what an earlier call in this script left behind there. */
static int checkstack_at_pack_start(lua_State *L, int n) {
  cmsgpack_release_buffers();
  return lua_checkstack(L, n);
}

/* lua.h is include-guarded, so the vendored file's own #include "lua.h" does not
 * redeclare these functions under the macros. */
#define lua_getallocf checked_getallocf
#define lua_checkstack checkstack_at_pack_start
#include "lua_cmsgpack.c"
#undef lua_getallocf
#undef lua_checkstack
