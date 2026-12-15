/* 사용자 수정 학습 — 원본 OCR 상호/키워드 → 최종 상호명·분류를 기기 안에만 저장하고 다음 인식에 보정 적용
   저장 위치: localStorage 'ce.learning.v1' (서버 전송 없음, JSON 백업에 포함) */
(function () {
  'use strict';

  const KEY = 'ce.learning.v1';
  const MAX_ENTRIES = 300;
  const APPLY_MIN_SIM = 0.84;   // 유사 업체로 볼 최소 유사도

  function blank() { return { version: 1, vendors: {}, updatedAt: null }; }
  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return blank();
      const d = JSON.parse(raw);
      if (!d || typeof d !== 'object') return blank();
      if (!d.vendors || typeof d.vendors !== 'object') d.vendors = {};
      d.version = 1;
      return d;
    } catch (e) { return blank(); }
  }
  function save(d) {
    d.updatedAt = new Date().toISOString();
    try { localStorage.setItem(KEY, JSON.stringify(d)); } catch (e) { /* 용량 초과 등은 무시(학습은 보조 자료) */ }
    return d;
  }

  // 상호 비교용 키: 공백·기호 제거, 소문자
  function keyOf(s) {
    return String(s == null ? '' : s).toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
  }

  function lev(a, b) {
    if (a === b) return 0;
    if (!a || !b) return Math.max(a.length, b.length);
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) {
        cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
      }
      prev = cur;
    }
    return prev[b.length];
  }
  function sim(a, b) {
    a = keyOf(a); b = keyOf(b);
    if (!a || !b) return 0;
    if (a === b) return 1;
    return 1 - lev(a, b) / Math.max(a.length, b.length);
  }

  /** 사용자가 고친 내용을 학습한다.
   *  opts = { ocrVendor, vendor, ocrItemId, itemId, bucket, text }  (모두 최종/원본 값)
   *  - 상호가 바뀌었거나 분류가 바뀐 경우에만 기록한다.
   */
  function record(opts) {
    opts = opts || {};
    const ocrVendor = String(opts.ocrVendor || '').trim();
    const vendor = String(opts.vendor || '').trim();
    const ocrItemId = String(opts.ocrItemId || '');
    const itemId = String(opts.itemId || '');
    const vendorChanged = !!vendor && keyOf(vendor) !== keyOf(ocrVendor);
    const itemChanged = !!itemId && itemId !== ocrItemId && !!ocrItemId;
    // OCR이 읽은 상호가 있어야만 '원본 → 수정' 짝을 만들 수 있다(수동 입력만으로는 학습하지 않음)
    const seed = ocrVendor;
    const k = keyOf(seed);
    if (!k || k.length < 2) return null;
    if (!vendorChanged && !itemChanged) return null;

    const d = load();
    const now = new Date().toISOString();
    const cur = d.vendors[k] || {
      id: k, ocrVendor: ocrVendor, vendor: vendor, itemId: '', bucket: '',
      count: 0, vendorFix: 0, itemFix: 0, firstAt: now, updatedAt: now
    };
    if (vendorChanged) { cur.vendor = vendor; cur.vendorFix = (cur.vendorFix || 0) + 1; }
    if (itemChanged) { cur.itemId = itemId; cur.bucket = String(opts.bucket || ''); cur.itemFix = (cur.itemFix || 0) + 1; }
    if (ocrVendor) cur.ocrVendor = ocrVendor;
    cur.count = (cur.count || 0) + 1;
    cur.updatedAt = now;
    d.vendors[k] = cur;

    // 오래된 항목 정리(최대 300개)
    const ids = Object.keys(d.vendors);
    if (ids.length > MAX_ENTRIES) {
      ids.sort((a, b) => String(d.vendors[a].updatedAt).localeCompare(String(d.vendors[b].updatedAt)));
      ids.slice(0, ids.length - MAX_ENTRIES).forEach(id => { delete d.vendors[id]; });
    }
    save(d);
    return cur;
  }

  /** OCR 결과에 학습 내용을 적용한다 (fields.vendor / fields.category 를 직접 보정). */
  function applyTo(result) {
    if (!result || !result.fields) return result;
    const d = load();
    const entries = Object.values(d.vendors || {});
    if (!entries.length) return result;

    const ocrVendor = result.fields.vendor ? result.fields.vendor.value : '';
    let match = null, reason = '';
    const k = keyOf(ocrVendor);
    if (k) {
      if (d.vendors[k]) { match = d.vendors[k]; reason = '동일 상호'; }
      if (!match) {
        let best = null;
        for (const e of entries) {
          let s = sim(k, e.id);
          // 한쪽이 다른 쪽을 포함하면(예: "서처무고" ↔ "대서처무고", "GS25" ↔ "GS25테헤란점") 같은 업체로 본다
          const short = Math.min(k.length, e.id.length);
          if (short >= 3 && (k.indexOf(e.id) >= 0 || e.id.indexOf(k) >= 0)) s = Math.max(s, 0.9);
          if (!best || s > best.s) best = { e: e, s: s };
        }
        if (best && best.s >= APPLY_MIN_SIM) { match = best.e; reason = `유사 상호 ${Math.round(best.s * 100)}%`; }
      }
    }
    if (!match) return result;

    const out = Object.assign({}, result);
    out.fields = Object.assign({}, result.fields);
    const applied = [];
    if (match.vendor && keyOf(match.vendor) !== keyOf(ocrVendor)) {
      out.fields.vendor = {
        value: match.vendor,
        conf: Math.max(Number(result.fields.vendor.conf) || 0, 93),
        evidence: `학습된 상호 (${match.vendorFix || match.count}회 수정)${ocrVendor ? ` · 원본 "${ocrVendor}"` : ''}`,
        learned: true
      };
      applied.push('상호');
    }
    if (match.itemId && (!result.fields.category.value || result.fields.category.value !== match.itemId)) {
      out.fields.category = {
        value: match.itemId,
        bucket: match.bucket || result.fields.category.bucket,
        conf: Math.max(Number(result.fields.category.conf) || 0, 93),
        evidence: `학습된 분류 (${match.itemFix || match.count}회 수정)${reason ? ' · ' + reason : ''}`,
        learned: true
      };
      applied.push('분류');
    }
    out.learning = { applied: applied, entry: { ocrVendor: match.ocrVendor, vendor: match.vendor, itemId: match.itemId, count: match.count }, reason: reason };
    return out;
  }

  function list() {
    const d = load();
    return Object.values(d.vendors || {})
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map(e => Object.assign({}, e));
  }
  function count() { return list().length; }
  function remove(id) {
    const d = load();
    if (d.vendors[id]) { delete d.vendors[id]; save(d); }
    return list();
  }
  function reset() {
    try { localStorage.removeItem(KEY); } catch (e) { /* noop */ }
  }
  function exportState() { return load(); }
  function importState(state, mode) {
    if (!state || typeof state !== 'object' || !state.vendors) return 0;
    const d = mode === 'replace' ? blank() : load();
    let n = 0;
    Object.keys(state.vendors).forEach(k => {
      const e = state.vendors[k];
      if (!e || !e.id) return;
      const cur = d.vendors[e.id];
      if (!cur || mode === 'replace') { d.vendors[e.id] = Object.assign({}, e); n++; }
      else {   // 병합: 더 많이 수정된 쪽의 값을 유지
        const pick = (e.count || 0) > (cur.count || 0) ? e : cur;
        d.vendors[e.id] = Object.assign({}, cur, pick);
        n++;
      }
    });
    save(d);
    return n;
  }

  window.CELearn = { record, applyTo, list, count, remove, reset, exportState, importState, keyOf, sim, KEY };
})();
