/* 영수증 이미지 전처리 · Tesseract OCR · 한국어 영수증 파서 */
(function () {
  'use strict';
  const { ITEMS, ITEM_BY_ID } = window.CE;

  /* ---------- 이미지 ---------- */
  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  async function preprocess(blob, mode) {
    mode = mode || 'gray';
    const img = await loadImage(blob);
    const target = Math.max(1400, Math.min(2200, img.width));
    const scale = Math.min(3, Math.max(0.5, target / img.width));
    const w = Math.round(img.width * scale);
    const h = Math.round(img.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    if (mode === 'raw') return canvas;

    const data = ctx.getImageData(0, 0, w, h);
    const px = data.data;
    // grayscale + min/max 대비 스트레치
    let min = 255, max = 0;
    const gray = new Uint8ClampedArray(w * h);
    for (let i = 0, j = 0; i < px.length; i += 4, j++) {
      const g = (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114) | 0;
      gray[j] = g;
      if (g < min) min = g;
      if (g > max) max = g;
    }
    const span = Math.max(1, max - min);
    const gain = mode === 'contrast' ? 255 / span : (span > 60 ? 220 / span : 1);
    for (let j = 0; j < gray.length; j++) gray[j] = Math.min(255, Math.max(0, (gray[j] - min) * gain));

    let table = gray;
    if (mode === 'binary') {
      // Otsu 임계값
      const hist = new Array(256).fill(0);
      for (let j = 0; j < gray.length; j++) hist[gray[j]]++;
      const total = gray.length;
      let sum = 0;
      for (let t = 0; t < 256; t++) sum += t * hist[t];
      let sumB = 0, wB = 0, maxVar = -1, thr = 128;
      for (let t = 0; t < 256; t++) {
        wB += hist[t];
        if (!wB) continue;
        const wF = total - wB;
        if (!wF) break;
        sumB += t * hist[t];
        const mB = sumB / wB, mF = (sum - sumB) / wF;
        const v = wB * wF * (mB - mF) * (mB - mF);
        if (v > maxVar) { maxVar = v; thr = t; }
      }
      table = new Uint8ClampedArray(gray.length);
      for (let j = 0; j < gray.length; j++) table[j] = gray[j] > thr ? 255 : 0;
    }
    for (let i = 0, j = 0; i < px.length; i += 4, j++) {
      px[i] = px[i + 1] = px[i + 2] = table[j];
      px[i + 3] = 255;
    }
    ctx.putImageData(data, 0, 0);
    return canvas;
  }

  async function thumbnail(blob, size) {
    size = size || 320;
    const img = await loadImage(blob);
    const scale = Math.min(1, size / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.72);
  }

  // 지각 해시(dHash 16x16 = 256bit) — 비슷한 사진 감지용
  async function averageHash(blob) {
    const img = await loadImage(blob);
    const W = 17, H = 16;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data;
    const gray = [];
    for (let i = 0; i < d.length; i += 4) gray.push(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114);
    let bits = '';
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W - 1; x++) {
        bits += gray[y * W + x] > gray[y * W + x + 1] ? '1' : '0';
      }
    }
    let hex = '';
    for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    return hex;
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

  /* ---------- Tesseract ---------- */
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
        await w.setParameters({
          tessedit_pageseg_mode: '6',
          preserve_interword_spaces: '1'
        });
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

  async function recognize(blob, opts) {
    opts = opts || {};
    const onProgress = opts.onProgress || null;
    const mode = opts.mode || 'gray';
    const worker = await getWorker(onProgress);
    const canvas = await preprocess(blob, mode);
    if (onProgress) onProgress({ status: 'recognizing text', progress: 0 });
    const res = await worker.recognize(canvas);
    const data = res.data || {};
    return { text: data.text || '', confidence: data.confidence || 0, mode };
  }

  /* ---------- 영수증 파싱 ---------- */
  const DATE_PATTERNS = [
    /(20\d{2})[.\-/년]\s*(\d{1,2})[.\-/월]\s*(\d{1,2})/,
    /(\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})/,
    /(20\d{2})(\d{2})(\d{2})/
  ];
  function findDate(text) {
    const lines = text.split('\n');
    for (const line of lines) {
      for (const re of DATE_PATTERNS) {
        const m = line.match(re);
        if (!m) continue;
        let y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
        if (y < 100) y += 2000;
        if (y < 2015 || y > 2100) continue;
        if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
        const time = (line.match(/(\d{1,2}):(\d{2})/) || []);
        return {
          date: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
          time: time[1] ? `${String(time[1]).padStart(2, '0')}:${time[2]}` : ''
        };
      }
    }
    return { date: '', time: '' };
  }

  const AMOUNT_KEYS = ['합계금액', '합계', '총액', '결제금액', '결제금', '승인금액', '판매금액', '받을금액', '청구금액', '총금액'];
  function numbersIn(line) {
    const out = [];
    const re = /(\d{1,3}(?:,\d{3})+|\d{4,})/g;
    let m;
    while ((m = re.exec(line))) {
      const n = Number(m[1].replace(/,/g, ''));
      out.push({ value: n, raw: m[1], comma: m[1].indexOf(',') > 0, index: m.index });
    }
    return out;
  }
  function findAmount(text) {
    const lines = text.split('\n');
    const cleaned = text.replace(/\d{3}-\d{2}-\d{5}/g, ' ').replace(/\d{4}-\d{4}-\d{4}-\d{4}/g, ' ');
    const cLines = cleaned.split('\n');
    // 1) '합계금액' 등 키워드가 있는 줄
    for (const key of AMOUNT_KEYS) {
      for (let i = 0; i < cLines.length; i++) {
        if (cLines[i].replace(/\s/g, '').indexOf(key) < 0) continue;
        const cand = numbersIn(cLines[i]).filter(n => n.value >= 100);
        const withWon = cand.filter(n => /원|₩|KRW/.test(cLines[i]));
        const pick = (withWon.length ? withWon : cand).sort((a, b) => b.value - a.value)[0];
        if (pick) return pick.value;
        // 금액이 다음 줄에 있는 경우
        const next = numbersIn(cLines[i + 1] || '').filter(n => n.value >= 100).sort((a, b) => b.value - a.value)[0];
        if (next) return next.value;
      }
    }
    // 2) 쉼표가 있는 숫자 중 최대
    const commas = [];
    cLines.forEach(l => numbersIn(l).forEach(n => { if (n.comma && n.value >= 100) commas.push(n.value); }));
    if (commas.length) return Math.max.apply(null, commas);
    // 3) 4자리 이상 숫자 중 최대
    const all = [];
    cLines.forEach(l => numbersIn(l).forEach(n => { if (n.value >= 1000) all.push(n.value); }));
    if (all.length) return Math.max.apply(null, all);
    return 0;
  }

  const VENDOR_NOISE = ['영수증', '매출', '사업자', '대표', '전화', 'tel', '주소', '승인', '카드', '합계', '금액', '일시', '거래', '품명', '수량', '단가', '부가세', '과세', '면세', '고객', '포인트', '적립'];
  function findVendor(text) {
    const lines = text.split('\n').map(l => l.replace(/^[^가-힣A-Za-z0-9]+/, '').trim()).filter(Boolean);
    const looksShop = l => /[가-힣]{2,}/.test(l) && !VENDOR_NOISE.some(n => l.toLowerCase().indexOf(n) >= 0) && l.replace(/\s/g, '').length >= 2 && l.length <= 30;
    for (let i = 0; i < Math.min(lines.length, 6); i++) {
      if (looksShop(lines[i])) return lines[i].replace(/\s{2,}/g, ' ').trim();
    }
    for (const l of lines) if (looksShop(l)) return l.replace(/\s{2,}/g, ' ').trim();
    return '';
  }

  // 별표(*) 마스킹이 OCR에서 숫자로 잘못 읽히는 경우가 많아, 그럴듯한 값만 인정한다
  function plausibleCard(v) {
    if (!v || !/^\d{4}$/.test(v)) return false;
    if (/^(\d)\1{3}$/.test(v)) return false;      // 3333, 0000 처럼 같은 숫자 반복
    if (/^(1234|0000|1111|9999)$/.test(v)) return false;
    return true;
  }

  function findCard4(text) {
    const lines = text.split('\n');
    const cands = [];
    // 1) 카드번호 줄에서 마지막 4자리 숫자
    for (const line of lines) {
      if (!/카드\s*번호|카드no|card\s*no/i.test(line)) continue;
      const groups = line.match(/\d{2,4}/g) || [];
      for (let i = groups.length - 1; i >= 0; i--) {
        const g = groups[i];
        if (g.length === 4) { cands.push(g); break; }
      }
      const masked = line.match(/(?:\*{2,4}|[Xx]{2,4})[.\-\s]?[^\d]{0,3}(\d{4})\s*$/);
      if (masked) cands.unshift(masked[1]);
    }
    // 2) 별표 마스킹 패턴 (**** **** **** 4521)
    const mMask = text.match(/\*{2,4}[.\-\s]?\*{2,4}[.\-\s]?\*{2,4}[.\-\s]?(\d{4})/);
    if (mMask) cands.unshift(mMask[1]);
    // 3) 4-4-4-4 카드번호
    const full = text.match(/(\d{4})[.\-\s](\d{4})[.\-\s](\d{4})[.\-\s](\d{4})/);
    if (full && /카드/.test(text)) cands.push(full[4]);
    for (const c of cands) if (plausibleCard(c)) return c;
    return '';
  }

  function classify(text) {
    const lower = text.toLowerCase();
    let best = null, bestScore = 0;
    ITEMS.forEach(item => {
      let score = 0;
      item.keywords.forEach(k => {
        if (lower.indexOf(k.toLowerCase()) >= 0) score += k.length >= 3 ? 3 : 2;
      });
      // 항목명 자체 등장 가중
      if (text.indexOf(item.name) >= 0) score += 2;
      if (score > bestScore) { bestScore = score; best = item; }
    });
    if (!best) return { itemId: 'etc', bucket: '기타', score: 0 };
    return { itemId: best.id, bucket: best.bucket, score: bestScore };
  }

  function parse(text) {
    const { date, time } = findDate(text);
    const amount = findAmount(text);
    const vendor = findVendor(text);
    const card4 = findCard4(text);
    const cls = classify(text);
    return { date, time, amount, vendor, card4, itemId: cls.itemId, bucket: cls.bucket, categoryScore: cls.score };
  }

  window.CEOcr = {
    preprocess, thumbnail, averageHash, hashDistance, plausibleCard,
    recognize, parse, terminate,
    get state() { return workerPromise ? 'ready' : 'idle'; }
  };
})();
