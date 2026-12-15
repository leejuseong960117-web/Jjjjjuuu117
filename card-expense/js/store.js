/* 저장소: 설정(localStorage) + 지출 내역(IndexedDB) · 백업/복원 */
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
  const DB_VER = 1;
  const STORE = 'receipts';
  let dbp = null;

  function openDB() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const st = db.createObjectStore(STORE, { keyPath: 'id' });
          st.createIndex('month', 'month', { unique: false });
          st.createIndex('date', 'date', { unique: false });
          st.createIndex('status', 'status', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  async function tx(mode) {
    const db = await openDB();
    return db.transaction(STORE, mode).objectStore(STORE);
  }
  function wrap(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function putReceipt(rec) {
    const now = new Date().toISOString();
    const next = Object.assign({}, rec);
    if (!next.id) next.id = uid();
    if (!next.createdAt) next.createdAt = now;
    next.updatedAt = now;
    if (!next.month) next.month = monthOf(next.date);
    const store = await tx('readwrite');
    await wrap(store.put(next));
    return next;
  }
  async function getReceipt(id) {
    const store = await tx('readonly');
    return wrap(store.get(id));
  }
  async function deleteReceipt(id) {
    const store = await tx('readwrite');
    return wrap(store.delete(id));
  }
  async function allReceipts() {
    const store = await tx('readonly');
    const rows = await wrap(store.getAll());
    return rows.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }
  async function monthReceipts(ym, includeDrafts) {
    const rows = (await allReceipts()).filter(r => r.month === ym);
    return includeDrafts ? rows : rows.filter(r => r.status !== 'draft');
  }
  async function clearAll() {
    const store = await tx('readwrite');
    return wrap(store.clear());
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

  async function exportBackup() {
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
    const payload = {
      app: 'CardExpense',
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: { author: s.author, dept: s.dept, deptCustom: s.deptCustom, card4: s.card4, approval: s.approval, favorites: s.favorites, monthOverrides: s.monthOverrides },
      receipts: out
    };
    return new Blob([JSON.stringify(payload)], { type: 'application/json' });
  }

  async function importBackup(text, mode) {
    const data = JSON.parse(text);
    if (!data || data.app !== 'CardExpense' || !Array.isArray(data.receipts)) throw new Error('백업 파일 형식이 아닙니다.');
    if (mode === 'replace') await clearAll();
    let n = 0;
    for (const r of data.receipts) {
      const rec = Object.assign({}, r);
      rec.images = (r.images || []).map(img => (typeof img === 'string' && img.indexOf('data:') === 0) ? dataURLToBlob(img) : img);
      if (!rec.id) rec.id = uid();
      if (mode !== 'replace') rec.id = rec.id + '-' + Math.random().toString(36).slice(2, 6);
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
        monthOverrides: data.settings.monthOverrides || {}
      });
    }
    return n;
  }

  window.CEStore = {
    DEPTS, DEFAULT_SETTINGS,
    loadSettings, saveSettings, effectiveDept,
    monthOverride, setMonthOverride,
    putReceipt, getReceipt, deleteReceipt, allReceipts, monthReceipts, clearAll, storageEstimate, totals,
    exportBackup, importBackup, blobToDataURL, dataURLToBlob
  };
})();
