/* CS수당신청 정산품의서 — A4 미리보기·인쇄·PDF 쪽 만들기 (v2.3.0)
   원본 양식(js/cs-print-template.js, xlsx 서식에서 생성)을 복제해 값만 채운다.
   · I1 작성자 `이름(인)` + 도장, A7 작성부서→담당 칸 도장 (정산품의서와 같은 두 자리)
   · A12 `2026년 12월 CS수당 신청`, 13~19행 내역(기간·금액·비고), A22 합계, G22 합계액
   · 7건을 넘으면 양식을 한 장 더 복제해 쪽을 나눈다(마지막 장에 전체 합계). */
(function () {
  'use strict';
  const { fmt, escapeHtml, chunk } = window.CE;
  const PER_PAGE = 7;                 // 13~19행

  function tableTemplate() {
    const box = document.createElement('div');
    box.innerHTML = window.CE_CS_PRINT_HTML;
    return box.querySelector('table');
  }

  function stampImg(info, boxEm) {
    const r = info.ratio > 0 ? info.ratio : 1;
    const w = r >= 1 ? boxEm : boxEm * r;
    const h = r >= 1 ? boxEm / r : boxEm;
    const em = n => (Math.round(n * 1000) / 1000) + 'em';
    return '<img class="ce-stamp" src="' + info.src + '" alt="" aria-hidden="true" style="'
      + 'position:absolute;left:50%;top:50%;width:' + em(w) + ';height:' + em(h)
      + ';margin-left:' + em(-w / 2) + ';margin-top:' + em(-h / 2)
      + ';opacity:0.92;pointer-events:none;-webkit-user-select:none;user-select:none">';
  }

  /** I1 `이주성(인)` — 원본처럼 이름과 (인) 사이에 띄어쓰기를 두지 않는다 */
  function authorHtml(form) {
    const name = String((form && form.author) || '').trim();
    if (!name) return '';
    const info = (window.CEPrint && window.CEPrint.stampOf) ? window.CEPrint.stampOf(form) : null;
    const mark = info
      ? '<span class="ce-stamp-mark" style="position:relative;display:inline-block">(인)' + stampImg(info, 1.5) + '</span>'
      : '(인)';
    return escapeHtml(name) + mark;
  }

  /** 왼쪽 결재란 `작성부서 → 담당` 값 칸(A7)에 도장 */
  function dutyStamp(table, form) {
    const info = (window.CEPrint && window.CEPrint.stampOf) ? window.CEPrint.stampOf(form) : null;
    if (!info) return;
    const trs = table.querySelectorAll('tbody > tr');
    for (let i = 0; i < trs.length - 1; i++) {
      const tr = trs[i];
      if (!tr.children.length) continue;
      if ((tr.children[0].textContent || '').trim() !== '담당') continue;
      const cell = trs[i + 1] && trs[i + 1].children[0];
      if (!cell) continue;
      cell.style.position = 'relative';
      cell.insertAdjacentHTML('beforeend', stampImg(info, 2.6));
      return;
    }
  }

  function fillTable(form, rows, pageIndex, pageCount, grandTotal) {
    const table = tableTemplate();
    const ym = String(form.ym || '').slice(0, 7);
    const [y, m] = ym.split('-').map(Number);
    const author = String(form.author || '').trim();
    const values = {
      author: '',
      writeDate: form.writeDate ? window.CEAllowance.formDate(form.writeDate) : '',
      dept: form.dept || '',
      payer: author,
      monthText: `${y}년 ${window.CE.pad2(m)}월 CS수당 신청` + (pageCount > 1 && pageIndex > 0 ? ' (계속)' : ''),
      totalLabel: pageCount > 1 ? '소   계' : '합   계',
      total: ''
    };
    for (let r = 13; r <= 19; r++) { values['a' + r] = ''; values['g' + r] = ''; values['i' + r] = ''; }

    let subtotal = 0;
    rows.forEach((e, i) => {
      const r = 13 + i;
      subtotal += Number(e.amount) || 0;
      values['a' + r] = window.CEAllowance.rangeLabel(e.start, e.end);
      values['g' + r] = fmt(e.amount);
      values['i' + r] = e.memo ? e.region + ' · ' + e.memo : e.region;
    });
    const pageTotal = pageCount > 1 ? subtotal : (grandTotal != null ? grandTotal : subtotal);
    values.total = fmt(pageTotal);

    table.querySelectorAll('[data-k]').forEach(el => {
      const k = el.getAttribute('data-k');
      if (k === 'author') return;                    // 아래 authorHtml 로 채운다
      const v = values[k];
      if (v != null) el.textContent = v;
    });
    const a1 = table.querySelector('[data-k="author"]');
    if (a1) a1.innerHTML = authorHtml(form);

    /* 여러 쪽일 때 마지막 장 오른쪽 아래에 전체 합계와 쪽 번호를 적는다(원본 양식의 빈 칸 사용) */
    if (pageCount > 1) {
      const noteCell = table.querySelector('[data-k="total"]');
      const td = noteCell ? noteCell.closest('td') : null;
      const tr = td ? td.parentElement : null;
      if (tr) {
        // 합계 줄 G:H 뒤에 붙은 I:K 병합 칸에 안내 문구를 넣는다
        const cells = tr.children;
        const last = cells[cells.length - 1];
        if (last && last !== td) {
          last.textContent = pageIndex + 1 + '/' + pageCount + '쪽 · 전체 합계 ' + fmt(grandTotal) + '원';
          last.style.fontSize = '10pt';
        }
      }
    }

    /* 비고 칸은 칸 안에서만 줄바꿈 */
    ['i13', 'i14', 'i15', 'i16', 'i17', 'i18', 'i19'].forEach(k => {
      const sp = table.querySelector('[data-k="' + k + '"]');
      const td = sp ? sp.closest('td') : null;
      if (!td) return;
      td.style.whiteSpace = 'normal';
      td.style.overflow = 'hidden';
      td.style.verticalAlign = 'middle';
    });

    dutyStamp(table, form);
    if (window.CEPrint && window.CEPrint.prepareHairlines) window.CEPrint.prepareHairlines(table, 1);
    return table;
  }

  /** 폼 → 쪽 HTML 배열 */
  function pagesHtml(form) {
    const rows = Array.isArray(form.lines) ? form.lines : [];
    const pages = chunk(rows.length ? rows : [[]], PER_PAGE);
    const grand = rows.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    return pages.map((pageRows, i) => {
      const table = fillTable(form, pageRows, i, pages.length, grand);
      const box = document.createElement('div');
      box.appendChild(table);
      return box.innerHTML;
    });
  }

  function pagesBlockHtml(form) {
    return pagesHtml(form).map((html, i) => `<section class="pg" data-page="${i + 1}">${html}</section>`).join('');
  }

  function pageCount(form) {
    const rows = Array.isArray(form.lines) ? form.lines : [];
    return Math.max(1, chunk(rows.length ? rows : [[]], PER_PAGE).length);
  }

  function fileName(form) {
    const who = String((form && form.author) || '작성자').replace(/\s*\(인\)\s*/, '').replace(/[\\/:*?"<>|]/g, '').trim();
    const ym = String((form && form.ym) || '').replace('-', '');
    return `CS수당신청_${ym}_${who || '작성자'}`;
  }

  window.CECSr = { pagesHtml, pagesBlockHtml, pageCount, fileName, PER_PAGE, fillTable };
})();
