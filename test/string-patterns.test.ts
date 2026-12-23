/**
 * Pattern matching and plain string.find through lua_string_checked.c, which
 * charges them to maxFuel (#116, #145; the charges are tested in
 * limits.test.ts): results and error messages stay those of the server.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { LuaEngine } from "../src/index.js";
import type { CompatProfile } from "../src/types.js";

const PROFILES: (CompatProfile | undefined)[] = [
  undefined,
  "redis-6.2",
  "redis-7.0",
  "redis-7.2",
  "redis-7.4",
  "redis-8.0",
  "valkey-8.0",
  "valkey-9.0",
];

// The replies are those of redis 6.2, 7.0, 7.2, 7.4, 8.0 and valkey 8.0, 9.0,
// which all answer the same.
const SCRIPT = `local out = {}
local function show(...)
  local t = {}
  for i = 1, select('#', ...) do
    local v = select(i, ...)
    t[i] = tostring(type(v) == 'table' and v.err or v)
  end
  return table.concat(t, '|')
end
local function add(name, ...) out[#out + 1] = show(pcall(string[name], ...)) end
add('find', 'key = value', '(%w+)%s*=%s*(%w+)')
add('find', 'hello world', 'o w', 1, true)
add('find', 'hello', 'l+', -2)
add('find', 'abc', '', 10)
add('match', '  trim me  ', '^%s*(.-)%s*$')
add('match', 'x "a\\'b" y', '(["\\'])(.-)%1')
add('match', 'f(a(b)c)(d', '%b()')
add('match', 'THE (quick) fox', '%f[%a]%l+')
add('match', 'a]b', '[]]()')
add('match', string.rep('a', 32), string.rep('(a?)', 32))
add('gsub', 'hello', '', '-')
add('gsub', 'abc', '%w', '%0%0', 2)
add('gsub', 'abc', '(a)(b)', '%2%1')
add('gsub', 'a b', '%a', {a = 1, b = false})
add('gsub', 'a b', '%a', function(c) return c == 'a' and 'x' or nil end)
add('gsub', 'one two', '%a+', function(w) return (w:gsub('.', '%0.')) end)
add('find', 'a', '[a')
add('find', 'a', '[')
add('find', 'a', '%')
add('find', 'a', '(a')
add('find', 'a', 'a)')
add('find', 'a', '%1')
add('find', 'a', '(a%1)')
add('find', 'a', '%b')
add('find', 'a', '%bx')
add('find', 'a', '%f')
add('find', 'a', '%fa')
add('match', 'a', string.rep('()', 33))
add('gsub', 'abc', 'b', '%2')
add('gsub', 'abc', 'b', true)
add('gsub', 'abc', 'b', function() return {} end)
add('gsub', 'abc', 'b', function() error('in callback') end)
add('gsub', 'abc')
add('find', 'a', {})
add('gmatch', nil, 'a')
out[#out + 1] = show(pcall(function() return ('x'):find('[a') end))
out[#out + 1] = show(pcall(function() for w in ('x'):gmatch('%') do end end))
out[#out + 1] = show(pcall(function() return string.gsub('x', '%f', '') end))
local words = {}
for w in ('one  two;three'):gmatch('%a+') do words[#words + 1] = w end
for i in ('ab'):gmatch('()') do words[#words + 1] = i end
out[#out + 1] = show(unpack(words))
out[#out + 1] = show(string.gfind == string.gmatch)

-- 1000 random patterns, most of them odd and many of them malformed: a digest
-- of all results and error messages for each 200.
local seed = 116
local function random(list)
  seed = (seed * 1103515245 + 12345) % 2147483648
  return list[math.floor(seed / 65536) % #list + 1]
end
local items = {'a', 'b', '.', '%a', '%s', '%d', '%S', '[ab]', '[^a]', '[a-c%d]', '[%w_]', '(', ')', '(', ')',
  '()', '%1', '%2', '%b()', '%f[%w]', '%f[%s]', '%.', '\\0', '$', '^', '[', ']', '%', 'l'}
local repeats = {'', '', '', '', '*', '+', '-', '?'}
for batch = 1, 5 do
  local digest = ''
  for i = 1, 200 do
    local p = {}
    for j = 1, random({1, 2, 3, 4, 5, 6, 7}) do p[j] = random(items) .. random(repeats) end
    p = table.concat(p)
    for _, s in ipairs({'abba (ab) 12', 'a\\0b l.l b2'}) do
      digest = redis.sha1hex(table.concat({
        digest, p,
        show(pcall(string.find, s, p)), show(pcall(string.match, s, p, 3)),
        show(pcall(string.gsub, s, p, '<%0%1>')), show(pcall(string.gsub, s, p, function(a) return a == 'a' and 'x' end)),
        show(pcall(function()
          local all = {}
          for a, b in string.gmatch(s, p) do all[#all + 1] = tostring(a) .. ',' .. tostring(b) end
          return unpack(all)
        end)),
      }, '\\n'))
    end
  end
  out[#out + 1] = digest
end
-- Where a set ends: an escaped ] and a ] that comes first do not end it.
add('find', 'a]', '[%]]')
add('find', 'a', '[a%]')
add('find', 'a%', '[a%%]+')
add('find', 'a]b', '[^]]+', 2)
add('find', 'a', '[]')
add('find', 'a', '[^]')
add('find', 'a', '[a%')
add('find', 'a]', '%f[%]]')
-- Back-references: equal, different at one byte, or longer than the rest.
for _, second in ipairs({'0123456789abcdefghij', 'x123456789abcdefghij', '0123456x89abcdefghij',
  '01234567x9abcdefghij', '0123456789abcdefghix', '0123456789abcdefghi', '0123456789\\0bcdefghij'}) do
  add('find', '<0123456789abcdefghij>' .. second, '<(.-)>%1')
end
out[#out + 1] = show((string.find('ab\\0\\255cdefgh,ab\\0\\255cdefgh', '(.-),%1')))
out[#out + 1] = show((string.find('ab\\0\\255cdefgh,ab\\0\\254cdefgh', '^(.-),%1')))
add('find', 'aXbXa', '(a)X(b)X%1')
add('find', 'abc', '()%1')
add('find', 'abXcdeXcde', '(ab)X(cde)X%2')
-- The bytes behind the subject are not compared: the first is a NUL.
add('find', 'a\\0a', '^(..)%1')
return out
`;
const REPLY = [
  "true|1|11|key|value",
  "true|5|7",
  "true|4|4",
  "true|4|3",
  "true|trim me",
  "true|\"|a'b",
  "true|(a(b)c)",
  "true|quick",
  "true|3",
  "true|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a",
  "true|-h-e-l-l-o-|6",
  "true|aabbc|2",
  "true|bac|1",
  "true|1 b|2",
  "true|x b|2",
  "true|o.n.e. t.w.o.|2",
  "false|malformed pattern (missing ']')",
  "false|malformed pattern (missing ']')",
  "false|malformed pattern (ends with '%')",
  "false|unfinished capture",
  "true|nil",
  "false|invalid capture index",
  "false|invalid capture index",
  "false|unbalanced pattern",
  "false|unbalanced pattern",
  "false|missing '[' after '%f' in pattern",
  "false|missing '[' after '%f' in pattern",
  "false|too many captures",
  "false|invalid capture index",
  "false|bad argument #3 to '?' (string/function/table expected)",
  "false|invalid replacement value (a table)",
  "false|user_script:42: in callback",
  "false|bad argument #2 to '?' (string expected, got no value)",
  "false|bad argument #2 to '?' (string expected, got table)",
  "false|bad argument #1 to '?' (string expected, got nil)",
  "false|user_script:46: malformed pattern (missing ']')",
  "false|user_script:47: malformed pattern (ends with '%')",
  "false|user_script:48: missing '[' after '%f' in pattern",
  "one|two|three|1|2|3",
  "true",
  "378a4388311616a4c473799aa76d747aee6654d0",
  "4c51d3e04c980ea95170745faefd7a0b6b1aa087",
  "b830f56bbe118fb8ed54aa20eb59045fe04bc2e0",
  "1c5a5a375b2dbf187fd819cdff6aaa305fcf482e",
  "d8e977ff6b179b827bd8f1e38c7dfa7bb1d486d0",
  "true|2|2",
  "false|malformed pattern (missing ']')",
  "true|1|2",
  "true|3|3",
  "false|malformed pattern (missing ']')",
  "false|malformed pattern (missing ']')",
  "false|malformed pattern (missing ']')",
  "true|2|1",
  "true|1|42|0123456789abcdefghij",
  "true|nil",
  "true|nil",
  "true|nil",
  "true|nil",
  "true|nil",
  "true|nil",
  "1",
  "nil",
  "true|1|5|a|b",
  "true|nil",
  "true|1|10|ab|cde",
  "true|nil",
];

for (const profile of PROFILES) {
  test(`string patterns (${profile ?? "default"}): results and errors are the server's`, async () => {
    const reply = (await LuaEngine.createStandalone({ profile })).eval(SCRIPT);
    assert.ok(Array.isArray(reply), `expected an array, got ${JSON.stringify(reply)}`);
    assert.deepEqual(reply.map(String), REPLY);
  });
}

// The replies are those of the same seven servers, which all answer the same.
const PLAIN_SCRIPT = `local out = {}
local function show(...)
  local t = {}
  for i = 1, select('#', ...) do t[i] = tostring((select(i, ...))) end
  return table.concat(t, '|')
end
local function add(...) out[#out + 1] = show(pcall(string.find, ...)) end
add('hello world', 'o w', 1, true)
add('hello world', 'o w')
add('a.b', '.', 1, true)
add('a', '[', 1, true)
add('hello', 'l', -2, true)
add('hello', 'lo', -1, true)
add('abc', '', 1, true)
add('abc', '', 10, true)
add('', '', 1, true)
add('', 'a', 1, true)
add('abc', 'abcd', 1, true)
add('abc', 'c', 3, true)
add('abc', 'abc', 2, true)
add('a\\0b\\0c', '\\0c', 1, true)
add('a\\0b\\255\\254', '\\255\\254', 1, true)
add('aaaaaaaaaaaaaaab', 'aaaaaaaab', 1, true)
add('aaaaaaaaaaaaaaab', 'aaaaaaaac', 1, true)
add(string.rep('ab', 5000) .. 'b', 'abb', 1, true)
add('x', nil, 1, true)
add('x', {}, 1, true)

-- 2000 random searches in strings of few different bytes, so that most partial
-- matches are long: a digest of all results.
local seed = 145
local function random(n)
  seed = (seed * 1103515245 + 12345) % 2147483648
  return math.floor(seed / 65536) % n
end
local function bytes(n, kinds)
  local t = {}
  for i = 1, n do t[i] = random(12) == 0 and string.char(random(kinds) * 85) or 'a' end
  return table.concat(t)
end
local digest = ''
for i = 1, 2000 do
  local s = bytes(random(200), 4)
  local from = random(#s + 1)
  local p = random(2) == 0 and bytes(random(40), 4) or s:sub(from + 1, from + random(40))
  digest = redis.sha1hex(digest .. show(s:find(p, random(20) - 9, true)) .. show(s:find(p, 1, true)))
end
out[#out + 1] = digest
return out
`;
const PLAIN_REPLY = [
  "true|5|7",
  "true|5|7",
  "true|2|2",
  "true|nil",
  "true|4|4",
  "true|nil",
  "true|1|0",
  "true|4|3",
  "true|1|0",
  "true|nil",
  "true|nil",
  "true|3|3",
  "true|nil",
  "true|4|5",
  "true|4|5",
  "true|8|16",
  "true|nil",
  "true|9999|10001",
  "false|bad argument #2 to '?' (string expected, got nil)",
  "false|bad argument #2 to '?' (string expected, got table)",
  "2a87a12490f67c0b391293b984047053d73938af",
];

for (const profile of PROFILES) {
  test(`plain string.find (${profile ?? "default"}): results and errors are the server's`, async () => {
    const reply = (await LuaEngine.createStandalone({ profile })).eval(PLAIN_SCRIPT);
    assert.ok(Array.isArray(reply), `expected an array, got ${JSON.stringify(reply)}`);
    assert.deepEqual(reply.map(String), PLAIN_REPLY);
  });
}
