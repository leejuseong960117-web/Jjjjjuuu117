/* 사용자 수정 학습 (v1.3) — '상호명 보정'과 '지출 분류'를 서로 독립된 구조로 관리한다.
   · 상호명 보정(vendors): OCR이 읽은 상호 → 사용자가 고친 상호  (업체 이름만 다룬다)
   · 지출 분류(categories): 업체별로 사용자가 고른 지출 항목의 이력  (분류만 다룬다)
   · 같은 업체에서 서로 다른 분류를 쓴 이력이 있으면(충돌) 절대 자동으로 덮어쓰지 않고,
     후보만 보여 주고 사용자가 고르게 한다.
   저장 위치: localStorage 'ce.learning.v2.<계정>' (기기 안, 계정별 분리 — JSON 백업에 포함) */
(function () {
  'use strict';

  const LEGACY_KEY = 'ce.learning.v1';
  const KEY_BASE = 'ce.learning.v2.';
  /** v2.1: 학습 기록도 계정별로 분리한다(계정 A의 상호·분류 학습이 계정 B에 적용되지 않도록) */
  function storeKey() {
    const o = (window.CEStore && window.CEStore.owner) ? (window.CEStore.owner() || 'local') : 'local';
    return KEY_BASE + o;
  }
  const KEY = LEGACY_KEY;   // 호환용 이름(더 이상 직접 쓰지 않는다)
  const MAX_VENDORS = 300;
  const MAX_CATEGORY_VENDORS = 300;
  const MAX_ITEMS_PER_VENDOR = 6;
  const APPLY_MIN_SIM = 0.84;   // 유사 업체로 볼 최소 유사도

  function blank() { return { version: 2, vendors: {}, categories: {}, updatedAt: null }; }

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
  function nowISO() { return new Date().toISOString(); }

  /* ---------------- 저장/불러오기 + v1 구조 이관 ---------------- */
  function migrateV1(d) {
    // v1: vendors[key] = {id, ocrVendor, vendor, itemId, bucket, count, vendorFix, itemFix, ...}
    const out = blank();
    Object.keys(d.vendors || {}).forEach(k => {
      const e = d.vendors[k] || {};
      if (e.vendor && e.ocrVendor && keyOf(e.vendor) !== keyOf(e.ocrVendor)) {
        out.vendors[e.id || k] = {
          id: e.id || k, ocrVendor: e.ocrVendor, vendor: e.vendor,
          vendorFix: Number(e.vendorFix) || Number(e.count) || 1,
          firstAt: e.firstAt || e.updatedAt || nowISO(), updatedAt: e.updatedAt || nowISO()
        };
      }
      if (e.itemId) {
        const vkey = keyOf(e.vendor || e.ocrVendor);
        if (vkey) {
          addCategoryStat(out, vkey, e.vendor || e.ocrVendor, e.itemId, e.bucket, Number(e.itemFix) || Number(e.count) || 1, e.updatedAt);
        }
      }
    });
    return out;
  }

  function addCategoryStat(d, vkey, vendorName, itemId, bucket, count, when) {
    if (!vkey || !itemId) return;
    const cur = d.categories[vkey] || { id: vkey, vendor: vendorName || '', items: {}, updatedAt: when || nowISO() };
    if (!cur.items) cur.items = {};
    const it = cur.items[itemId] || { itemId: itemId, bucket: bucket || '', count: 0, lastAt: when || nowISO() };
    it.count += Number(count) || 1;
    if (bucket) it.bucket = bucket;
    it.lastAt = when || nowISO();
    cur.items[itemId] = it;
    if (vendorName) cur.vendor = vendorName;
    cur.updatedAt = when || nowISO();
    d.categories[vkey] = cur;
  }

  function load() {
    try {
      const k = storeKey();
      let raw = localStorage.getItem(k);
      if (raw == null) {
        // v2.0 이하 학습 기록은 처음 한 번만 지금 계정 것으로 옮긴다.
        const legacy = localStorage.getItem(LEGACY_KEY);
        if (legacy != null) { raw = legacy; try { localStorage.setItem(k, legacy); localStorage.removeItem(LEGACY_KEY); } catch (e2) { /* noop */ } }
      }
      if (!raw) return blank();
      const d = JSON.parse(raw);
      if (!d || typeof d !== 'object') return blank();
      if (d.version !== 2 || !d.categories) {
        const migrated = migrateV1(d);
        save(migrated);
        return migrated;
      }
      if (!d.vendors || typeof d.vendors !== 'object') d.vendors = {};
      if (!d.categories || typeof d.categories !== 'object') d.categories = {};
      return d;
    } catch (e) { return blank(); }
  }
  function save(d) {
    d.version = 2;
    d.updatedAt = nowISO();
    try { localStorage.setItem(storeKey(), JSON.stringify(d)); } catch (e) { /* 용량 초과 등은 무시(학습은 보조 자료) */ }
    return d;
  }

  /* ---------------- 기록 ---------------- */
  /**
   * 사용자가 고친 내용을 학습한다(상호·분류를 각각 따로).
   * opts = { ocrVendor, vendor, ocrItemId, itemId, bucket }
   */
  function record(opts) {
    opts = opts || {};
    const ocrVendor = String(opts.ocrVendor || '').trim();
    const vendor = String(opts.vendor || '').trim();
    const ocrItemId = String(opts.ocrItemId || '');
    const itemId = String(opts.itemId || '');
    const bucket = String(opts.bucket || '');
    const vendorChanged = !!vendor && !!ocrVendor && keyOf(vendor) !== keyOf(ocrVendor);
    const itemChanged = !!itemId && itemId !== ocrItemId;
    if (!vendorChanged && !itemChanged) return null;
    const d = load();
    const now = nowISO();
    const touched = [];

    // 1) 상호명 보정 규칙 (OCR 상호 → 고친 상호)
    if (vendorChanged) {
      const k = keyOf(ocrVendor);
      if (k && k.length >= 2) {
        const cur = d.vendors[k] || { id: k, ocrVendor: ocrVendor, vendor: vendor, vendorFix: 0, firstAt: now, updatedAt: now };
        cur.vendor = vendor;
        cur.ocrVendor = ocrVendor;
        cur.vendorFix = (cur.vendorFix || 0) + 1;
        cur.updatedAt = now;
        d.vendors[k] = cur;
        touched.push('vendor');
      }
    }

    // 2) 지출 분류 이력 (최종 상호 기준)
    if (itemChanged) {
      const vkey = keyOf(vendor || ocrVendor);
      if (vkey) {
        addCategoryStat(d, vkey, vendor || ocrVendor, itemId, bucket, 1, now);
        touched.push('category');
      }
    }
    if (!touched.length) return null;

    trim(d);
    save(d);
    return { vendorKey: keyOf(vendor || ocrVendor), vendorChanged: vendorChanged, itemChanged: itemChanged };
  }

  function trim(d) {
    const vids = Object.keys(d.vendors);
    if (vids.length > MAX_VENDORS) {
      vids.sort((a, b) => String(d.vendors[a].updatedAt).localeCompare(String(d.vendors[b].updatedAt)));
      vids.slice(0, vids.length - MAX_VENDORS).forEach(id => { delete d.vendors[id]; });
    }
    const cids = Object.keys(d.categories);
    if (cids.length > MAX_CATEGORY_VENDORS) {
      cids.sort((a, b) => String(d.categories[a].updatedAt).localeCompare(String(d.categories[b].updatedAt)));
      cids.slice(0, cids.length - MAX_CATEGORY_VENDORS).forEach(id => { delete d.categories[id]; });
    }
    Object.keys(d.categories).forEach(id => {
      const items = d.categories[id].items || {};
      const keys = Object.keys(items);
      if (keys.length > MAX_ITEMS_PER_VENDOR) {
        keys.sort((a, b) => (items[b].count || 0) - (items[a].count || 0));
        keys.slice(MAX_ITEMS_PER_VENDOR).forEach(k => { delete items[k]; });
      }
    });
  }

  /* ---------------- 적용 ---------------- */
  function categoryStats(d, vendorName) {
    const key = keyOf(vendorName);
    if (!key) return null;
    if (d.categories[key]) return d.categories[key];
    // 표기만 조금 다른 업체
    let best = null;
    Object.keys(d.categories).forEach(k => {
      const e = d.categories[k];
      let s = sim(key, k);
      const short = Math.min(key.length, k.length);
      if (short >= 3 && (key.indexOf(k) >= 0 || k.indexOf(key) >= 0)) s = Math.max(s, 0.9);
      if (!best || s > best.s) best = { e: e, s: s };
    });
    return best && best.s >= 0.9 ? best.e : null;
  }

  function itemList(cat) {
    return Object.values(cat.items || {}).filter(i => i && i.itemId).sort((a, b) => (b.count || 0) - (a.count || 0));
  }

  /** OCR 결과에 학습 내용을 적용한다. 상호와 분류를 따로 판단한다. */
  function applyTo(result) {
    if (!result || !result.fields) return result;
    const d = load();
    const out = Object.assign({}, result);
    out.fields = Object.assign({}, result.fields);
    const applied = [];
    const notes = [];
    const ocrVendor = result.fields.vendor ? result.fields.vendor.value : '';

    // 1) 상호명 보정
    let vendorRule = null, vendorReason = '';
    const k = keyOf(ocrVendor);
    if (k) {
      if (d.vendors[k]) { vendorRule = d.vendors[k]; vendorReason = '동일 상호'; }
      if (!vendorRule) {
        let best = null;
        Object.values(d.vendors).forEach(e => {
          let s = sim(k, e.id);
          const short = Math.min(k.length, e.id.length);
          if (short >= 3 && (k.indexOf(e.id) >= 0 || e.id.indexOf(k) >= 0)) s = Math.max(s, 0.9);
          if (!best || s > best.s) best = { e: e, s: s };
        });
        if (best && best.s >= APPLY_MIN_SIM) { vendorRule = best.e; vendorReason = `유사 상호 ${Math.round(best.s * 100)}%`; }
      }
    }
    let fixedVendor = ocrVendor;
    if (vendorRule && vendorRule.vendor && keyOf(vendorRule.vendor) !== k) {
      fixedVendor = vendorRule.vendor;
      out.fields.vendor = {
        value: vendorRule.vendor,
        conf: Math.max(Number(result.fields.vendor.conf) || 0, 93),
        evidence: `학습된 상호 (${vendorRule.vendorFix || 1}회 수정)${ocrVendor ? ` · 원본 "${ocrVendor}"` : ''}`,
        learned: true
      };
      applied.push('상호');
      notes.push('상호명 보정');
    }

    // 2) 지출 분류 (상호 기준 이력) — 충돌하면 자동 확정하지 않는다
    const cat = categoryStats(d, fixedVendor || ocrVendor);
    if (cat) {
      const items = itemList(cat);
      const distinct = items.length;
      if (distinct >= 2) {
        // 같은 업체인데 분류를 여러 번 다르게 쓴 이력 → 후보만 제시
        out.learningConflict = {
          vendor: fixedVendor || ocrVendor,
          candidates: items.slice(0, 4).map(i => ({ itemId: i.itemId, bucket: i.bucket || '', count: i.count || 0 }))
        };
        notes.push('분류 이력이 갈려 자동 적용하지 않음');
      } else if (distinct === 1) {
        const only = items[0];
        const cur = result.fields.category || {};
        if (only.itemId && only.itemId !== cur.value) {
          out.fields.category = {
            value: only.itemId,
            bucket: only.bucket || cur.bucket,
            conf: Math.max(Number(cur.conf) || 0, 93),
            evidence: `학습된 분류 (${only.count || 1}회)${vendorReason ? ' · ' + vendorReason : ''}`,
            learned: true
          };
          applied.push('분류');
          notes.push('지출 분류');
        }
      }
    }

    out.learning = {
      applied: applied,
      entry: {
        ocrVendor: ocrVendor,
        vendor: fixedVendor,
        itemId: (out.fields.category && out.fields.category.value) || '',
        categoryCount: cat ? (itemList(cat)[0] || {}).count || 0 : 0
      },
      reason: vendorReason,
      notes: notes
    };
    if (out.learningConflict) out.learning.conflict = out.learningConflict;
    return out;
  }

  /* ---------------- 목록·삭제 ---------------- */
  function listVendors() {
    const d = load();
    return Object.values(d.vendors || {}).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).map(e => Object.assign({}, e));
  }
  function listCategories() {
    const d = load();
    return Object.keys(d.categories || {}).map(k => {
      const c = d.categories[k];
      const items = itemList(c);
      return {
        id: k, vendor: c.vendor || '', updatedAt: c.updatedAt,
        items: items.map(i => ({ itemId: i.itemId, bucket: i.bucket || '', count: i.count || 0 })),
        conflict: items.length >= 2, top: items[0] || null, total: items.reduce((s, i) => s + (i.count || 0), 0)
      };
    }).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }
  /** 설정 화면 호환용 평탄 목록(상호 규칙 + 분류 이력) */
  function list() {
    const out = [];
    listVendors().forEach(v => out.push({
      id: v.id, kind: 'vendor', ocrVendor: v.ocrVendor, vendor: v.vendor,
      itemId: '', bucket: '', count: v.vendorFix || 1, updatedAt: v.updatedAt
    }));
    listCategories().forEach(c => {
      c.items.forEach(i => out.push({
        id: c.id, kind: 'category', ocrVendor: c.vendor, vendor: c.vendor,
        itemId: i.itemId, bucket: i.bucket, count: i.count, updatedAt: c.updatedAt, conflict: c.conflict
      }));
    });
    return out;
  }
  function count() { return listVendors().length + listCategories().length; }
  function remove(id) { return removeVendor(id); }
  function removeVendor(id) {
    const d = load();
    if (d.vendors[id]) { delete d.vendors[id]; save(d); }
    return listVendors();
  }
  function removeCategory(key, itemId) {
    const d = load();
    const c = d.categories[key];
    if (c) {
      if (itemId && c.items && c.items[itemId]) {
        delete c.items[itemId];
        if (!Object.keys(c.items).length) delete d.categories[key];
      } else {
        delete d.categories[key];
      }
      save(d);
    }
    return listCategories();
  }
  function reset() {
    try { localStorage.removeItem(storeKey()); } catch (e) { /* noop */ }
  }
  function exportState() { return load(); }
  function importState(state, mode) {
    if (!state || typeof state !== 'object') return 0;
    const src = (state.version === 2 && state.categories) ? state : migrateV1(state);
    const d = mode === 'replace' ? blank() : load();
    let n = 0;
    Object.keys(src.vendors || {}).forEach(k => {
      const e = src.vendors[k];
      if (!e || !e.vendor) return;
      const cur = d.vendors[k];
      if (!cur || mode === 'replace') { d.vendors[k] = Object.assign({}, e); n++; }
      else if ((e.vendorFix || 0) >= (cur.vendorFix || 0)) { d.vendors[k] = Object.assign({}, cur, e); n++; }
    });
    Object.keys(src.categories || {}).forEach(k => {
      const e = src.categories[k];
      if (!e) return;
      if (mode === 'replace' || !d.categories[k]) { d.categories[k] = JSON.parse(JSON.stringify(e)); n++; return; }
      Object.keys(e.items || {}).forEach(id => {
        const it = e.items[id];
        addCategoryStat(d, k, e.vendor, id, it.bucket, it.count || 1, it.lastAt);
        n++;
      });
    });
    save(d);
    return n;
  }

  window.CELearn = {
    record, applyTo, list, listVendors, listCategories, count,
    remove, removeVendor, removeCategory, reset, exportState, importState,
    keyOf, sim, storeKey, MAX_VENDORS
  };
})();
