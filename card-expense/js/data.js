/* 기본 데이터 · 공통 helper */
(function () {
  'use strict';

  // 품의서 분류 (v2.1.3: 숙박비를 4번째 정식 항목으로 추가)
  const BUCKETS = ['식대', '유류대', '숙박비', '기타'];

  // 카텍스 스타일 세부 지출 항목 (parent = 카텍스 상위 구분, bucket = 품의서 분류)
  const ITEMS = [
    { id: 'meal',    name: '식대',        parent: '일반 지출 - 복리후생비', bucket: '식대',   tab: 'general', keywords: ['식당','김밥','라볶이','분식','카페','커피','음식','점심','저녁','아침','식사','국밥','치킨','피자','밥','면','도시락','한식','중식','일식','뷔페','갈비','백반','식대','김치','만두','돈까스','초밥','떡볶이'] },
    { id: 'fuel',    name: '유류비',      parent: '일반 지출 - 차량유지비', bucket: '유류대', tab: 'general', keywords: ['주유','휘발유','경유','디젤','lpg','주유소','엔크린','칼텍스','s-oil','오일','세차','충전소','리터','ℓ'] },
    { id: 'toll',    name: '통행료',      parent: '일반 지출 - 차량유지비', bucket: '기타',   tab: 'general', keywords: ['통행료','하이패스','톨게이트','고속도로','요금소'] },
    { id: 'parking', name: '주차비',      parent: '일반 지출 - 여비교통비', bucket: '기타',   tab: 'general', keywords: ['주차','주차장','파킹','정산소'] },
    { id: 'lodging', name: '숙박비',      parent: '일반 지출 - 여비교통비', bucket: '숙박비', tab: 'general', keywords: ['숙박','호텔','모텔','펜션','리조트','게스트하우스','민박'] },
    { id: 'transit', name: '대중교통비',  parent: '일반 지출 - 여비교통비', bucket: '기타',   tab: 'general', keywords: ['지하철','버스','기차','ktx','srt','택시','카카오t','티머니','교통카드','철도'] },
    { id: 'supply',  name: '소모품비',    parent: '일반 지출 - 소모품비',   bucket: '기타',   tab: 'general', keywords: ['철물','공구','문구','다이소','마트','부품','케이블','테이프','배터리','소모품','잡자재','전선','드라이버'] },
    { id: 'etc',     name: '잡비',        parent: '일반 지출 - 잡비',       bucket: '기타',   tab: 'general', keywords: ['잡비','기타'] },
    { id: 'repair',  name: '법인차량정비', parent: '일반 지출 - 차량유지비', bucket: '기타',  tab: 'vehicle', keywords: ['정비','수리','공업사','카센터','타이어','오일교환','부품교체','엔진오일'] }
  ];

  const ITEM_BY_ID = Object.fromEntries(ITEMS.map(i => [i.id, i]));

  /* 저장된 지출의 분류 — v2.1.2 이전에 숙박은 '기타'로 저장돼 있다.
     항목(itemId)이 숙박이면 숙박비로 집계해, 이미 등록된 기록도 새 4분류에 맞춰 보이게 한다. */
  function bucketOf(r) {
    if (!r) return '기타';
    const b = r.bucket;
    if (b && b !== '기타') return b;
    if ((r.itemId || '') === 'lodging') return '숙박비';
    return b || '기타';
  }

  // 카드사/브랜드 등 분류와 무관한 흔한 결제 문구
  const NOISE = ['승인','카드','결제','사업자','대표','전화','tel','영수증','합계','부가세','과세','면세','일시','거래','번호','금액','품명','수량','단가'];

  const pad2 = n => String(n).padStart(2, '0');
  const fmt = n => (Math.round(Number(n) || 0)).toLocaleString('ko-KR');
  const won = n => fmt(n) + '원';

  function todayISO(d) { d = d || new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
  function monthOf(iso) { return (iso || todayISO()).slice(0, 7); }
  function addMonths(ym, delta) {
    const [y, m] = ym.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  }
  function monthLabel(ym) { const [y, m] = ym.split('-').map(Number); return `${y}년 ${m}월`; }
  function monthLongLabel(ym) { const [y, m] = ym.split('-').map(Number); return `${y}년 ${m}월 정산`; }
  function daysInMonth(ym) { const [y, m] = ym.split('-').map(Number); return new Date(y, m, 0).getDate(); }
  function lastDayISO(ym) { const [y, m] = ym.split('-').map(Number); return `${y}-${pad2(m)}-${pad2(daysInMonth(ym))}`; }

  // 제출 마감: 매월 사용분 → 다음 달 첫 번째 금요일
  function deadlineOf(ym) {
    const [y, m] = ym.split('-').map(Number);
    const next = new Date(y, m, 1, 12, 0, 0);
    const dow = next.getDay();               // 0=일
    const add = (5 - dow + 7) % 7;           // 다음 금요일까지
    next.setDate(1 + add);
    return next;
  }
  function deadlineText(ym) {
    const d = deadlineOf(ym);
    return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일(금)`;
  }
  function ddayText(ym) {
    const d = deadlineOf(ym); d.setHours(0, 0, 0, 0);
    const t = new Date(); t.setHours(0, 0, 0, 0);
    const diff = Math.round((d - t) / 86400000);
    if (diff > 0) return `제출 마감 ${deadlineText(ym)} · ${diff}일 남음`;
    if (diff === 0) return `오늘 제출 마감 (${deadlineText(ym)})`;
    return `제출 마감 ${deadlineText(ym)} · ${-diff}일 지남`;
  }
  function isDueSoon(ym) {
    const d = deadlineOf(ym); d.setHours(0, 0, 0, 0);
    const t = new Date(); t.setHours(0, 0, 0, 0);
    return Math.round((d - t) / 86400000) <= 3;
  }

  const DOW = ['일', '월', '화', '수', '목', '금', '토'];
  function dateHuman(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return `${y}년 ${m}월 ${d}일 (${DOW[dt.getDay()]})`;
  }
  function dateShort(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-').map(Number);
    return `${m}.${d}`;
  }
  // 엑셀 시리얼 (1900 체계)
  function excelSerial(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
  }
  // "2026년 12월 15일" 형태 문자열 → ISO (실패 시 null)
  function parseLooseDate(text) {
    if (!text) return null;
    const s = String(text).trim();
    let m = s.match(/(20\d{2})[.\-/년\s]+(\d{1,2})[.\-/월\s]+(\d{1,2})/);
    if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
    m = s.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](20\d{2})$/);
    if (m) return `${m[3]}-${pad2(m[1])}-${pad2(m[2])}`;
    return null;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function uid() {
    return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function bytesText(n) {
    if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB';
    if (n > 1024) return Math.round(n / 1024) + 'KB';
    return n + 'B';
  }

  /* ---------- 출력 순서: 지출일 오름차순 → 등록순(createdAt) → id ----------
     품의서 세부 내역·영수증 정리표·인쇄가 모두 이 순서 하나만 쓴다. */
  function sortForSheet(rows) {
    return (rows || []).slice().sort((a, b) =>
      String(a.date || '').localeCompare(String(b.date || '')) ||
      String(a.createdAt || '').localeCompare(String(b.createdAt || '')) ||
      String(a.id || '').localeCompare(String(b.id || ''))
    );
  }
  /** 저장된 지출을 정리 순번(#1, #2 …)과 함께 돌려준다. 임시 저장은 제외. */
  function numberedLines(rows) {
    return sortForSheet((rows || []).filter(r => r.status !== 'draft')).map((r, i) => ({
      no: i + 1,
      id: r.id,
      date: r.date || '',
      vendor: r.vendor || '',
      bucket: bucketOf(r),
      itemId: r.itemId || '',
      amount: Number(r.amount) || 0,
      memo: r.memo || '',
      photos: (r.images || []).length,
      createdAt: r.createdAt || ''
    }));
  }
  /** 품의서·정리표에 쓰는 한 줄 문구: "#3  12/03  한솔식당 본점" */
  function lineLabel(line) {
    const d = line && line.date ? dateShort(line.date) : '';
    return '#' + (line ? line.no : '') + (d ? '  ' + d : '') + '  ' + ((line && line.vendor) ? line.vendor : '지출');
  }
  function chunk(list, size) {
    const out = [];
    for (let i = 0; i < (list || []).length; i += size) out.push(list.slice(i, i + size));
    return out.length ? out : [[]];
  }

  window.CE = {
    VERSION: '2.1.3',
    BUCKETS, ITEMS, ITEM_BY_ID, NOISE, bucketOf,
    sortForSheet, numberedLines, lineLabel, chunk,
    fmt, won, pad2, todayISO, monthOf, addMonths, monthLabel, monthLongLabel, lastDayISO, daysInMonth,
    deadlineOf, deadlineText, ddayText, isDueSoon, dateHuman, dateShort, excelSerial, parseLooseDate,
    escapeHtml, uid, bytesText
  };
})();
