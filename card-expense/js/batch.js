/* 일괄 등록 큐 — 여러 장의 영수증을 순서대로 인식하고 한 화면에서 확인·수정·저장 */
(function () {
  'use strict';
  const { fmt, won, dateShort, todayISO, monthOf, ITEM_BY_ID, ITEMS, escapeHtml, uid, dateHuman } = window.CE;
  const Store = window.CEStore;
  const Ocr = window.CEOcr;
  const App = () => window.__CE_APP;

  const items = [];
  let running = false;
  let seq = 0;
  const $ = s => document.querySelector(s);

  /* ---------------- 공개 API ---------------- */
  function open() {
    const sh = $('#sheetBatch');
    if (!sh) return;
    sh.hidden = false;
    document.body.style.overflow = 'hidden';
    render();
    if (!items.length) pickPhotos();
  }
  function reopen() {
    const sh = $('#sheetBatch');
    if (!sh) return;
    sh.hidden = false;
    document.body.style.overflow = 'hidden';
    render();
  }
  function close() {
    const sh = $('#sheetBatch');
    if (!sh) return;
    sh.hidden = true;
    document.body.style.overflow = '';
    const st = App().state;
    if (st && st.tab) App().switchTab(st.tab, true);
  }
  function count() { return items.filter(i => i.status !== 'saved').length; }

  function markSaved(id, receiptId, status) {
    const it = items.find(i => i.id === id);
    if (!it) return;
    it.status = 'saved';
    it.savedId = receiptId;
    it.savedAs = status;
    render();
  }

  /* ---------------- 파일 추가 ---------------- */
  function pickPhotos() {
    const inp = $('#batchFileAlbum');
    if (inp) inp.click();
  }
  function shoot() {
    const inp = $('#batchFileCamera');
    if (inp) inp.click();
  }

  async function addFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    for (const f of list) {
      const it = {
        id: 'b' + (++seq) + Date.now().toString(36).slice(-4),
        blob: f,
        thumb: '',
        status: 'queued',
        progress: 0,
        stage: '',
        text: '',
        fields: null,
        conf: { amount: 0, date: 0, vendor: 0, category: 0 },
        f: { date: todayISO(), amount: 0, vendor: '', itemId: '', bucket: '기타', memo: '' },
        warnings: [],
        dup: null
      };
      try { it.thumb = await Ocr.thumbnail(f, 320); } catch (e) { it.thumb = ''; }
      try { it.hash = await Ocr.averageHash(f); } catch (e) { it.hash = ''; }
      items.push(it);
    }
    render();
    start();
  }

  /* ---------------- 큐 처리 ---------------- */
  async function start() {
    if (running) return;
    running = true;
    try {
      while (true) {
        const it = items.find(i => i.status === 'queued');
        if (!it) break;
        await process(it);
      }
    } finally {
      running = false;
      render();
    }
  }

  function statusLabel(it) {
    if (it.status === 'running') return `인식 중 ${Math.round(it.progress * 100)}%`;
    if (it.status === 'queued') return '대기';
    if (it.status === 'saved') return it.savedAs === 'draft' ? '임시 저장됨' : '저장됨';
    if (it.status === 'error') return '인식 실패';
    const low = needsCheck(it);
    return low.length ? `확인 필요 (${low.join('·')})` : '인식 완료';
  }

  function needsCheck(it) {
    if (!it.fields) return [];
    const out = [];
    if (it.conf.amount < 65 || !it.f.amount) out.push('금액');
    if (it.conf.date < 65 || !it.f.date) out.push('날짜');
    if (it.conf.vendor < 65) out.push('상호');
    if (it.conf.category < 65 || !it.f.itemId) out.push('항목');
    return out;
  }

  async function process(it, force) {
    if (it.status === 'saved') return;
    it.status = 'running';
    it.progress = 0;
    it.stage = '준비';
    render();
    try {
      const res = await Ocr.analyze(it.blob, {
        maxPasses: 3,
        onProgress: m => {
          if (m.stage === 'ocr' && typeof m.progress === 'number') it.progress = m.progress;
          it.stage = m.label || (m.stage === 'ocr' ? '인식' : '보정');
          updateProgress(it);
        }
      });
      it.text = res.text;
      it.fields = res.fields;
      it.conf = {
        amount: res.fields.amount.conf,
        date: res.fields.date.conf,
        vendor: res.fields.vendor.conf,
        category: res.fields.category.conf
      };
      it.f = {
        date: res.fields.date.value || todayISO(),
        amount: res.fields.amount.value || 0,
        vendor: res.fields.vendor.value || '',
        itemId: res.fields.category.value || '',
        bucket: res.fields.category.bucket || '기타',
        memo: ''
      };
      it.warnings = (res.warnings || []).slice();
      it.passes = res.passes.length;
      it.ms = res.totalMs;
      it.progress = 1;
      it.status = 'ready';
      it.dup = await findDup(it);
    } catch (e) {
      console.error('[batch]', e);
      it.status = 'error';
      it.error = String(e && e.message || e);
    }
    render();
  }

  async function findDup(it) {
    if (!it.f.amount) return null;
    try {
      const rows = await Store.allReceipts();
      for (const o of rows) {
        if (o.status === 'draft') continue;
        if (Number(o.amount) !== Number(it.f.amount)) continue;
        if (o.date !== it.f.date) continue;
        return o;
      }
    } catch (e) { /* noop */ }
    const other = items.find(o => o !== it && o.status !== 'saved' && o.f.amount === it.f.amount && o.f.date === it.f.date);
    return other ? { vendor: other.f.vendor, date: other.f.date, amount: other.f.amount, inBatch: true } : null;
  }

  /* ---------------- 저장 ---------------- */
  function canSave(it) {
    return it.status !== 'saved' && !!it.f.itemId && !!it.f.date && Number(it.f.amount) > 0;
  }

  async function saveItem(it, status) {
    if (status === 'saved' && !canSave(it)) {
      App().toast(it.f.itemId ? '금액과 날짜를 확인해 주세요.' : '지출 항목을 골라 주세요.');
      return;
    }
    try {
      const rec = {
        date: it.f.date,
        month: monthOf(it.f.date),
        itemId: it.f.itemId || 'etc',
        bucket: it.f.bucket || (ITEM_BY_ID[it.f.itemId] || {}).bucket || '기타',
        vendor: it.f.vendor || '',
        amount: Number(it.f.amount) || 0,
        payMethod: '법인카드',
        memo: it.f.memo || '',
        status: status,
        card4: '',
        ocrText: it.text || '',
        ocrConf: it.conf.amount || 0,
        ocrFields: it.fields || null,
        ocrEngine: 'v1.1',
        hash: it.hash || '',
        images: [it.blob],
        thumbs: [it.thumb]
      };
      const saved = await Store.putReceipt(rec);
      it.status = 'saved';
      it.savedId = saved.id;
      it.savedAs = status;
      Store.saveSettings({ lastMonth: saved.month });
      render();
      App().toast(status === 'draft' ? '임시 저장했습니다.' : `${won(saved.amount)} 저장했습니다.`);
    } catch (e) {
      App().toast('저장 실패: ' + e.message);
    }
  }

  async function saveAll() {
    const list = items.filter(i => i.status !== 'saved' && canSave(i));
    if (!list.length) return App().toast('저장할 항목이 없습니다. 금액·날짜·항목을 확인해 주세요.');
    let n = 0;
    for (const it of list) { await saveItem(it, 'saved'); n++; }
    App().toast(`${n}건을 저장했습니다.`);
  }

  /* ---------------- 빠른 수정 ---------------- */
  function editField(it, key) {
    const { dialog } = App();
    if (key === 'amount') {
      dialog('결제금액', `<label class="field"><span class="field-label">금액 (원)</span>
        <input id="bEdit" type="text" inputmode="numeric" value="${it.f.amount ? fmt(it.f.amount) : ''}" autofocus></label>`, [
        { label: '취소', kind: 'default' },
        { label: '적용', kind: 'primary', onClick: () => {
          it.f.amount = Number(($('#bEdit').value || '').replace(/[^\d]/g, '')) || 0;
          it.conf.amount = 100; render(); findDup(it).then(d => { it.dup = d; render(); });
        } }
      ]);
      return;
    }
    if (key === 'date') {
      dialog('지출 날짜', `<label class="field"><span class="field-label">날짜</span>
        <input id="bEdit" type="date" value="${it.f.date}"></label>`, [
        { label: '취소', kind: 'default' },
        { label: '적용', kind: 'primary', onClick: () => {
          it.f.date = $('#bEdit').value || it.f.date; it.conf.date = 100; render();
        } }
      ]);
      return;
    }
    if (key === 'vendor') {
      dialog('상호명', `<label class="field"><span class="field-label">상호명</span>
        <input id="bEdit" type="text" value="${escapeHtml(it.f.vendor)}" autocomplete="off"></label>`, [
        { label: '취소', kind: 'default' },
        { label: '적용', kind: 'primary', onClick: () => { it.f.vendor = $('#bEdit').value.trim(); it.conf.vendor = 100; render(); } }
      ]);
      return;
    }
    if (key === 'item') {
      const opts = ITEMS.map(i => `<option value="${i.id}" ${i.id === it.f.itemId ? 'selected' : ''}>${escapeHtml(i.name)} · ${i.bucket}</option>`).join('');
      dialog('지출 항목', `<label class="field"><span class="field-label">항목</span>
        <select id="bEdit">${opts}</select></label>`, [
        { label: '취소', kind: 'default' },
        { label: '적용', kind: 'primary', onClick: () => {
          const id = $('#bEdit').value; const item = ITEM_BY_ID[id];
          it.f.itemId = id; it.f.bucket = item ? item.bucket : '기타'; it.conf.category = 100; render();
        } }
      ]);
    }
  }

  /* ---------------- 렌더 ---------------- */
  function render() {
    const host = $('#batchList');
    if (!host) return;
    const guide = document.querySelector('.batch-guide');
    if (guide) guide.style.display = items.length ? 'none' : '';
    host.innerHTML = items.map(cardHtml).join('') || `<div class="empty"><strong>영수증을 추가해 주세요</strong>사진첩에서 여러 장을 한 번에 고르면<br>차례대로 인식합니다.</div>`;
    host.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => {
      const it = items.find(i => i.id === b.closest('.batch-item').dataset.id);
      if (it && it.status !== 'running') editField(it, b.dataset.edit);
    }));
    host.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => {
      const it = items.find(i => i.id === b.closest('.batch-item').dataset.id);
      if (!it) return;
      const act = b.dataset.act;
      if (act === 'save') saveItem(it, 'saved');
      else if (act === 'draft') saveItem(it, 'draft');
      else if (act === 'del') {
        const i = items.indexOf(it);
        if (i >= 0) items.splice(i, 1);
        render();
      } else if (act === 'retry') { it.status = 'queued'; render(); start(); } else if (act === 'edit') {
        App().openBatchRegister(it);
      }
    }));
    renderSummary();
  }

  function updateProgress(it) {
    const el = document.querySelector(`.batch-item[data-id="${it.id}"]`);
    if (!el) return;
    const bar = el.querySelector('.bi-progress span');
    if (bar) bar.style.width = Math.round(it.progress * 100) + '%';
    const s = el.querySelector('.bi-status');
    if (s) s.textContent = statusLabel(it);
  }

  function renderSummary() {
    const host = $('#batchSummary');
    if (!host) return;
    const total = items.length;
    const done = items.filter(i => i.status === 'saved').length;
    const ready = items.filter(i => i.status === 'ready').length;
    const waiting = items.filter(i => i.status === 'queued' || i.status === 'running').length;
    const err = items.filter(i => i.status === 'error').length;
    const sum = items.filter(i => i.status !== 'saved').reduce((s, i) => s + (Number(i.f.amount) || 0), 0);
    host.innerHTML = `<span>전체 ${total}장</span><span>저장 ${done}</span><span>확인 ${ready}</span>` +
      (waiting ? `<span>대기 ${waiting}</span>` : '') + (err ? `<span class="bad">실패 ${err}</span>` : '') +
      `<span class="sum">합계 <strong>${won(sum)}</strong></span>`;
    const btn = $('#batchSaveAll');
    if (btn) btn.disabled = !items.some(i => i.status !== 'saved' && canSave(i));
  }

  function cardHtml(it) {
    const low = needsCheck(it);
    const cls = it.status === 'saved' ? 'saved' : (it.status === 'error' ? 'error' : (low.length ? 'check' : ''));
    const amtLow = it.conf.amount < 65 ? 'low' : '';
    const dateTxt = it.f.date ? dateShort(it.f.date) : '날짜';
    const item = ITEM_BY_ID[it.f.itemId];
    const dupHtml = it.dup ? `<div class="bi-dup">중복 의심 · ${escapeHtml(it.dup.vendor || '지출')} ${won(it.dup.amount)}</div>` : '';
    return `<article class="batch-item ${cls}" data-id="${it.id}">
      <div class="bi-head">
        <div class="bi-thumb">${it.thumb ? `<img src="${it.thumb}" alt="">` : ''}${it.status === 'saved' ? '<span class="bi-done"><svg class="ic"><use href="#ic-check"/></svg></span>' : ''}</div>
        <div class="bi-info">
          <div class="bi-line1">
            <span class="bi-status">${statusLabel(it)}</span>
            ${it.conf.amount ? `<span class="bi-conf">${it.conf.amount}%</span>` : ''}
          </div>
          <div class="bi-line2">
            <button class="bi-amt ${amtLow}" type="button" data-edit="amount">${it.f.amount ? won(it.f.amount) : '금액 입력'}</button>
            <button class="bi-chip" type="button" data-edit="date">${dateTxt}</button>
            <button class="bi-chip ${it.f.itemId ? 'tag ' + it.f.bucket : ''}" type="button" data-edit="item">${item ? escapeHtml(item.name) : '항목 선택'}</button>
          </div>
          <div class="bi-line3">
            <button class="bi-vendor" type="button" data-edit="vendor">${escapeHtml(it.f.vendor || '상호 입력')}</button>
          </div>
          ${it.status === 'running' ? `<div class="bi-progress"><span style="width:${Math.round(it.progress * 100)}%"></span></div>` : ''}
          ${dupHtml}
        </div>
      </div>
      <div class="bi-actions">
        ${it.status === 'saved'
          ? `<span class="bi-saved">${it.savedAs === 'draft' ? '임시 저장됨' : '저장 완료'}</span><button class="btn small" type="button" data-act="del">지우기</button>`
          : it.status === 'error'
          ? `<button class="btn small primary" type="button" data-act="retry">다시 인식</button>
             <button class="btn small" type="button" data-act="edit">직접 입력</button>
             <button class="btn small danger" type="button" data-act="del">삭제</button>`
          : `<button class="btn small primary" type="button" data-act="save" ${canSave(it) ? '' : 'disabled'}>저장</button>
             <button class="btn small" type="button" data-act="draft">임시</button>
             <button class="btn small" type="button" data-act="edit">상세</button>
             <button class="btn small danger" type="button" data-act="del">삭제</button>`}
      </div>
    </article>`;
  }

  /* ---------------- 바인딩 ---------------- */
  function bind() {
    const sh = $('#sheetBatch');
    if (!sh || sh.dataset.bound) return;
    sh.dataset.bound = '1';
    $('#batchClose').addEventListener('click', close);
    $('#batchAdd').addEventListener('click', pickPhotos);
    $('#batchShoot').addEventListener('click', shoot);
    $('#batchSaveAll').addEventListener('click', saveAll);
    $('#batchRetryAll').addEventListener('click', () => {
      items.filter(i => i.status === 'error').forEach(i => { i.status = 'queued'; });
      render(); start();
    });
    $('#batchClear').addEventListener('click', () => {
      const pending = items.filter(i => i.status !== 'saved').length;
      App().dialog('일괄 등록 비우기', `<p>아직 저장하지 않은 ${pending}장을 목록에서 지웁니다. 저장한 지출은 그대로 남습니다.</p>`, [
        { label: '취소', kind: 'default' },
        { label: '비우기', kind: 'danger', onClick: () => { for (let i = items.length - 1; i >= 0; i--) if (items[i].status !== 'saved') items.splice(i, 1); render(); } }
      ]);
    });
    ['#batchFileAlbum', '#batchFileCamera'].forEach(sel => {
      const inp = $(sel);
      if (inp) inp.addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
    });
  }

  document.addEventListener('DOMContentLoaded', bind);
  if (document.readyState !== 'loading') bind();

  window.CEBatch = { open, reopen, close, addFiles, count, markSaved, items, start };
})();
