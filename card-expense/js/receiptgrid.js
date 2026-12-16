/* CardLog v2.2.0 — 증빙 영수증 A4 모아찍기 PDF (js/receiptgrid.js)
   · 정산품의서 정리표와 같은 순번(currentLines) 순서로, 영수증 '사진만' 점선 칸에 담는다.
     사진 아래 글씨(순번·날짜·상호·금액·분류)는 넣지 않는다.
   · HTML DOM·html2canvas 를 거치지 않고 브라우저 Canvas 에 A4 크기(200dpi)로 직접 그린 뒤
     쪽마다 JPEG 으로 만들어 js/pdf.js 의 순수 JS PDF 조립기(CEPdf.pdfFromJpegs)로 묶는다.
     → CORS·DOM 캡처 이슈 없음, 쪽당 캔버스는 JPEC 변환 직후 픽셀을 0으로 비워 메모리를 돌려준다.
   · 사진은 IndexedDB 로컬 Blob 우선, 없으면 CESync.hydrate 로 Storage 인증 다운로드.
   · 공개 API: window.CEReceiptGrid = { build, save, count, fileName, gridOf, pageCount, version } */
(function () {
  'use strict';

  var A4_PT_W = 595.28, A4_PT_H = 841.89;       // A4 210mm × 297mm (pt)

  /* 한 장에 담는 사진 수 → 칸 배열(열 × 행).
     4장 2×2 · 6장 2×3 · 9장 3×3 — 세로로 긴 영수증 비율에 맞춰 칸을 최대한 크게 쓴다. */
  var LAYOUTS = {
    4: { cols: 2, rows: 2 },
    6: { cols: 2, rows: 3 },
    9: { cols: 3, rows: 3 }
  };
  var DEFAULT_PER_PAGE = 9;

  var MARGIN_PT = 20;      // A4 바깥 여백 7.05mm
  var GAP_PT = 12;         // 칸 사이 간격 4.23mm (가위로 자르기 좋게)
  var PAD_PT = 3;          // 점선 안쪽 여백(사진이 점선에 닿지 않게)
  var DASH_PT = [4, 3];    // 절취선 점선 패턴
  var LINE_PT = 1.2;       // 절취선 굵기
  var DASH_COLOR = '#5C626B';
  var JPEG_Q = 0.9;

  var DPI_NORMAL = 200;    // 1654 × 2339 px
  var DPI_HEAVY = 169;     // 18쪽 이상 대용량: 1400 × 1980 px
  var PX_NORMAL = [1654, 2339];
  var PX_HEAVY = [1400, 1980];
  var HEAVY_PAGES = 18;

  var stats = { canvases: 0, released: 0, pages: 0, cells: 0, peakCanvasPx: 0 };

  function gridOf(perPage) {
    var n = LAYOUTS[perPage] ? perPage : DEFAULT_PER_PAGE;
    return { perPage: n, cols: LAYOUTS[n].cols, rows: LAYOUTS[n].rows };
  }

  function pageCount(cellCount, perPage) {
    var g = gridOf(perPage);
    return Math.max(1, Math.ceil((Number(cellCount) || 0) / g.perPage));
  }

  function pageSize(totalPages) {
    var heavy = totalPages >= HEAVY_PAGES;
    var px = heavy ? PX_HEAVY : PX_NORMAL;
    var w = px[0], h = px[1];
    return { w: w, h: h, dpi: heavy ? DPI_HEAVY : DPI_NORMAL, k: w / A4_PT_W };   // k = 1pt 당 픽셀
  }

  function cellRects(grid, k) {
    var m = MARGIN_PT * k, gap = GAP_PT * k;
    var cw = (A4_PT_W * k - 2 * m - (grid.cols - 1) * gap) / grid.cols;
    var ch = (A4_PT_H * k - 2 * m - (grid.rows - 1) * gap) / grid.rows;
    var out = [];
    for (var r = 0; r < grid.rows; r++) {
      for (var c = 0; c < grid.cols; c++) {
        out.push({ x: m + c * (cw + gap), y: m + r * (ch + gap), w: cw, h: ch });
      }
    }
    return out;
  }

  function nextFrame() {
    return new Promise(function (resolve) {
      if (window.requestAnimationFrame) window.requestAnimationFrame(function () { resolve(); });
      else setTimeout(resolve, 16);
    });
  }

  function fileName(form) {
    var who = String((form && form.author) || '작성자')
      .replace(/\s*\(인\)\s*/, '').replace(/[\\/:*?"<>|]/g, '').trim();
    var ym = String((form && form.ym) || '').replace('-', '');
    return '영수증모음_' + ym + '_' + (who || '작성자') + '.pdf';
  }

  /* ---------- 사진 읽기 ---------- */

  /** 한 지출의 사진 Blob 들. IndexedDB 로컬 우선, 없으면 Storage 에서 내려받아 붙인다. */
  async function imagesOf(line, allowCloud) {
    if (!line || !line.id || !window.CEStore) return [];
    var rec = null;
    try { rec = await window.CEStore.getReceipt(line.id); } catch (e) { rec = null; }
    if (!rec) return [];
    var imgs = (rec.images || []).filter(function (b) { return !!b; });
    if (imgs.length) return imgs;
    if (!allowCloud) return [];
    var Sync = window.CESync;
    if (!Sync || !Sync.hydrate || !(rec.photoPaths || []).length) return [];
    try {
      var next = await Sync.hydrate(rec);
      if (next) rec = next;
    } catch (e) { /* 사진은 다음 기회에 */ }
    return (rec.images || []).filter(function (b) { return !!b; });
  }

  /** 정리표와 같은 순서로 칸 목록을 만든다(사진 1장 = 칸 1개). */
  async function collect(form, opts) {
    opts = opts || {};
    var lines = (form && form.lines) || [];
    var cells = [], withPhoto = 0, skipped = 0, skippedNo = [];
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i] || {};
      if (opts.onLoad) { try { opts.onLoad(i + 1, lines.length); } catch (e) { /* noop */ } }
      var imgs = [];
      try { imgs = await imagesOf(ln, opts.allowCloud !== false); } catch (e) { imgs = []; }
      if (!imgs.length) {
        skipped++;
        if (ln.no) skippedNo.push(ln.no);
        continue;
      }
      withPhoto++;
      for (var j = 0; j < imgs.length; j++) cells.push({ blob: imgs[j], no: ln.no, index: j });
    }
    return { cells: cells, linesWithPhoto: withPhoto, skipped: skipped, skippedNo: skippedNo };
  }

  /** 사진 개수만 센다(칸 수·사진 있는 건수). 내려받기는 하지 않는다 — 빠르다.
      이 기기에 사진이 없어도 클라우드 경로(photoPaths)만 있으면 그 수로 센다. */
  async function count(form) {
    var lines = (form && form.lines) || [];
    var cells = 0, withPhoto = 0, skipped = 0;
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i] || {};
      var n = 0;
      if (ln.id && window.CEStore) {
        var rec = null;
        try { rec = await window.CEStore.getReceipt(ln.id); } catch (e) { rec = null; }
        if (rec) {
          n = (rec.images || []).filter(function (b) { return !!b; }).length;
          if (!n && (rec.photoPaths || []).length) n = rec.photoPaths.length;
        }
      }
      if (!n) { skipped++; continue; }
      withPhoto++;
      cells += n;
    }
    return { cells: cells, linesWithPhoto: withPhoto, skipped: skipped };
  }

  function loadImage(blob) {
    return new Promise(function (resolve, reject) {
      var url = null;
      try { url = URL.createObjectURL(blob); } catch (e) { reject(e); return; }
      var img = new Image();
      img.decoding = 'async';
      img.onload = function () { resolve({ img: img, url: url }); };
      img.onerror = function () {
        try { URL.revokeObjectURL(url); } catch (e) { /* noop */ }
        reject(new Error('사진을 읽지 못했습니다.'));
      };
      img.src = url;
    });
  }

  function releaseImage(handle) {
    if (!handle) return;
    try { URL.revokeObjectURL(handle.url); } catch (e) { /* noop */ }
    if (handle.img) { try { handle.img.src = ''; } catch (e) { /* noop */ } }
  }

  function canvasToJpegBytes(canvas) {
    return new Promise(function (resolve, reject) {
      if (canvas.toBlob) {
        canvas.toBlob(function (blob) {
          if (!blob) { reject(new Error('PDF 그림 변환에 실패했습니다.')); return; }
          blob.arrayBuffer().then(function (buf) { resolve(new Uint8Array(buf)); }, reject);
        }, 'image/jpeg', JPEG_Q);
      } else {
        try {
          var dataUrl = canvas.toDataURL('image/jpeg', JPEG_Q);
          var bin = atob(dataUrl.split(',')[1]);
          var bytes = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          resolve(bytes);
        } catch (e) { reject(e); }
      }
    });
  }

  /* ---------- 한 쪽 그리기 ---------- */

  async function drawPage(cells, grid, size) {
    var canvas = document.createElement('canvas');
    canvas.width = size.w;
    canvas.height = size.h;
    stats.canvases++;
    stats.peakCanvasPx = Math.max(stats.peakCanvasPx, size.w * size.h);
    var ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, size.w, size.h);

    var rects = cellRects(grid, size.k);
    var lineW = Math.max(1, Math.round(LINE_PT * size.k));
    var pad = PAD_PT * size.k;

    /* 1) 점선 절취선 — 사진이 있는 칸에만 그린다(빈 칸을 남기지 않는다) */
    ctx.save();
    ctx.strokeStyle = DASH_COLOR;
    ctx.lineWidth = lineW;
    ctx.setLineDash([DASH_PT[0] * size.k, DASH_PT[1] * size.k]);
    ctx.lineCap = 'butt';
    for (var i = 0; i < cells.length; i++) {
      var r = rects[i];
      if (!r) continue;
      var half = lineW / 2;
      ctx.strokeRect(Math.round(r.x) + half, Math.round(r.y) + half,
        Math.round(r.w) - lineW, Math.round(r.h) - lineW);
    }
    ctx.restore();
    ctx.setLineDash([]);

    /* 2) 사진 — 잘리지 않게(contain) 원본 비율 그대로, 칸 안에 최대한 크게 */
    for (var c = 0; c < cells.length; c++) {
      var rect = rects[c];
      if (!rect) continue;
      var handle = null;
      try {
        handle = await loadImage(cells[c].blob);
      } catch (e) { handle = null; }
      if (!handle) continue;
      var img = handle.img;
      var boxW = Math.max(1, rect.w - pad * 2);
      var boxH = Math.max(1, rect.h - pad * 2);
      var iw = img.naturalWidth || img.width || 1;
      var ih = img.naturalHeight || img.height || 1;
      var sc = Math.min(boxW / iw, boxH / ih);
      var dw = iw * sc, dh = ih * sc;
      var dx = rect.x + (rect.w - dw) / 2;
      var dy = rect.y + (rect.h - dh) / 2;
      try { ctx.drawImage(img, dx, dy, dw, dh); } catch (e) { /* 한 장 실패는 넘어간다 */ }
      releaseImage(handle);
      handle = null;
      img = null;
    }
    return canvas;
  }

  /**
   * 영수증 사진 모아찍기 PDF(Blob)를 만든다.
   * @param {object} form  { ym, author, lines:[{id,no,date,vendor,amount,photos}] }
   * @param {number} perPage 4 | 6 | 9
   * @param {object} [opts] { onLoad(i,total), onProgress(page,totalPages) }
   * @returns {Promise<{blob, pages, cells, linesWithPhoto, skipped, skippedNo, perPage, dpi, ms}>}
   */
  async function build(form, perPage, opts) {
    opts = opts || {};
    if (!window.CEPdf || !window.CEPdf.pdfFromJpegs) {
      throw new Error('PDF 모듈을 불러오지 못했습니다. 앱을 새로고침해 주세요.');
    }
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    var grid = gridOf(perPage);
    var got = await collect(form, { onLoad: opts.onLoad });
    if (!got.cells.length) {
      var err = new Error('사진이 있는 영수증이 없습니다.');
      err.code = 'NO_PHOTO';
      throw err;
    }
    var totalPages = Math.ceil(got.cells.length / grid.perPage);
    var size = pageSize(totalPages);
    var images = [];
    stats.canvases = 0; stats.released = 0; stats.pages = totalPages; stats.cells = got.cells.length;
    stats.peakCanvasPx = 0;

    for (var p = 0; p < totalPages; p++) {
      if (opts.onProgress) { try { opts.onProgress(p + 1, totalPages); } catch (e) { /* noop */ } }
      var slice = got.cells.slice(p * grid.perPage, (p + 1) * grid.perPage);
      var canvas = await drawPage(slice, grid, size);
      var bytes = await canvasToJpegBytes(canvas);
      images.push({ bytes: bytes, width: size.w, height: size.h });
      /* 쪽을 JPEG 으로 옮긴 뒤 픽셀 버퍼를 바로 비운다(장당 1654×2339×4 ≈ 15MB) */
      try { canvas.width = 0; canvas.height = 0; } catch (e) { /* noop */ }
      stats.released++;
      canvas = null;
      slice = null;
      await nextFrame();
    }
    var blob = window.CEPdf.pdfFromJpegs(images);
    got.cells = null;
    var ms = Math.round(((window.performance && performance.now) ? performance.now() : Date.now()) - t0);
    return {
      blob: blob, pages: totalPages, cells: stats.cells,
      linesWithPhoto: got.linesWithPhoto, skipped: got.skipped, skippedNo: got.skippedNo,
      perPage: grid.perPage, dpi: size.dpi, width: size.w, height: size.h, ms: ms
    };
  }

  /** PDF 를 만들어 iOS 는 공유 시트, 그 밖에는 다운로드로 건넨다. */
  async function save(form, perPage, opts) {
    var res = await build(form, perPage, opts);
    var name = fileName(form);
    var method = await window.CEPdf.deliver(res.blob, name);
    res.method = method;
    res.filename = name;
    res.size = res.blob.size;
    return res;
  }

  window.CEReceiptGrid = {
    build: build,
    save: save,
    count: count,
    fileName: fileName,
    gridOf: gridOf,
    pageCount: pageCount,
    pageSize: pageSize,
    cellRects: cellRects,
    A4_PT_W: A4_PT_W,
    A4_PT_H: A4_PT_H,
    layouts: LAYOUTS,
    stats: function () { return Object.assign({}, stats); },
    get version() { return (window.CE && window.CE.VERSION) || '2.2.0'; }
  };
})();
