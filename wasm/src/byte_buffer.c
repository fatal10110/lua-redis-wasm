/* The growable byte buffer and the u32 encoding shared by the reply encoder
 * (runtime.c) and the argument encoder (redis_api.c). */
#include "byte_buffer.h"

#include <stdlib.h>
#include <string.h>

void write_u32_le(uint8_t *dst, uint32_t value) {
  dst[0] = (uint8_t)(value & 0xFF);
  dst[1] = (uint8_t)((value >> 8) & 0xFF);
  dst[2] = (uint8_t)((value >> 16) & 0xFF);
  dst[3] = (uint8_t)((value >> 24) & 0xFF);
}

void bb_init(ByteBuffer *bb) {
  bb->data = NULL;
  bb->len = 0;
  bb->cap = 0;
  bb->limit = 0;
  bb->status = BB_OK;
}

// Makes room for `extra` more bytes; fails like bb_append. The capacity never
// grows past the limit.
static int bb_reserve(ByteBuffer *bb, size_t extra) {
  if (extra > SIZE_MAX - bb->len) {
    bb->status = BB_NO_MEMORY;
    return -1;
  }
  size_t needed = bb->len + extra;
  if (bb->limit > 0 && needed > bb->limit) {
    bb->status = BB_OVER_LIMIT;
    return -1;
  }
  if (needed <= bb->cap) {
    return 0;
  }
  size_t new_cap = bb->cap == 0 ? 256 : bb->cap;
  while (new_cap < needed) {
    new_cap = new_cap > SIZE_MAX / 2 ? needed : new_cap * 2;
  }
  if (bb->limit > 0 && new_cap > bb->limit) {
    new_cap = bb->limit;
  }
  uint8_t *next = (uint8_t *)realloc(bb->data, new_cap);
  if (!next) {
    bb->status = BB_NO_MEMORY;
    return -1;
  }
  bb->data = next;
  bb->cap = new_cap;
  return 0;
}

int bb_append(ByteBuffer *bb, const void *data, size_t len) {
  if (bb_reserve(bb, len) != 0) {
    return -1;
  }
  memcpy(bb->data + bb->len, data, len);
  bb->len += len;
  return 0;
}
