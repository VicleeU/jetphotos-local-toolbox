import glob, os, re, json, math, random, shutil
import cv2
import numpy as np
from ultralytics import YOLO, SAM

OUT_DIR = os.path.dirname(os.path.abspath(__file__))
DS_DIR = f"{OUT_DIR}/dataset_v2"
PREV_DIR = f"{OUT_DIR}/previews_v2"

EXCLUDE_PREFIXES = ("截屏", "DSC_0587", "DSC_0588", "DSC_1556F", "DSC_1061", "DSC_1127")

def collect_all():
    groups = {}
    for folder in [os.path.expanduser("~/Pictures/jp-samples/export"), os.path.expanduser("~/Pictures/jp-samples")]:
        for f in sorted(glob.glob(os.path.join(folder, "*"))):
            if not f.lower().endswith((".jpg", ".jpeg", ".png")):
                continue
            bn = os.path.basename(f)
            stem = os.path.splitext(bn)[0]
            if any(stem.startswith(p) for p in EXCLUDE_PREFIXES):
                continue
            key = re.sub(r"[JF]$", "", stem)
            key = re.sub(r"-已增强-降噪(-\d+)?$", "", key)
            is_j = stem.endswith(("J", "F"))
            if key not in groups:
                groups[key] = f
            else:
                prev_j = os.path.splitext(os.path.basename(groups[key]))[0].endswith(("J", "F"))
                if prev_j and not is_j:
                    groups[key] = f
    for f in sorted(glob.glob(f"{OUT_DIR}/extra_images/*.jpg")):
        stem = os.path.splitext(os.path.basename(f))[0]
        groups[stem] = f
    return sorted(groups.items(), key=lambda x: x[0])

def extract_barrel_and_bounds(mask_u8):
    H, W = mask_u8.shape
    n_lab, lab, stats, _ = cv2.connectedComponentsWithStats((mask_u8 > 0).astype(np.uint8), connectivity=8)
    if n_lab <= 1:
        return None
    best_id = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    M = (lab == best_id).astype(np.uint8)
    if M.sum() < 200:
        return None

    ys_all, xs_all = np.where(M > 0)
    x_min, x_max = int(xs_all.min()), int(xs_all.max())
    y_min, y_max = int(ys_all.min()), int(ys_all.max())
    left_ys = ys_all[xs_all == x_min]
    right_ys = ys_all[xs_all == x_max]
    left_pt = (float(x_min), float(np.median(left_ys)))
    right_pt = (float(x_max), float(np.median(right_ys)))

    dist = cv2.distanceTransform(M, cv2.DIST_L2, 5)
    max_d = float(dist.max())
    if max_d < 4.0:
        return None

    core_mask = (dist >= max_d * 0.48).astype(np.uint8)
    nc, clab, cstats, _ = cv2.connectedComponentsWithStats(core_mask, connectivity=8)
    if nc <= 1:
        return None
    cid = 1 + int(np.argmax(cstats[1:, cv2.CC_STAT_AREA]))
    cy_pts, cx_pts = np.where(clab == cid)
    wt = dist[cy_pts, cx_pts].astype(np.float64)
    sw = wt.sum()
    mx = float((cx_pts * wt).sum() / sw)
    my = float((cy_pts * wt).sum() / sw)
    dx = cx_pts - mx
    dy = cy_pts - my
    sxx = float((dx * dx * wt).sum())
    syy = float((dy * dy * wt).sum())
    sxy = float((dx * dy * wt).sum())
    theta = 0.5 * math.atan2(2.0 * sxy, sxx - syy)
    cosT, sinT = math.cos(theta), math.sin(theta)

    u_core = dx * cosT + dy * sinT
    u0 = int(math.floor(np.percentile(u_core, 18)))
    u1 = int(math.ceil(np.percentile(u_core, 82)))
    tops, bots = [], []
    max_v = max(W, H) * 0.45
    search_r = int(max_d * 0.5) + 4
    for u in range(u0, u1 + 1):
        v_seed = None
        for dv in range(search_r + 1):
            px1 = int(round(mx + u * cosT - dv * sinT))
            py1 = int(round(my + u * sinT + dv * cosT))
            if 0 <= px1 < W and 0 <= py1 < H and M[py1, px1]:
                v_seed = dv; break
            px2 = int(round(mx + u * cosT + dv * sinT))
            py2 = int(round(my + u * sinT - dv * cosT))
            if 0 <= px2 < W and 0 <= py2 < H and M[py2, px2]:
                v_seed = -dv; break
        if v_seed is None:
            continue
        vt = v_seed
        while vt > -max_v:
            px = int(round(mx + u * cosT - (vt - 1) * sinT))
            py = int(round(my + u * sinT + (vt - 1) * cosT))
            if 0 <= px < W and 0 <= py < H and M[py, px]:
                vt -= 1
            else:
                break
        vb = v_seed
        while vb < max_v:
            px = int(round(mx + u * cosT - (vb + 1) * sinT))
            py = int(round(my + u * sinT + (vb + 1) * cosT))
            if 0 <= px < W and 0 <= py < H and M[py, px]:
                vb += 1
            else:
                break
        tops.append(vt)
        bots.append(vb)

    if not tops:
        return None
    tube_top = float(np.percentile(tops, 62))
    tube_bot = float(np.percentile(bots, 38))
    if tube_bot <= tube_top + 4:
        tube_top = float(np.percentile(tops, 50))
        tube_bot = float(np.percentile(bots, 50))

    def slice_fill(u):
        vs = np.arange(math.floor(tube_top), math.ceil(tube_bot) + 1)
        px = np.rint(mx + u * cosT - vs * sinT).astype(int)
        py = np.rint(my + u * sinT + vs * cosT).astype(int)
        ok = (px >= 0) & (px < W) & (py >= 0) & (py < H)
        if not ok.any():
            return 0.0
        return float(M[py[ok], px[ok]].sum()) / float(len(vs))

    u_min, u_max, gap, u_cur = 0.0, 0.0, 0, 0.0
    while u_cur > -W:
        u_cur -= 1.0
        if slice_fill(u_cur) >= 0.35:
            u_min = u_cur; gap = 0
        else:
            gap += 1
            if gap > 3: break
    gap, u_cur = 0, 0.0
    while u_cur < W:
        u_cur += 1.0
        if slice_fill(u_cur) >= 0.35:
            u_max = u_cur; gap = 0
        else:
            gap += 1
            if gap > 3: break

    dx_a = xs_all - mx
    dy_a = ys_all - my
    u_a = dx_a * cosT + dy_a * sinT
    v_a = -dx_a * sinT + dy_a * cosT
    in_barrel = (u_a >= u_min) & (u_a <= u_max) & (v_a >= tube_top) & (v_a <= tube_bot)
    if not in_barrel.any():
        return None
    bx = xs_all[in_barrel]
    by = ys_all[in_barrel]

    # CRITICAL FIX: Anchor top.x and bottom.x at the barrel's horizontal center!
    # This eliminates X-axis variance across climbing/level planes while keeping exact barrel top_y & bot_y.
    anchor_x = float(np.median(bx))
    top_y = float(np.percentile(by, 1))
    bot_y = float(np.percentile(by, 99))

    cx_b = (x_min + x_max) / (2.0 * W)
    cy_b = (y_min + y_max) / (2.0 * H)
    bw = (x_max - x_min) / float(W)
    bh = (y_max - y_min) / float(H)

    return {
        "bbox": [cx_b, cy_b, bw, bh],
        "top": [anchor_x / W, top_y / H],
        "bottom": [anchor_x / W, bot_y / H],
        "left": [left_pt[0] / W, left_pt[1] / H],
        "right": [right_pt[0] / W, right_pt[1] / H],
    }

def main():
    items = collect_all()
    print(f"Total candidate images: {len(items)}")
    det = YOLO("yolo11s.pt")
    sam = SAM("mobile_sam.pt")

    shutil.rmtree(PREV_DIR, ignore_errors=True)
    os.makedirs(PREV_DIR, exist_ok=True)
    for split in ("train", "val"):
        shutil.rmtree(f"{DS_DIR}/images/{split}", ignore_errors=True)
        shutil.rmtree(f"{DS_DIR}/labels/{split}", ignore_errors=True)
        os.makedirs(f"{DS_DIR}/images/{split}", exist_ok=True)
        os.makedirs(f"{DS_DIR}/labels/{split}", exist_ok=True)

    records = []
    for key, src_path in items:
        img = cv2.imread(src_path)
        if img is None:
            continue
        H0, W0 = img.shape[:2]
        if W0 < 400 or H0 < 250 or W0 <= H0:
            continue
        sc = min(1.0, 1024.0 / max(W0, H0))
        W, H = max(32, int(round(W0 * sc))), max(32, int(round(H0 * sc)))
        im_r = cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)

        res = det.predict(im_r, classes=[4], conf=0.18, verbose=False)[0]
        if res.boxes is None or len(res.boxes) == 0:
            continue
        boxes = res.boxes.xyxy.cpu().numpy()
        confs = res.boxes.conf.cpu().numpy()
        best_i, best_sc = 0, -1.0
        for bi, (x1, y1, x2, y2) in enumerate(boxes):
            area = ((x2 - x1) * (y2 - y1)) / (W * H)
            if area < 0.03:
                continue
            cx, cy = (x1 + x2) / (2 * W), (y1 + y2) / (2 * H)
            sc_val = float(confs[bi]) * (area ** 0.7) * max(0.25, 1.0 - math.hypot(cx - 0.5, cy - 0.5))
            if sc_val > best_sc:
                best_sc = sc_val; best_i = bi
        if best_sc <= 0:
            continue
        box = boxes[best_i].tolist()

        sres = sam.predict(im_r, bboxes=[box], verbose=False)[0]
        if sres.masks is None or len(sres.masks.data) == 0:
            continue
        mask = (sres.masks.data[0].cpu().numpy() > 0.5).astype(np.uint8)
        if mask.shape != (H, W):
            mask = cv2.resize(mask, (W, H), interpolation=cv2.INTER_NEAREST)

        info = extract_barrel_and_bounds(mask)
        if not info:
            continue
        records.append((key, im_r, info))

        vis = im_r.copy()
        vis[mask > 0] = (vis[mask > 0] * 0.80 + np.array([20, 140, 220]) * 0.20).astype(np.uint8)
        for name, col in [("top", (0, 200, 255)), ("bottom", (0, 200, 255)), ("left", (255, 190, 50)), ("right", (255, 190, 50))]:
            px, py = int(round(info[name][0] * W)), int(round(info[name][1] * H))
            cv2.circle(vis, (px, py), 9, col, -1)
            cv2.circle(vis, (px, py), 9, (255, 255, 255), 2)
        cv2.putText(vis, key[:22], (10, 26), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 220, 255), 2)
        cv2.imwrite(f"{PREV_DIR}/{key}.jpg", cv2.resize(vis, (420, int(420 * H / W))))

    random.seed(42)
    random.shuffle(records)
    val_n = max(16, int(len(records) * 0.15))
    for i, (key, im_r, info) in enumerate(records):
        split = "val" if i < val_n else "train"
        cv2.imwrite(f"{DS_DIR}/images/{split}/{key}.jpg", im_r, [cv2.IMWRITE_JPEG_QUALITY, 92])
        b = info["bbox"]
        t, bt, l, r = info["top"], info["bottom"], info["left"], info["right"]
        line = (
            f"0 {b[0]:.6f} {b[1]:.6f} {b[2]:.6f} {b[3]:.6f} "
            f"{t[0]:.6f} {t[1]:.6f} 2 {bt[0]:.6f} {bt[1]:.6f} 2 "
            f"{l[0]:.6f} {l[1]:.6f} 2 {r[0]:.6f} {r[1]:.6f} 2\n"
        )
        with open(f"{DS_DIR}/labels/{split}/{key}.txt", "w") as f:
            f.write(line)

    yaml_text = f"""path: {DS_DIR}
train: images/train
val: images/val
kpt_shape: [4, 3]
flip_idx: [0, 1, 3, 2]
names:
  0: aircraft
"""
    with open(f"{DS_DIR}/data.yaml", "w") as f:
        f.write(yaml_text)
    print(f"DATASET_V2_READY: total={len(records)} train={len(records)-val_n} val={val_n}")

if __name__ == "__main__":
    main()
