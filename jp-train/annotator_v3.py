import json, os, urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
PRE_FILE = f"{ROOT}/v3_prelabels.json"
STATE_FILE = f"{ROOT}/manual_annotations_v3.json"

ITEMS = json.load(open(PRE_FILE))
ITEM_MAP = {it["id"]: it for it in ITEMS}
STATE = json.load(open(STATE_FILE)) if os.path.exists(STATE_FILE) else {}

HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>JetPhotos v3 代表样本精标工具（前 8 张）</title>
<style>
  * { box-sizing: border-box; user-select: none; }
  body { margin: 0; background: #0f172a; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
  header { display: flex; align-items: center; gap: 10px; padding: 10px 16px; background: #1e293b; border-bottom: 1px solid #334155; font-size: 14px; }
  .pill { background: #334155; padding: 4px 10px; border-radius: 999px; font-weight: 600; }
  .pill.ok { background: #166534; color: #bbf7d0; }
  .pill.drop { background: #991b1b; color: #fecaca; }
  button { background: #334155; color: #f8fafc; border: 1px solid #475569; padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 13px; }
  button:hover { background: #475569; }
  button.primary { background: #2563eb; border-color: #3b82f6; font-weight: 600; }
  button.primary:hover { background: #1d4ed8; }
  button.danger { background: #dc2626; border-color: #ef4444; }
  .spacer { flex: 1; }
  main { flex: 1; position: relative; display: flex; align-items: center; justify-content: center; overflow: hidden; padding: 12px; }
  canvas { max-width: 100%; max-height: 100%; box-shadow: 0 10px 30px rgba(0,0,0,0.6); }
  footer { padding: 8px 16px; background: #1e293b; border-top: 1px solid #334155; font-size: 13px; color: #cbd5e1; display: flex; gap: 16px; }
  b { color: #f8fafc; }
</style>
</head>
<body>
<header>
  <span id="title" style="font-weight:700;">加载中...</span>
  <span id="progress" class="pill">已标 0 / 8</span>
  <span id="status" class="pill">待确认</span>
  <div class="spacer"></div>
  <button onclick="prev()">← 上一张 (A)</button>
  <button onclick="resetInit()">重置 (R)</button>
  <button class="danger" onclick="markDrop()">剔除废片 (X)</button>
  <button class="primary" onclick="saveNext()">确认并下一张 (Space / Enter)</button>
</header>
<main><canvas id="cv"></canvas></main>
<footer>
  <span><b>可拖动圆点或直接拖动黄/蓝参考线</b>（前 8 张为精选代表样本，标完 8 张后回复我即可）</span>
  <span class="spacer"></span>
  <span>快捷键：<b>Space/Enter</b> 保存下一张 · <b>A/D</b> 翻页 · <b>X</b> 剔除</span>
</footer>
<script>
let items = [], idx = 0, img = new Image(), drag = null, hoverKey = null, curKpts = null;
const cv = document.getElementById('cv'), ctx = cv.getContext('2d');
const CFG = {
  top:    { color: '#f5c518', label: '顶', axis: 'h', dir: -1 },
  bottom: { color: '#f5c518', label: '底', axis: 'h', dir:  1 },
  left:   { color: '#38bdf8', label: '左', axis: 'v', dir: -1 },
  right:  { color: '#38bdf8', label: '右', axis: 'v', dir:  1 },
};

async function init() {
  const res = await fetch('/api/items');
  items = await res.json();
  const firstUn = items.findIndex(x => !x.confirmed && !x.drop);
  idx = firstUn >= 0 ? firstUn : 0;
  loadCur();
}

function loadCur() {
  if (!items.length) return;
  const it = items[idx];
  curKpts = JSON.parse(JSON.stringify(it.kpts));
  const done = items.filter(x => x.confirmed).length;
  document.getElementById('title').textContent = `#${idx + 1}/${items.length}  ${it.id}`;
  document.getElementById('progress').textContent = `已标 ${done} 张（建议先标 8 张）`;
  const st = document.getElementById('status');
  if (it.drop) { st.textContent = '已剔除'; st.className = 'pill drop'; }
  else if (it.confirmed) { st.textContent = '已确认'; st.className = 'pill ok'; }
  else { st.textContent = '待确认'; st.className = 'pill'; }
  img = new Image();
  img.onload = () => {
    const maxW = window.innerWidth - 40, maxH = window.innerHeight - 130;
    const sc = Math.min(maxW / img.width, maxH / img.height, 1.5);
    cv.width = Math.round(img.width * sc);
    cv.height = Math.round(img.height * sc);
    draw();
  };
  img.src = '/img/' + encodeURIComponent(it.id);
}

function handlePos(key) {
  const p = curKpts[key], c = CFG[key];
  const x = p.x * cv.width, y = p.y * cv.height;
  const off = 22;
  if (c.axis === 'h') return { vx: x, vy: y, hx: x, hy: Math.max(16, Math.min(cv.height - 16, y + c.dir * off)) };
  return { vx: x, vy: y, hx: Math.max(16, Math.min(cv.width - 16, x + c.dir * off)), hy: y };
}

function draw() {
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.drawImage(img, 0, 0, cv.width, cv.height);
  for (const [key, c] of Object.entries(CFG)) {
    const { vx, vy, hx, hy } = handlePos(key);
    ctx.strokeStyle = c.color;
    ctx.lineWidth = (hoverKey === key) ? 3.5 : 2;
    ctx.beginPath();
    if (c.axis === 'h') { ctx.moveTo(0, vy); ctx.lineTo(cv.width, vy); }
    else { ctx.moveTo(vx, 0); ctx.lineTo(vx, cv.height); }
    ctx.stroke();

    ctx.fillStyle = c.color;
    ctx.beginPath(); ctx.arc(hx, hy, 12, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = '#0f172a'; ctx.font = 'bold 12px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(c.label, hx, hy);

    ctx.fillStyle = c.color;
    ctx.beginPath(); ctx.arc(vx, vy, 3.5, 0, Math.PI * 2); ctx.fill();
  }
}

function hitTest(mx, my) {
  let bestPt = null, bestD = 26;
  for (const key of Object.keys(CFG)) {
    const { vx, vy, hx, hy } = handlePos(key);
    const d = Math.min(Math.hypot(mx - hx, my - hy), Math.hypot(mx - vx, my - vy));
    if (d < bestD) { bestD = d; bestPt = key; }
  }
  if (bestPt) return { type: 'pt', key: bestPt };
  let bestLine = null, bestLD = 10;
  for (const [key, c] of Object.entries(CFG)) {
    const { vx, vy } = handlePos(key);
    const d = c.axis === 'h' ? Math.abs(my - vy) : Math.abs(mx - vx);
    if (d < bestLD) { bestLD = d; bestLine = { type: 'line', key, axis: c.axis }; }
  }
  return bestLine;
}

cv.addEventListener('mousedown', e => {
  const r = cv.getBoundingClientRect();
  const mx = (e.clientX - r.left) * (cv.width / r.width);
  const my = (e.clientY - r.top) * (cv.height / r.height);
  drag = hitTest(mx, my);
});
window.addEventListener('mousemove', e => {
  const r = cv.getBoundingClientRect();
  const mx = (e.clientX - r.left) * (cv.width / r.width);
  const my = (e.clientY - r.top) * (cv.height / r.height);
  if (!drag) {
    const h = hitTest(mx, my);
    hoverKey = h ? h.key : null;
    cv.style.cursor = !h ? 'default' : (h.type === 'pt' ? 'move' : (h.axis === 'h' ? 'ns-resize' : 'ew-resize'));
    draw();
    return;
  }
  const nx = Math.max(0, Math.min(1, mx / cv.width));
  const ny = Math.max(0, Math.min(1, my / cv.height));
  if (drag.type === 'pt') curKpts[drag.key] = { x: nx, y: ny };
  else if (drag.axis === 'h') curKpts[drag.key].y = ny;
  else curKpts[drag.key].x = nx;
  draw();
});
window.addEventListener('mouseup', () => { drag = null; });

async function saveCur(drop=false) {
  const it = items[idx];
  it.kpts = JSON.parse(JSON.stringify(curKpts));
  it.confirmed = !drop;
  it.drop = drop;
  await fetch('/api/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: it.id, kpts: it.kpts, drop })
  });
}
async function saveNext() { await saveCur(false); idx = (idx + 1) % items.length; loadCur(); }
async function markDrop() { await saveCur(true); idx = (idx + 1) % items.length; loadCur(); }
function prev() { idx = (idx - 1 + items.length) % items.length; loadCur(); }
function resetInit() { curKpts = JSON.parse(JSON.stringify(items[idx].init_kpts)); draw(); }

window.addEventListener('keydown', e => {
  if (e.code === 'Space' || e.code === 'Enter') { e.preventDefault(); saveNext(); }
  else if (e.key === 'a' || e.key === 'A' || e.code === 'ArrowLeft') prev();
  else if (e.key === 'd' || e.key === 'D' || e.code === 'ArrowRight') { idx = (idx + 1) % items.length; loadCur(); }
  else if (e.key === 'x' || e.key === 'X') markDrop();
  else if (e.key === 'r' || e.key === 'R') resetInit();
});
init();
</script>
</body>
</html>"""

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        if self.path == "/":
            b = HTML.encode("utf-8")
            self.send_response(200); self.send_header("Content-Type", "text/html; charset=utf-8"); self.end_headers(); self.wfile.write(b)
        elif self.path == "/api/items":
            out = []
            for it in ITEMS:
                rec = STATE.get(it["id"], {})
                out.append({"id": it["id"], "init_kpts": it["init_kpts"], "kpts": rec.get("kpts", it["init_kpts"]), "confirmed": rec.get("confirmed", False), "drop": rec.get("drop", False)})
            self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(json.dumps(out).encode("utf-8"))
        elif self.path.startswith("/img/"):
            it = ITEM_MAP.get(urllib.parse.unquote(self.path[5:]))
            if not it: self.send_response(404); self.end_headers(); return
            b = open(it["img_p"], "rb").read()
            self.send_response(200); self.send_header("Content-Type", "image/jpeg"); self.end_headers(); self.wfile.write(b)
        else:
            self.send_response(404); self.end_headers()
    def do_POST(self):
        if self.path == "/api/save":
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))).decode("utf-8"))
            STATE[body["id"]] = {"kpts": body["kpts"], "confirmed": not body.get("drop", False), "drop": body.get("drop", False)}
            json.dump(STATE, open(STATE_FILE, "w"), indent=2, ensure_ascii=False)
            self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(b'{"ok":true}')

if __name__ == "__main__":
    srv = HTTPServer(("127.0.0.1", 8765), Handler)
    print("ANNOTATOR_V3_RUNNING http://127.0.0.1:8765", flush=True)
    srv.serve_forever()
