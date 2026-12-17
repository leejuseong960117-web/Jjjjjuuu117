/* CardLog v2.2.4 — 내 도장 (js/stamp.js)
   설정 → 내 도장에서 올린 사진에서 도장 잉크만 남기고 종이 배경을 투명하게 만든다(자동 누끼).
   · 흰 종이에 찍은 사진(JPG/PNG): 사진 테두리의 종이 밝기를 기준으로 잉크만 알파로 남긴다.
   · 이미 배경이 투명한 PNG: 알파를 그대로 살리고 도장 잉크 영역만 잘라 낸다.
   · 결과: 긴 변 240px 이내의 투명 PNG data URL — 기기 안(Canvas)에서만 처리하고 서버로 보내지 않는다.
   · 공개 API: window.CEStamp = { process, processFile, dataUrlBytes, normalize, MAX_OUT, version } */
(function () {
  'use strict';

  const MAX_SRC = 1400;     // 처리 전 사진을 줄이는 한도(기기 메모리 보호)
  const MAX_OUT = 200;      // 저장하는 도장의 긴 변(px) — 인쇄·엑셀에서 44px 로 보이므로 충분하고, 백업·인쇄 주소를 가볍게 유지
  const ALPHA_CUT = 12;     // 이보다 옅으면 완전 투명(종이 결·노이즈 제거)
  const INK_FLOOR = 0.055;  // 배경에 가까운 옅은 값을 잘라 내는 하한
  const MIN_CONTRAST = 26;  // 종이 밝기와 잉크 밝기의 차가 이보다 작으면 '도장 없음'

  function fail(msg) {
    const e = new Error(msg);
    e.code = 'STAMP';
    return e;
  }

  function luminance(r, g, b) { return 0.299 * r + 0.587 * g + 0.114 * b; }

  function median(nums) {
    if (!nums.length) return 255;
    const a = nums.slice().sort((x, y) => x - y);
    return a[Math.floor(a.length / 2)];
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(fail('이미지를 열지 못했습니다. JPG·PNG 사진인지 확인해 주세요.'));
      img.src = src;
    });
  }

  /** 입력(파일·Blob·data URL) → 사용할 수 있는 이미지 주소 (objectURL 은 다 쓰면 해제) */
  async function toSource(input) {
    if (typeof input === 'string') return { src: input, revoke: false };
    if (input && typeof input === 'object') return { src: URL.createObjectURL(input), revoke: true };
    throw fail('도장 사진을 읽지 못했습니다.');
  }

  /** 알파가 살아 있는 PNG 인지 — 투명 픽셀이 0.3% 이상이면 그렇게 본다 */
  function hasAlphaChannel(px, w, h) {
    const need = Math.max(12, Math.round(w * h * 0.003));
    let n = 0;
    for (let i = 3; i < px.length; i += 4) {
      if (px[i] < 250) { n++; if (n >= need) return true; }
    }
    return false;
  }

  /** 이미 투명한 PNG: 알파 보존 + 아주 옅은 값만 정리 */
  function keyFromAlpha(px) {
    for (let i = 0; i < px.length; i += 4) {
      const a = px[i + 3];
      if (a < ALPHA_CUT) px[i + 3] = 0;
    }
  }

  /** 흰 종이 사진: 테두리 종이 밝기 기준으로 잉크만 알파로 남긴다 */
  function keyFromPaper(px, w, h) {
    const ring = [];
    const push = (x, y) => {
      const i = (y * w + x) * 4;
      ring.push(luminance(px[i], px[i + 1], px[i + 2]));
    };
    for (let x = 0; x < w; x++) {
      push(x, 0); push(x, 1);
      if (h > 3) { push(x, h - 2); push(x, h - 1); }
    }
    for (let y = 0; y < h; y++) {
      push(0, y); push(1, y);
      if (w > 3) { push(w - 2, y); push(w - 1, y); }
    }
    const bg = median(ring);                       // 종이 밝기(사진마다 다르므로 테두리에서 잰다)

    const hist = new Uint32Array(256);
    const total = w * h;
    for (let i = 0; i < px.length; i += 4) {
      hist[Math.min(255, Math.max(0, Math.round(luminance(px[i], px[i + 1], px[i + 2]))))]++;
    }
    let acc = 0, ink = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= total * 0.04) { ink = v; break; }  // 어두운 쪽 4% 지점 = 잉크 밝기
    }
    if (bg - ink < MIN_CONTRAST) throw fail('사진에서 도장을 찾지 못했습니다. 도장이 크게 보이도록 다시 찍어 주세요.');

    const span = Math.max(1, bg - ink);
    let inkR = 0, inkG = 0, inkB = 0, inkN = 0;
    for (let i = 0; i < px.length; i += 4) {
      const L = luminance(px[i], px[i + 1], px[i + 2]);
      let a = (bg - L) / span;
      if (a <= 0) { px[i + 3] = 0; continue; }
      if (a > 1) a = 1;
      a = (a - INK_FLOOR) / (1 - INK_FLOOR);
      if (a <= 0) { px[i + 3] = 0; continue; }
      const A = Math.round(Math.pow(a, 0.9) * 255);
      if (A < ALPHA_CUT) { px[i + 3] = 0; continue; }
      px[i + 3] = A;
      if (A > 200) { inkR += px[i]; inkG += px[i + 1]; inkB += px[i + 2]; inkN++; }
    }
    // 완전 투명 픽셀의 색을 잉크색으로 바꿔 둔다 — 줄일 때 흰 테두리(헤일로)가 생기지 않게
    if (inkN) {
      const r = Math.round(inkR / inkN), g = Math.round(inkG / inkN), b = Math.round(inkB / inkN);
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] === 0) { px[i] = r; px[i + 1] = g; px[i + 2] = b; }
      }
    }
    return { bg: bg, ink: ink };
  }

  /** 잉크 영역(알파)의 사각형 경계 */
  function inkBox(px, w, h) {
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (px[(y * w + x) * 4 + 3] > ALPHA_CUT) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    if (x1 < x0 || y1 < y0) return null;
    return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }

  function inkRatio(px) {
    let n = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] > 40) n++;
    return n / (px.length / 4);
  }

  /**
   * 도장 사진 → 투명 PNG data URL
   * @param {File|Blob|string} input 사진 파일 또는 이미지 주소(data URL)
   * @returns {Promise<{dataUrl:string, w:number, h:number, mode:'alpha'|'paper', source:{w:number,h:number}}>}
   */
  async function process(input) {
    const source = await toSource(input);
    try {
      const img = await loadImage(source.src);
      const sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height;
      if (!sw || !sh) throw fail('이미지 크기를 읽지 못했습니다.');

      const k = Math.min(1, MAX_SRC / Math.max(sw, sh));
      const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      if (!cx) throw fail('이 기기에서는 사진을 처리할 수 없습니다.');
      cx.drawImage(img, 0, 0, w, h);

      let data;
      try { data = cx.getImageData(0, 0, w, h); }
      catch (e) { throw fail('사진을 읽을 수 없습니다. 다른 사진으로 시도해 주세요.'); }
      const px = data.data;

      const hadAlpha = hasAlphaChannel(px, w, h);
      if (hadAlpha) keyFromAlpha(px); else keyFromPaper(px, w, h);

      const coverage = inkRatio(px);
      if (coverage < 0.002) throw fail('도장 잉크를 찾지 못했습니다. 도장이 화면 가운데에 오도록 다시 찍어 주세요.');

      const box = inkBox(px, w, h);
      if (!box) throw fail('도장 잉크를 찾지 못했습니다. 다른 사진으로 시도해 주세요.');

      // 도장 둘레에 살짝 여백을 두고 잘라 낸다
      const pad = Math.max(2, Math.round(Math.max(box.w, box.h) * 0.04));
      const cx0 = Math.max(0, box.x - pad), cy0 = Math.max(0, box.y - pad);
      const cw = Math.min(w - cx0, box.w + pad * 2), ch = Math.min(h - cy0, box.h + pad * 2);

      const long = Math.max(cw, ch);
      const scale = Math.min(1, MAX_OUT / long);
      const ow = Math.max(1, Math.round(cw * scale)), oh = Math.max(1, Math.round(ch * scale));

      cx.putImageData(data, 0, 0);                    // 정리한 알파를 캔버스에 되돌린 뒤 잘라 낸다
      const out = document.createElement('canvas');
      out.width = ow; out.height = oh;
      const ox = out.getContext('2d');
      if (!ox) throw fail('이 기기에서는 사진을 처리할 수 없습니다.');
      ox.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ox) ox.imageSmoothingQuality = 'high';
      ox.drawImage(cv, cx0, cy0, cw, ch, 0, 0, ow, oh);

      let dataUrl;
      try { dataUrl = out.toDataURL('image/png'); }
      catch (e) { throw fail('도장 이미지를 저장하지 못했습니다.'); }
      return {
        dataUrl: dataUrl,
        w: ow,
        h: oh,
        mode: hadAlpha ? 'alpha' : 'paper',
        source: { w: sw, h: sh }
      };
    } finally {
      if (source.revoke) { try { URL.revokeObjectURL(source.src); } catch (e) { /* noop */ } }
    }
  }

  /** 설정에 저장된 값에서 지금 찍을 도장 정보를 꺼낸다(없거나 꺼져 있으면 null) */
  function normalize(s) {
    if (!s) return null;
    const src = String(s.stamp || '');
    if (!/^data:image\//.test(src)) return null;
    if (s.stampOn === false) return null;
    return { src: src, w: Number(s.stampW) || 0, h: Number(s.stampH) || 0 };
  }

  /** data URL(PNG) → 바이트 (엑셀 파일 안에 넣을 때) */
  function dataUrlBytes(dataUrl) {
    const s = String(dataUrl || '');
    const comma = s.indexOf(',');
    if (comma < 0) throw fail('도장 이미지가 올바르지 않습니다.');
    const meta = s.slice(0, comma), body = s.slice(comma + 1);
    if (meta.indexOf(';base64') < 0) throw fail('도장 이미지가 올바르지 않습니다.');
    const bin = atob(body);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  window.CEStamp = {
    process: process,
    processFile: process,
    normalize: normalize,
    dataUrlBytes: dataUrlBytes,
    MAX_OUT: MAX_OUT,
    get version() { return (window.CE && window.CE.VERSION) || '2.2.4'; }
  };
})();
