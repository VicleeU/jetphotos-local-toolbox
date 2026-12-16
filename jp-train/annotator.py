import glob, json, os, shutil, urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC_DS = f"{ROOT}/dataset_v3"
OUT_DS = f"{ROOT}/dataset_manual"
STATE_FILE = f"{ROOT}/manual_annotations.json"

for sp in ("train", "val"):
    os.makedirs(f"{OUT_DS}/images/{sp}", exist_ok=True)
    os.makedirs(f"{OUT_DS}/labels/{sp}", exist_ok=True)

with open(f"{OUT_DS}/data.yaml", "w") as f:
    f.write(
        f"path: {OUT_DS}\ntrain: images/train\nval: images/val\n"
        "kpt_shape: [4, 3]\nflip_idx: [0, 1, 3, 2]\nnames:\n  0: aircraft\n"
    )

def load_items():
    items = []
    for sp in ("train", "val"):
        for img_p in sorted(glob.glob(f"{SRC_DS}/images/{sp}/*")):
            stem = os.path.splitext(os.path.basename(img_p))[0]
            lbl_p = f"{SRC_DS}/labels/{sp}/{stem}.txt"
            if not os.path.exists(lbl_p):
                continue
            vals = [float(x) for x in open(lbl_p).read().strip().split()[1:]]
            items.append({
                "id": stem,
                "split": sp,
                "filename": os.path.basename(img_p),
                "img_p": img_p,
                "init_kpts": {
                    "top": {"x": vals[4], "y": vals[5]},
                    "bottom": {"x": vals[7], "y": vals[8]},
                    "left": {"x": vals[10], "y": vals[11]},
                    "right": {"x": vals[13], "y": vals[14]},
                },
                "init_box": vals[0:4],
            })
    return items

ITEMS = load_items()
ITEM_MAP = {it["id"]: it for it in ITEMS}

if os.path.exists(STATE_FILE):
    STATE = json.load(open(STATE_FILE))
else:
    STATE = {}

def sync_yolo(item_id):
    it = ITEM_MAP[item_id]
    sp = it["split"]
    dst_img = f"{OUT_DS}/images/{sp}/{it['filename']}"
    dst_lbl = f"{OUT_DS}/labels/{sp}/{item_id}.txt"
    rec = STATE.get(item_id)
    if rec and rec.get("drop"):
        if os.path.exists(dst_img): os.remove(dst_img)
        if os.path.exists(dst_lbl): os.remove(dst_lbl)
        return
    if not rec or not rec.get("confirmed"):
        return
    shutil.copy2(it["img_p"], dst_img)
    k = rec["kpts"]
    pts = [k["top"], k["bottom"], k["left"], k["right"]]
    bx, by, bw, bh = it["init_box"]
    x0 = max(0.0, min(bx - bw/2, min(p["x"] for p in pts)))
    x1 = min(1.0, max(bx + bw/2, max(p["x"] for p in pts)))
    y0 = max(0.0, min(by - bh/2, min(p["y"] for p in pts)))
    y1 = min(1.0, max(by + bh/2, max(p["y"] for p in pts)))
    nbx, nby = (x0 + x1) / 2, (y0 + y1) / 2
    nbw, nbh = max(0.01, x1 - x0), max(0.01, y1 - y0)
    kp_str = " ".join(f"{p['x']:.6f} {p['y']:.6f} 2" for p in pts)
    with open(dst_lbl, "w") as f:
        f.write(f"0 {nbx:.6f} {nby:.6f} {nbw:.6f} {nbh:.6f} {kp_str}\n")

HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>JetPhotos 机身四点精标工具</title>
<style>
  * { box-sizing: border-box; user-select: none; }
  body { margin: 0; background: #0f172a; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
  header { display: flex; align-items: center; gap: 12px; padding: 10px 16px; background: #1e293b; border-bottom: 1px solid #334155; font-size: 14px; }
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
  canvas { max-width: 100%; max-height: 100%; box-shadow: 0 10px 30px rgba(0,0,0,0.6); cursor: crosshair; }
  footer { padding: 8px 16px; background: #1e293b; border-top: 1px solid #334155; font-size: 12px; color: #94a3b8; display: flex; gap: 18px; }
  b { color: #f8fafc; }
</style>
</head>
<body>
<header>
  <span id="title" style="font-weight:700;">加载中...</span>
  <span id="progress" class="pill">0 / 0</span>
  <span id="status" class="pill">未确认</span>
  <label style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" id="onlyUnconfirmed"/> 仅看未确认</label>
  <div class="spacer"></div>
  <button onclick="prev()">← 上一张 (A)</button>
  <button onclick="resetInit()">重置参考点 (R)</button>
  <button class="danger" onclick="markDrop()">剔除废片 (X)</button>
  <button class="primary" onclick="saveNext()">确认并下一张 (Space / Enter)</button>
</header>
<main><canvas id="cv"></canvas></main>
<footer>
  <span><b style="color:#22c55e">● 上(顶)</b>：机身最高点（不含垂尾）</span>
  <span><b style="color:#f59e0b">● 下(底)</b>：机身最低点（不含起落架/发动机）</span>
  <span><b style="color:#38bdf8">● 左</b> / <b style="color:#ef4444">● 右</b>：整架飞机最左 / 最右端</span>
  <span class="spacer"></span>
  <span>快捷键：<b>Space/Enter</b> 保存并下一张 · <b>A/D</b> 翻页 · <b>X</b> 剔除</span>
</footer>
<script>
let items = [], idx = 0, img = new Image(), dragging = null, curKpts = null;
const cv = document.getElementById('cv'), ctx = cv.getContext('2d');
const CFG = {
  top:    { color: '#22c55e', label: '上', axis: 'h', dir: -1 },
  bottom: { color: '#f59e0b', label: '下', axis: 'h', dir:  1 },
  left:   { color: '#38bdf8', label: '左', axis: 'v', dir: -1 },
  right:  { color: '#ef4444', label: '右', axis: 'v', dir:  1 },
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
  const done = items.filter(x => x.confirmed || x.drop).length;
  document.getElementById('title').textContent = `${idx + 1}/${items.length}  ${it.id}`;
  document.getElementById('progress').textContent = `已标 ${done} / ${items.length}`;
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
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (c.axis === 'h') { ctx.moveTo(0, vy); ctx.lineTo(cv.width, vy); }
    else { ctx.moveTo(vx, 0); ctx.lineTo(vx, cv.height); }
    ctx.stroke();

    // outer circle + arrow to vertex
    ctx.fillStyle = c.color;
    ctx.beginPath(); ctx.arc(hx, hy, 12, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = '#0f172a'; ctx.font = 'bold 12px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(c.label, hx, hy);

    ctx.fillStyle = c.color;
    ctx.beginPath(); ctx.arc(vx, vy, 4, 0, Math.PI * 2); ctx.fill();
  }
}

cv.addEventListener('mousedown', e => {
  const r = cv.getBoundingClientRect();
  const mx = (e.clientX - r.left) * (cv.width / r.width);
  const my = (e.clientY - r.top) * (cv.height / r.height);
  let best = null, bestD = 32;
  for (const key of Object.keys(CFG)) {
    const { vx, vy, hx, hy } = handlePos(key);
    const d = Math.min(Math.hypot(mx - hx, my - hy), Math.hypot(mx - vx, my - vy));
    if (d < bestD) { bestD = d; best = key; }
  }
  dragging = best;
});
window.addEventListener('mousemove', e => {
  if (!dragging) return;
  const r = cv.getBoundingClientRect();
  const mx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  const my = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
  curKpts[dragging] = { x: mx, y: my };
  draw();
});
window.addEventListener('mouseup', () => { dragging = null; });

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

function nextIdx(step) {
  const onlyUn = document.getElementById('onlyUnconfirmed').checked;
  if (!onlyUn) { idx = (idx + step + items.length) % items.length; loadCur(); return; }
  for (let k = 1; k <= items.length; k++) {
    const ni = (idx + step * k + items.length) % items.length;
    if (!items[ni].confirmed && !items[ni].drop) { idx = ni; loadCur(); return; }
  }
  idx = (idx + step + items.length) % items.length;
  loadCur();
}

async function saveNext() { await saveCur(false); nextIdx(1); }
async function markDrop() { await saveCur(true); nextIdx(1); }
function prev() { nextIdx(-1); }
function resetInit() { curKpts = JSON.parse(JSON.stringify(items[idx].init_kpts)); draw(); }

window.addEventListener('keydown', e => {
  if (e.code === 'Space' || e.code === 'Enter') { e.preventDefault(); saveNext(); }
  else if (e.key === 'a' || e.key === 'A' || e.code === 'ArrowLeft') prev();
  else if (e.key === 'd' || e.key === 'D' || e.code === 'ArrowRight') nextIdx(1);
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
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)
        elif self.path == "/api/items":
            out = []
            for it in ITEMS:
                rec = STATE.get(it["id"], {})
                out.append({
                    "id": it["id"],
                    "init_kpts": it["init_kpts"],
                    "kpts": rec.get("kpts", it["init_kpts"]),
                    "confirmed": rec.get("confirmed", False),
                    "drop": rec.get("drop", False),
                })
            b = json.dumps(out).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b)
        elif self.path.startswith("/img/"):
            item_id = urllib.parse.unquote(self.path[5:])
            it = ITEM_MAP.get(item_id)
            if not it:
                self.send_response(404); self.end_headers(); return
            b = open(it["img_p"], "rb").read()
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)
        else:
            self.send_response(404); self.end_headers()

    def do_POST(self):
        if self.path == "/api/save":
            n = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(n).decode("utf-8"))
            item_id = body["id"]
            STATE[item_id] = {
                "kpts": body["kpts"],
                "confirmed": not body.get("drop", False),
                "drop": body.get("drop", False),
            }
            with open(STATE_FILE, "w") as f:
                json.dump(STATE, f, indent=2, ensure_ascii=False)
            sync_yolo(item_id)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"ok":true}')

if __name__ == "__main__":
    srv = HTTPServer(("127.0.0.1", 8765), Handler)
    print("ANNOTATOR_RUNNING http://127.0.0.1:8765", flush=True)
    srv.serve_forever()
