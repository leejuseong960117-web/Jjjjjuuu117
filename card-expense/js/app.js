/* 정산품의서 v1.0 — 화면 로직 */
(function () {
  'use strict';
  const {
    BUCKETS, ITEMS, ITEM_BY_ID, bucketOf, fmt, won, todayISO, monthOf, addMonths, monthLabel, monthLongLabel,
    lastDayISO, ddayText, isDueSoon, dateHuman, dateShort, uid, escapeHtml, bytesText
  } = window.CE;
  const Store = window.CEStore;
  const Ocr = window.CEOcr;
  const Xlsx = window.CEXlsx;
  const Print = window.CEPrint;
  const Sync = window.CESync;

  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));

  const state = {
    month: null,
    tab: 'home',
    filter: 'all',
    query: '',
    homeFilter: 'all',
    homeQuery: '',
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
    apLines: [],
    csMonth: null,
    csEditing: null,
    csOutForm: null,
    csClaim: null,
    csClaimTouched: false,
    csPickYm: null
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
    bindHome();
    bindList();
    bindRegister();
    bindPhotoView();
    bindPicker();
    bindApproval();
    bindAllowance();
    bindSettings();
    bindSync();
    bindOutput();
    bindDialog();
    const resumeBtn = $('#btnResumeBatch');
    if (resumeBtn) resumeBtn.addEventListener('click', () => { if (window.CEBatch) window.CEBatch.resume(); });

    buildDeptSelect($('#apDept'));
    buildDeptSelect($('#stDept'));
    buildMonthOptions($('#apMonth'), cur);

    fillSettingsInputs();
    syncDeptUI('ap');
    fillApprovalDefaults();
    /* v2.1.9: 지난 임시 인쇄 데이터(ce_print_*) 중 24시간 지난 것·오래된 것을 정리 */
    if (Print && Print.cleanupPrintStore) { try { Print.cleanupPrintStore(); } catch (e) { /* noop */ } }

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
    // v2.1: 동기화 중 충돌·보관 대장 무효화를 화면에 알린다
    if (Sync && Sync.on) {
      Sync.on((type, data) => {
        if (type === 'stale' && data && data.length) {
          toast(`${data.join(', ')} 보관 대장이 무효화되었습니다. 재보관이 필요합니다.`, 4200);
        }
      });
    }
    // v2.0: 로그인해 둔 기기면 앱을 열 때·온라인 복귀 시 자동으로 한 번 맞춘다
    window.addEventListener('online', () => autoSync('online'));
    setTimeout(() => autoSync('boot'), 1200);
    window.addEventListener('resize', () => {
      if (!document.getElementById('sheetOutput').hidden) renderPreview();
    });
    const hdr = $('#appHeader');
    const onScroll = () => {
      if (!hdr) return;
      const y = window.scrollY || document.documentElement.scrollTop || 0;
      hdr.classList.toggle('scrolled', y > 6);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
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
    $('#fab').addEventListener('click', () => { if (state.tab === 'allowance') openCsSheet(); else openRegister(); });
    $('#btnQuickBatch').addEventListener('click', () => window.CEBatch && window.CEBatch.open());
    const bn = $('#btnBackupNow');
    if (bn) bn.addEventListener('click', backup);
    const bl = $('#btnBackupLater');
    if (bl) bl.addEventListener('click', () => {
      settings = Store.saveSettings({ backupNoticeSnooze: new Date(Date.now() + 7 * 86400000).toISOString() });
      updateBackupNotice();
    });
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
    const titles = { home: 'WorkMate', list: '지출 내역', allowance: 'CS수당', approval: '정산품의서', settings: '설정' };
    $('#headerTitle').textContent = titles[tab] || 'WorkMate';
    $('#headerSub').textContent = tab === 'approval' ? monthLabel(state.apMonth) + ' 기준'
      : (tab === 'allowance' ? '지방 출장 1박당 10,000원'
      : (tab === 'home' ? '법인카드 정산 · CS수당' : (tab === 'settings' ? '이 기기에만 저장됩니다' : '')));
    $('#fab').style.display = tab === 'settings' ? 'none' : 'flex';
    if (tab === 'home') renderHome();
    if (tab === 'list') { syncListClear(); renderList(); }
    if (tab === 'allowance') { renderAllowance(); }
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
    $('#homeSukbak').textContent = fmt(t['숙박비']);
    $('#homeGita').textContent = fmt(t['기타']);
    const dl = $('#homeDeadline');
    dl.textContent = ddayText(ym);
    dl.parentElement.classList.toggle('due', isDueSoon(ym));
    $('#setupBanner').hidden = !!settings.card4;
    updateBackupNotice();

    const active = homeSearchActive();
    const matched = homeSearchRows(rows);
    const shown = active ? matched : rows.slice(0, 3);
    hydrateThumbs(shown);
    const title = $('#homeListTitle');
    if (title) title.textContent = active ? '지출 내역' : '최근 지출';
    renderHomeSummary(active, matched);
    const host = $('#homeRecent');
    if (!shown.length) {
      if (active) {
        host.innerHTML = '<div class="empty"><strong>일치하는 지출 내역이 없어요</strong><span class="empty-sub">다른 날짜·금액·상호로 다시 검색해 보세요.</span><button class="btn small" type="button" id="homeEmptyReset">필터 초기화</button></div>';
        const eb = $('#homeEmptyReset');
        if (eb) eb.addEventListener('click', resetHomeSearch);
      } else {
        host.innerHTML = '<div class="empty"><strong>아직 등록된 지출이 없습니다</strong>영수증을 찍어 지출을 등록하면<br>품의서 금액이 자동으로 채워집니다.</div>';
      }
    } else {
      host.innerHTML = shown.map(r => itemHtml(r)).join('');
      host.querySelectorAll('[data-open-id]').forEach(el => el.addEventListener('click', () => openRegister(el.dataset.openId)));
    }
    checkBatchResume();
  }

  /* v2.2.1: 홈 지출 검색 · 분류 필터 */
  function homeSearchActive() {
    return !!(state.homeQuery || (state.homeFilter && state.homeFilter !== 'all'));
  }

  function homeSearchRows(rows) {
    if (!window.CESearch) return rows || [];
    return window.CESearch.filterRows(rows || [], state.homeQuery, state.homeFilter);
  }

  function renderHomeSummary(active, rows) {
    const box = $('#homeSummary');
    if (!box) return;
    if (!active) { box.hidden = true; box.innerHTML = ''; return; }
    const sum = window.CESearch ? window.CESearch.summary(rows) : { count: rows.length, total: 0 };
    box.hidden = false;
    box.innerHTML = '<span>검색 결과 <strong>' + sum.count + '</strong>건 · <strong>' + won(sum.total) + '</strong></span>'
      + '<button class="reset-link" type="button" id="homeSearchReset">초기화</button>';
    const b = $('#homeSearchReset');
    if (b) b.addEventListener('click', resetHomeSearch);
  }

  function resetHomeSearch() {
    state.homeQuery = '';
    state.homeFilter = 'all';
    const inp = $('#homeSearch');
    if (inp) inp.value = '';
    const clr = $('#homeSearchClear');
    if (clr) clr.hidden = true;
    $$('#homeFilter .seg').forEach(b => b.classList.toggle('on', b.dataset.filter === 'all'));
    renderHome();
  }

  function bindHome() {
    const input = $('#homeSearch');
    const clear = $('#homeSearchClear');
    if (!input || !clear) return;
    let t = null;
    const syncClear = () => { clear.hidden = !input.value.length; };
    const apply = () => { state.homeQuery = input.value.trim(); renderHome(); };
    input.addEventListener('input', () => {
      syncClear();
      clearTimeout(t);
      t = setTimeout(apply, 170);
    });
    input.addEventListener('search', () => { syncClear(); clearTimeout(t); apply(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(t); apply(); input.blur(); }
      if (e.key === 'Escape') { input.value = ''; syncClear(); clearTimeout(t); apply(); }
    });
    clear.addEventListener('click', () => {
      input.value = '';
      state.homeQuery = '';
      syncClear();
      clearTimeout(t);
      input.focus();
      renderHome();
    });
    $$('#homeFilter .seg').forEach(btn => btn.addEventListener('click', () => {
      state.homeFilter = btn.dataset.filter;
      $$('#homeFilter .seg').forEach(b => b.classList.toggle('on', b === btn));
      renderHome();
    }));
    const all = $('#homeAllLink');
    if (all) all.addEventListener('click', () => {
      // 홈에서 찾은 조건을 지출 탭 검색으로 그대로 넘긴다
      if (homeSearchActive()) {
        state.query = state.homeQuery;
        state.filter = state.homeFilter;
        const li = $('#listSearch');
        if (li) li.value = state.homeQuery;
        $$('#listFilter .seg').forEach(b => b.classList.toggle('on', b.dataset.filter === state.filter));
      }
      switchTab('list');
    });
  }

  /** 마지막 백업 안내 — 미백업(지출 보유) 또는 14일 경과 시 조용히 한 줄만 알린다 */
  const DAY = 86400000;
  async function updateBackupNotice() {
    const b = $('#backupBanner');
    if (!b || !Store.countReceipts) return;
    let n = 0;
    try { n = await Store.countReceipts(); } catch (e) { n = 0; }
    const now = Date.now();
    const last = settings.lastBackupAt ? Date.parse(settings.lastBackupAt) : 0;
    const snooze = settings.backupNoticeSnooze ? Date.parse(settings.backupNoticeSnooze) : 0;
    let show = false, title = '', sub = '';
    if (n > 0 && now > snooze) {
      if (!last) {
        show = true;
        title = '아직 백업을 받지 않았습니다';
        sub = '지출 ' + n + '건이 이 기기에만 있습니다. 기기를 바꾸기 전에 받아 두세요.';
      } else {
        const days = Math.floor((now - last) / DAY);
        if (days >= 14) {
          show = true;
          title = '마지막 백업에서 ' + days + '일 지났습니다';
          sub = '새로 등록한 지출이 백업 파일에 들어 있지 않습니다.';
        }
      }
    }
    b.hidden = !show;
    if (show) {
      const t = $('#backupBannerTitle'), s2 = $('#backupBannerSub');
      if (t) t.textContent = title;
      if (s2) s2.textContent = sub;
    }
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

  let thumbBusy = {};
  /* 목록·홈에 보이는 기록 중 사진/썸네일이 비어 있는 것을 채운다(동기화로 받은 기록) */
  function hydrateThumbs(rows) {
    if (!Sync || !Sync.signedIn || !Sync.signedIn()) return;
    const need = (rows || []).filter(r => r.status !== 'draft' && (r.photoPaths || []).length
      && !(r.thumbs || []).filter(Boolean).length);
    need.slice(0, 8).forEach(r => {
      if (thumbBusy[r.id]) return;
      thumbBusy[r.id] = 1;
      Sync.hydrate(Object.assign({}, r)).then(rec => {
        const src = rec && rec.thumbs && rec.thumbs[0];
        if (!src) return;
        document.querySelectorAll('.item[data-open-id="' + r.id + '"] .item-thumb').forEach(el => {
          el.innerHTML = '<img src="' + src + '" alt="">';
        });
      }).catch(() => {}).then(() => { delete thumbBusy[r.id]; });
    });
  }

  function itemHtml(r) {
    const item = ITEM_BY_ID[r.itemId];
    const name = r.vendor || (item ? item.name : '지출');
    const sub = [dateShort(r.date), item ? item.name : '', r.memo ? r.memo : ''].filter(Boolean).join(' · ');
    const thumb = (r.thumbs && r.thumbs[0])
      ? `<img src="${r.thumbs[0]}" alt="">`
      : `<svg class="ic" width="24" height="24"><use href="#ic-photo"/></svg>`;
    const tags = `<span class="tag ${r.status === 'draft' ? 'draft' : bucketOf(r)}">${r.status === 'draft' ? '임시' : bucketOf(r)}</span>`;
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
    const input = $('#listSearch');
    const clear = $('#listSearchClear');
    let t = null;
    const apply = () => { state.query = input.value.trim(); renderList(); };
    input.addEventListener('input', e => {
      syncListClear();
      clearTimeout(t);
      t = setTimeout(apply, 170);
    });
    input.addEventListener('search', () => { syncListClear(); clearTimeout(t); apply(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(t); apply(); input.blur(); }
      if (e.key === 'Escape') { input.value = ''; syncListClear(); clearTimeout(t); apply(); }
    });
    if (clear) clear.addEventListener('click', () => {
      // v2.2.1: × 한 번에 지우고 목록을 전체로 되돌린다
      input.value = '';
      state.query = '';
      syncListClear();
      clearTimeout(t);
      input.focus();
      renderList();
    });
  }

  function syncListClear() {
    const inp = $('#listSearch');
    const clr = $('#listSearchClear');
    if (inp && clr) clr.hidden = !inp.value.length;
  }

  async function renderList() {
    const ym = state.month;
    $('#listMonthLabel').textContent = monthLabel(ym);
    const all = await Store.monthReceipts(ym, true);
    let rows = all;
    if (state.filter === 'draft') rows = rows.filter(r => r.status === 'draft');
    else if (state.filter !== 'all') rows = rows.filter(r => r.status !== 'draft' && bucketOf(r) === state.filter);
    if (state.query) {
      // v2.2.1: 홈과 같은 스마트 검색(날짜·금액 형식 무시, 상호·메모·승인번호·분류)
      if (window.CESearch) rows = rows.filter(r => window.CESearch.matchRow(r, state.query));
      else {
        const q = state.query.toLowerCase();
        rows = rows.filter(r => [r.vendor, r.memo, bucketOf(r), (ITEM_BY_ID[r.itemId] || {}).name, String(r.amount)].some(v => v && String(v).toLowerCase().indexOf(q) >= 0));
      }
    }
    const saved = rows.filter(r => r.status !== 'draft');
    const t = Store.totals(saved);
    // v2.2.3: 분류 칩을 골랐을 때 어느 분류의 건수·합계인지 바로 보이게 적는다
    const filterName = state.filter === 'draft' ? '임시 저장' : (state.filter === 'all' ? '' : state.filter);
    $('#listSummary').innerHTML = `<span>${filterName ? escapeHtml(filterName) + ' ' : ''}${saved.length}건</span><span>합계 <strong>${won(t.all)}</strong></span>`;
    const host = $('#receiptList');
    if (!rows.length) {
      host.innerHTML = '<div class="empty"><strong>표시할 지출이 없습니다</strong>오른쪽 아래 + 버튼으로 지출을 등록하세요.</div>';
    } else {
      host.innerHTML = rows.map(r => itemHtml(r)).join('');
      host.querySelectorAll('[data-open-id]').forEach(el => el.addEventListener('click', () => openRegister(el.dataset.openId)));
      hydrateThumbs(rows);
    }
  }

  /* ================= 지출 등록 ================= */
  function newReg() {
    return {
      id: null, itemId: null, date: todayISO(), photos: [], vendor: '', amount: 0,
      payMethod: '법인카드', memo: '', status: 'saved', card4: '', ocrText: '', ocrConf: 0,
      hash: '', bucket: '기타', createdAt: null, ocrFields: null, ocrEngine: '', idem: null,
      approvalNo: '', learnConflict: null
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
    // v2.2.3: 오늘·어제 원탭 (버튼은 date 입력칸 바깥의 독립 버튼이라 iOS 달력이 열리지 않는다)
    const dateQuick = $('#regDateQuick');
    if (dateQuick) {
      dateQuick.querySelectorAll('[data-date-quick]').forEach(b => b.addEventListener('click', e => {
        e.preventDefault();
        const iso = b.dataset.dateQuick === 'yesterday' ? todayISO(new Date(Date.now() - 86400000)) : todayISO();
        state.reg.date = iso;
        $('#regDate').value = iso;
        updateDateHuman();
        liveDuplicateCheck();
      }));
    }
    $('#regAmount').addEventListener('input', e => {
      const digits = e.target.value.replace(/[^\d]/g, '').slice(0, 12);
      state.reg.amount = Number(digits || 0);
      e.target.value = digits ? fmt(digits) : '';
      liveDuplicateCheck();
    });
    $('#regVendor').addEventListener('input', e => { state.reg.vendor = e.target.value; syncVendorQuick(); });
    // v2.2.3: 상호명 원탭 퀵 버튼 (상호명 + 지출 항목을 함께 채운다)
    const vendorQuick = $('#regVendorQuick');
    if (vendorQuick) {
      vendorQuick.querySelectorAll('[data-vendor-quick]').forEach(b => b.addEventListener('click', e => {
        e.preventDefault();
        applyVendorQuick(b.dataset.vendorQuick, b.dataset.item);
      }));
    }
    $('#regApprovalNo').addEventListener('input', e => {
      e.target.value = e.target.value.replace(/[^\d]/g, '').slice(0, 12);
      state.reg.approvalNo = e.target.value;
      liveDuplicateCheck();
    });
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
      state.reg.approvalNo = rec.approvalNo || '';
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
    // 다른 기기에서 올린 사진이면 이 기기로 내려받아 붙인다(사진만 있고 썸네일이 없는 기록도 포함)
    const needHydrate = id && state.reg && Sync && (state.reg.photoPaths || []).length &&
      (!state.reg.photos.length || !state.reg.photos.some(p => p.thumb));
    if (needHydrate) {
      Sync.hydrate(Object.assign({}, state.reg)).then(rec => {
        if (!rec || !rec.images || !rec.images.length) return;
        state.reg.photos = rec.images.map((blob, i) => ({ blob, thumb: (rec.thumbs || [])[i] || '' }));
        renderPhotos();
        if (!state.reg.photos.some(p => p.thumb)) return;
        toast('다른 기기에서 올린 영수증 사진을 내려받았습니다.');
      });
    }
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
      approvalNo: (it.f && it.f.approvalNo) || (it.fields && it.fields.approvalNo && it.fields.approvalNo.value) || '',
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
    $('#regApprovalNo').value = r.approvalNo || '';
    $('#regPayMethod').value = r.payMethod || '법인카드';
    $('#regMemo').value = r.memo || '';
    $('#regMemoCount').textContent = `${(r.memo || '').length}/500`;
    updateDateHuman();
    renderPhotos();
    renderOcrCard();
    applyFieldConfidence();
    syncVendorQuick();
    $('#regDupWarn').hidden = true;
    renderLearnInfo(r.ocrFields && r.ocrFields.learning ? r.ocrFields.learning : (r.learnConflict || null));
  }

  function updateDateHuman() {
    const v = $('#regDate').value;
    $('#regDateHuman').textContent = v ? dateHuman(v) : '';
    syncDateQuick();
  }

  /* v2.2.3: 날짜 오늘·어제 칩 활성 표시 */
  function syncDateQuick() {
    const host = $('#regDateQuick');
    if (!host) return;
    const cur = $('#regDate') ? $('#regDate').value : '';
    const today = todayISO();
    const yesterday = todayISO(new Date(Date.now() - 86400000));
    host.querySelectorAll('[data-date-quick]').forEach(b => {
      const target = b.dataset.dateQuick === 'yesterday' ? yesterday : today;
      const on = !!cur && cur === target;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  /* v2.2.3: 상호명 원탭 — 상호명을 채우고 지출 항목도 같이 고른다 */
  function applyVendorQuick(label, itemId) {
    if (!state.reg || !label) return;
    state.reg.vendor = label;
    $('#regVendor').value = label;
    if (itemId && ITEM_BY_ID[itemId]) setRegItem(itemId);
    syncVendorQuick();
    liveDuplicateCheck();
  }

  function syncVendorQuick() {
    const host = $('#regVendorQuick');
    if (!host) return;
    const cur = String((state.reg && state.reg.vendor) || '').trim();
    host.querySelectorAll('[data-vendor-quick]').forEach(b => {
      const on = b.dataset.vendorQuick === cur;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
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
      openPhotoView(Number(t.dataset.photo));
    }));
  }

  /* ================= v2.1.7: 영수증 사진 보기 · 자르기/회전 ================= */
  let photoView = { idx: -1, url: '' };

  function bindPhotoView() {
    const closeBtn = $('#photoViewClose');
    if (closeBtn) closeBtn.addEventListener('click', closePhotoView);
    const cropBtn = $('#photoViewCrop');
    if (cropBtn) cropBtn.addEventListener('click', editPhotoInView);
    const saveBtn = $('#photoViewSave');
    if (saveBtn) saveBtn.addEventListener('click', shareCurrentPhoto);
  }

  function openPhotoView(i) {
    const r = state.reg;
    const p = r && r.photos[i];
    if (!p) return;
    if (photoView.url) { try { URL.revokeObjectURL(photoView.url); } catch (e) { /* noop */ } photoView.url = ''; }
    let src = p.thumb || '';
    if (p.blob) { photoView.url = URL.createObjectURL(p.blob); src = photoView.url; }
    photoView.idx = i;
    const img = $('#photoViewImg');
    img.src = src;
    img.alt = '영수증 사진 ' + (i + 1);
    $('#photoViewTitle').textContent = i === 0 ? '대표 영수증 사진' : '영수증 사진 ' + (i + 1);
    const cropBtn = $('#photoViewCrop');
    cropBtn.disabled = !p.blob;
    if (!p.blob) cropBtn.title = '이 기기에 원본 사진이 없어 편집할 수 없습니다.';
    else cropBtn.removeAttribute('title');
    const saveBtn = $('#photoViewSave');
    if (saveBtn) {
      saveBtn.disabled = !(p.blob || p.thumb || src);
      saveBtn.removeAttribute('aria-busy');
    }
    $('#photoViewModal').hidden = false;
  }

  function closePhotoView() {
    const m = $('#photoViewModal');
    if (m) m.hidden = true;
    const img = $('#photoViewImg');
    if (img) img.removeAttribute('src');
    if (photoView.url) { try { URL.revokeObjectURL(photoView.url); } catch (e) { /* noop */ } photoView.url = ''; }
    photoView.idx = -1;
  }

  // 확대 모달에서 「자르기 / 회전」 → 편집기로 기존 사진을 다시 잘라 저장한다
  async function editPhotoInView() {
    const r = state.reg;
    const idx = photoView.idx;
    const p = r && r.photos[idx];
    if (!p || !p.blob || !window.CECrop) return;
    const res = await window.CECrop.open(p.blob, { title: '자르기 · 회전' });
    if (!res || res.action === 'cancel') return;
    if (state.reg !== r) return;
    r.photos[idx] = { blob: res.blob, thumb: res.thumb };
    renderPhotos();
    renderOcrCard();
    closePhotoView();
    toast(res.action === 'crop' ? '사진을 잘랐습니다.' : '원본 사진 그대로 적용했습니다.');
    if (idx === 0) {
      // 대표 사진이 바뀌었으니 사진 해시를 다시 만들고 OCR을 다시 돌린다
      r.hash = '';
      await computeHash();
      liveDuplicateCheck();
      if (!state.ocrBusy) runOcr(true);
    } else {
      liveDuplicateCheck();
    }
  }

  /* ================= v2.2.2: 영수증 사진 개별 이미지 저장 / 공유 ================= */
  // 확대 모달에서 보고 있는 사진 1장을 이미지 파일로 만들어 iOS 공유 시트(사진첩 저장·카톡·메일)로
  // 넘기거나, 공유를 지원하지 않는 환경(PC 등)에서는 <a download> 로 바로 내려받는다.
  const PHOTO_MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png' };
  let photoShareBusy = false;

  // dataURL → Blob (thumb 폴백). 잘못된 문자열이면 null
  function dataUrlToBlob(url) {
    const m = /^data:([^,]*),(.*)$/.exec(String(url || ''));
    if (!m) return null;
    const meta = m[1] || '';
    const body = m[2] || '';
    const mime = (meta.split(';')[0] || '').trim() || 'image/jpeg';
    try {
      if (/;base64/i.test(meta)) {
        const bin = atob(body.replace(/\s+/g, ''));
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i) & 0xFF;
        return new Blob([u8], { type: mime });
      }
      const txt = decodeURIComponent(body);
      const u8 = new Uint8Array(txt.length);
      for (let i = 0; i < txt.length; i++) u8[i] = txt.charCodeAt(i) & 0xFF;
      return new Blob([u8], { type: mime });
    } catch (e) { return null; }
  }

  // 파일 앞자리 바이트로 실제 그림 형식을 읽는다(blob.type 이 비어 있거나 틀려도 바로잡음)
  async function sniffImageType(blob) {
    try {
      const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
      if (head.length >= 3 && head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) return 'image/jpeg';
      if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47) return 'image/png';
    } catch (e) { /* noop */ }
    return '';
  }

  // JPEG/PNG 가 아닌 형식(WebP·HEIC 등)은 캔버스로 JPEG 로 다시 만든다
  async function canvasToJpeg(blob) {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((res, rej) => {
        const im = new Image();
        im.onload = () => res(im);
        im.onerror = () => rej(new Error('이미지를 열지 못했습니다'));
        im.src = url;
      });
      const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      if (!w || !h) throw new Error('이미지 크기를 읽지 못했습니다');
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const cx = c.getContext('2d');
      cx.fillStyle = '#fff'; cx.fillRect(0, 0, w, h);
      cx.drawImage(img, 0, 0, w, h);
      const out = await new Promise(res => c.toBlob(b => res(b), 'image/jpeg', 0.92));
      try { c.width = 0; c.height = 0; } catch (e) { /* noop */ }
      if (!out) throw new Error('이미지를 변환하지 못했습니다');
      return out;
    } finally {
      try { URL.revokeObjectURL(url); } catch (e) { /* noop */ }
    }
  }

  // { blob, type } — 실제 바이트 기준 형식
  async function shareableImage(blob) {
    const sniffed = await sniffImageType(blob);
    if (sniffed) return { blob: blob, type: sniffed };
    const declared = String((blob && blob.type) || '').toLowerCase();
    if (PHOTO_MIME_EXT[declared]) return { blob: blob, type: declared };
    return { blob: await canvasToJpeg(blob), type: 'image/jpeg' };
  }

  // 지금 보고 있는 사진의 원본(편집본) Blob. 이 기기에 원본이 없으면 썸네일/화면 이미지로 대체한다.
  async function currentPhotoBlob(p) {
    if (p && p.blob && p.blob.size) return p.blob;
    if (p && p.thumb && /^data:/i.test(p.thumb)) return dataUrlToBlob(p.thumb);
    const img = $('#photoViewImg');
    const src = (img && img.getAttribute('src')) || '';
    if (!src) return null;
    if (/^data:/i.test(src)) return dataUrlToBlob(src);
    try {
      const res = await fetch(src);
      if (res && res.ok) return await res.blob();
    } catch (e) { /* noop */ }
    return null;
  }

  // 파일 이름에 쓸 수 없는 문자를 지우고 길이를 줄인다
  function fileSafePart(text, max) {
    return String(text || '')
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/[\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max || 20)
      .trim();
  }

  // 영수증_YYYYMMDD_상호.jpg (사진이 여러 장이면 _2, _3 …)
  function photoShareName(reg, idx, type) {
    const raw = String((reg && reg.date) || todayISO());
    const ymd = raw.replace(/[^0-9]/g, '').slice(0, 8) || todayISO().replace(/[^0-9]/g, '');
    const vendor = fileSafePart(reg && reg.vendor, 20);
    const n = (Number(idx) || 0) + 1;
    const ext = PHOTO_MIME_EXT[type] || 'jpg';
    return '영수증_' + ymd + (vendor ? '_' + vendor : '') + (n > 1 ? '_' + n : '') + '.' + ext;
  }

  function canShareImageFile(file) {
    try {
      if (typeof File !== 'function') return false;
      if (!navigator || typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false;
      return !!navigator.canShare({ files: [file] });
    } catch (e) { return false; }
  }

  function isShareCancel(err) {
    if (!err) return false;
    return err.name === 'AbortError' || /abort|cancel/i.test(String(err.name || '') + ' ' + String(err.message || ''));
  }

  async function shareCurrentPhoto() {
    if (photoShareBusy) return;
    const reg = state.reg;
    const idx = photoView.idx;
    const p = reg && reg.photos && reg.photos[idx];
    if (!p) return;
    const btn = $('#photoViewSave');
    photoShareBusy = true;
    if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
    try {
      // iOS 는 누른 순간의 사용자 제스처 안에서 공유를 불러야 한다.
      // 형식이 이미 분명한(캔버스·원본이 jpeg/png 로 밝힌) 사진은 기다리지 않고 바로 File 을 만든다.
      let blob = null, type = '';
      const declared = String((p && p.blob && p.blob.type) || '').toLowerCase();
      if (p && p.blob && p.blob.size && PHOTO_MIME_EXT[declared]) {
        blob = p.blob; type = declared;
      } else {
        const raw = await currentPhotoBlob(p);
        if (!raw || !raw.size) throw new Error('이미지를 읽지 못했습니다');
        const ready = await shareableImage(raw);
        blob = ready.blob; type = ready.type;
      }
      const name = photoShareName(reg, idx, type);
      const file = new File([blob], name, { type: type, lastModified: Date.now() });
      if (canShareImageFile(file)) {
        try {
          await navigator.share({ files: [file], title: name });
          return;
        } catch (e) {
          if (isShareCancel(e)) return;   // 사용자가 공유 시트를 그냥 닫은 경우 — 조용히 끝낸다
          // 공유가 막히면(권한·제스처 만료 등) 아래 다운로드로 대체
        }
      }
      downloadBlob(file, name);
      toast('영수증 사진을 저장했습니다.');
    } catch (e) {
      console.error('[CE] photo share', e);
      toast('사진을 저장하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      photoShareBusy = false;
      if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); }
    }
  }

  function choosePhotoSource() {
    dialog('영수증 사진', '<p>촬영하거나 사진첩에서 선택할 수 있습니다.</p>', [
      { label: '사진첩', kind: 'default', onClick: () => $('#regFileAlbum').click() },
      { label: '카메라', kind: 'primary', onClick: () => $('#regFileCamera').click() }
    ]);
  }

  async function addFiles(files, input) {
    if (!files || !files.length || !state.reg) return;
    const room = 5 - state.reg.photos.length;
    const list = Array.from(files).slice(0, room);
    if (input) input.value = '';
    if (!list.length) return;
    // v2.1.7: 단건 등록/수정에서는 고른 사진을 바로 자르기·회전 편집기로 연다.
    //   여러 장을 고르면 고른 순서대로 한 장씩 편집한다. 「취소」를 누르면 그 사진부터는 넣지 않고 멈춘다.
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      let photo = null;
      if (window.CECrop) {
        const res = await window.CECrop.open(f, { total: list.length, index: i });
        if (!res || res.action === 'cancel') break;
        photo = { blob: res.blob, thumb: res.thumb };
      } else {
        photo = { blob: f, thumb: await Ocr.thumbnail(f, 420) };
      }
      state.reg.photos.push(photo);
      renderPhotos();
      renderOcrCard();
      if (state.reg.photos.length === 1) {
        // 대표 사진이면 바로 해시·중복 확인, OCR 자동 실행(다음 장을 편집하는 동안에도 OCR은 이어서 돈다)
        state.reg.hash = '';
        computeHash();
        liveDuplicateCheck();
        if (!state.reg.ocrText && !state.ocrBusy) runOcr(false);
      }
    }
    renderPhotos();
    renderOcrCard();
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
      r.ocrEngine = 'v1.3';
      r.learnConflict = res.learning ? res.learning.conflict : null;
      const filled = [];
      const f = res.fields;
      if (f.date.value && (!r.date || r.date === todayISO())) {
        r.date = f.date.value; $('#regDate').value = f.date.value; updateDateHuman(); filled.push('날짜');
      }
      if (f.amount.value && !r.amount) {
        r.amount = f.amount.value; $('#regAmount').value = fmt(f.amount.value); filled.push('금액');
      }
      // v2.2.3: 상호명은 OCR 자동 입력을 쓰지 않는다(영수증 상호 표기가 자주 틀려 사용자가 직접 입력).
      //   입력칸은 그대로 두고, 이미 직접 적어 둔 상호명도 건드리지 않는다.
      if (f.approvalNo && f.approvalNo.value && !r.approvalNo) {
        r.approvalNo = f.approvalNo.value; $('#regApprovalNo').value = f.approvalNo.value; filled.push('승인번호');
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
        if (f.category.conf < 65) low.push('항목');
        hint.textContent = `금액 ${f.amount.conf}% · 날짜 ${f.date.conf}% · 분류 ${f.category.conf}%` +
          (low.length ? ` — ${low.join('·')} 확인 필요` : '') + (res.passes.length > 1 ? ` (${modeNames})` : '');
        if (res.learning && res.learning.applied && res.learning.applied.length) {
          hint.textContent += ` · 학습 적용: ${res.learning.applied.join('·')}`;
        }
      }
      applyFieldConfidence();
      renderLearnInfo(res.learning);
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
    // v2.2.3: 상호명은 자동 인식하지 않으므로 신뢰도 배지·확인 표시를 붙이지 않고,
    //   이전 버전에서 붙었을 수 있는 표시도 함께 지운다.
    markField($('#regVendor').closest('.field'), null, '상호');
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

  async function duplicateCandidates(r) {
    if (!r || !(Number(r.amount) > 0) || !window.CEDup) return [];
    try {
      return await window.CEDup.findCandidates({
        id: r.id, date: r.date, amount: r.amount, vendor: r.vendor,
        approvalNo: r.approvalNo || ((r.ocrFields && r.ocrFields.approvalNo) ? r.ocrFields.approvalNo.value : ''),
        hash: r.hash
      }, { excludeId: r.id, includeQueue: true, limit: 3 });
    } catch (e) { return []; }
  }

  function candidateLines(cands) {
    return cands.map(c => `<div style="margin-top:6px;padding:8px 10px;border-radius:9px;background:#FFF6E5;border:1px solid #FFE0A3;font-size:13.5px;line-height:1.45">
      <strong>${escapeHtml(CEDup.summary(c))}</strong><br>${escapeHtml(c.reasons.join(' · '))}</div>`).join('');
  }

  async function liveDuplicateCheck() {
    const r = state.reg;
    const box = $('#regDupWarn');
    if (!r || !r.amount) { box.hidden = true; return; }
    const cands = await duplicateCandidates(r);
    if (!cands.length) { box.hidden = true; return; }
    box.hidden = false;
    box.innerHTML = `<strong>중복 후보 ${cands.length}건</strong>${candidateLines(cands)}
      <div style="margin-top:6px;font-size:12.5px">같은 영수증을 두 번 등록하려는 것이 아닌지 확인하세요. 별도 결제 건이면 그대로 등록할 수 있습니다.</div>`;
  }

  async function saveRegistration(status) {
    const r = state.reg;
    if (!r) return;
    if (state.savingReg) return;                       // 저장 중 연속 탭은 무시
    if (!r.itemId) return toast('지출 항목을 선택해 주세요.');
    if (!r.date) return toast('지출 날짜를 선택해 주세요.');
    if (status === 'saved' && !(Number(r.amount) > 0)) return toast('지출 금액을 입력해 주세요.');
    const cands = await duplicateCandidates(r);
    if (cands.length && status === 'saved') {
      dialog('중복 등록 확인', `<p>이미 등록된 지출과 같아 보입니다.</p>${candidateLines(cands)}
        <p style="margin-top:8px">정상적인 별도 결제 건이면 <strong>그래도 등록</strong>을 눌러 주세요.</p>`, [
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
        approvalNo: r.approvalNo || '',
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
      if (Sync && Sync.signedIn()) setTimeout(() => autoSync('save'), 400);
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
        if (Sync && Sync.signedIn()) setTimeout(() => autoSync('delete'), 300);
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
  /* v2.3.4: 부서 선택 UI(9개 목록 + 직접 입력)를 한 곳에서 맞춘다.
     목록에 없는 예전 저장값(예: '서비스팀')은 값을 바꾸지 않고, select는 '직접 입력'을 가리키며
     그 값이 입력간에 그대로 보인다(설정·품의서 화면 공통). */
  function syncDeptUI(prefix) {
    const sel = $('#' + prefix + 'Dept');
    if (!sel) return;
    const wrap = $('#' + prefix + 'DeptCustomWrap');
    const inp = $('#' + prefix + 'DeptCustom');
    applyDeptSelect(sel, settings.dept);
    const legacy = (settings.dept && settings.dept !== '__custom' && Store.DEPTS.indexOf(settings.dept) < 0) ? settings.dept : '';
    if (wrap) wrap.hidden = sel.value !== '__custom';
    if (inp) inp.value = settings.deptCustom || legacy;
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
    if (!$('#apInvoiceDate').value) $('#apInvoiceDate').value = '';
    /* v2.3.2: 지출일은 처음에 빈칸이고, 사용자가 직접 넣은 날짜가 있을 때만 그대로 둔다 */
  }

  function bindApproval() {
    $('#apMonth').addEventListener('change', e => {
      state.apMonth = e.target.value;
      /* v2.3.2: 달을 바꿔도 지출일은 건드리지 않는다(직접 넣은 값 유지, 처음엔 빈칸) */
      renderBuckets();
    });
    $('#apAuthor').addEventListener('input', e => { settings = Store.saveSettings({ author: e.target.value.trim() }); $('#stAuthor').value = settings.author; });
    $('#apAuthor').addEventListener('change', e => { e.target.value = e.target.value.trim(); settings = Store.saveSettings({ author: e.target.value }); $('#stAuthor').value = settings.author; });
    $('#apDept').addEventListener('change', e => {
      const v = e.target.value;
      settings = Store.saveSettings({ dept: v });
      syncDeptUI('ap');
      syncDeptUI('st');
      if (v === '__custom') $('#apDeptCustom').focus();
    });
    $('#apDeptCustom').addEventListener('input', e => {
      settings = Store.saveSettings({ deptCustom: e.target.value.trim() });
    });
    $('#apDeptCustom').addEventListener('change', e => {
      settings = Store.saveSettings({ deptCustom: e.target.value.trim() });
      syncDeptUI('ap');
      syncDeptUI('st');
    });
    $('#apWriteDate').addEventListener('change', e => { state.apDateTouched = !!e.target.value; });
    $('#apCard4').addEventListener('input', e => {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4);
      settings = Store.saveSettings({ card4: e.target.value });
      $('#stCard4').value = e.target.value;
    });
    $('#apApproval').addEventListener('input', e => { settings = Store.saveSettings({ approval: e.target.value.trim() }); $('#stApproval').value = settings.approval; });
    $('#apApproval').addEventListener('change', e => { e.target.value = e.target.value.trim(); settings = Store.saveSettings({ approval: e.target.value }); $('#stApproval').value = settings.approval; });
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
    syncDeptUI('ap');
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
      if (plan.checklist) parts.push(`영수증 정리표 ${plan.checklist}쪽`);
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
  /* v2.1.3: 비고는 사용자가 직접 적은 내용만 넣는다.
     (예전에는 '영수증 #1·#4 외 3장 (7장)'을 자동으로 채워 칸을 넘치게 했다) */
  function noteText(ov, bucket) {
    const v = ov.notes && ov.notes[bucket];
    return v == null ? '' : String(v).trim();
  }

  function buildForm() {
    const ym = state.apMonth;
    const amounts = currentAmounts();
    const ov = Store.monthOverride(ym);
    const lines = state.apLines || [];
    const notes = {
      '식대': noteText(ov, '식대'),
      '유류대': noteText(ov, '유류대'),
      '숙박비': noteText(ov, '숙박비'),
      '기타': noteText(ov, '기타')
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
      lines: lines,
      /* v2.2.4: 내 도장 — 인쇄·PDF·엑셀이 같은 값으로 두 곳에 찍는다 */
      stamp: settings.stamp || '',
      stampW: Number(settings.stampW) || 0,
      stampH: Number(settings.stampH) || 0,
      stampOn: !!settings.stampOn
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
    const iosStandalone = !!(window.CEPdf && CEPdf.isIosStandalone());
    if ($('#outIosHint')) $('#outIosHint').hidden = !iosStandalone;
    if ($('#outPdfHint')) $('#outPdfHint').hidden = iosStandalone;
    const box = $('#outWarnings');
    box.hidden = !warnings.length;
    box.innerHTML = warnings.length ? `<strong>확인해 주세요</strong>${warnings.map(w => '· ' + escapeHtml(w)).join('<br>')}` : '';
    const plan = Xlsx.pagePlan(form);
    $('#outFileName').textContent = `파일명: ${Xlsx.fileName(form)} · 총 ${plan.total}쪽` +
      ` (품의서 ${plan.pages}쪽${plan.checklist ? ` + 정리표 ${plan.checklist}쪽` : ''})`;
    $('#sheetOutput').hidden = false;
    renderPreview();
    refreshReceiptPlan();
  }

  function renderPreview() {
    if (!state.outputForm) return;
    const host = $('#printHost');
    Print.render(host, state.outputForm);
  }

  function bindOutput() {
    $('#outClose').addEventListener('click', () => { $('#sheetOutput').hidden = true; });
    bindReceiptGrid();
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
    $('#btnPrint').addEventListener('click', () => {
      /* v2.1.8: iOS 홈 화면 앱(standalone)에서는 window.print() 가 무시된다 → PDF 파일로 만들어 건넨다 */
      if (window.CEPdf && CEPdf.isIosStandalone()) {
        toast('홈 화면 앱에서는 인쇄 대화상자가 열리지 않아 PDF 파일로 만듭니다.', 3000);
        savePdfFile();
        return;
      }
      Print.print(state.outputForm);
    });
    if ($('#btnSavePdf')) $('#btnSavePdf').addEventListener('click', () => savePdfFile());
    $('#btnPrintWindow').addEventListener('click', () => {
      /* v2.1.8: 데이터는 ?query 가 아니라 #hash(서버로 전송되지 않음) + localStorage 로 넘긴다
         v2.1.9: 팝업 차단·임시 저장 실패(QuotaExceededError 등)를 분명한 안내문으로 알린다 */
      try {
        const url = Print.makePrintUrl(state.outputForm);
        const w = window.open(url, '_blank');
        if (!w) {
          toast('새 창이 차단되었습니다. 주소창의 팝업 차단을 허용한 뒤 다시 눌러 주세요. 또는 [PDF 파일 저장]을 이용해 주세요.', 4600);
          return;
        }
        const st = Print.lastStoreStatus;
        if (st && st.reason && !st.stored) {
          const why = /quota/i.test(st.reason) ? '기기 저장 공간이 부족해' : '기기 임시 저장소를 쓸 수 없어';
          toast(why + ' 인쇄 데이터를 보관하지 못했습니다. 새 창이 비어 보이면 [PDF 파일 저장]을 이용해 주세요.', 4600);
        }
      } catch (e) {
        console.error(e);
        toast('인쇄용 페이지를 열지 못했습니다: ' + e.message, 3600);
      }
    });
  }

  /* v2.1.8: 브라우저 안에서 A4 PDF 파일(정산품의서_YYYYMM_작성자.pdf)을 만들어 공유/다운로드
     v2.1.9: 중복 클릭 방지(pdfBusy) · 진행률 문구 'PDF 생성 중 (3/17쪽)…' · iOS 에서 A4 인쇄로 들어와도 같은 잠금 */
  let pdfBusy = false;
  async function savePdfFile() {
    if (!state.outputForm) return toast('먼저 정산품의서를 생성해 주세요.');
    if (!window.CEPdf) return toast('PDF 모듈을 불러오지 못했습니다. 앱을 새로고침해 주세요.', 3200);
    if (pdfBusy) return;
    pdfBusy = true;
    const btn = $('#btnSavePdf');
    const btnPrint = $('#btnPrint');
    const oldHtml = btn ? btn.innerHTML : '';
    const printLocked = !!(btnPrint && window.CEPdf && CEPdf.isIosStandalone());
    const btnReceipt = $('#btnReceiptPdf');
    const btnXlsx = $('#btnDownloadXlsx');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'PDF 생성 중…';
    }
    if (btnReceipt) btnReceipt.disabled = true;
    if (btnXlsx) btnXlsx.disabled = true;
    if (printLocked) btnPrint.disabled = true;
    try {
      const res = await CEPdf.save(state.outputForm, {
        onProgress: (i, total) => { if (btn) btn.textContent = `PDF 생성 중 (${i}/${total}쪽)…`; }
      });
      if (res.method === 'share') {
        toast(`PDF 파일(${res.pages}쪽)을 만들었습니다. 공유 화면에서 ‘파일에 저장’을 고르세요.`, 4200);
      } else if (res.method === 'cancel') {
        toast('공유를 취소했습니다.', 2200);
      } else {
        toast(`PDF 파일을 만들었습니다 (${res.pages}쪽, ${(window.CE && CE.bytesText) ? CE.bytesText(res.size) : Math.round(res.size / 1024) + 'KB'}).`, 3600);
      }
    } catch (e) {
      console.error(e);
      toast('PDF 생성에 실패했습니다: ' + (e && e.message ? e.message : e), 4200);
    } finally {
      pdfBusy = false;
      if (btn) { btn.disabled = false; btn.innerHTML = oldHtml; }
      if (btnReceipt) btnReceipt.disabled = false;
      if (btnXlsx) btnXlsx.disabled = false;
      if (printLocked && btnPrint) btnPrint.disabled = false;
    }
  }

  /* v2.2.0: 영수증 사진 모아찍기(A4 PDF) — 사진만 담는다
     v2.3.6: 식대 → 유류대 → 숙박비 → 기타 분류별로 새 A4 쪽에서 시작하고, 각 분류 안은 날짜 오름차순
     v2.3.7: 쪽 맨 위 여백에 분류 제목 한 줄(예: 식대 (1/2)) — 영수증 사진·점선은 그 아래에서 시작
     · 사진 아래 글씨 없음 · 점선 절취선 · 4/6/9장 선택 · pdfBusy 공유(중복 클릭 잠금) */
  let receiptPerPage = 9;
  let receiptPlan = { cells: 0, linesWithPhoto: 0, skipped: 0, groups: [], pages: {} };

  function paintReceiptPlan() {
    const pill = $('#outReceiptCount');
    if (pill) {
      if (!receiptPlan.cells) pill.textContent = '사진 0장';
      else {
        const g = window.CEReceiptGrid ? CEReceiptGrid.gridOf(receiptPerPage) : { perPage: receiptPerPage };
        /* v2.3.6: 분류마다 새 쪽에서 시작하므로 count() 가 계산한 분류별 쪽수 합계를 쓴다 */
        const pages = (receiptPlan.pages && receiptPlan.pages[receiptPerPage] != null)
          ? receiptPlan.pages[receiptPerPage]
          : (window.CEReceiptGrid && CEReceiptGrid.pageCount
            ? CEReceiptGrid.pageCount(receiptPlan, receiptPerPage)
            : Math.ceil(receiptPlan.cells / g.perPage));
        pill.textContent = `사진 ${receiptPlan.cells}장 · ${pages}쪽`;
      }
    }
    const nameEl = $('#outReceiptFileName');
    if (nameEl) {
      nameEl.textContent = (window.CEReceiptGrid && state.outputForm)
        ? `파일명: ${CEReceiptGrid.fileName(state.outputForm)}` : '';
    }
    const hint = $('#outReceiptHint');
    if (hint) {
      hint.textContent = receiptPlan.cells
        ? '식대 → 유류대 → 숙박비 → 기타 분류별로 페이지가 나뉘며, 각 분류 안에서는 날짜순으로 담깁니다. 쪽 맨 위에 분류 이름과 순서(예: 식대 (1/2))가 한 줄 들어가고, 점선을 따라 자르면 한 장씩 떨어집니다.'
        : '이 달 영수증에 사진이 없습니다. 지출을 등록할 때 영수증 사진을 함께 찍어 두면 여기서 A4 PDF로 모아 저장할 수 있습니다.';
    }
  }

  async function refreshReceiptPlan() {
    if (!state.outputForm || !window.CEReceiptGrid) return;
    try {
      receiptPlan = await CEReceiptGrid.count(state.outputForm);
    } catch (e) {
      receiptPlan = { cells: 0, linesWithPhoto: 0, skipped: 0, groups: [], pages: {} };
    }
    paintReceiptPlan();
  }

  function bindReceiptGrid() {
    const seg = $('#outReceiptPerPage');
    if (seg) {
      seg.addEventListener('click', e => {
        const btn = e.target.closest('.seg');
        if (!btn || !seg.contains(btn)) return;
        const per = Number(btn.dataset.per);
        if (!per) return;
        receiptPerPage = per;
        Array.prototype.forEach.call(seg.querySelectorAll('.seg'), b => b.classList.toggle('on', b === btn));
        paintReceiptPlan();
      });
    }
    if ($('#btnReceiptPdf')) $('#btnReceiptPdf').addEventListener('click', () => saveReceiptPdf());
  }

  async function saveReceiptPdf() {
    if (!state.outputForm) return toast('먼저 정산품의서를 생성해 주세요.');
    if (!window.CEReceiptGrid) return toast('영수증 PDF 모듈을 불러오지 못했습니다. 앱을 새로고침해 주세요.', 3200);
    if (pdfBusy) return;
    pdfBusy = true;
    const btn = $('#btnReceiptPdf');
    const btnX = $('#btnDownloadXlsx');
    const btnPdf = $('#btnSavePdf');
    const btnPrint = $('#btnPrint');
    const oldHtml = btn ? btn.innerHTML : '';
    const printLocked = !!(btnPrint && window.CEPdf && CEPdf.isIosStandalone());
    [btn, btnX, btnPdf].forEach(b => { if (b) b.disabled = true; });
    if (printLocked) btnPrint.disabled = true;
    if (btn) btn.textContent = '영수증 사진 확인 중…';
    try {
      const res = await CEReceiptGrid.save(state.outputForm, receiptPerPage, {
        onLoad: (i, total) => { if (btn) btn.textContent = `영수증 사진 확인 중 (${i}/${total})…`; },
        onProgress: (i, total) => { if (btn) btn.textContent = `영수증 PDF 생성 중 (${i}/${total}쪽)…`; }
      });
      const only = res.skipped
        ? `사진 있는 ${res.linesWithPhoto}건만 PDF로 만들었어요`
        : `영수증 ${res.cells}장을 PDF로 만들었어요`;
      if (res.method === 'share') {
        toast(`${only} (${res.pages}쪽). 공유 화면에서 ‘파일에 저장’을 고르세요.`, 4600);
      } else if (res.method === 'cancel') {
        toast('공유를 취소했습니다.', 2200);
      } else {
        toast(`${only} (${res.pages}쪽, ${bytesText(res.size)}).`, 4200);
      }
    } catch (e) {
      if (e && e.code === 'NO_PHOTO') {
        toast('사진이 있는 영수증이 없습니다. 지출을 등록할 때 영수증 사진을 함께 찍어 주세요.', 4200);
      } else {
        console.error(e);
        toast('영수증 PDF 생성에 실패했습니다: ' + (e && e.message ? e.message : e), 4200);
      }
    } finally {
      pdfBusy = false;
      [btn, btnX, btnPdf].forEach(b => { if (b) b.disabled = false; });
      if (btn) btn.innerHTML = oldHtml;
      if (printLocked && btnPrint) btnPrint.disabled = false;
    }
  }

  /* ================= CS수당 (v2.3.2) ================= */
  const CS = window.CEAllowance;
  const DOW_KO = ['일', '월', '화', '수', '목', '금', '토'];

  function renderAllowance() {
    if (!CS) return;
    const ym = state.csMonth || monthOf(todayISO());
    state.csMonth = ym;
    $('#csMonthLabel').textContent = monthLabel(ym);
    const t = CS.totals(ym);
    $('#csTotal').textContent = fmt(t.amount);
    $('#csSummary').textContent = `${t.count}건 · ${t.nights}박`;
    $('#csCount').textContent = `${t.count}건`;

    const host = $('#csList');
    if (!t.count) {
      host.innerHTML = '<p class="hint cs-empty">이 달에 등록한 출장이 없습니다. [CS수당 등록]으로 지방 출장을 추가해 주세요.</p>';
    } else {
      host.innerHTML = t.rows.map(e => `<button class="item cs-item" type="button" data-cs-edit="${e.id}">
        <span class="item-thumb cs-thumb"><svg class="ic" width="22" height="22"><use href="#ic-trip"/></svg></span>
        <span class="item-main">
          <span class="item-top"><span class="item-name">${escapeHtml(CS.rangeLabel(e.start, e.end))}</span></span>
          <span class="item-sub">${escapeHtml(e.region)} · ${e.nights}박${e.memo ? ' · ' + escapeHtml(e.memo) : ''}</span>
        </span>
        <span class="item-amount">${won(e.amount)}</span>
      </button>`).join('');
      host.querySelectorAll('[data-cs-edit]').forEach(b => b.addEventListener('click', () => openCsSheet(b.dataset.csEdit)));
    }

    renderCsCalendar(ym);

    const auto = CS.firstWorkdayAfter(ym);
    const pick = csWriteDateOverride(ym);
    const chosen = pick || auto || '';
    $('#csDocAuthor').textContent = settings.author || '- (설정에서 작성자를 등록하세요)';
    $('#csDocDept').textContent = Store.effectiveDept(settings) || '-';
    $('#csWriteDate').value = chosen;
    $('#csWriteDateHuman').textContent = chosen
      ? CS.longDate(chosen) + (pick ? ' · 직접 지정' : ' · 자동 계산')
      : '';
    const autoBtn = $('#csWriteDateAuto');
    if (autoBtn) {
      autoBtn.hidden = !pick;
      autoBtn.textContent = '자동 계산' + (auto ? `(${CS.shortDotted(auto)})` : '');
    }
    const [y, m] = ym.split('-').map(Number);
    $('#csDocRule').textContent = `${y}년 ${m}월분 기준일은 ${CS.longDate(auto)}입니다.`
      + (t.count ? '' : ' 지금은 출장 내역이 없어 신청서가 비어 있습니다.');
  }

  /* 월간 출장 달력 (v2.3.2) — 그 달과 겹치는 출장 기간을 이어진 파란 막대로 보여 준다.
     · 출장이 있는 날을 누르면 그 출장 수정 시트, 빈 날을 누르면 그 날이 시작일인 등록 시트가 열린다.
     · 앞뒤 달 날짜(흐린 칸)는 기간이 이어지는 모습만 보여 주고 누를 수 없다. */
  function renderCsCalendar(ym) {
    const host = $('#csCalGrid');
    if (!host || !CS || !CS.calendarOf) return;
    const cells = CS.calendarOf(ym, todayISO());
    const m = Number(String(ym).split('-')[1]);
    host.innerHTML = cells.map(c => {
      const cls = ['cs-day'];
      if (!c.inMonth) cls.push('out');
      if (c.dow === 0) cls.push('sun');
      if (c.dow === 6) cls.push('sat');
      if (c.today) cls.push('today');
      let trip = '';
      if (c.trip) {
        cls.push('trip', 'pos-' + c.trip.pos);
        if (!c.trip.claimed) cls.push('other');
        trip = `<span class="cs-hl" aria-hidden="true"></span>`;
      }
      const posKo = c.trip
        ? (c.trip.pos === 'start' ? ', 출장 시작일' : c.trip.pos === 'end' ? ', 출장 마지막 날' : c.trip.pos === 'one' ? ', 출장' : ', 출장 기간')
          + (c.trip.claimed ? '' : ', 다른 달 청구')
        : '';
      const label = `${m}월 ${c.day}일 ${DOW_KO[c.dow]}요일${c.today ? ' (오늘)' : ''}${posKo}`;
      const attrs = c.inMonth
        ? `data-cs-day="${c.iso}"${c.trip ? ` data-cs-trip="${c.trip.id}"` : ''}`
        : 'disabled tabindex="-1" aria-hidden="true"';
      return `<button type="button" class="${cls.join(' ')}" ${attrs} aria-label="${escapeHtml(label)}">`
        + `${trip}<span class="cs-num">${c.day}</span></button>`;
    }).join('');
    host.querySelectorAll('[data-cs-day]:not([disabled])').forEach(btn => {
      btn.addEventListener('click', () => {
        const iso = btn.dataset.csDay;
        const id = btn.dataset.csTrip;
        if (id) openCsSheet(id);
        else openCsSheet(null, iso);
      });
    });
    const days = CS.tripDaysIn ? CS.tripDaysIn(ym) : cells.filter(c => c.inMonth && c.trip && c.trip.claimed).length;
    const others = cells.filter(c => c.inMonth && c.trip && !c.trip.claimed).length;
    const badge = $('#csCalDays');
    if (badge) {
      badge.textContent = days ? `출장 ${days}일` : '출장 없음';
      badge.classList.toggle('gray', !days);
    }
    const foot = $('#csCalFoot');
    if (foot) {
      foot.innerHTML = '<span class="cs-legend"><i aria-hidden="true"></i>출장 기간</span>'
        + (others ? '<span class="cs-legend"><i class="other" aria-hidden="true"></i>다른 달 청구</span>' : '')
        + '<span class="cs-cal-tip">날짜를 눌러 수정 · 빈 날은 새 출장</span>';
    }
  }

  /* 작성일자 직접 지정 — 달(YYYY-MM)마다 설정(ce.settings.v2.<계정>)의 `csWriteDates`에 남긴다.
     값이 없으면 그 달의 자동 계산값(다음 달 첫 평일)을 쓴다. */
  function csWriteDates() {
    const s = Store.loadSettings();
    const m = (s && s.csWriteDates && typeof s.csWriteDates === 'object' && !Array.isArray(s.csWriteDates)) ? s.csWriteDates : {};
    return m;
  }
  function csWriteDateOverride(ym) {
    const v = String(csWriteDates()[ym] || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '';
  }
  function csSetWriteDate(ym, iso) {
    const m = Object.assign({}, csWriteDates());
    if (iso) m[ym] = iso; else delete m[ym];
    settings = Store.saveSettings({ csWriteDates: m });
  }

  function csDefaultDates() {
    const ym = state.csMonth || monthOf(todayISO());
    const today = todayISO();
    const start = today.slice(0, 7) === ym ? today : `${ym}-01`;
    const d = new Date(start + 'T00:00:00');
    d.setDate(d.getDate() + 1);
    return { start: start, end: `${d.getFullYear()}-${window.CE.pad2(d.getMonth() + 1)}-${window.CE.pad2(d.getDate())}` };
  }

  function openCsSheet(id, presetStart) {
    if (!CS) return toast('CS수당 모듈을 불러오지 못했습니다. 앱을 새로고침해 주세요.', 3200);
    state.csEditing = id || null;
    const e = id ? CS.all().find(x => x.id === id) : null;
    const d = csDefaultDates();
    /* 달력의 빈 날짜를 누른 경우 — 그 날을 출발일로 두고 복귀일을 기다린다(두 번째 탭이 복귀일).
       이미 기간이 다 채워진 채로 열면, 복귀일을 늘리려는 첫 탭이 '새 출발일'로 리셋되어 헷갈린다. */
    if (!e && /^\d{4}-\d{2}-\d{2}$/.test(String(presetStart || ''))) {
      d.start = presetStart;
      d.end = '';
    }
    $('#csSheetTitle').textContent = e ? 'CS수당 수정' : 'CS수당 등록';
    $('#csDelete').hidden = !e;
    $('#csSave').textContent = e ? '수정 저장' : '등록하기';
    $('#csStart').value = e ? e.start : d.start;
    $('#csEnd').value = e ? e.end : d.end;
    /* 달력은 기존 기간이 시작하는 달로 열린다(수정 모드에서 고른 범위가 바로 보이게) */
    state.csPickYm = String((e ? e.start : d.start) || todayISO()).slice(0, 7);
    state.csClaim = e ? CS.monthOfEntry(e) : null;
    /* 수정 모드의 저장된 청구 월은 본인이 고른 값으로 본다 */
    state.csClaimTouched = !!e;
    $('#csRegion').value = e ? e.region : '';
    $('#csMemo').value = e ? (e.memo || '') : '';
    $('#csSheetHint').textContent = e ? '등록한 내역을 고치면 신청서에도 그대로 반영됩니다.' : '출장 기간을 고르면 박수와 수당이 자동으로 계산됩니다.';
    updateCsCalc();
    $('#sheetCs').hidden = false;
  }

  function closeCsSheet() {
    $('#sheetCs').hidden = true;
    state.csEditing = null;
  }

  function updateCsCalc() {
    const start = $('#csStart').value, end = $('#csEnd').value;
    const n = CS.nights(start, end);
    const amount = CS.amountOf(n);
    renderCsRange(start, end, n, amount);
    $('#csAmount').textContent = won(amount);
    $('#csCalcNote').textContent = `${n}박 × ${fmt(CS.RATE)}원` + (end && end < start ? ' · 종료일이 시작일보다 빠릅니다' : '');
    const bad = !start || !end || n < 1 || end < start;
    $('#csDayTripWarn').hidden = !bad;
    if (end && end < start) $('#csDayTripWarn').textContent = '종료일이 시작일보다 빠릅니다. 기간을 다시 골라 주세요.';
    else $('#csDayTripWarn').textContent = '당일치기(0박)는 CS수당 대상이 아닙니다. 1박 이상만 등록할 수 있습니다.';
    $('#csSave').disabled = bad;
    syncCsRegionChips();
    renderCsClaim();
    renderCsPick();
  }

  /* ================= 출장 기간 원터치 달력 (v2.3.5) =================
     시트 안 달력 하나로 출발일 → 복귀일을 이어서 고른다.
       1번째 탭 = 출발일(원형 강조) · 2번째 탭 = 복귀일(사이 날짜 연한 파란 막대)
       · 두 번째 탭이 출발일보다 앞서면 두 날짜를 자동으로 바꿔 준다
       3번째 탭 = 새 출발일로 리셋 · 같은 날 두 번 탭 = 당일(0박) 안내 유지
     값은 숨긴 입력칸(#csStart·#csEnd)에 넣어 기존 계산·저장·청구 월 연동을 그대로 쓴다. */
  function csDash(iso) {
    const d = new Date(iso + 'T00:00:00');
    return `${iso.slice(0, 4)}.${iso.slice(5, 7)}.${iso.slice(8, 10)}(${DOW_KO[d.getDay()]})`;
  }

  /** 달력 한 달치 — 1일이 든 주 일요일부터 42칸(6주) 고정 */
  function csPickDays(ym) {
    const [y, m] = String(ym).split('-').map(Number);
    const lead = new Date(y, m - 1, 1).getDay();
    const out = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(y, m - 1, 1 - lead + i);
      out.push({
        iso: `${d.getFullYear()}-${window.CE.pad2(d.getMonth() + 1)}-${window.CE.pad2(d.getDate())}`,
        day: d.getDate(), dow: d.getDay(), inMonth: d.getMonth() === m - 1
      });
    }
    return out;
  }

  function renderCsRange(start, end, n, amount) {
    const el = $('#csRangeHuman');
    const phase = $('#csPickPhase');
    const hint = $('#csPickHint');
    let main = '', sub = '', empty = true, ph = '', h = '';
    if (!start) {
      main = '달력에서 출발일을 눌러 주세요.';
      ph = '출발일 선택';
      h = '첫 번째 탭이 출발일입니다.';
    } else if (!end) {
      main = `${csDash(start)} · 복귀일을 눌러 주세요.`;
      ph = '복귀일 선택';
      h = '두 번째 탭이 복귀일입니다. 출발일보다 앞 날을 누르면 두 날짜가 알아서 바뀝니다.';
    } else if (String(start) === String(end)) {
      main = csDash(start);
      sub = `당일(0박) · ${won(0)}`;
      empty = false;
      ph = '당일(0박)';
      h = '같은 날을 두 번 누르면 당일(0박)입니다. CS수당은 1박 이상만 등록할 수 있습니다. 다른 날을 누르면 새 출발일로 다시 고릅니다.';
    } else {
      main = `${csDash(start)} ~ ${csDash(end)}`;
      sub = `${n}박 ${n + 1}일 · ${won(amount)}`;
      empty = false;
      ph = '기간 선택 완료';
      h = '다른 날을 누르면 그 날이 새 출발일이 됩니다.';
    }
    if (el) {
      if (sub) el.innerHTML = `<span class="rs-main">${escapeHtml(main)}</span> <span class="rs-sub">${escapeHtml(sub)}</span>`;
      else el.textContent = main;
      el.classList.toggle('empty', empty);
    }
    if (phase) phase.textContent = ph;
    if (hint) hint.textContent = h;
  }

  function renderCsPick() {
    const host = $('#csPickGrid');
    if (!host || !CS) return;
    const start = $('#csStart').value, end = $('#csEnd').value;
    const ym = state.csPickYm || String(start || todayISO()).slice(0, 7);
    state.csPickYm = ym;
    const label = $('#csPickLabel');
    if (label) label.textContent = monthLabel(ym);
    const today = todayISO();
    const m = Number(String(ym).split('-')[1]);
    host.innerHTML = csPickDays(ym).map(c => {
      const cls = ['cs-pday'];
      if (!c.inMonth) cls.push('out');
      if (c.dow === 0) cls.push('sun');
      if (c.dow === 6) cls.push('sat');
      if (c.iso === today) cls.push('today');
      const inRange = !!(start && end && c.iso >= start && c.iso <= end);
      const isStart = !!start && c.iso === start;
      const isEnd = !!end && c.iso === end;
      if (inRange) cls.push('in-range');
      if (isStart || isEnd) cls.push('sel');
      if (isStart) cls.push('rng-start');
      if (isEnd) cls.push('rng-end');
      const bar = inRange ? '<span class="cs-hl" aria-hidden="true"></span>' : '';
      const mark = isStart && isEnd ? ', 출발일 겸 복귀일'
        : isStart ? ', 출발일' : isEnd ? ', 복귀일'
          : inRange ? ', 출장 기간' : '';
      const aria = `${m}월 ${c.day}일 ${DOW_KO[c.dow]}요일${c.iso === today ? ' (오늘)' : ''}${mark}`;
      const attrs = c.inMonth
        ? `data-pick="${c.iso}" aria-pressed="${isStart || isEnd}"`
        : 'disabled tabindex="-1" aria-hidden="true"';
      return `<button type="button" class="${cls.join(' ')}" ${attrs} aria-label="${escapeHtml(aria)}">`
        + `${bar}<span class="cs-num">${c.day}</span></button>`;
    }).join('');
    host.querySelectorAll('[data-pick]:not([disabled])').forEach(btn => {
      btn.addEventListener('click', () => csPickTap(btn.dataset.pick));
    });
  }

  /** 날짜 탭 한 번 — 출발일·복귀일· 새 출발일 순서로 넘어간다 */
  function csPickTap(iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return;
    const start = $('#csStart').value, end = $('#csEnd').value;
    const dayTrip = !!start && start === end;      // 같은 날 두 번 = 당일(0박)
    if (!start || (end && !dayTrip)) {
      // 아직 시작 전이거나 이미 기간이 정해짐 → 이 날이 새 출발일
      $('#csStart').value = iso;
      $('#csEnd').value = '';
    } else if (iso < start) {
      // 복귀일이 출발일보다 앞 → 두 날짜를 자동으로 바꿔 준다
      $('#csStart').value = iso;
      $('#csEnd').value = start;
    } else {
      $('#csEnd').value = iso;
    }
    state.csPickYm = iso.slice(0, 7);
    updateCsCalc();
  }

  function csPickMonth(delta) {
    state.csPickYm = addMonths(state.csPickYm || monthOf(todayISO()), Number(delta) || 0);
    renderCsPick();
  }

  /* 청구 월 선택 — 출장이 걸친 달(보통 1~2개)을 칩으로 보여 준다.
     기본은 종료일이 속한 달(청구할 달). 시작일 쪽 달로 직접 바꿀 수 있다. */
  function renderCsClaim() {
    const host = $('#csClaimMonths');
    const note = $('#csClaimNote');
    if (!host || !note) return;
    const start = $('#csStart').value, end = $('#csEnd').value;
    const months = CS.spannedMonths(start, end);
    if (!months.length) {
      host.innerHTML = '<span class="cs-claim-empty">출장 기간을 먼저 골라 주세요.</span>';
      note.textContent = '';
      state.csClaim = null;
      state.csClaimTouched = false;
      return;
    }
    const fallback = CS.defaultClaimMonth(start, end);
    /* v2.3.5: 직접 고른 청구 월(state.csClaimTouched)만 기간 안에서 유지하고,
       기간을 고르는 과정에서 자동으로 채워진 값은 종료일 기준으로 다시 잡는다. */
    const keep = state.csClaimTouched && months.indexOf(String(state.csClaim || '')) >= 0;
    const cur = keep ? state.csClaim : fallback;
    state.csClaim = cur;
    state.csClaimTouched = keep;
    const multiYear = months[0].slice(0, 4) !== months[months.length - 1].slice(0, 4);
    const chipLabel = ym => (multiYear ? `${ym.slice(0, 4)}년 ` : '') + `${Number(ym.slice(5, 7))}월`;
    host.innerHTML = months.map(ym => `<button type="button" class="seg${ym === cur ? ' on' : ''}" data-claim="${ym}" aria-pressed="${ym === cur}">${chipLabel(ym)}</button>`).join('');
    host.querySelectorAll('[data-claim]').forEach(b => b.addEventListener('click', () => {
      state.csClaim = b.dataset.claim;
      state.csClaimTouched = true;
      renderCsClaim();
    }));
    note.textContent = (months.length > 1
      ? `월을 건넌 출장이라 기본은 종료일이 속한 ${monthLabel(fallback)}입니다. 필요하면 앞 달로 바꿀 수 있습니다. `
      : '')
      + `이 내역은 ${monthLabel(cur)} CS수당으로 잡힙니다.`;
  }

  function syncCsRegionChips() {
    const v = ($('#csRegion').value || '').trim();
    $$('#csRegions .seg').forEach(b => b.classList.toggle('on', b.dataset.region === v));
  }

  function saveCsEntry() {
    const start = $('#csStart').value, end = $('#csEnd').value;
    const region = ($('#csRegion').value || '').trim();
    const editing = state.csEditing;
    try {
      const body = { start: start, end: end, region: region || CS.REGIONS[0], memo: $('#csMemo').value, claimMonth: state.csClaim };
      const rec = editing ? CS.update(editing, body) : CS.add(body);
      const ym = (rec && (rec.claimMonth || CS.monthOfEntry(rec))) || state.csMonth || monthOf(todayISO());
      closeCsSheet();
      state.csMonth = ym;              // 등록한 내역이 잡힌 달(청구 월)로 화면을 옮겨 바로 보이게 한다
      renderAllowance();
      toast(`${monthLabel(ym)} CS수당으로 ${editing ? '수정' : '등록'}했습니다.`);
    } catch (e) {
      toast((e && e.message) || '저장하지 못했습니다.', 3600);
    }
  }

  function deleteCsEntry() {
    const id = state.csEditing;
    if (!id) return;
    const e = CS.all().find(x => x.id === id);
    dialog('CS수당 삭제', `<p>${escapeHtml(e ? CS.rangeLabel(e.start, e.end) : '')} 내역을 지웁니다.</p><p style="margin-top:8px">신청서에서도 빠집니다.</p>`, [
      { label: '취소', kind: 'default' },
      { label: '삭제', kind: 'danger', onClick: () => {
        CS.remove(id);
        closeCsSheet();
        renderAllowance();
        toast('CS수당 내역을 삭제했습니다.');
      } }
    ]);
  }

  function buildCsForm() {
    const ym = state.csMonth || monthOf(todayISO());
    const rows = CS.list(ym);
    return {
      kind: 'cs',
      ym: ym,
      author: (settings.author || '').trim(),
      dept: Store.effectiveDept(settings),
      writeDate: $('#csWriteDate').value || CS.firstWorkdayAfter(ym) || todayISO(),
      lines: rows.map(e => ({ id: e.id, start: e.start, end: e.end, region: e.region, nights: e.nights, amount: e.amount, memo: e.memo })),
      total: rows.reduce((s, e) => s + (Number(e.amount) || 0), 0),
      stamp: settings.stamp || '',
      stampW: Number(settings.stampW) || 0,
      stampH: Number(settings.stampH) || 0,
      stampOn: !!settings.stampOn
    };
  }

  function openCsOutput() {
    const form = buildCsForm();
    const warnings = [];
    if (!form.author) warnings.push('작성자가 비어 있습니다. 설정 → 기본값에서 작성자를 등록해 주세요.');
    if (!form.dept) warnings.push('작성부서가 비어 있습니다.');
    if (!form.lines.length) warnings.push('이 달에 등록된 출장이 없습니다. CS수당을 먼저 등록해 주세요.');
    const pages = window.CECSr ? CECSr.pageCount(form) : 1;
    if (pages > 1) warnings.push(`출장이 ${form.lines.length}건이라 신청서를 ${pages}쪽으로 나누어 만듭니다(쪽당 ${CECSr.PER_PAGE}행).`);
    state.csOutForm = form;
    const box = $('#csOutWarnings');
    box.hidden = !warnings.length;
    box.innerHTML = warnings.length ? `<strong>확인해 주세요</strong>${warnings.map(w => '· ' + escapeHtml(w)).join('<br>')}` : '';
    const name = window.CECSr ? CECSr.fileName(form) : 'CS수당신청';
    $('#csOutFileName').textContent = `파일명: ${name}.xlsx / ${name}.pdf`;
    $('#sheetCsOut').hidden = false;
    renderCsPreview();
  }

  function renderCsPreview() {
    if (!state.csOutForm || !window.CECSr) return;
    Print.render($('#csPrintHost'), state.csOutForm);
  }

  function bindAllowance() {
    $$('[data-cs-month]').forEach(btn => btn.addEventListener('click', () => {
      state.csMonth = addMonths(state.csMonth || monthOf(todayISO()), Number(btn.dataset.csMonth));
      renderAllowance();
    }));
    $('#csMonthLabel').addEventListener('click', () => {
      state.csMonth = monthOf(todayISO());
      renderAllowance();
    });
    $('#btnCsAdd').addEventListener('click', () => openCsSheet());
    $('#btnCsDoc').addEventListener('click', openCsOutput);
    $('#btnCsGenerate').addEventListener('click', openCsOutput);
    $('#csClose').addEventListener('click', closeCsSheet);
    $('#csSave').addEventListener('click', saveCsEntry);
    $('#csDelete').addEventListener('click', deleteCsEntry);
    $('#csWriteDate').addEventListener('change', () => {
      const ym = state.csMonth || monthOf(todayISO());
      const v = ($('#csWriteDate').value || '').slice(0, 10);
      const auto = CS.firstWorkdayAfter(ym);
      const keep = (v && v !== auto) ? v : '';
      csSetWriteDate(ym, keep);
      renderAllowance();
      toast(keep ? `${monthLabel(ym)} 작성일자를 ${CS.longDate(keep)}로 바꿨습니다.` : '작성일자를 자동 계산으로 되돌렸습니다.');
    });
    $('#csWriteDateAuto').addEventListener('click', () => {
      const ym = state.csMonth || monthOf(todayISO());
      csSetWriteDate(ym, '');
      renderAllowance();
      toast('작성일자를 자동 계산으로 되돌렸습니다.');
    });
    $('#csPickPrev').addEventListener('click', () => csPickMonth(-1));
    $('#csPickNext').addEventListener('click', () => csPickMonth(1));
    $('#csRegion').addEventListener('input', syncCsRegionChips);
    $$('#csRegions .seg').forEach(btn => btn.addEventListener('click', () => {
      $('#csRegion').value = btn.dataset.region;
      syncCsRegionChips();
    }));

    // 신청서 출력
    $('#csOutClose').addEventListener('click', () => { $('#sheetCsOut').hidden = true; });
    $('#csBtnXlsx').addEventListener('click', async () => {
      const btn = $('#csBtnXlsx');
      btn.disabled = true;
      try {
        const blob = await Xlsx.buildCsXlsx(state.csOutForm);
        downloadBlob(blob, Xlsx.csFileName(state.csOutForm));
        toast('CS수당 신청서 엑셀 파일을 만들었습니다.');
      } catch (e) {
        console.error(e);
        toast('엑셀 생성에 실패했습니다: ' + (e && e.message ? e.message : e), 4200);
      } finally {
        btn.disabled = false;
      }
    });
    $('#csBtnPdf').addEventListener('click', () => saveCsPdf());
    $('#csBtnPrint').addEventListener('click', () => {
      if (window.CEPdf && CEPdf.isIosStandalone()) {
        toast('홈 화면 앱에서는 인쇄 대화상자가 열리지 않아 PDF 파일로 만듭니다.', 3000);
        saveCsPdf();
        return;
      }
      Print.print(state.csOutForm);
    });
    $('#csBtnWindow').addEventListener('click', () => {
      try {
        const url = Print.makePrintUrl(state.csOutForm);
        const w = window.open(url, '_blank');
        if (!w) toast('새 창이 차단되었습니다. 팝업 차단을 허용한 뒤 다시 눌러 주세요.', 4200);
      } catch (e) {
        console.error(e);
        toast('인쇄용 페이지를 열지 못했습니다.', 3600);
      }
    });
    window.addEventListener('resize', () => {
      if ($('#sheetCsOut') && !$('#sheetCsOut').hidden) renderCsPreview();
    });
  }

  let csPdfBusy = false;
  async function saveCsPdf() {
    if (!state.csOutForm) return toast('먼저 CS수당 신청서를 생성해 주세요.');
    if (!window.CEPdf) return toast('PDF 모듈을 불러오지 못했습니다. 앱을 새로고침해 주세요.', 3200);
    if (csPdfBusy) return;
    csPdfBusy = true;
    const btn = $('#csBtnPdf');
    const oldHtml = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.textContent = 'PDF 생성 중…'; }
    try {
      const res = await CEPdf.save(state.csOutForm, {
        onProgress: (i, total) => { if (btn) btn.textContent = `PDF 생성 중 (${i}/${total}쪽)…`; }
      });
      if (res.method === 'share') toast(`PDF 파일(${res.pages}쪽)을 만들었습니다. 공유 화면에서 ‘파일에 저장’을 고르세요.`, 4200);
      else if (res.method === 'cancel') toast('공유를 취소했습니다.', 2200);
      else toast(`PDF 파일을 만들었습니다 (${res.pages}쪽).`, 3200);
    } catch (e) {
      console.error(e);
      toast('PDF 생성에 실패했습니다: ' + (e && e.message ? e.message : e), 4200);
    } finally {
      csPdfBusy = false;
      if (btn) { btn.disabled = false; btn.innerHTML = oldHtml; }
    }
  }

  /* ================= 설정 ================= */
  function fillSettingsInputs() {
    $('#stAuthor').value = settings.author || '';
    $('#stCard4').value = settings.card4 || '';
    $('#stApproval').value = settings.approval || '';
    syncDeptUI('st');
    $('#stPinToggle').checked = !!settings.pinEnabled;
    $('#pinManage').hidden = !settings.pinEnabled;
    $('#stVersion').textContent = (window.CE && window.CE.VERSION) || '2.1.0';
    fillStampSection();
  }

  /* ================= v2.2.4: 내 도장 ================= */
  function fillStampSection() {
    const has = !!(settings && settings.stamp);
    const img = $('#stStampImg');
    if (img) {
      if (has) { if (img.getAttribute('src') !== settings.stamp) img.src = settings.stamp; img.hidden = false; }
      else { img.removeAttribute('src'); img.hidden = true; }
    }
    if ($('#stStampPreview')) $('#stStampPreview').classList.toggle('empty', !has);
    if ($('#stStampEmpty')) $('#stStampEmpty').hidden = has;
    if ($('#stStampState')) $('#stStampState').textContent = has ? (settings.stampOn ? '사용 중' : '꺼짐') : '없음';
    if ($('#btnStampPick')) $('#btnStampPick').textContent = has ? '도장 변경' : '도장 올리기';
    if ($('#btnStampDel')) $('#btnStampDel').hidden = !has;
    if ($('#stStampToggleRow')) $('#stStampToggleRow').hidden = !has;
    if ($('#stStampOn')) $('#stStampOn').checked = !!(has && settings.stampOn);
    if ($('#stStampHint')) $('#stStampHint').textContent = has ? '흰 배경은 자동으로 지웠습니다' : 'JPG·PNG 사진 또는 투명 PNG';
  }

  /** 지금 열린 품의서(미리보기)에도 바뀐 도장을 바로 반영 */
  function syncStampToForm() {
    const f = state.outputForm;
    if (!f) return;
    f.stamp = settings.stamp || '';
    f.stampW = Number(settings.stampW) || 0;
    f.stampH = Number(settings.stampH) || 0;
    f.stampOn = !!settings.stampOn;
    if ($('#sheetOutput') && !$('#sheetOutput').hidden) renderPreview();
  }

  /** 올린 사진에서 배경을 지우고 도장으로 저장(기기 안에서만 처리) */
  async function applyStampFile(file) {
    if (!file) return;
    if (!window.CEStamp) return toast('도장 처리 모듈을 불러오지 못했습니다. 앱을 새로고침한 뒤 다시 시도해 주세요.', 3600);
    const btn = $('#btnStampPick');
    const old = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '배경 지우는 중…'; }
    try {
      const res = await window.CEStamp.process(file);
      settings = Store.saveSettings({ stamp: res.dataUrl, stampW: res.w, stampH: res.h, stampOn: true });
      fillStampSection();
      syncStampToForm();
      toast('도장을 등록했습니다. 종이 배경을 투명하게 지웠습니다.', 3200);
    } catch (e) {
      console.error(e);
      toast((e && e.message) ? e.message : '도장 사진을 처리하지 못했습니다.', 4400);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = old; }
      fillStampSection();
    }
  }

  function bindStamp() {
    if ($('#btnStampPick')) $('#btnStampPick').addEventListener('click', () => $('#fileStamp').click());
    if ($('#fileStamp')) $('#fileStamp').addEventListener('change', e => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';            // 같은 사진을 다시 골라도 change 가 오도록
      applyStampFile(f);
    });
    if ($('#btnStampDel')) $('#btnStampDel').addEventListener('click', () => {
      dialog('도장 삭제', '<p>등록한 도장을 이 기기에서 지웁니다.</p><p style="margin-top:8px">품의서에는 이름과 (인)만 나옵니다.</p>', [
        { label: '취소', kind: 'default' },
        { label: '도장 삭제', kind: 'danger', onClick: () => {
          settings = Store.saveSettings({ stamp: '', stampW: 0, stampH: 0, stampOn: false });
          fillStampSection();
          syncStampToForm();
          toast('도장을 삭제했습니다.');
        } }
      ]);
    });
    if ($('#stStampOn')) $('#stStampOn').addEventListener('change', e => {
      settings = Store.saveSettings({ stampOn: !!e.target.checked });
      fillStampSection();
      syncStampToForm();
      toast(settings.stampOn ? '품의서에 도장을 찍습니다.' : '도장을 찍지 않습니다.');
    });
  }

  function bindSettings() {
    /* v2.3.8: iOS 에서 입력 후 blur(change) 전에 홈으로 나가 앱이 닫혀도 입력값이 남도록
       글자 입력마다 기기 저장소(localStorage)에 바로 저장한다(서버 요청 아님 — 클라우드 동기화는 다음 autoSync 때). */
    $('#stAuthor').addEventListener('input', e => {
      settings = Store.saveSettings({ author: e.target.value.trim() });
      $('#apAuthor').value = settings.author;
    });
    $('#stAuthor').addEventListener('change', e => {
      e.target.value = e.target.value.trim();
      settings = Store.saveSettings({ author: e.target.value });
      $('#apAuthor').value = settings.author;
      toast('작성자를 저장했습니다.');
    });
    $('#stDept').addEventListener('change', e => {
      settings = Store.saveSettings({ dept: e.target.value });
      syncDeptUI('st');
      syncDeptUI('ap');
      if (e.target.value === '__custom') $('#stDeptCustom').focus();
    });
    $('#stDeptCustom').addEventListener('input', e => {
      settings = Store.saveSettings({ deptCustom: e.target.value.trim() });
    });
    $('#stDeptCustom').addEventListener('change', e => {
      settings = Store.saveSettings({ deptCustom: e.target.value.trim() });
      syncDeptUI('st');
      syncDeptUI('ap');
    });
    $('#stCard4').addEventListener('input', e => {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4);
      settings = Store.saveSettings({ card4: e.target.value });
      $('#apCard4').value = e.target.value;
    });
    $('#stApproval').addEventListener('input', e => {
      settings = Store.saveSettings({ approval: e.target.value.trim() });
      $('#apApproval').value = settings.approval;
    });
    $('#stApproval').addEventListener('change', e => {
      e.target.value = e.target.value.trim();
      settings = Store.saveSettings({ approval: e.target.value });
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
    bindStamp();
    $('#btnBackup').addEventListener('click', backup);
    if ($('#btnBackupEnc')) $('#btnBackupEnc').addEventListener('click', askBackupPassword);
    $('#btnRestore').addEventListener('click', () => $('#fileRestore').click());
    $('#fileRestore').addEventListener('change', restore);
    $('#btnWipe').addEventListener('click', wipe);
    if ($('#admAdd')) $('#admAdd').addEventListener('click', addAdmEmail);
    if ($('#admRefresh')) $('#admRefresh').addEventListener('click', () => { admBusy = false; renderAdmin(); });
    if ($('#admEmail')) $('#admEmail').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addAdmEmail(); } });
    $('#btnLearnReset').addEventListener('click', () => {
      if (!window.CELearn) return;
      dialog('학습 기록 지우기', '<p>이 기기에 쌓인 상호·분류 학습 기록을 모두 지웁니다.</p><p style="margin-top:8px">지출 내역과 설정은 그대로 남습니다.</p>', [
        { label: '취소', kind: 'default' },
        { label: '모두 지우기', kind: 'danger', onClick: () => { window.CELearn.reset(); renderLearning(); toast('학습 기록을 지웠습니다.'); } }
      ]);
    });
  }

  /* ================= 클라우드 동기화 (v2.0) ================= */
  function syncMsg(text, isError) {
    const el = $('#syMsg');
    if (!el) return;
    el.textContent = text || '';
    /* v2.3.5: 'info'는 실패가 아니라 안내(이메일 인증 안내) — 빨간 오류 대신 파란 안내색 */
    if (isError === 'info') { el.style.color = '#0B4FA8'; el.style.fontWeight = '650'; }
    else { el.style.color = isError ? '#c0392b' : ''; el.style.fontWeight = ''; }
  }

  function fmtSyncTime(iso) {
    if (!iso) return '아직 없음';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '아직 없음';
    const p2 = n => String(n).padStart(2, '0');
    const diffMin = Math.round((Date.now() - d.getTime()) / 60000);
    const rel = diffMin < 1 ? '방금' : (diffMin < 60 ? diffMin + '분 전' : (diffMin < 1440 ? Math.round(diffMin / 60) + '시간 전' : Math.round(diffMin / 1440) + '일 전'));
    return `${d.getFullYear()}.${p2(d.getMonth() + 1)}.${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())} · ${rel}`;
  }

  async function renderSync() {
    if (!Sync) return;
    const on = Sync.signedIn();
    const out = $('#syOut'), inn = $('#syIn');
    if (!out || !inn) return;
    out.hidden = on;
    inn.hidden = !on;
    $('#syPill').textContent = on ? '켜짐' : '꺼짐';
    if (!on) return;
    $('#syWho').textContent = Sync.userEmail() || '-';
    const st = await Sync.status();
    const offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
    if (st.allowed === false) {
      $('#syState').textContent = '허용되지 않은 계정 — 동기화 중지(기기 기록은 그대로)';
    } else {
      $('#syState').textContent = offline ? '오프라인 (변경은 기기에 쌓였다가 연결되면 올라갑니다)' : (st.pending ? `대기 ${st.pending}건` : '최신');
    }
    $('#syLast').textContent = fmtSyncTime(st.lastSyncAt);
    const localEl = $('#syLocal');
    if (localEl) {
      try { localEl.textContent = (await Store.allReceipts()).length + '건'; } catch (e) { localEl.textContent = '-'; }
    }
    const cbtn = $('#syConflicts');
    if (cbtn) {
      cbtn.hidden = !st.conflicts;
      const lab = cbtn.querySelector('span');
      if (lab) lab.textContent = `충돌 ${st.conflicts}건 확인`;
    }
    const manEl = $('#syManifest');
    if (manEl) {
      try {
        const man = await Sync.manifests();
        const stale = man.filter(m => m.stale || m.invalidated_at);
        manEl.textContent = !man.length ? '없음' : (stale.length ? `${stale.map(m => m.month).join(', ')} 재보관 필요` : `${man.length}개월 정상`);
      } catch (e) { manEl.textContent = '-'; }
    }
    renderAdmin();
  }
  /** 충돌 보관함 — 두 판을 모두 보여 주고 사용자가 고른다 */
  async function showConflicts() {
    const list = await Sync.conflicts();
    if (!list.length) { toast('충돌이 없습니다.'); return; }
    const c = list[0];
    const mine = c.mine || {};
    const th = c.theirs;
    const line = (o, del) => `${escapeHtml(o.vendor || '(상호 없음)')} · ${won(Number(o.amount) || 0)}${del ? ' · 삭제' : ''}`;
    dialog('동기화 충돌', `<p>같은 지출을 두 기기에서 서로 다르게 고쳐서 어느 쪽을 남길지 정해야 합니다. <strong>두 내용 모두 지금 보관되어 있으니 잃는 내용은 없습니다.</strong></p>
      <div class="info-row"><span>이 기기</span><span>${line(mine, mine.deleted)}</span></div>
      <div class="info-row"><span>서버(다른 기기)</span><span>${th ? line(th, th.deleted) : '없음'}</span></div>
      ${list.length > 1 ? `<p class="hint">남은 충돌 ${list.length - 1}건은 이어서 확인할 수 있습니다.</p>` : ''}`, [
      { label: '나중에', kind: 'default' },
      { label: '서버 것으로 맞추기', onClick: async () => {
        try { await Sync.resolveConflict(c.id, 'server'); toast('서버 내용으로 맞췄습니다.'); } catch (e) { toast('실패: ' + e.message); }
        renderSync(); if (state.tab === 'list') renderList(); else if (state.tab === 'home') renderHome();
        if ((await Store.confCount())) showConflicts();
      } },
      { label: '내 것으로 올리기', kind: 'primary', onClick: async () => {
        try { await Sync.resolveConflict(c.id, 'mine'); toast('이 기기 내용으로 확정했습니다.'); } catch (e) { toast('실패: ' + e.message); }
        renderSync(); if (state.tab === 'list') renderList(); else if (state.tab === 'home') renderHome();
        if ((await Store.confCount())) showConflicts();
      } }
    ]);
  }

  let syncRunning = false;
  let staleToastAt = 0;
  async function autoSync(why) {
    if (!Sync || !Sync.signedIn() || syncRunning) return;
    syncRunning = true;
    try {
      const res = await Sync.sync();
      if (res && res.ok) {
        if (why !== 'boot' && (res.applied || res.pushed)) toast(`동기화했습니다. (올림 ${res.pushed} · 받음 ${res.applied})`, 2600);
        if (res.conflicts) toast(`충돌 ${res.conflicts}건 — 설정에서 어느 쪽을 남길지 골라 주세요.`, 3600);
        if (res.stale && res.stale.length && Date.now() - staleToastAt > 60000) {
          staleToastAt = Date.now();
          toast(`${res.stale.join(', ')} 보관 대장이 무효화되었습니다. 재보관이 필요합니다.`, 4200);
        }
        if (res.applied || res.conflicts) { if (state.tab === 'list') renderList(); else if (state.tab === 'home') renderHome(); }
      } else if (res && res.reason === 'not-allowed') {
        toast('이 계정은 허용 목록에 없어 동기화하지 않습니다. 기기 기록은 그대로입니다.', 4200);
      }
      if (state.tab === 'settings') renderSync();
    } finally { syncRunning = false; }
  }

  async function afterLogin(info) {
    syncMsg('');
    if (info && info.switchedFrom) {
      // 다른 계정으로 바뀌면 화면·메모리에 남은 이전 계정 값이 없도록 새로 연다.
      toast('계정을 바꿨습니다. 이전 계정 기록은 이 기기에 그대로 있습니다.', 3600);
      setTimeout(() => location.reload(), 700);
      return;
    }
    settings = Store.loadSettings();
    fillSettingsInputs();
    renderLearning();
    renderSync();
    if (info && info.allowed === false) {
      syncMsg('이 계정은 허용 목록에 없습니다. 관리자에게 허용 이메일 추가를 요청해 주세요(동기화는 멈춥니다).', true);
      return;
    }
    toast('로그인했습니다. 동기화를 시작합니다.', 2600);
    await autoSync('login');
    const before = await Store.allReceipts();     // 로그인 직후, 이 기기에만 있던 기록
    if (before.length) {
      const imgs = before.reduce((n, r) => n + (r.images || []).length, 0);
      dialog('이 기기 기록을 클라우드에 올릴까요?', `<p>이 기기에 이미 저장된 지출 <strong>${before.length}건</strong> · 사진 <strong>${imgs}장</strong>이 있습니다.</p>
        <p style="margin-top:8px">클라우드에 같은 기록이 없거나 이 기기 기록이 더 최신이면 그 기록만 올립니다. 이미 있는 기록은 덮어쓰지 않습니다.</p>`,
        [{ label: '나중에', kind: 'default' },
         { label: '올리기', kind: 'primary', onClick: async () => {
           try {
             toast('올리는 중…', 8000);
             const r = await Sync.migrateLocal();
             toast(`이 기기 기록 ${r.pushed}건을 올렸습니다.` + (r.left ? ` (남은 ${r.left}건은 다음 동기화에서)` : '') + (r.conflicts ? ` · 충돌 ${r.conflicts}건` : ''), 4200);
             renderSync();
           } catch (e) { toast('올리기 실패: ' + e.message, 4000); }
         } }]);
    }
  }

  function bindSync() {
    if (!Sync) return;
    const login = $('#syLogin'), signup = $('#sySignup');
    if (!login) return;
    const creds = () => ({ email: ($('#syEmail').value || '').trim(), pw: $('#syPw').value || '' });
    const busy = on => { login.disabled = on; signup.disabled = on; login.textContent = on ? '처리 중…' : '로그인'; };

    const doLogin = async (c) => {
      busy(true);
      try {
        const info = await Sync.signIn(c.email, c.pw);
        const pwEl = $('#syPw'); if (pwEl) pwEl.value = '';
        await afterLogin(info);
      } catch (e) {
        /* v2.3.5: 이메일 미인증은 비밀번호 오류가 아니라고 정확히 알려 준다 */
        if ((Sync.isEmailUnconfirmed && Sync.isEmailUnconfirmed(e)) || e.emailUnconfirmed) {
          syncMsg((Sync && Sync.EMAIL_UNCONFIRMED) || '이메일 인증이 아직 완료되지 않았습니다. 메일함(스팸함 포함)의 인증 링크를 먼저 눌러 주세요.', 'info');
        } else {
          syncMsg(e.status === 400 ? '이메일 또는 비밀번호가 맞지 않습니다.' : ('로그인 실패: ' + e.message), true);
        }
      } finally { busy(false); }
    };

    login.addEventListener('click', async () => {
      const c = creds();
      if (!c.email || c.email.indexOf('@') < 0) return syncMsg('이메일을 확인해 주세요.', true);
      if (!c.pw) return syncMsg('비밀번호를 입력해 주세요.', true);
      // v2.1: 다른 계정으로 바뀌는 경우 — 이 기기의 기존 계정 기록을 잃지 않도록 먼저 알린다
      let info = null;
      try { info = await Sync.switchInfo(); } catch (e) { info = null; }
      const switching = !!(info && info.owner && info.currentEmail &&
        info.currentEmail.toLowerCase() !== c.email.toLowerCase());
      if (switching) {
        dialog('다른 계정으로 로그인', `<p>지금 이 기기는 <strong>${escapeHtml(info.currentEmail)}</strong> 계정으로 쓰고 있고, 그 기록이 <strong>${info.receipts}건</strong> 있습니다${info.pending ? ` (아직 클라우드에 못 올린 ${info.pending}건 포함)` : ''}.</p>
          <p style="margin-top:8px">이 기록은 <strong>이 기기에 그대로 남고</strong>, 새 계정 화면에는 보이지도 새 계정 클라우드로 올라가지도 않습니다. 나중에 원래 계정으로 로그인하면 그대로 이어서 씁니다.</p>
          <p class="hint">기기를 넘기거나 저장공간을 비울 예정이면 먼저 백업을 받아 두세요.</p>`, [
          { label: '취소', kind: 'default' },
          { label: '백업 받기', onClick: () => backup() },
          { label: '이 계정으로 로그인', kind: 'primary', onClick: () => doLogin(c) }
        ]);
        return;
      }
      await doLogin(c);
    });

    signup.addEventListener('click', async () => {
      const c = creds();
      if (!c.email || c.email.indexOf('@') < 0) return syncMsg('이메일을 확인해 주세요.', true);
      if (c.pw.length < 8) return syncMsg('비밀번호는 8자 이상으로 정해 주세요.', true);
      busy(true);
      try {
        const info = await Sync.signUp(c.email, c.pw);
        const pwEl = $('#syPw'); if (pwEl) pwEl.value = '';
        await afterLogin(info);
      } catch (e) {
        if (e && e.info && e.emailUnconfirmed) {
          // 가입은 접수됨 — 실패가 아니라 인증 안내라서 빨간 오류로 보이지 않게 한다
          syncMsg(e.message, 'info');
        } else if (Sync.isEmailUnconfirmed && Sync.isEmailUnconfirmed(e)) {
          syncMsg((Sync.EMAIL_UNCONFIRMED) || '이메일 인증이 아직 완료되지 않았습니다. 메일함(스팸함 포함)의 인증 링크를 먼저 눌러 주세요.', 'info');
        } else {
          syncMsg(/already|registered|exists/i.test(e.message) ? '이미 가입된 이메일입니다. 로그인해 주세요.' : ('가입 실패: ' + e.message), true);
        }
      } finally { busy(false); }
    });

    const confBtn = $('#syConflicts');
    if (confBtn) confBtn.addEventListener('click', () => showConflicts());

    $('#syNow').addEventListener('click', async () => {
      toast('동기화 중…', 3000);
      await autoSync('manual');
      const st = await Sync.status();
      toast(st.pending ? `동기화했습니다. 대기 ${st.pending}건` : '동기화 완료', 2600);
      renderSync();
    });

    $('#syMigrate').addEventListener('click', () => {
      Store.allReceipts().then(local => {
        dialog('이 기기 데이터 올리기', `<p>이 기기의 지출 ${local.length}건을 클라우드에 올립니다. 사진은 줄인 사본으로 함께 올라갑니다.</p><p style="margin-top:8px">클라우드에 이미 있는 기록은 이 기기 것이 더 최신일 때만 덮어씁니다.</p>`, [
          { label: '취소', kind: 'default' },
          { label: '올리기', kind: 'primary', onClick: async () => {
            try {
              toast('올리는 중…', 8000);
              const r = await Sync.migrateLocal();
              toast(`올렸습니다: ${r.pushed}건` + (r.left ? ` · 남은 ${r.left}건` : ''), 4000);
              renderSync();
            } catch (e) { toast('올리기 실패: ' + e.message, 4000); }
          } }
        ]);
      });
    });

    $('#syLogout').addEventListener('click', () => {
      dialog('로그아웃', '<p>이 기기에서만 클라우드 연결을 해제합니다. 기기에 저장된 지출·사진은 그대로 남고, 클라우드의 기록도 지워지지 않습니다.</p><p style="margin-top:8px">기록은 이 계정 것으로 표시된 채 남아, 다른 계정으로 로그인해도 섞이지 않습니다.</p>', [
        { label: '취소', kind: 'default' },
        { label: '로그아웃', kind: 'danger', onClick: async () => { await Sync.signOut(); renderSync(); toast('로그아웃했습니다.'); } }
      ]);
    });
  }

  function renderLearning() {
    const vhost = $('#stLearnVendorList');
    const chost = $('#stLearnCatList');
    if (!vhost || !chost || !window.CELearn) return;
    const vendors = window.CELearn.listVendors();
    const cats = window.CELearn.listCategories();
    const vCount = $('#stLearnVendorCount');
    const cCount = $('#stLearnCatCount');
    if (vCount) vCount.textContent = `${vendors.length}개`;
    if (cCount) cCount.textContent = `${cats.length}개`;

    if (!vendors.length) {
      vhost.innerHTML = '<div class="empty small"><strong>상호명 보정 기록이 없습니다</strong>인식된 상호를 고쳐 저장하면 여기에 쌓입니다.</div>';
    } else {
      vhost.innerHTML = vendors.map(v => `<div class="learn-item">
        <div class="li-main">
          <div class="li-top"><span class="li-vendor">${escapeHtml(v.vendor || v.ocrVendor || '상호')}</span>
            <span class="li-count">${v.vendorFix || 1}회</span></div>
          <div class="li-sub">원본 “${escapeHtml(v.ocrVendor || '')}” → ${escapeHtml(v.vendor || '')} · ${escapeHtml(String(v.updatedAt || '').slice(0, 10))}</div>
        </div>
        <button class="icon-btn" type="button" data-vendor-del="${escapeHtml(v.id)}" aria-label="상호 규칙 삭제"><svg class="ic"><use href="#ic-close"/></svg></button>
      </div>`).join('');
    }

    if (!cats.length) {
      chost.innerHTML = '<div class="empty small"><strong>분류 학습 기록이 없습니다</strong>항목을 고쳐 저장하면 업체별로 쌓입니다.</div>';
    } else {
      chost.innerHTML = cats.map(c => `<div class="learn-item">
        <div class="li-main">
          <div class="li-top"><span class="li-vendor">${escapeHtml(c.vendor || c.id)}</span>
            ${c.conflict ? '<span class="li-count" style="background:#FFF3D6;color:#8A5A00">분류 갈림</span>' : `<span class="li-count">${c.total}회</span>`}</div>
          <div class="li-sub">${c.items.map(i => {
            const item = ITEM_BY_ID[i.itemId];
            return `${escapeHtml(item ? item.name : i.itemId)} ${i.count}회`;
          }).join(' · ')}${c.conflict ? ' — 자동 적용하지 않습니다' : ''}</div>
        </div>
        <button class="icon-btn" type="button" data-cat-del="${escapeHtml(c.id)}" aria-label="분류 기록 삭제"><svg class="ic"><use href="#ic-close"/></svg></button>
      </div>`).join('');
    }

    vhost.querySelectorAll('[data-vendor-del]').forEach(b => b.addEventListener('click', () => {
      window.CELearn.removeVendor(b.dataset.vendorDel);
      renderLearning();
      toast('상호 보정 기록을 지웠습니다.');
    }));
    chost.querySelectorAll('[data-cat-del]').forEach(b => b.addEventListener('click', () => {
      window.CELearn.removeCategory(b.dataset.catDel);
      renderLearning();
      toast('분류 학습 기록을 지웠습니다.');
    }));
  }

  /** 인식 결과에 학습이 적용되면 근거 배지, 분류가 갈리면 후보를 보여 준다 */
  function renderLearnInfo(learning) {
    const box = $('#regLearnInfo');
    if (!box) return;
    const applied = learning && learning.applied ? learning.applied : [];
    const conflict = learning && (learning.conflict || learning.learningConflict);
    if (!applied.length && !conflict) { box.hidden = true; box.innerHTML = ''; return; }
    let html = '';
    if (applied.length) {
      html += `<div class="learn-badge"><svg class="ic" width="14" height="14"><use href="#ic-check"/></svg>학습 적용 · ${escapeHtml(applied.join('·'))}</div>`;
    }
    if (conflict && conflict.candidates && conflict.candidates.length) {
      html += `<div style="margin-top:8px;font-size:13px;color:#6B5A00"><strong>이 상호는 분류 이력이 갈려 있습니다.</strong><br>예전에 ${conflict.candidates.map(c => {
        const it = ITEM_BY_ID[c.itemId];
        return `${escapeHtml(it ? it.name : c.itemId)} ${c.count}회`;
      }).join(' · ')}로 기록됐습니다. 이번 건의 분류를 골라 주세요.</div>`;
      html += `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px">` + conflict.candidates.map(c => {
        const it = ITEM_BY_ID[c.itemId];
        return `<button class="btn small" type="button" data-conflict-pick="${escapeHtml(c.itemId)}">${escapeHtml(it ? it.name : c.itemId)}</button>`;
      }).join('') + '</div>';
    }
    box.hidden = false;
    box.innerHTML = html;
    box.querySelectorAll('[data-conflict-pick]').forEach(b => b.addEventListener('click', () => {
      setRegItem(b.dataset.conflictPick);
      toast('분류를 적용했습니다.');
    }));
  }

  async function renderSettings() {
    fillSettingsInputs();
    renderLearning();
    renderSync();
    renderAdmin();
    const est = await Store.storageEstimate();
    $('#stStorage').textContent = est ? `${bytesText(est.usage)} 사용` : '알 수 없음';
    const lb = $('#stLastBackup');
    if (lb) {
      if (!settings.lastBackupAt) {
        lb.textContent = '아직 없음';
      } else {
        const d = new Date(settings.lastBackupAt);
        const days = Math.floor((Date.now() - d.getTime()) / 86400000);
        const p2 = n => String(n).padStart(2, '0');
        lb.textContent = `${d.getFullYear()}.${p2(d.getMonth() + 1)}.${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}` + (days >= 14 ? ` · ${days}일 전` : (days <= 0 ? ' · 오늘' : ` · ${days}일 전`));
        if (days >= 14) lb.classList.add('stale'); else lb.classList.remove('stale');
      }
    }
  }

  /* ================= v2.3.0: 관리자 전용 메뉴 =================
     로그인한 계정이 관리자 이메일일 때만 설정 화면 하단에 카드가 보인다.
     (비로그인·다른 계정에서는 DOM 에 hidden 이 걸리고 내용도 채우지 않는다.) */
  const ADMIN_EMAIL = 'leejuseong960117@gmail.com';
  let admBusy = false;

  function isAdmin() {
    if (!Sync || !Sync.signedIn || !Sync.signedIn()) return false;
    return String(Sync.userEmail() || '').toLowerCase() === ADMIN_EMAIL;
  }

  function admMsg(text, isError) {
    const el = $('#admMsg');
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || '';
    el.style.color = isError ? '#c0392b' : '';
  }

  function admErrText(e) {
    const code = (e && (e.code || (e.body && e.body.code))) || '';
    const status = e && e.status;
    if (status === 401 || status === 403 || code === '42501') {
      return '허용 목록에 접근할 권한이 없습니다. Supabase에 관리자 정책(1회)을 적용해야 합니다 — supabase/migration_v230_admin.sql 참고.';
    }
    return '허용 목록을 읽지 못했습니다: ' + ((e && e.message) || '알 수 없는 오류');
  }

  function admRowHtml(row) {
    const email = String(row.email || '');
    const mine = email.toLowerCase() === ADMIN_EMAIL;
    const note = row.note ? String(row.note) : '';
    return `<div class="adm-row">
      <span class="adm-mail"><strong>${escapeHtml(email)}</strong>${note ? `<span class="adm-note">${escapeHtml(note)}</span>` : ''}${mine ? '<span class="tag cs-tag">관리자</span>' : ''}</span>
      <button class="btn small ghost" type="button" data-adm-del="${escapeHtml(email)}" ${mine ? 'disabled title="관리자 본인 계정은 삭제할 수 없습니다"' : ''}>${mine ? '삭제 불가' : '삭제'}</button>
    </div>`;
  }

  async function renderAdmin() {
    const card = $('#admCard');
    if (!card) return;
    const on = isAdmin();
    card.hidden = !on;
    if (!on) {
      $('#admList').innerHTML = '';
      admMsg('');
      return;
    }
    /* 이 기기 현황 요약 */
    try {
      const est = await Store.storageEstimate();
      $('#admStorage').textContent = est ? `${bytesText(est.usage)} / ${bytesText(est.quota)}` : '알 수 없음';
    } catch (e) { $('#admStorage').textContent = '알 수 없음'; }
    try {
      const rows = await Store.allReceipts();
      const photos = rows.reduce((n, r) => n + ((r.images || []).length), 0);
      $('#admData').textContent = `${rows.length}건 · 사진 ${photos}장`;
    } catch (e) { $('#admData').textContent = '-'; }

    if (admBusy) return;
    admBusy = true;
    try {
      const list = await Sync.adminListAllowed();
      $('#admCount').textContent = `${list.length}개`;
      $('#admList').innerHTML = list.length ? list.map(admRowHtml).join('')
        : '<p class="hint">허용 목록이 비어 있습니다.</p>';
      $('#admList').querySelectorAll('[data-adm-del]').forEach(b => b.addEventListener('click', () => askAdmDelete(b.dataset.admDel)));
      const hasAdmin = list.some(r => String(r.email || '').toLowerCase() === ADMIN_EMAIL);
      admMsg(hasAdmin ? '' : '관리자 계정이 목록에 보이지 않습니다. Supabase에 관리자 정책(1회)을 적용했는지 확인해 주세요 — supabase/migration_v230_admin.sql.', !hasAdmin);
    } catch (e) {
      $('#admCount').textContent = '-';
      $('#admList').innerHTML = '';
      admMsg(admErrText(e), true);
    } finally {
      admBusy = false;
    }
  }

  async function addAdmEmail() {
    const email = ($('#admEmail').value || '').trim().toLowerCase();
    const note = ($('#admNote').value || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return admMsg('이메일 형식을 확인해 주세요.', true);
    if (!isAdmin()) return admMsg('관리자 계정으로 로그인했을 때만 추가할 수 있습니다.', true);
    const btn = $('#admAdd');
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '추가 중…';
    try {
      await Sync.adminAddAllowed(email, note);
      $('#admEmail').value = '';
      $('#admNote').value = '';
      admBusy = false;
      await renderAdmin();
      admMsg(`${email} 계정을 허용 목록에 추가했습니다.`);
    } catch (e) {
      console.error(e);
      const dup = e && (e.status === 409 || e.code === '23505');
      admMsg(dup ? '이미 허용 목록에 있는 이메일입니다.' : admErrText(e), true);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  function askAdmDelete(email) {
    if (String(email).toLowerCase() === ADMIN_EMAIL) {
      admMsg('관리자 본인 계정은 삭제할 수 없습니다.', true);
      return;
    }
    dialog('허용 계정 삭제', `<p><strong>${escapeHtml(email)}</strong> 계정을 허용 목록에서 지웁니다.</p><p style="margin-top:8px">이 계정은 앱에 로그인해도 자료를 읽거나 저장할 수 없게 됩니다.</p>`, [
      { label: '취소', kind: 'default' },
      { label: '삭제', kind: 'danger', onClick: async () => {
        try {
          await Sync.adminDelAllowed(email);
          admBusy = false;
          await renderAdmin();
          admMsg(`${email} 계정을 삭제했습니다.`);
        } catch (e) {
          console.error(e);
          admMsg(admErrText(e), true);
        }
      } }
    ]);
  }

  function downloadBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }

  function backupFileName(encrypted) {
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    return `정산품의서_백업${encrypted ? '_암호' : ''}_${stamp}.json`;
  }

  /** 백업 내보내기 — 일반 또는 암호화 선택 */
  function backup() {
    dialog('백업 내보내기', `<p>지출·영수증 사진·설정·학습 기록과 <strong>일괄 등록 대기 항목(사진 포함)</strong>을 한 파일로 저장합니다.</p>
      <p style="margin-top:8px">비밀번호를 걸면 파일을 열 수 없도록 암호화합니다(Web Crypto AES-GCM-256). 비밀번호는 어디에도 저장되지 않으니 잊지 마세요.</p>`, [
      { label: '취소', kind: 'default' },
      { label: '일반 백업', kind: 'default', onClick: () => plainBackupWarning() },
      { label: '암호 걸어 백업', kind: 'primary', onClick: () => askBackupPassword() }
    ]);
  }

  /** 평문 백업 전 경고 — 상호·금액·카드 끝 4자리·영수증 사진이 암호 없이 들어간다는 사실을 먼저 알린다 */
  async function plainBackupWarning() {
    let n = 0, imgs = 0;
    try {
      const rows = await Store.allReceipts();
      n = rows.length;
      imgs = rows.reduce((k, r) => k + ((r.images || []).length), 0);
    } catch (e) { n = 0; }
    if (!n && !imgs) return doBackup('');           // 저장된 지출이 없으면 경고 없이 진행
    dialog('일반 백업은 암호가 없습니다', `<p>이 파일은 <strong>암호화하지 않은 평문</strong>입니다. 누구든 열어서 내용을 볼 수 있습니다.</p>
      <p style="margin-top:8px">들어가는 개인정보·결제정보: 상호명 ${n}건 · 지출 금액 · 승인번호 · 카드 끝 4자리 · 영수증 사진 ${imgs}장 · 작성자 이름 · PIN 해시</p>
      <p style="margin-top:8px">메신저·메일로 보내거나 공용 컴퓨터에 두지 마세요. 남에게 보이면 안 되는 파일이면 <strong>암호 걸어 백업</strong>을 쓰세요.</p>`, [
      { label: '취소', kind: 'default' },
      { label: '암호 걸어 백업', kind: 'default', onClick: () => askBackupPassword() },
      { label: '확인 후 저장', kind: 'primary', onClick: () => doBackup('') }
    ]);
  }

  function askBackupPassword() {
    dialog('암호화 백업', `<label class="field"><span class="field-label">비밀번호 (8자 이상)</span>
        <input id="bkPw1" type="password" autocomplete="new-password" placeholder="복원할 때 사용할 암호"></label>
      <label class="field" style="margin-top:10px"><span class="field-label">비밀번호 확인</span>
        <input id="bkPw2" type="password" autocomplete="new-password"></label>
      <p class="hint" style="margin-top:8px">이 비밀번호를 잊으면 백업 파일을 다시 열 수 없습니다. 앱은 비밀번호를 저장하지 않습니다.</p>`, [
      { label: '취소', kind: 'default' },
      { label: '암호화 저장', kind: 'primary', onClick: () => {
        const a = $('#bkPw1') ? $('#bkPw1').value : '';
        const b = $('#bkPw2') ? $('#bkPw2').value : '';
        if (a.length < 8) return toast('비밀번호는 8자 이상으로 정해 주세요.');
        if (a !== b) return toast('비밀번호가 서로 다릅니다. 다시 확인해 주세요.');
        doBackup(a);
      } }
    ]);
  }

  async function doBackup(password) {
    toast(password ? '암호화 백업을 만드는 중…' : '백업을 만드는 중…', 5000);
    try {
      const out = await Store.exportBackup({ password: password || '' });
      downloadBlob(out.blob, backupFileName(out.encrypted));
      settings = Store.saveSettings({ lastBackupAt: new Date().toISOString(), backupNoticeSnooze: null });
      const c = out.counts || {};
      toast(`${out.encrypted ? '암호화 백업' : '백업'} 저장 완료 · 지출 ${c.receipts || 0}건 · 대기 ${c.queue || 0}장 · ${bytesText(out.bytes || 0)}`, 4200);
      updateBackupNotice();
      if (state.tab === 'settings') renderSettings();
    } catch (e) {
      dialog('백업 실패', `<p>${escapeHtml(e.message || '알 수 없는 오류')}</p><p style="margin-top:8px">기존 데이터는 그대로 있습니다.</p>`, [{ label: '확인', kind: 'primary' }]);
    }
  }

  function restore(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { handleRestoreText(String(reader.result || '')); };
    reader.onerror = () => toast('파일을 읽지 못했습니다.');
    reader.readAsText(file);
  }

  /** 파일 종류 확인 → (암호화면 암호 입력) → 복호화·무결성 검증 → 모드 선택 */
  async function handleRestoreText(text, password) {
    const kind = Store.backupKind ? Store.backupKind(text) : 'plain';
    if (kind === 'corrupt') {
      dialog('백업 파일을 읽을 수 없음', `<p>파일이 손상되었거나 이 앱의 백업 파일이 아닙니다.</p>
        <p style="margin-top:8px"><strong>지금 기기의 지출·사진·설정은 그대로 있습니다.</strong></p>`, [{ label: '확인', kind: 'primary' }]);
      return;
    }
    if (kind === 'encrypted' && !password) return askRestorePassword(text);
    let parsed;
    try {
      parsed = await Store.parseBackup(text, password || '');
    } catch (err) {
      if (err.code === 'BAD_PASSWORD') {
        dialog('암호가 맞지 않습니다', `<p>입력한 암호로 백업을 열 수 없습니다.</p><p style="margin-top:8px"><strong>기존 데이터는 그대로 있습니다.</strong></p>`, [
          { label: '취소', kind: 'default' },
          { label: '다시 입력', kind: 'primary', onClick: () => askRestorePassword(text) }
        ]);
        return;
      }
      if (err.code === 'NEED_PASSWORD') return askRestorePassword(text);
      dialog('복원할 수 없습니다', `<p>${escapeHtml(err.message || '백업을 열 수 없습니다.')}</p>
        <p style="margin-top:8px"><strong>기존 데이터는 하나도 바뀌지 않았습니다.</strong></p>`, [{ label: '확인', kind: 'primary' }]);
      return;
    }
    const images = parsed.records.reduce((n, r) => n + (r.images || []).length, 0);
    const info = `지출 ${parsed.records.length}건 · 사진 ${images}장 · 일괄 대기 ${parsed.queue.length}장` + (parsed.encrypted ? ' · 암호화 백업' : '');
    dialog('백업 불러오기', `<p>${escapeHtml(info)}</p><p style="margin-top:8px">기존 기록에 추가할까요, 아니면 모두 지우고 백업 내용으로 바꿀까요?</p>`, [
      { label: '취소', kind: 'default' },
      { label: '추가', kind: 'default', onClick: async () => { await doRestore(parsed, 'append'); } },
      { label: '모두 바꾸기', kind: 'primary', onClick: async () => { await doRestore(parsed, 'replace'); } }
    ]);
  }

  function askRestorePassword(text) {
    dialog('암호 입력', `<p>암호화된 백업입니다. 백업할 때 정한 비밀번호를 입력해 주세요.</p>
      <label class="field" style="margin-top:10px"><span class="field-label">비밀번호</span>
        <input id="rsPw" type="password" autocomplete="off" autofocus></label>`, [
      { label: '취소', kind: 'default' },
      { label: '열기', kind: 'primary', onClick: () => {
        const pw = $('#rsPw') ? $('#rsPw').value : '';
        if (!pw) return toast('비밀번호를 입력해 주세요.');
        handleRestoreText(text, pw);
      } }
    ]);
  }

  async function doRestore(parsed, mode) {
    try {
      const n = await Store.applyBackup(parsed, mode);
      settings = Store.loadSettings();
      fillSettingsInputs();
      fillApprovalDefaults();
      renderLearning();
      const parts = [`지출 ${n.receipts}건`];
      if (n.queue) parts.push(`일괄 대기 ${n.queue}장`);
      if (n.learning) parts.push(`학습 ${n.learning}개`);
      toast(`${parts.join(' · ')}을 불러왔습니다.`, 3600);
      if (state.tab === 'list') renderList(); else if (state.tab === 'home') renderHome();
      checkBatchResume();
    } catch (err) {
      console.error(err);
      dialog('복원 실패', `<p>${escapeHtml(err.message || '복원하지 못했습니다.')}</p><p style="margin-top:8px"><strong>기존 데이터는 그대로 있습니다.</strong></p>`, [{ label: '확인', kind: 'primary' }]);
    }
  }

  function wipe() {
    const cloud = !!(Sync && Sync.signedIn());
    dialog('모든 데이터 삭제', '<p>등록한 지출·영수증 사진·설정이 모두 삭제됩니다. 되돌릴 수 없습니다.</p><p style="margin-top:8px">먼저 JSON 백업을 받아 두는 것을 권합니다.</p>' +
      (cloud ? '<p style="margin-top:8px"><strong>클라우드에 동기화된 기록도 함께 삭제 표시되어 아이폰·PC에서도 빠집니다.</strong></p>' : ''), [
      { label: '취소', kind: 'default' },
      { label: '모두 삭제', kind: 'danger', onClick: async () => {
        await Store.clearAll({ cloud: cloud });
        await Store.qClear();
        if (window.CELearn) window.CELearn.reset();
        settings = Store.resetSettings();
        fillSettingsInputs();
        fillApprovalDefaults();
        renderLearning();
        toast('삭제했습니다.');
        renderSettings();
        if (cloud) setTimeout(() => autoSync('wipe'), 300);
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
    $('#lockScreen').querySelector('h1').textContent = 'WorkMate 잠금';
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
    host.className = 'dlg-actions' + ((actions || []).length >= 3 ? ' three' : '');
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
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('./sw.js', { scope: './' }).then(reg => {
      reg.addEventListener('updatefound', () => { /* 새 버전은 다음 실행 때 반영 */ });
      updateOfflineState();
    }).catch(e => console.warn('SW 등록 실패', e));
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      updateOfflineState();
      // 업데이트로 새 서비스 워커가 이 화면을 넘겨받으면 한 번만 새로고침해 새 화면으로 바꾼다
      try {
        if (!hadController) return;
        if (sessionStorage.getItem('ce.swReloaded')) return;
        sessionStorage.setItem('ce.swReloaded', '1');
        location.reload();
      } catch (e) { /* 무시 */ }
    });
  }

  /* 시작 */
  document.addEventListener('DOMContentLoaded', init);
  if (document.readyState !== 'loading') init();

  // 테스트/디버그용
  window.__CE_APP = {
    state, get settings() { return settings; }, openRegister, openBatchRegister, switchTab, renderBuckets, buildForm,
    toast, dialog, closeDialog, setRegItem, duplicateCandidates, applyFieldConfidence,
    renderLinesPreview, updatePagePlan, currentLines, checkBatchResume, persistRegistration,
    backup, askBackupPassword, doBackup, handleRestoreText, doRestore, renderLearning, renderLearnInfo,
    openPhotoView, closePhotoView, editPhotoInView, addFiles,
    shareCurrentPhoto, photoShareName, shareableImage, dataUrlToBlob
  };
})();
