#!/bin/zsh
# 图片试车台 · 交接自检脚本
# 用法：./check.sh            （全部检查）
#       ./check.sh syntax     （只查语法）
#       ./check.sh relay      （只查中转）
#       ./check.sh ui         （只跑无头 UI 冒烟）
#       ./check.sh stats      （只查统计台引擎同步与契约）
#
# 退出码 0 = 全通过。任何一项失败都会打印 FAIL 并置退出码 1。

set -u
ROOT="$(cd "$(dirname "$0")" && pwd)"
TOOL="$ROOT/jetphotos-tools/index.html"
RELAY_HEALTH="${JP_RELAY_HEALTH:-https://jp-img-check.app.workbuddy.host/health?sharecode=EBQ2IOYQEW}"
if [[ -z "${JP_CHROME:-}" ]]; then
  for _c in \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"; do
    [[ -x "$_c" ]] && CHROME="$_c" && break
  done
else
  CHROME="$JP_CHROME"
fi
CHROME="${CHROME:-}"
WHAT="${1:-all}"
FAIL=0

ok()   { print -r -- "  OK   $*" }
bad()  { print -r -- "  FAIL $*"; FAIL=1 }
head_() { print -r -- ""; print -r -- "== $* ==" }

# ---------- 1. 语法 ----------
if [[ "$WHAT" == "all" || "$WHAT" == "syntax" ]]; then
  head_ "语法检查（index.html 内联脚本）"
  if [[ ! -f "$TOOL" ]]; then
    bad "找不到 $TOOL"
  else
    TMP=$(mktemp -d)
    python3 - "$TOOL" "$TMP/app.js" <<'PY'
import re, sys
src = open(sys.argv[1], encoding='utf-8').read()
blocks = re.findall(r'<script[^>]*>(.*?)</script>', src, re.S)
open(sys.argv[2], 'w', encoding='utf-8').write("\n;\n".join(blocks))
print(f"  内联脚本 {len(blocks)} 段，共 {sum(len(b) for b in blocks)} 字符")
PY
    if node --check "$TMP/app.js" 2>/tmp/jp_syntax.err; then
      ok "node --check 通过"
    else
      bad "node --check 失败：$(head -3 /tmp/jp_syntax.err)"
    fi
    rm -rf "$TMP"
  fi
fi

# ---------- 2. 中转 ----------
if [[ "$WHAT" == "all" || "$WHAT" == "relay" ]]; then
  head_ "上传中转（云端沙箱，冷启动可能先 502）"
  CODE=""
  for i in 1 2 3; do
    BODY=$(curl -s -m 40 "$RELAY_HEALTH" 2>/dev/null)
    CODE=$(print -r -- "$BODY" | python3 -c 'import sys,json;
try:
    d=json.load(sys.stdin); print("200" if d.get("ok") else "bad-json")
except Exception: print("no-json")' 2>/dev/null)
    [[ "$CODE" == "200" ]] && break
    sleep 2
  done
  if [[ "$CODE" == "200" ]]; then
    ok "中转在线：$BODY"
  else
    bad "中转无响应（$CODE）。多半是沙箱被回收，需要重新发布 jp-relay；见 HANDOVER.md 第 7 节"
  fi
fi

# ---------- 3. UI 冒烟 ----------
if [[ "$WHAT" == "all" || "$WHAT" == "ui" ]]; then
  head_ "无头 UI 冒烟（7 个工具逐一切换 + 主图加载）"
  if [[ ! -x "$CHROME" ]]; then
    bad "找不到 Chromium：$CHROME（Playwright 缓存缺失，跳过 UI 检查）"
  else
    OUT=$(node "$ROOT/jetphotos-tools/smoke.js" 2>&1)
    print -r -- "$OUT" | sed 's/^/  /'
    if print -r -- "$OUT" | grep -q '^SMOKE_OK'; then
      ok "全部工具渲染无异常"
    else
      bad "UI 冒烟未通过"
    fi
  fi
fi

# ---------- 4. 内置 JP 统计台引擎 ----------
if [[ "$WHAT" == "all" || "$WHAT" == "stats" ]]; then
  head_ "内置 JP 统计台引擎（manifest / SHA-256 / 桌面契约 / 防封补丁）"
  if node "$ROOT/jp-desktop/scripts/sync-stats-engine.js" --check; then
    ok "统计台引擎与源码镜像一致"
  else
    bad "统计台引擎校验失败：执行 cd jp-desktop && npm run sync:stats"
  fi
fi

# ---------- 5. 缓存绕行副本一致性 ----------
if [[ "$WHAT" == "all" || "$WHAT" == "copy" ]]; then
  head_ "缓存绕行副本（图片试车台.html 必须与 index.html 字节一致）"
  if cmp -s "$TOOL" "$ROOT/jetphotos-tools/图片试车台.html"; then
    ok "两份一致"
  else
    bad "两份不一致，请执行：cp jetphotos-tools/index.html jetphotos-tools/图片试车台.html"
  fi
fi

print -r -- ""
if [[ $FAIL -eq 0 ]]; then print -r -- "结论：自检通过"; else print -r -- "结论：有失败项，见上"; fi
exit $FAIL
