/* The cache of compiled scripts (script_cache.c): what enters it, what a repeated
 * script finds, its bounds and eviction order, and when it is emptied. */
#include "../../include/abi.h"
#include "../script_cache.h"
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Runs (or compiles) `script` and returns the reply's type tag. */
static uint8_t run(PtrLen (*fn)(uint32_t, uint32_t), const char *script, size_t len) {
  uint32_t ptr = alloc((uint32_t)len);
  assert(ptr != 0);
  memcpy((void *)(uintptr_t)ptr, script, len);
  PtrLen reply = fn(ptr, (uint32_t)len);
  free_mem(ptr);
  assert(reply.ptr != 0);
  uint8_t tag = *(const uint8_t *)(uintptr_t)reply.ptr;
  free_mem(reply.ptr);
  return tag;
}

static uint8_t eval_tag(const char *script) { return run(eval, script, strlen(script)); }

static uint8_t compile_tag(const char *script) { return run(compile, script, strlen(script)); }

/* Whether running the script finds it in the cache. */
static int hits(const char *script) {
  size_t before = script_cache_stats().hits;
  assert(eval_tag(script) == REPLY_INT);
  return script_cache_stats().hits != before;
}

static size_t count(void) { return script_cache_stats().count; }

static const char *numbered(int i) {
  static char script[32];
  snprintf(script, sizeof(script), "return %d", i);
  return script;
}

/* "return #'<id><id>...'" of `len` bytes; the caller frees it. */
static char *large_script(size_t len, char id) {
  static const char head[] = "return #'";
  char *script = malloc(len);
  assert(script);
  memset(script, id, len);
  memcpy(script, head, sizeof(head) - 1);
  script[len - 1] = '\'';
  return script;
}

static void compile_large(size_t len, char id) {
  char *script = large_script(len, id);
  assert(run(compile, script, len) == REPLY_NULL);
  free(script);
}

/* Runs a large script and checks its result. */
static void expect_length(size_t len, char id) {
  char *script = large_script(len, id);
  PtrLen reply = eval((uint32_t)(uintptr_t)script, (uint32_t)len);
  const uint8_t *buf = (const uint8_t *)(uintptr_t)reply.ptr;
  uint32_t length;
  assert(reply.len == 13 && buf[0] == REPLY_INT);
  memcpy(&length, buf + 5, sizeof(length));
  assert(length == len - 10);
  free_mem(reply.ptr);
  free(script);
}

/* Appends format, with i for its %d if it has one, to the `*len` bytes of script,
 * which has room for `cap`. Checks the size before it writes. */
static void append(char *script, size_t cap, size_t *len, const char *format, int i) {
  char piece[64];
  int size = snprintf(piece, sizeof(piece), format, i);
  assert(size > 0 && (size_t)size < sizeof(piece));
  assert(*len < cap && (size_t)size < cap - *len);
  memcpy(script + *len, piece, (size_t)size + 1);
  *len += (size_t)size;
}

/* Scripts whose functions take much more memory than their bytecode, each in its
 * own way; the caller frees them. All return an integer. */
#define SHAPES 5
static char *shape(int kind) {
  size_t cap = 512 * 1024;
  size_t len = 0;
  char *script = malloc(cap);
  assert(script);
  append(script, cap, &len, "local up = 1 local t = {} ", 0);
  for (int i = 0; i < 3000; i++) {
    const char *format = kind == 0   ? "t[%d] = function() return nil, true, false end "
                         : kind == 1 ? "t.k%d = 1 "
                         : kind == 2 ? "t[1] = %d.5 "
                         : kind == 3 ? "do local v%d = up end "
                                     : "t[1] = function() local a%d = up return a end ";
    append(script, cap, &len, format, i);
  }
  append(script, cap, &len, "return 1", 0);
  return script;
}

/* Takes the free memory below the end of the heap, but for what the last growth
 * of the heap added. Each block starts with the address of the one before. */
static void fill_heap(uint32_t *blocks) {
  for (uint32_t size = 64 * 1024; size >= 64; size /= 8) {
    void *end = sbrk(0);
    while (sbrk(0) == end) {
      uint32_t block = alloc(size);
      assert(block != 0);
      *(uint32_t *)(uintptr_t)block = *blocks;
      *blocks = block;
    }
  }
}

int main(void) {
  assert(init() == 0);
  assert(count() == 0 && script_cache_stats().bytes == 0);

  /* eval and compile fill the cache, and both use it. */
  assert(!hits("return 1"));
  assert(count() == 1);
  assert(hits("return 1"));
  assert(compile_tag("return 2") == REPLY_NULL);
  assert(count() == 2);
  assert(hits("return 2"));
  size_t before = script_cache_stats().hits;
  assert(compile_tag("return 2") == REPLY_NULL);
  assert(script_cache_stats().hits == before + 1);
  assert(count() == 2);

  /* A script that fails when it runs is cached, one that does not load is not. */
  assert(eval_tag("error('boom')") == REPLY_SCRIPT_ERROR);
  assert(count() == 3);
  assert(eval_tag("return +") == REPLY_SCRIPT_ERROR);
  assert(compile_tag("return +") == REPLY_SCRIPT_ERROR);
  assert(eval_tag("#!lua flags=bad\nreturn 1") == REPLY_ERROR);
  assert(count() == 3);

  /* The shebang line is part of the script. */
  assert(!hits("#!lua\nreturn 1"));
  assert(!hits("#!lua flags=no-writes\nreturn 1"));
  assert(hits("#!lua\nreturn 1"));

  /* reset, close_vm, set_compat and a rebuilt VM empty it. */
  assert(reset() == 0);
  assert(count() == 0 && script_cache_stats().bytes == 0);
  assert(!hits("return 1"));
  assert(close_vm() == 0);
  assert(count() == 0);
  assert(eval_tag("return 1") == REPLY_ERROR);
  assert(init() == 0);
  assert(!hits("return 1"));
  set_compat(0);
  assert(count() == 0);
  assert(eval_tag("#!lua\nreturn 1") == REPLY_SCRIPT_ERROR); /* no COMPAT_SHEBANG */
  assert(reset() == 0);

  /* Bounded by count; the oldest script goes first. */
  for (int i = 0; i < SCRIPT_CACHE_MAX_ENTRIES; i++) {
    assert(!hits(numbered(i)));
  }
  assert(count() == SCRIPT_CACHE_MAX_ENTRIES);
  assert(hits(numbered(0)));
  assert(!hits(numbered(SCRIPT_CACHE_MAX_ENTRIES)));
  assert(count() == SCRIPT_CACHE_MAX_ENTRIES);
  assert(hits(numbered(1)));
  assert(!hits(numbered(0)));
  assert(!hits(numbered(1)));

  /* Entries of many sizes wrap around the arena without touching each other: a
   * script that is still cached is the one that was stored. */
  assert(reset() == 0);
  for (int round = 0; round < 400; round++) {
    size_t script_len = 1000 + (size_t)(round * 7919) % 60000;
    expect_length(script_len, (char)('a' + round % 26));
    if (round >= 3) {
      size_t hits_before = script_cache_stats().hits;
      int old = round - 3;
      expect_length(1000 + (size_t)(old * 7919) % 60000, (char)('a' + old % 26));
      assert(script_cache_stats().hits == hits_before + 1);
    }
    assert(script_cache_stats().bytes <= SCRIPT_CACHE_MAX_BYTES);
  }
  assert(count() < 200); /* it did wrap */

  /* Bounded by bytes, source and bytecode together: one of these takes more than
   * a quarter of the limit, so three fit. */
  assert(reset() == 0);
  size_t len = SCRIPT_CACHE_MAX_BYTES / 8;
  for (char id = 'a'; id < 'h'; id++) {
    compile_large(len, id);
    assert(script_cache_stats().bytes <= SCRIPT_CACHE_MAX_BYTES);
    assert(count() == (size_t)(id < 'c' ? id - 'a' + 1 : 3));
  }
  assert(script_cache_stats().bytes > 6 * len);

  /* A script over the limit runs, uncached, and drops nothing. */
  compile_large(SCRIPT_CACHE_MAX_BYTES / 2 + 1, 'a');
  compile_large(SCRIPT_CACHE_MAX_BYTES + 1, 'a');
  assert(count() == 3);

  /* A request the heap cannot satisfy drops nothing. A heap that needs the
   * cache's memory gets it, and scripts then run uncached. */
  assert(!hits("return 1"));
  assert(alloc(UINT32_MAX / 2) == 0);
  assert(alloc(64 * 1024 * 1024) == 0);
  assert(hits("return 1"));
  assert(reset() == 0);
  char *shapes[SHAPES];
  uint32_t blocks = 0;
  int runs = 0;
  int parsed = 0;
  for (int i = 0; i < SHAPES; i++) {
    shapes[i] = shape(i);
    assert(!hits(shapes[i]));
  }
  assert(count() == SHAPES);
  /* With nothing free below, reading each script takes new heap, up to the last
   * one, for which there is not enough: it is parsed, in the cache's memory. */
  while (count() > 0) {
    fill_heap(&blocks);
    if (count() > 0) {
      parsed += !hits(shapes[runs % SHAPES]);
      runs++;
      assert(count() == SHAPES || count() == 0); /* parsed again, not stored again */
    }
  }
  assert(runs > 2 * SHAPES); /* not before the rest of the heap is used */
  assert(parsed > 0 && parsed < SHAPES);
  assert(script_cache_stats().overruns == 0);
  for (int i = 0; i < SHAPES; i++) {
    free(shapes[i]);
  }
  assert(!hits("return 1"));
  while (blocks) {
    uint32_t next = *(uint32_t *)(uintptr_t)blocks;
    free_mem(blocks);
    blocks = next;
  }
  assert(!hits("return 1"));
  assert(!hits("return 1"));
  assert(count() == 0);
  assert(close_vm() == 0);
  return 0;
}
