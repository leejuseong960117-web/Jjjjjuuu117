/* CardLog PDF 저장 (v2.2.0) — 브라우저 안에서 A4 PDF 파일을 직접 만든다.
   v2.2.0: 순수 JS PDF 조립기 pdfFromJpegs 를 js/receiptgrid.js(영수증 사진 모아찍기)가 함께 쓴다.
   v2.1.9: 쪽별 캔버스·DOM 즉시 해제, 쪽 수에 따른 배율 단계(2.5/2.2/2.0), 진행률 개선
   · 월 0원 · 외부 서버 전송 없음: print.js 가 만든 인쇄용 쪽 HTML을 A4 용지 크기 그대로
     html2canvas(오픈소스 MIT, vendor/html2canvas.min.js)로 그려 JPEG 로 만든 뒤,
     아래 순수 JS PDF 조립기(DCTDecode JPEG 임베드)로 한 파일의 PDF 로 묶는다.
   · iOS 홈 화면 앱(standalone)에서는 window.print() 가 무시되므로
     navigator.share({ files }) 또는 <a download> 로 '정산품의서_YYYYMM_작성자.pdf' 를 건넨다.
   · 공개 API: window.CEPdf = { buildPdfBlob, save, deliver, fileName, downloadBlob,
                                isIOS, isStandalone, isIosStandalone, ... } */
(function () {
  'use strict';

  var A4_PT_W = 595.28, A4_PT_H = 841.89;          // A4 210mm × 297mm (pt)
  var PAGE_W = 793.70, PAGE_H = 1122.52;            // 210mm × 297mm @96dpi (CSS px)
  var MARGIN_LEFT = 21.92, MARGIN_TOP = 68.03;      // 5.8mm / 18mm — 인쇄 @page 여백과 같은 위치
  var CONTENT_W = 750;                              // 품의서 양식(print-template.js) 원래 폭
  var STYLE_ID = 'cePdfStageStyle';
  var JPEG_QUALITY = 0.92;

  function isIOS() {
    var ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function isStandalone() {
    if (navigator.standalone === true) return true;
    try { return !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches); } catch (e) { return false; }
  }

  function isIosStandalone() { return isIOS() && isStandalone(); }

  /* 엑셀 파일과 같은 규칙: 정산품의서_YYYYMM_작성자.pdf */
  function fileName(form) {
    var who = String((form && form.author) || '작성자').replace(/\s*\(인\)\s*/, '').replace(/[\\/:*?"<>|]/g, '').trim();
    var ym = String((form && form.ym) || '').replace('-', '');
    /* v2.3.0: CS수당 신청서는 파일 이름도 따로 */
    if (form && form.kind === 'cs') return 'CS수당신청_' + ym + '_' + (who || '작성자') + '.pdf';
    return '정산품의서_' + ym + '_' + (who || '작성자') + '.pdf';
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var css = ''
      + '.ce-pdf-stage{position:fixed;left:-120000px;top:0;z-index:-1;pointer-events:none;background:#fff;}'
      + '.ce-pdf-stage .ce-pdf-page{position:relative;overflow:hidden;background:#fff;}'
      + '.ce-pdf-stage .ce-pdf-content{position:absolute;}'
      + '.ce-pdf-stage .xz{background:#fff;border-collapse:collapse;table-layout:fixed;}'
      + '.ce-pdf-stage .xz td{overflow:hidden;padding:0 2px;color:#000;font-family:"Malgun Gothic","Apple SD Gothic Neo","Pretendard","Noto Sans KR","Noto Sans CJK KR",sans-serif;line-height:1.2;}'
      + '.ce-pdf-stage .xz .dn{display:inline-block;min-width:100%;}'
      + '.ce-pdf-stage td.note-cell{white-space:normal;word-break:keep-all;overflow-wrap:anywhere;overflow:hidden;vertical-align:middle;}'
      + '.ce-pdf-stage td.note-cell .dn{display:block;min-width:0;white-space:normal;word-break:keep-all;overflow-wrap:anywhere;}'
      + '.ce-pdf-stage td.guide-cell{white-space:normal;word-break:keep-all;overflow-wrap:anywhere;overflow:hidden;vertical-align:middle;}'
      + '.ce-pdf-stage td[data-hair*="Top"]{border-top-width:1px!important;}'
      + '.ce-pdf-stage td[data-hair*="Right"]{border-right-width:1px!important;}'
      + '.ce-pdf-stage td[data-hair*="Bottom"]{border-bottom-width:1px!important;}'
      + '.ce-pdf-stage td[data-hair*="Left"]{border-left-width:1px!important;}'
      + '.ce-pdf-stage *{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;}';
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function nextFrame() {
    return new Promise(function (resolve) {
      if (window.requestAnimationFrame) window.requestAnimationFrame(function () { resolve(); });
      else setTimeout(resolve, 16);
    });
  }

  function makePageNode(html, index) {
    var page = document.createElement('div');
    page.className = 'ce-pdf-page';
    page.setAttribute('data-pdf-page', String(index + 1));
    page.style.width = PAGE_W + 'px';
    page.style.height = PAGE_H + 'px';
    page.style.background = '#ffffff';
    var content = document.createElement('div');
    content.className = 'ce-pdf-content';
    content.style.left = MARGIN_LEFT + 'px';
    content.style.top = MARGIN_TOP + 'px';
    content.style.width = CONTENT_W + 'px';
    content.innerHTML = html;
    page.appendChild(content);
    return page;
  }

  /* v2.1.8: 품의서 월 표시 줄의 금액 칸에는 대각선이 background linear-gradient(calc 색멈춤)로 들어 있다.
     html2canvas 1.4.1 은 calc 색멈춤을 잘못 그려 검은 번짐이 생기므로, PDF 쪽에서만 같은 대각선을
     인라인 SVG 선으로 바꿔 선명하게 그린다(원본 양식 print-template.js 는 건드리지 않는다). */
  function fixDiagonalGradients(root) {
    Array.prototype.forEach.call(root.querySelectorAll('td'), function (td) {
      var bi = (td.style && td.style.backgroundImage) ? td.style.backgroundImage : '';
      if (bi.indexOf('linear-gradient') < 0) return;
      td.style.backgroundImage = 'none';
      var w = Math.round(td.offsetWidth), h = Math.round(td.offsetHeight);
      if (!(w > 0 && h > 0)) return;
      td.style.position = 'relative';
      var NS = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('width', String(w));
      svg.setAttribute('height', String(h));
      svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.style.position = 'absolute';
      svg.style.left = '0';
      svg.style.top = '0';
      svg.style.width = w + 'px';
      svg.style.height = h + 'px';
      svg.style.pointerEvents = 'none';
      var line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', '0');
      line.setAttribute('y1', '0');
      line.setAttribute('x2', String(w));
      line.setAttribute('y2', String(h));
      line.setAttribute('stroke', '#000000');
      line.setAttribute('stroke-width', '1');
      svg.appendChild(line);
      td.appendChild(svg);
    });
  }

  /* v2.1.9: 큰 인쇄물도 iOS 에서 메모리 부담을 낮추도록 쪽 수에 따라 배율을 단계적으로 낮춘다(최소 2.0배 ≈ 192dpi) */
  function scaleForPages(total) {
    if (total > 24) return 2.0;
    if (total > 8) return 2.2;
    return 2.5;
  }

  function capturePage(page, scale) {
    return window.html2canvas(page, {
      scale: scale,
      backgroundColor: '#ffffff',
      logging: false,
      useCORS: false,
      allowTaint: false,
      width: PAGE_W,
      height: PAGE_H,
      windowWidth: Math.max(document.documentElement.clientWidth || 0, 1024),
      windowHeight: Math.max(document.documentElement.clientHeight || 0, 1024),
      scrollX: 0,
      scrollY: 0
    });
  }

  function canvasToJpegBytes(canvas) {
    return new Promise(function (resolve, reject) {
      if (canvas.toBlob) {
        canvas.toBlob(function (blob) {
          if (!blob) { reject(new Error('PDF 그림 변환에 실패했습니다.')); return; }
          blob.arrayBuffer().then(function (buf) { resolve(new Uint8Array(buf)); }, reject);
        }, 'image/jpeg', JPEG_QUALITY);
      } else {
        try {
          var dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
          var bin = atob(dataUrl.split(',')[1]);
          var bytes = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          resolve(bytes);
        } catch (e) { reject(e); }
      }
    });
  }

  function pad10(n) {
    var s = String(n);
    while (s.length < 10) s = '0' + s;
    return s;
  }

  /* 순수 JS PDF 조립기 — 쪽마다 JPEG 한 장(DCTDecode)을 A4 한 쪽에 꽉 채운다 */
  function pdfFromJpegs(images) {
    var enc = new TextEncoder();
    var parts = [], total = 0;
    var offsets = [];
    function push(x) {
      var u = (typeof x === 'string') ? enc.encode(x) : x;
      parts.push(u);
      total += u.length;
    }
    function obj(num, body) {
      offsets[num] = total;
      push(num + ' 0 obj\n' + body + '\nendobj\n');
    }
    var n = images.length;
    var objCount = 2 + n * 3;
    push(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0x0A]));   // %PDF-1.4\n
    push(new Uint8Array([0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A]));                   // 이진 파일 표시 주석
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    var kids = [];
    for (var i = 0; i < n; i++) kids.push((3 + i * 3) + ' 0 R');
    obj(2, '<< /Type /Pages /Kids [ ' + kids.join(' ') + ' ] /Count ' + n + ' >>');
    for (var j = 0; j < n; j++) {
      var pageNum = 3 + j * 3, contentNum = pageNum + 1, imgNum = pageNum + 2;
      var img = images[j];
      obj(pageNum, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + A4_PT_W + ' ' + A4_PT_H + ']'
        + ' /Resources << /ProcSet [/PDF /ImageC] /XObject << /Im0 ' + imgNum + ' 0 R >> >>'
        + ' /Contents ' + contentNum + ' 0 R >>');
      var stream = enc.encode('q\n' + A4_PT_W + ' 0 0 ' + A4_PT_H + ' 0 0 cm\n/Im0 Do\nQ\n');
      offsets[contentNum] = total;
      push(contentNum + ' 0 obj\n<< /Length ' + stream.length + ' >>\nstream\n');
      push(stream);
      push('endstream\nendobj\n');
      offsets[imgNum] = total;
      push(imgNum + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + img.width + ' /Height ' + img.height
        + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + img.bytes.length + ' >>\nstream\n');
      push(img.bytes);
      push('\nendstream\nendobj\n');
    }
    var xrefPos = total;
    var xref = 'xref\n0 ' + (objCount + 1) + '\n0000000000 65535 f \n';
    for (var k = 1; k <= objCount; k++) xref += pad10(offsets[k]) + ' 00000 n \n';
    xref += 'trailer\n<< /Size ' + (objCount + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
    push(xref);
    return new Blob(parts, { type: 'application/pdf' });
  }

  /**
   * 인쇄용 쪽들을 A4 PDF(Blob)로 만든다.
   * @param {object} form  정산품의서 폼(CEPrint.pagesBlockHtml 가 받는 것과 같음)
   * @param {object} [opts] { scale, onProgress(i,total) }
   * @returns {Promise<{blob: Blob, pages: number}>}
   */
  async function buildPdfBlob(form, opts) {
    opts = opts || {};
    if (!window.CEPrint || !window.CEPrint.pagesBlockHtml) throw new Error('인쇄 양식 모듈을 찾을 수 없습니다.');
    if (!window.html2canvas) throw new Error('PDF 생성 라이브러리를 불러오지 못했습니다. 앱을 한 번 새로고침한 뒤 다시 시도해 주세요.');

    var host = document.createElement('div');
    host.innerHTML = window.CEPrint.pagesBlockHtml(form);
    if (window.CEPrint.prepareNotes) window.CEPrint.prepareNotes(host);
    var pageHtmls = Array.prototype.map.call(host.querySelectorAll('.pg'), function (s) { return s.innerHTML; });
    host.innerHTML = '';   // v2.1.9: 쪽 HTML 원본은 문자열로 옮겼으니 DOM 은 바로 비운다
    if (!pageHtmls.length) throw new Error('인쇄할 내용이 없습니다.');

    var total = pageHtmls.length;
    var scale = opts.scale || scaleForPages(total);   // 쪽이 많으면 조금 낮춰 기기 메모리를 아낀다
    var images = [];
    var stage = null;
    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch (e) { /* noop */ }
    }
    try {
      ensureStyle();
      stage = document.createElement('div');
      stage.className = 'ce-pdf-stage';
      stage.id = 'cePdfStage';
      stage.setAttribute('aria-hidden', 'true');
      stage.style.width = PAGE_W + 'px';
      document.body.appendChild(stage);

      for (var i = 0; i < total; i++) {
        if (opts.onProgress) { try { opts.onProgress(i + 1, total); } catch (e) { /* noop */ } }
        var page = makePageNode(pageHtmls[i], i);
        pageHtmls[i] = '';   // v2.1.9: 다 쓴 쪽 HTML 문자열을 놓아준다
        stage.appendChild(page);
        fixDiagonalGradients(page);
        await nextFrame();
        await nextFrame();
        var canvas = await capturePage(page, scale);
        var w = canvas.width, h = canvas.height;
        var bytes = await canvasToJpegBytes(canvas);
        images.push({ bytes: bytes, width: w, height: h });
        /* v2.1.9: 캔버스 픽셀 버퍼(쪽당 17MB 안팎)를 바로 해제하고 쪽 DOM 을 떼어낸다 */
        try { canvas.width = 0; canvas.height = 0; } catch (e) { /* noop */ }
        canvas = null;
        if (page.parentNode) page.parentNode.removeChild(page);
        page = null;
        await nextFrame();
      }
    } finally {
      if (stage) {
        stage.innerHTML = '';
        if (stage.parentNode) stage.parentNode.removeChild(stage);
      }
      stage = null;
      pageHtmls = null;
    }
    return { blob: pdfFromJpegs(images), pages: total };
  }

  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      try { URL.revokeObjectURL(url); a.remove(); } catch (e) { /* noop */ }
    }, 60000);
  }

  /** iOS 에서는 공유 시트(파일에 저장 포함)를 먼저 시도하고, 안 되면 <a download> 로 내려받는다 */
  async function deliver(blob, name) {
    var file = null, canShare = false;
    try {
      if (isIOS() && navigator.share && navigator.canShare && typeof File === 'function') {
        file = new File([blob], name, { type: 'application/pdf' });
        canShare = !!navigator.canShare({ files: [file] });
      }
    } catch (e) { canShare = false; }
    if (canShare) {
      try {
        await navigator.share({ files: [file], title: name });
        return 'share';
      } catch (e) {
        if (e && (e.name === 'AbortError' || /cancel/i.test(String(e.message || '')))) return 'cancel';
        // 공유가 막히면 아래 파일 다운로드로 대체한다
      }
    }
    downloadBlob(blob, name);
    return 'download';
  }

  /**
   * PDF 를 만들어 공유/다운로드한다.
   * @returns {Promise<{method:'share'|'download'|'cancel', filename:string, pages:number, size:number, blob:Blob}>}
   */
  async function save(form, opts) {
    var res = await buildPdfBlob(form, opts);
    var name = fileName(form);
    var method = await deliver(res.blob, name);
    return { method: method, filename: name, pages: res.pages, size: res.blob.size, blob: res.blob };
  }

  window.CEPdf = {
    buildPdfBlob: buildPdfBlob,
    pdfFromJpegs: pdfFromJpegs,
    save: save,
    deliver: deliver,
    fileName: fileName,
    downloadBlob: downloadBlob,
    isIOS: isIOS,
    isStandalone: isStandalone,
    isIosStandalone: isIosStandalone,
    PAGE_W: PAGE_W,
    PAGE_H: PAGE_H,
    MARGIN_LEFT: MARGIN_LEFT,
    MARGIN_TOP: MARGIN_TOP,
    CONTENT_W: CONTENT_W,
    scaleForPages: scaleForPages,
    get version() { return (window.CE && window.CE.VERSION) || '2.2.0'; }
  };
})();
