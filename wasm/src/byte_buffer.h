#ifndef REDIS_LUA_WASM_BYTE_BUFFER_H
#define REDIS_LUA_WASM_BYTE_BUFFER_H

#include <stddef.h>
#include <stdint.h>

/* Why a ByteBuffer write failed (ByteBuffer.status). */
#define BB_OK 0
#define BB_NO_MEMORY 1  /* the heap could not grow the buffer */
#define BB_OVER_LIMIT 2 /* the write would take the buffer past `limit` */

/* Growable buffer for the encoded replies and command arguments. Nothing is
 * allocated before the first write; the owner frees `data`, also after a failed
 * write, which leaves the bytes written before it in place. */
typedef struct ByteBuffer {
  uint8_t *data;
  size_t len;
  size_t cap;
  /* Maximum size in bytes, 0 for none. Enforced on every write, so an
   * oversized reply fails as soon as it crosses the limit instead of being
   * built in full first. */
  size_t limit;
  int status;
} ByteBuffer;

/* An empty buffer without a limit. */
void bb_init(ByteBuffer *bb);

/* Appends `len` bytes. Returns 0, or -1 with the reason in bb->status when the
 * heap is exhausted or when the buffer would exceed bb->limit. */
int bb_append(ByteBuffer *bb, const void *data, size_t len);

void write_u32_le(uint8_t *dst, uint32_t value);

#endif /* REDIS_LUA_WASM_BYTE_BUFFER_H */
