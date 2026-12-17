/* CardLog v2.2.1 — 홈·지출 목록 스마트 검색 (js/search.js)
   날짜·금액·상호·메모·승인번호·분류를 한 칸에서 찾는다.
   - 날짜: 2026-12-16 / 12-16 / 12/16 / 12.16 / 20261216 / 1216 / 2026-12
   - 금액: 19000 / 19,000 / 19,000원 / ₩19,000  (쉼표·원·공백 무시)
   - 텍스트: 상호명·메모·승인번호·분류명·지출 항목명 부분 일치(대소문자 무시)
   - 여러 조각은 공백으로 나누고 모두 만족(AND)해야 한다. */
(function () {
  'use strict';

  const VERSION = '2.2.3';

  function label(v) { return v == null ? '' : String(v); }
  function norm(s) { return label(s).toLowerCase().replace(/\s+/g, ' ').trim(); }
  function digits(s) { return label(s).replace(/[^0-9]/g, ''); }

  function bucketName(r) {
    try {
      if (window.CE && window.CE.bucketOf) return window.CE.bucketOf(r) || '기타';
    } catch (e) { /* noop */ }
    return (r && r.bucket) || '기타';
  }

  function itemName(r) {
    const map = (window.CE && window.CE.ITEM_BY_ID) || {};
    const it = map[r && r.itemId];
    return it ? it.name : '';
  }

  /* ---------- 날짜 해석 ---------- */
  // 날짜 표기로 읽히는 조각이면 {y?, m?, d?} 를 돌려준다. 아니면 null.
  function parseDate(tok) {
    let s = label(tok).trim().toLowerCase().replace(/\s+/g, '');
    if (!s) return null;
    if (!/^[0-9년월일./-]+$/.test(s)) return null;     // 날짜에 쓰이는 글자만
    if (!/[0-9]/.test(s)) return null;

    s = s.replace(/년/g, '-').replace(/월/g, '-').replace(/일/g, '');
    s = s.replace(/[./]/g, '-').replace(/-+/g, '-');
    if (s.charAt(0) === '-') s = s.slice(1);
    if (s.charAt(s.length - 1) === '-') s = s.slice(0, -1);
    const parts = s.split('-');
    const flat = parts.join('');
    if (!/^[0-9]+$/.test(flat)) return null;

    const md = (m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31) ? { m: m, d: d } : null;
    const ymd = (y, m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31) ? { y: y, m: m, d: d } : null;
    const ym = (y, m) => (m >= 1 && m <= 12) ? { y: y, m: m } : null;

    if (parts.length === 1) {
      const n = Number(flat);
      switch (flat.length) {
        case 8: return ymd(+flat.slice(0, 4), +flat.slice(4, 6), +flat.slice(6, 8));   // 20261216
        case 6: return ym(+flat.slice(0, 4), +flat.slice(4, 6));                        // 202612
        case 4: {
          const mmdd = md(+flat.slice(0, 2), +flat.slice(2));                           // 1216
          if (mmdd) return mmdd;
          return (n >= 1900 && n <= 2999) ? { y: n } : null;                            // 2026 (연도)
        }
        case 3: return null;                                                            // 316 → 해석하지 않음
        case 2:
        case 1: {
          if (n >= 1 && n <= 31) return { d: n };                                       // 16 (일)
          if (flat.length === 2 && n >= 1 && n <= 12) return { m: n };
          return null;
        }
        default: return null;
      }
    }
    if (parts.length === 2) {
      const a = +parts[0], b = +parts[1];
      if (parts[0].length === 4) return ym(a, b);     // 2026-12
      const mdRes = md(a, b);                         // 12-16
      if (mdRes) return mdRes;
      return null;
    }
    if (parts.length === 3) return ymd(+parts[0], +parts[1], +parts[2]);   // 2026-12-16
    return null;
  }

  function dateMatches(r, spec) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(label(r && r.date));
    if (!m) return false;
    const y = +m[1], mo = +m[2], d = +m[3];
    if (spec.y != null && spec.y !== y) return false;
    if (spec.m != null && spec.m !== mo) return false;
    if (spec.d != null && spec.d !== d) return false;
    return true;
  }

  /* ---------- 금액 ---------- */
  function amountOf(r) { return Math.round(Number(r && r.amount) || 0); }

  function amountMatches(r, tok) {
    const d = digits(tok);
    if (!d) return false;
    const a = String(amountOf(r));
    return a === d || a.indexOf(d) >= 0;
  }

  /* ---------- 텍스트 ---------- */
  function textFields(r) {
    return [norm(r && r.vendor), norm(r && r.memo), norm(r && r.approvalNo), norm(bucketName(r)), norm(itemName(r))]
      .filter(Boolean);
  }

  function tokenMatch(r, tok) {
    const t = norm(tok);
    if (!t) return true;
    const spec = parseDate(t);
    if (spec && dateMatches(r, spec)) return true;                 // 1) 날짜
    const hasDateSep = /[./-]|년|월|일/.test(t);
    if ((!spec || !hasDateSep) && amountMatches(r, t)) return true; // 2) 금액 (12-16 같은 날짜 표기는 금액으로 보지 않음)
    if (textFields(r).some(f => f.indexOf(t) >= 0)) return true;    // 3) 상호·메모·승인번호·분류·항목
    if (label(r && r.date).indexOf(t) >= 0) return true;            // 4) 원문 날짜 표기 그대로
    return false;
  }

  /* 검색어를 공백으로 나누되, 금액 뒤의 '원'·'₩'는 붙어 있든 떨어져 있든 무시한다 */
  function tokenize(q) {
    return label(q)
      .replace(/[₩]/g, ' ')
      .trim()
      .split(/\s+/)
      .map(t => (/^[0-9,.]+원$/.test(t) ? t.slice(0, -1) : t))
      .filter(t => t && !/^(원|won)$/i.test(t));
  }

  /* 검색어(여러 조각)를 모두 만족하는 기록인지 */
  function matchRow(r, query) {
    const toks = tokenize(query);
    if (!toks.length) return true;
    return toks.every(t => tokenMatch(r, t));
  }

  /* 분류 필터까지 함께 적용 — filter: 'all' | 분류명 | 'draft' */
  function filterRows(rows, query, filter) {
    let out = rows || [];
    if (filter && filter !== 'all') {
      out = out.filter(r => filter === 'draft'
        ? r.status === 'draft'
        : (r.status !== 'draft' && bucketName(r) === filter));
    }
    if (label(query).trim()) out = out.filter(r => matchRow(r, query));
    return out;
  }

  /* 결과 요약 — 건수와 합계(임시 저장은 합계에서 제외) */
  function summary(rows) {
    const list = rows || [];
    let total = 0;
    list.forEach(r => {
      if (r.status === 'draft') return;
      total += Number(r.amount) || 0;
    });
    const drafts = list.filter(r => r.status === 'draft').length;
    return { count: list.length, savedCount: list.length - drafts, drafts: drafts, total: total };
  }

  window.CESearch = {
    VERSION: VERSION,
    get version() { return VERSION; },
    parseDate: parseDate,
    tokenize: tokenize,
    matchRow: matchRow,
    filterRows: filterRows,
    summary: summary,
    bucketName: bucketName
  };
})();
