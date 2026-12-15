/* 정산품의서 v1.0 — 화면 로직 */
(function () {
  'use strict';
  const {
    BUCKETS, ITEMS, ITEM_BY_ID, fmt, won, todayISO, monthOf, addMonths, monthLabel, monthLongLabel,
    lastDayISO, ddayText, isDueSoon, dateHuman, dateShort, uid, escapeHtml, bytesText
  } = window.CE;
  const Store = window.CEStore;
  const Ocr = window.CEOcr;
  const Xlsx = window.CEXlsx;
  const Print = window.CEPrint;

  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));

  const state = {
    month: null,
    tab: 'home',
    filter: 'all',
    query: '',
    pickerTab: 'general',
    pickerQuery: '',
    reg: null,
    ocrBusy: false,
    ocrFields: null,
    batchTarget: null,
    apMonth: null,
    apDateTouched: false,
    outputForm: null,
    lockOk: false,
    pinBuffer: '',
    pinFirst: '',
    pinMode: 'unlock',
    savingReg: false,
    outDetail: false,
    outChecklist: false,
    outChecklistTouched: false,
    apLines: []
  };

  let settings = null;

  /* ================= 초기화 ================= */
  let booted = false;
  function init() {
    if (booted) return;
    booted = true;
    settings = Store.loadSettings();
    const cur = monthOf(todayISO());
    state.month = settings.lastMonth || cur;
    state.apMonth = cur;

    bindTabs();
    bindMonthNav();
    bindList();
    bindRegister();
    bindPicker();
    bindApproval();
    bindSettings();
    bindOutput();
    bindDialog();
    const resumeBtn = $('#btnResumeBatch');
    if (resumeBtn) resumeBtn.addEventListener('click', () => { if (window.CEBatch) window.CEBatch.resume(); });

    buildDeptSelect($('#apDept'));
    buildDeptSelect($('#stDept'));
    buildMonthOptions($('#apMonth'), cur);

    fillSettingsInputs();
    applyDeptSelect($('#apDept'), settings.dept);
    fillApprovalDefaults();

    if (settings.pinEnabled && settings.pin) {
      showLock();
    } else {
      state.lockOk = true;
      revealApp();
    }
    checkBatchResume();
    registerSW();
    updateOfflineState();
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
    window.addEventListener('online', updateOfflineState);
    window.addEventListener('offline', updateOfflineState);
    window.addEventListener('resize', () => {
      if (!document.getElementById('sheetOutput').hidden) renderPreview();
    });
  }

  function revealApp() {
    $('#lockScreen').hidden = true;
    $('#app').hidden = false;
    switchTab(state.tab, true);
  }

  /* ================= 탭 ================= */
  function bindTabs() {
    $$('#tabbar .tab').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    $$('[data-goto]').forEach(el => el.addEventListener('click', () => switchTab(el.dataset.goto)));
    $('#btnQuickAdd').addEventListener('click', () => openRegister());
    $('#btnQuickDoc').addEventListener('click', () => switchTab('approval'));
    $('#fab').addEventListener('click', () => openRegister());
    $('#btnQuickBatch').addEventListener('click', () => window.CEBatch && window.CEBatch.open());
    $('#regBatchLink').addEventListener('click', () => {
      closeRegister();
      if (window.CEBatch) window.CEBatch.open();
    });
  }

  function switchTab(tab, force) {
    if (!state.lockOk) return;
    state.tab = tab;
    $$('#tabbar .tab').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
    $$('#main .screen').forEach(s => { s.hidden = s.dataset.screen !== tab; });
    const titles = { home: '정산 현황', list: '지출 내역', approval: '정산품의서', settings: '설정' };
    $('#headerTitle').textContent = titles[tab] || '정산품의서';
    $('#headerSub').textContent = tab === 'approval' ? monthLabel(state.apMonth) + ' 기준' : (tab === 'settings' ? '이 기기에만 저장됩니다' : '');
    $('#fab').style.display = tab === 'settings' ? 'none' : 'flex';
    if (tab === 'home') renderHome();
    if (tab === 'list') renderList();
    if (tab === 'approval') { enterApproval(); }
    if (tab === 'settings') renderSettings();
  }

  function bindMonthNav() {
    $$('[data-month-nav]').forEach(btn => {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.monthNav);
        if (state.tab === 'approval') {
          const next = addMonths(state.apMonth, delta);
          state.apMonth = next;
          $('#apMonth').value = next;
          renderBuckets();
        } else {
          state.month = addMonths(state.month, delta);
          Store.saveSettings({ lastMonth: state.month });
          if (state.tab === 'list') renderList(); else renderHome();
        }
      });
    });
    $('#homeMonthLabel').addEventListener('click', () => switchTab('list'));
    $('#listMonthLabel').addEventListener('click', () => {
      state.month = monthOf(todayISO());
      Store.saveSettings({ lastMonth: state.month });
      renderList();
    });
  }

  /* ================= 홈 ================= */
  async function renderHome() {
    const ym = state.month;
    $('#homeMonthLabel').textContent = monthLabel(ym);
    const rows = await Store.monthReceipts(ym, false);
    const t = Store.totals(rows);
    $('#homeTotal').textContent = fmt(t.all);
    $('#homeSikdae').textContent = fmt(t['식대']);
    $('#homeYuryu').textContent = fmt(t['유류대']);
    $('#homeGita').textContent = fmt(t['기타']);
    const dl = $('#homeDeadline');
    dl.textContent = ddayText(ym);
    dl.parentElement.classList.toggle('due', isDueSoon(ym));
    $('#setupBanner').hidden = !!settings.card4;

    const recent = rows.slice(0, 3);
    const host = $('#homeRecent');
    if (!recent.length) {
      host.innerHTML = '<div class="empty"><strong>아직 등록된 지출이 없습니다</strong>영수증을 찍어 지출을 등록하면<br>품의서 금액이 자동으로 채워집니다.</div>';
    } else {
      host.innerHTML = recent.map(r => itemHtml(r)).join('');
      host.querySelectorAll('[data-open-id]').forEach(el => el.addEventListener('click', () => openRegister(el.dataset.openId)));
    }
    checkBatchResume();
  }

  async function checkBatchResume() {
    const b = $('#resumeBanner');
    if (!b || !Store.qCount) return;
    try {
      const n = await Store.qCount();
      const c = $('#resumeCount');
      if (c) c.textContent = n + '장';
      b.hidden = !(n > 0);
    } catch (e) { b.hidden = true; }
  }

  function itemHtml(r) {
    const item = ITEM_BY_ID[r.itemId];
    const name = r.vendor || (item ? item.name : '지출');
    const sub = [dateShort(r.date), item ? item.name : '', r.memo ? r.memo : ''].filter(Boolean).join(' · ');
    const thumb = (r.thumbs && r.thumbs[0])
      ? `<img src="${r.thumbs[0]}" alt="">`
      : `<svg class="ic" width="24" height="24"><use href="#ic-photo"/></svg>`;
    const tags = `<span class="tag ${r.status === 'draft' ? 'draft' : r.bucket}">${r.status === 'draft' ? '임시' : r.bucket}</span>`;
    return `<button class="item" type="button" data-open-id="${r.id}">
      <span class="item-thumb">${thumb}</span>
      <span class="item-main">
        <span class="item-top"><span class="item-name">${escapeHtml(name)}</span>${tags}</span>
        <span class="item-sub">${escapeHtml(sub)}</span>
      </span>
      <span class="item-amount">${won(r.amount)}</span>
    </button>`;
  }

  /* ================= 목록 ================= */
  function bindList() {
    $$('#listFilter .seg').forEach(btn => btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      $$('#listFilter .seg').forEach(b => b.classList.toggle('on', b === btn));
      renderList();
    }));
    let t = null;
    $('#listSearch').addEventListener('input', e => {
      clearTimeout(t);
      t = setTimeout(() => { state.query = e.target.value.trim(); renderList(); }, 180);
    });
  }

  async function renderList() {
    const ym = state.month;
    $('#listMonthLabel').textContent = monthLabel(ym);
    const all = await Store.monthReceipts(ym, true);
    let rows = all;
    if (state.filter === 'draft') rows = rows.filter(r => r.status === 'draft');
    else if (state.filter !== 'all') rows = rows.filter(r => r.status !== 'draft' && r.bucket === state.filter);
    if (state.query) {
      const q = state.query.toLowerCase();
      rows = rows.filter(r => [r.vendor, r.memo, r.bucket, (ITEM_BY_ID[r.itemId] || {}).name, String(r.amount)].some(v => v && String(v).toLowerCase().indexOf(q) >= 0));
    }
    const saved = rows.filter(r => r.status !== 'draft');
    const t = Store.totals(saved);
    $('#listSummary').innerHTML = `<span>${saved.length}건</span><span>합계 <strong>${won(t.all)}</strong></span>`;
    const host = $('#receiptList');
    if (!rows.length) {
      host.innerHTML = '<div class="empty"><strong>표시할 지출이 없습니다</strong>오른쪽 아래 + 버튼으로 지출을 등록하세요.</div>';
    } else {
      host.innerHTML = rows.map(r => itemHtml(r)).join('');
      host.querySelectorAll('[data-open-id]').forEach(el => el.addEventListener('click', () => openRegister(el.dataset.openId)));
    }
  }

  /* ================= 지출 등록 ================= */
  function newReg() {
    return {
      id: null, itemId: null, date: todayISO(), photos: [], vendor: '', amount: 0,
      payMethod: '법인카드', memo: '', status: 'saved', card4: '', ocrText: '', ocrConf: 0,
      hash: '', bucket: '기타', createdAt: null, ocrFields: null, ocrEngine: '', idem: null
    };
  }

  function bindRegister() {
    $('#regClose').addEventListener('click', closeRegister);
    $('#regItemBtn').addEventListener('click', openPicker);
    $('#regDate').addEventListener('change', e => {
      state.reg.date = e.target.value || todayISO();
      updateDateHuman();
      liveDuplicateCheck();
    });
    $('#regAmount').addEventListener('input', e => {
      const digits = e.target.value.replace(/[^\d]/g, '').slice(0, 12);
      state.reg.amount = Number(digits || 0);
      e.target.value = digits ? fmt(digits) : '';
      liveDuplicateCheck();
    });
    $('#regVendor').addEventListener('input', e => { state.reg.vendor = e.target.value; });
    $('#regPayMethod').addEventListener('change', e => { state.reg.payMethod = e.target.value; });
    $('#regMemo').addEventListener('input', e => {
      state.reg.memo = e.target.value;
      $('#regMemoCount').textContent = `${e.target.value.length}/500`;
    });
    $('#regSave').addEventListener('click', () => saveRegistration('saved'));
    $('#regSaveDraft').addEventListener('click', () => saveRegistration('draft'));
    $('#regDelete').addEventListener('click', deleteCurrent);

    $('#regFileCamera').addEventListener('change', e => addFiles(e.target.files, e.target));
    $('#regFileAlbum').addEventListener('change', e => addFiles(e.target.files, e.target));
    $('#btnOcrAgain').addEventListener('click', () => runOcr(true));
    $('#btnOcrText').addEventListener('click', () => {
      const p = $('#ocrPreview');
      p.hidden = !p.hidden;
    });
  }

  async function openRegister(id) {
    if (id) {
      const rec = await Store.getReceipt(id);
      if (!rec) return;
      state.reg = Object.assign(newReg(), rec, { photos: [] });
      state.reg.photos = (rec.images || []).map((blob, i) => ({ blob, thumb: (rec.thumbs || [])[i] || '' }));
      state.reg.amount = Number(rec.amount) || 0;
      state.reg.hash = rec.hash || '';
      state.reg.status = rec.status || 'saved';
      $('#regTitle').textContent = '지출 수정';
      $('#regDelete').hidden = false;
    } else {
      state.reg = newReg();
      state.reg.payMethod = '법인카드';
      state.reg.idem = 'reg:' + uid();          // 같은 등록을 두 번 저장해도 한 건만 남기는 멱등 키
      $('#regTitle').textContent = '지출 등록';
      $('#regDelete').hidden = true;
    }
    state.ocrFields = state.reg.ocrFields || null;
    setSaveBusy(false);
    fillRegisterForm();
    $('#sheetRegister').hidden = false;
    document.body.style.overflow = 'hidden';
  }

  // 일괄 등록 큐의 항목을 상세 편집으로 연다
  function openBatchRegister(it) {
    if (!it) return;
    state.batchTarget = it;
    state.reg = Object.assign(newReg(), {
      date: it.f.date || todayISO(),
      amount: Number(it.f.amount) || 0,
      vendor: it.f.vendor || '',
      itemId: it.f.itemId || null,
      bucket: it.f.bucket || '기타',
      photos: [{ blob: it.blob, thumb: it.thumb }],
      ocrText: it.text || '',
      ocrConf: (it.conf && it.conf.amount) || 0,
      hash: it.hash || '',
      ocrFields: it.fields || null,
      idem: 'batch:' + it.id
    });
    state.ocrFields = it.fields || null;
    $('#regTitle').textContent = '지출 확인';
    $('#regDelete').hidden = true;
    setSaveBusy(false);
    fillRegisterForm();
    $('#sheetRegister').hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeRegister() {
    $('#sheetRegister').hidden = true;
    document.body.style.overflow = '';
    state.reg = null;
    if (state.tab === 'home') renderHome();
    if (state.tab === 'list') renderList();
    if (state.tab === 'approval') renderBuckets();
  }

  function fillRegisterForm() {
    const r = state.reg;
    const item = ITEM_BY_ID[r.itemId];
    $('#regItemName').textContent = item ? item.name : '항목을 선택하세요';
    $('#regItemSub').textContent = item ? `${item.parent} → ${item.bucket}` : '';
    $('#regDate').value = r.date || todayISO();
    $('#regAmount').value = r.amount ? fmt(r.amount) : '';
    $('#regVendor').value = r.vendor || '';
    $('#regPayMethod').value = r.payMethod || '법인카드';
    $('#regMemo').value = r.memo || '';
    $('#regMemoCount').textContent = `${(r.memo || '').length}/500`;
    updateDateHuman();
    renderPhotos();
    renderOcrCard();
    applyFieldConfidence();
    $('#regDupWarn').hidden = true;
  }

  function updateDateHuman() {
    const v = $('#regDate').value;
    $('#regDateHuman').textContent = v ? dateHuman(v) : '';
  }

  function renderPhotos() {
    const r = state.reg;
    const host = $('#regPhotos');
    const tiles = r.photos.map((p, i) => `
      <div class="photo-tile" data-photo="${i}">
        <img src="${p.thumb || ''}" alt="영수증 ${i + 1}">
        ${i === 0 ? '<span class="photo-badge">대표</span>' : ''}
        <button class="photo-del" type="button" data-del-photo="${i}" aria-label="사진 삭제"><svg class="ic"><use href="#ic-close"/></svg></button>
      </div>`).join('');
    const add = r.photos.length < 5 ? `<button class="photo-add" type="button" id="photoAdd">
        <svg class="ic"><use href="#ic-plus"/></svg><span>사진 추가</span></button>` : '';
    host.innerHTML = tiles + add;
    $('#regPhotoCount').textContent = `(${r.photos.length}/5)`;
    const addBtn = $('#photoAdd');
    if (addBtn) addBtn.addEventListener('click', choosePhotoSource);
    host.querySelectorAll('[data-del-photo]').forEach(b => b.addEventListener('click', e => {
      e.stopPropagation();
      const i = Number(b.dataset.delPhoto);
      r.photos.splice(i, 1);
      if (i === 0) { r.hash = ''; if (r.photos[0]) computeHash(); }
      renderPhotos();
      renderOcrCard();
    }));
    host.querySelectorAll('[data-photo]').forEach(t => t.addEventListener('click', e => {
      if (e.target.closest('[data-del-photo]')) return;
      const p = r.photos[Number(t.dataset.photo)];
      if (p) showImage(p.thumb);
    }));
  }

  function choosePhotoSource() {
    dialog('영수증 사진', '<p>촬영하거나 사진첩에서 선택할 수 있습니다.</p>', [
      { label: '사진첩', kind: 'default', onClick: () => $('#regFileAlbum').click() },
      { label: '카메라', kind: 'primary', onClick: () => $('#regFileCamera').click() }
    ]);
  }

  async function addFiles(files, input) {
    if (!files || !files.length) return;
    const room = 5 - state.reg.photos.length;
    const list = Array.from(files).slice(0, room);
    for (const f of list) {
      const thumb = await Ocr.thumbnail(f, 420);
      state.reg.photos.push({ blob: f, thumb });
    }
    input.value = '';
    renderPhotos();
    renderOcrCard();
    if (state.reg.photos[0] && !state.reg.hash) computeHash();
    if (!state.reg.ocrText && !state.ocrBusy) runOcr(false);
    liveDuplicateCheck();
  }

  async function computeHash() {
    if (!state.reg.photos[0]) return;
    try { state.reg.hash = await Ocr.averageHash(state.reg.photos[0].blob); } catch (e) { state.reg.hash = ''; }
  }

  function renderOcrCard() {
    const r = state.reg;
    const card = $('#ocrCard');
    if (!r.photos.length) {
      card.hidden = true;
      card.dataset.state = 'idle';
      $('#ocrStatus').textContent = '대기 중';
      $('#ocrPreview').textContent = '';
      $('#ocrConf').textContent = '';
      return;
    }
    card.hidden = false;
    $('#ocrConf').textContent = r.ocrConf ? `신뢰도 ${Math.round(r.ocrConf)}%` : '';
    $('#ocrPreview').textContent = r.ocrText || '';
    $('#ocrPreview').hidden = true;
    if (!state.ocrBusy) {
      card.dataset.state = r.ocrText ? 'done' : 'idle';
      $('#ocrStatus').textContent = r.ocrText ? '인식 완료 — 자동 입력된 값을 확인하고 필요하면 고치세요.' : '대기 중';
    }
  }

  async function runOcr(force) {
    const r = state.reg;
    if (!r || !r.photos.length || state.ocrBusy) return;
    if (!force && r.ocrText && r.ocrFields) return;
    state.ocrBusy = true;
    const card = $('#ocrCard');
    card.dataset.state = 'running';
    const status = $('#ocrStatus');
    const bar = $('#ocrProgressBar');
    const hint = $('#ocrHint');
    bar.style.width = '0%';
    status.textContent = '엔진 준비 중…';
    if (hint) hint.textContent = '';
    try {
      const res = await Ocr.analyze(r.photos[0].blob, {
        maxPasses: 3,
        onProgress: m => {
          const p = typeof m.progress === 'number' ? m.progress : 0;
          if (m.stage === 'preprocess') {
            bar.style.width = '6%';
            status.textContent = `${m.pass}차 보정 · ${m.label || ''}`;
            return;
          }
          if (m.stage === 'ocr') {
            bar.style.width = Math.round(12 + p * 86) + '%';
            const names = {
              'loading tesseract core': '인식 엔진 불러오는 중',
              'initializing tesseract': '인식 엔진 초기화',
              'loading language traineddata': '한국어 데이터 불러오는 중',
              'initializing api': '준비 중',
              'recognizing text': '글자 인식 중'
            };
            const label = names[m.status] || m.status || '처리 중';
            status.textContent = `${m.pass || 1}차 · ${label}${p ? ' ' + Math.round(p * 100) + '%' : ''}`;
          }
        }
      });
      r.ocrText = res.text;
      r.ocrConf = Math.max.apply(null, res.passes.map(p => p.conf).concat([0]));
      r.ocrFields = res.fields;
      r.ocrEngine = 'v1.2';
      const filled = [];
      const f = res.fields;
      if (f.date.value && (!r.date || r.date === todayISO())) {
        r.date = f.date.value; $('#regDate').value = f.date.value; updateDateHuman(); filled.push('날짜');
      }
      if (f.amount.value && !r.amount) {
        r.amount = f.amount.value; $('#regAmount').value = fmt(f.amount.value); filled.push('금액');
      }
      if (f.vendor.value && !r.vendor) {
        r.vendor = f.vendor.value; $('#regVendor').value = f.vendor.value; filled.push('상호명');
      }
      if (!r.itemId && f.category.value) { setRegItem(f.category.value); filled.push('항목'); }
      const card4 = Ocr.findCard4(res.text);
      if (card4) {
        r.card4 = card4;
        if (!settings.card4 && Ocr.plausibleCard(card4)) {
          settings = Store.saveSettings({ card4 });
          fillSettingsInputs();
          fillApprovalDefaults();
          filled.push('카드 끝 4자리');
          toast(`영수증에서 카드 끝 4자리(${card4})를 인식해 기본값으로 저장했습니다.`, 3600);
        }
      }
      $('#ocrPreview').textContent = res.text;
      bar.style.width = '100%';
      const conf = Math.max.apply(null, res.passes.map(p => p.conf));
      const modeNames = res.passes.map(p => p.label).join(' → ');
      status.textContent = filled.length
        ? `인식 완료 — ${filled.join(' · ')} 자동 입력`
        : (f.amount.value || f.date.value ? '인식 완료 — 이미 입력된 값을 유지했습니다.' : '인식 완료 — 자동 입력할 값을 찾지 못했습니다. 직접 입력해 주세요.');
      if (hint) {
        const low = [];
        if (f.amount.conf < 65) low.push('금액');
        if (f.date.conf < 65) low.push('날짜');
        if (f.vendor.conf < 65) low.push('상호');
        if (f.category.conf < 65) low.push('항목');
        hint.textContent = `금액 ${f.amount.conf}% · 날짜 ${f.date.conf}% · 상호 ${f.vendor.conf}% · 분류 ${f.category.conf}%` +
          (low.length ? ` — ${low.join('·')} 확인 필요` : '') + (res.passes.length > 1 ? ` (${modeNames})` : '');
        if (res.learning && res.learning.applied && res.learning.applied.length) {
          hint.textContent += ` · 학습 적용: ${res.learning.applied.join('·')}`;
        }
      }
      applyFieldConfidence();
      liveDuplicateCheck();
      card.dataset.state = 'done';
    } catch (e) {
      console.error(e);
      card.dataset.state = 'error';
      status.textContent = '인식에 실패했습니다. 사진을 다시 찍거나 직접 입력해 주세요.';
    } finally {
      state.ocrBusy = false;
      const st = $('#stOcrState');
      if (st) st.textContent = Ocr.state === 'ready' ? '준비됨 (기기 내 처리)' : '대기';
    }
  }

  function markField(el, conf, label) {
    if (!el) return;
    const badge = el.querySelector('.fconf');
    const wrap = el.closest('.field') || el;
    wrap.classList.remove('low', 'bad');
    if (badge) { badge.hidden = true; badge.textContent = ''; }
    if (conf == null) return;
    if (conf < 65) {
      wrap.classList.add(conf < 45 ? 'bad' : 'low');
      if (badge) {
        badge.hidden = false;
        badge.textContent = conf < 45 ? `${label} 직접 확인` : `${label} 확인 필요`;
      }
    }
  }

  function applyFieldConfidence() {
    const f = state.ocrFields;
    markField($('#regAmount').closest('.field'), f ? f.amount.conf : null, '금액');
    markField($('#regDate').closest('.field'), f ? f.date.conf : null, '날짜');
    markField($('#regVendor').closest('.field'), f ? f.vendor.conf : null, '상호');
    markField($('#regItemBtn').closest('.field'), f ? f.category.conf : null, '항목');
  }

  function setRegItem(itemId) {
    const item = ITEM_BY_ID[itemId];
    if (!item) return;
    state.reg.itemId = item.id;
    state.reg.bucket = item.bucket;
    $('#regItemName').textContent = item.name;
    $('#regItemSub').textContent = `${item.parent} → ${item.bucket}`;
  }

  async function findDuplicate(r) {
    const rows = await Store.allReceipts();
    for (const o of rows) {
      if (o.id === r.id || o.status === 'draft') continue;
      const sameMoney = Number(o.amount) === Number(r.amount);
      const sameDate = o.date === r.date;
      const sameVendor = !!r.vendor && (o.vendor || '').trim() === String(r.vendor).trim();
      const hd = (r.hash && o.hash && r.hash.length === o.hash.length) ? Ocr.hashDistance(r.hash, o.hash) : 999;
      if (sameDate && sameMoney && sameVendor) return { row: o, reason: '같은 날짜·같은 금액·같은 상호' };
      if (sameDate && sameMoney) return { row: o, reason: '같은 날짜·같은 금액' };
      if (sameMoney && hd <= 14) return { row: o, reason: '같은 사진으로 보입니다' };
      if (sameDate && sameVendor && hd <= 14) return { row: o, reason: '같은 상호·같은 날짜, 사진도 비슷합니다' };
    }
    return null;
  }

  async function liveDuplicateCheck() {
    const r = state.reg;
    const box = $('#regDupWarn');
    if (!r || !r.amount) { box.hidden = true; return; }
    const dup = await findDuplicate(r);
    if (!dup) { box.hidden = true; return; }
    box.hidden = false;
    box.innerHTML = `<strong>중복일 수 있습니다</strong>${escapeHtml(dateShort(dup.row.date))} · ${escapeHtml(dup.row.vendor || '지출')} · ${won(dup.row.amount)} (${escapeHtml(dup.reason)})<br>같은 영수증을 두 번 등록하지 않았는지 확인하세요.`;
  }

  async function saveRegistration(status) {
    const r = state.reg;
    if (!r) return;
    if (state.savingReg) return;                       // 저장 중 연속 탭은 무시
    if (!r.itemId) return toast('지출 항목을 선택해 주세요.');
    if (!r.date) return toast('지출 날짜를 선택해 주세요.');
    if (status === 'saved' && !(Number(r.amount) > 0)) return toast('지출 금액을 입력해 주세요.');
    const dup = await findDuplicate(r);
    if (dup && status === 'saved') {
      dialog('중복 등록 확인', `<p>이미 등록된 지출과 같아 보입니다.</p>
        <p style="margin-top:8px"><strong>${escapeHtml(dateShort(dup.row.date))} · ${escapeHtml(dup.row.vendor || '지출')} · ${won(dup.row.amount)}</strong><br>${escapeHtml(dup.reason)}</p>
        <p style="margin-top:8px">그래도 등록할까요?</p>`, [
        { label: '취소', kind: 'default' },
        { label: '그래도 등록', kind: 'primary', onClick: () => persistRegistration(status) }
      ]);
      return;
    }
    await persistRegistration(status);
  }

  function setSaveBusy(on) {
    ['#regSave', '#regSaveDraft'].forEach(sel => {
      const b = $(sel);
      if (!b) return;
      b.disabled = !!on;
      if (!b.dataset.label) b.dataset.label = b.textContent;
      b.textContent = on && sel === '#regSave' ? '저장 중…' : b.dataset.label;
    });
  }

  function recordLearning(r, saved) {
    try {
      if (!window.CELearn || !saved) return;
      const f = r.ocrFields || {};
      window.CELearn.record({
        ocrVendor: (f.vendor && f.vendor.value) || '',
        vendor: saved.vendor,
        ocrItemId: (f.category && f.category.value) || '',
        itemId: saved.itemId,
        bucket: saved.bucket
      });
    } catch (e) { /* 학습은 보조 기능 */ }
  }

  function showQuotaHelp() {
    Store.storageEstimate().then(est => {
      const used = est && est.quota ? `사용 중 ${bytesText(est.usage)} / 한도 ${bytesText(est.quota)}` : '사용량을 읽지 못했습니다.';
      dialog('저장공간이 부족합니다', `<p>기기 저장공간이 가득 차 저장하지 못했습니다.</p>
        <p style="margin-top:8px"><strong>이미 저장된 지출과 영수증은 그대로 있습니다.</strong></p>
        <p style="margin-top:8px">${escapeHtml(used)}</p>
        <p style="margin-top:8px">정리 방법</p>
        <p>1. JSON 백업을 먼저 받아 두세요.<br>2. 지난 달 지출 중 사진이 많은 항목을 정리하세요.<br>3. 아이폰 설정 → Safari → 고급 → 웹사이트 데이터에서 다른 사이트 데이터를 정리하세요.</p>`, [
        { label: '닫기', kind: 'default' },
        { label: '백업 내보내기', kind: 'primary', onClick: backup }
      ]);
    });
  }

  async function persistRegistration(status) {
    if (state.savingReg) return;                       // 중복 저장 방지 (in-flight lock)
    const r = state.reg;
    if (!r) return;
    state.savingReg = true;
    setSaveBusy(true);
    try {
      const rec = {
        id: r.id || undefined,
        date: r.date,
        month: monthOf(r.date),
        itemId: r.itemId,
        bucket: r.bucket || (ITEM_BY_ID[r.itemId] || {}).bucket || '기타',
        vendor: r.vendor || '',
        amount: Number(r.amount) || 0,
        payMethod: r.payMethod || '법인카드',
        memo: r.memo || '',
        status: status,
        card4: r.card4 || '',
        ocrText: r.ocrText || '',
        ocrConf: r.ocrConf || 0,
        hash: r.hash || '',
        ocrFields: r.ocrFields || null,
        ocrEngine: r.ocrEngine || '',
        images: r.photos.map(p => p.blob),
        thumbs: r.photos.map(p => p.thumb),
        createdAt: r.createdAt || null,
        idem: r.idem || null
      };
      const res = await Store.putReceiptOnce(rec);
      const saved = res.record;
      recordLearning(r, saved);
      state.month = saved.month;
      Store.saveSettings({ lastMonth: saved.month });
      const batchTarget = state.batchTarget;
      state.batchTarget = null;
      closeRegister();
      toast(!res.created ? '이미 저장된 지출입니다.' : (status === 'draft' ? '임시 저장했습니다.' : '등록했습니다.'));
      if (batchTarget && window.CEBatch) window.CEBatch.markSaved(batchTarget.id, saved.id, status);
      if (state.tab === 'list') renderList(); else renderHome();
    } catch (e) {
      console.error(e);
      if (Store.isQuotaError(e)) showQuotaHelp();
      else toast('저장 실패: ' + e.message);
    } finally {
      state.savingReg = false;
      setSaveBusy(false);
    }
  }

  function deleteCurrent() {
    if (!state.reg || !state.reg.id) return;
    dialog('지출 삭제', '<p>이 지출을 삭제할까요? 삭제한 기록은 되돌릴 수 없습니다.</p>', [
      { label: '취소', kind: 'default' },
      { label: '삭제', kind: 'danger', onClick: async () => {
        await Store.deleteReceipt(state.reg.id);
        closeRegister();
        toast('삭제했습니다.');
        if (state.tab === 'list') renderList(); else renderHome();
      } }
    ]);
  }

  /* ================= 항목 선택 ================= */
  function bindPicker() {
    $('#pickerClose').addEventListener('click', () => { $('#sheetPicker').hidden = true; });
    $('#pickerSearchToggle').addEventListener('click', () => {
      const w = $('#pickerSearchWrap');
      w.hidden = !w.hidden;
      if (!w.hidden) $('#pickerSearch').focus();
    });
    $('#pickerSearch').addEventListener('input', e => { state.pickerQuery = e.target.value.trim(); renderPicker(); });
    $$('#pickerTabs .seg').forEach(btn => btn.addEventListener('click', () => {
      state.pickerTab = btn.dataset.tab;
      $$('#pickerTabs .seg').forEach(b => b.classList.toggle('on', b === btn));
      renderPicker();
    }));
  }

  function openPicker() {
    state.pickerQuery = '';
    $('#pickerSearch').value = '';
    $('#pickerSearchWrap').hidden = true;
    $('#sheetPicker').hidden = false;
    renderPicker();
  }

  function pickerRow(item, fav) {
    const on = (settings.favorites || []).indexOf(item.id) >= 0;
    return `<div class="picker-item" data-pick="${item.id}">
      <div class="pi-main">
        <div class="pi-name">${escapeHtml(item.name)}</div>
        <div class="pi-sub">${escapeHtml(item.parent)}</div>
      </div>
      <span class="pi-map ${item.bucket}">→ ${item.bucket}</span>
      <button class="star-btn ${on ? 'on' : ''}" type="button" data-star="${item.id}" aria-label="즐겨찾기">
        <svg class="ic"><use href="#ic-star${on ? '-fill' : ''}"/></svg>
      </button>
    </div>`;
  }

  function renderPicker() {
    const q = state.pickerQuery.toLowerCase();
    const inTab = ITEMS.filter(i => i.tab === state.pickerTab);
    const match = i => !q || i.name.toLowerCase().indexOf(q) >= 0 || i.parent.toLowerCase().indexOf(q) >= 0 || i.bucket.toLowerCase().indexOf(q) >= 0 || i.keywords.some(k => k.indexOf(q) >= 0);
    const favs = (settings.favorites || []).map(id => ITEM_BY_ID[id]).filter(i => i && match(i));
    const list = inTab.filter(match);
    $('#pickerFavWrap').hidden = !favs.length;
    $('#pickerFav').innerHTML = favs.map(i => pickerRow(i, true)).join('');
    $('#pickerListTitle').textContent = q ? `검색 결과 (${list.length})` : (state.pickerTab === 'vehicle' ? '차량 정비 항목' : '전체 항목');
    $('#pickerList').innerHTML = list.length ? list.map(i => pickerRow(i, false)).join('') : '<div class="empty">검색 결과가 없습니다</div>';
    $$('#sheetPicker [data-pick]').forEach(row => row.addEventListener('click', () => {
      setRegItem(row.dataset.pick);
      $('#sheetPicker').hidden = true;
    }));
    $$('#sheetPicker [data-star]').forEach(btn => btn.addEventListener('click', e => {
      e.stopPropagation();
      const id = btn.dataset.star;
      const favs2 = (settings.favorites || []).slice();
      const i = favs2.indexOf(id);
      if (i >= 0) favs2.splice(i, 1); else favs2.push(id);
      settings = Store.saveSettings({ favorites: favs2 });
      renderPicker();
    }));
  }

  /* ================= 품의서 ================= */
  function buildDeptSelect(sel) {
    const opts = Store.DEPTS.map(d => `<option value="${d}">${d}</option>`).join('') + '<option value="__custom">직접 입력</option>';
    sel.innerHTML = opts;
  }
  function applyDeptSelect(sel, value) {
    if (!value) { sel.value = Store.DEPTS[0]; return; }
    if (Store.DEPTS.indexOf(value) >= 0) sel.value = value;
    else { sel.value = '__custom'; }
  }
  function buildMonthOptions(sel, cur) {
    const opts = [];
    for (let i = -24; i <= 2; i++) {
      const ym = addMonths(cur, i);
      opts.push(`<option value="${ym}">${monthLabel(ym)}</option>`);
    }
    sel.innerHTML = opts.join('');
    sel.value = cur;
  }

  function fillApprovalDefaults() {
    $('#apAuthor').value = settings.author || '';
    $('#apCard4').value = settings.card4 || '';
    $('#apApproval').value = settings.approval || '';
    if (!state.apDateTouched) $('#apWriteDate').value = todayISO();
    const ym = state.apMonth || monthOf(todayISO());
    if (!$('#apInvoiceDate').value) $('#apInvoiceDate').value = '';
    if (!$('#apExpenseDate').value) $('#apExpenseDate').value = lastDayISO(ym);
  }

  function bindApproval() {
    $('#apMonth').addEventListener('change', e => {
      state.apMonth = e.target.value;
      if (!$('#apExpenseDate').dataset.touched) $('#apExpenseDate').value = lastDayISO(state.apMonth);
      renderBuckets();
    });
    $('#apAuthor').addEventListener('change', e => { settings = Store.saveSettings({ author: e.target.value.trim() }); });
    $('#apDept').addEventListener('change', e => {
      const v = e.target.value;
      settings = Store.saveSettings({ dept: v });
      $('#apDeptCustomWrap').hidden = v !== '__custom';
      if (v === '__custom') $('#apDeptCustom').focus();
    });
    $('#apDeptCustom').addEventListener('change', e => { settings = Store.saveSettings({ deptCustom: e.target.value.trim() }); });
    $('#apWriteDate').addEventListener('change', e => { state.apDateTouched = !!e.target.value; });
    $('#apCard4').addEventListener('input', e => {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4);
      settings = Store.saveSettings({ card4: e.target.value });
    });
    $('#apApproval').addEventListener('change', e => { settings = Store.saveSettings({ approval: e.target.value.trim() }); });
    $('#apInvoiceDate').addEventListener('change', e => { e.target.dataset.touched = '1'; updateApprovalHumans(); });
    $('#apExpenseDate').addEventListener('change', e => { e.target.dataset.touched = '1'; updateApprovalHumans(); });
    $('#btnGenerate').addEventListener('click', openOutput);

    $$('#apFormat .seg').forEach(btn => btn.addEventListener('click', () => {
      state.outDetail = btn.dataset.fmt === 'detail';
      $$('#apFormat .seg').forEach(b => b.classList.toggle('on', b === btn));
      if (state.outDetail && !state.outChecklistTouched) {
        state.outChecklist = true;
        $('#apChecklist').checked = true;
      }
      renderLinesPreview();
      updatePagePlan();
    }));
    $('#apChecklist').addEventListener('change', e => {
      state.outChecklist = !!e.target.checked;
      state.outChecklistTouched = true;
      updatePagePlan();
    });
  }

  function updateApprovalHumans() {
    const d = v => (v ? dateHuman(v) : '');
    $('#apWriteDateHuman').textContent = d($('#apWriteDate').value);
    $('#apInvoiceDateHuman').textContent = d($('#apInvoiceDate').value);
    $('#apExpenseDateHuman').textContent = d($('#apExpenseDate').value);
  }

  async function enterApproval() {
    state.apMonth = state.apMonth || monthOf(todayISO());
    $('#apMonth').value = state.apMonth;
    fillApprovalDefaults();
    applyDeptSelect($('#apDept'), settings.dept);
    $('#apDeptCustomWrap').hidden = settings.dept !== '__custom';
    $('#apDeptCustom').value = settings.deptCustom || '';
    $('#headerSub').textContent = monthLabel(state.apMonth) + ' 기준';
    updateApprovalHumans();
    renderBuckets();
  }

  async function autoTotals(ym) {
    const rows = await Store.monthReceipts(ym, false);
    return { totals: Store.totals(rows), count: rows.length };
  }

  async function renderBuckets() {
    const ym = state.apMonth;
    const auto = await autoTotals(ym);
    const ov = Store.monthOverride(ym);
    $('#apReceiptCount').textContent = `${auto.count}건 자동 합산`;
    const host = $('#apBuckets');
    host.innerHTML = BUCKETS.map(b => {
      const autoVal = auto.totals[b] || 0;
      const manual = ov.amounts[b] != null && ov.amounts[b] !== '';
      const value = manual ? Number(ov.amounts[b]) : autoVal;
      return `<div class="bucket">
        <div class="bucket-head">
          <span class="bucket-name">${b}</span>
          <span class="bucket-sum">영수증 ${fmt(autoVal)}원</span>
        </div>
        <div class="bucket-row">
          <input type="text" inputmode="numeric" data-amt="${b}" value="${fmt(value)}" aria-label="${b} 금액">
          <span class="bucket-unit">원</span>
        </div>
        ${manual ? `<div class="manual">수동 입력 · 자동 합산 ${fmt(autoVal)}원 <button type="button" data-revert="${b}">자동값으로</button></div>` : ''}
        <div class="bucket-row bucket-note">
          <input type="text" data-note="${b}" maxlength="40" placeholder="${b} 비고 (선택)" value="${escapeHtml(ov.notes[b] || '')}">
        </div>
      </div>`;
    }).join('');

    host.querySelectorAll('[data-amt]').forEach(inp => {
      inp.addEventListener('input', () => {
        const digits = inp.value.replace(/[^\d]/g, '').slice(0, 12);
        inp.value = digits ? fmt(digits) : '';
        Store.setMonthOverride(ym, { amounts: { [inp.dataset.amt]: digits === '' ? null : Number(digits) } });
        updateTotalLine();
        const row = inp.closest('.bucket');
        const nm = row.querySelector('.bucket-name').textContent;
        const autoVal = auto.totals[nm] || 0;
        const manual = digits !== '' && Number(digits) !== autoVal;
        let note = row.querySelector('.manual');
        if (manual && !note) {
          note = document.createElement('div');
          note.className = 'manual';
          note.innerHTML = `수동 입력 · 자동 합산 ${fmt(autoVal)}원 <button type="button" data-revert="${nm}">자동값으로</button>`;
          row.querySelector('.bucket-row').after(note);
          bindRevert(note);
        } else if (!manual && note) {
          note.remove();
        }
      });
      inp.addEventListener('blur', () => { if (inp.value !== '') Store.setMonthOverride(ym, { amounts: { [inp.dataset.amt]: Number(inp.value.replace(/[^\d]/g, '')) } }); });
    });
    host.querySelectorAll('[data-note]').forEach(inp => {
      inp.addEventListener('input', () => {
        Store.setMonthOverride(ym, { notes: { [inp.dataset.note]: inp.value } });
      });
    });
    host.querySelectorAll('[data-revert]').forEach(btn => bindRevert(btn));
    updateTotalLine();
    renderLinesPreview();
    updatePagePlan();
  }

  async function currentLines() {
    const rows = await Store.monthReceipts(state.apMonth, false);
    const lines = window.CE.numberedLines(rows);
    state.apLines = lines;
    return lines;
  }

  async function renderLinesPreview() {
    const host = $('#apLines');
    if (!host) return;
    const lines = await currentLines();
    if (!lines.length) {
      host.innerHTML = '<p class="hint">이 달에 등록된 영수증이 없습니다. 지출을 먼저 등록해 주세요.</p>';
      return;
    }
    const total = lines.reduce((s, l) => s + l.amount, 0);
    if (!state.outDetail) {
      const head = lines.slice(0, 4).map(l => '#' + l.no).join(' · ');
      host.innerHTML = `<p class="hint">정리 순번은 지출일 순서입니다: ${head}${lines.length > 4 ? ' …' : ''} (${lines.length}건 · ${won(total)})<br>영수증별 세부 내역이 필요하면 위에서 <strong>영수증별 세부</strong>를 고르세요.</p>`;
      return;
    }
    host.innerHTML = `<div class="ap-lines-head"><span>${lines.length}건</span><span>${won(total)}</span></div>` +
      lines.map(l => `<div class="ap-line">
        <span class="no">#${l.no}</span>
        <span class="dt">${escapeHtml(dateShort(l.date))}</span>
        <span class="nm">${escapeHtml(l.vendor || '지출')}</span>
        <span class="bk tag ${escapeHtml(l.bucket)}">${escapeHtml(l.bucket)}</span>
        <span class="amt">${won(l.amount)}</span>
      </div>`).join('');
  }

  async function updatePagePlan() {
    const el = $('#apPagePlan');
    if (!el) return;
    const lines = state.apLines.length ? state.apLines : await currentLines();
    const plan = Xlsx.pagePlan({ detail: state.outDetail, checklist: state.outChecklist, lines });
    el.textContent = `총 ${plan.total}쪽`;
    const hint = $('#apPageHint');
    if (hint) {
      const parts = [];
      if (state.outDetail) parts.push(`품의서 ${plan.pages}쪽(쪽당 ${plan.perPage}행)`);
      else parts.push('품의서 1쪽(분류 요약)');
      if (plan.checklist) parts.push('영수증 정리표 1쪽');
      hint.textContent = parts.join(' + ') + (state.outDetail && plan.pages > 1 ? ' · 입력 행을 넘는 항목은 자동으로 다음 쪽에 이어집니다.' : '');
    }
  }

  function bindRevert(el) {
    const btn = el.matches && el.matches('[data-revert]') ? el : el.querySelector('[data-revert]');
    if (!btn) return;
    btn.addEventListener('click', () => {
      const name = btn.dataset.revert;
      if (!name) return;
      Store.setMonthOverride(state.apMonth, { amounts: { [name]: null } });
      renderBuckets();
    });
  }

  function currentAmounts() {
    const ym = state.apMonth;
    const ov = Store.monthOverride(ym);
    const out = {};
    BUCKETS.forEach(b => {
      const inp = document.querySelector(`[data-amt="${b}"]`);
      if (inp) out[b] = Number(inp.value.replace(/[^\d]/g, '') || 0);
      else out[b] = ov.amounts[b] != null ? Number(ov.amounts[b]) : 0;
    });
    return out;
  }

  function updateTotalLine() {
    const a = currentAmounts();
    const total = BUCKETS.reduce((s, b) => s + (a[b] || 0), 0);
    $('#apTotal').textContent = fmt(total);
  }

  /* ================= 출력 ================= */
  function defaultNote(lines, bucket) {
    const nums = (lines || []).filter(l => (l.bucket || '기타') === bucket).map(l => '#' + l.no);
    if (!nums.length) return '';
    return '영수증 ' + nums.slice(0, 6).join('·') + (nums.length > 6 ? ' 외 ' + (nums.length - 6) + '장' : '') + ` (${nums.length}장)`;
  }

  function buildForm() {
    const ym = state.apMonth;
    const amounts = currentAmounts();
    const ov = Store.monthOverride(ym);
    const lines = state.apLines || [];
    const notes = {
      '식대': ov.notes['식대'] || defaultNote(lines, '식대'),
      '유류대': ov.notes['유류대'] || defaultNote(lines, '유류대'),
      '기타': ov.notes['기타'] || defaultNote(lines, '기타')
    };
    return {
      ym: ym,
      author: $('#apAuthor').value.trim() || settings.author || '',
      dept: $('#apDept').value === '__custom' ? $('#apDeptCustom').value.trim() : $('#apDept').value,
      writeDate: $('#apWriteDate').value || todayISO(),
      card4: $('#apCard4').value.trim(),
      approval: $('#apApproval').value.trim(),
      invoiceDate: $('#apInvoiceDate').value || '',
      expenseDate: $('#apExpenseDate').value || '',
      amounts: amounts,
      notes: notes,
      total: BUCKETS.reduce((s, b) => s + (amounts[b] || 0), 0),
      receiptCount: 0,
      detail: !!state.outDetail,
      checklist: !!state.outChecklist,
      lines: lines
    };
  }

  async function openOutput() {
    if (!state.apDateTouched) $('#apWriteDate').value = todayISO();
    await currentLines();
    const form = buildForm();
    const auto = await autoTotals(state.apMonth);
    form.receiptCount = auto.count;
    const warnings = [];
    if (!form.author) warnings.push('작성자가 비어 있습니다.');
    if (!form.dept) warnings.push('작성부서가 비어 있습니다.');
    if (!form.card4) warnings.push('법인카드 끝 4자리가 비어 있습니다. 설정에서 등록하면 자동으로 채워집니다.');
    if (!form.total) warnings.push('금액 합계가 0원입니다. 지출을 등록했는지 확인하세요.');
    if (auto.count === 0) warnings.push('이 달에 등록된 영수증이 없습니다.');
    if (form.detail && form.lines.length > Xlsx.PER_PAGE) {
      const pages = window.CE.chunk(form.lines, Xlsx.PER_PAGE).length;
      warnings.push(`세부 항목이 ${form.lines.length}건이라 품의서를 ${pages}쪽으로 나누어 만듭니다(쪽당 ${Xlsx.PER_PAGE}행).`);
    }
    state.outputForm = form;
    const box = $('#outWarnings');
    box.hidden = !warnings.length;
    box.innerHTML = warnings.length ? `<strong>확인해 주세요</strong>${warnings.map(w => '· ' + escapeHtml(w)).join('<br>')}` : '';
    const plan = Xlsx.pagePlan(form);
    $('#outFileName').textContent = `파일명: ${Xlsx.fileName(form)} · 총 ${plan.total}쪽` +
      (plan.pages > 1 ? ` (품의서 ${plan.pages}쪽 + ${plan.checklist ? '정리표 1쪽' : '정리표 없음'})` : (plan.checklist ? ' (품의서 1쪽 + 정리표 1쪽)' : ''));
    $('#sheetOutput').hidden = false;
    renderPreview();
  }

  function renderPreview() {
    if (!state.outputForm) return;
    const host = $('#printHost');
    Print.render(host, state.outputForm);
  }

  function bindOutput() {
    $('#outClose').addEventListener('click', () => { $('#sheetOutput').hidden = true; });
    $('#btnDownloadXlsx').addEventListener('click', async () => {
      const btn = $('#btnDownloadXlsx');
      btn.disabled = true;
      try {
        const blob = await Xlsx.buildXlsx(state.outputForm);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = Xlsx.fileName(state.outputForm);
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
        toast('엑셀 파일을 만들었습니다.');
      } catch (e) {
        console.error(e);
        toast('엑셀 생성에 실패했습니다: ' + e.message);
      } finally {
        btn.disabled = false;
      }
    });
    $('#btnPrint').addEventListener('click', () => Print.print(state.outputForm));
    $('#btnPrintWindow').addEventListener('click', () => {
      const url = Print.makePrintUrl(state.outputForm);
      const w = window.open(url, '_blank');
      if (!w) toast('팝업이 차단되었습니다. Safari에서 새 탭으로 열어 주세요.');
    });
  }

  /* ================= 설정 ================= */
  function fillSettingsInputs() {
    $('#stAuthor').value = settings.author || '';
    $('#stCard4').value = settings.card4 || '';
    $('#stApproval').value = settings.approval || '';
    applyDeptSelect($('#stDept'), settings.dept);
    $('#stDeptCustomWrap').hidden = settings.dept !== '__custom';
    $('#stDeptCustom').value = settings.deptCustom || '';
    $('#stPinToggle').checked = !!settings.pinEnabled;
    $('#pinManage').hidden = !settings.pinEnabled;
    $('#stVersion').textContent = (window.CE && window.CE.VERSION) || '1.2.0';
  }

  function bindSettings() {
    $('#stAuthor').addEventListener('change', e => {
      settings = Store.saveSettings({ author: e.target.value.trim() });
      $('#apAuthor').value = settings.author;
      toast('작성자를 저장했습니다.');
    });
    $('#stDept').addEventListener('change', e => {
      settings = Store.saveSettings({ dept: e.target.value });
      $('#stDeptCustomWrap').hidden = e.target.value !== '__custom';
      applyDeptSelect($('#apDept'), settings.dept);
      if (e.target.value === '__custom') $('#stDeptCustom').focus();
    });
    $('#stDeptCustom').addEventListener('change', e => {
      settings = Store.saveSettings({ deptCustom: e.target.value.trim() });
    });
    $('#stCard4').addEventListener('input', e => {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4);
      settings = Store.saveSettings({ card4: e.target.value });
      $('#apCard4').value = e.target.value;
    });
    $('#stApproval').addEventListener('change', e => {
      settings = Store.saveSettings({ approval: e.target.value.trim() });
      $('#apApproval').value = settings.approval;
    });
    $('#stPinToggle').addEventListener('change', e => {
      if (e.target.checked) {
        askPin('set');
      } else {
        settings = Store.saveSettings({ pinEnabled: false, pin: null });
        $('#pinManage').hidden = true;
        toast('PIN 잠금을 해제했습니다.');
      }
    });
    $('#btnChangePin').addEventListener('click', () => askPin('set'));
    $('#btnBackup').addEventListener('click', backup);
    $('#btnRestore').addEventListener('click', () => $('#fileRestore').click());
    $('#fileRestore').addEventListener('change', restore);
    $('#btnWipe').addEventListener('click', wipe);
    $('#btnLearnReset').addEventListener('click', () => {
      if (!window.CELearn) return;
      dialog('학습 기록 지우기', '<p>이 기기에 쌓인 상호·분류 학습 기록을 모두 지웁니다.</p><p style="margin-top:8px">지출 내역과 설정은 그대로 남습니다.</p>', [
        { label: '취소', kind: 'default' },
        { label: '모두 지우기', kind: 'danger', onClick: () => { window.CELearn.reset(); renderLearning(); toast('학습 기록을 지웠습니다.'); } }
      ]);
    });
  }

  function renderLearning() {
    const host = $('#stLearnList');
    const countEl = $('#stLearnCount');
    if (!host) return;
    const list = (window.CELearn && window.CELearn.list()) || [];
    if (countEl) countEl.textContent = `${list.length}개`;
    if (!list.length) {
      host.innerHTML = '<div class="empty small"><strong>아직 학습된 기록이 없습니다</strong>영수증 인식 결과의 상호나 분류를 고쳐 저장하면 여기에 쌓입니다.</div>';
      return;
    }
    host.innerHTML = list.map(e => {
      const item = ITEM_BY_ID[e.itemId];
      const when = String(e.updatedAt || '').slice(0, 10);
      return `<div class="learn-item" data-learn="${escapeHtml(e.id)}">
        <div class="li-main">
          <div class="li-top"><span class="li-vendor">${escapeHtml(e.vendor || e.ocrVendor || '상호')}</span>
            <span class="li-count">${e.count || 1}회</span></div>
          <div class="li-sub">${e.ocrVendor && e.ocrVendor !== e.vendor ? `원본 “${escapeHtml(e.ocrVendor)}” → ` : ''}${item ? escapeHtml(item.name) + ' · ' + escapeHtml(e.bucket || item.bucket) : '분류 없음'} · ${escapeHtml(when)}</div>
        </div>
        <button class="icon-btn" type="button" data-learn-del="${escapeHtml(e.id)}" aria-label="학습 기록 삭제"><svg class="ic"><use href="#ic-close"/></svg></button>
      </div>`;
    }).join('');
    host.querySelectorAll('[data-learn-del]').forEach(b => b.addEventListener('click', () => {
      window.CELearn.remove(b.dataset.learnDel);
      renderLearning();
      toast('기록을 지웠습니다.');
    }));
  }

  async function renderSettings() {
    fillSettingsInputs();
    renderLearning();
    const est = await Store.storageEstimate();
    $('#stStorage').textContent = est ? `${bytesText(est.usage)} 사용` : '알 수 없음';
  }

  async function backup() {
    try {
      const blob = await Store.exportBackup();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      const d = new Date();
      a.download = `정산품의서_백업_${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
      toast('백업 파일을 저장했습니다.');
    } catch (e) {
      toast('백업 실패: ' + e.message);
    }
  }

  function restore(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      dialog('백업 불러오기', '<p>기존 기록에 추가할까요, 아니면 모두 지우고 백업 내용으로 바꿀까요?</p>', [
        { label: '취소', kind: 'default' },
        { label: '추가', kind: 'default', onClick: async () => { await doRestore(reader.result, 'append'); } },
        { label: '모두 바꾸기', kind: 'primary', onClick: async () => { await doRestore(reader.result, 'replace'); } }
      ]);
    };
    reader.readAsText(file);
  }

  async function doRestore(text, mode) {
    try {
      const n = await Store.importBackup(text, mode);
      settings = Store.loadSettings();
      fillSettingsInputs();
      fillApprovalDefaults();
      renderLearning();
      const learned = n && n.learning ? ` (학습 ${n.learning}개)` : '';
      toast(`${n.receipts || n}건을 불러왔습니다.${learned}`);
      if (state.tab === 'list') renderList(); else if (state.tab === 'home') renderHome();
    } catch (err) {
      toast('불러오기 실패: ' + err.message);
    }
  }

  function wipe() {
    dialog('모든 데이터 삭제', '<p>등록한 지출·영수증 사진·설정이 모두 삭제됩니다. 되돌릴 수 없습니다.</p><p style="margin-top:8px">먼저 JSON 백업을 받아 두는 것을 권합니다.</p>', [
      { label: '취소', kind: 'default' },
      { label: '모두 삭제', kind: 'danger', onClick: async () => {
        await Store.clearAll();
        await Store.qClear();
        if (window.CELearn) window.CELearn.reset();
        settings = Store.resetSettings();
        fillSettingsInputs();
        fillApprovalDefaults();
        renderLearning();
        toast('삭제했습니다.');
        renderSettings();
      } }
    ]);
  }

  /* ================= PIN 잠금 ================= */
  async function sha256(text) {
    const buf = new TextEncoder().encode(text);
    const dig = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(dig)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function showLock() {
    state.lockOk = false;
    state.pinBuffer = '';
    $('#lockScreen').querySelector('h1').textContent = '정산품의서 잠금';
    $('#lockScreen').hidden = false;
    $('#app').hidden = true;
    renderPinPad();
    renderPinDots();
  }

  function renderPinDots() {
    $('#pinDots').innerHTML = [0, 1, 2, 3].map(i => `<i class="${i < state.pinBuffer.length ? 'on' : ''}"></i>`).join('');
  }

  function renderPinPad() {
    const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'];
    $('#pinPad').innerHTML = keys.map(k => k === ''
      ? '<span class="pin-key blank"></span>'
      : `<button class="pin-key" type="button" data-key="${k}">${k}</button>`).join('');
    $$('#pinPad [data-key]').forEach(b => b.addEventListener('click', () => onPinKey(b.dataset.key)));
  }

  async function onPinKey(key) {
    if (key === '⌫') {
      state.pinBuffer = state.pinBuffer.slice(0, -1);
    } else if (state.pinBuffer.length < 4) {
      state.pinBuffer += key;
    }
    $('#pinError').hidden = true;
    renderPinDots();
    if (state.pinBuffer.length !== 4) return;
    const pin = state.pinBuffer;
    state.pinBuffer = '';
    if (state.pinMode === 'set') {
      if (!state.pinFirst) {
        state.pinFirst = pin;
        $('#pinTitleHint') && ($('#pinTitleHint').textContent = '한 번 더 입력하세요');
        setTimeout(() => { renderPinDots(); }, 160);
        return;
      }
      if (state.pinFirst !== pin) {
        state.pinFirst = '';
        $('#pinError').hidden = false;
        renderPinDots();
        return;
      }
      const hash = await sha256('ce:' + pin);
      settings = Store.saveSettings({ pin: hash, pinEnabled: true });
      state.pinFirst = '';
      state.pinMode = 'unlock';
      $('#stPinToggle').checked = true;
      $('#pinManage').hidden = false;
      $('#lockScreen').hidden = true;
      toast('PIN 잠금을 설정했습니다.');
      renderPinDots();
      return;
    }
    const hash = await sha256('ce:' + pin);
    if (hash === settings.pin) {
      state.lockOk = true;
      setTimeout(revealApp, 150);
    } else {
      $('#pinError').hidden = false;
      renderPinDots();
      if (navigator.vibrate) navigator.vibrate(60);
    }
  }

  function askPin(mode) {
    state.pinMode = mode;
    state.pinFirst = '';
    state.pinBuffer = '';
    $('#lockScreen').hidden = false;
    $('#lockScreen').querySelector('h1').textContent = mode === 'set' ? 'PIN 설정' : '잠금 해제';
    $('#pinError').hidden = true;
    renderPinPad();
    renderPinDots();
    const back = () => { if (mode === 'set') { state.pinMode = 'unlock'; $('#lockScreen').hidden = true; $('#stPinToggle').checked = !!settings.pinEnabled; } };
    if (!$('#pinCancel')) {
      const b = document.createElement('button');
      b.id = 'pinCancel';
      b.className = 'btn small';
      b.type = 'button';
      b.textContent = '취소';
      b.style.marginTop = '14px';
      b.addEventListener('click', back);
      $('.lock-inner').appendChild(b);
    }
    $('#pinCancel').onclick = back;
  }

  /* ================= 공용 UI ================= */
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { t.hidden = true; }, ms || 2400);
  }

  function bindDialog() {
    $('#dialogBackdrop').addEventListener('click', e => {
      if (e.target === $('#dialogBackdrop')) closeDialog();
    });
  }
  function dialog(title, bodyHtml, actions) {
    $('#dlgTitle').textContent = title;
    $('#dlgBody').innerHTML = bodyHtml;
    const host = $('#dlgActions');
    host.innerHTML = '';
    (actions || [{ label: '확인', kind: 'primary' }]).forEach(a => {
      const b = document.createElement('button');
      b.className = 'btn ' + (a.kind === 'primary' ? 'primary' : a.kind === 'danger' ? 'danger' : '');
      b.type = 'button';
      b.textContent = a.label;
      b.addEventListener('click', async () => {
        closeDialog();
        if (a.onClick) await a.onClick();
      });
      host.appendChild(b);
    });
    $('#dialogBackdrop').hidden = false;
  }
  function closeDialog() { $('#dialogBackdrop').hidden = true; }

  function showImage(src) {
    dialog('영수증 사진', `<img src="${src}" style="width:100%;border-radius:10px" alt="영수증">`, [{ label: '닫기', kind: 'primary' }]);
  }

  function updateOfflineState() {
    const el = $('#stOffline');
    if (!el) return;
    el.textContent = navigator.onLine ? (navigator.serviceWorker && navigator.serviceWorker.controller ? '오프라인 사용 가능' : '온라인 (캐시 준비 중)') : '오프라인';
  }

  /* ================= service worker ================= */
  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('./sw.js', { scope: './' }).then(reg => {
      reg.addEventListener('updatefound', () => { /* 새 버전은 다음 실행 때 반영 */ });
      updateOfflineState();
    }).catch(e => console.warn('SW 등록 실패', e));
    navigator.serviceWorker.addEventListener('controllerchange', updateOfflineState);
  }

  /* 시작 */
  document.addEventListener('DOMContentLoaded', init);
  if (document.readyState !== 'loading') init();

  // 테스트/디버그용
  window.__CE_APP = {
    state, get settings() { return settings; }, openRegister, openBatchRegister, switchTab, renderBuckets, buildForm,
    toast, dialog, closeDialog, setRegItem, findDuplicate, applyFieldConfidence,
    renderLinesPreview, updatePagePlan, currentLines, checkBatchResume, persistRegistration
  };
})();
