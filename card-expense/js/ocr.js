/* 정산품의서 v1.1 — 영수증 이미지 보정 · 다중 패스 OCR · 국내 영수증 특화 파서
 *
 * 설계 원칙
 *  - 모든 처리는 기기 안에서만 (Tesseract.js kor+eng, 순수 JS 이미지 처리). 외부 API·서버 없음.
 *  - 1차는 빠르게, 금액·날짜가 없거나 신뢰도가 낮을 때만 2·3차 보정 패스를 추가로 돌린다.
 *  - 파서는 "실제 결제금액"을 공급가액·부가세·단가·수량·승인번호·사업자번호와 혼동하지 않도록
 *    키워드 가중치 + 제외 규칙 + 공급가액+부가세 교차검증으로 판정하고, 필드별 신뢰도를 돌려준다.
 */
(function () {
  'use strict';
  const { ITEMS, ITEM_BY_ID } = window.CE;

  /* ============================================================ 이미지 해석 */
  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  // JPEG EXIF orientation (1~8)
  function exifOrientation(buf) {
    try {
      const dv = new DataView(buf);
      if (dv.getUint16(0) !== 0xFFD8) return 1;
      let off = 2;
      while (off + 4 < dv.byteLength) {
        if (dv.getUint16(off) !== 0xFFE1) { off += 2 + dv.getUint16(off + 2); continue; }
        const len = dv.getUint16(off + 2);
        if (dv.getUint32(off + 4) !== 0x45786966) { off += 2 + len; continue; } // 'Exif'
        const tiff = off + 10;
        const little = dv.getUint16(tiff) === 0x4949;
        const rd16 = (p) => dv.getUint16(p, little);
        const rd32 = (p) => dv.getUint32(p, little);
        if (rd16(tiff + 2) !== 0x002A) return 1;
        const ifd = tiff + rd32(tiff + 4);
        const n = rd16(ifd);
        for (let i = 0; i < n; i++) {
          const e = ifd + 2 + i * 12;
          if (rd16(e) === 0x0112) return rd16(e + 8) || 1;
        }
        return 1;
      }
    } catch (e) { /* noop */ }
    return 1;
  }

  function jpegSize(buf) {
    try {
      const dv = new DataView(buf);
      let off = 2;
      while (off + 9 < dv.byteLength) {
        if (dv.getUint8(off) !== 0xFF) { off++; continue; }
        const m = dv.getUint8(off + 1);
        if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
          return { h: dv.getUint16(off + 5), w: dv.getUint16(off + 7) };
        }
        const len = dv.getUint16(off + 2);
        if (!len) break;
        off += 2 + len;
      }
    } catch (e) { /* noop */ }
    return null;
  }

  async function decode(blob) {
    let buf = null;
    try { buf = await blob.arrayBuffer(); } catch (e) { /* noop */ }
    let orientation = 1;
    if (buf && /jpe?g/i.test(blob.type || '')) orientation = exifOrientation(buf);
    // createImageBitmap(imageOrientation:'none') 로 픽셀을 그대로 받아 EXIF 회전을 직접 적용
    let src = null;
    let raw = false;
    try {
      src = await createImageBitmap(blob, { imageOrientation: 'none' });
      raw = true;
    } catch (e) {
      try { src = await createImageBitmap(blob); } catch (e2) { src = await loadImage(blob); orientation = 1; }
    }
    // 브라우저가 imageOrientation:'none' 을 무시하고 이미 회전한 경우를 판별
    if (raw && orientation >= 5 && orientation <= 8 && buf) {
      const jp = jpegSize(buf);
      if (jp && src.width === jp.h && src.height === jp.w) orientation = 1;
    }
    if (!raw) orientation = 1;
    return { src, orientation, w: src.width, h: src.height };
  }

  function drawOriented(src, orientation, scale) {
    const w = Math.max(1, Math.round(src.width * (scale || 1)));
    const h = Math.max(1, Math.round(src.height * (scale || 1)));
    const swap = orientation >= 5 && orientation <= 8;
    const c = document.createElement('canvas');
    c.width = swap ? h : w;
    c.height = swap ? w : h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.save();
    switch (orientation) {
      case 2: ctx.translate(w, 0); ctx.scale(-1, 1); break;
      case 3: ctx.translate(w, h); ctx.rotate(Math.PI); break;
      case 4: ctx.translate(0, h); ctx.scale(1, -1); break;
      case 5: ctx.rotate(0.5 * Math.PI); ctx.scale(1, -1); break;
      case 6: ctx.rotate(0.5 * Math.PI); ctx.translate(0, -h); break;
      case 7: ctx.rotate(0.5 * Math.PI); ctx.translate(w, -h); ctx.scale(-1, 1); break;
      case 8: ctx.rotate(-0.5 * Math.PI); ctx.translate(-w, 0); break;
      default: break;
    }
    ctx.drawImage(src, 0, 0, w, h);
    ctx.restore();
    return c;
  }

  /* ============================================================ 픽셀 처리 */
  function grayOf(canvas) {
    const { width: w, height: h } = canvas;
    const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    const g = new Uint8ClampedArray(w * h);
    for (let i = 0, j = 0; j < g.length; i += 4, j++) {
      g[j] = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
    }
    return { g, w, h };
  }
  function putGray(canvas, g) {
    const { width: w, height: h } = canvas;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, w, h);
    const px = img.data;
    for (let i = 0, j = 0; j < g.length; i += 4, j++) { px[i] = px[i + 1] = px[i + 2] = g[j]; px[i + 3] = 255; }
    ctx.putImageData(img, 0, 0);
  }

  // 2~98% 구간 대비 스트레치
  function stretch(g) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < g.length; i++) hist[g[i]]++;
    const total = g.length, lowN = total * 0.02, highN = total * 0.98;
    let acc = 0, lo = 0, hi = 255;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= lowN) { lo = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= total - highN) { hi = v; break; } }
    if (hi - lo < 20) { lo = 0; hi = 255; }
    const k = 255 / (hi - lo);
    for (let i = 0; i < g.length; i++) { const v = (g[i] - lo) * k; g[i] = v < 0 ? 0 : v > 255 ? 255 : v; }
    return g;
  }

  // 적분 영상 기반 박스 평균 (O(1)/px)
  function boxMean(g, w, h, r, sq) {
    const W = w + 1;
    const sum = new Float64Array(W * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        const v = sq ? g[y * w + x] * g[y * w + x] : g[y * w + x];
        row += v;
        sum[(y + 1) * W + x + 1] = sum[y * W + x + 1] + row;
      }
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
        const area = (x1 - x0 + 1) * (y1 - y0 + 1);
        const s = sum[(y1 + 1) * W + x1 + 1] - sum[y0 * W + x1 + 1] - sum[(y1 + 1) * W + x0] + sum[y0 * W + x0];
        out[y * w + x] = s / area;
      }
    }
    return out;
  }

  // 그림자/조명 보정: 지역 배경으로 나눠 평탄화
  function flattenLighting(g, w, h, radius) {
    const r = radius || Math.max(12, Math.round(Math.max(w, h) / 22));
    const bg = boxMean(g, w, h, r, false);
    const out = new Uint8ClampedArray(g.length);
    for (let i = 0; i < g.length; i++) {
      const v = (g[i] / Math.max(24, bg[i])) * 210;
      out[i] = v > 255 ? 255 : v;
    }
    return out;
  }

  // CLAHE 유사: 타일 히스토그램 평활화 + 쌍선형 보간
  function clahe(g, w, h, tilesX, tilesY, clipLimit) {
    tilesX = tilesX || 8; tilesY = tilesY || 8; clipLimit = clipLimit || 3;
    const tw = Math.max(1, Math.ceil(w / tilesX)), th = Math.max(1, Math.ceil(h / tilesY));
    const maps = [];
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        const hist = new Uint32Array(256);
        const x0 = tx * tw, y0 = ty * th;
        const x1 = Math.min(w, x0 + tw), y1 = Math.min(h, y0 + th);
        let n = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { hist[g[y * w + x]]++; n++; }
        const limit = Math.max(1, (n / 256) * clipLimit);
        let excess = 0;
        for (let v = 0; v < 256; v++) if (hist[v] > limit) { excess += hist[v] - limit; hist[v] = limit; }
        const add = excess / 256;
        const lut = new Uint8ClampedArray(256);
        let acc = 0;
        for (let v = 0; v < 256; v++) { acc += hist[v] + add; lut[v] = (acc / n) * 255; }
        maps.push(lut);
      }
    }
    const out = new Uint8ClampedArray(g.length);
    for (let y = 0; y < h; y++) {
      const fy = Math.min(tilesY - 1, Math.floor(y / th));
      const wy = (y - fy * th) / th;
      const ty0 = fy, ty1 = Math.min(tilesY - 1, fy + 1);
      for (let x = 0; x < w; x++) {
        const fx = Math.min(tilesX - 1, Math.floor(x / tw));
        const wx = (x - fx * tw) / tw;
        const fx1 = Math.min(tilesX - 1, fx + 1);
        const v = g[y * w + x];
        const a = maps[ty0 * tilesX + fx][v], b = maps[ty0 * tilesX + fx1][v];
        const c = maps[ty1 * tilesX + fx][v], d = maps[ty1 * tilesX + fx1][v];
        out[y * w + x] = (a * (1 - wx) + b * wx) * (1 - wy) + (c * (1 - wx) + d * wx) * wy;
      }
    }
    return out;
  }

  function median3(g, w, h) {
    const out = new Uint8ClampedArray(g.length);
    const win = new Uint8Array(9);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = Math.min(h - 1, Math.max(0, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const xx = Math.min(w - 1, Math.max(0, x + dx));
            win[n++] = g[yy * w + xx];
          }
        }
        // 9개 정렬 (삽입 정렬)
        for (let i = 1; i < 9; i++) { const v = win[i]; let j = i - 1; while (j >= 0 && win[j] > v) { win[j + 1] = win[j]; j--; } win[j + 1] = v; }
        out[y * w + x] = win[4];
      }
    }
    return out;
  }

  function unsharp(g, w, h, amount) {
    amount = amount == null ? 0.9 : amount;
    const b = boxMean(g, w, h, 1, false);
    const out = new Uint8ClampedArray(g.length);
    for (let i = 0; i < g.length; i++) {
      const v = g[i] + amount * (g[i] - b[i]);
      out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    return out;
  }

  function otsu(g) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < g.length; i++) hist[g[i]]++;
    const total = g.length;
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0, wB = 0, best = -1, thr = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const v = wB * wF * (mB - mF) * (mB - mF);
      if (v > best) { best = v; thr = t; }
    }
    return thr;
  }

  // Sauvola 지역 이진화 (불균일 조명에 강함)
  function sauvola(g, w, h, win, k) {
    win = win || 31; k = k == null ? 0.22 : k;
    const r = Math.floor(win / 2);
    const mean = boxMean(g, w, h, r, false);
    const sq = boxMean(g, w, h, r, true);
    const out = new Uint8ClampedArray(g.length);
    for (let i = 0; i < g.length; i++) {
      const m = mean[i];
      const sd = Math.sqrt(Math.max(0, sq[i] - m * m));
      const t = m * (1 + k * (sd / 128 - 1));
      out[i] = g[i] > t ? 255 : 0;
    }
    return out;
  }

  /* ---------- 기울기 보정 ---------- */
  function estimateSkew(g, w, h) {
    // 400px 폭으로 줄여서 행 투영 분산이 최대가 되는 각도를 찾는다
    const scale = Math.min(1, 400 / w);
    const sw = Math.max(40, Math.round(w * scale)), sh = Math.max(40, Math.round(h * scale));
    const small = new Uint8Array(sw * sh);
    for (let y = 0; y < sh; y++) {
      const sy = Math.min(h - 1, Math.round(y / scale));
      for (let x = 0; x < sw; x++) {
        const sx = Math.min(w - 1, Math.round(x / scale));
        small[y * sw + x] = g[sy * w + sx] < 140 ? 1 : 0;
      }
    }
    let bestAngle = 0, bestScore = -1;
    for (let a = -6; a <= 6; a += 0.5) {
      const tan = Math.tan((a * Math.PI) / 180);
      const rows = new Float64Array(sh + Math.ceil(Math.abs(tan) * sw) + 2);
      for (let y = 0; y < sh; y++) {
        const base = y + (tan > 0 ? 0 : Math.abs(tan) * sw);
        for (let x = 0; x < sw; x++) {
          if (!small[y * sw + x]) continue;
          const idx = Math.round(base + x * tan);
          if (idx >= 0 && idx < rows.length) rows[idx]++;
        }
      }
      let s = 0;
      for (let i = 0; i < rows.length; i++) s += rows[i] * rows[i];
      if (s > bestScore) { bestScore = s; bestAngle = a; }
    }
    return Math.abs(bestAngle) >= 0.75 ? bestAngle : 0;
  }

  function rotateCanvas(canvas, deg) {
    const rad = (deg * Math.PI) / 180;
    const { width: w, height: h } = canvas;
    const cw = Math.ceil(Math.abs(w * Math.cos(rad)) + Math.abs(h * Math.sin(rad)));
    const ch = Math.ceil(Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad)));
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch);
    ctx.translate(cw / 2, ch / 2); ctx.rotate(rad); ctx.drawImage(canvas, -w / 2, -h / 2);
    return c;
  }

  /* ============================================================ 전처리 패스 */
  const PASS_LABEL = {
    fast: '기본 보정',
    shadow: '그림자 제거·대비',
    binary: '적응형 이진화',
    roi: '상·하단 확대 재인식'
  };

  let baseCache = null; // { blob, canvas, skew }
  async function baseCanvas(blob) {
    if (baseCache && baseCache.blob === blob) return baseCache;
    const { src, orientation, w } = await decode(blob);
    const target = Math.max(1500, Math.min(2400, w));
    const scale = Math.min(3, Math.max(0.45, target / w));
    let canvas = drawOriented(src, orientation, scale);
    if (canvas.width > canvas.height * 1.6) {
      // 가로로 누운 영수증 사진은 세로로 세운다 (텍스트가 세로인 경우)
      canvas = rotateCanvas(canvas, 90);
    }
    const { g } = grayOf(canvas);
    const skew = estimateSkew(g, canvas.width, canvas.height);
    // 1차(fast)는 원본 기울기 그대로 인식하고, 필요할 때만 이후 패스에서 회전 보정한다
    baseCache = { blob, canvas, skew, orientation };
    if (src.close) { try { src.close(); } catch (e) { /* noop */ } }
    return baseCache;
  }

  async function prepareCanvas(blob, mode) {
    const base = await baseCanvas(blob);
    let srcCanvas = base.canvas;
    if (mode !== 'fast' && base.skew) srcCanvas = rotateCanvas(base.canvas, -base.skew);
    const c = document.createElement('canvas');
    c.width = srcCanvas.width; c.height = srcCanvas.height;
    c.getContext('2d', { willReadFrequently: true }).drawImage(srcCanvas, 0, 0);
    const { g, w, h } = grayOf(c);
    let out = g;
    if (mode === 'fast') {
      out = unsharp(stretch(g), w, h, 0.7);
    } else if (mode === 'shadow') {
      out = flattenLighting(g, w, h);
      out = clahe(out, w, h, 8, 8, 2.6);
      out = median3(out, w, h);
      out = unsharp(stretch(out), w, h, 1.0);
    } else if (mode === 'binary') {
      out = flattenLighting(g, w, h);
      out = sauvola(out, w, h, Math.max(21, Math.round(w / 45) | 1), 0.24);
    } else if (mode === 'gray') {
      out = stretch(g);
    } else if (mode === 'contrast') {
      out = unsharp(stretch(g), w, h, 1.4);
    } else if (mode === 'raw') {
      out = g;
    }
    putGray(c, out);
    return { canvas: c, skew: base.skew, orientation: base.orientation };
  }

  function cropCanvas(canvas, topFrac, bottomFrac) {
    const y0 = Math.round(canvas.height * topFrac), y1 = Math.round(canvas.height * bottomFrac);
    const c = document.createElement('canvas');
    c.width = canvas.width; c.height = Math.max(1, y1 - y0);
    c.getContext('2d').drawImage(canvas, 0, y0, canvas.width, c.height, 0, 0, canvas.width, c.height);
    return c;
  }

  /* ============================================================ Tesseract */
  let workerPromise = null;
  let progressCb = null;

  function createWorker() {
    const base = new URL('./', location.href);
    return Tesseract.createWorker('kor+eng', 1, {
      workerPath: new URL('vendor/worker.min.js', base).href,
      corePath: new URL('vendor/', base).href,
      langPath: new URL('vendor/lang', base).href,
      logger: m => { if (progressCb) progressCb(m); },
      errorHandler: e => console.warn('[tesseract]', e)
    });
  }
  async function getWorker(onProgress) {
    progressCb = onProgress || null;
    if (!workerPromise) {
      workerPromise = (async () => {
        const w = await createWorker();
        await w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
        return w;
      })().catch(err => { workerPromise = null; throw err; });
    }
    return workerPromise;
  }
  async function terminate() {
    if (!workerPromise) return;
    try { const w = await workerPromise; await w.terminate(); } catch (e) { /* noop */ }
    workerPromise = null;
  }

  async function recognizeCanvas(canvas, onProgress) {
    const worker = await getWorker(onProgress);
    const t0 = performance.now();
    const res = await worker.recognize(canvas);
    const data = res.data || {};
    return { text: data.text || '', confidence: data.confidence || 0, ms: Math.round(performance.now() - t0) };
  }

  /* ============================================================ 텍스트 정규화 */
  function norm(text) {
    return String(text || '')
      .replace(/\r/g, '')
      .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[：]/g, ':').replace(/[．]/g, '.').replace(/[，]/g, ',')
      .replace(/[|│┃¦]/g, ' ')
      .replace(/[ \t]{2,}/g, ' ');
  }

  // OCR이 숫자를 글자로 잘못 읽은 흔한 경우만 보정 (숫자 문맥일 때)
  function fixDigits(tok) {
    if (!/\d/.test(tok)) return tok;
    return tok
      .replace(/[OoQ]/g, '0').replace(/[lI|]/g, '1').replace(/[Ss]/g, '5')
      .replace(/[B]/g, '8').replace(/[Zz]/g, '2').replace(/[^0-9]/g, '');
  }

  const MASK_PATTERNS = [
    /\d{4}[-.\s]\d{4}[-.\s]\d{4}[-.\s]\d{4}/g,          // 카드번호
    /\d{3}[-.\s]\d{2}[-.\s]\d{5}/g,                     // 사업자등록번호
    /\d{2,3}[-.\s]\d{3,4}[-.\s]\d{4}/g,                 // 전화번호
    /\d{4}[-.\s]\d{2}[-.\s]\d{2}/g,                     // 날짜
    /\d{1,2}:\d{2}(?::\d{2})?/g                         // 시각
  ];
  function stripMasks(line) {
    let s = line;
    for (const re of MASK_PATTERNS) s = s.replace(re, ' ');
    return s;
  }

  function numbersIn(line) {
    const out = [];
    const re = /(?:₩|KRW)?\s*(\d{1,3}(?:[.,]\d{3})+|\d{3,9})\s*(원)?/g;
    let m;
    while ((m = re.exec(line))) {
      const raw = m[1];
      const v = Number(raw.replace(/[.,]/g, ''));
      if (!isFinite(v)) continue;
      if (!m[1].includes(',') && raw.length >= 8) continue;   // 승인번호·일련번호 등
      out.push({ value: v, raw, comma: /[.,]/.test(raw.slice(1)), won: !!m[2], index: m.index });
    }
    return out;
  }

  /* ============================================================ 금액 */
  const AMT_KEYS = [
    { id: '총결제금액', w: 10, re: /(총\s*)?결제\s*금액|결제\s*금/ },
    { id: '합계금액', w: 10, re: /합\s*[계게]\s*금액/ },
    { id: '승인금액', w: 9, re: /승인\s*금액/ },
    { id: '청구금액', w: 9, re: /청구\s*금액/ },
    { id: '받을금액', w: 8, re: /받을\s*금액|납부\s*금액|지불\s*금액|지급\s*금액|정산\s*금액|주차\s*요금/ },
    { id: '총액', w: 8, re: /[총충]\s*액|[총충]\s*금액|TOTAL|total/i },
    { id: '판매금액', w: 6, re: /판매\s*금액/ },
    { id: '합계', w: 7, re: /합\s*[계게](?!\s*금액)/ },
    { id: '금액', w: 3, re: /금\s*액/ }
  ];
  const AMT_NEG = /공급\s*가액|공급\s*가|부가\s*세|세\s*액|면세\s*금액|과세\s*표준|할인|에누리|봉사료|포인트|적립|잔액|거스름|받은\s*금액|단가|수량|리터|주유량|입차|출차|승인\s*번호|사업자|전화|카드\s*번호|할부|개월|NO\b|번호/;
  const UNIT_HINT = /(단가|unit\s*price|리터|L\b|ℓ|주유량|수량|개\s*당)/;

  const NOISY_LINE = /승인\s*번호|사업자|카드\s*번호|전화|TEL|NO\.|번호|할부|개월|시리얼|가맹\s*번호/i;
  function isNoisyLine(line) { return NOISY_LINE.test(line); }

  function bestAmountInLine(line) {
    const cleaned = stripMasks(line);
    const nums = numbersIn(cleaned).filter(n => n.value >= 100 && n.value <= 100000000);
    if (!nums.length) return null;
    // 같은 값이 줄에 하나뿐이면 그 값, 여러 개면 '원' 표시 > 쉼표 > 오른쪽 우선
    const withWon = nums.filter(n => n.won);
    const pool = withWon.length ? withWon : nums;
    let pick = pool[pool.length - 1];
    for (const n of pool) if (n.value > pick.value && !UNIT_HINT.test(line)) pick = n;
    return pick;
  }

  function parseAmount(lines) {
    const cands = [];
    // 1) 키워드 기반
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const compact = line.replace(/\s/g, '');
      if (!compact) continue;
      if (isNoisyLine(line)) continue;
      let key = null;
      for (const k of AMT_KEYS) if (k.re.test(line)) { key = k; break; }
      if (!key) continue;
      const neg = AMT_NEG.test(line) && !/합계|총액|결제|승인\s*금액|청구|받을/.test(line);
      let pick = bestAmountInLine(line);
      if (!pick) {
        for (let j = i + 1; j <= Math.min(i + 2, lines.length - 1); j++) {
          if (isNoisyLine(lines[j])) continue;
          pick = bestAmountInLine(lines[j]);
          if (pick) break;
        }
      }
      if (!pick) continue;
      if (String(pick.value).length === 4 && pick.value === Number(findCard4(lines.join('\n')))) continue;
      let score = key.w * 10;
      if (neg) score -= 55;
      if (pick.won) score += 4;
      if (pick.comma) score += 2;
      if (i > lines.length * 0.55) score += 2;
      if (UNIT_HINT.test(line)) score -= 35;
      cands.push({ value: pick.value, score, key: key.id, line, index: i, neg });
    }

    // 2) 공급가액 / 부가세 교차검증
    const supply = findLabelled(lines, /공급\s*가액|공급\s*가|과세\s*표준/);
    const vat = findLabelled(lines, /부가\s*세|세\s*액|VAT/i);
    let cross = null;
    if (supply && vat) {
      const sum = supply + vat;
      const tol = Math.max(3, Math.round(sum * 0.012));
      cross = { supply, vat, sum, ok: false };
      const near = cands.filter(c => Math.abs(c.value - sum) <= tol);
      if (near.length) {
        near[0].score += 45; cross.ok = true; cross.matched = near[0].value;
      } else {
        // 부가세율이 10% 전후일 때만 공급가+부가세를 신뢰한다 (오인식 방어)
        const ratio = supply > 0 ? vat / supply : 0;
        const vatPlausible = ratio > 0.03 && ratio < 0.14;
        if (vatPlausible && sum >= 1000) {
          cands.push({ value: sum, score: 96, key: '공급가+부가세', line: '교차검증', index: -1 });
          cross.matched = sum;
          cross.ok = true;
          cross.corrected = true;
        } else {
          cross.ok = false;
          cross.suspicious = true;
        }
      }
    }

    // 3) 보조 후보: 쉼표 숫자 최댓값 (하단 60%)
    let fallback = null;
    const lower = lines.slice(Math.floor(lines.length * 0.4));
    for (const line of lower) {
      for (const n of numbersIn(stripMasks(line))) {
        if (n.value < 1000 || n.value > 20000000) continue;
        if (UNIT_HINT.test(line)) continue;
        if (!fallback || n.value > fallback) fallback = n.value;
      }
    }
    if (!cands.length && fallback) cands.push({ value: fallback, score: 42, key: '최댓값', line: '', index: -1 });

    cands.sort((a, b) => b.score - a.score || b.value - a.value);
    const top = cands[0];
    if (!top) return { value: 0, conf: 0, evidence: '금액을 찾지 못함', supplyVat: cross, candidates: [] };

    const second = cands.find(c => c !== top && c.value !== top.value && c.score >= top.score - 12);
    // 주변 숫자와 비교해 너무 작은 값이면 신뢰도를 낮춘다 (합계 줄 오인식 방지)
    let maxOther = 0;
    const card4 = findCard4(lines.join('\n'));
    for (const line of lines) {
      if (UNIT_HINT.test(line) || isNoisyLine(line)) continue;
      for (const n of numbersIn(stripMasks(line))) {
        if (n.value <= maxOther || n.value >= 50000000) continue;
        if (String(n.value).length === 4 && String(n.value) === card4) continue;
        maxOther = n.value;
      }
    }
    let implausible = false;
    if (maxOther > 1000 && top.value < maxOther * 0.35) { implausible = true; }
    let conf = 0;
    if (top.key === '공급가+부가세') conf = 84;
    else if (/총결제금액|합계금액|결제금액|승인금액|청구금액/.test(top.key)) conf = cross && cross.ok ? 96 : 86;
    else if (/받을금액|총액|정산금액/.test(top.key)) conf = cross && cross.ok ? 92 : 80;
    else if (top.key === '합계') conf = 78;
    else if (top.key === '최댓값') conf = 48;
    else conf = 62;
    if (top.neg) conf -= 30;
    if (second) conf -= 14;
    if (implausible) conf -= 28;
    if (cross && !cross.ok && /합계|결제|총/.test(top.key)) conf -= 20;
    if (top.score < 0) conf = Math.min(conf, 35);
    conf = Math.max(5, Math.min(99, conf));
    return {
      value: top.value,
      conf,
      evidence: top.key + (cross && cross.ok ? (cross.corrected ? ' · 공급가+부가세로 보정' : ' · 공급가+부가세 일치') : '') + (implausible ? ' · 다른 숫자보다 작음' : ''),
      supplyVat: cross,
      candidates: cands.slice(0, 4).map(c => ({ value: c.value, key: c.key, score: c.score }))
    };
  }

  function findLabelled(lines, re) {
    for (const line of lines) {
      if (!re.test(line)) continue;
      const n = bestAmountInLine(line);
      if (n && n.value >= 0) return n.value;
      // 라벨과 금액이 다른 줄에 있는 경우
      const idx = lines.indexOf(line);
      for (let j = idx + 1; j <= Math.min(idx + 1, lines.length - 1); j++) {
        const m = bestAmountInLine(lines[j]);
        if (m) return m.value;
      }
    }
    return null;
  }

  /* ============================================================ 날짜 */
  const DATE_RES = [
    { re: /(20\d{2})[.\-/년]\s*(\d{1,2})[.\-/월]\s*(\d{1,2})\s*일?/, y: 1, m: 2, d: 3 },
    { re: /(\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})/, y: 1, m: 2, d: 3, short: true },
    { re: /(20\d{2})(\d{2})(\d{2})/, y: 1, m: 2, d: 3 },
    { re: /(\d{1,2})[.\-/](\d{1,2})[.\-/](20\d{2})/, y: 3, m: 1, d: 2 }
  ];
  // 날짜 라벨 우선순위 — 실제 결제(카드 승인·거래·결제) 시점이 숙박 체크인·주차 입차보다 앞선다.
  // w 가 클수록 지출일로 적합하다. 음수는 '이용 시작' 표시라 결제일 후보로는 약하다.
  const DATE_TIERS = [
    { w: 74, re: /승인\s*일\s*시|승인\s*일자|승인\s*일|승인\s*날짜/, label: '승인일시' },
    { w: 72, re: /거래\s*일\s*시|거래\s*일자|거래\s*일|거래\s*날짜/, label: '거래일시' },
    { w: 70, re: /결제\s*일\s*시|결제\s*일자|결제\s*일|결제\s*날짜/, label: '결제일' },
    { w: 62, re: /사용\s*일\s*시|사용\s*일자|사용\s*일|이용\s*일\s*시/, label: '사용일' },
    { w: 60, re: /매출\s*일\s*시|매출\s*일자|매출\s*일/, label: '매출일' },
    { w: 58, re: /출차\s*일\s*시|출차\s*일자|출차\s*일|출차/, label: '출차일시' },
    { w: 34, re: /정산\s*일\s*시|정산\s*일자|정산\s*일/, label: '정산일' },
    { w: 16, re: /일\s*자|날\s*짜|DATE|발행일/i, label: '일자' },
    { w: -6, re: /체크\s*아웃|퇴실/, label: '체크아웃' },
    { w: -12, re: /체크\s*인|입실/, label: '체크인' },
    { w: -24, re: /입차\s*일\s*시|입차\s*일\s*자|입차/, label: '입차일시' },
    { w: -45, re: /예약|예정|만료|유효기간|출력일|인쇄일/, label: '예약·기한' }
  ];
  const DATE_KEYS = /승인\s*일|거래\s*일|결제\s*일|사용\s*일|매출\s*일|출차/;

  function dateTierOf(line) {
    for (const t of DATE_TIERS) if (t.re.test(line)) return t;
    return null;
  }

  function validDate(y, mo, d) {
    if (!(y >= 2018 && y <= 2100)) return false;
    if (mo < 1 || mo > 12) return false;
    if (d < 1 || d > 31) return false;
    const dt = new Date(y, mo - 1, d);
    return dt.getDate() === d;
  }

  function parseDate(lines) {
    const today = new Date();
    const limit = new Date(today.getTime() + 2 * 86400000);
    const found = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const tier = dateTierOf(line);
      // 전화·사업자·카드·승인번호 줄은 날짜 후보에서 제외 (단, 같은 줄에 결제일 라벨이 있으면 유지)
      if (!tier && /전화|TEL|사업자|승인\s*번호|카드\s*번호|NO\b/i.test(line)) continue;
      for (const p of DATE_RES) {
        const m = line.match(p.re);
        if (!m) continue;
        let y = Number(m[p.y]), mo = Number(m[p.m]), d = Number(m[p.d]);
        if (p.short && y < 100) y += 2000;
        if (!validDate(y, mo, d)) continue;
        const dt = new Date(y, mo - 1, d);
        const future = dt > limit;
        const tm = line.match(/(\d{1,2}):(\d{2})/);
        let score = 40 + (tier ? tier.w : 0);
        if (i < lines.length * 0.35) score += 8;
        if (tm) score += 3;
        if (future) score -= 25;
        if (dt.getFullYear() < today.getFullYear() - 2) score -= 10;
        found.push({
          iso: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
          score,
          keyed: !!tier,
          high: !!(tier && tier.w >= 30),
          label: tier ? tier.label : '',
          time: tm ? `${String(Number(tm[1])).padStart(2, '0')}:${tm[2]}` : '',
          line
        });
        break;
      }
    }
    if (!found.length) return { value: '', time: '', conf: 0, evidence: '날짜를 찾지 못함' };
    found.sort((a, b) => b.score - a.score || a.iso.localeCompare(b.iso));
    let pick = found[0];
    if (!pick.high) {
      // 결제 라벨이 없을 때(예: 숙박 체크인/체크아웃만 있는 영수증)는 점수가 비슷하면 더 이른 날짜를 쓴다
      const near = found.filter(f => f.score >= pick.score - 10);
      const earliest = near.reduce((a, b) => (a.iso <= b.iso ? a : b), near[0]);
      if (earliest && earliest.iso !== pick.iso && Math.abs(new Date(earliest.iso) - new Date(pick.iso)) <= 7 * 86400000) pick = earliest;
    }
    let conf = pick.keyed ? 92 : 74;
    if (pick.high) conf += 2;
    if (!pick.keyed && found.length > 1) conf -= 6;
    if (/20\d{2}/.test(pick.line)) conf += 2;
    return {
      value: pick.iso,
      time: pick.time,
      conf: Math.max(10, Math.min(99, conf)),
      evidence: pick.label ? pick.label + (pick.high ? ' · 결제 시점 우선' : '') : '본문 날짜',
      label: pick.label || ''
    };
  }

  /* ============================================================ 상호명 */
  const VENDOR_NOISE = /영수증|매출|사업자|대표|전화|tel|주소|승인|카드|합계|금액|일시|거래|품명|수량|단가|부가세|과세|면세|고객|포인트|적립|결제|현금|신용|할부|비고|서명|감사|고객용|보관용|가맹|점포|매장|호출|주문|테이블|교환|환불|영업|시간|사업|등록|번호/i;

  function cleanVendor(line) {
    return line
      .replace(/^[^가-힣A-Za-z0-9]+/, '')
      .replace(/[\[\](){}<>«»"'`]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .replace(/\s*(영수증|고객용|보관용|매출전표)\s*$/g, '')
      .trim();
  }

  function parseVendor(lines) {
    const cands = [];
    for (let i = 0; i < Math.min(lines.length, 8); i++) {
      const raw = lines[i];
      if (!raw) continue;
      if (/사업자|대표|전화|TEL|주소|승인|카드|일시|금액|품명|수량|단가|합계|부가|면세|과세/i.test(raw)) continue;
      const line = cleanVendor(raw);
      if (!line) continue;
      const hangul = (line.match(/[가-힣]/g) || []).length;
      const digits = (line.match(/\d/g) || []).length;
      if (hangul < 2) continue;
      if (line.length < 2 || line.length > 24) continue;
      if (digits > 4) continue;
      if (VENDOR_NOISE.test(line)) continue;
      if (/[·ㆍ\/,]/.test(line)) continue;          // 구분자로 나열한 설명 줄은 상호가 아님
      if (/(서울|경기|인천|부산|대구|광주|대전|울산|세종|충북|충남|전북|전남|경북|경남|제주)[시도]?\s*\S*(시|군|구)\s/.test(line)) continue;
      if (/(로|길|번지|층|호)\s*\d/.test(line) || /\d+\s*(번지|호|층)$/.test(line)) continue;
      let score = 150 - i * 18 + Math.min(12, hangul * 2);
      if (/점|식당|주유소|마트|편의점|호텔|리조트|주차|철물|공구|카페|김밥|국밥|치킨|약국|상회|상사|리조트/.test(line)) score += 8;
      cands.push({ value: line, score, index: i });
    }
    // "상호: xxx" 라벨
    for (const line of lines) {
      const m = line.match(/(?:상호|가맹점|매장명|점포명)\s*[:：]?\s*([가-힣A-Za-z0-9&().\s]{2,24})/);
      if (m) cands.push({ value: cleanVendor(m[1]), score: 95, index: 0 });
    }
    if (!cands.length) {
      // 엄격한 규칙에서 모두 걸러지면 상단 4줄에서 완화된 기준으로 한 번 더 찾는다
      for (let i = 0; i < Math.min(lines.length, 4); i++) {
        const line = cleanVendor(lines[i]);
        if (!line || line.length < 2 || line.length > 24) continue;
        if (/사업자|대표|전화|TEL|주소|승인|카드|일시|금액|합계|부가|면세|과세|품명|수량|단가/i.test(line)) continue;
        if ((line.match(/[가-힣]/g) || []).length < 2) continue;
        return { value: line, conf: 45, evidence: '상단 추정' };
      }
    }
    if (!cands.length) return { value: '', conf: 0, evidence: '상호를 찾지 못함' };
    cands.sort((a, b) => b.score - a.score);
    const top = cands[0];
    const conf = Math.max(30, Math.min(97, 60 + Math.min(30, top.score - 40)));
    return { value: top.value, conf, evidence: top.index <= 1 ? '상단 상호' : '본문 상호' };
  }

  /* ============================================================ 분류 */
  const TYPE_RULES = [
    { type: 'fuel', item: 'fuel', strong: /주유소|셀프주유|주유\s*원|휘발유|경유|등유|LPG|리터|ℓ|L\s*당|단가\s*\d/gi, weak: /SK|GS칼텍스|현대오일|S-OIL|오일뱅크|에너지|충전소|주유/gi },
    { type: 'parking', item: 'parking', strong: /주차장|주차\s*요금|입차|출차|주차\s*시간|정산소|파킹/gi, weak: /주차/gi },
    { type: 'lodging', item: 'lodging', strong: /숙박|호텔|리조트|펜션|모텔|게스트하우스|객실|체크\s*인|체크\s*아웃|\d\s*박/gi, weak: /민박|여관|콘도/gi },
    { type: 'convenience', item: 'supply', strong: /GS25|CU\s|씨유|세븐일레븐|7-?eleven|이마트24|미니스톱|편의점/gi, weak: /스낵|음료|삼각김밥|도시락/gi },
    { type: 'hardware', item: 'supply', strong: /철물|공구|전선|케이블|테이프|볼트|나사|잡자재|부품|드라이버|몰딩|실리콘/gi, weak: /전기|자재|산업|상사|공업/gi },
    { type: 'meal', item: 'meal', strong: /식당|음식점|김밥|분식|국밥|라볶이|떡볶이|치킨|피자|돈까스|초밥|백반|갈비|뷔페|카페|커피|한식|중식|일식|메뉴/gi, weak: /식사|점심|저녁|런치|디너|테이블|주문/gi }
  ];
  const ITEM_KEYWORDS = {
    meal: ['김밥', '분식', '국밥', '식당', '카페', '커피', '치킨', '피자', '돈까스', '초밥', '백반', '갈비', '떡볶이', '만두', '냉면', '짜장', '탕수육'],
    fuel: ['주유', '휘발유', '경유', '등유', 'lpg', '리터', '주유소', '셀프주유', '오일뱅크'],
    toll: ['통행료', '하이패스', '톨게이트'],
    parking: ['주차', '주차장', '입차', '출차'],
    lodging: ['숙박', '호텔', '리조트', '펜션', '모텔', '객실'],
    transit: ['지하철', '버스', '택시', 'ktx', 'srt', '티머니'],
    supply: ['철물', '공구', '전선', '케이블', '테이프', '볼트', '나사', '부품', '드라이버', '편의점', '마트', '다이소'],
    etc: ['잡비', '기타'],
    repair: ['정비', '공업사', '카센터', '타이어', '엔진오일']
  };

  function classify(text) {
    const scored = TYPE_RULES.map(rule => {
      const strong = (text.match(rule.strong) || []).length;
      const weak = (text.match(rule.weak) || []).length;
      return { type: rule.type, item: rule.item, score: strong * 3 + weak };
    }).sort((a, b) => b.score - a.score);
    // 개별 항목 키워드 가중
    const raw = ITEMS.map(item => {
      let s = 0;
      (ITEM_KEYWORDS[item.id] || []).forEach(k => { if (text.toLowerCase().indexOf(k) >= 0) s += k.length >= 3 ? 2 : 1; });
      return { item, s };
    }).sort((a, b) => b.s - a.s);

    const best = scored[0];
    const second = scored[1] || { score: 0 };
    let itemId = 'etc';
    let conf = 30;
    let evidence = '키워드 없음';
    if (best && best.score >= 3) {
      itemId = best.item;
      conf = Math.min(96, 62 + best.score * 4 - (second.score > 0 ? 0 : 0));
      evidence = `${best.type} 패턴`;
      if (best.score - second.score <= 1) conf -= 12;
    } else if (raw[0] && raw[0].s > 0) {
      itemId = raw[0].item.id;
      conf = Math.min(85, 45 + raw[0].s * 6);
      evidence = '항목 키워드';
    }
    const item = ITEM_BY_ID[itemId] || ITEM_BY_ID.etc;
    return { itemId: item.id, bucket: item.bucket, conf: Math.max(20, conf), evidence };
  }

  /* ============================================================ 파서 */
  function parseDetailed(text, opt) {
    opt = opt || {};
    const clean = norm(text);
    const lines = clean.split('\n').map(l => l.trim()).filter(Boolean);
    const amount = parseAmount(lines);
    const date = parseDate(lines);
    const vendor = parseVendor(lines);
    const category = classify(clean);
    const approvalNo = parseApprovalNo(lines);
    const warnings = [];
    if (amount.supplyVat && !amount.supplyVat.ok) warnings.push('공급가액+부가세와 합계가 일치하지 않습니다.');
    if (!amount.value) warnings.push('결제금액을 찾지 못했습니다.');
    if (!date.value) warnings.push('날짜를 찾지 못했습니다.');
    if (!vendor.value) warnings.push('상호명을 찾지 못했습니다.');
    return {
      text: clean,
      amount, date, vendor, category,
      fields: {
        amount: { value: amount.value, conf: amount.conf, evidence: amount.evidence },
        date: { value: date.value, conf: date.conf, evidence: date.evidence },
        vendor: { value: vendor.value, conf: vendor.conf, evidence: vendor.evidence },
        category: { value: category.itemId, bucket: category.bucket, conf: category.conf, evidence: category.evidence },
        approvalNo: { value: approvalNo.value, conf: approvalNo.conf, evidence: approvalNo.evidence }
      },
      approvalNo: approvalNo,
      supplyVat: amount.supplyVat,
      warnings
    };
  }

  // v1.0 호환: { date, time, amount, vendor, card4, itemId, bucket, categoryScore }
  function parse(text) {
    const d = parseDetailed(text);
    const card4 = findCard4(text);
    return {
      date: d.date.value, time: d.date.time, amount: d.amount.value, vendor: d.vendor.value,
      card4, itemId: d.category.itemId, bucket: d.category.bucket,
      categoryScore: Math.round(d.category.conf / 10)
    };
  }

  /* ============================================================ 카드 끝 4자리 */
  function plausibleCard(v) {
    if (!v || !/^\d{4}$/.test(v)) return false;
    if (/^(\d)\1{3}$/.test(v)) return false;
    if (/^(1234|0000|1111|9999|2345|3456|4567|5678|6789)$/.test(v)) return false;
    return true;
  }
  function findCard4(text) {
    const lines = text.split('\n');
    const cands = [];
    for (const line of lines) {
      if (!/카드\s*번호|카드no|card\s*no/i.test(line)) continue;
      const groups = line.match(/\d{2,4}/g) || [];
      for (let i = groups.length - 1; i >= 0; i--) {
        if (groups[i].length === 4) { cands.push(groups[i]); break; }
      }
      const masked = line.match(/(?:\*{2,4}|[Xx]{2,4})[.\-\s]?[^\d]{0,3}(\d{4})\s*$/);
      if (masked) cands.unshift(masked[1]);
    }
    const mMask = text.match(/\*{2,4}[.\-\s]?\*{2,4}[.\-\s]?\*{2,4}[.\-\s]?(\d{4})/);
    if (mMask) cands.unshift(mMask[1]);
    const full = text.match(/(\d{4})[.\-\s](\d{4})[.\-\s](\d{4})[.\-\s](\d{4})/);
    if (full && /카드/.test(text)) cands.push(full[4]);
    for (const c of cands) if (plausibleCard(c)) return c;
    return '';
  }

  /* ============================================================ 승인번호 */
  // 카드 승인번호(보통 8자리, 6~12자리) — 날짜·사업자번호·전화번호·카드번호와 구분한다.
  const APPROVAL_LABEL = /승인\s*(?:번호|no\.?|넘버)|승인\s*코드|APPROVAL\s*(?:NO|NUMBER)?/i;
  function digitsOf(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }
  function looksLikeDateDigits(d) {
    if (!/^20\d{6}$/.test(d)) return false;
    const y = Number(d.slice(0, 4)), mo = Number(d.slice(4, 6)), da = Number(d.slice(6, 8));
    return validDate(y, mo, da);
  }
  function plausibleApproval(d) {
    if (!/^\d{6,12}$/.test(d)) return false;
    if (looksLikeDateDigits(d)) return false;
    if (/^(\d)\1+$/.test(d)) return false;
    if (/^(?:010|02|031|032|033|041|042|043|044|051|052|053|054|055|061|062|063|064)\d{6,9}$/.test(d)) return false;
    return true;
  }
  function parseApprovalNo(lines) {
    const cands = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const at = line.search(APPROVAL_LABEL);
      if (at < 0) continue;
      const tail = line.slice(at).replace(APPROVAL_LABEL, '');
      let best = null;
      for (const g of (tail.match(/\d[\d\s.-]{4,}/g) || [])) {
        if (/[*Xx]/.test(g)) continue;                       // 마스킹된 카드번호 조각 제외
        const d = digitsOf(g);
        if (plausibleApproval(d) && (!best || d.length > best.length)) best = d;
      }
      if (best) { cands.push({ value: best, conf: 92, evidence: '승인번호 줄' }); continue; }
      const next = i + 1 < lines.length ? lines[i + 1] : '';
      if (next && next.length <= 24 && !/[*Xx]/.test(next)) {
        const d = digitsOf(next);
        if (plausibleApproval(d)) cands.push({ value: d, conf: 78, evidence: '승인번호 다음 줄' });
      }
    }
    if (!cands.length) return { value: '', conf: 0, evidence: '승인번호를 찾지 못함' };
    cands.sort((a, b) => b.conf - a.conf || b.value.length - a.value.length);
    return cands[0];
  }

  /* ============================================================ 다중 패스 분석 */
  function quality(r) {
    let q = 0;
    if (r.amount.value) q += r.amount.conf * 0.5;
    if (r.date.value) q += r.date.conf * 0.3;
    if (r.vendor.value) q += r.vendor.conf * 0.2;
    return q;
  }
  function goodEnough(r, ocrConf) {
    return r.amount.value > 0 && r.amount.conf >= 76 && r.date.value && r.date.conf >= 68 && ocrConf >= 55;
  }

  async function analyze(blob, opts) {
    opts = opts || {};
    const onProgress = opts.onProgress || null;
    const maxPasses = opts.maxPasses || 3;
    const budget = opts.budgetMs || 15000;
    const t0 = performance.now();
    const passes = [];
    const plan = ['fast', 'shadow', 'binary'];
    let best = null;
    const all = [];

    const report = (stage, info) => { if (onProgress) onProgress(Object.assign({ stage, pass: passes.length + 1 }, info || {})); };

    for (let i = 0; i < Math.min(maxPasses, plan.length); i++) {
      const mode = plan[i];
      if (performance.now() - t0 > budget && best) break;
      report('preprocess', { mode, label: PASS_LABEL[mode] });
      const prep = await prepareCanvas(blob, mode);
      report('ocr', { mode, label: PASS_LABEL[mode] });
      const res = await recognizeCanvas(prep.canvas, m => {
        if (onProgress) onProgress(Object.assign({}, m, { stage: m.status === 'recognizing text' ? 'ocr' : m.status, mode }));
      });
      const parsed = parseDetailed(res.text);
      parsed.ocrConf = res.confidence;
      parsed.ms = res.ms;
      parsed.mode = mode;
      parsed.skew = prep.skew;
      passes.push({ mode, label: PASS_LABEL[mode], conf: res.confidence, ms: res.ms, amount: parsed.amount.value, date: parsed.date.value });
      all.push(parsed);
      if (!best || quality(parsed) > quality(best)) best = parsed;
      // 기울기 보정을 했거나 신뢰도가 낮은 1차 결과는 2차 패스로 교차 확인한다
      const needConfirm = res.confidence < 76;
      if (goodEnough(parsed, res.confidence) && !needConfirm) break;
      if (performance.now() - t0 > budget) break;
    }

    // ROI 재인식: 금액/날짜가 비었거나 신뢰도가 낮을 때만
    const needRoi = !best || !best.amount.value || best.amount.conf < 70 || !best.date.value;
    if (needRoi && performance.now() - t0 < budget) {
      report('preprocess', { mode: 'roi', label: PASS_LABEL.roi });
      const prep = await prepareCanvas(blob, 'shadow');
      const top = cropCanvas(prep.canvas, 0, 0.42);
      const bottom = cropCanvas(prep.canvas, 0.45, 1);
      report('ocr', { mode: 'roi', label: PASS_LABEL.roi });
      const rTop = await recognizeCanvas(top);
      const rBot = await recognizeCanvas(bottom, m => {
        if (onProgress) onProgress(Object.assign({}, m, { stage: m.status === 'recognizing text' ? 'ocr' : m.status, mode: 'roi' }));
      });
      const text = rTop.text + '\n' + rBot.text;
      const parsed = parseDetailed(text);
      parsed.ocrConf = Math.round((rTop.confidence + rBot.confidence) / 2);
      parsed.ms = rTop.ms + rBot.ms;
      parsed.mode = 'roi';
      parsed.skew = prep.skew;
      passes.push({ mode: 'roi', label: PASS_LABEL.roi, conf: parsed.ocrConf, ms: parsed.ms, amount: parsed.amount.value, date: parsed.date.value });
      all.push(parsed);
      if (!best || quality(parsed) > quality(best)) best = parsed;
    }

    // ---- 패스 간 투표로 상호·날짜 보정 (여러 패스에서 일관되게 읽힌 값을 신뢰)
    const normKey = v => String(v || '').replace(/[\s.·ㆍ\-]/g, '');
    function voteVendor(list) {
      const map = new Map();
      list.forEach(p => {
        const v = p.vendor.value;
        if (!v) return;
        const k = normKey(v);
        if (k.length < 2) return;
        const cur = map.get(k) || { value: v, count: 0, conf: 0, score: -99 };
        cur.count++;
        cur.conf = Math.max(cur.conf, p.vendor.conf);
        let s = Math.min(20, (v.match(/[가-힣]/g) || []).length * 2) + (v.length >= 3 ? 5 : 0);
        if (/점|식당|주유소|마트|편의점|호텔|리조트|주차장|철물|공구|카페|김밥|국밥|치킨|약국|상회|상사/.test(v)) s += 12;
        if (s > cur.score) { cur.score = s; cur.value = v; }
        map.set(k, cur);
      });
      if (!map.size) return null;
      const arr = Array.from(map.values()).sort((a, b) => (b.count * 14 + b.score) - (a.count * 14 + a.score) || b.conf - a.conf);
      return arr[0];
    }
    function voteAmount(list) {
      const map = new Map();
      list.forEach(p => {
        const v = p.amount.value;
        if (!v) return;
        const cur = map.get(v) || { value: v, count: 0, amount: p.amount, conf: 0 };
        cur.count++;
        if (p.amount.conf > cur.conf) { cur.conf = p.amount.conf; cur.amount = p.amount; }
        map.set(v, cur);
      });
      if (!map.size) return null;
      const arr = Array.from(map.values()).sort((a, b) => b.count - a.count || b.conf - a.conf);
      return arr[0];
    }
    function voteDate(list) {
      const map = new Map();
      list.forEach(p => {
        if (!p.date.value) return;
        const cur = map.get(p.date.value) || { value: p.date.value, time: p.date.time, count: 0, conf: 0 };
        cur.count++;
        if (p.date.conf > cur.conf) { cur.conf = p.date.conf; cur.time = p.date.time || cur.time; }
        map.set(p.date.value, cur);
      });
      if (!map.size) return null;
      return Array.from(map.values()).sort((a, b) => (b.count * 20 + b.conf) - (a.count * 20 + a.conf))[0];
    }
    if (all.length > 1) {
      const ma = voteAmount(all);
      if (ma && best.amount.value && ma.value !== best.amount.value) {
        const bestCount = all.filter(p => p.amount.value === best.amount.value).length;
        // 최선 패스가 확신이 낮고 다른 값이 여러 패스에서 일치할 때만 교체한다
        if (ma.count >= 2 && bestCount === 1 && best.amount.conf < 72) {
          best.amount = Object.assign({}, ma.amount, { evidence: (ma.amount.evidence || '') + ' · 패스 다수 일치' });
        } else {
          best.amount = Object.assign({}, best.amount, {
            conf: Math.max(10, best.amount.conf - 10),
            evidence: (best.amount.evidence || '') + ' · 패스 간 금액 불일치',
            ambiguous: true
          });
        }
      }
      const mv = voteVendor(all);
      if (mv && mv.value && (!best.vendor.value || mv.value !== best.vendor.value)) {
        best.vendor = { value: mv.value, conf: Math.max(60, Math.min(96, mv.conf)), evidence: '다중 패스 일치' };
      }
      const md = voteDate(all);
      if (md && md.value && (!best.date.value || md.value !== best.date.value)) {
        best.date = { value: md.value, time: md.time || best.date.time, conf: Math.max(70, md.conf), evidence: '다중 패스 일치' };
      }
      const cats = all.filter(p => p.category.itemId !== 'etc');
      if (cats.length) {
        const top = cats.sort((a, b) => b.category.conf - a.category.conf)[0];
        if (top.category.conf > best.category.conf) best.category = top.category;
      }
    }

    const totalMs = Math.round(performance.now() - t0);
    const result = Object.assign({}, best, {
      passes, totalMs,
      engine: 'Tesseract.js 5 (kor+eng)',
      skew: passes.find(p => p.skew != null) ? passes[0].skew : 0,
      warnings: (best.warnings || []).slice()
    });
    result.fields = {
      amount: { value: best.amount.value, conf: best.amount.conf, evidence: best.amount.evidence, candidates: best.amount.candidates },
      date: { value: best.date.value, time: best.date.time, conf: best.date.conf, evidence: best.date.evidence },
      vendor: { value: best.vendor.value, conf: best.vendor.conf, evidence: best.vendor.evidence },
      category: { value: best.category.itemId, bucket: best.category.bucket, conf: best.category.conf, evidence: best.category.evidence },
      approvalNo: (function () {
        // 여러 패스에서 읽힌 승인번호 중 가장 확실한 값(일치 횟수 우선)
        const map = new Map();
        all.forEach(p => {
          const v = p.approvalNo && p.approvalNo.value;
          if (!v) return;
          const cur = map.get(v) || { value: v, count: 0, conf: 0, evidence: p.approvalNo.evidence };
          cur.count++;
          if (p.approvalNo.conf > cur.conf) { cur.conf = p.approvalNo.conf; cur.evidence = p.approvalNo.evidence; }
          map.set(v, cur);
        });
        if (!map.size) return { value: '', conf: 0, evidence: '승인번호를 찾지 못함' };
        const arr = Array.from(map.values()).sort((a, b) => b.count - a.count || b.conf - a.conf);
        return { value: arr[0].value, conf: Math.min(98, arr[0].conf + (arr[0].count > 1 ? 4 : 0)), evidence: arr[0].evidence };
      })()
    };
    result.approvalNo = result.fields.approvalNo;
    // 사용자가 고친 상호·분류 학습을 이 기기 안에서 적용 (같은/비슷한 업체 영수증)
    try {
      if (window.CELearn && window.CELearn.applyTo) {
        const fixed = window.CELearn.applyTo(result);
        if (fixed && fixed.learning && fixed.learning.applied && fixed.learning.applied.length) {
          result.fields.vendor = fixed.fields.vendor;
          result.fields.category = fixed.fields.category;
          result.learning = fixed.learning;
          if (best.vendor) best.vendor = Object.assign({}, best.vendor, { value: fixed.fields.vendor.value, conf: fixed.fields.vendor.conf, evidence: fixed.fields.vendor.evidence });
          if (best.category) best.category = Object.assign({}, best.category, { itemId: fixed.fields.category.value, bucket: fixed.fields.category.bucket, conf: fixed.fields.category.conf, evidence: fixed.fields.category.evidence });
          result.vendor = best.vendor;
          result.category = best.category;
        }
      }
    } catch (e) { /* 학습 적용은 보조 기능 — 실패해도 인식 결과는 그대로 쓴다 */ }
    if (onProgress) onProgress({ stage: 'done', result });
    return result;
  }

  // v1.0 호환 API
  async function recognize(blob, opts) {
    opts = opts || {};
    const mode = opts.mode || 'fast';
    const prep = await prepareCanvas(blob, mode);
    const res = await recognizeCanvas(prep.canvas, opts.onProgress);
    return { text: res.text, confidence: res.confidence, mode, ms: res.ms };
  }
  async function preprocess(blob, mode) {
    const prep = await prepareCanvas(blob, mode || 'fast');
    return prep.canvas;
  }

  function thumbnail(blob, size) {
    size = size || 320;
    return loadImage(blob).then(img => {
      const scale = Math.min(1, size / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.72);
    });
  }

  function averageHash(blob) {
    return loadImage(blob).then(img => {
      const W = 17, H = 16;
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, W, H);
      const d = ctx.getImageData(0, 0, W, H).data;
      const gray = [];
      for (let i = 0; i < d.length; i += 4) gray.push(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114);
      let bits = '';
      for (let y = 0; y < H; y++) for (let x = 0; x < W - 1; x++) bits += gray[y * W + x] > gray[y * W + x + 1] ? '1' : '0';
      let hex = '';
      for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
      return hex;
    });
  }
  function hashDistance(a, b) {
    if (!a || !b || a.length !== b.length) return 999;
    let d = 0;
    for (let i = 0; i < a.length; i++) {
      const x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
      d += (x & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1);
    }
    return d;
  }

  async function debugDecode(blob) {
    const d = await decode(blob);
    const base = await baseCanvas(blob);
    return { orientation: d.orientation, bw: d.w, bh: d.h, cw: base.canvas.width, ch: base.canvas.height, skew: base.skew };
  }

  window.CEOcr = {
    debugDecode,
    version: '1.3.1',
    analyze, parse, parseDetailed, recognize, preprocess, thumbnail, averageHash, hashDistance,
    plausibleCard, findCard4, terminate,
    passes: PASS_LABEL,
    get state() { return workerPromise ? 'ready' : 'idle'; }
  };
})();
