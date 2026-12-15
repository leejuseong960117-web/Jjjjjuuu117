/* 원본 xlsx 템플릿의 서식을 그대로 두고 입력 셀 값만 바꿔 새 .xlsx 를 만든다 */
(function () {
  'use strict';
  const { excelSerial, parseLooseDate, pad2 } = window.CE;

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

  function setFormulaValue(xml, ref, value) {
    const attrs = cellAttrs(xml, ref);
    if (!attrs) return xml;
    const m = xml.match(new RegExp('<c r="' + ref + '"[^>]*>([\\s\\S]*?)</c>'));
    const inner = m ? m[1] : '';
    const f = inner.match(/<f[^>]*>([\s\S]*?)<\/f>/);
    const formula = f ? f[1] : 'SUM(G12:H20)';
    return replaceCell(xml, ref, '<f>' + formula + '</f><v>' + Number(value || 0) + '</v>', attrs);
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /**
   * form = { ym, author, dept, writeDate(ISO), card4, approval, invoiceDate, expenseDate,
   *          amounts:{'식대','유류대','기타'}, notes:{'식대','유류대','기타'}, total }
   */
  async function buildXlsx(form) {
    if (typeof JSZip === 'undefined') throw new Error('압축 라이브러리를 불러오지 못했습니다.');
    const zip = await JSZip.loadAsync(b64ToBytes(window.CE_TEMPLATE_B64));
    let sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');

    const [y, m] = form.ym.split('-').map(Number);

    sheet = setText(sheet, 'I1', form.author || '');
    sheet = setDate(sheet, 'I2', form.writeDate || window.CE.todayISO());
    sheet = setText(sheet, 'I3', form.dept || '');
    sheet = setText(sheet, 'E9', form.approval || '');
    if (form.card4) sheet = setNumber(sheet, 'I9', Number(String(form.card4).replace(/\D/g, '')));
    else sheet = setText(sheet, 'I9', '');
    sheet = setDateOrText(sheet, 'E10', form.invoiceDate || '');
    sheet = setDateOrText(sheet, 'I10', form.expenseDate || '');
    sheet = setText(sheet, 'A12', `${y}년 ${m}월 정산`);

    const amounts = form.amounts || {};
    sheet = setNumber(sheet, 'G13', Number(amounts['식대'] || 0));
    sheet = setNumber(sheet, 'G14', Number(amounts['유류대'] || 0));
    sheet = setNumber(sheet, 'G15', Number(amounts['기타'] || 0));

    const notes = form.notes || {};
    sheet = setText(sheet, 'I12', '');
    sheet = setText(sheet, 'I13', notes['식대'] || '');
    sheet = setText(sheet, 'I14', notes['유류대'] || '');
    sheet = setText(sheet, 'I15', notes['기타'] || '');

    const total = Number(form.total != null ? form.total
      : (Number(amounts['식대'] || 0) + Number(amounts['유류대'] || 0) + Number(amounts['기타'] || 0)));
    // 합계 셀: =SUM(G12:H20) 수식 유지 + 현재 값 캐시 (엑셀에서 수정 시 자동 재계산)
    sheet = setFormulaValue(sheet, 'G21', total);

    zip.file('xl/worksheets/sheet1.xml', sheet);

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

  window.CEXlsx = { buildXlsx, fileName, setText, setNumber, setDate, setFormulaValue };
})();
