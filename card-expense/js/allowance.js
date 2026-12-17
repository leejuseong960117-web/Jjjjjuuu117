/* CS수당(지방 출장수당) — 계산·저장·신청서 데이터 (v2.3.2)
   · 지역 출장 1박당 10,000원 (당일치기 0박은 대상 아님)
   · 청구 월(귀속 월) = 종료일이 속한 달(`endDate`의 YYYY-MM). 월을 걸친 출장(11/30~12/04)은
     12월 CS수당으로 잡힌다. 등록·수정할 때 시작일 쪽 달로 직접 바꿀 수도 있고,
     그 선택은 항목의 `claimMonth`(YYYY-MM)에 저장된다. 예전에 저장한 항목처럼
     `claimMonth`가 없으면 `end`의 달, 그것도 없으면 `start`의 달로 본다.
   · 작성일자 = 대상 월의 '다음 달 첫째 주'에서 주말·법정공휴일(대체공휴일 포함)을 뺀 첫 평일
   · 저장은 설정(ce.settings.v2.<계정>) 안의 allowances 배열 — 기기 저장·클라우드 설정 동기화·
     암호화 백업이 기존 구조 그대로 적용된다(DB 스키마 변경 없음).
   · v2.3.2: `수당` 탭 월간 달력용 `monthTrips`/`calendarOf` 추가 — 그 달과 하루라도 겹치는
     출장(청구 월과 무관)을 달력 칸으로 펼쳐 시작일·중간일·종료일을 이어진 막대로 보여 준다. */
(function () {
  'use strict';
  const { pad2, todayISO, addMonths, daysInMonth } = window.CE;
  const Store = window.CEStore;

  const RATE = 10000;                     // 1박당 수당
  const REGIONS = ['경상도 출장', '전라도 출장', '충청도 출장', '강원도 출장', '제주도 출장'];
  const DOW = ['일', '월', '화', '수', '목', '금', '토'];

  /* 법정공휴일(관공서의 공휴일) — 2026·2027은 우주항공청 월력요항 기준,
     2028은 한국천문연구원 달력자료(잠정)와 「관공서의 공휴일에 관한 규정」 대체공휴일 규칙으로 채웠다.
     대체공휴일도 공휴일이므로 작성일자 계산에서 함께 뺀다. */
  const HOLIDAYS = {
    '2026-01-01': '신정',
    '2026-02-16': '설날 연휴', '2026-02-17': '설날', '2026-02-18': '설날 연휴',
    '2026-03-01': '삼일절', '2026-03-02': '대체공휴일(삼일절)',
    '2026-05-01': '노동절', '2026-05-05': '어린이날', '2026-05-24': '부처님오신날', '2026-05-25': '대체공휴일(부처님오신날)',
    '2026-06-03': '지방선거일', '2026-06-06': '현충일',
    '2026-07-17': '제헌절',
    '2026-08-15': '광복절', '2026-08-17': '대체공휴일(광복절)',
    '2026-09-24': '추석 연휴', '2026-09-25': '추석', '2026-09-26': '추석 연휴',
    '2026-10-03': '개천절', '2026-10-05': '대체공휴일(개천절)', '2026-10-09': '한글날',
    '2026-12-25': '기독탄신일',

    '2027-01-01': '신정',
    '2027-02-06': '설날 연휴', '2027-02-07': '설날', '2027-02-08': '설날 연휴', '2027-02-09': '대체공휴일(설날)',
    '2027-03-01': '삼일절',
    '2027-05-01': '노동절', '2027-05-03': '대체공휴일(노동절)', '2027-05-05': '어린이날', '2027-05-13': '부처님오신날',
    '2027-06-06': '현충일',
    '2027-07-17': '제헌절', '2027-07-19': '대체공휴일(제헌절)',
    '2027-08-15': '광복절', '2027-08-16': '대체공휴일(광복절)',
    '2027-09-14': '추석 연휴', '2027-09-15': '추석', '2027-09-16': '추석 연휴',
    '2027-10-03': '개천절', '2027-10-04': '대체공휴일(개천절)', '2027-10-09': '한글날', '2027-10-11': '대체공휴일(한글날)',
    '2027-12-25': '기독탄신일', '2027-12-27': '대체공휴일(기독탄신일)',

    '2028-01-01': '신정',
    '2028-01-26': '설날 연휴', '2028-01-27': '설날', '2028-01-28': '설날 연휴',
    '2028-03-01': '삼일절',
    '2028-05-01': '노동절', '2028-05-02': '부처님오신날', '2028-05-05': '어린이날',
    '2028-06-06': '현충일',
    '2028-07-17': '제헌절',
    '2028-08-15': '광복절',
    '2028-10-02': '추석 연휴', '2028-10-03': '추석', '2028-10-04': '추석 연휴', '2028-10-05': '대체공휴일(추석)', '2028-10-09': '한글날',
    '2028-12-25': '기독탄신일'
  };

  function ymd(y, m, d) { return `${y}-${pad2(m)}-${pad2(d)}`; }
  function parse(iso) {
    const [y, m, d] = String(iso || '').split('-').map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }
  function isoOf(date) { return ymd(date.getFullYear(), date.getMonth() + 1, date.getDate()); }
  function holidayName(iso) { return HOLIDAYS[iso] || ''; }
  function isWeekend(iso) { const w = parse(iso).getDay(); return w === 0 || w === 6; }

  /** 대상 월(ym)의 다음 달 첫째 주에서 주말·공휴일을 뺀 첫 평일 (없으면 그다음 주 평일) */
  function firstWorkdayAfter(ym) {
    const next = addMonths(ym, 1);
    const [y, m] = next.split('-').map(Number);
    for (let d = 1; d <= 14; d++) {
      const iso = ymd(y, m, d);
      if (!isWeekend(iso) && !holidayName(iso)) return iso;
    }
    return null;
  }

  /** 두 날짜 사이의 박 수 (같은 날 = 0박) */
  function nights(start, end) {
    if (!start || !end) return 0;
    const a = parse(start), b = parse(end);
    a.setHours(0, 0, 0, 0); b.setHours(0, 0, 0, 0);
    const n = Math.round((b - a) / 86400000);
    return n >= 0 ? n : 0;
  }
  function amountOf(n) { return Math.max(0, Number(n) || 0) * RATE; }

  /** 05/07(목) ~ 05/08(금) 1박2일 — 원본 양식의 표기 그대로 */
  function rangeLabel(start, end) {
    if (!start) return '';
    if (!end || end === start) return `${shortDotted(start)}(${DOW[parse(start).getDay()]})`;
    const n = nights(start, end);
    return `${shortDotted(start)}(${DOW[parse(start).getDay()]}) ~ ${shortDotted(end)}(${DOW[parse(end).getDay()]}) ${n}박${n + 1}일`;
  }
  function shortDotted(iso) {
    const [y, m, d] = String(iso).split('-').map(Number);
    return `${pad2(m)}/${pad2(d)}`;
  }
  function longDate(iso) {
    if (!iso) return '';
    const dt = parse(iso);
    return `${dt.getFullYear()}년 ${dt.getMonth() + 1}월 ${dt.getDate()}일 (${DOW[dt.getDay()]})`;
  }
  /** 원본 I2 서식(yyyy"년" m"월" d"일")과 같은 표기 */
  function formDate(iso) {
    if (!iso) return '';
    const dt = parse(iso);
    return `${dt.getFullYear()}년 ${dt.getMonth() + 1}월 ${dt.getDate()}일`;
  }

  function all() {
    const S = window.CEStore || Store;
    if (!S || !S.loadSettings) return [];
    const s = S.loadSettings();
    return Array.isArray(s.allowances) ? s.allowances.slice() : [];
  }
  function save(list) {
    const arr = (list || []).slice().sort((a, b) => String(a.start).localeCompare(String(b.start)));
    Store.saveSettings({ allowances: arr });
    return arr;
  }
  const YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  function isYm(v) { return YM_RE.test(String(v || '')); }
  /** 종료일 기준 기본 청구 월(YYYY-MM) — 월을 걸친 출장은 청구할 달(종료일 월)로 잡는다 */
  function defaultClaimMonth(start, end) {
    const e = String(end || '').slice(0, 7);
    if (isYm(e)) return e;
    const s = String(start || '').slice(0, 7);
    return isYm(s) ? s : '';
  }
  /** 출장 기간이 걸친 달들(YYYY-MM) — 시작일 달 … 종료일 달. 청구 월 칩에 쓴다 */
  function spannedMonths(start, end) {
    const a = String(start || '').slice(0, 7);
    const b = String(end || '').slice(0, 7);
    if (!isYm(a)) return [];
    if (!isYm(b) || b < a) return [a];
    const out = [];
    let cur = a;
    for (let i = 0; i < 24 && cur <= b; i++) { out.push(cur); cur = addMonths(cur, 1); }
    return out;
  }
  /** 저장된 청구 월이 기간 안의 달이면 그대로, 아니면 종료일 기준으로 되돌린다 */
  function normalizeClaim(claim, start, end) {
    const months = spannedMonths(start, end);
    const c = String(claim || '').slice(0, 7);
    if (isYm(c) && (!months.length || months.indexOf(c) >= 0)) return c;
    return defaultClaimMonth(start, end);
  }
  /** 그 항목이 어느 달 CS수당인지 — claimMonth(직접 고른 청구 월) → 종료일 월 → 시작일 월 */
  function monthOfEntry(e) {
    if (!e) return '';
    const c = String(e.claimMonth || '').slice(0, 7);
    if (isYm(c)) return c;
    return defaultClaimMonth(e.start, e.end);
  }
  function list(month) {
    return all().filter(e => monthOfEntry(e) === month).sort((a, b) => String(a.start).localeCompare(String(b.start)));
  }
  /** 달력에 띄울 출장 — 그 달(ym) 1일~말일과 하루라도 겹치는 모든 내역(청구 월과 무관).
      월을 건넌 출장(11/30~12/04)은 12월 달력에서도 11/30부터 이어지는 막대로 보인다.
      청구 월이 다른 달인 내역은 `claimed:false` 로 표시해 화면에서 흐린 막대로 구분한다. */
  function monthTrips(ym) {
    if (!isYm(ym)) return [];
    const first = `${ym}-01`, last = `${ym}-${pad2(daysInMonth(ym))}`;
    return all()
      .filter(e => e && e.start && e.end && String(e.start) <= last && String(e.end) >= first)
      .map(e => Object.assign({}, e, { claimed: monthOfEntry(e) === ym }))
      .sort((a, b) => String(a.start).localeCompare(String(b.start)) || String(a.id).localeCompare(String(b.id)));
  }
  /** 달력 한 달치 칸 — 앞뒤 달 날짜로 채운 7칸 배수(최대 6주) 배열.
      칸: { iso, day, dow, inMonth, today, weekend, trip|{ id, pos, ... } } · pos = start|mid|end|one */
  function calendarOf(ym, today) {
    if (!isYm(ym)) return [];
    const [y, m] = String(ym).split('-').map(Number);
    const lead = new Date(y, m - 1, 1).getDay();            // 일요일 시작
    const total = daysInMonth(ym);
    const cells = Math.ceil((lead + total) / 7) * 7;
    const trips = monthTrips(ym);
    const t = String(today || todayISO()).slice(0, 10);
    const out = [];
    for (let i = 0; i < cells; i++) {
      const d = new Date(y, m - 1, 1 - lead + i);
      const iso = isoOf(d);
      const dow = d.getDay();
      let trip = null;
      for (let k = 0; k < trips.length; k++) {
        const e = trips[k];
        if (iso < String(e.start) || iso > String(e.end)) continue;
        const pos = String(e.start) === iso && String(e.end) === iso ? 'one'
          : String(e.start) === iso ? 'start'
            : String(e.end) === iso ? 'end' : 'mid';
        trip = {
          id: e.id, pos: pos, start: e.start, end: e.end, claimed: !!e.claimed,
          region: e.region || '', memo: e.memo || '', nights: Number(e.nights) || 0
        };
        break;
      }
      out.push({
        iso: iso, day: d.getDate(), dow: dow, inMonth: d.getMonth() === m - 1,
        today: iso === t, weekend: dow === 0 || dow === 6, trip: trip
      });
    }
    return out;
  }
  /** 그 달 안에서 그 달 청구로 잡힌 출장이 차지한 날 수(달력 머리 배지) */
  function tripDaysIn(ym) {
    return calendarOf(ym).filter(c => c.inMonth && c.trip && c.trip.claimed).length;
  }
  function totals(month) {
    const rows = list(month);
    return {
      rows: rows,
      count: rows.length,
      nights: rows.reduce((n, e) => n + (Number(e.nights) || 0), 0),
      amount: rows.reduce((n, e) => n + (Number(e.amount) || 0), 0)
    };
  }
  function add(entry) {
    const n = nights(entry.start, entry.end);
    if (!entry.start || !entry.end) throw new Error('출장 시작일과 종료일을 입력해 주세요.');
    if (n < 1) throw new Error('당일치기(0박)는 CS수당 대상이 아닙니다. 1박 이상만 등록할 수 있습니다.');
    const rec = {
      id: 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      start: entry.start,
      end: entry.end,
      claimMonth: normalizeClaim(entry.claimMonth, entry.start, entry.end),
      region: String(entry.region || '').trim() || REGIONS[0],
      nights: n,
      amount: amountOf(n),
      memo: String(entry.memo || '').trim(),
      createdAt: new Date().toISOString()
    };
    const arr = all();
    arr.push(rec);
    save(arr);
    return rec;
  }
  function update(id, patch) {
    const arr = all();
    const i = arr.findIndex(e => e.id === id);
    if (i < 0) return null;
    const merged = Object.assign({}, arr[i], patch);
    const n = nights(merged.start, merged.end);
    if (n < 1) throw new Error('당일치기(0박)는 CS수당 대상이 아닙니다. 1박 이상만 등록할 수 있습니다.');
    merged.nights = n;
    merged.amount = amountOf(n);
    merged.region = String(merged.region || '').trim() || REGIONS[0];
    /* 청구 월: 직접 고른 값(패치)이 있으면 그것, 없으면 종료일 기준. 날짜를 바꿔 기간 밖이 되면 종료일 월로 되돌린다 */
    merged.claimMonth = normalizeClaim(
      patch && Object.prototype.hasOwnProperty.call(patch, 'claimMonth') ? patch.claimMonth : arr[i].claimMonth,
      merged.start, merged.end
    );
    arr[i] = merged;
    save(arr);
    return merged;
  }
  function remove(id) {
    save(all().filter(e => e.id !== id));
  }
  /** 설정에서 계정이 바뀌었을 때 화면 캐시를 다시 읽기 위한 no-op (호출부 호환) */
  function current() { return all(); }

  window.CEAllowance = {
    RATE, REGIONS, HOLIDAYS, nights, amountOf, rangeLabel, longDate, formDate, holidayName, isWeekend,
    firstWorkdayAfter, all, list, totals, add, update, remove, save, current, monthOfEntry, shortDotted,
    defaultClaimMonth, spannedMonths, normalizeClaim, isYm,
    monthTrips, calendarOf, tripDaysIn
  };
})();
