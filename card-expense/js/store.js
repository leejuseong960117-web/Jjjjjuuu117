/* 저장소: 설정(localStorage) + 지출 내역·일괄 등록 큐(IndexedDB) · 백업/복원
   v2.1: 계정(ownerUserId) 격리 — 계정이 바뀌면 다른 계정의 기록·설정·학습은 읽히지도 올라가지도 않는다. */
(function () {
  'use strict';
  const { uid, monthOf, todayISO } = window.CE;

  const DEFAULT_SETTINGS = {
    author: '이주성',
    dept: '서비스1팀',            // v2.3.4: 기본 작성부서(회사 9개 부서 목록의 첫 칸)
    deptCustom: '',
    card4: '',
    approval: '',
    favorites: ['fuel', 'meal'],
    pin: null,
    pinEnabled: false,
    monthOverrides: {},
    lastMonth: monthOf(todayISO()),
    lastBackupAt: null,            // 마지막으로 백업 파일을 만든 시각(기기 안에만 기록)
    backupNoticeSnooze: null,      // 백업 안내를 잠시 숨긴 만료 시각
    /* v2.2.4: 내 도장 — 흰 배경을 지운 투명 PNG data URL(긴 변 240px 이내)과 그 크기 */
    stamp: '',
    stampW: 0,
    stampH: 0,
    stampOn: false,                // 도장을 등록하면 기본 ON
    /* v2.3.0: CS수당(지방 출장수당) 내역 — 설정과 같은 저장소·백업·클라우드 동기화를 그대로 쓴다 */
    allowances: [],
    /* v2.3.1: 달(YYYY-MM)별 CS수당 작성일자 직접 지정 — 없으면 그 달의 자동 계산값을 쓴다 */
    csWriteDates: {}
  };
  /* v2.3.4: 작성부서 기본 목록 9개 — 첫 칸이 기본값('서비스1팀')이고, 목록에 없는 부서는 화면에서 '직접 입력'으로 쓴다 */
  const DEPTS = ['서비스1팀', '서비스2팀', '서비스3팀', '영업1팀', '영업2팀', '구매생산부', '전략기획팀', '관리부', '연구소'];
  const SKEY_V1 = 'ce.settings.v1';        // v2.0 이하(계정 구분 없음) — v2.1에서 계정별 키로 옮긴다
  const SKEY_BASE = 'ce.settings.v2.';

  /* ---------------- 계정(소유자) 격리 ----------------
     · ownerUserId = 지금 이 기기에서 '누구의 데이터를 보고 쓰는지'
     · 로그인 전에는 ''(기기 로컬). 로그아웃해도 마지막 계정으로 남겨 둔다(그 계정의 오프라인 사용).
     · 다른 계정으로 로그인하면 소유자가 바뀌고, 이전 계정의 기록은 이 기기에 남지만
       새 계정 화면·동기화 대상에서는 완전히 빠진다. */
  const OKEY = 'ce.owner.v1';
  function owner() {
    try { return localStorage.getItem(OKEY) || ''; } catch (e) { return ''; }
  }
  function setOwner(id) {
    const v = id || '';
    try { if (v) localStorage.setItem(OKEY, v); else localStorage.removeItem(OKEY); } catch (e) { /* noop */ }
    settings = null;                       // 계정이 바뀌면 설정 캐시도 버린다(다른 계정 값이 남지 않도록)
    return metaSetRaw('owner', v);
  }
  function ownedBy(rec, o) {
    if (!rec) return false;
    return String(rec.owner == null ? '' : rec.owner) === (o === undefined ? owner() : String(o || ''));
  }
  function sKey() { return SKEY_BASE + (owner() || 'local'); }

  let settings = null;
  function loadSettings() {
    if (settings) return settings;
    const key = sKey();
    try {
      let raw = localStorage.getItem(key);
      if (raw == null) {
        // v2.0 이하 설정을 '처음 한 번만' 지금 계정의 설정으로 옮긴다.
        const legacy = localStorage.getItem(SKEY_V1);
        if (legacy != null) { raw = legacy; try { localStorage.setItem(key, legacy); localStorage.removeItem(SKEY_V1); } catch (e2) { /* noop */ } }
      }
      settings = raw ? Object.assign({}, DEFAULT_SETTINGS, JSON.parse(raw)) : Object.assign({}, DEFAULT_SETTINGS);
    } catch (e) {
      settings = Object.assign({}, DEFAULT_SETTINGS);
    }
    if (!Array.isArray(settings.favorites)) settings.favorites = DEFAULT_SETTINGS.favorites.slice();
    if (!settings.monthOverrides || typeof settings.monthOverrides !== 'object') settings.monthOverrides = {};
    if (!Array.isArray(settings.allowances)) settings.allowances = [];
    if (!settings.csWriteDates || typeof settings.csWriteDates !== 'object' || Array.isArray(settings.csWriteDates)) settings.csWriteDates = {};
    return settings;
  }
  function saveSettings(patch) {
    settings = Object.assign(loadSettings(), patch || {});
    localStorage.setItem(sKey(), JSON.stringify(settings));
    return settings;
  }
  /** 저장된 설정을 지우고 기본값으로 되돌린다(메모리 캐시도 함께 초기화). 지금 계정의 설정만 지운다. */
  function resetSettings() {
    settings = null;
    try { localStorage.removeItem(sKey()); } catch (e) { /* noop */ }
    return loadSettings();
  }
  /** 메모리 설정 캐시만 버린다(저장된 값은 건드리지 않는다) — 계정 전환 시 사용 */
  function clearSettingsCache() { settings = null; }
  /** 아직 계정이 없던 기록·대기열·충돌·설정·학습을 이 계정 것으로 확정한다(이 기기 첫 로그인). */
  async function claimAnonymous(uid) {
    const target = String(uid || '');
    if (!target) return { receipts: 0, queue: 0, outbox: 0, conflicts: 0 };
    const n = { receipts: 0, queue: 0, outbox: 0, conflicts: 0 };
    try {
      const rows = await allReceiptsRaw(true);
      for (const r of rows) {
        if (String(r.owner == null ? '' : r.owner) === '') {
          await txOp(STORE, 'readwrite', store => store.put(Object.assign({}, r, { owner: target })));
          n.receipts++;
        }
      }
      const qs = await txOp(QSTORE, 'readonly', store => store.getAll()).then(x => x || []);
      for (const q of qs) {
        if (String(q.owner == null ? '' : q.owner) === '') {
          await txOp(QSTORE, 'readwrite', store => store.put(Object.assign({}, q, { owner: target })));
          n.queue++;
        }
      }
      const ob = await outboxAllRaw();
      for (const it of ob) {
        if (String(it.owner == null ? '' : it.owner) === '') {
          await txOp(OBOX, 'readwrite', store => store.put(Object.assign({}, it, { owner: target })));
          n.outbox++;
        }
      }
      const cf = await txOp(CONF, 'readonly', store => store.getAll()).then(x => x || []);
      for (const c of cf) {
        if (String(c.owner == null ? '' : c.owner) === '') {
          await txOp(CONF, 'readwrite', store => store.put(Object.assign({}, c, { owner: target })));
          n.conflicts++;
        }
      }
    } catch (e) { /* 개별 실패는 넘어간다 */ }
    // 설정·학습: 'local' 키에 있던 값을 이 계정 키로 옮긴다.
    try {
      const targetKey = SKEY_BASE + target;
      const localKey = SKEY_BASE + 'local';
      if (localStorage.getItem(targetKey) == null) {
        const raw = localStorage.getItem(localKey);
        if (raw != null) { localStorage.setItem(targetKey, raw); localStorage.removeItem(localKey); }
      }
      if (window.CELearn && window.CELearn.storeKey) {
        try {
          const lk = 'ce.learning.v2.local', tk = 'ce.learning.v2.' + target;
          if (localStorage.getItem(tk) == null) {
            const raw = localStorage.getItem(lk);
            if (raw != null) { localStorage.setItem(tk, raw); localStorage.removeItem(lk); }
          }
        } catch (e2) { /* noop */ }
      }
    } catch (e) { /* noop */ }
    settings = null;
    return n;
  }

  /** 이 기기에 남아 있는 다른 계정의 흔적(기록·설정·학습) 요약 — 계정 전환 경고에 쓴다 */
  async function otherOwnerFootprint(targetOwner) {
    const target = String(targetOwner || '');
    const rows = await allReceiptsRaw(true);
    const mine = rows.filter(r => !ownedBy(r, target));
    const owners = {};
    mine.forEach(r => { const o = String(r.owner || 'local'); owners[o] = (owners[o] || 0) + 1; });
    const pend = (await outboxAllRaw()).filter(it => !ownedBy(it, target));
    let settingsCount = 0;
    let learnCount = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i) || '';
        if (k.indexOf(SKEY_BASE) === 0 && k !== SKEY_BASE + target) {
          const raw = localStorage.getItem(k);
          if (raw && raw !== '{}' && raw.indexOf('"card4":""') < 0) settingsCount++;
        }
        if (k.indexOf('ce.learning.v2.') === 0 && k !== 'ce.learning.v2.' + target) {
          const raw = localStorage.getItem(k) || '';
          if (/"vendors":\s*\{[^}]/.test(raw) || /"categories":\s*\{[^}]/.test(raw)) learnCount++;
        }
      }
    } catch (e) { /* noop */ }
    return { receipts: mine.length, pending: pend.length, owners: owners, settingsProfiles: settingsCount, learningProfiles: learnCount };
  }
  function effectiveDept(s) {
    s = s || loadSettings();
    const d = s.dept || '';
    /* v2.3.4: 9개 목록 밖의 예전 저장값(예: '서비스팀')은 지우거나 바꾸지 않고 그대로 쓴다.
       사용자가 '직접 입력'에 새로 적은 값이 있으면 그것이 우선이다. */
    if (d === '__custom' || !d) return s.deptCustom || '';
    if (DEPTS.indexOf(d) < 0) return s.deptCustom || d;
    return d;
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
  const DB_VER = 4;               // v2.0: outbox·syncmeta / v2.1: conflicts(충돌 보관함)·계정 소유자 태깅
  const STORE = 'receipts';
  const QSTORE = 'batchqueue';
  const OBOX = 'outbox';
  const META = 'syncmeta';
  const CONF = 'conflicts';
  let dbp = null;

  function openDB() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = ev => {
        const db = req.result;
        const old = Number(ev.oldVersion) || 0;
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
        // v2.0 동기화: 올릴 변경 대기열과 동기화 커서/상태
        if (!db.objectStoreNames.contains(OBOX)) {
          db.createObjectStore(OBOX, { keyPath: 'k' });
        }
        if (!db.objectStoreNames.contains(META)) {
          db.createObjectStore(META, { keyPath: 'k' });
        }
        if (!db.objectStoreNames.contains(CONF)) {
          db.createObjectStore(CONF, { keyPath: 'id' });
        }
        // v2.1: 계정 소유자 태깅 — v2.0까지 저장된 기록은 '지금 이 기기의 계정' 소유로 표시한다.
        if (old < 4) {
          const claimed = owner();
          const stamp = name => {
            try {
              const os = req.transaction.objectStore(name);
              os.openCursor().onsuccess = e2 => {
                const cur = e2.target.result;
                if (!cur) return;
                const v = cur.value;
                if (v && v.owner === undefined && name === STORE) { v.owner = claimed; cur.update(v); }
                if (v && v.owner === undefined && name === QSTORE) { v.owner = claimed; cur.update(v); }
                if (v && v.owner === undefined && name === OBOX) { v.owner = claimed; cur.update(v); }
                cur.continue();
              };
            } catch (e3) { /* 스토어가 없으면 넘어간다 */ }
          };
          stamp(STORE); stamp(QSTORE); stamp(OBOX);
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
    next.owner = owner();                 // v2.1: 이 기록이 어느 계정의 것인지 남긴다
    next.updatedAt = now;
    next.deletedAt = null;
    next.conflict = false;
    if (!next.month) next.month = monthOf(next.date);
    try {
      await txOp(STORE, 'readwrite', store => store.put(next));
    } catch (e) {
      if (isQuotaError(e)) throw quotaError(e);
      throw e;
    }
    await outboxPut('receipt', next.id);       // 클라우드 동기화 대기열에 올린다(로그인 전이면 쌓였다가 로그인 후 전송)
    return next;
  }

  /**
   * 다른 기기에서 받은 기록을 그대로 저장한다(동기화 병합용).
   * · updatedAt 을 새로 찍지 않는다(서버·상대 기기의 시각을 그대로 유지)
   * · outbox 에 넣지 않는다(받은 것을 다시 올리는 순환 방지)
   */
  async function applyRemote(rec, forOwner) {
    if (!rec || !rec.id) return null;
    const next = Object.assign({}, rec);
    next.owner = forOwner === undefined ? owner() : String(forOwner || '');
    try {
      await txOp(STORE, 'readwrite', store => store.put(next));
    } catch (e) {
      if (isQuotaError(e)) throw quotaError(e);
      throw e;
    }
    await outboxDel('receipt:' + next.id);     // 이 기기에 남아 있던 같은 건의 대기 항목은 정리
    return next;
  }

  /** 멱등 저장: 새로 만드는 기록(rec.id 없음)의 idem 이 이미 저장된 기록과 같으면 새로 넣지 않고 기존 기록을 돌려준다.
   *  v2.0: 기존 기록을 수정할 때(rec.id 있음)는 멱등 판정을 건너뛰고 실제로 저장한다(수정 내용이 사라지지 않도록). */
  async function putReceiptOnce(rec) {
    if (rec.idem && !rec.id) {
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
      const mine = (rows || []).filter(r => ownedBy(r));
      return mine.length ? mine[0] : null;
    } catch (e) { return null; }
  }
  /**
   * 로컬 전용 부분 수정 — updatedAt·outbox에 손대지 않는다.
   * (사진 내려받기, cloudPhotos 경로 기록, 충돌 표시처럼 '동기화 자체의 부산물'에만 쓴다)
   */
  async function localPatch(id, patch) {
    const rec = await txOp(STORE, 'readonly', store => store.get(id));
    if (!rec) return null;
    const next = Object.assign({}, rec, patch || {});
    try { await txOp(STORE, 'readwrite', store => store.put(next)); } catch (e) { return null; }
    return next;
  }

  async function getReceipt(id) {
    const rec = await txOp(STORE, 'readonly', store => store.get(id));
    if (!rec || !ownedBy(rec)) return null;
    return rec.deletedAt ? null : rec;
  }
  /**
   * 삭제 — v2.0부터는 행을 지우지 않고 deletedAt(tombstone)을 남긴다.
   * 그래야 다른 기기(아이폰·PC)에도 삭제가 전파되고, 잘못 지운 기록을 되살릴 여지가 남는다.
   */
  async function deleteReceipt(id) {
    const rec = await txOp(STORE, 'readonly', store => store.get(id));
    if (!rec) return null;
    const now = new Date().toISOString();
    const next = Object.assign({}, rec, { deletedAt: now, updatedAt: now });
    await txOp(STORE, 'readwrite', store => store.put(next));
    await outboxPut('receipt', id);
    return next;
  }
  async function allReceipts(includeDeleted) {
    const rows = await txOp(STORE, 'readonly', store => store.getAll());
    return (rows || [])
      .filter(r => ownedBy(r) && (includeDeleted || !r.deletedAt))
      .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }
  /** 지금 계정의 기록 전부(삭제 표시 포함). otherOwner=true 면 계정 구분 없이 전부. */
  async function allReceiptsRaw(otherOwner) {
    const rows = await txOp(STORE, 'readonly', store => store.getAll()).then(r => r || []);
    return otherOwner ? rows : rows.filter(r => ownedBy(r));
  }
  async function monthReceipts(ym, includeDrafts) {
    const rows = (await allReceipts()).filter(r => r.month === ym);
    return includeDrafts ? rows : rows.filter(r => r.status !== 'draft');
  }
  /**
   * 모두 지우기
   * · 클라우드 동기화를 쓰지 않으면 지금처럼 저장소를 통째로 비운다.
   * · 동기화 중이면 tombstone으로 남겨 다른 기기·클라우드에도 삭제가 전파되게 하고 사진은 즉시 버린다.
   */
  async function clearAll(opts) {
    const cloud = !!(opts && opts.cloud);
    if (!cloud) {
      const rows = await allReceiptsRaw();
      await outboxClear();
      return txOp(STORE, 'readwrite', store => {
        rows.forEach(r => store.delete(r.id));      // 지금 계정의 기록만 지운다(다른 계정 것은 남긴다)
      });
    }
    const rows = await allReceiptsRaw();
    const now = new Date().toISOString();
    for (const r of rows) {
      await txOp(STORE, 'readwrite', store => store.put(Object.assign({}, r, { deletedAt: now, updatedAt: now, images: [], thumbs: [] })));
      await outboxPut('receipt', r.id);
    }
    return rows.length;
  }
  async function countReceipts() {
    try { return (await allReceipts()).length; } catch (e) { return 0; }
  }

  /* ---------------- 동기화 대기열(outbox) · 상태(syncmeta) ----------------
     v2.1: 대기열 항목에도 계정 소유자를 남긴다. 다른 계정으로 로그인해도 이전 계정의
           대기 항목이 새 계정 클라우드로 올라가지 않는다(그 계정으로 다시 로그인하면 이어진다). */
  async function outboxPut(kind, ref, forOwner) {
    const k = kind + ':' + ref;
    const o = forOwner === undefined ? owner() : String(forOwner || '');
    try {
      await txOp(OBOX, 'readwrite', store => store.put({ k: k, kind: kind, ref: ref, owner: o, at: new Date().toISOString() }));
    } catch (e) { /* 대기열은 보조 자료 — 실패해도 로컬 저장은 유지 */ }
  }
  async function outboxAll(scopeOwner) {
    try {
      const rows = await txOp(OBOX, 'readonly', store => store.getAll());
      const o = scopeOwner === undefined ? owner() : String(scopeOwner || '');
      return (rows || [])
        .filter(it => String(it.owner == null ? '' : it.owner) === o)
        .sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
    } catch (e) { return []; }
  }
  async function outboxAllRaw() {
    try {
      const rows = await txOp(OBOX, 'readonly', store => store.getAll());
      return rows || [];
    } catch (e) { return []; }
  }
  async function outboxDel(k) {
    try { await txOp(OBOX, 'readwrite', store => store.delete(k)); } catch (e) { /* noop */ }
  }
  async function outboxClear() {
    try { await txOp(OBOX, 'readwrite', store => store.clear()); } catch (e) { /* noop */ }
  }
  async function outboxCount() {
    try { return (await outboxAll()).length; } catch (e) { return 0; }
  }
  /* 동기화 상태(커서·해시)도 계정별로 분리한다 — 계정이 바뀌면 커서가 섞이지 않도록 */
  function metaKey(k) { return k + '@' + (owner() || 'local'); }
  async function metaGet(k) {
    try {
      const row = await txOp(META, 'readonly', store => store.get(metaKey(k)));
      return row ? row.v : null;
    } catch (e) { return null; }
  }
  async function metaSet(k, v) {
    try { await txOp(META, 'readwrite', store => store.put({ k: metaKey(k), v: v })); } catch (e) { /* noop */ }
  }
  /** 계정 이름과 무관한(기기 전역) 메타 쓰기 — 소유자 값 자체를 저장할 때만 쓴다 */
  async function metaSetRaw(k, v) {
    try { await txOp(META, 'readwrite', store => store.put({ k: k, v: v })); } catch (e) { /* noop */ }
  }

  /* ---------------- 충돌 보관함 (v2.1) ----------------
     같은 기록을 두 기기에서 고쳤을 때 어느 쪽도 지우지 않고 둘 다 보관한다.
     사용자가 '내 것' 또는 '서버 것'을 고르면 그때 반영한다. */
  async function confPut(entry) {
    if (!entry || !entry.id) return null;
    const rec = Object.assign({}, entry, { owner: owner(), at: new Date().toISOString() });
    try { await txOp(CONF, 'readwrite', store => store.put(rec)); } catch (e) { /* noop */ }
    return rec;
  }
  /** 소유자를 명시해 충돌을 보관한다(동기화 도중 계정이 바뀌어도 섞이지 않도록) */
  async function confPutAs(entry, forOwner) {
    if (!entry || !entry.id) return null;
    const rec = Object.assign({}, entry, { owner: String(forOwner || ''), at: new Date().toISOString() });
    try { await txOp(CONF, 'readwrite', store => store.put(rec)); } catch (e) { /* noop */ }
    return rec;
  }
  async function confAll() {
    try {
      const rows = await txOp(CONF, 'readonly', store => store.getAll());
      return (rows || []).filter(r => ownedBy(r)).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    } catch (e) { return []; }
  }
  async function confGet(id) {
    try { const r = await txOp(CONF, 'readonly', store => store.get(id)); return r && ownedBy(r) ? r : null; } catch (e) { return null; }
  }
  async function confDel(id) {
    try { await txOp(CONF, 'readwrite', store => store.delete(id)); } catch (e) { /* noop */ }
  }
  async function confCount() { try { return (await confAll()).length; } catch (e) { return 0; } }
  async function confClear() {
    const rows = await confAll();
    try { await txOp(CONF, 'readwrite', store => { rows.forEach(r => store.delete(r.id)); }); } catch (e) { /* noop */ }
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
    const rec = Object.assign({}, item, { savedAt: new Date().toISOString(), owner: owner() });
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
      return (rows || []).filter(r => ownedBy(r)).sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    } catch (e) { return []; }
  }
  async function qDelete(id) {
    try { await txOp(QSTORE, 'readwrite', store => store.delete(id)); } catch (e) { /* noop */ }
  }
  async function qClear() {
    // v2.1: 지금 계정의 일괄 큐만 비운다
    const rows = await qAll();
    try { await txOp(QSTORE, 'readwrite', store => { rows.forEach(r => store.delete(r.id)); }); } catch (e) { /* noop */ }
  }
  async function qCount() {
    try { return (await qAll()).length; } catch (e) { return 0; }
  }

  function totals(rows) {
    const sum = { '식대': 0, '유류대': 0, '숙박비': 0, '기타': 0, all: 0 };
    const norm = (window.CE && window.CE.bucketOf) || (r => (r && r.bucket) || '기타');
    rows.forEach(r => {
      if (r.status === 'draft') return;
      const b = norm(r);
      sum[sum[b] != null ? b : '기타'] += Number(r.amount) || 0;
      sum.all += Number(r.amount) || 0;
    });
    return sum;
  }

  /* ---------------- 백업 / 복원 ----------------
     v1.3:  · 백업에 일괄 등록 대기 큐(batchQueue)와 그 사진까지 포함
            · 비밀번호를 넣으면 Web Crypto(PBKDF2-SHA256 + AES-GCM-256)로 암호화
            · 복원은 '읽기 → 복호화 → 무결성·구조 검증 → 준비'를 모두 끝낸 뒤에만
              기존 데이터를 한 트랜잭션으로 교체한다(실패하면 기존 데이터 그대로). */
  const BACKUP_VERSION = 3;

  function blobToDataURL(blob) {
    if (typeof blob === 'string') return Promise.resolve(blob);
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }
  function dataURLToBlob(dataURL) {
    if (dataURL instanceof Blob) return dataURL;
    const s = String(dataURL == null ? '' : dataURL);
    if (s.indexOf('data:') !== 0) throw backupError('CORRUPT', '백업 안의 사진 데이터가 손상되었습니다.');
    const [head, body] = s.split(',');
    const mime = (head.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
    let bin;
    try { bin = atob(body || ''); } catch (e) { throw backupError('CORRUPT', '백업 안의 사진 데이터가 손상되었습니다.'); }
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }
  function backupError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
  }

  /** 백업 내용(JSON 객체)을 만든다 — 지출·사진·설정·학습 + 일괄 대기 큐(사진 포함) */
  async function buildBackupPayload(includeTombstones) {
    const s = loadSettings();
    const rows = await allReceipts(!!includeTombstones);
    const out = [];
    for (const r of rows) {
      const images = [];
      for (const img of (r.images || [])) images.push(await blobToDataURL(img));
      out.push(Object.assign({}, r, { images }));
    }
    const learning = (window.CELearn && window.CELearn.exportState) ? window.CELearn.exportState() : null;
    const queue = [];
    for (const it of await qAll()) {
      queue.push({
        id: it.id, seq: it.seq, status: it.status === 'running' ? 'queued' : it.status, createdAt: it.createdAt,
        fields: it.fields || null, conf: it.conf || null, f: it.f || null, text: it.text || '',
        warnings: it.warnings || [], passes: it.passes || 0, ms: it.ms || 0,
        hash: it.hash || '', thumb: it.thumb || '',
        blob: it.blob ? await blobToDataURL(it.blob) : null
      });
    }
    return {
      app: 'CardExpense',
      version: BACKUP_VERSION,
      appVersion: (window.CE && window.CE.VERSION) || '2.1.0',
      exportedAt: new Date().toISOString(),
      // 설정은 PIN 해시·잠금 여부까지 그대로 담는다(복원 시 잠금 상태 재현)
      settings: {
        author: s.author, dept: s.dept, deptCustom: s.deptCustom, card4: s.card4,
        approval: s.approval, favorites: s.favorites, monthOverrides: s.monthOverrides,
        pin: s.pin || null, pinEnabled: !!s.pinEnabled, lastMonth: s.lastMonth || null,
        /* v2.2.4: 내 도장(투명 PNG)도 백업·복원에 포함한다 */
        stamp: s.stamp || '', stampW: Number(s.stampW) || 0, stampH: Number(s.stampH) || 0,
        stampOn: !!s.stampOn && !!s.stamp,
        /* v2.3.0: CS수당 내역도 암호화 백업·복원에 포함한다 */
        allowances: Array.isArray(s.allowances) ? s.allowances : []
      },
      learning: learning,
      counts: {
        receipts: out.length,
        images: out.reduce((n, r) => n + (r.images || []).length, 0),
        queue: queue.length,
        queueImages: queue.filter(q => q.blob).length
      },
      receipts: out,
      queue: queue
    };
  }

  /**
   * 백업 내보내기
   * @param opts {password?:string}  password 가 있으면 암호화 백업
   * @returns {Promise<{blob:Blob, encrypted:boolean, counts:object, bytes:number}>}
   */
  async function exportBackup(opts) {
    opts = opts || {};
    const payload = await buildBackupPayload();
    const json = JSON.stringify(payload);
    let text = json, encrypted = false;
    if (opts.password) {
      if (!window.CEBox) throw backupError('NO_CRYPTO', '암호화 기능을 불러오지 못했습니다.');
      text = await window.CEBox.encryptText(json, opts.password);
      encrypted = true;
    }
    return {
      blob: new Blob([text], { type: 'application/json' }),
      encrypted: encrypted,
      counts: payload.counts,
      bytes: new Blob([text]).size
    };
  }

  /**
   * 파일 종류만 확인(복호화 없이) — 'encrypted' | 'plain' | 'corrupt'
   * v1.3.1: 큰 백업(100장·80MB)에서 JSON 전체를 두 번 파싱하지 않도록 앞부분만 보고 판별한다.
   *        판별이 확실치 않을 때만 전체를 파싱한다(기존 동작과 결과 동일).
   */
  function backupKind(text) {
    const whole = String(text == null ? '' : text).trim();
    if (!whole || whole.charAt(whole.length - 1) !== '}') return 'corrupt';   // 잘리거나 비어 있는 파일
    const head = whole.slice(0, 4096).replace(/\s+/g, '');
    if (head.indexOf('"format":"CardExpense-Encrypted"') >= 0 || head.indexOf('"ciphertext"') >= 0) return 'encrypted';
    if (head.indexOf('"app":"CardExpense"') >= 0) return 'plain';
    try {
      const obj = JSON.parse(text);
      if (window.CEBox && window.CEBox.isEnvelope(obj)) return 'encrypted';
      if (obj && obj.app === 'CardExpense' && Array.isArray(obj.receipts)) return 'plain';
      return 'corrupt';
    } catch (e) { return 'corrupt'; }
  }

  /**
   * 백업 읽기 + 복호화 + 무결성/구조 검증 + 복원 준비(사진 Blob 변환까지).
   * 이 단계가 모두 성공해야만 아래 applyBackup 이 저장소를 건드린다.
   */
  async function parseBackup(text, password) {
    let obj;
    try { obj = JSON.parse(text); } catch (e) {
      throw backupError('CORRUPT', '백업 파일을 읽을 수 없습니다. 파일이 손상되었거나 JSON 백업이 아닙니다.');
    }
    let data = obj, encrypted = false;
    if (window.CEBox && window.CEBox.isEnvelope(obj)) {
      encrypted = true;
      if (!password) throw backupError('NEED_PASSWORD', '암호화된 백업입니다. 암호를 입력해 주세요.');
      const plain = await window.CEBox.decryptEnvelope(obj, password);
      try { data = JSON.parse(plain); } catch (e) { throw backupError('CORRUPT', '복호화한 백업 내용이 손상되었습니다.'); }
    }
    if (!data || data.app !== 'CardExpense' || !Array.isArray(data.receipts)) {
      throw backupError('CORRUPT', '이 앱의 백업 파일이 아니거나 내용이 손상되었습니다.');
    }
    // 구조 검증 + 사진 변환 (여기서 실패하면 기존 데이터는 손대지 않는다)
    const records = [];
    for (let i = 0; i < data.receipts.length; i++) {
      const r = data.receipts[i];
      if (!r || typeof r !== 'object') throw backupError('CORRUPT', `백업의 ${i + 1}번째 지출 기록이 손상되었습니다.`);
      const rec = Object.assign({}, r);
      if (!rec.date || !/^\d{4}-\d{2}-\d{2}$/.test(String(rec.date))) throw backupError('CORRUPT', `백업의 ${i + 1}번째 지출 날짜가 올바르지 않습니다.`);
      if (!(Number(rec.amount) >= 0)) throw backupError('CORRUPT', `백업의 ${i + 1}번째 지출 금액이 올바르지 않습니다.`);
      const imgs = Array.isArray(rec.images) ? rec.images : [];
      rec.images = imgs.map(img => (typeof img === 'string' && img.indexOf('data:') === 0) ? dataURLToBlob(img) : img);
      rec.thumbs = Array.isArray(rec.thumbs) ? rec.thumbs : [];
      if (!rec.id) rec.id = uid();
      if (!rec.month) rec.month = monthOf(rec.date);
      records.push(rec);
    }
    const queue = [];
    for (const q of (Array.isArray(data.queue) ? data.queue : [])) {
      if (!q || !q.id) continue;
      const item = Object.assign({}, q);
      item.blob = q.blob ? dataURLToBlob(q.blob) : null;
      if (!item.blob) continue;              // 사진 없는 대기 항목은 복원 대상이 아니다
      queue.push(item);
    }
    return {
      data: data, encrypted: encrypted, records: records, queue: queue,
      formatVersion: Number(data.version) || 1,
      settings: data.settings || null,
      learning: data.learning || null
    };
  }

  /** 지출·큐를 한 트랜잭션으로 교체 — 중간에 실패하면 롤백되어 기존 데이터가 남는다.
   *  v2.1: 교체 범위는 '지금 계정'의 기록·큐로 한정한다(같은 기기의 다른 계정 자료는 지키지 않는다? → 지킨다). */
  async function replaceAllTx(records, queueItems) {
    const own = owner();
    const mineR = (await allReceiptsRaw()).map(r => r.id);
    const mineQ = (await qAll()).map(q => q.id);
    return openDB().then(db => new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction([STORE, QSTORE], 'readwrite'); } catch (e) { return reject(e); }
      try {
        const rs = tx.objectStore(STORE);
        const qs = tx.objectStore(QSTORE);
        mineR.forEach(id => rs.delete(id));
        mineQ.forEach(id => qs.delete(id));
        // v2.0: 복원한 기록은 '지금 이 기기의 상태'가 기준이므로 updatedAt을 새로 찍고 동기화 대기열에 넣는다.
        const now = new Date().toISOString();
        records.forEach(r => rs.put(Object.assign({}, r, { updatedAt: now, deletedAt: null, owner: own, baseSeq: 0, serverSeq: null, conflict: false })));
        (queueItems || []).forEach(q => qs.put(Object.assign({}, q, { savedAt: new Date().toISOString(), owner: own })));
      } catch (e) {
        try { tx.abort(); } catch (e2) { /* noop */ }
        return reject(e);
      }
      tx.oncomplete = () => resolve(records.length);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('복원 저장이 중단되었습니다.'));
    })).then(async n => {
      for (const r of records) await outboxPut('receipt', r.id);
      return n;
    });
  }

  /** 기존 기록에 추가(사진·큐 포함) — id 충돌을 피해 새 id로 넣는다 */
  function appendAllTx(records, queueItems) {
    return openDB().then(db => new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction([STORE, QSTORE], 'readwrite'); } catch (e) { return reject(e); }
      const now = new Date().toISOString();
      const own = owner();
      try {
        const rs = tx.objectStore(STORE);
        const qs = tx.objectStore(QSTORE);
        records.forEach(r => {
          const rec = Object.assign({}, r, { id: r.id + '-' + Math.random().toString(36).slice(2, 6), idem: null, updatedAt: now, owner: own, baseSeq: 0, serverSeq: null, conflict: false });
          rs.put(rec);
        });
        (queueItems || []).forEach(q => {
          qs.put(Object.assign({}, q, { id: q.id + '-' + Math.random().toString(36).slice(2, 6), savedAt: now, owner: own }));
        });
      } catch (e) {
        try { tx.abort(); } catch (e2) { /* noop */ }
        return reject(e);
      }
      tx.oncomplete = () => resolve(records.length);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('추가 저장이 중단되었습니다.'));
    }));
  }

  function applySettingsFromBackup(s) {
    const patch = {
      author: s.author || DEFAULT_SETTINGS.author,
      dept: s.dept || DEFAULT_SETTINGS.dept,
      deptCustom: s.deptCustom || '',
      card4: s.card4 || '',
      approval: s.approval || '',
      favorites: Array.isArray(s.favorites) ? s.favorites : DEFAULT_SETTINGS.favorites,
      monthOverrides: (s.monthOverrides && typeof s.monthOverrides === 'object') ? s.monthOverrides : {},
      pin: s.pin || null,
      pinEnabled: !!s.pinEnabled && !!s.pin,
      lastMonth: s.lastMonth || DEFAULT_SETTINGS.lastMonth
    };
    /* v2.2.4: 백업에 도장이 들어 있으면 함께 되살린다(도장이 없던 예전 백업이면 지금 도장을 그대로 둔다) */
    if (s.stamp && typeof s.stamp === 'string' && s.stamp.indexOf('data:image/') === 0) {
      patch.stamp = s.stamp;
      patch.stampW = Number(s.stampW) || 0;
      patch.stampH = Number(s.stampH) || 0;
      patch.stampOn = !!s.stampOn;
    }
    /* v2.3.0: 백업에 CS수당 내역이 있으면 되살린다(없던 예전 백업이면 지금 내역을 지우지 않는다) */
    if (Array.isArray(s.allowances)) patch.allowances = s.allowances;
    return saveSettings(patch);
  }

  /**
   * 백업 복원 — parseBackup 을 먼저 통과시킨 뒤에만 호출된다.
   * @returns {Promise<{receipts, queue, learning, settings, encrypted, formatVersion}>}
   */
  async function applyBackup(parsed, mode) {
    const replace = mode === 'replace';
    // v2.1: 복원하려는 기록의 id가 '다른 계정'의 기록과 같으면, 그 계정 자료를 덮어쓰지 않도록 새 id로 넣는다.
    const fixed = [];
    for (const r of parsed.records) {
      let rec = r;
      try {
        const cur = await txOp(STORE, 'readonly', store => store.get(r.id));
        if (cur && !ownedBy(cur)) rec = Object.assign({}, r, { id: r.id + '-' + Math.random().toString(36).slice(2, 6) });
      } catch (e) { /* 확인 실패 시 그대로 */ }
      fixed.push(rec);
    }
    if (replace) await replaceAllTx(fixed, parsed.queue);
    else await appendAllTx(fixed, parsed.queue);
    let learned = 0;
    let settingsApplied = false;
    if (replace && parsed.settings) { applySettingsFromBackup(parsed.settings); settingsApplied = true; }
    if (parsed.learning && window.CELearn) {
      learned = window.CELearn.importState(parsed.learning, replace ? 'replace' : 'merge');
    }
    return {
      receipts: parsed.records.length,
      queue: parsed.queue.length,
      learning: learned,
      settings: settingsApplied,
      encrypted: parsed.encrypted,
      formatVersion: parsed.formatVersion
    };
  }

  /** 예전 호출 방식 호환: importBackup(text, mode, password) */
  async function importBackup(text, mode, password) {
    const parsed = await parseBackup(text, password);
    return applyBackup(parsed, mode || 'replace');
  }

  window.CEStore = {
    DEPTS, DEFAULT_SETTINGS, BACKUP_VERSION,
    owner, setOwner, ownedBy, otherOwnerFootprint,
    loadSettings, saveSettings, resetSettings, clearSettingsCache, claimAnonymous, effectiveDept,
    monthOverride, setMonthOverride,
    putReceipt, putReceiptOnce, findByIdem, getReceipt, deleteReceipt, allReceipts, allReceiptsRaw, monthReceipts, clearAll, countReceipts, storageEstimate, totals,
    applyRemote, localPatch, outboxPut, outboxAll, outboxAllRaw, outboxDel, outboxClear, outboxCount, metaGet, metaSet, metaSetRaw,
    confPut, confPutAs, confAll, confGet, confDel, confCount, confClear,
    qPut, qAll, qDelete, qClear, qCount, isQuotaError,
    buildBackupPayload, exportBackup, backupKind, parseBackup, applyBackup, importBackup,
    blobToDataURL, dataURLToBlob, backupError
  };
})();
