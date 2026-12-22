/* CardExpense v2.1 — 클라우드 동기화 (Supabase)
   설계 요약
   · 로컬 우선: 저장·수정·삭제는 지금처럼 IndexedDB에 먼저 반영되고, 로그인·온라인일 때만 클라우드로 올린다.
   · 올리기: outbox(대기열) → 지출 1건씩 서버 함수 ce_push_receipt 로 올린다.
     - 지금 서버에 있는 버전(seq)을 base_seq 로 함께 보내고, 서버가 그 사이에 바뀌었으면
       '덮어쓰지 않고 충돌로 돌려준다'. 기기 시계가 어긋나도 최신 수정이 조용히 사라지지 않는다.
   · 받기: 서버가 쓰기마다 새로 매기는 seq 커서로 '바뀐 것만' 받는다. 순서 판단도 seq(서버 기준)로만 한다.
     - 이 기기에 아직 안 올린 수정이 있으면 절대 덮어쓰지 않고 충돌로 보관한다.
   · 충돌: 로컬·서버 두 판을 모두 보관하고 사용자가 '내 것 / 서버 것'을 고른다(데이터 손실 0).
   · 삭제: deletedAt(tombstone)으로 전파.
   · 계정: ownerUserId 로 기록·설정·학습·대기열을 격리한다(다른 계정으로 로그인해도 섞이지 않음).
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
  const M = { LAST: 'lastSyncAt', CUR: 'cursor', SET: 'settingsHash', LEARN: 'learnHash', UID: 'uid', ALLOW: 'allowed' };

  const listeners = [];
  function on(fn) { if (typeof fn === 'function') listeners.push(fn); }
  function emit(type, data) { listeners.forEach(fn => { try { fn(type, data); } catch (e) { /* noop */ } }); }

  /* ---------------- 세션 ---------------- */
  let auth = null;
  let cancelRequested = false;           // 계정 전환·로그아웃 때 진행 중 동기화를 멈춘다
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  /** 진행 중인 동기화가 끝날 때까지(또는 시간 한도까지) 기다린다 */
  async function waitIdle(maxMs) {
    const t0 = Date.now();
    while (busy && Date.now() - t0 < (maxMs || 4000)) await sleep(60);
    return !busy;
  }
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
  /** 마지막으로 로그인했던 계정 이메일(로그아웃해도 남김) — 계정 전환 경고에 쓴다 */
  function lastEmail() { try { return localStorage.getItem('ce.lastEmail.v1') || ''; } catch (e) { return ''; } }
  function rememberEmail(email) { try { if (email) localStorage.setItem('ce.lastEmail.v1', email); } catch (e) { /* noop */ } }
  function userId() { const a = loadAuth(); return a && a.user ? a.user.id : ''; }
  /** 지금 이 기기에서 데이터를 보고 쓰는 계정(로그아웃해도 마지막 계정 유지) */
  function ownerId() { return Store.owner ? Store.owner() : ''; }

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
    const init = { method: opts.method || 'GET', headers: headers, body: body };
    /* v2.3.8: opts.timeout(ms) 이 있으면 그 시간이 지나면 요청을 중단한다.
       응답 없는 GET 이 동기화 전체를 붙잡지 않도록 설정·학습 행 조회에만 쓴다. */
    let timer = null;
    if (opts.timeout && typeof AbortController !== 'undefined') {
      const ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(() => ctrl.abort(), opts.timeout);
    }
    let res, text;
    try {
      res = await fetch(CFG.url + path, init);
      text = await res.text();
    } catch (e) {
      const err = new Error((e && e.name === 'AbortError') ? ('요청 시간 초과(' + opts.timeout + 'ms)') : ((e && e.message) || '네트워크 오류'));
      err.network = true;
      err.timeout = !!(e && e.name === 'AbortError');
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    if (!res.ok) {
      const err = new Error((data && (data.msg || data.message || data.error || data.error_description)) || ('HTTP ' + res.status));
      err.status = res.status;
      err.body = data;
      err.code = data && data.code;
      throw err;
    }
    return data;
  }
  /** 서버 함수(SQL) 호출 */
  async function rpc(name, args) {
    return req('/rest/v1/rpc/' + name, { method: 'POST', body: args || {} });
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

  /* ---------------- 허용 계정 확인 ---------------- */
  /** 이 계정이 허용 목록(allowed_emails)에 있는지. 실패하면 null(판단 보류). */
  async function checkAllowed() {
    try {
      const ok = await rpc('ce_is_allowed', {});
      const v = (ok === true || ok === 'true');
      await Store.metaSet(M.ALLOW, v ? 'yes' : 'no');
      return v;
    } catch (e) {
      return null;
    }
  }
  async function allowedState() {
    const v = await Store.metaGet(M.ALLOW);
    return v === 'yes' ? true : (v === 'no' ? false : null);
  }

  /* ---------------- 계정 전환 ---------------- */
  /**
   * 로그인 전에 이 기기 상태를 알려 준다(다른 계정 데이터가 남아 있는지).
   * 반환: { owner, currentEmail, receipts, pending, settingsProfiles, learningProfiles, isOther }
   */
  async function switchInfo() {
    const owner = ownerId();
    const mine = await Store.allReceipts();
    const fp = await Store.otherOwnerFootprint(owner);
    return {
      owner: owner,
      currentEmail: userEmail() || lastEmail(),
      signedIn: signedIn(),
      receipts: mine.length,
      pending: (await Store.outboxAll()).filter(it => it.kind === 'receipt').length,
      conflicts: await Store.confCount(),
      otherReceipts: fp.receipts || 0,
      otherPending: fp.pending || 0,
      otherSettings: fp.settingsProfiles || 0,
      otherLearning: fp.learningProfiles || 0
    };
  }

  /** 아직 계정이 없던(또는 로그아웃 상태로 만든) 이 기기 기록을 이 계정 것으로 확정한다. */
  async function claimAnonymous(uid) {
    const moved = await Store.claimAnonymous(uid);
    return moved;
  }

  /* ---------------- 인증 ---------------- */
  async function afterAuth(r) {
    const newUid = r.user.id;
    // 계정이 바뀌는 중에 이전 계정 동기화가 돌고 있으면 먼저 멈춘다(남의 계정 기록에 새 소유자가 붙는 사고 방지)
    cancelRequested = true;
    await waitIdle(5000);
    cancelRequested = false;
    const prevOwner = ownerId();
    let claimed = null;
    if (prevOwner && prevOwner !== newUid) {
      // 다른 계정 → 이전 계정 데이터는 그대로 두고(그 계정 것), 새 계정 화면에서는 완전히 빠진다.
      await Store.setOwner(newUid);
    } else if (!prevOwner) {
      // 이 기기 첫 로그인 → 로그인 전에 만든 기록은 이 계정 것으로 확정한다.
      await Store.setOwner(newUid);
      claimed = await Store.claimAnonymous(newUid);
    } else {
      await Store.setOwner(newUid);
    }
    settingsCacheReset();
    const allowed = await checkAllowed();
    return { user: r.user, switchedFrom: (prevOwner && prevOwner !== newUid) ? prevOwner : '', claimed: claimed, allowed: allowed };
  }

  function settingsCacheReset() {
    // 설정·학습 캐시만 비운다(계정별 키를 다시 읽도록). 저장된 값은 건드리지 않는다.
    try { if (window.CEStore && window.CEStore.clearSettingsCache) window.CEStore.clearSettingsCache(); } catch (e) { /* noop */ }
  }

  /* ---------------- 이메일 미인증 안내 (v2.3.5) ----------------
     Supabase는 이메일 확인 전 계정으로 로그인하면 400 + 'Email not confirmed'
     (code: email_not_confirmed)를 돌려준다. 비밀번호 오류와 똑같이 보이지 않게 구분한다. */
  const EMAIL_UNCONFIRMED = '이메일 인증이 아직 완료되지 않았습니다. 메일함(스팸함 포함)의 인증 링크를 먼저 눌러 주세요.';
  const SIGNUP_CONFIRM = '가입 요청 완료! 메일함(스팸함 포함)의 인증 링크를 누른 뒤 로그인해 주세요.';
  function isEmailUnconfirmed(e) {
    if (!e) return false;
    if (e.code === 'email_not_confirmed') return true;
    return /not\s*confirmed|email\s*not\s*confirmed/i.test(String(e.message || '') + ' ' + String((e.body && (e.body.error_description || e.body.msg || e.body.message)) || ''));
  }

  async function signIn(email, password) {
    let r;
    try {
      r = await req('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: email, password: password }, token: null });
    } catch (e) {
      /* v2.3.5: 이메일 미인증은 비밀번호 오류와 구분해 안내한다(Supabase: Email not confirmed / email_not_confirmed) */
      if (isEmailUnconfirmed(e)) {
        const err = new Error(EMAIL_UNCONFIRMED);
        err.status = e.status;
        err.code = 'email_not_confirmed';
        err.emailUnconfirmed = true;
        err.body = e.body;
        throw err;
      }
      throw e;
    }
    saveAuth({
      access_token: r.access_token, refresh_token: r.refresh_token,
      expires_at: r.expires_at || (Math.floor(Date.now() / 1000) + (r.expires_in || 3600)), user: r.user
    });
    const info = await afterAuth(r);
    rememberEmail(r.user.email || email);
    await Store.metaSet(M.UID, r.user.id);
    return info;
  }
  async function signUp(email, password) {
    const r = await req('/auth/v1/signup', { method: 'POST', body: { email: email, password: password }, token: null });
    if (!r || !r.access_token) {
      // 이메일 확인이 켜진 프로젝트에서는 세션이 바로 오지 않는다 — 실패가 아니라 '인증 메일을 보냈다'는 안내다.
      const err = new Error(SIGNUP_CONFIRM);
      err.code = 'email_not_confirmed';
      err.emailUnconfirmed = true;
      err.info = true;
      throw err;
    }
    saveAuth({
      access_token: r.access_token, refresh_token: r.refresh_token,
      expires_at: r.expires_at || (Math.floor(Date.now() / 1000) + (r.expires_in || 3600)), user: r.user
    });
    const info = await afterAuth(r);
    rememberEmail(r.user.email || email);
    await Store.metaSet(M.UID, r.user.id);
    return info;
  }
  async function signOut() {
    const a = loadAuth();
    cancelRequested = true;
    await waitIdle(4000);          // 진행 중 동기화를 멈추고 나서 세션을 비운다
    cancelRequested = false;
    saveAuth(null);
    // 계정 소유자(owner)는 그대로 둔다: 로그아웃해도 이 계정의 로컬 기록은 계속 쓴다.
    await Store.metaSet(M.UID, null);
    await Store.metaSet(M.ALLOW, null);
    // 대기열은 남겨 둔다: 이 계정으로 다시 로그인하면 이어서 올라간다.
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

  /** Storage에서 사진 1장을 내려받는다.
      v2.1.4: 다건 서명 API(/{bucket} + paths[])가 이 프로젝트에서 실패하는 경우가 있어
      인증 다운로드(authenticated, apikey + Bearer)를 먼저 쓰고, 안 되면 단건 서명으로 넘어간다. */
  async function downloadPhoto(path) {
    const clean = String(path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
    if (!clean) return null;
    const token = (loadAuth() || {}).access_token;
    if (!token) return null;
    try {
      const res = await fetch(CFG.url + '/storage/v1/object/authenticated/' + CFG.bucket + '/' + clean, {
        headers: { apikey: CFG.key, Authorization: 'Bearer ' + token }
      });
      if (res.ok) {
        const blob = await res.blob();
        if (blob && blob.size) return blob;
      }
    } catch (e) { /* 단건 서명으로 재시도 */ }
    try {
      const s = await req('/storage/v1/object/sign/' + CFG.bucket + '/' + clean, { method: 'POST', body: { expiresIn: 300 } });
      const signed = (s && (s.signedURL || s.signedUrl)) || '';
      if (!signed) return null;
      let url;
      if (signed.indexOf('http') === 0) url = signed;
      else if (signed.indexOf('/object/') === 0) url = CFG.url + '/storage/v1' + signed;
      else url = CFG.url + (signed.charAt(0) === '/' ? '' : '/') + signed;
      const res = await fetch(url);
      if (!res.ok) return null;
      const blob = await res.blob();
      return (blob && blob.size) ? blob : null;
    } catch (e) { return null; }
  }

  /** 다른 기기에서 올린 사진을 이 기기로 내려받아 붙인다(처음 열 때 1회)
      · 사진(images)과 썸네일(thumbs)을 함께 만든다 — 썸네일이 없으면 목록·모달이 빈 칸으로 보인다.
      · 사진은 있는데 썸네일만 없는 기록도 여기서 다시 만든다. */
  async function hydrate(rec) {
    if (!rec || !signedIn() || !navigator.onLine) return rec;
    const paths = rec.photoPaths || [];
    if (!paths.length) return rec;
    const haveImgs = (rec.images || []).filter(Boolean).length;
    const haveThumbs = (rec.thumbs || []).filter(Boolean).length;
    if (haveImgs && haveThumbs >= haveImgs) return rec;
    try {
      await ensureToken();
      const imgs = haveImgs ? (rec.images || []).slice() : [];
      if (!haveImgs) {
        for (const p of paths) {
          const b = await downloadPhoto(p);
          if (b) imgs.push(b);
        }
      }
      if (!imgs.length) return rec;
      let thumbs = (rec.thumbs || []).slice();
      const Ocr = window.CEOcr;
      if (Ocr && Ocr.thumbnail) {
        const made = await Promise.all(imgs.map((b, i) => {
          if (thumbs[i]) return Promise.resolve(thumbs[i]);
          return Ocr.thumbnail(b, 420).catch(() => '');
        }));
        if (made.filter(Boolean).length) thumbs = made;
      }
      const patch = {};
      if (!haveImgs) patch.images = imgs;
      if (thumbs.filter(Boolean).length) patch.thumbs = thumbs;
      if (Object.keys(patch).length) {
        await Store.localPatch(rec.id, patch);
        rec = Object.assign({}, rec, patch);
      }
    } catch (e) { /* 사진은 다음에 다시 시도 */ }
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
      serverSeq: row.seq != null ? Number(row.seq) : null,
      baseSeq: row.seq != null ? Number(row.seq) : 0,
      serverUpdatedAt: row.server_updated_at || null,
      conflict: false,
      images: []
    });
    // 사진 구성이 그대로면 이 기기에 이미 받아 둔 사진을 유지한다(다시 내려받지 않음)
    if (prev && Array.isArray(prev.images) && prev.images.length &&
        JSON.stringify(prev.photoPaths || []) === JSON.stringify(rec.photoPaths)) {
      rec.images = prev.images;
    }
    return rec;
  }

  /* ---------------- 충돌 보관 ---------------- */
  async function recordConflict(localRec, remoteRow, forOwner) {
    const entry = {
      id: localRec.id,
      local: recordData(localRec),
      remote: remoteRow || null,
      detectedAt: new Date().toISOString()
    };
    const ownerForEntry = forOwner === undefined ? null : forOwner;
    if (ownerForEntry !== null) {
      // 소유자를 명시해 저장한다(동기화 도중 계정이 바뀌어도 남의 계정으로 섞이지 않게)
      const saved = await Store.confPutAs(entry, ownerForEntry);
      await Store.localPatch(localRec.id, { conflict: true });
      emit('conflict', { id: localRec.id });
      return saved;
    }
    const saved = await Store.confPut(entry);
    await Store.localPatch(localRec.id, { conflict: true });
    emit('conflict', { id: localRec.id });
    return saved;
  }

  /** 충돌 목록(사용자가 고를 수 있게 요약해 준다) */
  async function conflicts() {
    const rows = await Store.confAll();
    return rows.map(c => ({
      id: c.id,
      detectedAt: c.detectedAt || c.at,
      mine: { vendor: (c.local || {}).vendor || '', amount: Number((c.local || {}).amount) || 0, date: (c.local || {}).date || '', deleted: !!(c.local || {}).deletedAt },
      theirs: c.remote ? { vendor: c.remote.vendor || '', amount: Number(c.remote.amount) || 0, date: c.remote.date || '', deleted: !!c.remote.deleted_at } : null
    }));
  }

  /**
   * 충돌 해결 — choice: 'mine'(이 기기 것으로 올리기) | 'server'(서버 것으로 맞추기)
   */
  async function resolveConflict(id, choice) {
    const c = await Store.confGet(id);
    if (!c) throw new Error('충돌 정보를 찾지 못했습니다.');
    if (choice === 'server') {
      if (c.remote) {
        const rec = recordOf(c.remote);
        await Store.applyRemote(rec, Store.owner());
      } else {
        await Store.localPatch(id, { conflict: false });
      }
      await Store.confDel(id);
      return { resolved: 'server' };
    }
    // 내 것으로 올리기: 서버가 그 사이 또 바뀌었더라도 사용자가 고른 쪽을 확정한다.
    const localRec = c.local || {};
    const base = c.remote && c.remote.seq != null ? Number(c.remote.seq) : 0;
    const rec = Object.assign({}, localRec, { id: id, baseSeq: base, forcePush: true, conflict: false });
    await Store.applyRemote(rec, Store.owner());            // 로컬에 확정 저장
    await Store.outboxPut('receipt', id);
    await Store.confDel(id);
    const r = await pushOutbox();
    return { resolved: 'mine', pushed: r.pushed };
  }

  /* ---------------- 올리기 ---------------- */
  let busy = false;
  async function pushOutbox(runOwner) {
    const items = (await Store.outboxAll()).filter(it => it.kind === 'receipt');
    if (!items.length) return { pushed: 0, left: 0, conflicts: 0, months: {} };
    const raws = await Store.allReceiptsRaw();
    const byId = {};
    raws.forEach(r => { byId[r.id] = r; });
    const queue = items.slice(0, CFG.pushLimit);
    let pushed = 0, conflictHits = 0;
    const months = {};
    for (const it of queue) {
      if (cancelRequested) break;
      const rec = byId[it.ref];
      if (!rec) { await Store.outboxDel('receipt:' + it.ref); continue; }
      let res = null;
      try {
        if (!rec.deletedAt) {
          const up = await uploadPhotos(rec);
          if (up && Array.isArray(up.paths) && up.paths.length) {
            rec.photoPaths = up.paths;
            rec.cloudPhotos = up.cloudPhotos;
            await Store.localPatch(rec.id, { photoPaths: up.paths, cloudPhotos: up.cloudPhotos });
          }
        }
        const payload = Object.assign(rowOf(rec), {
          base_seq: Number(rec.baseSeq || 0),
          force: !!rec.forcePush
        });
        res = await rpc('ce_push_receipt', { p: payload });
      } catch (e) {
        if (e.status === 401) { try { await ensureToken(); } catch (e2) { break; } }
        break;                                // 네트워크·서버 오류: 남은 항목은 다음 동기화에서 재시도
      }
      if (res && (res.status === 'ok' || res.status === 'noop')) {
        const row = res.row || {};
        await Store.localPatch(rec.id, {
          baseSeq: row.seq != null ? Number(row.seq) : (rec.baseSeq || 0),
          serverSeq: row.seq != null ? Number(row.seq) : (rec.serverSeq || null),
          serverUpdatedAt: row.server_updated_at || null,
          forcePush: false,
          conflict: false
        });
        await Store.outboxDel('receipt:' + rec.id);
        pushed++;
        months[rec.month || monthOf(rec.date)] = true;
      } else if (res && res.status === 'conflict') {
        await recordConflict(rec, res.row || null, runOwner);
        await Store.outboxDel('receipt:' + rec.id);     // 무한 재시도 방지(두 판 모두 보관됨)
        conflictHits++;
      }
    }
    const left = (await Store.outboxAll()).filter(it => it.kind === 'receipt').length;
    return { pushed: pushed, left: left, conflicts: conflictHits, months: months };
  }

  /* ---------------- 받기 ---------------- */
  async function pullChanges(runOwner) {
    let cursor = Number(await Store.metaGet(M.CUR) || 0);
    let applied = 0, conflicts = 0, rounds = 0;
    const months = {};
    const raws = await Store.allReceiptsRaw();
    const local = {};
    raws.forEach(r => { local[r.id] = r; });
    const pending = {};
    (await Store.outboxAll()).filter(it => it.kind === 'receipt').forEach(it => { pending[it.ref] = true; });
    while (rounds < CFG.pullRounds) {
      rounds++;
      if (cancelRequested) break;
      const rows = await req('/rest/v1/receipts?select=*&seq=gt.' + cursor + '&order=seq.asc&limit=' + CFG.pullLimit);
      if (!Array.isArray(rows) || !rows.length) break;
      for (const row of rows) {
        if (cancelRequested) break;
        const prev = local[row.id] || null;
        const incoming = recordOf(row, prev);
        const sameTime = prev && String(prev.updatedAt || '') === String(row.updated_at || '') &&
          String(prev.deletedAt || '') === String(row.deleted_at || '');
        if (!prev) {
          await Store.applyRemote(incoming, runOwner);
          applied++;
          months[row.month] = true;
        } else if (prev.conflict) {
          // 이미 충돌로 보관 중 → 로컬을 건드리지 않고 서버 쪽 판만 최신으로 갱신
          const c = await Store.confGet(prev.id);
          if (c) { c.remote = row; await Store.confPut(c); }
        } else if (sameTime) {
          // 같은 판 → 서버 기준 버전만 기록(시계 비교 없이 seq만 쓴다)
          await Store.localPatch(prev.id, {
            serverSeq: Number(row.seq), baseSeq: Number(row.seq),
            serverUpdatedAt: row.server_updated_at || null
          });
        } else if (pending[row.id]) {
          // 이 기기에 아직 안 올린 수정이 있다 → 덮어쓰지 않고 충돌로 남긴다
          await recordConflict(prev, row, runOwner);
          conflicts++;
        } else {
          await Store.applyRemote(incoming, runOwner);
          applied++;
          months[row.month] = true;
        }
        if (Number(row.seq) > cursor) cursor = Number(row.seq);
      }
      if (rows.length < CFG.pullLimit) break;
    }
    await Store.metaSet(M.CUR, cursor);
    return { applied: applied, conflicts: conflicts, cursor: cursor, months: months };
  }

  /* ---------------- 설정·학습 ---------------- */
  const STAMP_SYNC_MAX = 60000;   // v2.2.4: 도장 data URL 을 클라우드 설정에 함께 올릴 최대 길이
  function syncableSettings() {
    const s = Store.loadSettings();
    const out = {
      author: s.author || '', dept: s.dept || '', deptCustom: s.deptCustom || '',
      card4: s.card4 || '', approval: s.approval || '',
      favorites: s.favorites || [], monthOverrides: s.monthOverrides || {}
    };
    /* v2.2.4: 내 도장(투명 PNG)도 settings_json 안에 함께 올려 다른 기기와 맞춘다.
       기존 user_settings.settings_json(jsonb)에 키만 더하는 것이라 스키마 변경이 없다.
       너무 큰 값은 올리지 않고 이 기기에만 둔다(쓰기 오류·용량 낭비 방지). */
    if (s.stamp && typeof s.stamp === 'string' && s.stamp.indexOf('data:image/') === 0 && s.stamp.length <= STAMP_SYNC_MAX) {
      out.stamp = s.stamp;
      out.stampW = Number(s.stampW) || 0;
      out.stampH = Number(s.stampH) || 0;
      out.stampOn = !!s.stampOn;
    }
    /* v2.3.0: CS수당 내역도 같은 settings_json 안에 올린다(작은 배열 — 스키마 변경 없음).
       다른 기기에서도 같은 출장 내역·신청서가 보인다. */
    if (Array.isArray(s.allowances) && s.allowances.length) out.allowances = s.allowances;
    return out;
  }
  function hashOf(obj) {
    try {
      /* v2.3.6.1: 키 순서가 달라도 같은 내용이면 같은 해시가 되도록 재귀 정렬해서 직렬화한다.
         (Supabase jsonb 는 키 순서를 바꿔 돌려주므로 순서 그대로 stringify 하면 같은 설정도 다른 해시가 됐다) */
      const canon = (v) => {
        if (Array.isArray(v)) return v.map(canon);
        if (v && typeof v === 'object' && v.constructor && v.constructor.name === 'Object') {
          const out = {};
          Object.keys(v).sort().forEach(k => { out[k] = canon(v[k]); });
          return out;
        }
        return v;
      };
      return JSON.stringify(canon(obj));
    } catch (e) { return ''; }
  }
  /** 저장해 둔 기준 해시(예전 버전은 키 순서 그대로의 JSON 문자열)도 같은 규칙의 해시로 맞춘다 */
  function normStoredHash(h) {
    if (h == null) return null;
    try { return hashOf(JSON.parse(h)); } catch (e) { return h; }
  }
  function isDefaultSettings(s) {
    const d = Store.DEFAULT_SETTINGS;
    return (s.author || '') === d.author && (s.dept || '') === d.dept && !s.card4 && !s.approval &&
      (!s.favorites || JSON.stringify(s.favorites) === JSON.stringify(d.favorites)) &&
      (!s.monthOverrides || !Object.keys(s.monthOverrides).length);
  }

  /* v2.3.8: 설정·학습 행 조회는 "행이 정말 없음(HTTP 200 []])" 과 "읽지 못함(오류)" 을 반드시 구분한다.
     예전에는 GET 오류를 catch → rows=[] 로 바꿔 remote=null("클라우드에 행이 없다")로 착각,
     로컬 기본값을 POST 로 덮어썼다. 그 값이 다시 다른 기기로 pull 되어 설정이 되돌아갔다. */
  const ROW_FETCH_TIMEOUT = 15000;
  async function fetchOneRow(table) {
    let rows;
    try {
      rows = await req('/rest/v1/' + table + '?select=*&limit=1', { timeout: ROW_FETCH_TIMEOUT });
    } catch (e) {
      return { ok: false, error: e };
    }
    if (!Array.isArray(rows)) return { ok: false, error: new Error(table + ' 응답이 배열이 아닙니다.') };
    return { ok: true, row: rows.length ? rows[0] : null };
  }

  function learningHashNow() {
    const s = (window.CELearn && window.CELearn.exportState()) || {};
    return hashOf({ v: s.vendors || {}, c: s.categories || {} });
  }

  async function syncSettings() {
    const localJson = syncableSettings();
    const localHash = hashOf(localJson);
    const pushedHash = normStoredHash(await Store.metaGet(M.SET));
    /* v2.3.8: GET 이 실패하면(네트워크·5xx·시간 초과·형식 오류) 아무것도 하지 않고 건너뛴다.
       로컬 설정은 그대로 두고 POST 도 하지 않는다. 다음 동기화에서 다시 시도한다. */
    const fetched = await fetchOneRow('user_settings');
    if (!fetched.ok) return 'skipped-error';
    const remote = fetched.row;          // null 은 HTTP 200 [] 로 행이 정말 없을 때뿐이다
    const remoteHash = remote ? hashOf(remote.settings_json || {}) : null;

    if (remote && remoteHash !== localHash) {
      // v2.3.6.1: 새 기기(pushedHash === null)에서 로컬이 기본값 그대로면 localDirty=false → 클라우드 설정을 pull.
      // (예전에는 pushedHash === null 이라 localHash !== pushedHash 가 항상 참 → 기본값을 push 해
      //  도장·CS수당·카드 끝 4자리 같은 클라우드 설정을 덮어썼다.)
      const localDirty = pushedHash === null ? !isDefaultSettings(localJson) : (localHash !== pushedHash);
      if (!localDirty) {
        // v2.3.8: GET 을 기다리는 동안 사용자가 기본값을 고쳤으면 클라우드 값으로 덮어쓰지 않는다
        if (hashOf(syncableSettings()) !== localHash) return 'skipped-dirty';
        Store.saveSettings(Object.assign({}, remote.settings_json));
        await Store.metaSet(M.SET, remoteHash);
        return 'pulled';
      }
    }
    if (localHash !== pushedHash || !remote) {
      if (remote && remoteHash === localHash) {
        // 내용이 이미 클라우드와 같다 — 헛된 덮어쓰기를 하지 않고 기준 해시만 맞춘다
        await Store.metaSet(M.SET, localHash);
        return 'none';
      }
      // v2.3.8: 그사이 로컬이 또 바뀌었으면 지금 스냅샷을 올리지 않고 다음 동기화에 맡긴다
      if (hashOf(syncableSettings()) !== localHash) return 'skipped-dirty';
      await req('/rest/v1/user_settings?on_conflict=user_id', {
        method: 'POST', body: [{ user_id: userId(), settings_json: localJson }],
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
    const localHash = learningHashNow();
    const pushedHash = normStoredHash(await Store.metaGet(M.LEARN));
    /* v2.3.8: syncSettings 와 같은 규칙 — GET 오류면 POST 하지 않고 건너뛴다(빈 학습 기록으로 덮어쓰기 방지) */
    const fetched = await fetchOneRow('learning_rules');
    if (!fetched.ok) return 'skipped-error';
    const remote = fetched.row;
    const remoteHash = remote ? hashOf({ v: remote.vendors_json || {}, c: remote.categories_json || {} }) : null;
    const localEmpty = !Object.keys(state.vendors || {}).length && !Object.keys(state.categories || {}).length;
    if (remote && remoteHash !== localHash && (localHash === pushedHash)) {
      if (learningHashNow() !== localHash) return 'skipped-dirty';
      window.CELearn.importState({ version: state.version || 2, vendors: remote.vendors_json || {}, categories: remote.categories_json || {} }, 'replace');
      await Store.metaSet(M.LEARN, remoteHash);
      return 'pulled';
    }
    if (localHash !== pushedHash && !(localEmpty && remote)) {
      if (learningHashNow() !== localHash) return 'skipped-dirty';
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

  /* ---------------- 보관 대장 상태 ---------------- */
  /** 월별 드라이브 보관 대장 — 무효화(stale)된 달은 사진 정리 대상에서 빠지고 재보관이 필요하다 */
  async function manifests() {
    if (!signedIn()) return [];
    try {
      const rows = await req('/rest/v1/archive_manifests?select=month,archived_at,invalidated_at,stale,receipt_count,total_amount&order=month.desc');
      return Array.isArray(rows) ? rows : [];
    } catch (e) { return []; }
  }
  /** 이번 동기화로 바뀐 달 중 '보관 대장이 무효화된' 달을 찾는다 */
  async function staleMonths(months) {
    const keys = Object.keys(months || {});
    if (!keys.length) return [];
    const all = await manifests();
    return all.filter(m => m.stale || m.invalidated_at).filter(m => keys.indexOf(m.month) >= 0).map(m => m.month);
  }

  /* ---------------- 동기화 실행 ---------------- */
  async function sync(opts) {
    opts = opts || {};
    if (!signedIn()) return { ok: false, reason: 'signed-out' };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, reason: 'offline' };
    if (busy) return { ok: false, reason: 'busy' };
    const allowed = await checkAllowed();
    if (allowed === false) {
      emit('not-allowed');
      return { ok: false, reason: 'not-allowed' };
    }
    busy = true;
    cancelRequested = false;
    const runOwner = Store.owner();
    emit('start');
    try {
      await ensureToken();
      let push = { pushed: 0, left: 0, conflicts: 0, months: {} };
      let pull = { applied: 0, conflicts: 0, cursor: 0, months: {} };
      try {
        push = await pushOutbox(runOwner);
      } catch (e) { if (e.status === 401) await ensureToken(); else throw e; }
      try {
        pull = await pullChanges(runOwner);
      } catch (e) { if (e.status === 401) await ensureToken(); else throw e; }
      const set = await syncSettings();
      const learn = await syncLearning();
      const at = new Date().toISOString();
      await Store.metaSet(M.LAST, at);
      const months = Object.assign({}, push.months || {}, pull.months || {});
      const stale = await staleMonths(months);
      const out = {
        ok: true, pushed: push.pushed, left: push.left, applied: pull.applied,
        conflicts: (push.conflicts || 0) + (pull.conflicts || 0),
        settings: set, learning: learn, at: at, stale: stale
      };
      emit('done', out);
      if (stale.length) emit('stale', stale);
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
      // 서버에 없거나, 이 기기 기록이 더 최신일 때만 올린다. (서버가 그 사이 바뀌었으면 서버가 충돌로 돌려준다)
      if (!theirs || String(r.updatedAt || '') > String(theirs) || r.forcePush) {
        await Store.outboxPut('receipt', r.id);
        queued++;
      }
    }
    let rounds = 0, pushed = 0, conflicts = 0;
    while (rounds < 40) {
      rounds++;
      const res = await pushOutbox();
      pushed += res.pushed;
      conflicts += res.conflicts || 0;
      if (!res.left || !res.pushed) break;
    }
    return {
      queued: queued, pushed: pushed, conflicts: conflicts,
      left: (await Store.outboxAll()).filter(i => i.kind === 'receipt').length
    };
  }

  async function status() {
    const pending = (await Store.outboxAll()).filter(i => i.kind === 'receipt').length;
    const conf = await Store.confCount();
    if (!signedIn()) return { signedIn: false, pending: pending, conflicts: conf, lastSyncAt: await Store.metaGet(M.LAST) };
    return {
      signedIn: true,
      email: userEmail(),
      owner: ownerId(),
      allowed: await allowedState(),
      pending: pending,
      conflicts: conf,
      lastSyncAt: await Store.metaGet(M.LAST),
      cursor: await Store.metaGet(M.CUR)
    };
  }

  /* ---------------- v2.3.0: 관리자 — 허용 목록(allowed_emails) ----------------
     쓰기는 Supabase RLS 정책으로 '관리자 이메일'만 허용한다(정책 SQL: supabase/migration_v230_admin.sql).
     관리자가 아니면 서버가 빈 목록/403 을 돌려주고 앱은 카드 자체를 보여 주지 않는다. */
  async function adminListAllowed() {
    if (!signedIn()) throw new Error('로그인이 필요합니다.');
    const rows = await req('/rest/v1/allowed_emails?select=email,note,created_at&order=created_at.asc');
    return Array.isArray(rows) ? rows : [];
  }
  async function adminAddAllowed(email, note) {
    if (!signedIn()) throw new Error('로그인이 필요합니다.');
    const body = { email: String(email || '').trim().toLowerCase() };
    if (note) body.note = String(note);
    return req('/rest/v1/allowed_emails', { method: 'POST', body: body, prefer: 'return=representation' });
  }
  async function adminDelAllowed(email) {
    if (!signedIn()) throw new Error('로그인이 필요합니다.');
    return req('/rest/v1/allowed_emails?email=eq.' + encodeURIComponent(String(email || '').trim().toLowerCase()), { method: 'DELETE' });
  }

  window.CESync = {
    CFG, on, signedIn, userEmail, lastEmail, userId, ownerId,
    adminListAllowed, adminAddAllowed, adminDelAllowed,
    signIn, signUp, signOut, ensureToken, checkAllowed, allowedState, rpc, isEmailUnconfirmed,
    EMAIL_UNCONFIRMED, SIGNUP_CONFIRM,
    sync, migrateLocal, status, hydrate, switchInfo,
    syncableSettings,
    conflicts, resolveConflict, manifests, staleMonths,
    compressForCloud, sha256Hex, loadImage,
    get busy() { return busy; }
  };
})();
