--[[
  JPWorkbench.lrplugin · EnhanceView.lua
  v1.0.4 · LR 内检查视图（J网 CFD 同款增强视图）

  原理：不碰像素、不覆盖预览——把桌面端逐图计算的「分通道均衡化色调曲线」
  写入照片的 Develop 设置（ToneCurvePV2012Red/Green/Blue），LR 主视口立即
  变成除尘检查视图。视图是渲染管线的一部分，修复工具（heal/clone）在此
  视图下完全可用，修复结果同样经过均衡化曲线渲染——修完当场可见。
  关闭时逐 key 还原开启前保存的原值（与 PreviewExport 的镜头矫正
  关闭/恢复同一模式）。

  曲线点格式自适应：SDK 对 ToneCurvePV2012* 的点元素可能是 {x=,y=} 字段表
  也可能是 {x,y} 双元素数组；先探测当前值的形状，写入后读回校验，未生效则
  换另一种形状重试（最多两次）。
--]]

local LrApplication = import 'LrApplication'
local LrFileUtils = import 'LrFileUtils'
local LrPathUtils = import 'LrPathUtils'
local LrTasks = import 'LrTasks'

local pcall = LrTasks.pcall or pcall

local BridgeDaemon = require 'BridgeDaemon'

local M = {}

local function log(msg)
  pcall(function()
    local dir = LrPathUtils.child(LrPathUtils.getStandardFilePath('home'), '.jp-toolbox')
    if not LrFileUtils.exists(dir) then LrFileUtils.createAllDirectories(dir) end
    local f = io.open(LrPathUtils.child(dir, 'lr-plugin.log'), 'a')
    if f then
      f:write(os.date('%Y-%m-%d %H:%M:%S ') .. '[enhance] ' .. tostring(msg) .. '\n')
      f:close()
    end
  end)
end

local TOUCH_KEYS = {
  'ToneCurvePV2012', 'ToneCurvePV2012Red', 'ToneCurvePV2012Green', 'ToneCurvePV2012Blue',
  'ToneCurveName2012', 'DehazeAmount', 'Clarity2012', 'TextureAmount'
}
local DEFAULT_CURVE = { { 0, 0 }, { 64, 64 }, { 128, 128 }, { 192, 192 }, { 255, 255 } }

local lastState = {}

local function findPhoto(params)
  local photo = BridgeDaemon.findPhotoByPath(params.rawPath)
  if not photo then photo = BridgeDaemon.findPhotoById(params.photoId) end
  return photo
end

--- 读取 develop 设置（yield 安全）
local function getDs(photo)
  local ok, ds = pcall(function() return photo:getDevelopSettings() end)
  if ok and type(ds) == 'table' then return ds end
  return nil
end

--- 探测当前曲线点的形状：'pair'（{x,y} 数组）或 'xy'（{x=,y=} 字段表）
local function detectShape(sample)
  if type(sample) == 'table' and type(sample[1]) == 'table' then
    if sample[1][1] ~= nil then return 'pair' end
    if sample[1].x ~= nil then return 'xy' end
  end
  return 'pair'
end

--- 归一化桌面端发来的点列表（兼容 [[x,y],...] 与 [{x=,y=},...] 两种 JSON 形状）
local function normPoints(list)
  if type(list) ~= 'table' or #list < 2 then return nil end
  local out = {}
  for i = 1, #list do
    local pt = list[i]
    local x, y
    if type(pt) == 'table' then
      if type(pt.x) == 'number' then x, y = pt.x, pt.y
      else x, y = tonumber(pt[1]), tonumber(pt[2]) end
    else
      x, y = tonumber(pt), nil
    end
    if not x or not y then return nil end
    out[#out + 1] = { x = x, y = y }
  end
  return out
end

local function shapePoints(points, shape)
  local out = {}
  for i = 1, #points do
    local pt = points[i]
    if shape == 'pair' then out[i] = { pt.x, pt.y }
    else out[i] = { x = pt.x, y = pt.y } end
  end
  return out
end

--- 曲线点转日志字符串（兼容 pair / xy 两种形状）
local function ptStr(pt)
  if type(pt) ~= 'table' then return tostring(pt) end
  if pt.x ~= nil then return '(' .. tostring(pt.x) .. ',' .. tostring(pt.y) .. ')' end
  return '(' .. tostring(pt[1]) .. ',' .. tostring(pt[2]) .. ')'
end

--- 桌面端 curves：{ master?, r?, g?, b? } → 归一化点集列表
local function buildCurveSettings(curves)
  if type(curves) ~= 'table' then return nil end
  local wanted = {
    { key = 'ToneCurvePV2012Red',   pts = normPoints(curves.r or curves.red) },
    { key = 'ToneCurvePV2012Green', pts = normPoints(curves.g or curves.green) },
    { key = 'ToneCurvePV2012Blue',  pts = normPoints(curves.b or curves.blue) },
    { key = 'ToneCurvePV2012',      pts = normPoints(curves.master or curves.m) }
  }
  local out = {}
  for _, it in ipairs(wanted) do
    if it.pts then out[#out + 1] = it end
  end
  if #out == 0 then return nil end
  return out
end

--- 开启检查视图
local function applyEnhance(photo, params, catalog)
  local ds = getDs(photo)
  if not ds then return { ok = false, error = 'no_settings' } end
  local wanted = buildCurveSettings(params.curves or {})
  if not wanted then return { ok = false, error = 'no_curves' } end

  -- 保存将被触碰的原值；缺失的 key 用 false 哨兵（JSON 可传输）
  local orig = {}
  for _, k in ipairs(TOUCH_KEYS) do
    orig[k] = (ds[k] ~= nil) and ds[k] or false
  end

  local shape = detectShape(ds.ToneCurvePV2012)
  local otherShape = (shape == 'pair') and 'xy' or 'pair'

  -- 局部对比度增益（配合均衡化曲线把脏点推到肉眼可见）：保存原值后覆盖
  local boost = type(params.boost) == 'table' and params.boost or nil
  local function boostApply()
    if not boost then return nil end
    local b = {}
    if boost.dehaze ~= nil then b.DehazeAmount = tonumber(boost.dehaze) or 0 end
    if boost.clarity ~= nil then b.Clarity2012 = tonumber(boost.clarity) or 0 end
    if boost.texture ~= nil then b.TextureAmount = tonumber(boost.texture) or 0 end
    return next(b) ~= nil and b or nil
  end

  -- 读回单个曲线 key 的诊断摘要（点数 + 端点）
  local function keyDiag(d, key)
    if not d then return key .. '=nil(ds)' end
    local v = d[key]
    if type(v) ~= 'table' then return key .. '=' .. tostring(v == nil and 'MISSING' or v) end
    if #v < 1 then return key .. '[0]' end
    return key .. '[' .. tostring(#v) .. '] ' .. ptStr(v[1]) .. '..' .. ptStr(v[#v])
  end

  -- 生效判定：点数一致，或端点内容与我们写入的相等（LR 可能合并/规范化中间点）
  local function curveEffective(d, it)
    local v = d and d[it.key]
    if type(v) ~= 'table' or #v < 2 then return false end
    if #v == #it.pts then return true end
    local sent1, sentN = it.pts[1], it.pts[#it.pts]
    local got1, gotN = v[1], v[#v]
    local function yOf(p) if type(p) ~= 'table' then return nil end return (p.y ~= nil) and p.y or p[2] end
    local function xOf(p) if type(p) ~= 'table' then return nil end return (p.x ~= nil) and p.x or p[1] end
    return xOf(got1) == sent1.x and xOf(gotN) == sentN.x
      and yOf(got1) ~= nil and yOf(gotN) ~= nil
      and math.abs(tonumber(yOf(got1)) - sent1.y) <= 1
      and math.abs(tonumber(yOf(gotN)) - sentN.y) <= 1
  end

  local lastErr = nil
  -- 三次尝试：1) 探测形状+boost  2) 探测形状、去掉 boost（排除增益 key 被拒导致整体失效）
  -- 3) 换另一种点形状、去掉 boost
  local attempts = {
    { sh = shape,     useBoost = true },
    { sh = shape,     useBoost = false },
    { sh = otherShape, useBoost = false }
  }
  local bset = boostApply()
  for ai, at in ipairs(attempts) do
    local apply = { ToneCurveName2012 = 'Custom' }
    for _, it in ipairs(wanted) do
      apply[it.key] = shapePoints(it.pts, at.sh)
    end
    if at.useBoost and bset then
      for k, v in pairs(bset) do apply[k] = v end
    end
    local okW, errW = pcall(function()
      catalog:withWriteAccessDo(
        tostring(params.historyTitle or '图片试车台检查视图 (开)'),
        function() photo:applyDevelopSettings(apply) end,
        { timeout = 15 })
    end)
    if okW then
      -- 读回校验：LR 提交可能有延迟，先等 0.2s，不生效再等 0.4s 复读一次
      LrTasks.sleep(0.2)
      local ds2 = getDs(photo)
      local effective = false
      if ds2 then
        for _, it in ipairs(wanted) do
          if curveEffective(ds2, it) then effective = true end
        end
      end
      if not effective then
        LrTasks.sleep(0.4)
        ds2 = getDs(photo)
        if ds2 then
          for _, it in ipairs(wanted) do
            if curveEffective(ds2, it) then effective = true end
          end
        end
      end
      if effective then
        local id = tostring(photo.localIdentifier)
        lastState[id] = { orig = orig }
        log('enhance on, attempt=' .. tostring(ai) .. ', shape=' .. tostring(at.sh)
          .. ', keys=' .. tostring(#wanted)
          .. (at.useBoost and bset and ', boost=on' or ', boost=off')
          .. ' | ' .. keyDiag(ds2, 'ToneCurvePV2012') .. ' ; ' .. keyDiag(ds2, 'ToneCurvePV2012Red'))
        return { ok = true, shape = at.sh, orig = orig, photoId = id }
      end
      lastErr = 'curve_not_effective(attempt=' .. tostring(ai) .. ',shape=' .. tostring(at.sh)
        .. ',boost=' .. tostring(at.useBoost and bset ~= nil) .. ')'
      -- 失败必须留痕：记录读回到的每个相关 key 的实际内容，下次一眼定位
      local sentM = nil
      for _, it in ipairs(wanted) do
        if it.key == 'ToneCurvePV2012' then sentM = it.pts end
      end
      local sentTxt = 'sent=none'
      if sentM then
        sentTxt = 'sent master[' .. tostring(#sentM) .. '] ' .. ptStr({ sentM[1].x, sentM[1].y })
          .. '..' .. ptStr({ sentM[#sentM].x, sentM[#sentM].y })
      end
      log('FAILED ' .. lastErr
        .. ' | ' .. sentTxt
        .. ' | got: ' .. keyDiag(ds2, 'ToneCurvePV2012') .. ' ; ' .. keyDiag(ds2, 'ToneCurvePV2012Red')
        .. ' ; ' .. keyDiag(ds2, 'ToneCurvePV2012Green') .. ' ; ' .. keyDiag(ds2, 'ToneCurvePV2012Blue')
        .. ' ; ' .. keyDiag(ds2, 'ToneCurveName2012')
        .. ' ; orig: ' .. keyDiag({ ToneCurvePV2012 = orig.ToneCurvePV2012 }, 'ToneCurvePV2012'))
    else
      lastErr = 'write_failed:' .. tostring(errW)
      log('FAILED ' .. lastErr)
    end
  end
  return { ok = false, error = lastErr or 'enhance_failed' }
end

--- 关闭检查视图：逐 key 还原（false 哨兵 → 写默认线性曲线）
local function restoreEnhance(photo, params, catalog)
  local id = tostring(photo.localIdentifier)
  local orig = nil
  if type(params.orig) == 'table' then orig = params.orig end
  if not orig and lastState[id] then orig = lastState[id].orig end
  if type(orig) ~= 'table' then return { ok = false, error = 'no_previous_state' } end

  local restore = {}
  for _, k in ipairs(TOUCH_KEYS) do
    local v = orig[k]
    if v == false or v == nil then
      if k ~= 'ToneCurveName2012' and k:sub(1, 10) == 'ToneCurveP' then
        restore[k] = shapePoints(DEFAULT_CURVE, detectShape(nil))
      elseif k == 'DehazeAmount' or k == 'Clarity2012' or k == 'TextureAmount' then
        restore[k] = 0  -- 增益滑块原本未启用 → 归零
      end
    elseif type(v) == 'table' or type(v) == 'string' or type(v) == 'number' then
      restore[k] = v
    end
  end
  if next(restore) == nil then return { ok = true, note = 'nothing_to_restore' } end

  local okW, errW = pcall(function()
    catalog:withWriteAccessDo(
      tostring(params.historyTitle or '图片试车台检查视图 (关)'),
      function() photo:applyDevelopSettings(restore) end,
      { timeout = 15 })
  end)
  if not okW then
    return { ok = false, error = 'restore_failed:' .. tostring(errW) }
  end
  LrTasks.sleep(0.2)
  lastState[id] = nil
  log('enhance restored, keys=' .. tostring(#TOUCH_KEYS))
  return { ok = true, photoId = id }
end

function M.handle(params)
  local p = params or {}
  local catalog = LrApplication.activeCatalog()
  if not catalog then return { ok = false, error = 'no_catalog' } end
  local photo = findPhoto(p)
  if not photo then return { ok = false, error = 'photo_not_found' } end
  if p.on == false or p.on == 'false' or p.on == 0 then
    return restoreEnhance(photo, p, catalog)
  end
  return applyEnhance(photo, p, catalog)
end

--- 供测试/诊断使用
M._lastState = lastState

return M
