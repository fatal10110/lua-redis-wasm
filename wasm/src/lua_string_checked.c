/* Lua's string library with the pattern matcher charged to the fuel budget.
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
 * messages are too. string.find, match, gmatch, gfind and gsub all go through it.
 *
 * A plain string.find (no special characters, or plain = true) does not use the
 * matcher and is not charged, like other C functions (see docs/limits.md). */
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

/* Bytes of a [set] or of a compared capture that count as one step. */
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
 * first three and the next two functions the others.
 *
 * classend(), which returned `end`, has read the pattern item from `p`. */
static const char *charged_classend(lua_State *L, const char *p, const char *end) {
  charge_steps(L, 1 + (size_t)(end - p) / BYTES_PER_STEP);
  return end;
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

/* match_capture() is about to compare a capture with the rest of the subject,
 * which it does if the capture is not longer. */
static void charge_match_capture(lua_State *L, ptrdiff_t len, ptrdiff_t rest) {
  if ((size_t)rest >= (size_t)len) {
    charge_steps(L, 1 + (size_t)len / BYTES_PER_STEP);
  }
}

/* A macro named like a function also expands where the function is declared or
 * defined. There its last argument is a parameter declaration, which starts with
 * `const` or `int`, and in a call it is an expression. HOOKED(name, DECL_##last)
 * expands to name_DECLARED in the first case and to name_CALLED in the second. */
#define DECL_const ~, _DECLARED,
#define DECL_int ~, _DECLARED,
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
#define classend_CALLED(ms, p) charged_classend((ms)->L, p, classend(ms, p))

#define matchbalance(ms, s, p) HOOKED(matchbalance, DECL_##p)(ms, s, p)
#define matchbalance_DECLARED(ms, s, p) matchbalance(ms, s, p)
#define matchbalance_CALLED(ms, s, p) \
  charged_matchbalance((ms)->L, s, p, (ms)->src_end, matchbalance(ms, s, p))

/* check_capture raises match_capture's own error for a bad index. */
#define match_capture(ms, s, l) HOOKED(match_capture, DECL_##l)(ms, s, l)
#define match_capture_DECLARED(ms, s, l) match_capture(ms, s, l)
#define match_capture_CALLED(ms, s, l)                                                   \
  (charge_match_capture((ms)->L, (ms)->capture[check_capture(ms, l)].len,                \
                        (ms)->src_end - (s)),                                            \
   match_capture(ms, s, l))

/* gsub's replacement string (argument 3), read once per match: a long one made
 * of empty captures costs time but adds nothing to the result. */
#define add_s(ms, b, s, e) HOOKED(add_s, DECL_##e)(ms, b, s, e)
#define add_s_DECLARED(ms, b, s, e) add_s(ms, b, s, e)
#define add_s_CALLED(ms, b, s, e) \
  (charge_steps((ms)->L, lua_objlen((ms)->L, 3)), add_s(ms, b, s, e))

#include "lstrlib.c"
