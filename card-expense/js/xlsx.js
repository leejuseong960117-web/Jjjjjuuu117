/* 원본 xlsx 템플릿의 서식을 그대로 두고 입력 셀 값만 바꿔 새 .xlsx 를 만든다
   v1.2: 입력 행(13~20행)을 넘는 세부 항목은 시트를 복제해 쪽을 나누고,
          영수증 정리표(순번) 시트를 덧붙인다. */
(function () {
  'use strict';
  const { excelSerial, parseLooseDate, fmt, lineLabel } = window.CE;

  const DETAIL_FIRST_ROW = 13;          // 12행은 원본 양식의 "N년 N월 정산" 줄
  const DETAIL_LAST_ROW = 20;
  const PER_PAGE = DETAIL_LAST_ROW - DETAIL_FIRST_ROW + 1;   // 8행/쪽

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
    xml = setText(xml, 'I1', form.author || '');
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

  /* ---------------- 요약(3분류) 모드 ---------------- */
  function fillSummary(xml, form) {
    const amounts = form.amounts || {};
    xml = setNumber(xml, 'G13', Number(amounts['식대'] || 0));
    xml = setNumber(xml, 'G14', Number(amounts['유류대'] || 0));
    xml = setNumber(xml, 'G15', Number(amounts['기타'] || 0));

    const notes = form.notes || {};
    xml = setText(xml, 'I12', '');
    xml = setText(xml, 'I13', notes['식대'] || '');
    xml = setText(xml, 'I14', notes['유류대'] || '');
    xml = setText(xml, 'I15', notes['기타'] || '');

    const total = Number(form.total != null ? form.total
      : (Number(amounts['식대'] || 0) + Number(amounts['유류대'] || 0) + Number(amounts['기타'] || 0)));
    // 합계 셀: =SUM(G12:H20) 수식 유지 + 현재 값 캐시 (엑셀에서 수정 시 자동 재계산)
    xml = setFormulaValue(xml, 'G21', total);
    xml = setText(xml, 'I21', '');
    return xml;
  }

  /* ---------------- 세부(영수증별) 모드 — 쪽마다 같은 양식 ---------------- */
  const ROW_STYLE = { A: '39', G: '38', H: '38', I: '31', J: '31', K: '32' };

  function splitNoteRowMerge(xml) {
    // 원본 양식의 17행 안내 문구는 A17:K17 한 칸으로 병합돼 있다. 세부 내역으로 쓸 때는
    // 다른 행과 같은 3칸(A:F / G:H / I:K)으로 나눠 금액·비고를 쓸 수 있게 한다.
    if (xml.indexOf('<mergeCell ref="A17:K17"/>') < 0) return xml;
    xml = xml.replace('<mergeCell ref="A17:K17"/>',
      '<mergeCell ref="A17:F17"/><mergeCell ref="G17:H17"/><mergeCell ref="I17:K17"/>');
    const n = (xml.match(/<mergeCell /g) || []).length;
    return xml.replace(/<mergeCells count="\d+">/, '<mergeCells count="' + n + '">');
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
    xml = setText(xml, 'A21', pageCount > 1 ? '소   계' : '합   계');
    xml = setFormulaValue(xml, 'G21', subtotal);
    xml = setText(xml, 'I21', pageCount > 1 ? `${pageIndex + 1}/${pageCount}쪽 · 전체 합계 ${fmt(grandTotal)}원` : '');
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

  /**
   * form = { ym, author, dept, writeDate(ISO), card4, approval, invoiceDate, expenseDate,
   *          amounts:{'식대','유류대','기타'}, notes:{...}, total,
   *          detail:bool, lines:[{no,date,vendor,bucket,amount,photos}], checklist:bool }
   */
  async function buildXlsx(form) {
    if (typeof JSZip === 'undefined') throw new Error('압축 라이브러리를 불러오지 못했습니다.');
    const zip = await JSZip.loadAsync(b64ToBytes(window.CE_TEMPLATE_B64));
    const base = await zip.file('xl/worksheets/sheet1.xml').async('string');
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
      zip.file('xl/worksheets/sheet1.xml', fillSummary(fillHeader(base, form), form));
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

  /** 쪽 수 계산(앱 화면 안내용): 품의서 쪽 + 영수증 정리표 쪽 */
  function pagePlan(form) {
    const lines = Array.isArray(form.lines) ? form.lines : [];
    const detail = !!form.detail && lines.length > 0;
    const pages = detail ? window.CE.chunk(lines, PER_PAGE).length : 1;
    const checklistPages = form.checklist && lines.length ? Math.ceil(lines.length / 30) : 0;
    return { pages, perPage: PER_PAGE, checklist: checklistPages, total: pages + checklistPages };
  }

  window.CEXlsx = { buildXlsx, fileName, pagePlan, PER_PAGE, setText, setNumber, setDate, setFormulaValue };
})();
