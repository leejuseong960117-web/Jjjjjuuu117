/* CardExpense v2.0 — 클라우드 동기화 (Supabase)
   설계 요약
   · 로컬 우선: 저장·수정·삭제는 지금처럼 IndexedDB에 먼저 반영되고, 로그인·온라인일 때만 클라우드로 올린다.
   · 올리기: outbox(대기열) → 지출 1건씩 upsert + 사진 압축 업로드. 실패한 항목은 다음 동기화에서 재시도.
   · 받기: 서버가 쓰기마다 새로 매기는 seq 커서로 '바뀐 것만' 받는다(기기 시계 차이의 영향 없음).
   · 충돌: 기록 단위 updatedAt 최신 우선(LWW). 같으면 로컬 유지 + conflict 표시(데이터를 지우지 않음).
   · 삭제: deletedAt(tombstone)으로 전파. 로컬 사진은 기기에 그대로, 클라우드 사진은 1600px 사본만.
   · 설정·학습: 작은 JSON이라 필요할 때 1행 upsert. PIN 해시는 기기 전용이라 동기화하지 않는다. */
(function () {
  'use strict';
  const Store = window.CEStore;
  const { monthOf } = window.CE;

  const CFG = {
    url: 'https://ngjxhautfkkqnnxuvgna.supabase.co',
    key: 'sb_publishable_1D880nBkjdgdlwMRu6wKRA_5Qzr6Af8',
    bucket: 'receipt-images',
    photoMax: 1600,          // 긴 변 최대 px
    photoQ: 0.80,            // JPEG 품질
    pullLimit: 300,
    pushLimit: 20,
    pullRounds: 5
  };
  const AKEY = 'ce.auth.v1';
  const M = { LAST: 'lastSyncAt', CUR: 'cursor', SET: 'settingsHash', LEARN: 'learnHash', UID: 'uid' };

  const listeners = [];
  function on(fn) { if (typeof fn === 'function') listeners.push(fn); }
  function emit(type, data) { listeners.forEach(fn => { try { fn(type, data); } catch (e) { /* noop */ } }); }

  /* ---------------- 세션 ---------------- */
  let auth = null;
  function loadAuth() {
    if (auth) return auth;
    try {
      const raw = localStorage.getItem(AKEY);
      auth = raw ? JSON.parse(raw) : null;
    } catch (e) { auth = null; }
    return auth;
  }
  function saveAuth(a) {
    auth = a;
    try {
      if (a) localStorage.setItem(AKEY, JSON.stringify(a)); else localStorage.removeItem(AKEY);
    } catch (e) { /* noop */ }
  }
  function signedIn() { const a = loadAuth(); return !!(a && a.access_token && a.user && a.user.id); }
  function userEmail() { const a = loadAuth(); return a && a.user ? (a.user.email || '') : ''; }
  function userId() { const a = loadAuth(); return a && a.user ? a.user.id : ''; }

  /* ---------------- HTTP ---------------- */
  async function req(path, opts) {
    opts = opts || {};
    const headers = { apikey: CFG.key };
    if (opts.token !== null) {
      const a = loadAuth();
      if (a && a.access_token) headers.Authorization = 'Bearer ' + a.access_token;
    }
    if (opts.headers) Object.assign(headers, opts.headers);
    let body;
    if (opts.body !== undefined && opts.body !== null) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    }
    if (opts.prefer) headers.Prefer = opts.prefer;
    const res = await fetch(CFG.url + path, { method: opts.method || 'GET', headers: headers, body: body });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    if (!res.ok) {
      const err = new Error((data && (data.msg || data.message || data.error || data.error_description)) || ('HTTP ' + res.status));
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  }

  async function ensureToken() {
    const a = loadAuth();
    if (!a || !a.access_token) throw new Error('로그인이 필요합니다.');
    const now = Math.floor(Date.now() / 1000);
    if (a.expires_at && a.expires_at - 90 > now) return a.access_token;
    if (!a.refresh_token) throw new Error('세션이 만료되었습니다. 다시 로그인해 주세요.');
    const r = await req('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', body: { refresh_token: a.refresh_token }, token: null
    });
    saveAuth({
      access_token: r.access_token,
      refresh_token: r.refresh_token,
      expires_at: r.expires_at || (Math.floor(Date.now() / 1000) + (r.expires_in || 3600)),
      user: r.user || a.user
    });
    return r.access_token;
  }

  /* ---------------- 인증 ---------------- */
  async function signIn(email, password) {
    const r = await req('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: email, password: password }, token: null });
    saveAuth({
      access_token: r.access_token, refresh_token: r.refresh_token,
      expires_at: r.expires_at || (Math.floor(Date.now() / 1000) + (r.expires_in || 3600)), user: r.user
    });
    await Store.metaSet(M.UID, r.user.id);
    return r.user;
  }
  async function signUp(email, password) {
    const r = await req('/auth/v1/signup', { method: 'POST', body: { email: email, password: password }, token: null });
    if (!r || !r.access_token) {
      // 이메일 확인이 켜진 프로젝트에서는 세션이 바로 오지 않는다.
      throw new Error('가입은 되었지만 이메일 확인이 필요합니다. 메일함의 확인 링크를 누른 뒤 로그인해 주세요.');
    }
    saveAuth({
      access_token: r.access_token, refresh_token: r.refresh_token,
      expires_at: r.expires_at || (Math.floor(Date.now() / 1000) + (r.expires_in || 3600)), user: r.user
    });
    await Store.metaSet(M.UID, r.user.id);
    return r.user;
  }
  async function signOut() {
    const a = loadAuth();
    saveAuth(null);
    await Store.metaSet(M.UID, null);
    await Store.metaSet(M.CUR, null);
    await Store.metaSet(M.SET, null);
    await Store.metaSet(M.LEARN, null);
    // 대기열은 남겨 둔다: 다음에 다시 로그인하면 이어서 올라간다.
    return a ? true : false;
  }

  /* ---------------- 사진 ---------------- */
  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('사진을 읽지 못했습니다.'));
        img.src = fr.result;
      };
      fr.onerror = () => reject(fr.error || new Error('사진을 읽지 못했습니다.'));
      fr.readAsDataURL(blob);
    });
  }
  /** 업로드용 사본: 긴 변 1600px · JPEG q0.80 (기기 원본은 건드리지 않는다) */
  async function compressForCloud(blob) {
    const img = await loadImage(blob);
    const long = Math.max(img.width || 1, img.height || 1);
    const scale = Math.min(1, CFG.photoMax / long);
    const w = Math.max(1, Math.round((img.width || 1) * scale));
    const h = Math.max(1, Math.round((img.height || 1) * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    const out = await new Promise(res => c.toBlob(res, 'image/jpeg', CFG.photoQ));
    if (!out) throw new Error('사진을 줄이지 못했습니다.');
    return out;
  }
  async function sha256Hex(blob) {
    const buf = await blob.arrayBuffer();
    const d = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  async function uploadPhotos(rec) {
    const images = rec.images || [];
    if (!images.length) return [];
    const done = Array.isArray(rec.cloudPhotos) ? rec.cloudPhotos.slice() : [];
    const paths = [];
    for (let i = 0; i < images.length; i++) {
      let small;
      try { small = await compressForCloud(images[i]); } catch (e) { continue; }
      const sha = await sha256Hex(small);
      const prev = done.find(d => d.i === i && d.sha === sha);
      if (prev && prev.path) { paths.push(prev.path); continue; }
      const path = userId() + '/' + rec.id + '/' + i + '.jpg';
      try {
        const res = await fetch(CFG.url + '/storage/v1/object/' + CFG.bucket + '/' + path, {
          method: 'POST',
          headers: {
            apikey: CFG.key,
            Authorization: 'Bearer ' + loadAuth().access_token,
            'Content-Type': 'image/jpeg',
            'x-upsert': 'true',
            'cache-control': 'max-age=3600'
          },
          body: small
        });
        if (!res.ok) {
          const t = await res.text();
          throw new Error('사진 업로드 실패(' + res.status + '): ' + t.slice(0, 120));
        }
        const kept = done.filter(d => d.i !== i);
        kept.push({ i: i, path: path, sha: sha, bytes: small.size });
        done.length = 0; done.push.apply(done, kept);
        paths.push(path);
      } catch (e) {
        // 사진 1장 실패는 기록 전체를 막지 않는다. 다음 동기화에서 다시 시도.
        if (prev && prev.path) paths.push(prev.path);
      }
    }
    return { paths: paths, cloudPhotos: done };
  }

  /** 다른 기기에서 올린 사진을 이 기기로 내려받아 붙인다(처음 열 때 1회) */
  async function hydrate(rec) {
    if (!rec || !signedIn() || !navigator.onLine) return rec;
    const paths = rec.photoPaths || [];
    if (!paths.length || (rec.images || []).length) return rec;
    try {
      await ensureToken();
      const list = await req('/storage/v1/object/sign/' + CFG.bucket, {
        method: 'POST', body: { expiresIn: 300, paths: paths }
      });
      const imgs = [];
      for (const item of (list || [])) {
        const signed = item.signedURL || item.signedUrl;
        if (!signed) continue;
        let url;
        if (signed.indexOf('http') === 0) url = signed;
        else if (signed.indexOf('/object/') === 0) url = CFG.url + '/storage/v1' + signed;
        else url = CFG.url + (signed.charAt(0) === '/' ? '' : '/') + signed;
        const res = await fetch(url);
        if (res.ok) imgs.push(await res.blob());
      }
      if (imgs.length) {
        rec.images = imgs;
        await Store.localPatch(rec.id, { images: imgs });
      }
    } catch (e) { /* 사진은 나중에 다시 시도 */ }
    return rec;
  }

  /* ---------------- 레코드 ↔ 행 ---------------- */
  function recordData(rec) {
    const out = {};
    const skip = { images: 1, photos: 1 };
    Object.keys(rec).forEach(k => {
      if (skip[k]) return;
      const v = rec[k];
      if (v === undefined || typeof v === 'function') return;
      if (v && typeof v === 'object' && v.constructor && v.constructor.name === 'Blob') return;
      out[k] = v;
    });
    return out;
  }
  function rowOf(rec) {
    return {
      id: rec.id,
      user_id: userId(),
      date: rec.date,
      month: rec.month || monthOf(rec.date),
      item_id: rec.itemId || null,
      bucket: rec.bucket || null,
      vendor: rec.vendor || null,
      amount: Number(rec.amount) || 0,
      status: rec.status || 'saved',
      pay_method: rec.payMethod || null,
      approval_no: rec.approvalNo || null,
      memo: rec.memo || null,
      hash: rec.hash || null,
      idem: rec.idem || null,
      ocr_fields: rec.ocrFields || null,
      photo_paths: rec.photoPaths || [],
      data: recordData(rec),
      updated_at: rec.updatedAt || new Date().toISOString(),
      deleted_at: rec.deletedAt || null
    };
  }
  function recordOf(row, prev) {
    const d = row.data || {};
    const rec = Object.assign({}, d, {
      id: row.id,
      date: row.date,
      month: row.month,
      itemId: row.item_id,
      bucket: row.bucket,
      vendor: row.vendor,
      amount: Number(row.amount) || 0,
      status: row.status,
      payMethod: row.pay_method,
      approvalNo: row.approval_no,
      memo: row.memo,
      hash: row.hash,
      idem: row.idem,
      ocrFields: row.ocr_fields,
      photoPaths: Array.isArray(row.photo_paths) ? row.photo_paths : [],
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at || null,
      images: []
    });
    // 사진 구성이 그대로면 이 기기에 이미 받아 둔 사진을 유지한다(다시 내려받지 않음)
    if (prev && Array.isArray(prev.images) && prev.images.length &&
        JSON.stringify(prev.photoPaths || []) === JSON.stringify(rec.photoPaths)) {
      rec.images = prev.images;
    }
    return rec;
  }

  /* ---------------- 올리기 ---------------- */
  let busy = false;
  async function pushOutbox() {
    const items = (await Store.outboxAll()).filter(it => it.kind === 'receipt');
    if (!items.length) return { pushed: 0, left: 0 };
    const raws = await Store.allReceiptsRaw();
    const byId = {};
    raws.forEach(r => { byId[r.id] = r; });
    const queue = items.slice(0, CFG.pushLimit);
    let pushed = 0;
    for (const it of queue) {
      const rec = byId[it.ref];
      if (!rec) { await Store.outboxDel('receipt:' + it.ref); continue; }
      try {
        if (!rec.deletedAt) {
          const up = await uploadPhotos(rec);
          if (Array.isArray(up.paths) && up.paths.length) {
            rec.photoPaths = up.paths;
            rec.cloudPhotos = up.cloudPhotos;
            await Store.localPatch(rec.id, { photoPaths: up.paths, cloudPhotos: up.cloudPhotos });
          }
        }
        const row = rowOf(rec);
        await req('/rest/v1/receipts?on_conflict=user_id,id', {
          method: 'POST',
          body: [row],
          prefer: 'resolution=merge-duplicates,return=minimal'
        });
        await Store.outboxDel('receipt:' + rec.id);
        pushed++;
      } catch (e) {
        if (e.status === 401) { await ensureToken(); }
        // 네트워크·서버 오류: 남은 항목은 다음 동기화에서 재시도한다.
        break;
      }
    }
    const left = (await Store.outboxAll()).filter(it => it.kind === 'receipt').length;
    return { pushed: pushed, left: left };
  }

  /* ---------------- 받기 ---------------- */
  async function pullChanges() {
    let cursor = Number(await Store.metaGet(M.CUR) || 0);
    let applied = 0, conflicts = 0, rounds = 0;
    const raws = await Store.allReceiptsRaw();
    const local = {};
    raws.forEach(r => { local[r.id] = r; });
    while (rounds < CFG.pullRounds) {
      rounds++;
      const rows = await req('/rest/v1/receipts?select=*&seq=gt.' + cursor + '&order=seq.asc&limit=' + CFG.pullLimit);
      if (!Array.isArray(rows) || !rows.length) break;
      for (const row of rows) {
        const prev = local[row.id] || null;
        const incoming = recordOf(row, prev);
        const mine = prev ? String(prev.updatedAt || '') : '';
        const theirs = String(row.updated_at || '');
        if (!prev) {
          await Store.applyRemote(incoming);
          applied++;
        } else if (theirs > mine) {
          await Store.applyRemote(incoming);
          applied++;
        } else if (theirs === mine) {
          const a = JSON.stringify(recordData(prev));
          const b = JSON.stringify(recordData(incoming));
          if (a !== b) {                       // 같은 시각에 서로 다르게 고친 경우 — 로컬을 남기고 표시만 한다
            if (!prev.conflict) await Store.localPatch(prev.id, { conflict: true });
            conflicts++;
          }
        } else {
          // 로컬이 더 최신 — 이 기기의 변경이 outbox로 올라간다.
        }
        if (Number(row.seq) > cursor) cursor = Number(row.seq);
      }
      if (rows.length < CFG.pullLimit) break;
    }
    await Store.metaSet(M.CUR, cursor);
    return { applied: applied, conflicts: conflicts, cursor: cursor };
  }

  /* ---------------- 설정·학습 ---------------- */
  function syncableSettings() {
    const s = Store.loadSettings();
    return {
      author: s.author || '', dept: s.dept || '', deptCustom: s.deptCustom || '',
      card4: s.card4 || '', approval: s.approval || '',
      favorites: s.favorites || [], monthOverrides: s.monthOverrides || {}
    };
  }
  function hashOf(obj) {
    try { return JSON.stringify(obj); } catch (e) { return ''; }
  }
  function isDefaultSettings(s) {
    const d = Store.DEFAULT_SETTINGS;
    return (s.author || '') === d.author && (s.dept || '') === d.dept && !s.card4 && !s.approval &&
      (!s.favorites || JSON.stringify(s.favorites) === JSON.stringify(d.favorites)) &&
      (!s.monthOverrides || !Object.keys(s.monthOverrides).length);
  }

  async function syncSettings() {
    const localHash = hashOf(syncableSettings());
    const pushedHash = await Store.metaGet(M.SET);
    let rows = [];
    try { rows = await req('/rest/v1/user_settings?select=*&limit=1'); } catch (e) { rows = []; }
    const remote = Array.isArray(rows) && rows.length ? rows[0] : null;
    const remoteHash = remote ? hashOf(remote.settings_json || {}) : null;

    if (remote && remoteHash !== localHash) {
      const localDirty = localHash !== pushedHash;
      if (!localDirty && pushedHash === null && isDefaultSettings(syncableSettings())) {
        // 새 기기(기본값 그대로) → 클라우드 설정을 받아 온다
        Store.saveSettings(Object.assign({}, remote.settings_json));
        await Store.metaSet(M.SET, remoteHash);
        return 'pulled';
      }
      if (!localDirty && pushedHash !== null) {
        Store.saveSettings(Object.assign({}, remote.settings_json));
        await Store.metaSet(M.SET, remoteHash);
        return 'pulled';
      }
    }
    if (localHash !== pushedHash || !remote) {
      await req('/rest/v1/user_settings?on_conflict=user_id', {
        method: 'POST', body: [{ user_id: userId(), settings_json: syncableSettings() }],
        prefer: 'resolution=merge-duplicates,return=minimal'
      });
      await Store.metaSet(M.SET, localHash);
      return 'pushed';
    }
    return 'none';
  }

  async function syncLearning() {
    if (!window.CELearn) return 'none';
    const state = window.CELearn.exportState() || {};
    const localHash = hashOf({ v: state.vendors || {}, c: state.categories || {} });
    const pushedHash = await Store.metaGet(M.LEARN);
    let rows = [];
    try { rows = await req('/rest/v1/learning_rules?select=*&limit=1'); } catch (e) { rows = []; }
    const remote = Array.isArray(rows) && rows.length ? rows[0] : null;
    const remoteHash = remote ? hashOf({ v: remote.vendors_json || {}, c: remote.categories_json || {} }) : null;
    const localEmpty = !Object.keys(state.vendors || {}).length && !Object.keys(state.categories || {}).length;
    if (remote && remoteHash !== localHash && (localHash === pushedHash)) {
      window.CELearn.importState({ version: state.version || 2, vendors: remote.vendors_json || {}, categories: remote.categories_json || {} }, 'replace');
      await Store.metaSet(M.LEARN, remoteHash);
      return 'pulled';
    }
    if (localHash !== pushedHash && !(localEmpty && remote)) {
      await req('/rest/v1/learning_rules?on_conflict=user_id', {
        method: 'POST',
        body: [{ user_id: userId(), vendors_json: state.vendors || {}, categories_json: state.categories || {} }],
        prefer: 'resolution=merge-duplicates,return=minimal'
      });
      await Store.metaSet(M.LEARN, localHash);
      return 'pushed';
    }
    return 'none';
  }

  /* ---------------- 동기화 실행 ---------------- */
  async function sync(opts) {
    opts = opts || {};
    if (!signedIn()) return { ok: false, reason: 'signed-out' };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, reason: 'offline' };
    if (busy) return { ok: false, reason: 'busy' };
    busy = true;
    emit('start');
    try {
      await ensureToken();
      const push = await pushOutbox();
      const pull = await pullChanges();
      const set = await syncSettings();
      const learn = await syncLearning();
      const at = new Date().toISOString();
      await Store.metaSet(M.LAST, at);
      const out = { ok: true, pushed: push.pushed, left: push.left, applied: pull.applied, conflicts: pull.conflicts, settings: set, learning: learn, at: at };
      emit('done', out);
      return out;
    } catch (e) {
      emit('error', e);
      return { ok: false, reason: 'error', error: e, message: e.message };
    } finally {
      busy = false;
    }
  }

  /** 이 기기에만 있는 기록·더 최신 기록을 클라우드로 올린다(로그인 직후 이전 마법사) */
  async function migrateLocal() {
    if (!signedIn()) throw new Error('먼저 로그인해 주세요.');
    await ensureToken();
    const remote = await req('/rest/v1/receipts?select=id,updated_at&limit=5000');
    const cloud = {};
    (remote || []).forEach(r => { cloud[r.id] = r.updated_at; });
    const raws = await Store.allReceiptsRaw();
    let queued = 0;
    for (const r of raws) {
      const theirs = cloud[r.id];
      if (!theirs || String(r.updatedAt || '') > String(theirs)) {
        await Store.outboxPut('receipt', r.id);
        queued++;
      }
    }
    let rounds = 0, pushed = 0;
    while (rounds < 40) {
      rounds++;
      const res = await pushOutbox();
      pushed += res.pushed;
      if (!res.left || !res.pushed) break;
    }
    return { queued: queued, pushed: pushed, left: (await Store.outboxAll()).filter(i => i.kind === 'receipt').length };
  }

  async function status() {
    if (!signedIn()) return { signedIn: false, pending: await Store.outboxCount(), lastSyncAt: await Store.metaGet(M.LAST) };
    return {
      signedIn: true,
      email: userEmail(),
      pending: (await Store.outboxAll()).filter(i => i.kind === 'receipt').length,
      lastSyncAt: await Store.metaGet(M.LAST),
      cursor: await Store.metaGet(M.CUR)
    };
  }

  window.CESync = {
    CFG, on, signedIn, userEmail, userId,
    signIn, signUp, signOut, ensureToken,
    sync, migrateLocal, status, hydrate,
    compressForCloud, sha256Hex, loadImage,
    get busy() { return busy; }
  };
})();
