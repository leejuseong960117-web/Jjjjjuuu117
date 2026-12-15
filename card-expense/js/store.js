/* 저장소: 설정(localStorage) + 지출 내역·일괄 등록 큐(IndexedDB) · 백업/복원 */
(function () {
  'use strict';
  const { uid, monthOf, todayISO } = window.CE;

  const DEFAULT_SETTINGS = {
    author: '이주성',
    dept: '서비스팀',
    deptCustom: '',
    card4: '',
    approval: '',
    favorites: ['fuel', 'meal'],
    pin: null,
    pinEnabled: false,
    monthOverrides: {},
    lastMonth: monthOf(todayISO())
  };
  const DEPTS = ['서비스팀', '영업팀'];
  const SKEY = 'ce.settings.v1';

  let settings = null;
  function loadSettings() {
    if (settings) return settings;
    try {
      const raw = localStorage.getItem(SKEY);
      settings = raw ? Object.assign({}, DEFAULT_SETTINGS, JSON.parse(raw)) : Object.assign({}, DEFAULT_SETTINGS);
    } catch (e) {
      settings = Object.assign({}, DEFAULT_SETTINGS);
    }
    if (!Array.isArray(settings.favorites)) settings.favorites = DEFAULT_SETTINGS.favorites.slice();
    if (!settings.monthOverrides || typeof settings.monthOverrides !== 'object') settings.monthOverrides = {};
    return settings;
  }
  function saveSettings(patch) {
    settings = Object.assign(loadSettings(), patch || {});
    localStorage.setItem(SKEY, JSON.stringify(settings));
    return settings;
  }
  /** 저장된 설정을 지우고 기본값으로 되돌린다(메모리 캐시도 함께 초기화) */
  function resetSettings() {
    settings = null;
    try { localStorage.removeItem(SKEY); } catch (e) { /* noop */ }
    return loadSettings();
  }
  function effectiveDept(s) {
    s = s || loadSettings();
    return s.dept === '__custom' ? (s.deptCustom || '') : (s.dept || '');
  }
  function monthOverride(ym) {
    const s = loadSettings();
    if (!s.monthOverrides[ym]) s.monthOverrides[ym] = { amounts: {}, notes: {} };
    const mo = s.monthOverrides[ym];
    if (!mo.amounts) mo.amounts = {};
    if (!mo.notes) mo.notes = {};
    return mo;
  }
  function setMonthOverride(ym, patch) {
    const s = loadSettings();
    const cur = Object.assign({ amounts: {}, notes: {} }, s.monthOverrides[ym] || {});
    const next = Object.assign({}, cur, patch);
    if (patch && patch.amounts) next.amounts = Object.assign({}, cur.amounts, patch.amounts);
    if (patch && patch.notes) next.notes = Object.assign({}, cur.notes, patch.notes);
    s.monthOverrides[ym] = next;
    saveSettings({ monthOverrides: s.monthOverrides });
    return next;
  }

  /* ---------------- IndexedDB ---------------- */
  const DB_NAME = 'cardexpense';
  const DB_VER = 2;
  const STORE = 'receipts';
  const QSTORE = 'batchqueue';
  let dbp = null;

  function openDB() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        let st;
        if (!db.objectStoreNames.contains(STORE)) {
          st = db.createObjectStore(STORE, { keyPath: 'id' });
          st.createIndex('month', 'month', { unique: false });
          st.createIndex('date', 'date', { unique: false });
          st.createIndex('status', 'status', { unique: false });
          st.createIndex('idem', 'idem', { unique: false });
        } else {
          // 기존 v1.0/v1.1 데이터는 그대로 두고 인덱스만 보강한다
          st = req.transaction.objectStore(STORE);
          if (!st.indexNames.contains('idem')) st.createIndex('idem', 'idem', { unique: false });
        }
        if (!db.objectStoreNames.contains(QSTORE)) {
          db.createObjectStore(QSTORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { try { db.close(); } catch (e) { /* noop */ } dbp = null; };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('다른 탭에서 앱을 쓰고 있어 저장소를 열 수 없습니다. 이 탭만 남기고 다시 시도해 주세요.'));
    });
    return dbp;
  }
  /** 트랜잭션이 완전히 커밋된 뒤에 끝나는 작업 (중간에 앱이 닫혀도 이미 저장된 것이 유지되도록) */
  function txOp(name, mode, op) {
    return openDB().then(db => new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(name, mode); } catch (e) { return reject(e); }
      const store = tx.objectStore(name);
      let request = null, value;
      try {
        request = op(store);
      } catch (e) {
        try { tx.abort(); } catch (e2) { /* noop */ }
        return reject(e);
      }
      if (request) {
        request.onsuccess = () => { value = request.result; };
        request.onerror = () => { /* tx.onerror / onabort 에서 처리 */ };
      }
      tx.oncomplete = () => resolve(value);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('저장이 중단되었습니다. 다시 시도해 주세요.'));
    }));
  }
  function isQuotaError(e) {
    if (!e) return false;
    const name = e.name || '';
    const msg = String(e.message || '');
    return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      /quota|storage/i.test(msg) && /exceed|full|space/i.test(msg);
  }
  function quotaError(err) {
    const e = new Error('기기 저장공간이 부족해 저장하지 못했습니다.');
    e.name = 'QuotaExceededError';
    e.cause = err;
    return e;
  }

  async function putReceipt(rec) {
    const now = new Date().toISOString();
    const next = Object.assign({}, rec);
    if (!next.id) next.id = uid();
    if (!next.createdAt) next.createdAt = now;
    next.updatedAt = now;
    if (!next.month) next.month = monthOf(next.date);
    try {
      await txOp(STORE, 'readwrite', store => store.put(next));
    } catch (e) {
      if (isQuotaError(e)) throw quotaError(e);
      throw e;
    }
    return next;
    return next;
  }

  /** 멱등 저장: rec.idem 이 이미 저장된 기록과 같으면 새로 넣지 않고 기존 기록을 돌려준다. */
  async function putReceiptOnce(rec) {
    if (rec.idem) {
      const found = await findByIdem(rec.idem);
      if (found) return { record: found, created: false };
    }
    const saved = await putReceipt(rec);
    return { record: saved, created: true };
  }
  async function findByIdem(idem) {
    if (!idem) return null;
    try {
      const rows = await txOp(STORE, 'readonly', store => store.index('idem').getAll(idem));
      return rows && rows.length ? rows[0] : null;
    } catch (e) { return null; }
  }
  async function getReceipt(id) {
    return txOp(STORE, 'readonly', store => store.get(id));
  }
  async function deleteReceipt(id) {
    return txOp(STORE, 'readwrite', store => store.delete(id));
  }
  async function allReceipts() {
    const rows = await txOp(STORE, 'readonly', store => store.getAll());
    return (rows || []).sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }
  async function monthReceipts(ym, includeDrafts) {
    const rows = (await allReceipts()).filter(r => r.month === ym);
    return includeDrafts ? rows : rows.filter(r => r.status !== 'draft');
  }
  async function clearAll() {
    return txOp(STORE, 'readwrite', store => store.clear());
  }
  async function storageEstimate() {
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        return { usage: est.usage || 0, quota: est.quota || 0 };
      }
    } catch (e) { /* noop */ }
    return null;
  }

  /* ---------------- 일괄 등록 큐 (화면을 닫아도 남는 임시 상태) ---------------- */
  async function qPut(item) {
    if (!item || !item.id) return null;
    const rec = Object.assign({}, item, { savedAt: new Date().toISOString() });
    try {
      await txOp(QSTORE, 'readwrite', store => store.put(rec));
      return rec;
    } catch (e) {
      if (isQuotaError(e)) throw quotaError(e);
      throw e;
    }
  }
  async function qAll() {
    try {
      const rows = await txOp(QSTORE, 'readonly', store => store.getAll());
      return (rows || []).sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    } catch (e) { return []; }
  }
  async function qDelete(id) {
    try { await txOp(QSTORE, 'readwrite', store => store.delete(id)); } catch (e) { /* noop */ }
  }
  async function qClear() {
    try { await txOp(QSTORE, 'readwrite', store => store.clear()); } catch (e) { /* noop */ }
  }
  async function qCount() {
    try { return await txOp(QSTORE, 'readonly', store => store.count()); } catch (e) { return 0; }
  }

  function totals(rows) {
    const sum = { 식대: 0, 유류대: 0, 기타: 0, all: 0 };
    rows.forEach(r => {
      if (r.status === 'draft') return;
      const b = sum[r.bucket] != null ? r.bucket : '기타';
      sum[b] += Number(r.amount) || 0;
      sum.all += Number(r.amount) || 0;
    });
    return sum;
  }

  /* ---------------- 백업 / 복원 ---------------- */
  const BACKUP_VERSION = 2;

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }
  function dataURLToBlob(dataURL) {
    const [head, body] = String(dataURL).split(',');
    const mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
    const bin = atob(body || '');
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  async function exportBackup(opts) {
    opts = opts || {};
    const s = loadSettings();
    const rows = await allReceipts();
    const out = [];
    for (const r of rows) {
      const images = [];
      for (const img of (r.images || [])) {
        if (img instanceof Blob) images.push(await blobToDataURL(img));
        else images.push(img);
      }
      out.push(Object.assign({}, r, { images }));
    }
    const learning = (window.CELearn && window.CELearn.exportState) ? window.CELearn.exportState() : null;
    const payload = {
      app: 'CardExpense',
      version: BACKUP_VERSION,
      appVersion: (window.CE && window.CE.VERSION) || '1.2.0',
      exportedAt: new Date().toISOString(),
      // 설정은 PIN 해시·잠금 여부까지 그대로 담는다(복원 시 잠금 상태 재현)
      settings: {
        author: s.author, dept: s.dept, deptCustom: s.deptCustom, card4: s.card4,
        approval: s.approval, favorites: s.favorites, monthOverrides: s.monthOverrides,
        pin: s.pin || null, pinEnabled: !!s.pinEnabled, lastMonth: s.lastMonth || null
      },
      learning: learning,
      counts: { receipts: out.length, images: out.reduce((n, r) => n + (r.images || []).length, 0) },
      receipts: out
    };
    if (opts.includeQueue) {
      const q = await qAll();
      payload.queue = q.map(it => ({ id: it.id, seq: it.seq, status: it.status, fields: it.fields, text: it.text, thumb: it.thumb, hash: it.hash, createdAt: it.createdAt }));
    }
    return new Blob([JSON.stringify(payload)], { type: 'application/json' });
  }

  async function importBackup(text, mode) {
    const data = JSON.parse(text);
    if (!data || data.app !== 'CardExpense' || !Array.isArray(data.receipts)) throw new Error('백업 파일 형식이 아닙니다.');
    if (mode === 'replace') {
      await clearAll();
      await qClear();
      if (window.CELearn) window.CELearn.reset();
    }
    let n = 0;
    for (const r of data.receipts) {
      const rec = Object.assign({}, r);
      rec.images = (r.images || []).map(img => (typeof img === 'string' && img.indexOf('data:') === 0) ? dataURLToBlob(img) : img);
      if (!rec.id) rec.id = uid();
      if (mode !== 'replace') {
        rec.id = rec.id + '-' + Math.random().toString(36).slice(2, 6);
        rec.idem = null;
      }
      await putReceipt(rec);
      n++;
    }
    if (data.settings && mode === 'replace') {
      saveSettings({
        author: data.settings.author || DEFAULT_SETTINGS.author,
        dept: data.settings.dept || DEFAULT_SETTINGS.dept,
        deptCustom: data.settings.deptCustom || '',
        card4: data.settings.card4 || '',
        approval: data.settings.approval || '',
        favorites: data.settings.favorites || DEFAULT_SETTINGS.favorites,
        monthOverrides: data.settings.monthOverrides || {},
        pin: data.settings.pin || null,
        pinEnabled: !!data.settings.pinEnabled && !!data.settings.pin,
        lastMonth: data.settings.lastMonth || DEFAULT_SETTINGS.lastMonth
      });
    }
    let learned = 0;
    if (data.learning && window.CELearn) learned = window.CELearn.importState(data.learning, mode === 'replace' ? 'replace' : 'merge');
    return { receipts: n, learning: learned, settings: !!(data.settings && mode === 'replace') };
  }

  window.CEStore = {
    DEPTS, DEFAULT_SETTINGS, BACKUP_VERSION,
    loadSettings, saveSettings, resetSettings, effectiveDept,
    monthOverride, setMonthOverride,
    putReceipt, putReceiptOnce, findByIdem, getReceipt, deleteReceipt, allReceipts, monthReceipts, clearAll, storageEstimate, totals,
    qPut, qAll, qDelete, qClear, qCount, isQuotaError,
    exportBackup, importBackup, blobToDataURL, dataURLToBlob
  };
})();
