/* 원본 xlsx 템플릿의 서식을 그대로 두고 입력 셀 값만 바꿔 새 .xlsx 를 만든다
   v1.2: 입력 행(13~20행)을 넘는 세부 항목은 시트를 복제해 쪽을 나누고,
          영수증 정리표(순번) 시트를 덧붙인다.
   v2.2.4: 작성자 칸을 `이름 (인)` 으로 쓰고, 설정 → 내 도장의 투명 PNG 를
          xl/media + xl/drawings 로 넣어 두 곳(작성자 (인) 위 · 작성부서 담당 칸)에 얹는다.
          셀 서식·병합·SUM 수식·인쇄 설정은 건드리지 않는다. */
(function () {
  'use strict';
  const { excelSerial, parseLooseDate, fmt, lineLabel } = window.CE;

  const DETAIL_FIRST_ROW = 13;          // 12행은 원본 양식의 "N년 N월 정산" 줄
  const DETAIL_LAST_ROW = 20;
  const PER_PAGE = DETAIL_LAST_ROW - DETAIL_FIRST_ROW + 1;   // 8행/쪽
  const SUM_ROW = 22;                   // v2.1.3: 숙박비 줄이 늘어 합계는 22행
  const LODGE_INSERT_AT = 16;           // 숙박비 줄을 끼울 자리(원래 16행 = 첫 안내문구)

  /* ---------------- v2.1.3: 양식에 '숙박비' 줄 끼워 넣기 --------------
     원본 템플릿(template.xlsx)은 그대로 두고, 채울 때만 16행 아래를 한 줄씩 내려
     13 식대 / 14 유류대 / 15 숙박비 / 16 기타(잡자재 구입 등) 4줄로 만든다.
     · 행·셀 주소, 병합(I13:K13 …), 합계 수식, 차원(dimension)을 함께 옮긴다.
     · 15행(기타) 서식을 복제해 16행을 만들고 → 15행은 '숙박비'로 이름만 바꾼다. */
  function shiftRowsDown(xml, from) {
    const nums = (xml.match(/<row\b[^>]*?\br="(\d+)"/g) || []).map(s => Number(s.match(/r="(\d+)"/)[1]));
    const last = nums.length ? Math.max.apply(null, nums) : 0;
    for (let n = last; n >= from; n--) {
      xml = xml.split('<row r="' + n + '"').join('<row r="' + (n + 1) + '"');
      xml = xml.replace(new RegExp('r="([A-Z]+)' + n + '"', 'g'), 'r="$1' + (n + 1) + '"');
    }
    return xml;
  }

  function insertLodgingRow(xml) {
    if (xml.indexOf('숙박비') >= 0) return xml;                    // 이미 들어 있으면 그대로
    xml = shiftRowsDown(xml, LODGE_INSERT_AT);
    xml = xml.replace(/<mergeCell ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"\/>/g, (m, c1, r1, c2, r2) =>
      '<mergeCell ref="' + c1 + (Number(r1) >= LODGE_INSERT_AT ? Number(r1) + 1 : Number(r1)) + ':' +
      c2 + (Number(r2) >= LODGE_INSERT_AT ? Number(r2) + 1 : Number(r2)) + '"/>');
    xml = xml.replace(/SUM\(G12:H20\)/g, 'SUM(G12:H21)');
    xml = xml.replace(/(<dimension ref="A1:K)(\d+)("\/>)/, (m, a, n, b) => a + (Number(n) + 1) + b);

    const row15 = (xml.match(/<row r="15"[\s\S]*?<\/row>/) || [])[0];
    if (!row15) return xml;
    let row16 = row15.replace('<row r="15"', '<row r="16"').replace(/r="([A-Z]+)15"/g, 'r="$1' + LODGE_INSERT_AT + '"');
    row16 = setText(row16, 'A16', '- 기타(잡자재 구입 등)');
    xml = setText(xml, 'A15', '- 숙박비');
    xml = setText(xml, 'A17', '※ 증빙 영수증은 식대, 유류대, 숙박비, 기타 항목별로 구분하여 첨부');
    xml = xml.replace('<row r="17"', () => row16 + '<row r="17"');

    // 16행 병합(좌:내역 / 금액 / 비고)과 병합 개수
    xml = xml.replace('</mergeCells>', '<mergeCell ref="A16:F16"/><mergeCell ref="G16:H16"/><mergeCell ref="I16:K16"/></mergeCells>');
    const merges = (xml.match(/<mergeCell /g) || []).length;
    xml = xml.replace(/<mergeCells count="\d+">/, '<mergeCells count="' + merges + '">');
    return xml;
  }

  /* ---------------- 비고 칸 줄바꿈 서식 ----------------
     원본 31번 서식(shrinkToFit)은 병합 칸에서 글자를 흘려버린다 → wrapText 서식을 하나 추가해 끼운다
     v2.1.5: 안내 행에도 쓰도록 기준 서식(base)을 골라 wrapText만 덧붙일 수 있게 일반화했다. */
  function addWrapStyle(styles, base) {
    const m = styles.match(/<cellXfs count="(\d+)">([\s\S]*?)<\/cellXfs>/);
    if (!m) return { styles: styles, index: null };
    const xfs = m[2].match(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g) || [];
    const baseXf = (base != null && xfs[base]) ? xfs[base] : (xfs[31] ||
      '<xf numFmtId="0" fontId="7" fillId="0" borderId="16" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>');
    let xf = baseXf.replace(/<alignment[^>]*\/>/g, '').replace(/<\/xf>$/, '');
    if (!/applyAlignment="1"/.test(xf)) xf = xf.replace(/^<xf /, '<xf applyAlignment="1" ');
    xf += '<alignment horizontal="left" vertical="center" wrapText="1"/></xf>';
    const index = xfs.length;
    const next = styles.replace(m[0], '<cellXfs count="' + (index + 1) + '">' + m[2] + xf + '</cellXfs>');
    return { styles: next, index: index };
  }

  /** 비고 글자 길이에 맞춰 그 줄의 높이를 늘린다(줄임·넘침 없이 두 줄 이상 보이게) */
  function fitRowHeight(xml, row, text) {
    const chars = String(text || '').length;
    const lines = Math.max(1, Math.ceil(chars / 11));            // 병합 I:K 폭 ≈ 한글 11자
    if (lines <= 1) return xml;
    const ht = Math.min(120, lines * 15).toFixed(2);
    const re = new RegExp('<row r="' + row + '"([^>]*?)(/?)>');
    return xml.replace(re, (mm, attrs, close) => {
      let a = attrs.replace(/\s*ht="[^"]*"/, '');
      a = ' ht="' + ht + '"' + a;
      return '<row r="' + row + '"' + a + (close || '') + '>';
    });
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function cellAttrs(xml, ref) {
    const m = xml.match(new RegExp('<c r="' + ref + '"([^>]*?)(?:/>|>)'));
    if (!m) return null;
    const s = m[1].match(/\bs="(\d+)"/);
    return { style: s ? s[1] : null };
  }

  function replaceCell(xml, ref, inner, attrs, type) {
    const style = attrs && attrs.style ? ' s="' + attrs.style + '"' : '';
    const t = type ? ' t="' + type + '"' : '';
    const node = '<c r="' + ref + '"' + style + t + (inner === null ? '/>' : '>' + inner + '</c>');
    const re = new RegExp('<c r="' + ref + '"[^>]*?(?:/>|>[\\s\\S]*?</c>)');
    if (!re.test(xml)) throw new Error('셀을 찾지 못했습니다: ' + ref);
    return xml.replace(re, node);
  }

  function setText(xml, ref, text) {
    const attrs = cellAttrs(xml, ref);
    if (!attrs) return xml;
    if (text === '' || text == null) return replaceCell(xml, ref, null, attrs);
    return replaceCell(xml, ref, '<is><t xml:space="preserve">' + esc(text) + '</t></is>', attrs, 'inlineStr');
  }

  function setNumber(xml, ref, value) {
    const attrs = cellAttrs(xml, ref);
    if (!attrs) return xml;
    if (value === '' || value == null || isNaN(Number(value))) return replaceCell(xml, ref, null, attrs);
    return replaceCell(xml, ref, '<v>' + Number(value) + '</v>', attrs);
  }

  function setDate(xml, ref, iso) {
    const attrs = cellAttrs(xml, ref);
    if (!attrs) return xml;
    if (!iso) return replaceCell(xml, ref, null, attrs);
    return replaceCell(xml, ref, '<v>' + excelSerial(iso) + '</v>', attrs);
  }

  // 날짜로 해석되면 날짜 서식에 맞춰 시리얼로, 아니면 입력 문구 그대로(문자열)
  function setDateOrText(xml, ref, raw) {
    if (!raw) return setText(xml, ref, '');
    const iso = parseLooseDate(raw);
    if (iso) return setDate(xml, ref, iso);
    return setText(xml, ref, raw);
  }

  function setFormulaValue(xml, ref, value) {    const attrs = cellAttrs(xml, ref);
    if (!attrs) return xml;
    const m = xml.match(new RegExp('<c r="' + ref + '"[^>]*>([\\s\\S]*?)</c>'));
    const inner = m ? m[1] : '';
    const f = inner.match(/<f[^>]*>([\s\S]*?)<\/f>/);
    const formula = f ? f[1] : 'SUM(G12:H20)';
    return replaceCell(xml, ref, '<f>' + formula + '</f><v>' + Number(value || 0) + '</v>', attrs);
  }

  /** 셀의 서식(style index)만 바꿔 끼운다 — 세부 내역 줄에 같은 서식을 입힐 때 사용 */
  function setStyle(xml, ref, style) {
    const re = new RegExp('<c r="' + ref + '"([^>]*?)(/?)>');
    return xml.replace(re, (m, attrs, close) => {
      const a = attrs.replace(/\s*s="\d+"/, '');
      return '<c r="' + ref + '"' + a + ' s="' + style + '"' + (close ? '/>' : '>');
    });
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* ---------------- 공통 머리말 ---------------- */
  function fillHeader(xml, form) {
    const [y, m] = form.ym.split('-').map(Number);
    const author = String(form.author || '').trim();
    /* v2.2.4: 원본 양식처럼 `이름 (인)` — 이름이 비어 있으면 (인)만 남기지 않는다 */
    xml = setText(xml, 'I1', author ? author + ' (인)' : '');
    xml = setDate(xml, 'I2', form.writeDate || window.CE.todayISO());
    xml = setText(xml, 'I3', form.dept || '');
    xml = setText(xml, 'E9', form.approval || '');
    if (form.card4) xml = setNumber(xml, 'I9', Number(String(form.card4).replace(/\D/g, '')));
    else xml = setText(xml, 'I9', '');
    xml = setDateOrText(xml, 'E10', form.invoiceDate || '');
    xml = setDateOrText(xml, 'I10', form.expenseDate || '');
    xml = setText(xml, 'A12', `${y}년 ${m}월 정산`);
    return xml;
  }

  /* ---------------- 요약(4분류) 모드 ---------------- */
  function fillSummary(xml, form, wrapStyle) {
    const amounts = form.amounts || {};
    xml = setNumber(xml, 'G13', Number(amounts['식대'] || 0));
    xml = setNumber(xml, 'G14', Number(amounts['유류대'] || 0));
    xml = setNumber(xml, 'G15', Number(amounts['숙박비'] || 0));
    xml = setNumber(xml, 'G16', Number(amounts['기타'] || 0));

    const notes = form.notes || {};
    xml = setText(xml, 'I12', '');
    xml = setText(xml, 'I13', notes['식대'] || '');
    xml = setText(xml, 'I14', notes['유류대'] || '');
    xml = setText(xml, 'I15', notes['숙박비'] || '');
    xml = setText(xml, 'I16', notes['기타'] || '');

    // 비고 칸은 wrapText 서식으로 바꾸고, 긴 비고는 그 줄만 높여 준다(칸 밖으로 넘지 않게)
    if (wrapStyle != null) {
      ['I12', 'I13', 'I14', 'I15', 'I16'].forEach(ref => { xml = setStyle(xml, ref, wrapStyle); });
    }
    [['13', notes['식대']], ['14', notes['유류대']], ['15', notes['숙박비']], ['16', notes['기타']]]
      .forEach(pair => { xml = fitRowHeight(xml, pair[0], pair[1]); });

    const total = Number(form.total != null ? form.total
      : (Number(amounts['식대'] || 0) + Number(amounts['유류대'] || 0) + Number(amounts['숙박비'] || 0) + Number(amounts['기타'] || 0)));
    // 합계 셀: =SUM(G12:H21) 수식 유지 + 현재 값 캐시 (엑셀에서 수정 시 자동 재계산)
    xml = setFormulaValue(xml, 'G' + SUM_ROW, total);
    xml = setText(xml, 'I' + SUM_ROW, '');
    return xml;
  }

  /* ---------------- 세부(영수증별) 모드 — 쪽마다 같은 양식 ---------------- */
  const ROW_STYLE = { A: '39', G: '38', H: '38', I: '31', J: '31', K: '32' };

  function splitNoteRowMerge(xml) {
    // 원본 양식의 17행 안내 문구는 A17:K17 한 칸으로 병합돼 있다. 세부 내역으로 쓸 때는
    // 다른 행과 같은 3칸(A:F / G:H / I:K)으로 나눠 금액·비고를 쓸 수 있게 한다.
    // (v2.1.3: 숙박비 줄이 늘어 그 행은 18행이 됐다)
    if (xml.indexOf('<mergeCell ref="A18:K18"/>') < 0) return xml;
    xml = xml.replace('<mergeCell ref="A18:K18"/>',
      '<mergeCell ref="A18:F18"/><mergeCell ref="G18:H18"/><mergeCell ref="I18:K18"/>');
    const n = (xml.match(/<mergeCell /g) || []).length;
    return xml.replace(/<mergeCells count="\d+">/, '<mergeCells count="' + n + '">');
  }

  /* ---------------- v2.1.5: ※ 안내 행이 내역 칸을 넘지 않게 --------------
     원본 안내 행은 병합 폭이 넓어 긴 문구가 내역 칸 오른쪽 선을 넘어 금액 칸 위로 그려진다.
     확인 안내 행(A18:K18)을 다른 안내 행과 같은 3칸으로 나누고, 안내 문구에 wrapText를 걸어
     칸 안에서 줄바꿈되게 한 뒤 그 줄 높이만 늘린다(한 줄짜리 결재라인 행은 그대로). */
  const GUIDE_ROWS = ['17', '18', '19', '20'];

  function setRowHeight(xml, row, ht) {
    const re = new RegExp('<row r="' + row + '"([^>]*?)(/?)>');
    return xml.replace(re, (m, attrs, close) => {
      const a = attrs.replace(/\s*ht="[^"]*"/, '').replace(/\s*customHeight="[^"]*"/, '');
      return '<row r="' + row + '" ht="' + ht + '" customHeight="1"' + a + (close || '') + '>';
    });
  }

  function wrapGuideRows(xml, guideStyle) {
    xml = splitNoteRowMerge(xml);
    // 나눈 금액·비고 칸 테두리를 바로 위 안내 행(증빙 영수증 행)과 같게 맞춘다
    ['G18', 'H18'].forEach(ref => { xml = setStyle(xml, ref, '94'); });
    ['I18', 'J18'].forEach(ref => { xml = setStyle(xml, ref, '95'); });
    xml = setStyle(xml, 'K18', '96');
    if (guideStyle != null) GUIDE_ROWS.forEach(row => { xml = setStyle(xml, 'A' + row, guideStyle); });
    ['17', '18', '19'].forEach(row => { xml = setRowHeight(xml, row, 30); });
    return xml;
  }

  function fillDetailPage(xml, form, lines, pageIndex, pageCount, grandTotal) {
    const [y, m] = form.ym.split('-').map(Number);
    xml = splitNoteRowMerge(xml);
    xml = setText(xml, 'A12', pageCount > 1 && pageIndex > 0 ? `${y}년 ${m}월 정산 (계속)` : `${y}년 ${m}월 정산`);

    let subtotal = 0;
    for (let i = 0; i < PER_PAGE; i++) {
      const row = DETAIL_FIRST_ROW + i;
      const line = lines[i];
      Object.keys(ROW_STYLE).forEach(col => { xml = setStyle(xml, col + row, ROW_STYLE[col]); });
      if (line) {
        subtotal += Number(line.amount) || 0;
        xml = setText(xml, 'A' + row, lineLabel(line));
        xml = setNumber(xml, 'G' + row, Number(line.amount) || 0);
        xml = setText(xml, 'I' + row, line.bucket || '');
      } else {
        xml = setText(xml, 'A' + row, '');
        xml = setNumber(xml, 'G' + row, null);
        xml = setText(xml, 'I' + row, '');
      }
    }
    xml = setText(xml, 'A' + SUM_ROW, pageCount > 1 ? '소   계' : '합   계');
    xml = setFormulaValue(xml, 'G' + SUM_ROW, subtotal);
    xml = setText(xml, 'I' + SUM_ROW, pageCount > 1 ? `${pageIndex + 1}/${pageCount}쪽 · 전체 합계 ${fmt(grandTotal)}원` : '');
    return xml;
  }

  /* 복제한 시트는 선택 표시·프린터 설정 관계를 떼어 낸다(원본 시트의 관계 파일을 참조하지 않도록) */
  function cloneSheetXml(xml) {
    return xml
      .replace(/ tabSelected="1"/g, '')
      .replace(/(<pageSetup[^>]*?)\s+r:id="[^"]*"/g, '$1')
      .replace(/\s+xr:uid="[^"]*"/g, '');
  }

  /* ---------------- 영수증 정리표 시트 ---------------- */
  function inlineCell(ref, style, text) {
    const s = style ? ' s="' + style + '"' : '';
    if (text === '' || text == null) return '<c r="' + ref + '"' + s + '/>';
    return '<c r="' + ref + '"' + s + ' t="inlineStr"><is><t xml:space="preserve">' + esc(text) + '</t></is></c>';
  }
  function numCell(ref, style, value) {
    const s = style ? ' s="' + style + '"' : '';
    if (value === '' || value == null || isNaN(Number(value))) return '<c r="' + ref + '"' + s + '/>';
    return '<c r="' + ref + '"' + s + '><v>' + Number(value) + '</v></c>';
  }

  function buildChecklistSheetXml(form, lines) {
    const [y, m] = form.ym.split('-').map(Number);
    const HEAD = '41';      // 가운데 정렬·테두리
    const TEXT = '39';      // 왼쪽 정렬(문자)
    const CENTER = '23';    // 가운데 정렬
    const MONEY = '38';     // #,##0
    const rows = [];
    // 제목
    rows.push('<row r="1" spans="1:7"><c r="A1" s="41" t="inlineStr"><is><t>' + esc(`${y}년 ${m}월 영수증 정리표`) + '</t></is></c>' +
      ['B1', 'C1', 'D1', 'E1', 'F1', 'G1'].map(r => inlineCell(r, '41', '')).join('') + '</row>');
    rows.push('<row r="2" spans="1:7">' + inlineCell('A2', TEXT, '정산품의서와 같은 순서입니다. 실물 영수증을 이 번호대로 붙이고, 붙인 뒤 확인란에 ✔ 하세요.') +
      ['B2', 'C2', 'D2', 'E2', 'F2', 'G2'].map(r => inlineCell(r, TEXT, '')).join('') + '</row>');
    rows.push('<row r="3" spans="1:7">' + [
      inlineCell('A3', HEAD, '순번'), inlineCell('B3', HEAD, '지출일'), inlineCell('C3', HEAD, '상호명'),
      inlineCell('D3', HEAD, '분류'), inlineCell('E3', HEAD, '금액'), inlineCell('F3', HEAD, '영수증'), inlineCell('G3', HEAD, '확인')
    ].join('') + '</row>');
    let total = 0, r = 4;
    lines.forEach(line => {
      total += Number(line.amount) || 0;
      rows.push('<row r="' + r + '" spans="1:7">' + [
        numCell('A' + r, CENTER, line.no),
        inlineCell('B' + r, CENTER, line.date || ''),
        inlineCell('C' + r, TEXT, line.vendor || '지출'),
        inlineCell('D' + r, CENTER, line.bucket || '기타'),
        numCell('E' + r, MONEY, line.amount),
        numCell('F' + r, CENTER, line.photos || 1),
        inlineCell('G' + r, CENTER, '☐')
      ].join('') + '</row>');
      r++;
    });
    rows.push('<row r="' + r + '" spans="1:7">' + [
      inlineCell('A' + r, HEAD, '합계'), inlineCell('B' + r, HEAD, ''), inlineCell('C' + r, HEAD, `${lines.length}건`),
      inlineCell('D' + r, HEAD, ''), numCell('E' + r, MONEY, total), inlineCell('F' + r, HEAD, ''), inlineCell('G' + r, HEAD, '')
    ].join('') + '</row>');

    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' +
      '<dimension ref="A1:G' + r + '"/>' +
      '<sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
      '<sheetFormatPr defaultColWidth="9" defaultRowHeight="16.5"/>' +
      '<cols>' +
      '<col min="1" max="1" width="7" customWidth="1"/>' +
      '<col min="2" max="2" width="13" customWidth="1"/>' +
      '<col min="3" max="3" width="32" customWidth="1"/>' +
      '<col min="4" max="4" width="9" customWidth="1"/>' +
      '<col min="5" max="5" width="14" customWidth="1"/>' +
      '<col min="6" max="6" width="9" customWidth="1"/>' +
      '<col min="7" max="7" width="8" customWidth="1"/>' +
      '</cols>' +
      '<sheetData>' + rows.join('') + '</sheetData>' +
      '<mergeCells count="1"><mergeCell ref="A1:G1"/></mergeCells>' +
      '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>' +
      '<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/>' +
      '</worksheet>';
  }

  /* ---------------- 패키지(workbook/rels/content-types)에 시트 추가 ---------------- */
  function addSheetToPackage(parts, name, xml, index) {
    const pathName = 'xl/worksheets/sheet' + index + '.xml';
    if (!parts.files) parts.files = {};
    parts.files[pathName] = xml;

    const relRe = /<Relationship Id="rId(\d+)"[^>]*\/>/g;
    let maxRid = 0, m;
    while ((m = relRe.exec(parts.rels))) maxRid = Math.max(maxRid, Number(m[1]));
    const rid = 'rId' + (maxRid + 1);
    parts.rels = parts.rels.replace('</Relationships>',
      '<Relationship Id="' + rid + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + index + '.xml"/></Relationships>');

    const sheetIds = [];
    const idRe = /<sheet [^>]*sheetId="(\d+)"/g;
    while ((m = idRe.exec(parts.workbook))) sheetIds.push(Number(m[1]));
    const sheetId = (sheetIds.length ? Math.max.apply(null, sheetIds) : 0) + 1;
    parts.workbook = parts.workbook.replace('</sheets>',
      '<sheet name="' + esc(name) + '" sheetId="' + sheetId + '" r:id="' + rid + '"/></sheets>');

    parts.contentTypes = parts.contentTypes.replace('</Types>',
      '<Override PartName="/' + pathName + '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  }

  /* ---------------- v2.2.4: 도장 이미지를 시트 두 곳에 얹기 ----------------
     원본 양식의 셀·병합·수식·인쇄 설정은 그대로 두고, ZIP 안에만 다음을 더한다.
       · xl/media/ce_stamp.png                    도장(투명 PNG)
       · xl/drawings/drawingN.xml(+rels)          두 곳에 도장을 놓는 drawing XML
       · xl/worksheets/_rels/sheetN.xml.rels      시트 → 도면 관계
       · [Content_Types].xml                      png 기본형·도면 Override
     좌표는 시트의 열 너비·행 높이에서 계산한다(96dpi, 1px = 9525 EMU).
       ① I1(작성자 칸, I1:K1 병합)의 `이름 (인)` 위   ② A7(작성부서 → 담당 값 칸) 안
     도장이 없거나 '도장 찍기'가 꺼져 있으면 예전과 완전히 같은 파일을 만든다. */
  const EMU_PER_PX = 9525;
  const EMPTY_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';

  function stampOf(form) {
    if (!form || form.stampOn === false) return null;
    const src = String(form.stamp || '');
    if (src.indexOf('data:image/') !== 0) return null;
    return { src: src, w: Number(form.stampW) || 0, h: Number(form.stampH) || 0 };
  }

  function dataUrlBytes(dataUrl) {
    const bin = atob(String(dataUrl).slice(String(dataUrl).indexOf(',') + 1));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function colLettersToIndex(letters) {
    const s = String(letters).replace(/[^A-Z]/g, '');
    let n = 0;
    for (let i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
    return n - 1;
  }

  /** 열 너비(문자 단위) → px — 엑셀이 쓰는 값과 같은 식(96dpi, 기본글꼴 11pt) */
  function sheetColWidths(xml) {
    const widths = [];
    const m = /<cols>([\s\S]*?)<\/cols>/.exec(xml);
    if (!m) return widths;
    const re = /<col\b([^>]*?)\/?>/g;
    let c;
    while ((c = re.exec(m[1]))) {
      const a = c[1];
      const min = Number((/min="(\d+)"/.exec(a) || [])[1] || 0);
      const max = Number((/max="(\d+)"/.exec(a) || [])[1] || 0);
      const w = parseFloat((/width="([\d.]+)"/.exec(a) || [])[1] || '0');
      if (!min || !max || !w) continue;
      for (let i = min; i <= Math.min(max, 40); i++) widths[i - 1] = Math.round(w * 7) + 5;
    }
    return widths;
  }

  /** 행 번호 → 높이(px). 지정이 없으면 시트 기본 높이(16.5pt) */
  function sheetRowHeights(xml) {
    const out = {};
    const re = /<row\b([^>]*?)\/?>/g;
    let m;
    while ((m = re.exec(xml))) {
      const r = Number((/r="(\d+)"/.exec(m[1]) || [])[1] || 0);
      if (!r) continue;
      const ht = (/ht="([\d.]+)"/.exec(m[1]) || [])[1];
      out[r] = ht != null ? parseFloat(ht) * 96 / 72 : 22;
    }
    return out;
  }

  function mergeOf(xml, ref) {
    const col = colLettersToIndex(ref), row = Number((String(ref).match(/\d+/) || [0])[0]);
    const re = /<mergeCell ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"\/>/g;
    let m;
    while ((m = re.exec(xml))) {
      const c1 = colLettersToIndex(m[1]), r1 = Number(m[2]), c2 = colLettersToIndex(m[3]), r2 = Number(m[4]);
      if (col >= c1 && col <= c2 && row >= r1 && row <= r2) return { c1: c1, r1: r1, c2: c2, r2: r2 };
    }
    return { c1: col, r1: row, c2: col, r2: row };
  }

  /** 셀(병합 포함)의 위치·크기(px) */
  function cellRect(xml, ref) {
    const widths = sheetColWidths(xml), heights = sheetRowHeights(xml);
    const mg = mergeOf(xml, ref);
    let x = 0;
    for (let c = 0; c < mg.c1; c++) x += widths[c] || 64;
    let y = 0;
    for (let r = 1; r < mg.r1; r++) y += heights[r] || 22;
    let w = 0;
    for (let c = mg.c1; c <= mg.c2; c++) w += widths[c] || 64;
    let h = 0;
    for (let r = mg.r1; r <= mg.r2; r++) h += heights[r] || 22;
    return { x: x, y: y, w: w, h: h };
  }

  function fitBox(ratio, boxW, boxH) {
    const r = ratio > 0 ? ratio : 1;
    return (r >= 1) ? { w: boxW, h: boxW / r } : { w: boxH * r, h: boxH };
  }

  /** px 위치 → 시트 앵커(0부터 세는 열·행 + 그 안에서의 오프셋) */
  function posOfX(widths, x) {
    let acc = 0;
    for (let c = 0; c < 40; c++) {
      const w = widths[c] || 64;
      if (x < acc + w) return { col: c, colOff: Math.max(0, x - acc) };
      acc += w;
    }
    return { col: 39, colOff: 0 };
  }
  function posOfY(heights, y) {
    let acc = 0;
    for (let r = 1; r <= 200; r++) {
      const h = heights[r] || 22;
      if (y < acc + h) return { row: r - 1, rowOff: Math.max(0, y - acc) };
      acc += h;
    }
    return { row: 199, rowOff: 0 };
  }

  /** 도장을 놓을 두 자리 — 도장 비율을 지켜 상자 안에 맞춘 뒤 셀 기준 앵커로 바꾼다.
      절대 좌표(absoluteAnchor)가 아니라 셀 기준(twoCellAnchor)이라, 엑셀·리브레오피스가
      기본 글꼴에 따라 열 너비를 조금 다르게 그려도 도장이 (인)·담당 칸 안에 그대로 붙는다. */
  function stampAnchors(xml, author, ratio) {
    const widths = sheetColWidths(xml), heights = sheetRowHeights(xml);
    const rects = [];
    if (author) {
      const r1 = cellRect(xml, 'I1');                    // 작성자 칸(12pt 글씨, I1:K1)
      const nameW = String(author).length * 16;           // 12pt 한글 ≈ 16px
      const markW = 31;                                   // “ (인)” ≈ 31px
      const textW = nameW + markW;
      const textLeft = r1.x + Math.max(0, (r1.w - textW) / 2);
      const markCenter = textLeft + nameW + markW / 2;    // (인) 글자의 가운데
      const box = fitBox(ratio, 30, 30);                  // 높이 30px 상자
      rects.push({ x: markCenter - box.w / 2, y: r1.y + (r1.h - box.h) / 2, w: box.w, h: box.h });
    }
    const r2 = cellRect(xml, 'A7');                      // 작성부서 → 담당 값 칸
    const box2 = fitBox(ratio, 44, 44);
    rects.push({ x: r2.x + (r2.w - box2.w) / 2, y: r2.y + (r2.h - box2.h) / 2, w: box2.w, h: box2.h });
    return rects.map(r => ({
      from: Object.assign({}, posOfX(widths, r.x), posOfY(heights, r.y)),
      to: Object.assign({}, posOfX(widths, r.x + r.w), posOfY(heights, r.y + r.h))
    }));
  }

  function emuOf(px) { return Math.round(px * EMU_PER_PX); }

  function anchorPoint(tag, p) {
    return '<xdr:' + tag + '><xdr:col>' + p.col + '</xdr:col><xdr:colOff>' + emuOf(p.colOff) + '</xdr:colOff>'
      + '<xdr:row>' + p.row + '</xdr:row><xdr:rowOff>' + emuOf(p.rowOff) + '</xdr:rowOff></xdr:' + tag + '>';
  }

  function stampDrawingXml(anchors, relId) {
    const pic = (an, i) => '<xdr:twoCellAnchor editAs="twoCell">'
      + anchorPoint('from', an.from)
      + anchorPoint('to', an.to)
      + '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="' + (i + 2) + '" name="도장' + (i + 1) + '"/>'
      + '<xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>'
      + '<xdr:blipFill><a:blip r:embed="' + relId + '"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>'
      + '<xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>'
      + '<xdr:clientData/></xdr:twoCellAnchor>';
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"'
      + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
      + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + anchors.map(pic).join('') + '</xdr:wsDr>';
  }

  function drawingRelsXml() {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/ce_stamp.png"/>'
      + '</Relationships>';
  }

  function nextRid(rels) {
    const re = /Id="rId(\d+)"/g;
    let m, max = 0;
    while ((m = re.exec(rels))) max = Math.max(max, Number(m[1]));
    return 'rId' + (max + 1);
  }

  /** 도장이 있으면 품의서 시트들에 이미지·도면을 더한다(없으면 아무것도 하지 않는다) */
  async function attachStampImages(zip, form, sheetPaths) {
    const info = stampOf(form);
    if (!info) return 0;
    zip.file('xl/media/ce_stamp.png', dataUrlBytes(info.src));
    const ratio = (info.w > 0 && info.h > 0) ? info.w / info.h : 1;
    const author = String(form.author || '').trim();
    let ct = await zip.file('[Content_Types].xml').async('string');
    if (!/Extension="png"/i.test(ct)) {
      ct = ct.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>');
    }
    let added = 0;
    for (let i = 0; i < sheetPaths.length; i++) {
      const path = sheetPaths[i];
      const m = /worksheets\/sheet(\d+)\.xml$/.exec(path);
      const f = zip.file(path);
      if (!m || !f) continue;
      const idx = m[1];
      let xml = await f.async('string');
      if (/<drawing\b/.test(xml)) continue;              // 이미 도면이 있으면 그대로 둔다
      const anchors = stampAnchors(xml, author, ratio);
      if (!anchors.length) continue;

      const relsPath = 'xl/worksheets/_rels/sheet' + idx + '.xml.rels';
      const relsFile = zip.file(relsPath);
      let rels = relsFile ? await relsFile.async('string') : EMPTY_RELS;
      const rid = nextRid(rels);
      rels = rels.replace('</Relationships>', '<Relationship Id="' + rid + '"'
        + ' Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing"'
        + ' Target="../drawings/drawing' + idx + '.xml"/></Relationships>');
      zip.file(relsPath, rels);
      zip.file('xl/drawings/drawing' + idx + '.xml', stampDrawingXml(anchors, 'rId1'));
      zip.file('xl/drawings/_rels/drawing' + idx + '.xml.rels', drawingRelsXml());

      // <drawing> 은 pageSetup 뒤·</worksheet> 앞에 와야 한다(스키마 순서)
      xml = xml.replace('</worksheet>', '<drawing r:id="' + rid + '"/></worksheet>');
      zip.file(path, xml);

      ct = ct.replace('</Types>', '<Override PartName="/xl/drawings/drawing' + idx + '.xml"'
        + ' ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>');
      added++;
    }
    if (added) zip.file('[Content_Types].xml', ct);
    return added;
  }

  /**
   * form = { ym, author, dept, writeDate(ISO), card4, approval, invoiceDate, expenseDate,
   *          amounts:{'식대','유류대','기타'}, notes:{...}, total,
   *          detail:bool, lines:[{no,date,vendor,bucket,amount,photos}], checklist:bool }
   */
  async function buildXlsx(form) {
    if (typeof JSZip === 'undefined') throw new Error('압축 라이브러리를 불러오지 못했습니다.');
    const zip = await JSZip.loadAsync(b64ToBytes(window.CE_TEMPLATE_B64));
    // v2.1.3: 원본 템플릿에 '숙박비' 줄을 끼워 4분류(식대·유류대·숙박비·기타) 양식으로 만든다
    const base = insertLodgingRow(await zip.file('xl/worksheets/sheet1.xml').async('string'));
    const styles = await zip.file('xl/styles.xml').async('string');
    const wrap = addWrapStyle(styles, 31);              // 비고 칸
    const guide = addWrapStyle(wrap.styles, 98);        // ※ 안내 행(내역 칸)
    if (wrap.index != null && guide.styles !== styles) zip.file('xl/styles.xml', guide.styles);
    // 계산 체인 참조도 합계줄(21→22)으로 따라 옮긴다
    const chain = zip.file('xl/calcChain.xml');
    if (chain) {
      const s = await chain.async('string');
      zip.file('xl/calcChain.xml', s.replace(/r="G21"/g, 'r="G' + SUM_ROW + '"'));
    }
    const lines = Array.isArray(form.lines) ? form.lines : [];
    const detail = !!form.detail && lines.length > 0;

    if (detail) {
      const pages = window.CE.chunk(lines, PER_PAGE);
      const grand = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
      const parts = { files: {}, rels: null, workbook: null, contentTypes: null };
      const sheetNames = [];
      pages.forEach((pageLines, pi) => {
        let pageXml = fillHeader(base, form);
        pageXml = fillDetailPage(pageXml, form, pageLines, pi, pages.length, grand);
        if (pi === 0) {
          zip.file('xl/worksheets/sheet1.xml', pageXml);
        } else {
          sheetNames.push({ name: '일반지출(' + pi + ')', xml: cloneSheetXml(pageXml), index: pi + 1 });
        }
      });
      if (sheetNames.length) {
        parts.rels = await zip.file('xl/_rels/workbook.xml.rels').async('string');
        parts.workbook = await zip.file('xl/workbook.xml').async('string');
        parts.contentTypes = await zip.file('[Content_Types].xml').async('string');
        sheetNames.forEach(s => addSheetToPackage(parts, s.name, s.xml, s.index));
        Object.keys(parts.files).forEach(p => zip.file(p, parts.files[p]));
        zip.file('xl/_rels/workbook.xml.rels', parts.rels);
        zip.file('xl/workbook.xml', parts.workbook);
        zip.file('[Content_Types].xml', parts.contentTypes);
      }
    } else {
      const summary = wrapGuideRows(fillHeader(base, form), guide.index);
      zip.file('xl/worksheets/sheet1.xml', fillSummary(summary, form, wrap.index));
    }

    // 영수증 정리표(체크용) 시트
    if (form.checklist && lines.length) {
      const parts = {
        files: {},
        rels: await zip.file('xl/_rels/workbook.xml.rels').async('string'),
        workbook: await zip.file('xl/workbook.xml').async('string'),
        contentTypes: await zip.file('[Content_Types].xml').async('string')
      };
      const used = Object.keys(zip.files).filter(f => /^xl\/worksheets\/sheet\d+\.xml$/.test(f)).length;
      const idx = used + 1;
      addSheetToPackage(parts, '영수증정리', buildChecklistSheetXml(form, lines), idx);
      Object.keys(parts.files).forEach(p => zip.file(p, parts.files[p]));
      zip.file('xl/_rels/workbook.xml.rels', parts.rels);
      zip.file('xl/workbook.xml', parts.workbook);
      zip.file('[Content_Types].xml', parts.contentTypes);
    }

    // 열자마자 수식 재계산되도록 설정 (원본 calcPr 속성 유지)
    let wb = await zip.file('xl/workbook.xml').async('string');
    if (!/fullCalcOnLoad="1"/.test(wb)) {
      wb = wb.replace(/<calcPr([^>]*?)\s*\/>/, (mm, attrs) => '<calcPr' + attrs + ' fullCalcOnLoad="1"/>');
      zip.file('xl/workbook.xml', wb);
    }

    /* v2.2.4: 도장 — 품의서 시트(1쪽·계속 쪽)마다 두 곳에 얹는다 */
    if (stampOf(form)) {
      const sheetPaths = ['xl/worksheets/sheet1.xml'];
      if (detail) {
        const pageCount = window.CE.chunk(lines, PER_PAGE).length;
        for (let i = 1; i < pageCount; i++) sheetPaths.push('xl/worksheets/sheet' + (i + 1) + '.xml');
      }
      await attachStampImages(zip, form, sheetPaths);
    }

    const blob = await zip.generateAsync({
      type: 'blob',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 }
    });
    return blob;
  }

  function fileName(form) {
    const who = String(form.author || '작성자').replace(/\s*\(인\)\s*/, '').replace(/[\\/:*?"<>|]/g, '').trim();
    return `정산품의서_${form.ym.replace('-', '')}_${who || '작성자'}.xlsx`;
  }

  /* =======================================================================
     v2.3.0: CS수당신청 정산품의서(xlsx)
     원본 CS수당 양식(cs-template-data.js)의 서식을 그대로 두고 값만 바꾼다.
       I1 작성자 `이름(인)` · I2 작성일자 · I3 작성부서 · I9 지출처(작성자)
       A12 `2026년 12월 CS수당 신청` · 13~19행 기간/금액/비고
       A22 합계(여러 쪽이면 소계) · G22 `=SUM(G12:H21)` 수식 유지
     7건을 넘으면 시트를 복제해 쪽을 나누고, 도장은 쪽마다 두 곳에 얹는다.
     ======================================================================= */
  const CS_FIRST_ROW = 13;
  const CS_LAST_ROW = 19;
  const CS_PER_PAGE = CS_LAST_ROW - CS_FIRST_ROW + 1;     // 7행/쪽
  const CS_SUM_ROW = 22;

  function fillCsPage(xml, form, rows, pageIndex, pageCount, grandTotal) {
    const [y, m] = String(form.ym).split('-').map(Number);
    const author = String(form.author || '').trim();
    xml = setText(xml, 'I1', author ? author + '(인)' : '');
    xml = setDate(xml, 'I2', form.writeDate || window.CE.todayISO());
    xml = setText(xml, 'I3', form.dept || '');
    xml = setText(xml, 'I9', author);
    xml = setText(xml, 'A12', `${y}년 ${window.CE.pad2(m)}월 CS수당 신청` + (pageCount > 1 && pageIndex > 0 ? ' (계속)' : ''));

    let subtotal = 0;
    for (let i = 0; i < CS_PER_PAGE; i++) {
      const row = CS_FIRST_ROW + i;
      const e = rows[i];
      if (e) {
        subtotal += Number(e.amount) || 0;
        xml = setText(xml, 'A' + row, window.CEAllowance.rangeLabel(e.start, e.end));
        xml = setNumber(xml, 'G' + row, Number(e.amount) || 0);
        xml = setText(xml, 'I' + row, e.memo ? e.region + ' · ' + e.memo : e.region);
      } else {
        xml = setText(xml, 'A' + row, '');
        xml = setNumber(xml, 'G' + row, null);
        xml = setText(xml, 'I' + row, '');
      }
    }
    xml = setText(xml, 'A' + CS_SUM_ROW, pageCount > 1 ? '소   계' : '합   계');
    xml = setFormulaValue(xml, 'G' + CS_SUM_ROW, pageCount > 1 ? subtotal : (grandTotal != null ? grandTotal : subtotal));
    xml = setText(xml, 'I' + CS_SUM_ROW, pageCount > 1 ? `${pageIndex + 1}/${pageCount}쪽 · 전체 합계 ${fmt(grandTotal)}원` : '');
    return xml;
  }

  async function buildCsXlsx(form) {
    if (typeof JSZip === 'undefined') throw new Error('압축 라이브러리를 불러오지 못했습니다.');
    if (!window.CE_CS_TEMPLATE_B64) throw new Error('CS수당 양식을 불러오지 못했습니다.');
    const zip = await JSZip.loadAsync(b64ToBytes(window.CE_CS_TEMPLATE_B64));
    const base = await zip.file('xl/worksheets/sheet1.xml').async('string');
    const rows = Array.isArray(form.lines) ? form.lines : [];
    const pages = window.CE.chunk(rows.length ? rows : [[]], CS_PER_PAGE);
    const grand = rows.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const sheetPaths = ['xl/worksheets/sheet1.xml'];
    let extra = [];

    pages.forEach((pageRows, pi) => {
      const xml = fillCsPage(base, form, pageRows, pi, pages.length, grand);
      if (pi === 0) zip.file('xl/worksheets/sheet1.xml', xml);
      else {
        const idx = pi + 1;
        extra.push({ name: 'CS수당신청(' + idx + ')', xml: cloneSheetXml(xml), index: idx });
        sheetPaths.push('xl/worksheets/sheet' + idx + '.xml');
      }
    });

    if (extra.length) {
      const parts = {
        files: {},
        rels: await zip.file('xl/_rels/workbook.xml.rels').async('string'),
        workbook: await zip.file('xl/workbook.xml').async('string'),
        contentTypes: await zip.file('[Content_Types].xml').async('string')
      };
      extra.forEach(s => addSheetToPackage(parts, s.name, s.xml, s.index));
      Object.keys(parts.files).forEach(p => zip.file(p, parts.files[p]));
      zip.file('xl/_rels/workbook.xml.rels', parts.rels);
      zip.file('xl/workbook.xml', parts.workbook);
      zip.file('[Content_Types].xml', parts.contentTypes);
    }

    let wb = await zip.file('xl/workbook.xml').async('string');
    if (!/fullCalcOnLoad="1"/.test(wb)) {
      wb = wb.replace(/<calcPr([^>]*?)\s*\/>/, (mm, attrs) => '<calcPr' + attrs + ' fullCalcOnLoad="1"/>');
      zip.file('xl/workbook.xml', wb);
    }

    if (stampOf(form)) await attachStampImages(zip, form, sheetPaths);

    const blob = await zip.generateAsync({
      type: 'blob',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 }
    });
    return blob;
  }

  function csFileName(form) {
    const who = String(form.author || '작성자').replace(/\s*\(인\)\s*/, '').replace(/[\\/:*?"<>|]/g, '').trim();
    return `CS수당신청_${String(form.ym).replace('-', '')}_${who || '작성자'}.xlsx`;
  }

  /** 쪽 수 계산(앱 화면 안내용): 품의서 쪽 + 영수증 정리표 쪽 */
  function pagePlan(form) {
    const lines = Array.isArray(form.lines) ? form.lines : [];
    const detail = !!form.detail && lines.length > 0;
    const pages = detail ? window.CE.chunk(lines, PER_PAGE).length : 1;
    const checklistPages = form.checklist && lines.length ? Math.ceil(lines.length / 30) : 0;
    return { pages, perPage: PER_PAGE, checklist: checklistPages, total: pages + checklistPages };
  }

  window.CEXlsx = { buildXlsx, buildCsXlsx, fileName, csFileName, pagePlan, PER_PAGE, setText, setNumber, setDate, setFormulaValue, insertLodgingRow, addWrapStyle, wrapGuideRows, attachStampImages, stampAnchors, cellRect, CS_PER_PAGE };
})();
