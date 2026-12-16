import Foundation
import Vision
import CoreML
import CoreImage
import CoreGraphics
import ImageIO

struct Pt { var x: Double; var y: Double }

func fail(_ msg: String) -> Never {
    let escaped = msg.replacingOccurrences(of: "\"", with: "\\\"")
    print("{\"ok\":false,\"error\":\"\(escaped)\"}")
    exit(0)
}

func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double {
    return max(lo, min(hi, v))
}

func normJSON(_ p: Pt) -> String {
    return String(format: "{\"x\":%.5f,\"y\":%.5f}", clamp(p.x, 0.0, 1.0), clamp(p.y, 0.0, 1.0))
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBCOMMAND: --dust <origPath> <eqPath> [sens: low|mid|high]
// Region-Aware Dual-Stream CoreML Tiny U-Net CMOS Dust Detector
// ─────────────────────────────────────────────────────────────────────────────
func boxBlurPass(_ src: [Float], _ dst: inout [Float], _ tmp: inout [Float], _ w: Int, _ h: Int, _ r: Int) {
    if r <= 0 { dst = src; return }
    let inv = 1.0 / Float(2 * r + 1)
    // Horizontal sliding sum O(1)/px
    for y in 0..<h {
        let row = y * w
        let fv = src[row], lv = src[row + w - 1]
        var acc = Float(r + 1) * fv
        for j in 0..<r { acc += src[row + min(w - 1, j)] }
        for x in 0..<w {
            let ri = x + r < w ? src[row + x + r] : lv
            let li = x - r - 1 >= 0 ? src[row + x - r - 1] : fv
            acc += ri - li
            tmp[row + x] = acc * inv
        }
    }
    // Vertical sliding sum O(1)/px
    for x in 0..<w {
        let fv = tmp[x], lv = tmp[(h - 1) * w + x]
        var acc = Float(r + 1) * fv
        for j in 0..<r { acc += tmp[min(h - 1, j) * w + x] }
        for y in 0..<h {
            let ri = y + r < h ? tmp[(y + r) * w + x] : lv
            let li = y - r - 1 >= 0 ? tmp[(y - r - 1) * w + x] : fv
            acc += ri - li
            dst[y * w + x] = acc * inv
        }
    }
}

func gaussBlur1D(_ src: [Float], _ w: Int, _ h: Int, _ sigma: Float) -> [Float] {
    // 3-pass sliding box blur: O(N) independent of sigma (~15x faster for sigma=24..48, <0.5% Gaussian error)
    let wIdeal = sqrt(12.0 * Double(sigma) * Double(sigma) / 3.0 + 1.0)
    var wl = Int(floor(wIdeal))
    if wl % 2 == 0 { wl -= 1 }
    let wu = wl + 2
    let mIdeal = (12.0 * Double(sigma) * Double(sigma) - Double(3 * wl * wl) - Double(12 * wl) - 9.0) / Double(-4 * wl - 4)
    let m = Int(round(mIdeal))
    let r0 = ((0 < m ? wl : wu) - 1) / 2
    let r1 = ((1 < m ? wl : wu) - 1) / 2
    let r2 = ((2 < m ? wl : wu) - 1) / 2

    var a = src
    var b = [Float](repeating: 0, count: w * h)
    var tmp = [Float](repeating: 0, count: w * h)
    boxBlurPass(a, &b, &tmp, w, h, max(1, r0))
    boxBlurPass(b, &a, &tmp, w, h, max(1, r1))
    boxBlurPass(a, &b, &tmp, w, h, max(1, r2))
    return b
}

func dilateEllipse(_ src: [Float], _ w: Int, _ h: Int, _ rad: Int) -> [Float] {
    var out = [Float](repeating: 0, count: w * h)
    var offsets: [(Int, Int)] = []
    let r2 = rad * rad
    for dy in -rad...rad {
        for dx in -rad...rad {
            if dx * dx + dy * dy <= r2 { offsets.append((dx, dy)) }
        }
    }
    for y in 0..<h {
        let row = y * w
        for x in 0..<w {
            var mv: Float = 0
            for (dx, dy) in offsets {
                let xx = min(w - 1, max(0, x + dx))
                let yy = min(h - 1, max(0, y + dy))
                let v = src[yy * w + xx]
                if v > mv { mv = v }
            }
            out[row + x] = mv
        }
    }
    return out
}

// Fast O(N) separable 1D sliding extrema (monotonic deque) for exact Morphological Closing / Black Top-Hat
func morphBox1D(_ src: [Float], _ w: Int, _ h: Int, _ r: Int, isMax: Bool) -> [Float] {
    let n = w * h
    var tmp = [Float](repeating: 0, count: n)
    var dq = [Int](repeating: 0, count: max(w, h) + 2 * r + 4)

    // Horizontal pass
    for y in 0..<h {
        let row = y * w
        var head = 0, tail = 0
        for i in 0..<(w + r) {
            let xi = min(w - 1, i)
            let v = src[row + xi]
            if isMax {
                while tail > head && src[row + min(w - 1, dq[tail - 1])] <= v { tail -= 1 }
            } else {
                while tail > head && src[row + min(w - 1, dq[tail - 1])] >= v { tail -= 1 }
            }
            dq[tail] = i; tail += 1
            let xOut = i - r
            if xOut >= 0 {
                let leftLim = xOut - r
                while head < tail && dq[head] < leftLim { head += 1 }
                tmp[row + xOut] = src[row + min(w - 1, max(0, dq[head]))]
            }
        }
    }
    // Vertical pass
    var out = [Float](repeating: 0, count: n)
    for x in 0..<w {
        var head = 0, tail = 0
        for i in 0..<(h + r) {
            let yi = min(h - 1, i)
            let v = tmp[yi * w + x]
            if isMax {
                while tail > head && tmp[min(h - 1, dq[tail - 1]) * w + x] <= v { tail -= 1 }
            } else {
                while tail > head && tmp[min(h - 1, dq[tail - 1]) * w + x] >= v { tail -= 1 }
            }
            dq[tail] = i; tail += 1
            let yOut = i - r
            if yOut >= 0 {
                let topLim = yOut - r
                while head < tail && dq[head] < topLim { head += 1 }
                out[yOut * w + x] = tmp[min(h - 1, max(0, dq[head])) * w + x]
            }
        }
    }
    return out
}

func blackTopHatBox(_ src: [Float], _ w: Int, _ h: Int, _ r: Int, _ scale: Float) -> [Float] {
    let dil = morphBox1D(src, w, h, r, isMax: true)
    let cls = morphBox1D(dil, w, h, r, isMax: false)
    var out = [Float](repeating: 0, count: w * h)
    for i in 0..<(w * h) {
        out[i] = min(5.0, max(0.0, (cls[i] - src[i]) * scale))
    }
    return out
}

func loadRGBFloat(_ path: String) -> (w: Int, h: Int, r: [Float], g: [Float], b: [Float])? {
    let url = URL(fileURLWithPath: path)
    guard let ci = CIImage(contentsOf: url) else { return nil }
    let ctx = CIContext()
    guard let cg = ctx.createCGImage(ci, from: ci.extent) else { return nil }
    let w = cg.width, h = cg.height
    var rgba = [UInt8](repeating: 0, count: w * h * 4)
    guard let gctx = CGContext(
        data: &rgba, width: w, height: h, bitsPerComponent: 8,
        bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    ) else { return nil }
    gctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    let n = w * h
    var r = [Float](repeating: 0, count: n)
    var g = [Float](repeating: 0, count: n)
    var b = [Float](repeating: 0, count: n)
    let inv: Float = 1.0 / 255.0
    for i in 0..<n {
        r[i] = Float(rgba[i * 4]) * inv
        g[i] = Float(rgba[i * 4 + 1]) * inv
        b[i] = Float(rgba[i * 4 + 2]) * inv
    }
    return (w, h, r, g, b)
}

func runDustMode(origPath: String, eqPath: String, sens: String) -> Never {
    let exeDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
    let dustModelURL = exeDir.appendingPathComponent("jp-dust.mlmodelc")
    guard FileManager.default.fileExists(atPath: dustModelURL.path),
          let model = try? MLModel(contentsOf: dustModelURL) else {
        fail("dust model missing")
    }
    guard let oImg = loadRGBFloat(origPath), let eImg = loadRGBFloat(eqPath) else {
        fail("cannot load orig/eq images")
    }
    let W = min(oImg.w, eImg.w), H = min(oImg.h, eImg.h)
    let H2 = (H / 2) * 2, W2 = (W / 2) * 2
    if W2 < 64 || H2 < 64 { fail("image too small") }
    let N = W2 * H2

    // Crop to even dimensions if needed
    var oR = [Float](repeating: 0, count: N), oG = [Float](repeating: 0, count: N), oB = [Float](repeating: 0, count: N)
    var eR = [Float](repeating: 0, count: N), eG = [Float](repeating: 0, count: N), eB = [Float](repeating: 0, count: N)
    for y in 0..<H2 {
        for x in 0..<W2 {
            let siO = y * oImg.w + x, siE = y * eImg.w + x, di = y * W2 + x
            oR[di] = oImg.r[siO]; oG[di] = oImg.g[siO]; oB[di] = oImg.b[siO]
            eR[di] = eImg.r[siE]; eG[di] = eImg.g[siE]; eB[di] = eImg.b[siE]
        }
    }

    // 1. Original-image luminance & saturation for Sky Semantic Region Masks
    var Y = [Float](repeating: 0, count: N)
    var sat = [Float](repeating: 0, count: N)
    var Y2 = [Float](repeating: 0, count: N)
    for i in 0..<N {
        let r = oR[i], g = oG[i], b = oB[i]
        let yv = 0.299 * r + 0.587 * g + 0.114 * b
        Y[i] = yv; Y2[i] = yv * yv
        let mx = max(r, max(g, b)), mn = min(r, min(g, b))
        sat[i] = (mx - mn) / (mx + 1e-4)
    }

    // Sobel gradient (parity with cv2.Sobel * 0.25)
    var grad = [Float](repeating: 0, count: N)
    for y in 1..<(H2 - 1) {
        let r0 = (y - 1) * W2, r1 = y * W2, r2 = (y + 1) * W2
        for x in 1..<(W2 - 1) {
            let gx = ((Y[r0 + x + 1] + 2 * Y[r1 + x + 1] + Y[r2 + x + 1]) -
                      (Y[r0 + x - 1] + 2 * Y[r1 + x - 1] + Y[r2 + x - 1])) * 0.25
            let gy = ((Y[r2 + x - 1] + 2 * Y[r2 + x] + Y[r2 + x + 1]) -
                      (Y[r0 + x - 1] + 2 * Y[r0 + x] + Y[r0 + x + 1])) * 0.25
            grad[r1 + x] = sqrt(gx * gx + gy * gy)
        }
    }
    let hf = gaussBlur1D(grad, W2, H2, 5.0)
    let ym4 = gaussBlur1D(Y, W2, H2, 4.0)
    let y2m4 = gaussBlur1D(Y2, W2, H2, 4.0)
    var subjRaw = [Float](repeating: 0, count: N)
    for i in 0..<N {
        let ys4 = sqrt(max(0, y2m4[i] - ym4[i] * ym4[i]))
        let a = min(1, max(0, (hf[i] - 0.015) / 0.020))
        let b = min(1, max(0, (ys4 - 0.028) / 0.030))
        subjRaw[i] = max(a, b)
    }
    let subjDil = dilateEllipse(subjRaw, W2, H2, 5)
    let subjP = gaussBlur1D(subjDil, W2, H2, 4.0).map { min(1, max(0, $0)) }

    // Cloud / Textured Sky mask (B)
    let ym24 = gaussBlur1D(Y, W2, H2, 24.0)
    let ym48 = gaussBlur1D(Y, W2, H2, 48.0)
    let sm32 = gaussBlur1D(sat, W2, H2, 32.0)
    var hp24sq = [Float](repeating: 0, count: N)
    var hp48sq = [Float](repeating: 0, count: N)
    var shpsq = [Float](repeating: 0, count: N)
    for i in 0..<N {
        let d24 = Y[i] - ym24[i]; hp24sq[i] = d24 * d24
        let d48 = Y[i] - ym48[i]; hp48sq[i] = d48 * d48
        let ds  = sat[i] - sm32[i]; shpsq[i] = ds * ds
    }
    let me24 = gaussBlur1D(hp24sq, W2, H2, 16.0)
    let me48 = gaussBlur1D(hp48sq, W2, H2, 28.0)
    let sme  = gaussBlur1D(shpsq,  W2, H2, 20.0)
    var cloudRaw = [Float](repeating: 0, count: N)
    for i in 0..<N {
        let c1 = min(1, max(0, (sqrt(max(0, me24[i])) - 0.0038) / 0.0065))
        let c2 = min(1, max(0, (sqrt(max(0, me48[i])) - 0.0065) / 0.0110))
        let c3 = min(1, max(0, (sqrt(max(0, sme[i]))  - 0.0080) / 0.0140)) * 0.85
        cloudRaw[i] = max(c1, max(c2, c3)) * (1.0 - subjP[i])
    }
    let cloudP = gaussBlur1D(cloudRaw, W2, H2, 10.0).map { min(1, max(0, $0)) }
    var clearP = [Float](repeating: 0, count: N)
    var sumClear: Double = 0, sumCloud: Double = 0, sumSubj: Double = 0
    for i in 0..<N {
        let cp = min(1, max(0, (1.0 - subjP[i]) * (1.0 - cloudP[i])))
        clearP[i] = cp
        sumClear += Double(cp); sumCloud += Double(cloudP[i]); sumSubj += Double(subjP[i])
    }

    // 2. Build 8-Channel Physics-Invariant Input Tensor
    var eqY = [Float](repeating: 0, count: N)
    var orY = [Float](repeating: 0, count: N)
    for i in 0..<N {
        eqY[i] = (eR[i] + eG[i] + eB[i]) / 3.0
        orY[i] = (oR[i] + oG[i] + oB[i]) / 3.0
    }
    let bg6   = gaussBlur1D(eqY, W2, H2, 6.0)
    let bg12  = gaussBlur1D(eqY, W2, H2, 12.0)
    let bg22  = gaussBlur1D(eqY, W2, H2, 22.0)
    let bgB10 = gaussBlur1D(eB,  W2, H2, 10.0)
    let bgO10 = gaussBlur1D(orY, W2, H2, 10.0)

    let padH = (8 - H2 % 8) % 8
    let padW = (8 - W2 % 8) % 8
    let pH = H2 + padH, pW = W2 + padW
    guard let arr = try? MLMultiArray(shape: [1, 8, NSNumber(value: pH), NSNumber(value: pW)], dataType: .float32) else {
        fail("cannot allocate MLMultiArray")
    }
    let ptr = arr.dataPointer.assumingMemoryBound(to: Float.self)
    let aStr = arr.strides.map { $0.intValue }
    let aSC = aStr[1], aSY = aStr[2], aSX = aStr[3]
    for y in 0..<pH {
        let sy = y < H2 ? y : max(0, 2 * H2 - 2 - y)
        let dY = y * aSY
        for x in 0..<pW {
            let sx = x < W2 ? x : max(0, 2 * W2 - 2 - x)
            let si = sy * W2 + sx
            let di = dY + x * aSX
            let b12 = bg12[si]
            ptr[0 * aSC + di] = min(4.0, max(-2.0, (bg6[si]   - eqY[si]) * 6.0))
            ptr[1 * aSC + di] = min(4.0, max(-2.0, (b12       - eqY[si]) * 6.0))
            ptr[2 * aSC + di] = min(4.0, max(-2.0, (bg22[si]  - eqY[si]) * 6.0))
            ptr[3 * aSC + di] = min(4.0, max(-2.0, ((b12 - eqY[si]) / max(0.12, b12)) * 4.0))
            ptr[4 * aSC + di] = min(4.0, max(-2.0, (bgB10[si] - eB[si])  * 6.0))
            ptr[5 * aSC + di] = min(4.0, max(-2.0, (bgO10[si] - orY[si]) * 25.0))
            ptr[6 * aSC + di] = clearP[si]
            ptr[7 * aSC + di] = cloudP[si]
        }
    }

    // 3. Run Stage-1 CoreML Dual-Stream U-Net with 4x Flip-TTA (boosts circular dust, cancels asymmetric noise)
    let outH = H2 / 2, outW = W2 / 2
    let pOutH = pH / 2, pOutW = pW / 2
    guard let arrFlip = try? MLMultiArray(shape: [1, 8, NSNumber(value: pH), NSNumber(value: pW)], dataType: .float32) else {
        fail("cannot allocate TTA buffer")
    }
    let fPtr = arrFlip.dataPointer.assumingMemoryBound(to: Float.self)
    let fStr = arrFlip.strides.map { $0.intValue }
    let fSC = fStr[1], fSY = fStr[2], fSX = fStr[3]

    func runStage1Pass(flipH: Bool, flipV: Bool) -> [Float]? {
        let srcArr: MLMultiArray
        if !flipH && !flipV {
            srcArr = arr
        } else {
            for c in 0..<8 {
                let sC = c * aSC, dC = c * fSC
                for y in 0..<pH {
                    let sy = flipV ? (pH - 1 - y) : y
                    let sRow = sC + sy * aSY
                    let dRow = dC + y * fSY
                    if flipH {
                        for x in 0..<pW { fPtr[dRow + x * fSX] = ptr[sRow + (pW - 1 - x) * aSX] }
                    } else {
                        for x in 0..<pW { fPtr[dRow + x * fSX] = ptr[sRow + x * aSX] }
                    }
                }
            }
            srcArr = arrFlip
        }
        guard let provider = try? MLDictionaryFeatureProvider(dictionary: ["input": MLFeatureValue(multiArray: srcArr)]),
              let pred = try? model.prediction(from: provider),
              let outArr = pred.featureValue(for: "heatmap")?.multiArrayValue else {
            return nil
        }
        let os = outArr.strides.map { $0.intValue }
        let sY = os[2], sX = os[3]
        let oPtr = outArr.dataPointer.assumingMemoryBound(to: Float.self)
        var res = [Float](repeating: 0, count: outW * outH)
        for y in 0..<outH {
            let sy = flipV ? (pOutH - 1 - y) : y
            for x in 0..<outW {
                let sx = flipH ? (pOutW - 1 - x) : x
                res[y * outW + x] = oPtr[sy * sY + sx * sX]
            }
        }
        return res
    }

    guard let pass0 = runStage1Pass(flipH: false, flipV: false) else {
        fail("coreml stage1 prediction failed")
    }
    let passH  = runStage1Pass(flipH: true,  flipV: false) ?? pass0
    let passV  = runStage1Pass(flipH: false, flipV: true)  ?? pass0
    let passHV = runStage1Pass(flipH: true,  flipV: true)  ?? pass0

    var probTTA = [Float](repeating: 0, count: outW * outH)
    var probRaw = [Float](repeating: 0, count: outW * outH)
    var cldHalf = [Float](repeating: 0, count: outW * outH)
    for y in 0..<outH {
        for x in 0..<outW {
            let fy = y * 2, fx = x * 2
            let sp = (subjP[fy * W2 + fx] + subjP[fy * W2 + fx + 1] +
                      subjP[(fy + 1) * W2 + fx] + subjP[(fy + 1) * W2 + fx + 1]) * 0.25
            let cp = (cloudP[fy * W2 + fx] + cloudP[fy * W2 + fx + 1] +
                      cloudP[(fy + 1) * W2 + fx] + cloudP[(fy + 1) * W2 + fx + 1]) * 0.25
            let idx = y * outW + x
            cldHalf[idx] = cp
            let mask: Float = sp < 0.55 ? 1.0 : 0.0
            probTTA[idx] = (pass0[idx] + passH[idx] + passV[idx] + passHV[idx]) * 0.25 * mask
            probRaw[idx] = pass0[idx] * mask
        }
    }

    // 4. Stage-1 High-Recall Proposal Extraction (unblocked cloud + relaxed border + Local Sky Z-Score backup)
    struct Prop { var score: Float; var x: Int; var y: Int; var pTTA: Float; var pRaw: Float }
    var rawProps: [Prop] = []
    let propClr: Float = 0.045, propCld: Float = 0.038
    let minProp = min(propClr, propCld) * 0.85

    for y in 1..<(outH - 1) {
        for x in 1..<(outW - 1) {
            let p = probTTA[y * outW + x]
            if p < minProp { continue }
            var isMax = true
            for dy in -2...2 {
                let yy = y + dy
                if yy < 0 || yy >= outH { continue }
                for dx in -2...2 {
                    let xx = x + dx
                    if xx < 0 || xx >= outW { continue }
                    if probTTA[yy * outW + xx] > p { isMax = false; break }
                }
                if !isMax { break }
            }
            if !isMax { continue }
            let cp = cldHalf[y * outW + x]
            if p >= propClr * (1.0 - cp) + propCld * cp {
                rawProps.append(Prop(score: p, x: x * 2 + 1, y: y * 2 + 1, pTTA: p, pRaw: probRaw[y * outW + x]))
            }
        }
    }

    // Local Sky-Contrast (Local Z-Score on orig) backup for compressed-eqQ16 clear skies
    var dipO = [Float](repeating: 0, count: N)
    var dipOsq = [Float](repeating: 0, count: N)
    for i in 0..<N {
        let d = bgO10[i] - orY[i]
        dipO[i] = d; dipOsq[i] = d * d
    }
    let varO = gaussBlur1D(dipOsq, W2, H2, 14.0)
    var zO = [Float](repeating: 0, count: N)
    for i in 0..<N {
        if clearP[i] > 0.65 && subjP[i] < 0.20 {
            let sd = max(0.0022, sqrt(max(1e-7, varO[i])))
            zO[i] = dipO[i] / sd
        }
    }
    let zOs = gaussBlur1D(zO, W2, H2, 2.5)
    var extraZ: [(Float, Int, Int)] = []
    for y in 3..<(H2 - 3) {
        for x in 3..<(W2 - 3) {
            let zv = zOs[y * W2 + x]
            if zv < 1.55 { continue }
            var isMax = true
            for dy in -5...5 {
                let yy = y + dy
                if yy < 0 || yy >= H2 { continue }
                for dx in -5...5 {
                    let xx = x + dx
                    if xx < 0 || xx >= W2 { continue }
                    if zOs[yy * W2 + xx] > zv { isMax = false; break }
                }
                if !isMax { break }
            }
            if isMax { extraZ.append((zv, x, y)) }
        }
    }
    extraZ.sort { $0.0 > $1.0 }
    for item in extraZ.prefix(30) {
        let (zv, x0, y0) = item
        let hy = min(outH - 1, y0 / 2), hx = min(outW - 1, x0 / 2)
        let pt = probTTA[hy * outW + hx], pr = probRaw[hy * outW + hx]
        rawProps.append(Prop(score: pt + 0.01 * min(zv, 4.0), x: x0, y: y0, pTTA: pt, pRaw: pr))
    }

    rawProps.sort { $0.score > $1.score }
    var props: [Prop] = []
    for pr in rawProps {
        var dup = false
        for k in props {
            let dx = Float(pr.x - k.x), dy = Float(pr.y - k.y)
            if dx * dx + dy * dy < 11.0 * 11.0 { dup = true; break }
        }
        if !dup {
            props.append(pr)
            if props.count >= 180 { break }
        }
    }

    // 5. Stage-2 Full-Res 48x48 Fused Refiner (v13 6-ch CNN + v14 8-ch 4-View SE-ResNet)
    let refinerURL = exeDir.appendingPathComponent("jp-dust-refiner.mlmodelc")
    let refinerModel = FileManager.default.fileExists(atPath: refinerURL.path) ? (try? MLModel(contentsOf: refinerURL)) : nil
    let refinerV14URL = exeDir.appendingPathComponent("jp-dust-refiner-v14.mlmodelc")
    let refinerV14Model = FileManager.default.fileExists(atPath: refinerV14URL.path) ? (try? MLModel(contentsOf: refinerV14URL)) : nil

    var weberFull = [Float](repeating: 0, count: N)
    for i in 0..<N {
        let b12 = bg12[i]
        weberFull[i] = min(5.0, max(-2.0, ((b12 - eqY[i]) / max(0.12, b12)) * 5.0))
    }

    // 4-View supplementary maps (Local CLAHE + Multi-Scale Black Top-Hat + Neutral RGB Attenuation)
    var thE7: [Float] = [], thE13: [Float] = [], thO9: [Float] = []
    var claheO: [Float] = [], neutMin: [Float] = [], neutSpr: [Float] = []
    if refinerV14Model != nil && !props.isEmpty {
        thE7  = blackTopHatBox(eqY, W2, H2, 7,  5.0)
        thE13 = blackTopHatBox(eqY, W2, H2, 13, 5.0)
        thO9  = blackTopHatBox(orY, W2, H2, 9, 30.0)
        let mu24 = gaussBlur1D(orY, W2, H2, 24.0)
        var d24 = [Float](repeating: 0, count: N)
        var d24sq = [Float](repeating: 0, count: N)
        for i in 0..<N { let d = mu24[i] - orY[i]; d24[i] = d; d24sq[i] = d * d }
        let var24 = gaussBlur1D(d24sq, W2, H2, 24.0)
        claheO = [Float](repeating: 0, count: N)
        for i in 0..<N { claheO[i] = min(5.0, max(-3.0, d24[i] / max(0.0020, sqrt(max(1e-7, var24[i]))))) }
        let bgR = gaussBlur1D(oR, W2, H2, 10.0)
        let bgG = gaussBlur1D(oG, W2, H2, 10.0)
        let bgB = gaussBlur1D(oB, W2, H2, 10.0)
        neutMin = [Float](repeating: 0, count: N)
        neutSpr = [Float](repeating: 0, count: N)
        for i in 0..<N {
            let dr = (bgR[i] - oR[i]) / max(0.05, bgR[i])
            let dg = (bgG[i] - oG[i]) / max(0.05, bgG[i])
            let db = (bgB[i] - oB[i]) / max(0.05, bgB[i])
            let mn = min(dr, min(dg, db))
            let mx = max(dr, max(dg, db))
            neutMin[i] = min(5.0, max(-2.0, mn * 35.0))
            neutSpr[i] = min(5.0, max(0.0, (mx - mn) * 35.0))
        }
    }

    func reflectIdx(_ v: Int, _ lim: Int) -> Int {
        var r = v
        if r < 0 { r = -r }
        if r >= lim { r = 2 * lim - 2 - r }
        return min(lim - 1, max(0, r))
    }

    func boxMean(_ src: [Float], _ cx: Int, _ cy: Int, _ rad: Int) -> Float {
        var s: Float = 0; var cnt: Float = 0
        for dy in -rad...rad {
            let yy = min(H2 - 1, max(0, cy + dy))
            for dx in -rad...rad {
                let xx = min(W2 - 1, max(0, cx + dx))
                s += src[yy * W2 + xx]; cnt += 1
            }
        }
        return s / max(1, cnt)
    }

    let spokeCos: [Float] = (0..<8).map { cos(Float($0) * Float.pi / 4.0) }
    let spokeSin: [Float] = (0..<8).map { sin(Float($0) * Float.pi / 4.0) }

    var finalScores = [Float](repeating: 0, count: props.count)
    var propWebers  = [Float](repeating: 0, count: props.count)
    var usedEngine = "coreml-v13-2stage"

    if let refModel = refinerModel, !props.isEmpty {
        let B = props.count
        guard let patchArr = try? MLMultiArray(shape: [NSNumber(value: B), 6, 48, 48], dataType: .float32),
              let metaArr  = try? MLMultiArray(shape: [NSNumber(value: B), 12], dataType: .float32) else {
            fail("cannot allocate stage2 buffers")
        }
        let pPtr = patchArr.dataPointer.assumingMemoryBound(to: Float.self)
        let mPtr = metaArr.dataPointer.assumingMemoryBound(to: Float.self)
        let pStr = patchArr.strides.map { $0.intValue }
        let pSB = pStr[0], pSC = pStr[1], pSY = pStr[2], pSX = pStr[3]
        let mStr = metaArr.strides.map { $0.intValue }
        let mSB = mStr[0], mSF = mStr[1]

        let hasV14 = (refinerV14Model != nil)
        let patch14Arr = hasV14 ? (try? MLMultiArray(shape: [NSNumber(value: B), 8, 48, 48], dataType: .float32)) : nil
        let meta14Arr  = hasV14 ? (try? MLMultiArray(shape: [NSNumber(value: B), 16], dataType: .float32)) : nil
        let p14Ptr = patch14Arr?.dataPointer.assumingMemoryBound(to: Float.self)
        let m14Ptr = meta14Arr?.dataPointer.assumingMemoryBound(to: Float.self)
        let p14Str = patch14Arr?.strides.map { $0.intValue } ?? [0,0,0,0]
        let m14Str = meta14Arr?.strides.map { $0.intValue } ?? [0,0]
        let pPlane = 48 * 48

        var tmpEqY = [Float](repeating: 0, count: pPlane)
        var tmpEqB = [Float](repeating: 0, count: pPlane)
        var tmpOrY = [Float](repeating: 0, count: pPlane)

        for bi in 0..<B {
            let pr = props[bi]
            let xi = pr.x, yi = pr.y
            let bOff = bi * pSB
            let b14Off = bi * p14Str[0]

            var sumY: Float = 0, sumB: Float = 0, sumO: Float = 0
            for py in 0..<48 {
                let sy = reflectIdx(yi - 24 + py, H2)
                let sRow = sy * W2
                let dRow = py * 48
                let pYOff = bOff + py * pSY
                let p14YOff = b14Off + py * p14Str[2]
                for px in 0..<48 {
                    let sx = reflectIdx(xi - 24 + px, W2)
                    let si = sRow + sx
                    let di = dRow + px
                    let vy = eqY[si], vb = eB[si], vo = orY[si]
                    tmpEqY[di] = vy; sumY += vy
                    tmpEqB[di] = vb; sumB += vb
                    tmpOrY[di] = vo; sumO += vo
                    let pOff = pYOff + px * pSX
                    pPtr[pOff + 3 * pSC] = weberFull[si]
                    pPtr[pOff + 4 * pSC] = clearP[si]
                    pPtr[pOff + 5 * pSC] = cloudP[si]
                    if let p14 = p14Ptr {
                        let o14 = p14YOff + px * p14Str[3]
                        p14[o14 + 3 * p14Str[1]] = thE7[si]
                        p14[o14 + 4 * p14Str[1]] = thE13[si]
                        p14[o14 + 5 * p14Str[1]] = neutMin[si]
                        p14[o14 + 6 * p14Str[1]] = clearP[si]
                        p14[o14 + 7 * p14Str[1]] = cloudP[si]
                    }
                }
            }
            let invP: Float = 1.0 / Float(pPlane)
            let muY = sumY * invP, muB = sumB * invP, muO = sumO * invP
            var varY: Float = 0, varB: Float = 0, varO2: Float = 0
            for k in 0..<pPlane {
                let dy = tmpEqY[k] - muY; varY += dy * dy
                let db = tmpEqB[k] - muB; varB += db * db
                let do0 = tmpOrY[k] - muO; varO2 += do0 * do0
            }
            let sdY = max(0.015, sqrt(varY * invP))
            let sdB = max(0.015, sqrt(varB * invP))
            let sdO = max(0.0025, sqrt(varO2 * invP))
            let sdO14 = max(0.0022, sqrt(varO2 * invP))
            for py in 0..<48 {
                let dRow = py * 48
                let pYOff = bOff + py * pSY
                let p14YOff = b14Off + py * p14Str[2]
                for px in 0..<48 {
                    let k = dRow + px
                    let pOff = pYOff + px * pSX
                    let v0 = min(4.5, max(-3.5, (muY - tmpEqY[k]) / sdY))
                    let v1 = min(4.5, max(-3.5, (muB - tmpEqB[k]) / sdB))
                    let v2 = min(4.5, max(-3.5, (muO - tmpOrY[k]) / sdO))
                    pPtr[pOff + 0 * pSC] = v0
                    pPtr[pOff + 1 * pSC] = v1
                    pPtr[pOff + 2 * pSC] = v2
                    if let p14 = p14Ptr {
                        let o14 = p14YOff + px * p14Str[3]
                        p14[o14 + 0 * p14Str[1]] = v0
                        p14[o14 + 1 * p14Str[1]] = v1
                        p14[o14 + 2 * p14Str[1]] = min(4.5, max(-3.5, (muO - tmpOrY[k]) / sdO14))
                    }
                }
            }

            // 12-dim (v13) & 16-dim (v14) physics & radial symmetry meta vector
            let b12 = bg12[yi * W2 + xi]
            let m1 = boxMean(eqY, xi, yi, 1)
            let m3 = boxMean(eqY, xi, yi, 3)
            let m7 = boxMean(eqY, xi, yi, 6)
            let weberR3 = (b12 - m3) / max(0.12, b12)
            let weberR7 = (b12 - m7) / max(0.12, b12)
            propWebers[bi] = weberR3
            let dipBr5 = bgB10[yi * W2 + xi] - boxMean(eB, xi, yi, 4)
            let dipOr5 = (bgO10[yi * W2 + xi] - boxMean(orY, xi, yi, 4)) * 25.0

            var spokeSum: Float = 0, spokePos: Float = 0
            var spVals = [Float](repeating: 0, count: 8)
            for k in 0..<8 {
                let sx = min(W2 - 1, max(0, Int(round(Float(xi) + spokeCos[k] * 11.0))))
                let sy = min(H2 - 1, max(0, Int(round(Float(yi) + spokeSin[k] * 11.0))))
                let dv = eqY[sy * W2 + sx] - m3
                spVals[k] = dv; spokeSum += dv
                if dv > 0.008 { spokePos += 1 }
            }
            let radialSym = spokePos / 8.0
            let ringMean = spokeSum / 8.0
            var ringVar: Float = 0
            for k in 0..<8 { let dd = spVals[k] - ringMean; ringVar += dd * dd }
            let ringCV = min(4.0, max(0.0, sqrt(ringVar / 8.0) / max(0.015, abs(ringMean))))
            let sharp = min(4.0, max(0.0, (b12 - m1) / max(0.012, b12 - m3)))

            let mVals12: [Float] = [
                pr.pTTA, pr.pRaw, clearP[yi * W2 + xi], cloudP[yi * W2 + xi], subjP[yi * W2 + xi],
                min(4.0, max(-2.0, weberR3 * 4.0)), min(4.0, max(-2.0, weberR7 * 4.0)),
                min(4.0, max(-2.0, dipBr5 * 6.0)), min(4.0, max(-2.0, dipOr5)),
                radialSym, ringCV, sharp
            ]
            let mOff = bi * mSB
            for k in 0..<12 { mPtr[mOff + k * mSF] = mVals12[k] }
            if let m14 = m14Ptr {
                let m14Off = bi * m14Str[0]
                let f14 = m14Str[1]
                for k in 0..<12 { m14[m14Off + k * f14] = mVals12[k] }
                let th7v  = boxMean(thE7,  xi, yi, 2)
                let th13v = boxMean(thE13, xi, yi, 3)
                let tho9v = boxMean(thO9,  xi, yi, 2)
                let nminv = boxMean(neutMin, xi, yi, 2)
                let nsprv = boxMean(neutSpr, xi, yi, 2)
                let clv   = boxMean(claheO,  xi, yi, 2)
                m14[m14Off + 12 * f14] = th7v
                m14[m14Off + 13 * f14] = th13v
                m14[m14Off + 14 * f14] = nminv - 0.35 * nsprv
                m14[m14Off + 15 * f14] = min(5.0, max(-2.0, 0.5 * clv + 0.5 * tho9v))
            }
        }

        if let prov2 = try? MLDictionaryFeatureProvider(dictionary: [
            "patch": MLFeatureValue(multiArray: patchArr),
            "meta":  MLFeatureValue(multiArray: metaArr)
        ]),
           let pred2 = try? refModel.prediction(from: prov2),
           let out2 = pred2.featureValue(for: "prob")?.multiArrayValue {
            let p2Ptr = out2.dataPointer.assumingMemoryBound(to: Float.self)
            let s0 = out2.strides[0].intValue
            for bi in 0..<B { finalScores[bi] = p2Ptr[bi * s0] }

            // Fuse with v14 4-View SE-ResNet (0.5 * v13 + 0.5 * v14)
            if let ref14 = refinerV14Model, let p14A = patch14Arr, let m14A = meta14Arr,
               let prov14 = try? MLDictionaryFeatureProvider(dictionary: [
                   "patch": MLFeatureValue(multiArray: p14A),
                   "meta":  MLFeatureValue(multiArray: m14A)
               ]),
               let pred14 = try? ref14.prediction(from: prov14),
               let out14 = pred14.featureValue(for: "prob")?.multiArrayValue {
                let p14O = out14.dataPointer.assumingMemoryBound(to: Float.self)
                let s14 = out14.strides[0].intValue
                for bi in 0..<B {
                    finalScores[bi] = 0.5 * finalScores[bi] + 0.5 * p14O[bi * s14]
                }
                usedEngine = "coreml-v14-4view"
            }
        } else {
            usedEngine = "coreml-region-unet"
            for bi in 0..<B { finalScores[bi] = props[bi].pTTA }
        }
    } else {
        usedEngine = "coreml-region-unet"
        for bi in 0..<props.count {
            let pr = props[bi]
            let b12 = bg12[pr.y * W2 + pr.x]
            propWebers[bi] = (b12 - boxMean(eqY, pr.x, pr.y, 3)) / max(0.12, b12)
            finalScores[bi] = pr.pTTA
        }
    }

    // 6. Final Region-Aware Two-Zone Filtering + Multi-Scale Contrast Floor + Weak Heatmap + NMS
    let bg24  = gaussBlur1D(eqY, W2, H2, 24.0)
    let bgG20 = gaussBlur1D(eG,  W2, H2, 20.0)
    let bgB20 = gaussBlur1D(eB,  W2, H2, 20.0)

    let thrClear: Float
    let thrCloud: Float
    let hiClear: Float
    let hiCloud: Float
    let baseCFloor: Float
    if usedEngine == "coreml-v14-4view" || usedEngine == "coreml-v13-2stage" {
        switch sens {
        case "low":  thrClear = 0.96; thrCloud = 0.985; baseCFloor = 0.020
        case "high": thrClear = 0.78; thrCloud = 0.910; baseCFloor = 0.012
        default:     thrClear = 0.90; thrCloud = 0.965; baseCFloor = 0.016
        }
        hiClear = 0.96; hiCloud = 0.985
    } else {
        switch sens {
        case "low":  thrClear = 0.44; thrCloud = 0.74; baseCFloor = 0.020
        case "high": thrClear = 0.22; thrCloud = 0.50; baseCFloor = 0.014
        default:     thrClear = 0.30; thrCloud = 0.60; baseCFloor = 0.016
        }
        hiClear = 0.48; hiCloud = 0.76
    }

    struct Spot {
        var x: Int; var y: Int; var r: Float; var score: Float; var cloud: Float; var high: Bool
    }
    var cands: [Spot] = []
    var weakCands: [Spot] = []
    for bi in 0..<props.count {
        let pr = props[bi]
        let s = finalScores[bi]
        let cp = cloudP[pr.y * W2 + pr.x]
        let thr = thrClear * (1.0 - cp) + thrCloud * cp
        let idxC = pr.y * W2 + pr.x
        let mY4 = boxMean(eqY, pr.x, pr.y, 4)
        let b24 = bg24[idxC]
        let w24 = (b24 - mY4) / max(0.12, b24)
        let dG  = bgG20[idxC] - boxMean(eG, pr.x, pr.y, 4)
        let dB  = bgB20[idxC] - boxMean(eB, pr.x, pr.y, 4)
        let maxC = max(propWebers[bi], max(w24, max(dG, dB)))
        let cFloor: Float = s >= 0.97 ? min(baseCFloor, 0.010) : baseCFloor
        if maxC < 0.006 { continue }
        if s >= thr && maxC >= cFloor {
            let bVal = bg12[idxC]
            var bestR: Float = 6.5
            for r in [Float(4.5), Float(6.5), Float(8.5), Float(10.5)] {
                if boxMean(eqY, pr.x, pr.y, Int(r)) < bVal - 0.012 { bestR = r }
            }
            let hiThr = hiClear * (1.0 - cp) + hiCloud * cp
            cands.append(Spot(x: pr.x, y: pr.y, r: bestR, score: s, cloud: cp, high: (s >= hiThr && maxC >= 0.020)))
        } else if s >= 0.45 && s < thr {
            weakCands.append(Spot(x: pr.x, y: pr.y, r: 9.0, score: s, cloud: cp, high: false))
        }
    }
    cands.sort { $0.score > $1.score }
    var kept: [Spot] = []
    for c in cands {
        var dup = false
        for k in kept {
            let dx = Float(c.x - k.x), dy = Float(c.y - k.y)
            if dx * dx + dy * dy < 13.0 * 13.0 { dup = true; break }
        }
        if !dup { kept.append(c) }
    }
    weakCands.sort { $0.score > $1.score }
    var weakKept: [Spot] = []
    for w in weakCands {
        var dup = false
        for k in kept {
            let dx = Float(w.x - k.x), dy = Float(w.y - k.y)
            if dx * dx + dy * dy < 16.0 * 16.0 { dup = true; break }
        }
        if !dup {
            for k in weakKept {
                let dx = Float(w.x - k.x), dy = Float(w.y - k.y)
                if dx * dx + dy * dy < 16.0 * 16.0 { dup = true; break }
            }
        }
        if !dup {
            weakKept.append(w)
            if weakKept.count >= 30 { break }
        }
    }

    let clearPct = Int(round(sumClear / Double(N) * 100.0))
    let cloudPct = Int(round(sumCloud / Double(N) * 100.0))
    let subjPct  = max(0, 100 - clearPct - cloudPct)
    var items: [String] = []
    for (idx, sp) in kept.enumerated() {
        let nx = Double(sp.x) / Double(W2)
        let ny = Double(sp.y) / Double(H2)
        let nr = Double(sp.r) / Double(W2)
        let dPx = Int(round(sp.r * 2.0))
        let lvl = sp.high ? "high" : "mid"
        let zone = sp.cloud >= 0.45 ? "cloud" : "clear"
        items.append(String(format: "{\"id\":%d,\"x\":%d,\"y\":%d,\"nx\":%.5f,\"ny\":%.5f,\"r\":%.1f,\"nr\":%.5f,\"dPx\":%d,\"score\":%.3f,\"level\":\"%@\",\"zone\":\"%@\"}",
                            idx + 1, sp.x, sp.y, nx, ny, sp.r, nr, dPx, sp.score, lvl, zone))
    }
    var weakItems: [String] = []
    for w in weakKept {
        let nx = Double(w.x) / Double(W2)
        let ny = Double(w.y) / Double(H2)
        weakItems.append(String(format: "{\"nx\":%.5f,\"ny\":%.5f,\"s\":%.3f}", nx, ny, w.score))
    }
    print("{\"ok\":true,\"engine\":\"\(usedEngine)\",\"clearPct\":\(clearPct),\"cloudPct\":\(cloudPct),\"subjPct\":\(subjPct),\"spots\":[\(items.joined(separator: ","))],\"weak\":[\(weakItems.joined(separator: ","))]}")
    exit(0)
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBCOMMAND: --reg <imagePath>
// Multi-crop Apple Vision OCR + Global ICAO Aircraft Registration Parser
// ─────────────────────────────────────────────────────────────────────────────
func jsonEscape(_ s: String) -> String {
    return s
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
        .replacingOccurrences(of: "\n", with: " ")
        .replacingOccurrences(of: "\r", with: " ")
}

func matchesRegex(_ text: String, _ pattern: String) -> Bool {
    return text.range(of: pattern, options: .regularExpression) != nil
}

func repairDigits(_ s: String) -> String {
    return s
        .replacingOccurrences(of: "O", with: "0")
        .replacingOccurrences(of: "Q", with: "0")
        .replacingOccurrences(of: "D", with: "0")
        .replacingOccurrences(of: "I", with: "1")
        .replacingOccurrences(of: "L", with: "1")
        .replacingOccurrences(of: "S", with: "5")
        .replacingOccurrences(of: "Z", with: "2")
}

func repairLetters(_ s: String) -> String {
    return s
        .replacingOccurrences(of: "0", with: "O")
        .replacingOccurrences(of: "1", with: "I")
        .replacingOccurrences(of: "5", with: "S")
        .replacingOccurrences(of: "8", with: "B")
}

func normalizeAndValidateReg(_ rawToken: String) -> (String, Double)? {
    var tok = rawToken.uppercased()
        .replacingOccurrences(of: "–", with: "-")
        .replacingOccurrences(of: "—", with: "-")
        .replacingOccurrences(of: "−", with: "-")
        .replacingOccurrences(of: "_", with: "-")
        .replacingOccurrences(of: "·", with: "-")
        .replacingOccurrences(of: "•", with: "-")
        .replacingOccurrences(of: " ", with: "")
    while tok.hasPrefix("-") || tok.hasPrefix(".") { tok.removeFirst() }
    while tok.hasSuffix("-") || tok.hasSuffix(".") { tok.removeLast() }
    if tok.count < 4 || tok.count > 10 { return nil }

    // Reject common aircraft model / stencil strings
    let denyRe = "^(A3[0-8]\\d|A220|B7[0-8]\\d|7[0-8]\\d|C919|C909|ARJ21|CRJ\\d|ERJ\\d|E1[79]\\d|ATR\\d|Q400|MD11|DC10|ETOPS|NOSTEP|DANGER|RESCUE)"
    if matchesRegex(tok, denyRe) { return nil }
    if matchesRegex(tok, "^[AB]-?(?:318|319|320|321|330|340|350|380|707|717|727|737|747|757|767|777|787)") { return nil }

    // Repair leading "8-" -> "B-" (frequent OCR confusion on painted Chinese B- prefix)
    if tok.hasPrefix("8-") && tok.count >= 6 && tok.count <= 7 {
        tok = "B-" + tok.dropFirst(2)
    }

    // 1) China / Taiwan / HK / Macau: B-XXXX / B-XXXXX / B-32E5 / B-Hxx / B-Kxx / B-Lxx / B-Mxx
    if tok.hasPrefix("B-") || (tok.hasPrefix("B") && tok.count == 5 && !tok.contains("-")) {
        let sufRaw = tok.hasPrefix("B-") ? String(tok.dropFirst(2)) : String(tok.dropFirst(1))
        let cand = "B-" + sufRaw
        if matchesRegex(cand, "^B-(?:\\d{4,5}|\\d{2}[A-Z0-9]{2}|[HKLM][A-Z]{2}|[0-9][A-Z0-9]{3})$") {
            return (cand, tok.contains("-") ? 1.25 : 1.0)
        }
        // Repair 4-5 digit numeric Chinese reg with O/I confusion (e.g. B-189O1 -> B-18901)
        if sufRaw.count == 4 || sufRaw.count == 5 {
            let digSuf = repairDigits(sufRaw)
            if matchesRegex(digSuf, "^\\d{4,5}$") {
                return ("B-" + digSuf, tok.contains("-") ? 1.05 : 0.85)
            }
        }
        if sufRaw.count == 3 {
            let letSuf = repairLetters(sufRaw)
            if matchesRegex(letSuf, "^[HKLM][A-Z]{2}$") {
                return ("B-" + letSuf, tok.contains("-") ? 1.05 : 0.85)
            }
        }
    }

    // 2) Japan: JAxxxx / JAxxxA / JAxxAA
    if tok.hasPrefix("JA") && !tok.contains("-") && tok.count == 6 {
        let suf = String(tok.dropFirst(2))
        if matchesRegex(suf, "^(?:\\d{4}|\\d{3}[A-Z]|\\d{2}[A-Z]{2}|\\d{2}[A-Z]\\d)$") {
            return ("JA" + suf, 1.15)
        }
    }

    // 3) Korea: HLxxxx
    if tok.hasPrefix("HL") && !tok.contains("-") && tok.count == 6 {
        let dig = repairDigits(String(tok.dropFirst(2)))
        if matchesRegex(dig, "^\\d{4}$") {
            return ("HL" + dig, 1.15)
        }
    }

    // 4) USA: N1..N99999 / N123AB (no hyphen, 4..6 chars, exclude I/O)
    if tok.hasPrefix("N") && !tok.contains("-") && tok.count >= 4 && tok.count <= 6 {
        if matchesRegex(tok, "^N[1-9]\\d{1,4}[A-HJ-NP-Z]{0,2}$") && tok.count <= 6 {
            return (tok, 1.02)
        }
    }

    // 5) 1-letter hyphenated (UK/DE/FR/IT/CA/IM)
    if let dash = tok.firstIndex(of: "-") {
        let pre = String(tok[..<dash])
        let suf = String(tok[tok.index(after: dash)...])

        let oneLetAlpha: Set<String> = ["G", "D", "F", "I", "M"]
        if oneLetAlpha.contains(pre) && suf.count == 4 {
            let ls = repairLetters(suf)
            if matchesRegex(ls, "^[A-Z]{4}$") {
                return (pre + "-" + ls, ls == suf ? 1.25 : 1.05)
            }
        }
        if pre == "C" && suf.count == 4 {
            let ls = repairLetters(suf)
            if matchesRegex(ls, "^[FG][A-Z]{3}$") {
                return ("C-" + ls, ls == suf ? 1.25 : 1.05)
            }
        }

        let twoLetAlpha: Set<String> = [
            "VH","ZK","9V","9M","9H","A6","A7","EC","OE","OH","PH","OO","HB","EI","CS",
            "SP","SE","LN","OY","TC","VT","PK","HS","UR","SU","ET","PR","PP","PT","PS",
            "LV","CC","XA","XB","XC","4X","4R","AP","S2","OK","OM","HA","YR","LZ","SX",
            "9A","YU","S5","YL","LY","ES","TF","5B","JY","9K","CN","TS","ZS","5Y","9N","XY"
        ]
        if twoLetAlpha.contains(pre) && suf.count == 3 {
            let ls = repairLetters(suf)
            if matchesRegex(ls, "^[A-Z]{3}$") {
                return (pre + "-" + ls, ls == suf ? 1.25 : 1.05)
            }
        }

        if pre == "VN" && suf.count == 4 {
            let first = repairLetters(String(suf.prefix(1)))
            let rest = repairDigits(String(suf.dropFirst(1)))
            if matchesRegex(first + rest, "^[A-Z]\\d{3}$") { return ("VN-" + first + rest, 1.22) }
        }
        if pre == "RP" && suf.count == 5 && suf.hasPrefix("C") {
            let rest = repairDigits(String(suf.dropFirst(1)))
            if matchesRegex(rest, "^\\d{4}$") { return ("RP-C" + rest, 1.22) }
        }
        if (pre == "VP" || pre == "VQ") && suf.count == 3 {
            let ls = repairLetters(suf)
            if matchesRegex(ls, "^[BC][A-Z]{2}$") { return (pre + "-" + ls, 1.22) }
        }
        if (pre == "RA" || pre == "UK") && suf.count == 5 {
            let ds = repairDigits(suf)
            if matchesRegex(ds, "^\\d{5}$") { return (pre + "-" + ds, 1.22) }
        }
        if pre == "HZ" && suf.count >= 2 && suf.count <= 4 && matchesRegex(suf, "^[A-Z0-9]{2,4}$") {
            return ("HZ-" + suf, 1.18)
        }
        if pre == "EW" && suf.count == 5 && matchesRegex(suf, "^\\d{3}[A-Z]{2}$") {
            return ("EW-" + suf, 1.20)
        }
        if pre == "UP" && (suf.count == 4 || suf.count == 5) && matchesRegex(suf, "^[A-Z0-9]{4,5}$") {
            return ("UP-" + suf, 1.18)
        }
        if pre == "A4O" && suf.count == 2 {
            let ls = repairLetters(suf)
            if matchesRegex(ls, "^[A-Z]{2}$") { return ("A4O-" + ls, 1.20) }
        }
        if pre == "A9C" && (suf.count == 2 || suf.count == 3) {
            let ls = repairLetters(suf)
            if matchesRegex(ls, "^[A-Z]{2,3}$") { return ("A9C-" + ls, 1.20) }
        }
        if pre == "JU" && suf.count == 4 {
            let ds = repairDigits(suf)
            if matchesRegex(ds, "^\\d{4}$") { return ("JU-" + ds, 1.18) }
        }
        if (pre == "XU" || pre == "P") && suf.count == 3 {
            let ds = repairDigits(suf)
            if matchesRegex(ds, "^\\d{3}$") { return (pre + "-" + ds, 1.15) }
        }
        if pre == "RDPL" && suf.count == 5 {
            let ds = repairDigits(suf)
            if matchesRegex(ds, "^\\d{5}$") { return ("RDPL-" + ds, 1.22) }
        }
    }
    return nil
}

func extractRegsFromLine(_ line: String) -> [(String, Double)] {
    var results: [(String, Double)] = []
    let cleaned = line.uppercased()
        .replacingOccurrences(of: "–", with: "-")
        .replacingOccurrences(of: "—", with: "-")
        .replacingOccurrences(of: "−", with: "-")
        .replacingOccurrences(of: "·", with: "-")
        .replacingOccurrences(of: "•", with: "-")
        .replacingOccurrences(of: "_", with: "-")
    // Direct token scan
    let parts = cleaned.components(separatedBy: CharacterSet(charactersIn: " \t,;:|/()[]{}<>\"'!?"))
        .filter { !$0.isEmpty }

    var candidatesToTest: [String] = []
    for p in parts { candidatesToTest.append(p) }
    // Also test adjacent pairs joined with "-" (catches "B 32E5" or "G XWBA" or "B - 32E5")
    if parts.count >= 2 {
        for i in 0..<(parts.count - 1) {
            let a = parts[i], b = parts[i + 1]
            if a.count <= 4 && b.count >= 2 && b.count <= 5 {
                candidatesToTest.append(a + "-" + b)
                candidatesToTest.append(a + b)
            }
        }
    }
    if parts.count >= 3 {
        for i in 0..<(parts.count - 2) {
            if parts[i + 1] == "-" {
                candidatesToTest.append(parts[i] + "-" + parts[i + 2])
            }
        }
    }
    var seen = Set<String>()
    for c in candidatesToTest {
        if let (reg, bonus) = normalizeAndValidateReg(c), !seen.contains(reg) {
            seen.insert(reg)
            results.append((reg, bonus))
        }
    }
    return results
}

func runOcrOnCGImage(_ cg: CGImage) -> [(String, Float)] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    req.recognitionLanguages = ["en-US"]
    req.minimumTextHeight = 0.006
    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    do {
        try handler.perform([req])
    } catch {
        return []
    }
    guard let obs = req.results else { return [] }
    var out: [(String, Float)] = []
    for item in obs {
        let tops = item.topCandidates(3)
        for (rank, cand) in tops.enumerated() {
            let rankWt: Float = rank == 0 ? 1.0 : (rank == 1 ? 0.78 : 0.62)
            out.append((cand.string, cand.confidence * rankWt))
        }
    }
    return out
}

func detectSubjectBBoxForReg(_ cg: CGImage) -> CGRect? {
    if #available(macOS 14.0, *) {
        let req = VNGenerateForegroundInstanceMaskRequest()
        let handler = VNImageRequestHandler(cgImage: cg, options: [:])
        do {
            try handler.perform([req])
            guard let obs = req.results?.first else { return nil }
            let maskBuf = try obs.generateScaledMaskForImage(forInstances: obs.allInstances, from: handler)
            CVPixelBufferLockBaseAddress(maskBuf, .readOnly)
            defer { CVPixelBufferUnlockBaseAddress(maskBuf, .readOnly) }
            let mw = CVPixelBufferGetWidth(maskBuf)
            let mh = CVPixelBufferGetHeight(maskBuf)
            let bpr = CVPixelBufferGetBytesPerRow(maskBuf)
            guard let base = CVPixelBufferGetBaseAddress(maskBuf) else { return nil }
            var minX = mw, minY = mh, maxX = -1, maxY = -1
            let step = max(1, min(mw, mh) / 220)
            for y in stride(from: 0, to: mh, by: step) {
                let row = base.advanced(by: y * bpr).assumingMemoryBound(to: Float.self)
                for x in stride(from: 0, to: mw, by: step) {
                    if row[x] > 0.35 {
                        if x < minX { minX = x }
                        if x > maxX { maxX = x }
                        if y < minY { minY = y }
                        if y > maxY { maxY = y }
                    }
                }
            }
            if maxX <= minX || maxY <= minY { return nil }
            let nx = Double(minX) / Double(mw)
            let ny = Double(minY) / Double(mh)
            let nw = Double(maxX - minX) / Double(mw)
            let nh = Double(maxY - minY) / Double(mh)
            if nw < 0.08 || nh < 0.05 { return nil }
            return CGRect(x: nx, y: ny, width: nw, height: nh)
        } catch {
            return nil
        }
    }
    return nil
}

func upscaleCrop(_ ciImg: CIImage, normRect: CGRect, ctx: CIContext, targetScale: CGFloat) -> CGImage? {
    let ext = ciImg.extent
    let x = ext.origin.x + normRect.origin.x * ext.width
    // CIImage origin is bottom-left; normRect y is top-down
    let y = ext.origin.y + (1.0 - normRect.origin.y - normRect.height) * ext.height
    let w = normRect.width * ext.width
    let h = normRect.height * ext.height
    let cropRect = CGRect(x: x, y: y, width: w, height: h).intersection(ext)
    if cropRect.width < 32 || cropRect.height < 24 { return nil }
    var cropped = ciImg.cropped(to: cropRect)
    let maxSide = max(cropRect.width, cropRect.height)
    let effScale = min(targetScale, 2000.0 / max(1.0, maxSide))
    if effScale > 1.05 {
        if let f = CIFilter(name: "CILanczosScaleTransform") {
            f.setValue(cropped, forKey: kCIInputImageKey)
            f.setValue(effScale, forKey: kCIInputScaleKey)
            f.setValue(1.0, forKey: kCIInputAspectRatioKey)
            if let out = f.outputImage { cropped = out }
        }
    }
    if let cf = CIFilter(name: "CIColorControls") {
        cf.setValue(cropped, forKey: kCIInputImageKey)
        cf.setValue(1.16, forKey: kCIInputContrastKey)
        if let out = cf.outputImage { cropped = out }
    }
    return ctx.createCGImage(cropped, from: cropped.extent)
}

func runRegMode(imagePath: String) -> Never {
    let url = URL(fileURLWithPath: imagePath)
    guard var ciOrig = CIImage(contentsOf: url, options: [.applyOrientationProperty: true]) else {
        fail("cannot load image for reg")
    }
    let ext = ciOrig.extent
    if ext.width < 32 || ext.height < 32 { fail("image too small") }
    let ctx = CIContext()
    // Cap full image pass to 2600px max side for speed while preserving sharpness
    let maxS = max(ext.width, ext.height)
    if maxS > 2600.0 {
        let sc = 2600.0 / maxS
        if let f = CIFilter(name: "CILanczosScaleTransform") {
            f.setValue(ciOrig, forKey: kCIInputImageKey)
            f.setValue(sc, forKey: kCIInputScaleKey)
            f.setValue(1.0, forKey: kCIInputAspectRatioKey)
            if let out = f.outputImage { ciOrig = out }
        }
    }
    guard let cgFull = ctx.createCGImage(ciOrig, from: ciOrig.extent) else {
        fail("cannot render cgimage")
    }

    struct ScoreAcc {
        var score: Double = 0
        var bestConf: Double = 0
        var crops: Set<String> = []
    }
    var scores: [String: ScoreAcc] = [:]

    func ingest(_ lines: [(String, Float)], cropTag: String, cropWeight: Double) {
        for (txt, conf) in lines {
            let hits = extractRegsFromLine(txt)
            for (reg, fmtBonus) in hits {
                var acc = scores[reg] ?? ScoreAcc()
                let s = Double(conf) * cropWeight * fmtBonus
                if !acc.crops.contains(cropTag) {
                    acc.score += s
                    acc.crops.insert(cropTag)
                } else if s > acc.score {
                    acc.score = s
                }
                if Double(conf) > acc.bestConf { acc.bestConf = Double(conf) }
                scores[reg] = acc
            }
        }
    }

    // Pass 1: Full image OCR
    ingest(runOcrOnCGImage(cgFull), cropTag: "full", cropWeight: 1.0)

    // Pass 2: Subject fuselage left/right 2x upscaled crops (catches small aft-fuselage registrations)
    if let sb = detectSubjectBBoxForReg(cgFull) {
        let padX = sb.width * 0.04
        let padY = sb.height * 0.06
        let x0 = max(0.0, sb.origin.x - padX)
        let y0 = max(0.0, sb.origin.y - padY)
        let x1 = min(1.0, sb.origin.x + sb.width + padX)
        let y1 = min(1.0, sb.origin.y + sb.height + padY)
        let bw = x1 - x0, bh = y1 - y0
        let leftRect = CGRect(x: x0, y: y0, width: bw * 0.58, height: bh * 0.88)
        let rightRect = CGRect(x: x1 - bw * 0.58, y: y0, width: bw * 0.58, height: bh * 0.88)
        if let cgL = upscaleCrop(ciOrig, normRect: leftRect, ctx: ctx, targetScale: 2.2) {
            ingest(runOcrOnCGImage(cgL), cropTag: "left2x", cropWeight: 1.15)
        }
        if let cgR = upscaleCrop(ciOrig, normRect: rightRect, ctx: ctx, targetScale: 2.2) {
            ingest(runOcrOnCGImage(cgR), cropTag: "right2x", cropWeight: 1.15)
        }
    } else if scores.isEmpty {
        // Fallback center band 2x crop when foreground mask unavailable
        let midRect = CGRect(x: 0.08, y: 0.18, width: 0.84, height: 0.64)
        if let cgM = upscaleCrop(ciOrig, normRect: midRect, ctx: ctx, targetScale: 2.0) {
            ingest(runOcrOnCGImage(cgM), cropTag: "mid2x", cropWeight: 1.05)
        }
    }

    let ranked = scores.map { (reg, acc) -> (String, Double, Double, Int) in
        let multiBonus = acc.crops.count >= 2 ? 0.35 : 0.0
        return (reg, acc.score + multiBonus, acc.bestConf, acc.crops.count)
    }.sorted { $0.1 > $1.1 }

    let topReg = ranked.first?.0 ?? ""
    let topConf = ranked.first?.2 ?? 0.0
    var candJson: [String] = []
    for item in ranked.prefix(4) {
        candJson.append(String(format: "{\"reg\":\"%@\",\"score\":%.3f,\"conf\":%.3f,\"hits\":%d}",
                               jsonEscape(item.0), item.1, item.2, item.3))
    }
    print(String(format: "{\"ok\":true,\"engine\":\"AppleVisionOCR\",\"reg\":\"%@\",\"confidence\":%.3f,\"candidates\":[%@]}",
                 jsonEscape(topReg), topConf, candJson.joined(separator: ",")))
    exit(0)
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBCOMMAND: --meta <imagePath>
// Fast macOS ImageIO EXIF GPS + Capture Date + IPTC Keywords extractor
// ─────────────────────────────────────────────────────────────────────────────
func parseShotDate(_ raw: String) -> String {
    // EXIF format: "2026:01:10 14:23:05" or ISO "2026-01-10T14:23:05"
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.count < 10 { return "" }
    let prefix = String(trimmed.prefix(10)).replacingOccurrences(of: ":", with: "-")
    return matchesRegex(prefix, "^\\d{4}-\\d{2}-\\d{2}$") ? prefix : ""
}

func runMetaMode(imagePath: String) -> Never {
    let url = URL(fileURLWithPath: imagePath)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] else {
        print("{\"ok\":true,\"hasGps\":false,\"lat\":null,\"lon\":null,\"shotDate\":\"\",\"keywords\":[]}")
        exit(0)
    }
    var hasGps = false
    var latVal: Double = 0
    var lonVal: Double = 0
    if let gps = props[kCGImagePropertyGPSDictionary] as? [CFString: Any] {
        if let latNum = gps[kCGImagePropertyGPSLatitude] as? NSNumber,
           let lonNum = gps[kCGImagePropertyGPSLongitude] as? NSNumber {
            var lat = latNum.doubleValue
            var lon = lonNum.doubleValue
            if let latRef = gps[kCGImagePropertyGPSLatitudeRef] as? String, latRef.uppercased() == "S" { lat = -abs(lat) }
            if let lonRef = gps[kCGImagePropertyGPSLongitudeRef] as? String, lonRef.uppercased() == "W" { lon = -abs(lon) }
            if abs(lat) <= 90 && abs(lon) <= 180 && (abs(lat) > 0.0001 || abs(lon) > 0.0001) {
                hasGps = true
                latVal = lat
                lonVal = lon
            }
        }
    }

    var shotDate = ""
    if let exif = props[kCGImagePropertyExifDictionary] as? [CFString: Any] {
        if let dto = exif[kCGImagePropertyExifDateTimeOriginal] as? String {
            shotDate = parseShotDate(dto)
        }
        if shotDate.isEmpty, let dtd = exif[kCGImagePropertyExifDateTimeDigitized] as? String {
            shotDate = parseShotDate(dtd)
        }
    }
    if shotDate.isEmpty, let tiff = props[kCGImagePropertyTIFFDictionary] as? [CFString: Any] {
        if let dt = tiff[kCGImagePropertyTIFFDateTime] as? String {
            shotDate = parseShotDate(dt)
        }
    }

    var kws: [String] = []
    if let iptc = props[kCGImagePropertyIPTCDictionary] as? [CFString: Any] {
        if let arr = iptc[kCGImagePropertyIPTCKeywords] as? [String] {
            kws.append(contentsOf: arr)
        } else if let s = iptc[kCGImagePropertyIPTCKeywords] as? String {
            kws.append(s)
        }
        if let loc = iptc[kCGImagePropertyIPTCSubLocation] as? String, !loc.isEmpty { kws.append(loc) }
        if let city = iptc[kCGImagePropertyIPTCCity] as? String, !city.isEmpty { kws.append(city) }
        if let cap = iptc[kCGImagePropertyIPTCCaptionAbstract] as? String, !cap.isEmpty { kws.append(cap) }
    }
    let kwJson = kws.prefix(24).map { "\"\(jsonEscape($0))\"" }.joined(separator: ",")
    if hasGps {
        print(String(format: "{\"ok\":true,\"hasGps\":true,\"lat\":%.6f,\"lon\":%.6f,\"shotDate\":\"%@\",\"keywords\":[%@]}",
                     latVal, lonVal, jsonEscape(shotDate), kwJson))
    } else {
        print(String(format: "{\"ok\":true,\"hasGps\":false,\"lat\":null,\"lon\":null,\"shotDate\":\"%@\",\"keywords\":[%@]}",
                     jsonEscape(shotDate), kwJson))
    }
    exit(0)
}

if CommandLine.arguments.count >= 3 && CommandLine.arguments[1] == "--meta" {
    runMetaMode(imagePath: CommandLine.arguments[2])
}

if CommandLine.arguments.count >= 3 && CommandLine.arguments[1] == "--reg" {
    runRegMode(imagePath: CommandLine.arguments[2])
}

if CommandLine.arguments.count >= 4 && CommandLine.arguments[1] == "--dust" {
    let sensArg = CommandLine.arguments.count >= 5 ? CommandLine.arguments[4] : "mid"
    runDustMode(origPath: CommandLine.arguments[2], eqPath: CommandLine.arguments[3], sens: sensArg)
}

guard CommandLine.arguments.count >= 2 else { fail("missing image path") }
let imagePath = CommandLine.arguments[1]
let url = URL(fileURLWithPath: imagePath)
guard let ciOrig = CIImage(contentsOf: url) else { fail("cannot load image") }

let origW = Double(ciOrig.extent.width)
let origH = Double(ciOrig.extent.height)
if origW < 16 || origH < 16 { fail("image too small") }

let ciCtx = CIContext()
let exeDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
let modelURL = exeDir.appendingPathComponent("jp-pose.mlmodelc")

// Helper: run CoreML YOLO11s-Pose refiner on any crop [px0..px1, py0..py1]
func runCoreML(cgOrig: CGImage, px0: Int, py0: Int, px1: Int, py1: Int, minConf: Float = 0.35) -> (Pt, Pt, Pt, Pt, Float)? {
    guard FileManager.default.fileExists(atPath: modelURL.path),
          let model = try? MLModel(contentsOf: modelURL) else {
        return nil
    }
    let cw = Double(px1 - px0), ch = Double(py1 - py0)
    guard cw >= 16, ch >= 16,
          let cgCrop = cgOrig.cropping(to: CGRect(x: px0, y: py0, width: px1 - px0, height: py1 - py0)) else {
        return nil
    }

    let sz = 640.0
    let sc = min(sz / cw, sz / ch)
    let dw = cw * sc, dh = ch * sc
    let padX = (sz - dw) / 2.0, padY = (sz - dh) / 2.0

    var pxBuf: CVPixelBuffer?
    CVPixelBufferCreate(kCFAllocatorDefault, 640, 640, kCVPixelFormatType_32BGRA, [
        kCVPixelBufferCGImageCompatibilityKey: true,
        kCVPixelBufferCGBitmapContextCompatibilityKey: true
    ] as CFDictionary, &pxBuf)
    guard let pb = pxBuf else { return nil }
    CVPixelBufferLockBaseAddress(pb, [])
    if let gctx = CGContext(
        data: CVPixelBufferGetBaseAddress(pb),
        width: 640, height: 640, bitsPerComponent: 8,
        bytesPerRow: CVPixelBufferGetBytesPerRow(pb),
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    ) {
        gctx.setFillColor(CGColor(red: 114.0/255.0, green: 114.0/255.0, blue: 114.0/255.0, alpha: 1))
        gctx.fill(CGRect(x: 0, y: 0, width: 640, height: 640))
        gctx.interpolationQuality = .high
        gctx.draw(cgCrop, in: CGRect(x: padX, y: padY, width: dw, height: dh))
    }
    CVPixelBufferUnlockBaseAddress(pb, [])

    guard let inName = model.modelDescription.inputDescriptionsByName.keys.first,
          let outName = model.modelDescription.outputDescriptionsByName.keys.first,
          let provider = try? MLDictionaryFeatureProvider(dictionary: [inName: MLFeatureValue(pixelBuffer: pb)]),
          let pred = try? model.prediction(from: provider),
          let arr = pred.featureValue(for: outName)?.multiArrayValue,
          arr.shape.count == 3, arr.shape[1].intValue >= 17 else {
        return nil
    }

    let anchors = arr.shape[2].intValue
    let strides = arr.strides.map { $0.intValue }
    let sC = strides[1], sA = strides[2]
    let ptr = arr.dataPointer.assumingMemoryBound(to: Float.self)

    var bestA = -1
    var bestConf: Float = -1
    for a in 0..<anchors {
        let conf = ptr[4 * sC + a * sA]
        if conf > bestConf { bestConf = conf; bestA = a }
    }
    if bestA < 0 || bestConf < minConf { return nil }

    func mapKp(_ idx: Int) -> Pt {
        let x640 = Double(ptr[(5 + idx * 3) * sC + bestA * sA])
        let y640 = Double(ptr[(5 + idx * 3 + 1) * sC + bestA * sA])
        let cx = clamp((x640 - padX) / sc, 0.0, cw)
        let cy = clamp((y640 - padY) / sc, 0.0, ch)
        return Pt(x: clamp((Double(px0) + cx) / origW, 0.0, 1.0),
                  y: clamp((Double(py0) + cy) / origH, 0.0, 1.0))
    }
    return (mapKp(0), mapKp(1), mapKp(2), mapKp(3), bestConf)
}

// ─────────────────────────────────────────────────────────────────────────────
// STAGE 1: Apple Vision Foreground Instance Mask (Primary Contour & Baseline)
// ─────────────────────────────────────────────────────────────────────────────
let req = VNGenerateForegroundInstanceMaskRequest()
let handler = VNImageRequestHandler(ciImage: ciOrig, options: [:])
try? handler.perform([req])

// Fallback to direct CoreML only if high confidence when Apple Vision finds no foreground
guard let obs = req.results?.first, !obs.allInstances.isEmpty,
      let maskBuf = try? obs.generateScaledMaskForImage(forInstances: obs.allInstances, from: handler) else {
    if let cgOrig = ciCtx.createCGImage(ciOrig, from: ciOrig.extent),
       let (t, b, l, r, _) = runCoreML(cgOrig: cgOrig, px0: 0, py0: 0, px1: Int(origW), py1: Int(origH), minConf: 0.68) {
        print("{\"ok\":true,\"engine\":\"coreml-fallback\",\"top\":\(normJSON(t)),\"bottom\":\(normJSON(b)),\"left\":\(normJSON(l)),\"right\":\(normJSON(r))}")
        exit(0)
    }
    fail("no foreground subject")
}

// 1A) High-res silhouette grid (up to 1000px) for sub-pixel L/R & contour snapping
let scaleHi = min(1.0, 1000.0 / max(origW, origH))
let WH = max(64, Int(round(origW * scaleHi)))
let HH = max(64, Int(round(origH * scaleHi)))
let ciMaskHi = CIImage(cvPixelBuffer: maskBuf).transformed(
    by: CGAffineTransform(
        scaleX: CGFloat(WH) / CGFloat(CVPixelBufferGetWidth(maskBuf)),
        y: CGFloat(HH) / CGFloat(CVPixelBufferGetHeight(maskBuf))
    )
)
var grayHi = [UInt8](repeating: 0, count: WH * HH)
ciCtx.render(ciMaskHi, toBitmap: &grayHi, rowBytes: WH, bounds: CGRect(x: 0, y: 0, width: WH, height: HH), format: .L8, colorSpace: CGColorSpaceCreateDeviceGray())

var MHi = [UInt8](repeating: 0, count: WH * HH)
var fgHi = 0
var allXMin = WH, allXMax = 0, allYMin = HH, allYMax = 0
for y in 0..<HH {
    for x in 0..<WH {
        let i = y * WH + x
        if grayHi[i] > 127 {
            MHi[i] = 1; fgHi += 1
            if x < allXMin { allXMin = x }
            if x > allXMax { allXMax = x }
            if y < allYMin { allYMin = y }
            if y > allYMax { allYMax = y }
        }
    }
}
if fgHi < 40 { fail("empty foreground mask") }

var hiLab = [Int32](repeating: 0, count: WH * HH)
var stack = [Int]()
stack.reserveCapacity(WH * HH / 4)
var hiBestCid: Int32 = 0, hiBestArea = 0, hiCid: Int32 = 0
for i0 in 0..<(WH * HH) {
    if hiLab[i0] != 0 || MHi[i0] == 0 { continue }
    hiCid += 1
    stack.removeAll(keepingCapacity: true)
    stack.append(i0); hiLab[i0] = hiCid
    var area = 0
    while let q = stack.popLast() {
        area += 1
        let qx = q % WH, qy = q / WH
        if qx > 0 && hiLab[q - 1] == 0 && MHi[q - 1] != 0 { hiLab[q - 1] = hiCid; stack.append(q - 1) }
        if qx < WH - 1 && hiLab[q + 1] == 0 && MHi[q + 1] != 0 { hiLab[q + 1] = hiCid; stack.append(q + 1) }
        if qy > 0 && hiLab[q - WH] == 0 && MHi[q - WH] != 0 { hiLab[q - WH] = hiCid; stack.append(q - WH) }
        if qy < HH - 1 && hiLab[q + WH] == 0 && MHi[q + WH] != 0 { hiLab[q + WH] = hiCid; stack.append(q + WH) }
    }
    if area > hiBestArea { hiBestArea = area; hiBestCid = hiCid }
}

var leftHiX = WH, rightHiX = 0
for y in 0..<HH {
    for x in 0..<WH {
        if hiLab[y * WH + x] != hiBestCid { continue }
        if x < leftHiX { leftHiX = x }
        if x > rightHiX { rightHiX = x }
    }
}
var leftYs = [Int](), rightYs = [Int]()
for y in 0..<HH {
    if hiLab[y * WH + leftHiX] == hiBestCid { leftYs.append(y) }
    if hiLab[y * WH + rightHiX] == hiBestCid { rightYs.append(y) }
}
leftYs.sort(); rightYs.sort()
let avLeft = Pt(
    x: (Double(leftHiX) + 0.5) / Double(WH),
    y: (Double(leftYs[leftYs.count / 2]) + 0.5) / Double(HH)
)
let avRight = Pt(
    x: (Double(rightHiX) + 0.5) / Double(WH),
    y: (Double(rightYs[rightYs.count / 2]) + 0.5) / Double(HH)
)

// 1B) Compact 400px grid for Apple Vision Chamfer + PCA fuselage barrel baseline
let scaleLo = min(1.0, 400.0 / max(origW, origH))
let W = max(32, Int(round(origW * scaleLo)))
let H = max(32, Int(round(origH * scaleLo)))
let ciMaskLo = CIImage(cvPixelBuffer: maskBuf).transformed(
    by: CGAffineTransform(
        scaleX: CGFloat(W) / CGFloat(CVPixelBufferGetWidth(maskBuf)),
        y: CGFloat(HH > 0 ? H : 32) / CGFloat(CVPixelBufferGetHeight(maskBuf))
    )
)
var grayLo = [UInt8](repeating: 0, count: W * H)
ciCtx.render(ciMaskLo, toBitmap: &grayLo, rowBytes: W, bounds: CGRect(x: 0, y: 0, width: W, height: H), format: .L8, colorSpace: CGColorSpaceCreateDeviceGray())
var M = [UInt8](repeating: 0, count: W * H)
for i in 0..<(W * H) { if grayLo[i] > 127 { M[i] = 1 } }

let INF: Int32 = 1_000_000
var D = [Int32](repeating: 0, count: W * H)
for y in 0..<H {
    for x in 0..<W {
        let i = y * W + x
        if M[i] == 0 { D[i] = 0; continue }
        if x == 0 || y == 0 || x == W - 1 || y == H - 1 { D[i] = 3; continue }
        var v = INF
        v = min(v, D[i - 1] + 3); v = min(v, D[i - W] + 3)
        v = min(v, D[i - W - 1] + 4); v = min(v, D[i - W + 1] + 4)
        D[i] = v
    }
}
var maxD: Int32 = 0
for y in stride(from: H - 2, through: 1, by: -1) {
    for x in stride(from: W - 2, through: 1, by: -1) {
        let i = y * W + x
        if M[i] == 0 { continue }
        var v = D[i]
        v = min(v, D[i + 1] + 3); v = min(v, D[i + W] + 3)
        v = min(v, D[i + W + 1] + 4); v = min(v, D[i + W - 1] + 4)
        D[i] = v
        if v > maxD { maxD = v }
    }
}
if maxD < 6 { fail("subject too thin") }

let coreTh = Int32(Double(maxD) * 0.42)
var lab = [Int32](repeating: 0, count: W * H)
var bestCid: Int32 = 0, bestArea = 0, cid: Int32 = 0
for i0 in 0..<(W * H) {
    if lab[i0] != 0 || D[i0] < coreTh { continue }
    cid += 1
    stack.removeAll(keepingCapacity: true)
    stack.append(i0); lab[i0] = cid
    var area = 0
    while let q = stack.popLast() {
        area += 1
        let qx = q % W, qy = q / W
        if qx > 0 && lab[q - 1] == 0 && D[q - 1] >= coreTh { lab[q - 1] = cid; stack.append(q - 1) }
        if qx < W - 1 && lab[q + 1] == 0 && D[q + 1] >= coreTh { lab[q + 1] = cid; stack.append(q + 1) }
        if qy > 0 && lab[q - W] == 0 && D[q - W] >= coreTh { lab[q - W] = cid; stack.append(q - W) }
        if qy < H - 1 && lab[q + W] == 0 && D[q + W] >= coreTh { lab[q + W] = cid; stack.append(q + W) }
    }
    if area > bestArea { bestArea = area; bestCid = cid }
}
if bestCid == 0 { fail("no core") }

var sw = 0.0, mx = 0.0, my = 0.0
for y in 0..<H {
    for x in 0..<W {
        let i = y * W + x
        if lab[i] == bestCid {
            let wt = Double(D[i]); sw += wt; mx += Double(x) * wt; my += Double(y) * wt
        }
    }
}
mx /= max(1, sw); my /= max(1, sw)
var sxx = 0.0, syy = 0.0, sxy = 0.0
for y in 0..<H {
    for x in 0..<W {
        let i = y * W + x
        if lab[i] == bestCid {
            let wt = Double(D[i]); let dx = Double(x) - mx, dy = Double(y) - my
            sxx += dx * dx * wt; syy += dy * dy * wt; sxy += dx * dy * wt
        }
    }
}
let theta = 0.5 * atan2(2.0 * sxy, sxx - syy)
let cosT = cos(theta), sinT = sin(theta)
var coreUMin = 1e9, coreUMax = -1e9
for y in 0..<H {
    for x in 0..<W {
        if lab[y * W + x] == bestCid {
            let u = (Double(x) - mx) * cosT + (Double(y) - my) * sinT
            if u < coreUMin { coreUMin = u }
            if u > coreUMax { coreUMax = u }
        }
    }
}
func sampleM(_ x: Double, _ y: Double) -> Bool {
    let ix = Int(round(x)), iy = Int(round(y))
    if ix < 0 || ix >= W || iy < 0 || iy >= H { return false }
    return M[iy * W + ix] != 0
}
let uSpan = coreUMax - coreUMin
let u0 = Int(floor(coreUMin + uSpan * 0.15))
let u1 = Int(ceil(coreUMax - uSpan * 0.15))
var tops = [Double](), bots = [Double]()
let maxV = Double(max(W, H)) * 0.45
let searchR = Int(Double(maxD) / 3.0) + 4
if u0 <= u1 {
    for ui in u0...u1 {
        let u = Double(ui)
        var vSeed: Double? = nil
        for dv in 0...searchR {
            if sampleM(mx + u * cosT - Double(dv) * sinT, my + u * sinT + Double(dv) * cosT) { vSeed = Double(dv); break }
            if sampleM(mx + u * cosT + Double(dv) * sinT, my + u * sinT - Double(dv) * cosT) { vSeed = -Double(dv); break }
        }
        guard let vs = vSeed else { continue }
        var vt = vs
        while vt > -maxV && sampleM(mx + u * cosT - (vt - 1) * sinT, my + u * sinT + (vt - 1) * cosT) { vt -= 1 }
        var vb = vs
        while vb < maxV && sampleM(mx + u * cosT - (vb + 1) * sinT, my + u * sinT + (vb + 1) * cosT) { vb += 1 }
        tops.append(vt); bots.append(vb)
    }
}
tops.sort(); bots.sort()
let tubeTop = tops.isEmpty ? -20.0 : tops[Int(Double(tops.count) * 0.58)]
let tubeBot = bots.isEmpty ? 20.0 : bots[Int(Double(bots.count) * 0.42)]

func sliceFill(_ u: Double) -> Double {
    let vStart = Int(floor(tubeTop)), vEnd = Int(ceil(tubeBot))
    var hit = 0, tot = 0
    for vi in vStart...vEnd {
        let v = Double(vi); tot += 1
        if sampleM(mx + u * cosT - v * sinT, my + u * sinT + v * cosT) { hit += 1 }
    }
    return tot > 0 ? Double(hit) / Double(tot) : 0
}
var uMin = 0.0, uMax = 0.0, gap = 0, uCur = 0.0
while uCur > -Double(W) {
    uCur -= 1.0
    if sliceFill(uCur) >= 0.35 { uMin = uCur; gap = 0 } else { gap += 1; if gap > 3 { break } }
}
gap = 0; uCur = 0.0
while uCur < Double(W) {
    uCur += 1.0
    if sliceFill(uCur) >= 0.35 { uMax = uCur; gap = 0 } else { gap += 1; if gap > 3 { break } }
}

var topP = Pt(x: mx, y: Double(H))
var botP = Pt(x: mx, y: 0)
var foundV = false
for y in 0..<H {
    for x in 0..<W {
        if M[y * W + x] == 0 { continue }
        let dx = Double(x) - mx, dy = Double(y) - my
        let u = dx * cosT + dy * sinT, v = -dx * sinT + dy * cosT
        if u < uMin || u > uMax || v < tubeTop || v > tubeBot { continue }
        foundV = true
        if Double(y) < topP.y { topP = Pt(x: Double(x), y: Double(y)) }
        if Double(y) > botP.y { botP = Pt(x: Double(x), y: Double(y)) }
    }
}
if !foundV { fail("no barrel pixels") }

let avTop = Pt(x: (topP.x + 0.5) / Double(W), y: (topP.y + 0.5) / Double(H))
let avBot = Pt(x: (botP.x + 0.5) / Double(W), y: (botP.y + 0.5) / Double(H))

var finalTop = avTop
var finalBot = avBot
var finalLeft = avLeft
var finalRight = avRight
var engineName = "apple-vision"

func maskColSpan(atX nx: Double, halfW: Double = 0.014) -> (minY: Double, maxY: Double)? {
    let x0 = max(0, Int(floor((nx - halfW) * Double(WH))))
    let x1 = min(WH - 1, Int(ceil((nx + halfW) * Double(WH))))
    if x0 > x1 { return nil }
    var yMin = HH, yMax = -1
    for x in x0...x1 {
        for y in 0..<HH {
            if hiLab[y * WH + x] == hiBestCid {
                if y < yMin { yMin = y }
                if y > yMax { yMax = y }
            }
        }
    }
    if yMax < 0 { return nil }
    return ((Double(yMin) + 0.5) / Double(HH), (Double(yMax) + 0.5) / Double(HH))
}

// Despiked Apple Vision contour + thick-core skin scanner (eliminates narrow antennas, nose wheels, tail fins & engines)
let maxRadiusNorm = (Double(maxD) / 3.0) / Double(H)

var colMinHi = [Int](repeating: HH, count: WH)
var colMaxHi = [Int](repeating: -1, count: WH)
for y in 0..<HH {
    for x in 0..<WH {
        if hiLab[y * WH + x] == hiBestCid {
            if y < colMinHi[x] { colMinHi[x] = y }
            if y > colMaxHi[x] { colMaxHi[x] = y }
        }
    }
}

func despikedSpan(atX nx: Double, halfW: Double = 0.018) -> (topY: Double, botY: Double)? {
    let x0 = max(0, Int(floor((nx - halfW) * Double(WH))))
    let x1 = min(WH - 1, Int(ceil((nx + halfW) * Double(WH))))
    if x0 > x1 { return nil }
    var tops = [Double](), bots = [Double]()
    for x in x0...x1 {
        if colMaxHi[x] >= 0 {
            tops.append((Double(colMinHi[x]) + 0.5) / Double(HH))
            bots.append((Double(colMaxHi[x]) + 0.5) / Double(HH))
        }
    }
    if tops.count < 3 { return nil }
    tops.sort(); bots.sort()
    // 25th/75th percentile removes narrow (<3% width) dorsal antennas & nose-gear wheel spikes
    return (tops[tops.count / 4], bots[(bots.count * 3) / 4])
}

func scanCoreBackedExtremes(fuseH: Double, minX: Double, maxX: Double) -> (top: Pt?, bot: Pt?) {
    // Only engage directional pitched-fuselage scan when Apple Vision PCA detects real fuselage pitch (>= 5 deg, not wing-dominated)
    let pitchSlope = sinT / (cosT >= 0 ? max(0.01, cosT) : min(-0.01, cosT))
    if abs(cosT) < 0.65 || abs(pitchSlope) < 0.09 { return (nil, nil) }
    // pitchSlope > 0: fuselage goes down-to-right (uphill = left of center, downhill = right of center)
    // pitchSlope < 0: fuselage goes up-to-right   (uphill = right of center, downhill = left of center)
    let mxNorm = (mx + 0.5) / Double(W)
    let upOnRight = (pitchSlope < 0)

    var bestTop: Pt? = nil
    var bestBot: Pt? = nil
    for cx in 0..<W {
        let nx = (Double(cx) + 0.5) / Double(W)
        if nx < minX + 0.025 || nx > maxX - 0.025 { continue }
        var cMin = H, cMax = -1
        for cy in 0..<H {
            if lab[cy * W + cx] == bestCid {
                if cy < cMin { cMin = cy }
                if cy > cMax { cMax = cy }
            }
        }
        if cMax < 0 { continue }
        guard let sp = despikedSpan(atX: nx) else { continue }
        let colH = sp.botY - sp.topY
        if colH > fuseH * 1.18 || colH < fuseH * 0.45 { continue }

        let coreTopNorm = (Double(cMin) + 0.5) / Double(H)
        let coreBotNorm = (Double(cMax) + 0.5) / Double(H)

        // Check uphill half for pitched fuselage crown (0.53 * maxRadius rejects vertical tail fillets)
        let inUphill = upOnRight ? (nx >= mxNorm) : (nx <= mxNorm)
        if inUphill {
            let topDist = coreTopNorm - sp.topY
            if topDist >= -0.004 && topDist <= maxRadiusNorm * 0.53 {
                if bestTop == nil || sp.topY < bestTop!.y {
                    bestTop = Pt(x: nx, y: sp.topY)
                }
            }
        }

        // Check downhill half for pitched fuselage belly/chin (skips mid-body engines/gear; 0.53 * maxRadius rejects stabilizers/wheels)
        let inDownhill = upOnRight ? (nx <= mxNorm - 0.04) : (nx >= mxNorm + 0.04)
        if inDownhill {
            let botDist = sp.botY - coreBotNorm
            if botDist >= -0.004 && botDist <= maxRadiusNorm * 0.53 {
                if bestBot == nil || sp.botY > bestBot!.y {
                    bestBot = Pt(x: nx, y: sp.botY)
                }
            }
        }
    }
    return (bestTop, bestBot)
}

func snapLevelRoof(mlTop: Pt, fuseH: Double, minX: Double, maxX: Double) -> Pt? {
    // For level / near-level fuselages (< 5 deg pitch), find clean unoccluded core-backed roof columns
    // so the top line never sinks inside the fuselage when mlTop.x falls under a tail fin or winglet.
    let pitchSlope = sinT / (cosT >= 0 ? max(0.01, cosT) : min(-0.01, cosT))
    if abs(cosT) < 0.65 || abs(pitchSlope) >= 0.09 { return nil }
    let maxLift = max(0.06, fuseH * 0.40)
    var cands = [Pt]()
    for cx in 0..<W {
        let nx = (Double(cx) + 0.5) / Double(W)
        if nx < minX + 0.08 || nx > maxX - 0.08 { continue }
        var cMin = H, cMax = -1
        for cy in 0..<H {
            if lab[cy * W + cx] == bestCid {
                if cy < cMin { cMin = cy }
                if cy > cMax { cMax = cy }
            }
        }
        if cMax < 0 { continue }
        guard let sp = despikedSpan(atX: nx, halfW: 0.016) else { continue }
        let coreTopNorm = (Double(cMin) + 0.5) / Double(H)
        let topDist = coreTopNorm - sp.topY
        if topDist >= -0.004 && topDist <= maxRadiusNorm * 0.53 && abs(sp.topY - mlTop.y) <= maxLift {
            cands.append(Pt(x: nx, y: sp.topY))
        }
    }
    if cands.count < 5 { return nil }
    let sortedY = cands.map { $0.y }.sorted()
    let roofY = sortedY[sortedY.count / 4]
    var bestX = mlTop.x
    var bestDx = 1e9
    for c in cands where abs(c.y - roofY) <= 0.006 {
        let dx = abs(c.x - mlTop.x)
        if dx < bestDx { bestDx = dx; bestX = c.x }
    }
    return Pt(x: bestX, y: roofY)
}

// ─────────────────────────────────────────────────────────────────────────────
// STAGE 2 & 3: CoreML Refiner on Apple Vision Crop + Apple-Vision-Primary Fusion
// ─────────────────────────────────────────────────────────────────────────────
let x0 = clamp(Double(allXMin) / Double(WH) - 0.06, 0.0, 1.0)
let x1 = clamp(Double(allXMax) / Double(WH) + 0.06, 0.0, 1.0)
let y0 = clamp(Double(allYMin) / Double(HH) - 0.10, 0.0, 1.0)
let y1 = clamp(Double(allYMax) / Double(HH) + 0.10, 0.0, 1.0)
let px0 = Int(round(x0 * origW))
let px1 = max(px0 + 16, min(Int(origW), Int(round(x1 * origW))))
let py0 = Int(round(y0 * origH))
let py1 = max(py0 + 16, min(Int(origH), Int(round(y1 * origH))))

if let cgOrig = ciCtx.createCGImage(ciOrig, from: ciOrig.extent),
   let (mlTop, mlBot, mlLeft, mlRight, _) = runCoreML(cgOrig: cgOrig, px0: px0, py0: py0, px1: px1, py1: py1),
   mlTop.y < mlBot.y - 0.02, mlLeft.x < mlRight.x - 0.05 {

    // 1) Left / Right: Apple Vision pixel extremes primary; CoreML only trims background bleed (>4.5%)
    if mlLeft.x - avLeft.x > 0.045 { finalLeft = mlLeft }
    if avRight.x - mlRight.x > 0.045 { finalRight = mlRight }

    let fuseH = max(0.04, mlBot.y - mlTop.y)
    let coreExt = scanCoreBackedExtremes(fuseH: fuseH, minX: finalLeft.x, maxX: finalRight.x)

    // 2) Top: start with CoreML refiner, upgrade to Apple Vision core-backed contour extreme (pitched or level)
    var tx = clamp(mlTop.x, finalLeft.x + 0.01, finalRight.x - 0.01)
    var ty = mlTop.y
    if let sp = despikedSpan(atX: tx, halfW: 0.014) {
        if abs(sp.topY - ty) <= 0.025 || ty < sp.topY { ty = sp.topY }
        else { ty = min(ty, sp.botY - 0.02) }
    }
    if let ct = coreExt.top, ct.y < ty - 0.004 {
        tx = ct.x; ty = ct.y
    } else if let lr = snapLevelRoof(mlTop: mlTop, fuseH: fuseH, minX: finalLeft.x, maxX: finalRight.x),
              lr.y < ty - 0.003 && (ty - lr.y) <= max(0.06, fuseH * 0.40) {
        tx = lr.x; ty = lr.y
    }

    // 3) Bottom: start with CoreML refiner (captures wingbox above gear/engines), upgrade to Apple Vision core-backed contour extreme if lower
    var bx = clamp(mlBot.x, finalLeft.x + 0.01, finalRight.x - 0.01)
    var by = mlBot.y
    if let sp = despikedSpan(atX: bx, halfW: 0.014) {
        if abs(sp.botY - by) <= 0.025 || by > sp.botY { by = sp.botY }
        else { by = max(by, max(ty + 0.02, sp.topY + 0.01)) }
    }
    if let cb = coreExt.bot, cb.y > by + 0.004 {
        bx = cb.x; by = cb.y
    }

    if ty < by - 0.015 {
        finalTop = Pt(x: tx, y: ty)
        finalBot = Pt(x: bx, y: by)
        engineName = "apple-vision+coreml-refiner"
    }
}

print("{\"ok\":true,\"engine\":\"\(engineName)\",\"top\":\(normJSON(finalTop)),\"bottom\":\(normJSON(finalBot)),\"left\":\(normJSON(finalLeft)),\"right\":\(normJSON(finalRight))}")
