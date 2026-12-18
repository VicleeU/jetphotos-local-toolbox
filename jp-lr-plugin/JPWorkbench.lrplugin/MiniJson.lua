--[[
  JPWorkbench.lrplugin · MiniJson.lua
  Minimal JSON encoder/decoder for Lua 5.1 (Lightroom SDK runtime: no io/json libs).
  - encode: nil/null, boolean, number, string (with escapes), arrays & objects
  - decode: full recursive descent, \uXXXX basic script range
  Empty Lua tables encode as `{}`; use Json.array() helper if you need `[]`.
--]]

local Json = {}

-- Byte-wise escaping: Lua 5.1 patterns cannot carry an embedded \0 byte
-- (Lightroom runs Lua 5.1, where a NUL inside a pattern truncates it and
-- raises "malformed pattern (missing ']')"), so avoid gsub patterns entirely.
local function escapeString(s)
  s = tostring(s)
  local out = { '"' }
  for i = 1, #s do
    local b = string.byte(s, i)
    if b == 34 then out[#out + 1] = '\\"'
    elseif b == 92 then out[#out + 1] = '\\\\'
    elseif b == 8 then out[#out + 1] = '\\b'
    elseif b == 9 then out[#out + 1] = '\\t'
    elseif b == 10 then out[#out + 1] = '\\n'
    elseif b == 12 then out[#out + 1] = '\\f'
    elseif b == 13 then out[#out + 1] = '\\r'
    elseif b < 32 then out[#out + 1] = string.format('\\u%04x', b)
    else out[#out + 1] = string.char(b)
    end
  end
  out[#out + 1] = '"'
  return table.concat(out)
end

local function isArray(t)
  if getmetatable(t) == Json.__arrayMeta then return true end
  local n = 0
  for k in pairs(t) do
    if type(k) ~= 'number' or k <= 0 or k % 1 ~= 0 then return false end
    if k > n then n = k end
  end
  -- treat any dense 1..n table as array; empty table defaults to object
  return n > 0 and n == #t
end

local function encodeValue(v, seen)
  local tv = type(v)
  if v == nil then
    return 'null'
  elseif tv == 'boolean' then
    return v and 'true' or 'false'
  elseif tv == 'number' then
    if v ~= v or v == math.huge or v == -math.huge then return 'null' end
    if v % 1 == 0 and math.abs(v) < 1e15 then return string.format('%d', v) end
    return string.format('%.10g', v)
  elseif tv == 'string' then
    return escapeString(v)
  elseif tv == 'table' then
    if seen[v] then return 'null' end
    seen[v] = true
    local out = {}
    if isArray(v) then
      for i = 1, #v do out[i] = encodeValue(v[i], seen) end
      seen[v] = nil
      return '[' .. table.concat(out, ',') .. ']'
    else
      for k, val in pairs(v) do
        if type(k) == 'string' or type(k) == 'number' then
          out[#out + 1] = escapeString(tostring(k)) .. ':' .. encodeValue(val, seen)
        end
      end
      seen[v] = nil
      return '{' .. table.concat(out, ',') .. '}'
    end
  end
  return 'null'
end

function Json.encode(v)
  return encodeValue(v, {})
end

Json.__arrayMeta = { __jsontype = 'array' }

function Json.array(t)
  return setmetatable(t or {}, Json.__arrayMeta)
end

-- Decoder ---------------------------------------------------------------

local function skipWs(s, pos)
  local _, e = s:find('^[ \t\r\n]*', pos)
  return (e or pos - 1) + 1
end

local parseValue

local function parseString(s, pos)
  -- s:sub(pos, pos) == '"'
  local out = {}
  local i = pos + 1
  local len = #s
  while i <= len do
    local c = s:sub(i, i)
    if c == '"' then
      return table.concat(out), i + 1
    elseif c == '\\' then
      local n = s:sub(i + 1, i + 1)
      if n == '"' or n == '\\' or n == '/' then out[#out + 1] = n; i = i + 2
      elseif n == 'b' then out[#out + 1] = '\b'; i = i + 2
      elseif n == 'f' then out[#out + 1] = '\f'; i = i + 2
      elseif n == 'n' then out[#out + 1] = '\n'; i = i + 2
      elseif n == 'r' then out[#out + 1] = '\r'; i = i + 2
      elseif n == 't' then out[#out + 1] = '\t'; i = i + 2
      elseif n == 'u' then
        local hex = s:sub(i + 2, i + 5)
        local code = tonumber(hex, 16) or 0
        if code < 128 then
          out[#out + 1] = string.char(code)
        elseif code < 2048 then
          out[#out + 1] = string.char(192 + math.floor(code / 64), 128 + code % 64)
        else
          out[#out + 1] = string.char(
            224 + math.floor(code / 4096),
            128 + math.floor(code % 4096 / 64),
            128 + code % 64
          )
        end
        i = i + 6
      else
        out[#out + 1] = n; i = i + 2
      end
    else
      out[#out + 1] = c
      i = i + 1
    end
  end
  error('json: unterminated string')
end

local function parseNumber(s, pos)
  local start = pos
  local _, e = s:find('^-?%d+%.?%d*[eE]?[+-]?%d*', pos)
  if not e then error('json: bad number at ' .. pos) end
  local num = tonumber(s:sub(start, e))
  if not num then error('json: bad number token') end
  return num, e + 1
end

local function parseArray(s, pos)
  local arr = {}
  local i = skipWs(s, pos + 1)
  if s:sub(i, i) == ']' then return Json.array(arr), i + 1 end
  while true do
    local val
    val, i = parseValue(s, i)
    arr[#arr + 1] = val
    i = skipWs(s, i)
    local c = s:sub(i, i)
    if c == ',' then
      i = skipWs(s, i + 1)
    elseif c == ']' then
      return arr, i + 1
    else
      error('json: expected , or ] at ' .. i)
    end
  end
end

local function parseObject(s, pos)
  local obj = {}
  local i = skipWs(s, pos + 1)
  if s:sub(i, i) == '}' then return obj, i + 1 end
  while true do
    if s:sub(i, i) ~= '"' then error('json: expected key string at ' .. i) end
    local key
    key, i = parseString(s, i)
    i = skipWs(s, i)
    if s:sub(i, i) ~= ':' then error('json: expected : at ' .. i) end
    i = skipWs(s, i + 1)
    local val
    val, i = parseValue(s, i)
    obj[key] = val
    i = skipWs(s, i)
    local c = s:sub(i, i)
    if c == ',' then
      i = skipWs(s, i + 1)
    elseif c == '}' then
      return obj, i + 1
    else
      error('json: expected , or } at ' .. i)
    end
  end
end

parseValue = function(s, pos)
  local i = skipWs(s, pos)
  local c = s:sub(i, i)
  if c == '"' then return parseString(s, i)
  elseif c == '{' then return parseObject(s, i)
  elseif c == '[' then return parseArray(s, i)
  elseif c == 't' and s:sub(i, i + 3) == 'true' then return true, i + 4
  elseif c == 'f' and s:sub(i, i + 4) == 'false' then return false, i + 5
  elseif c == 'n' and s:sub(i, i + 3) == 'null' then return nil, i + 4
  elseif c == '-' or c:match('%d') then return parseNumber(s, i)
  end
  error('json: unexpected character "' .. c .. '" at ' .. i)
end

function Json.decode(text)
  if type(text) ~= 'string' or text == '' then return nil end
  -- strip UTF-8 BOM
  if text:sub(1, 3) == '\239\187\191' then text = text:sub(4) end
  local ok, val, pos = pcall(parseValue, text, 1)
  if not ok then return nil, val end
  return val
end

return Json
