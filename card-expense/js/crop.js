/* CardLog v2.1.7 — 영수증 사진 자르기 · 90° 회전 편집기
 *
 *  - 단건 지출 등록/수정에서 카메라·앨범으로 사진을 고르면 바로 이 편집기가 열린다.
 *    (일괄 등록은 연속 업로드 흐름을 막지 않도록 예전처럼 자동 처리만 한다 — batch.js 는 이 모듈을 쓰지 않는다)
 *  - ocr.js 의 paperRegion(감열지 영역 검출)으로 초기 자르기 사각형을 영수증 영역에 자동으로 맞춘다.
 *    검출 실패 시(스캔본·영수증이 화면 대부분)에는 전체 영역으로 연다.
 *  - 4개 모서리 + 4개 변 핸들(44×44px 터치 영역) 드래그로 크기 조절, 영역 안을 끌면 이동.
 *  - 90° 회전(반시계/시계)은 캔버스 자체를 회전하고, 자르기 영역은 새 캔버스에서 다시 자동 제안한다.
 *  - 결과는 모두 브라우저 안에서만 처리한다. 잘라 낸 사진은 긴 변 1600px · JPEG q0.80 으로 저장.
 */
(function () {
  'use strict';
  const Ocr = window.CEOcr;

  const MAX_WORK = 2400;   // 편집용 캔버스 최대 긴 변(원본이 더 작으면 원본 크기 그대로)
  const MAX_OUT = 1600;    // 저장 사진 최대 긴 변
  const OUT_Q = 0.8;       // JPEG 품질
  const THUMB = 420;       // 등록 화면 썸네일과 같은 크기
  const MIN_PX = 44;       // 자르기 영역 최소 크기(터치 영역 44px)
  const MIN_FRAC = 0.05;

  const $ = s => document.querySelector(s);
  let els = null;
  let session = null;

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  /* ---------------- DOM/layout ---------------- */
  function bind() {
    if (els) return;
    els = {
      editor: $('#cropEditor'),
      title: $('#cropTitle'),
      count: $('#cropCount'),
      cancel: $('#cropCancel'),
      wrap: $('#cropStageWrap'),
      stage: $('#cropStage'),
      view: $('#cropView'),
      box: $('#cropBox'),
      shadeTop: $('#cropShadeTop'),
      shadeBottom: $('#cropShadeBottom'),
      shadeLeft: $('#cropShadeLeft'),
      shadeRight: $('#cropShadeRight'),
      tip: $('#cropTip'),
      rotL: $('#cropRotL'),
      rotR: $('#cropRotR'),
      reset: $('#cropReset'),
      original: $('#cropOriginal'),
      apply: $('#cropApply')
    };
    if (!els.editor) return;

    els.cancel.addEventListener('click', cancel);
    els.rotL.addEventListener('click', () => rotate(-1));
    els.rotR.addEventListener('click', () => rotate(1));
    els.reset.addEventListener('click', resetFull);
    els.original.addEventListener('click', useOriginal);
    els.apply.addEventListener('click', applyCrop);

    els.stage.addEventListener('pointerdown', onDown);
    els.stage.addEventListener('pointermove', onMove);
    els.stage.addEventListener('pointerup', onUp);
    els.stage.addEventListener('pointercancel', onUp);
    // iOS Safari: 두 손가락 핀치·길게 누르기 메뉴로 편집 제스처가 끊기지 않게
    els.stage.addEventListener('touchstart', e => { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });
    els.stage.addEventListener('contextmenu', e => e.preventDefault());
    window.addEventListener('resize', () => {
      if (!session) return;
      layoutStage();
      renderBox();
    });
  }

  /* ---------------- 초기 영역 제안 ---------------- */
  function suggestRect(canvas) {
    let p = null;
    try { if (Ocr && Ocr.paperRegion) p = Ocr.paperRegion(canvas); } catch (e) { p = null; }
    if (p && p.w > 0 && p.h > 0 && canvas.width && canvas.height) {
      const x = clamp(p.x / canvas.width, 0, 1 - MIN_FRAC);
      const y = clamp(p.y / canvas.height, 0, 1 - MIN_FRAC);
      const w = clamp(p.w / canvas.width, MIN_FRAC, 1 - x);
      const h = clamp(p.h / canvas.height, MIN_FRAC, 1 - y);
      return { rect: { x, y, w, h }, auto: true };
    }
    return { rect: { x: 0, y: 0, w: 1, h: 1 }, auto: false };
  }

  /* ---------------- 세션 열기/닫기 ---------------- */
  function open(blob, opts) {
    opts = opts || {};
    return new Promise(resolve => {
      (async () => {
        bind();
        if (!els || !els.editor) { resolve({ action: 'cancel', error: 'editor-unavailable' }); return; }
        if (session) finish({ action: 'cancel' });
        const canvas = await Ocr.orientationCanvas(blob, MAX_WORK);
        if (!canvas || !canvas.width || !canvas.height) { resolve({ action: 'cancel', error: 'decode-failed' }); return; }
        const sug = suggestRect(canvas);
        session = {
          resolve, blob, opts,
          curCanvas: canvas, rot: 0,
          rect: sug.rect, auto: sug.auto, moved: false,
          dw: 0, dh: 0, drag: null, busy: false
        };
        els.title.textContent = opts.title || '자르기 · 회전';
        els.count.textContent = (opts.total && opts.total > 1) ? ((opts.index || 0) + 1) + ' / ' + opts.total : '';
        els.editor.hidden = false;
        setBusy(false);
        layoutStage();
        renderBox();
        updateTip();
      })().catch(err => {
        console.error('[CECrop]', err);
        const s = session;
        session = null;
        if (els && els.editor) els.editor.hidden = true;
        if (s && s.resolve) s.resolve({ action: 'cancel', error: String((err && err.message) || err) });
        else resolve({ action: 'cancel', error: String((err && err.message) || err) });
      });
    });
  }

  function finish(result) {
    const s = session;
    session = null;
    if (els && els.editor) els.editor.hidden = true;
    if (els && els.box) els.box.classList.remove('dragging');
    if (s && s.resolve) s.resolve(result);
  }

  function cancel() {
    if (!session || session.busy) return;
    finish({ action: 'cancel' });
  }

  function setBusy(on) {
    if (!els) return;
    if (session) session.busy = !!on;
    [els.cancel, els.rotL, els.rotR, els.reset, els.original, els.apply].forEach(b => { if (b) b.disabled = !!on; });
    if (els.apply) {
      if (!els.apply.dataset.label) els.apply.dataset.label = els.apply.textContent;
      els.apply.textContent = on ? '처리 중…' : els.apply.dataset.label;
    }
  }

  /* ---------------- 그리기 ---------------- */
  function layoutStage() {
    if (!session || !els || !els.wrap) return;
    const availW = Math.max(80, els.wrap.clientWidth - 32);
    const availH = Math.max(80, els.wrap.clientHeight - 44);   // 아래 안내 문구 자리
    const W = session.curCanvas.width, H = session.curCanvas.height;
    const scale = Math.min(availW / W, availH / H);
    const dw = Math.max(1, Math.floor(W * scale));
    const dh = Math.max(1, Math.floor(H * scale));
    session.dw = dw; session.dh = dh;
    els.stage.style.width = dw + 'px';
    els.stage.style.height = dh + 'px';
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const vw = Math.max(1, Math.round(dw * dpr)), vh = Math.max(1, Math.round(dh * dpr));
    if (els.view.width !== vw) els.view.width = vw;
    if (els.view.height !== vh) els.view.height = vh;
    const ctx = els.view.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, vw, vh);
    ctx.drawImage(session.curCanvas, 0, 0, vw, vh);
  }

  function renderBox() {
    if (!session || !els) return;
    const r = session.rect, W = session.dw, H = session.dh;
    const left = clamp(Math.round(r.x * W), 0, Math.max(0, W - 1));
    const top = clamp(Math.round(r.y * H), 0, Math.max(0, H - 1));
    const bw = clamp(Math.round(r.w * W), 1, Math.max(1, W - left));
    const bh = clamp(Math.round(r.h * H), 1, Math.max(1, H - top));
    els.box.style.left = left + 'px';
    els.box.style.top = top + 'px';
    els.box.style.width = bw + 'px';
    els.box.style.height = bh + 'px';
    els.shadeTop.style.cssText = 'left:0;top:0;width:' + W + 'px;height:' + top + 'px';
    els.shadeBottom.style.cssText = 'left:0;top:' + (top + bh) + 'px;width:' + W + 'px;height:' + Math.max(0, H - top - bh) + 'px';
    els.shadeLeft.style.cssText = 'left:0;top:' + top + 'px;width:' + left + 'px;height:' + bh + 'px';
    els.shadeRight.style.cssText = 'left:' + (left + bw) + 'px;top:' + top + 'px;width:' + Math.max(0, W - left - bw) + 'px;height:' + bh + 'px';
  }

  function updateTip() {
    if (!els || !els.tip || !session) return;
    if (session.moved) els.tip.textContent = '모서리·변을 끌어 영역을 조절하거나, 영역 안을 끌어 옮기세요.';
    else if (session.auto) els.tip.textContent = '영수증 영역을 자동으로 맞췄어요. 그대로 「자르기 적용」을 눌러도 됩니다.';
    else els.tip.textContent = '영수증 영역을 자동으로 찾지 못해 전체 영역으로 열었어요. 모서리·변을 끌어 조절하세요.';
  }

  /* ---------------- 드래그 ---------------- */
  function onDown(e) {
    if (!session || session.busy) return;
    const t = e.target;
    const hEl = t && t.closest ? t.closest('[data-handle]') : null;
    const inBox = t && t.closest ? t.closest('#cropBox') : null;
    if (!hEl && !inBox) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    session.drag = {
      id: e.pointerId,
      mode: hEl ? 'resize' : 'move',
      h: hEl ? (hEl.dataset.handle || '') : '',
      sx: e.clientX, sy: e.clientY,
      rect: { x: session.rect.x, y: session.rect.y, w: session.rect.w, h: session.rect.h }
    };
    els.box.classList.add('dragging');
    try { els.stage.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
  }

  function onMove(e) {
    const d = session && session.drag;
    if (!d || e.pointerId !== d.id) return;
    e.preventDefault();
    const dx = (e.clientX - d.sx) / Math.max(1, session.dw);
    const dy = (e.clientY - d.sy) / Math.max(1, session.dh);
    const r0 = d.rect;
    let r;
    if (d.mode === 'move') {
      r = {
        x: clamp(r0.x + dx, 0, Math.max(0, 1 - r0.w)),
        y: clamp(r0.y + dy, 0, Math.max(0, 1 - r0.h)),
        w: r0.w, h: r0.h
      };
    } else {
      const minW = Math.max(MIN_FRAC, Math.min(0.5, MIN_PX / Math.max(1, session.dw)));
      const minH = Math.max(MIN_FRAC, Math.min(0.5, MIN_PX / Math.max(1, session.dh)));
      let x0 = r0.x, y0 = r0.y, x1 = r0.x + r0.w, y1 = r0.y + r0.h;
      const h = d.h;
      if (h.indexOf('w') >= 0) x0 = clamp(r0.x + dx, 0, x1 - minW);
      if (h.indexOf('e') >= 0) x1 = clamp(r0.x + r0.w + dx, x0 + minW, 1);
      if (h.indexOf('n') >= 0) y0 = clamp(r0.y + dy, 0, y1 - minH);
      if (h.indexOf('s') >= 0) y1 = clamp(r0.y + r0.h + dy, y0 + minH, 1);
      r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    session.rect = r;
    session.moved = true;
    renderBox();
    updateTip();
  }

  function onUp(e) {
    const d = session && session.drag;
    if (!d || e.pointerId !== d.id) return;
    session.drag = null;
    els.box.classList.remove('dragging');
    try { els.stage.releasePointerCapture(e.pointerId); } catch (err) { /* noop */ }
  }

  /* ---------------- 회전 · 초기화 ---------------- */
  function rotate(dir) {
    if (!session || session.busy) return;
    const src = session.curCanvas, W = src.width, H = src.height;
    const c = document.createElement('canvas');
    c.width = H; c.height = W;
    const ctx = c.getContext('2d');
    if (dir > 0) { ctx.translate(H, 0); ctx.rotate(Math.PI / 2); }      // 시계 방향 90°
    else { ctx.translate(0, W); ctx.rotate(-Math.PI / 2); }             // 반시계 방향 90°
    ctx.drawImage(src, 0, 0);
    session.curCanvas = c;
    session.rot = (session.rot + (dir > 0 ? 1 : 3)) % 4;
    // 회전한 캔버스 기준으로 자르기 영역을 초기화한다(영수증 영역을 다시 자동 제안)
    const sug = suggestRect(c);
    session.rect = sug.rect;
    session.auto = sug.auto;
    session.moved = false;
    layoutStage();
    renderBox();
    updateTip();
  }

  // 전체(초기화): 자르지 않고 현재(회전한) 사진 전체를 영역으로 되돌린다
  function resetFull() {
    if (!session || session.busy) return;
    session.rect = { x: 0, y: 0, w: 1, h: 1 };
    session.auto = false;
    session.moved = true;
    renderBox();
    updateTip();
  }

  /* ---------------- 적용 ---------------- */
  async function applyCrop() {
    if (!session || session.busy) return;
    const s = session;
    setBusy(true);
    try {
      const c = s.curCanvas, W = c.width, H = c.height;
      const sx = clamp(Math.round(s.rect.x * W), 0, W - 1);
      const sy = clamp(Math.round(s.rect.y * H), 0, H - 1);
      const sw = clamp(Math.round(s.rect.w * W), 1, W - sx);
      const sh = clamp(Math.round(s.rect.h * H), 1, H - sy);
      const k = Math.min(1, MAX_OUT / Math.max(sw, sh));
      const ow = Math.max(1, Math.round(sw * k)), oh = Math.max(1, Math.round(sh * k));
      const out = document.createElement('canvas');
      out.width = ow; out.height = oh;
      const ctx = out.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, ow, oh);
      ctx.drawImage(c, sx, sy, sw, sh, 0, 0, ow, oh);
      const blob = await new Promise((res, rej) => out.toBlob(b => b ? res(b) : rej(new Error('이미지 변환 실패')), 'image/jpeg', OUT_Q));
      const thumb = await Ocr.thumbnail(blob, THUMB);
      finish({ action: 'crop', blob, thumb, width: ow, height: oh, rotated: s.rot, src: { x: sx, y: sy, w: sw, h: sh } });
    } catch (e) {
      console.error('[CECrop] apply', e);
      setBusy(false);
      if (window.__CE_APP && window.__CE_APP.toast) window.__CE_APP.toast('사진을 자르지 못했습니다. 다시 시도해 주세요.');
    }
  }

  async function useOriginal() {
    if (!session || session.busy) return;
    const s = session;
    setBusy(true);
    try {
      const thumb = await Ocr.thumbnail(s.blob, THUMB);
      finish({ action: 'original', blob: s.blob, thumb, rotated: 0 });
    } catch (e) {
      console.error('[CECrop] original', e);
      setBusy(false);
      if (window.__CE_APP && window.__CE_APP.toast) window.__CE_APP.toast('사진을 불러오지 못했습니다. 다시 시도해 주세요.');
    }
  }

  window.CECrop = {
    open,
    version: '2.1.7',
    // 테스트/디버그용
    get state() { return session ? { rot: session.rot, rect: Object.assign({}, session.rect), dw: session.dw, dh: session.dh, auto: session.auto, cw: session.curCanvas.width, ch: session.curCanvas.height } : null; }
  };
})();
