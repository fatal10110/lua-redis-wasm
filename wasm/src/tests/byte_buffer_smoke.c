/* The shared growable buffer: a script cannot reach the overflow guard. */
#include "../byte_buffer.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(cond)                                                 \
  do {                                                              \
    if (!(cond)) {                                                  \
      fprintf(stderr, "line %d: failed: %s\n", __LINE__, #cond);    \
      return 1;                                                     \
    }                                                               \
  } while (0)

int main(void) {
  uint8_t bytes[300];
  for (size_t i = 0; i < sizeof(bytes); i++) {
    bytes[i] = (uint8_t)i;
  }

  uint8_t le[4];
  write_u32_le(le, 0x80FF0102u);
  CHECK(memcmp(le, "\x02\x01\xFF\x80", 4) == 0);

  /* Lazy first allocation, then growth that keeps the content. */
  ByteBuffer bb;
  bb_init(&bb);
  CHECK(bb.data == NULL && bb.len == 0 && bb.status == BB_OK);
  CHECK(bb_append(&bb, bytes, 200) == 0);
  CHECK(bb_append(&bb, bytes, 300) == 0);
  CHECK(bb.len == 500 && bb.cap >= 500);
  CHECK(memcmp(bb.data, bytes, 200) == 0 && memcmp(bb.data + 200, bytes, 300) == 0);

  /* A size that would wrap around fails before anything is copied, and the
   * bytes already written stay. */
  CHECK(bb_append(&bb, bytes, SIZE_MAX - 499) == -1);
  CHECK(bb.status == BB_NO_MEMORY && bb.len == 500);
  CHECK(memcmp(bb.data + 200, bytes, 300) == 0);
  free(bb.data);

  /* So does one that does not wrap but does not fit the heap. */
  bb_init(&bb);
  CHECK(bb_append(&bb, bytes, 4) == 0);
  CHECK(bb_append(&bb, bytes, SIZE_MAX - 4) == -1);
  CHECK(bb.status == BB_NO_MEMORY && bb.len == 4);
  free(bb.data);

  /* The limit is exact, bounds the capacity and has its own status. */
  bb_init(&bb);
  bb.limit = 300;
  CHECK(bb_append(&bb, bytes, 300) == 0);
  CHECK(bb.len == 300 && bb.cap == 300);
  CHECK(bb_append(&bb, bytes, 1) == -1);
  CHECK(bb.status == BB_OVER_LIMIT && bb.len == 300);
  free(bb.data);
  return 0;
}
