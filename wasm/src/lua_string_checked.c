/* Lua's string library with pattern matching and string.find charged to the fuel
 * budget.
 *
 * The matcher of the vendored lstrlib.c (vendor/valkey/deps/lua/src, not
 * modified here) backtracks without a bound: a pattern such as 'a*a*a*b' takes
 * time exponential in its length. It is one C call, so the VM's count hook does
 * not run and a script of a few instructions could block the thread for hours
 * under any maxFuel (#116).
 *
 * So compile lstrlib.c with macros around its static matcher functions. Each
 * call first (or, for a scan, right after) counts what it costs in matcher
 * steps, and every STEPS_PER_CHARGE steps charge the budget like FUEL_HOOK_STEP
 * instructions. The matcher's code is the vendored one, so its results and error
 * messages are too; only the end of a [set] is found, and a back-reference compared,
 * by copies: charged_set_end and charged_match_capture. string.find, match, gmatch,
 * gfind and gsub all go through it.
 *
 * A plain string.find (no special characters, or plain = true) does not use the
 * matcher but lmemfind, which can take the product of the two lengths (#145). It
 * is replaced by charged_lmemfind below. */
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "lua.h"

#include "redis_api.h"

/* Matcher steps that cost as much fuel as one VM instruction. The default
 * budget is then 100 million steps: an ordinary pattern takes 1 to 15 steps per
 * byte of the subject, so it can pass over at least 6 MB, and a pattern that
 * backtracks is killed after 0.1 to 2 seconds. */
#define STEPS_PER_INSTRUCTION 10
#define STEPS_PER_CHARGE (FUEL_HOOK_STEP * STEPS_PER_INSTRUCTION)

/* Bytes of a [set], of a compared capture or of a plain search that count as one
 * step. */
#define BYTES_PER_STEP 8

/* Steps not charged yet. Kept from one call to the next, so that many short
 * matches are charged as well. */
static size_t g_steps = 0;

/* Called by runtime.c when it refills the budget, so that what a script can do
 * does not depend on the script before it. */
void reset_pattern_steps(void) {
  g_steps = 0;
}

static void charge_steps(lua_State *L, size_t steps) {
  g_steps += steps;
  while (g_steps >= STEPS_PER_CHARGE) {
    g_steps -= STEPS_PER_CHARGE;
    charge_fuel_step(L); /* raises the kill when the budget is spent */
  }
}

/* match() goes on to the next pattern item without calling itself after a single
 * item, `x?`, %f, %b and %1. Each of these must cost at least one step, however
 * short it is, or a pattern of many such items is free: this function covers the
 * first three, charged_matchbalance and charged_match_capture the others.
 *
 * classend() or charged_set_end(), which returned `end`, has read the pattern item
 * from `p`. */
static const char *charged_classend(lua_State *L, const char *p, const char *end) {
  charge_steps(L, 1 + (size_t)(end - p) / BYTES_PER_STEP);
  return end;
}

/* The end of the [set] at `p`, found as classend() does it. NULL if `p` is not at a
 * set, or if the set is never closed. classend() raises an error for the latter
 * once it has read the rest of the pattern, and a script can catch that and go on,
 * so the bytes are charged here. */
static const char *charged_set_end(lua_State *L, const char *p) {
  const char *start = p;
  if (*p++ != '[') {
    return NULL;
  }
  if (*p == '^') {
    p++;
  }
  do {
    if (*p == '\0') {
      charge_steps(L, (size_t)(p - start) / BYTES_PER_STEP);
      return NULL;
    }
    if (*(p++) == '%' && *p != '\0') {
      p++;
    }
  } while (*p != ']');
  return p + 1;
}

/* matchbalance() returned `res`: it has scanned from `s` to there, or to the end
 * of the subject; nothing if `s` is not at the opening character. */
static const char *charged_matchbalance(lua_State *L, const char *s, const char *p,
                                        const char *src_end, const char *res) {
  if (*s == *p) {
    charge_steps(L, (size_t)((res ? res : src_end) - s));
  }
  return res;
}

/* The length of the common start of `a` and `b`, which both have `len` bytes. */
static size_t common_prefix(const char *a, const char *b, size_t len) {
  size_t i = 0;
  for (; len - i >= sizeof(uint64_t); i += sizeof(uint64_t)) {
    uint64_t x, y;
    memcpy(&x, a + i, sizeof(x));
    memcpy(&y, b + i, sizeof(y));
    if (x != y) {
      break;
    }
  }
  while (i < len && a[i] == b[i]) {
    i++;
  }
  return i;
}

/* The comparison of match_capture(): the capture of `len` bytes at `init` with the
 * subject at `s`. Returns the end of the match, or NULL. As in charged_lmemfind,
 * memcmp is replaced to charge the bytes that were equal, plus one step: a long
 * capture that differs at once costs next to nothing. The `len` of a position
 * capture is negative and, as size_t, longer than any subject. */
static const char *charged_match_capture(lua_State *L, const char *init, ptrdiff_t len,
                                         const char *s, const char *src_end) {
  if ((size_t)(src_end - s) < (size_t)len) {
    return NULL;
  }
  size_t equal = common_prefix(init, s, (size_t)len);
  charge_steps(L, 1 + equal / BYTES_PER_STEP);
  return equal == (size_t)len ? s + len : NULL;
}

/* lmemfind() of lstrlib.c, charged for the bytes it really looks at: how far a
 * comparison gets is known only once it is made, and memcmp does not tell. So
 * this is a copy of that function with memcmp replaced and the charges added: the
 * bytes passed over in search of the first character of `s2`, and one step plus
 * the bytes that were equal for each place where it was found. */
static const char *charged_lmemfind(lua_State *L, const char *s1, size_t l1, const char *s2,
                                    size_t l2) {
  if (l2 == 0) {
    return s1;
  }
  if (l2 > l1) {
    return NULL;
  }
  l2--;
  l1 -= l2; /* the places where s2 can start */
  while (l1 > 0) {
    const char *found = memchr(s1, *s2, l1);
    if (found == NULL) {
      charge_steps(L, l1 / BYTES_PER_STEP);
      return NULL;
    }
    size_t equal = common_prefix(found + 1, s2 + 1, l2);
    charge_steps(L, 1 + ((size_t)(found - s1) + equal) / BYTES_PER_STEP);
    if (equal == l2) {
      return found;
    }
    l1 -= (size_t)(found + 1 - s1);
    s1 = found + 1;
  }
  return NULL;
}

/* strpbrk(), which string.find calls without plain = true to look for special
 * characters in the pattern, charged for the bytes it reads. */
static const char *charged_strpbrk(lua_State *L, const char *p, const char *set) {
  size_t len = strcspn(p, set);
  charge_steps(L, len / BYTES_PER_STEP);
  return p[len] != '\0' ? p + len : NULL;
}

/* A macro named like a function also expands where the function is declared or
 * defined. There its last argument is a parameter declaration, which starts with
 * `const`, `int` or `size_t`, and in a call it is an expression.
 * HOOKED(name, DECL_##last) expands to name_DECLARED in the first case and to
 * name_CALLED in the second. */
#define DECL_const ~, _DECLARED,
#define DECL_int ~, _DECLARED,
#define DECL_size_t ~, _DECLARED,
#define SECOND(first, second, ...) second
#define KIND(...) SECOND(__VA_ARGS__, _CALLED, ~)
#define JOIN(name, kind) name##kind
#define JOIN_EXPANDED(name, kind) JOIN(name, kind)
#define HOOKED(name, probe) JOIN_EXPANDED(name, KIND(probe))

/* One step each time the matcher is entered, */
#define match(ms, s, p) HOOKED(match, DECL_##p)(ms, s, p)
#define match_DECLARED(ms, s, p) match(ms, s, p)
#define match_CALLED(ms, s, p) match((charge_steps((ms)->L, 1), (ms)), s, p)

/* one for each character compared with a pattern item, plus the length of the
 * item. Every caller has a MatchState *ms. */
#define singlematch(c, p, ep) HOOKED(singlematch, DECL_##ep)(c, p, ep)
#define singlematch_DECLARED(c, p, ep) singlematch(c, p, ep)
#define singlematch_CALLED(c, p, ep) \
  singlematch((charge_steps(ms->L, 1 + (size_t)((ep) - (p)) / BYTES_PER_STEP), (c)), p, ep)

/* and one for each item read, plus its length: %f reads its [set] right after
 * classend, so that charge stands for both. */
#define classend(ms, p) HOOKED(classend, DECL_##p)(ms, p)
#define classend_DECLARED(ms, p) classend(ms, p)
#define classend_CALLED(ms, p) \
  charged_classend((ms)->L, p, charged_set_end((ms)->L, p) ?: classend(ms, p))

#define matchbalance(ms, s, p) HOOKED(matchbalance, DECL_##p)(ms, s, p)
#define matchbalance_DECLARED(ms, s, p) matchbalance(ms, s, p)
#define matchbalance_CALLED(ms, s, p) \
  charged_matchbalance((ms)->L, s, p, (ms)->src_end, matchbalance(ms, s, p))

/* check_capture raises match_capture's own error for a bad index. The vendored
 * function stays without a caller. */
#define match_capture(ms, s, l) HOOKED(match_capture, DECL_##l)(ms, s, l)
#define match_capture_DECLARED(ms, s, l) __attribute__((unused)) match_capture(ms, s, l)
#define match_capture_CALLED(ms, s, l)                                       \
  charged_match_capture((ms)->L, (ms)->capture[check_capture(ms, l)].init,   \
                        (ms)->capture[check_capture(ms, l)].len, s, (ms)->src_end)

/* gsub's replacement string (argument 3), read once per match: a long one made
 * of empty captures costs time but adds nothing to the result. */
#define add_s(ms, b, s, e) HOOKED(add_s, DECL_##e)(ms, b, s, e)
#define add_s_DECLARED(ms, b, s, e) add_s(ms, b, s, e)
#define add_s_CALLED(ms, b, s, e) \
  (charge_steps((ms)->L, lua_objlen((ms)->L, 3)), add_s(ms, b, s, e))

/* Its one caller, str_find_aux, has a lua_State *L. The vendored function stays
 * without a caller. */
#define lmemfind(s1, l1, s2, l2) HOOKED(lmemfind, DECL_##l2)(s1, l1, s2, l2)
#define lmemfind_DECLARED(s1, l1, s2, l2) __attribute__((unused)) lmemfind(s1, l1, s2, l2)
#define lmemfind_CALLED(s1, l1, s2, l2) charged_lmemfind(L, s1, l1, s2, l2)

/* Called in str_find_aux only. */
#undef strpbrk
#define strpbrk(p, set) charged_strpbrk(L, p, set)

#include "lstrlib.c"
