/* 일괄 등록 큐 — 여러 장의 영수증을 순서대로 인식하고 한 화면에서 확인·수정·저장
   v1.2: 사진을 넣는 즉시 IndexedDB에 임시 저장해 앱을 닫아도 이어서 작업할 수 있고,
          저장 버튼 중복 탭·저장공간 부족에도 기록이 중복/유실되지 않는다. */
(function () {
  'use strict';
  const { fmt, won, dateShort, todayISO, monthOf, ITEM_BY_ID, ITEMS, escapeHtml, dateHuman } = window.CE;
  const Store = window.CEStore;
  const Ocr = window.CEOcr;
  const App = () => window.__CE_APP;

  const items = [];
  let running = false;
  let seq = 0;
  let loading = false;
  const saving = new Set();          // 저장 진행 중인 항목(중복 탭 방지)
  let savingAll = false;
  const $ = s => document.querySelector(s);

  /* ---------------- 공개 API ---------------- */
  async function open() {
    const sh = $('#sheetBatch');
    if (!sh) return;
    await restoreFromStore();
    sh.hidden = false;
    document.body.style.overflow = 'hidden';
    render();
    if (!items.length) pickPhotos();
  }
  /** 앱을 다시 열었을 때: 저장하지 못한 큐를 불러와 이어서 확인·저장 */
  async function resume() {
    const sh = $('#sheetBatch');
    if (!sh) return;
    const n = await restoreFromStore();
    sh.hidden = false;
    document.body.style.overflow = 'hidden';
    render();
    if (!n) App().toast('이어서 확인할 항목이 없습니다.');
    else { start(); App().toast(`${n}장을 불러왔습니다. 확인하고 저장하세요.`); }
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
    if (App().checkBatchResume) App().checkBatchResume();
  }
  function count() { return items.filter(i => i.status !== 'saved').length; }

  function markSaved(id, receiptId, status) {
    const it = items.find(i => i.id === id);
    if (!it) return;
    it.status = 'saved';
    it.savedId = receiptId;
    it.savedAs = status;
    Store.qDelete(it.id);
    render();
  }

  /* ---------------- 영속 큐 ---------------- */
  function toStored(it) {
    return {
      id: it.id, seq: it.seq, createdAt: it.createdAt,
      status: it.status === 'running' ? 'queued' : it.status,
      blob: it.blob, thumb: it.thumb, hash: it.hash, text: it.text,
      fields: it.fields, conf: it.conf, f: it.f, warnings: it.warnings,
      passes: it.passes, ms: it.ms, error: it.error || ''
    };
  }
  async function persist(it) {
    if (!it) return true;
    try {
      await Store.qPut(toStored(it));
      it.persisted = true;
    } catch (e) {
      it.persisted = false;
      if (Store.isQuotaError(e)) {
        App().toast('저장공간이 부족해 임시 보관하지 못했습니다. 앱을 닫으면 이 사진은 사라집니다.', 4200);
      }
    }
    return it.persisted;
  }
  async function restoreFromStore() {
    if (loading) return 0;
    loading = true;
    try {
      const rows = await Store.qAll();
      let added = 0;
      for (const r of rows) {
        if (items.some(i => i.id === r.id)) continue;
        if (!r.blob) continue;
        items.push({
          id: r.id, seq: r.seq || (++seq), createdAt: r.createdAt || new Date().toISOString(),
          blob: r.blob, thumb: r.thumb || '', hash: r.hash || '',
          status: r.status === 'saved' ? 'ready' : (r.status === 'running' ? 'queued' : (r.status || 'queued')),
          progress: 0, stage: '', text: r.text || '', fields: r.fields || null,
          conf: r.conf || { amount: 0, date: 0, vendor: 0, category: 0 },
          f: r.f || { date: todayISO(), amount: 0, vendor: '', approvalNo: '', itemId: '', bucket: '기타', memo: '' },
          warnings: r.warnings || [], dup: null, persisted: true,
          passes: r.passes, ms: r.ms
        });
        seq = Math.max(seq, Number(r.seq) || 0);
        added++;
      }
      if (added) {
        // 이미 인식이 끝난 항목은 그대로 확인, 도중에 끊긴 항목은 다시 큐에 넣는다
        items.forEach(it => {
          if (it.status === 'queued' && it.text && it.fields) it.status = 'ready';
        });
      }
      return added;
    } finally { loading = false; }
  }
  async function pendingStored() {
    try { return await Store.qCount(); } catch (e) { return 0; }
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
        seq: seq,
        createdAt: new Date().toISOString(),
        blob: f,
        thumb: '',
        status: 'queued',
        progress: 0,
        stage: '',
        text: '',
        fields: null,
        conf: { amount: 0, date: 0, vendor: 0, category: 0 },
        f: { date: todayISO(), amount: 0, vendor: '', approvalNo: '', itemId: '', bucket: '기타', memo: '' },
        warnings: [],
        dup: null
      };
      try { it.thumb = await Ocr.thumbnail(f, 320); } catch (e) { it.thumb = ''; }
      try { it.hash = await Ocr.averageHash(f); } catch (e) { it.hash = ''; }
      items.push(it);
      await persist(it);            // 사진이 들어오는 즉시 임시 저장 (앱이 닫혀도 복구)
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
      // 처리 순서 때문에 앞 항목이 뒤 항목과 비교되지 않았을 수 있어, 끝난 뒤 한 번 더 확인한다
      try {
        for (const it of items) {
          if (it.status === 'ready') it.dup = await findDup(it);
        }
      } catch (e) { /* 후보 확인은 보조 기능 */ }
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
    // v2.2.3: 상호명은 OCR 로 채우지 않는다(직접 입력).
    if (it.conf.category < 65 || !it.f.itemId) out.push('항목');
    return out;
  }

  async function process(it, force) {
    if (it.status === 'saved' || it.status === 'running') return;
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
        // v2.2.3: 상호명 자동 입력 폐지 — 인식 결과를 채우지 않고 사용자가 직접 적는다.
        vendor: '',
        approvalNo: (res.fields.approvalNo && res.fields.approvalNo.value) || '',
        itemId: res.fields.category.value || '',
        bucket: res.fields.category.bucket || '기타',
        memo: ''
      };
      it.learn = res.learning || null;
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
    await persist(it);
    render();
  }

  async function findDup(it) {
    if (!it || !it.f || !it.f.amount || !window.CEDup) return null;
    const rec = {
      id: 'queue:' + it.id, date: it.f.date, amount: it.f.amount, vendor: it.f.vendor,
      approvalNo: it.f.approvalNo || '', hash: it.hash || ''
    };
    let saved = [];
    try {
      saved = await window.CEDup.findCandidates(rec, { excludeQueueId: it.id, includeQueue: true, limit: 2 });
    } catch (e) { saved = []; }
    const inBatch = window.CEDup.findInBatch(rec, items, it.id);
    const all = saved.concat(inBatch).sort((a, b) => b.score - a.score);
    return all.length ? all[0] : null;
  }

  /* ---------------- 저장 ---------------- */
  function canSave(it) {
    return it.status !== 'saved' && !!it.f.itemId && !!it.f.date && Number(it.f.amount) > 0;
  }

  function recordLearning(it, saved) {
    try {
      if (!window.CELearn || !saved) return;
      const f = it.fields || {};
      window.CELearn.record({
        ocrVendor: (f.vendor && f.vendor.value) || '',
        vendor: saved.vendor,
        ocrItemId: (f.category && f.category.value) || '',
        itemId: saved.itemId,
        bucket: saved.bucket
      });
    } catch (e) { /* 보조 기능 */ }
  }

  function showQuotaHelp() {
    Store.storageEstimate().then(est => {
      const used = est && est.quota ? `사용 중 ${window.CE.bytesText(est.usage)} / 한도 ${window.CE.bytesText(est.quota)}` : '';
      App().dialog('저장공간이 부족합니다', `<p>기기 저장공간이 가득 차 저장하지 못했습니다.</p>
        <p style="margin-top:8px"><strong>이미 저장된 지출과 영수증은 그대로 있습니다.</strong></p>
        <p style="margin-top:8px">${escapeHtml(used)}</p>
        <p style="margin-top:8px">1. JSON 백업을 먼저 받아 두세요.<br>2. 지난 달 지출 중 사진이 많은 항목을 정리하세요.<br>3. 아이폰 설정 → Safari → 고급 → 웹사이트 데이터를 정리하세요.</p>`,
        [{ label: '닫기', kind: 'primary' }]);
    });
  }

  async function saveItem(it, status) {
    if (!it || it.status === 'saved') return false;
    if (saving.has(it.id)) return false;              // 같은 항목 중복 저장 방지
    if (status === 'saved' && !canSave(it)) {
      App().toast(it.f.itemId ? '금액과 날짜를 확인해 주세요.' : '지출 항목을 골라 주세요.');
      return false;
    }
    if (status === 'saved' && it.dup && !it.dupAck) {
      App().dialog('중복 후보 확인', `<p>이미 등록된 지출이나 이번 일괄 등록의 다른 항목과 비슷합니다.</p>
        <div style="margin-top:8px;padding:9px 11px;border-radius:9px;background:#FFF6E5;border:1px solid #FFE0A3;font-size:13.5px;line-height:1.45">
        <strong>${escapeHtml(window.CEDup.summary(it.dup))}</strong><br>${escapeHtml((it.dup.reasons || []).join(' · '))}</div>
        <p style="margin-top:8px">정상적인 별도 결제 건이면 <strong>그래도 저장</strong>을 눌러 주세요.</p>`, [
        { label: '취소', kind: 'default' },
        { label: '그래도 저장', kind: 'primary', onClick: () => { it.dupAck = true; saveItem(it, status); } }
      ]);
      return false;
    }
    saving.add(it.id);
    try {
      const rec = {
        date: it.f.date,
        month: monthOf(it.f.date),
        itemId: it.f.itemId || 'etc',
        bucket: it.f.bucket || (ITEM_BY_ID[it.f.itemId] || {}).bucket || '기타',
        vendor: it.f.vendor || '',
        amount: Number(it.f.amount) || 0,
        approvalNo: it.f.approvalNo || '',
        payMethod: '법인카드',
        memo: it.f.memo || '',
        status: status,
        card4: '',
        ocrText: it.text || '',
        ocrConf: it.conf.amount || 0,
        ocrFields: it.fields || null,
        ocrEngine: 'v1.3',
        hash: it.hash || '',
        images: [it.blob],
        thumbs: [it.thumb],
        idem: 'batch:' + it.id
      };
      const res = await Store.putReceiptOnce(rec);
      const saved = res.record;
      recordLearning(it, saved);
      it.status = 'saved';
      it.savedId = saved.id;
      it.savedAs = status;
      Store.saveSettings({ lastMonth: saved.month });
      await Store.qDelete(it.id);
      it.persisted = false;
      render();
      App().toast(res.created ? (status === 'draft' ? '임시 저장했습니다.' : `${won(saved.amount)} 저장했습니다.`) : '이미 저장된 항목입니다.');
      return true;
    } catch (e) {
      console.error('[batch save]', e);
      if (Store.isQuotaError(e)) showQuotaHelp();
      else App().toast('저장 실패: ' + e.message);
      return false;
    } finally {
      saving.delete(it.id);
    }
  }

  async function saveAll() {
    if (savingAll) return;                            // 모두 저장 연속 탭 방지
    const list = items.filter(i => i.status !== 'saved' && canSave(i));
    if (!list.length) return App().toast('저장할 항목이 없습니다. 금액·날짜·항목을 확인해 주세요.');
    const flagged = list.filter(i => i.dup && !i.dupAck);
    if (flagged.length) {
      App().dialog('중복 후보 확인', `<p>${flagged.length}건이 이미 등록된 지출이나 이번 일괄 등록의 다른 항목과 비슷합니다.</p>
        ${flagged.map(i => `<div style="margin-top:6px;padding:8px 10px;border-radius:9px;background:#FFF6E5;border:1px solid #FFE0A3;font-size:13px;line-height:1.4"><strong>${escapeHtml(window.CEDup.summary(i.dup))}</strong><br>${escapeHtml((i.dup.reasons || []).join(' · '))}</div>`).join('')}
        <p style="margin-top:8px">정상적인 별도 결제 건이면 <strong>모두 저장</strong>을 눌러 주세요.</p>`, [
        { label: '취소', kind: 'default' },
        { label: '모두 저장', kind: 'primary', onClick: () => { flagged.forEach(i => { i.dupAck = true; }); saveAll(); } }
      ]);
      return;
    }
    savingAll = true;
    const btn = $('#batchSaveAll');
    if (btn) { btn.disabled = true; btn.textContent = '저장 중…'; }
    let n = 0;
    try {
      for (const it of list) { if (await saveItem(it, 'saved')) n++; }
    } finally {
      savingAll = false;
      if (btn) { btn.disabled = false; btn.textContent = '모두 저장'; }
      render();
    }
    App().toast(`${n}건을 저장했습니다.`);
    if (App().checkBatchResume) App().checkBatchResume();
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
          it.conf.amount = 100; persist(it); render(); findDup(it).then(d => { it.dup = d; render(); });
        } }
      ]);
      return;
    }
    if (key === 'date') {
      dialog('지출 날짜', `<label class="field"><span class="field-label">날짜</span>
        <input id="bEdit" type="date" value="${it.f.date}"></label>`, [
        { label: '취소', kind: 'default' },
        { label: '적용', kind: 'primary', onClick: () => {
          it.f.date = $('#bEdit').value || it.f.date; it.conf.date = 100; persist(it); render();
        } }
      ]);
      return;
    }
    if (key === 'vendor') {
      dialog('상호명', `<label class="field"><span class="field-label">상호명</span>
        <input id="bEdit" type="text" value="${escapeHtml(it.f.vendor)}" autocomplete="off"></label>`, [
        { label: '취소', kind: 'default' },
        { label: '적용', kind: 'primary', onClick: () => { it.f.vendor = $('#bEdit').value.trim(); it.conf.vendor = 100; persist(it); render(); } }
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
          it.f.itemId = id; it.f.bucket = item ? item.bucket : '기타'; it.conf.category = 100; persist(it); render();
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
        Store.qDelete(it.id);
        render();
        if (App().checkBatchResume) App().checkBatchResume();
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
    if (btn && !savingAll) btn.disabled = !items.some(i => i.status !== 'saved' && canSave(i));
  }

  function cardHtml(it) {
    const low = needsCheck(it);
    const cls = it.status === 'saved' ? 'saved' : (it.status === 'error' ? 'error' : (low.length ? 'check' : ''));
    const amtLow = it.conf.amount < 65 ? 'low' : '';
    const dateTxt = it.f.date ? dateShort(it.f.date) : '날짜';
    const item = ITEM_BY_ID[it.f.itemId];
    const dupHtml = it.dup ? `<div class="bi-dup">중복 후보 · ${escapeHtml(window.CEDup.summary(it.dup))}<br>${escapeHtml((it.dup.reasons || []).join(' · '))}</div>` : '';
    const learnHtml = (it.learn && it.learn.applied && it.learn.applied.length)
      ? `<div class="bi-learn">학습 적용 · ${escapeHtml(it.learn.applied.join('·'))}</div>` : '';
    const conflictHtml = (it.learn && it.learn.conflict && it.learn.conflict.candidates && it.learn.conflict.candidates.length)
      ? `<div class="bi-learn" style="background:#FFF6E5;color:#6B5A00">분류 후보 · ${escapeHtml(it.learn.conflict.candidates.map(c => { const x = ITEM_BY_ID[c.itemId]; return (x ? x.name : c.itemId) + ' ' + c.count + '회'; }).join(' / '))} — 항목을 눌러 선택</div>` : '';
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
          ${learnHtml}
          ${conflictHtml}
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
        { label: '비우기', kind: 'danger', onClick: () => {
          for (let i = items.length - 1; i >= 0; i--) {
            if (items[i].status !== 'saved') { Store.qDelete(items[i].id); items.splice(i, 1); }
          }
          render();
          if (App().checkBatchResume) App().checkBatchResume();
        } }
      ]);
    });
    ['#batchFileAlbum', '#batchFileCamera'].forEach(sel => {
      const inp = $(sel);
      if (inp) inp.addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
    });
  }

  document.addEventListener('DOMContentLoaded', bind);
  if (document.readyState !== 'loading') bind();

  window.CEBatch = { open, resume, reopen, close, addFiles, count, markSaved, items, start, pendingStored };
})();
