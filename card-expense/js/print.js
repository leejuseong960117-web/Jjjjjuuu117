/* A4 인쇄용 양식 채우기 (원본 xlsx 서식 기반) · 인쇄/미리보기
   v1.2: 세부 내역은 8행씩 쪽을 나누고, 마지막에 영수증 정리표(순번) 쪽을 붙인다. */
(function () {
  'use strict';
  const { fmt, dateHuman, parseLooseDate, monthLongLabel, escapeHtml, chunk, lineLabel } = window.CE;

  const PER_PAGE = 8;   // 13~20행

  const DATE_TEXT = iso => {
    if (!iso) return '';
    const p = parseLooseDate(iso);
    return p ? dateHuman(p) : String(iso);
  };

  function values(form) {
    const a = form.amounts || {}, n = form.notes || {};
    return {
      author: form.author || '',
      dept: form.dept || '',
      approval: form.approval || '',
      card4: form.card4 ? String(form.card4) : '',
      writeDate: DATE_TEXT(form.writeDate || window.CE.todayISO()),
      invoiceDate: DATE_TEXT(form.invoiceDate || ''),
      expenseDate: DATE_TEXT(form.expenseDate || ''),
      monthText: monthLongLabel(form.ym),
      sikdae: fmt(a['식대'] || 0),
      yuryu: fmt(a['유류대'] || 0),
      gita: fmt(a['기타'] || 0),
      total: fmt(form.total != null ? form.total : (Number(a['식대'] || 0) + Number(a['유류대'] || 0) + Number(a['기타'] || 0))),
      note12: n['__month'] || '',
      note13: n['식대'] || '',
      note14: n['유류대'] || '',
      note15: n['기타'] || ''
    };
  }

  function fillHtml(form) {
    const v = values(form);
    return window.CE_PRINT_HTML.replace(/<span class="dn[^"]*" data-k="([a-zA-Z0-9_]+)"><\/span>/g, (m, key) => {
      const text = v[key] != null ? v[key] : '';
      return '<span class="dn">' + escapeHtml(text) + '</span>';
    });
  }

  /* ---- 세부 모드: 원본 양식 표를 복제해 12~20행을 영수증 줄로 채운다 ---- */
  function templateTable() {
    const box = document.createElement('div');
    box.innerHTML = window.CE_PRINT_HTML;
    return box.querySelector('table');
  }

  function setCell(cell, text) {
    if (!cell) return;
    cell.textContent = text == null ? '' : String(text);
  }

  /* 원본 양식의 17행은 안내 문구가 한 칸(colspan 11)으로 병합돼 있다 → 내역/금액/비고 3칸으로 바꿔 쓴다 */
  function ensureColumns(tr, proto) {
    if (!tr || tr.children.length >= 3 || !proto) return tr;
    const cells = Array.prototype.map.call(proto.children, c => c.cloneNode(true));
    tr.innerHTML = '';
    cells.forEach(c => tr.appendChild(c));
    return tr;
  }

  function detailPageHtml(form, lines, pageIndex, pageCount, grandTotal) {
    const v = values(form);
    const table = templateTable();
    table.querySelectorAll('[data-k]').forEach(el => {
      const k = el.getAttribute('data-k');
      el.textContent = v[k] != null ? v[k] : '';
    });
    const trs = table.querySelectorAll('tbody > tr');
    // 12행: 월 표기 (원본 양식 유지)
    const r12 = trs[11];
    if (r12) {
      setCell(r12.children[0], monthLongLabel(form.ym) + (pageIndex > 0 ? ' (계속)' : ''));
      setCell(r12.children[1], '');
      setCell(r12.children[2], '');
    }
    let subtotal = 0;
    for (let i = 0; i < PER_PAGE; i++) {
      const tr = trs[12 + i];
      if (!tr) continue;
      ensureColumns(tr, trs[12]);
      // 모든 내역 줄이 같은 서식(13행 기준)으로 보이도록 3칸을 다시 맞춘다
      if (trs[12] && tr.children.length === 3) {
        Array.prototype.forEach.call(tr.children, (cell, idx) => {
          const proto = trs[12].children[idx];
          if (!proto) return;
          cell.className = proto.className;
          cell.setAttribute('style', proto.getAttribute('style') || '');
          cell.colSpan = proto.colSpan;
          cell.rowSpan = proto.rowSpan;
        });
      }
      const line = lines[i];
      if (line) {
        subtotal += Number(line.amount) || 0;
        setCell(tr.children[0], lineLabel(line));
        setCell(tr.children[1], fmt(line.amount));
        setCell(tr.children[2], line.bucket || '');
      } else {
        setCell(tr.children[0], '');
        setCell(tr.children[1], '');
        setCell(tr.children[2], '');
      }
    }
    const r21 = trs[20];
    if (r21) {
      setCell(r21.children[0], pageCount > 1 ? '소   계' : '합   계');
      setCell(r21.children[1], fmt(subtotal));
      setCell(r21.children[2], pageCount > 1 ? `${pageIndex + 1}/${pageCount}쪽 · 전체 합계 ${fmt(grandTotal)}원` : '');
    }
    return table.outerHTML;
  }

  const CHECK_PER_PAGE = 30;   // 영수증 정리표 한 쪽에 들어가는 줄 수(100건이면 4쪽)

  function checklistTableHtml(form, lines, opts) {
    opts = opts || {};
    const pageTotal = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
    const td = 'border:1px solid #000;padding:3px 4px;font-size:11px';
    const th = 'border:1px solid #000;padding:4px;font-size:11.5px;font-weight:700;text-align:center;background:#F2F2F2';
    const rows = lines.map(l => `<tr>
      <td style="${td};text-align:center">${l.no}</td>
      <td style="${td};text-align:center">${escapeHtml(l.date || '')}</td>
      <td style="${td}">${escapeHtml(l.vendor || '지출')}</td>
      <td style="${td};text-align:center">${escapeHtml(l.bucket || '기타')}</td>
      <td style="${td};text-align:right">${fmt(l.amount)}</td>
      <td style="${td};text-align:center">${l.photos || 1}</td>
      <td style="${td};text-align:center;font-size:12px">☐</td>
    </tr>`).join('');
    const title = escapeHtml(monthLongLabel(form.ym)) + ' 영수증 정리표' + (opts.pageCount > 1 ? ` (${opts.pageIndex + 1}/${opts.pageCount}쪽)` : '');
    const footer = `<tr>
      <td style="${td};padding:4px;font-size:11.5px;font-weight:700;text-align:center">${opts.pageCount > 1 ? '소계' : '합계'}</td>
      <td style="${td};padding:4px"></td>
      <td style="${td};padding:4px">${lines.length}건</td>
      <td style="${td};padding:4px"></td>
      <td style="${td};padding:4px;font-size:11.5px;font-weight:700;text-align:right">${fmt(pageTotal)}</td>
      <td style="${td};padding:4px"></td>
      <td style="${td};padding:4px"></td>
    </tr>` + (opts.grandTotal != null ? `<tr>
      <td colspan="4" style="${td};padding:4px;font-size:11.5px;font-weight:700;text-align:right">전체 합계 (${lines.length}건)</td>
      <td style="${td};padding:4px;font-size:11.5px;font-weight:700;text-align:right">${fmt(opts.grandTotal)}</td>
      <td style="${td};padding:4px"></td>
      <td style="${td};padding:4px"></td>
    </tr>` : '');
    return `<table style="width:750px;table-layout:fixed;border-collapse:collapse;color:#000">
      <colgroup><col style="width:56px"><col style="width:96px"><col style="width:300px"><col style="width:70px"><col style="width:108px"><col style="width:60px"><col style="width:60px"></colgroup>
      <tbody>
        <tr><td colspan="7" style="${td};padding:10px 6px;font-size:17px;font-weight:700;text-align:center">${title}</td></tr>
        <tr><td colspan="7" style="${td};padding:5px 6px;font-size:11px">정산품의서와 같은 순서입니다. 실물 영수증을 이 번호대로 붙이고, 붙인 뒤 확인란에 ✔ 하세요.</td></tr>
        <tr><th style="${th}">순번</th><th style="${th}">지출일</th><th style="${th}">상호명</th><th style="${th}">분류</th><th style="${th}">금액</th><th style="${th}">영수증</th><th style="${th}">확인</th></tr>
        ${rows}
        ${footer}
      </tbody>
    </table>`;
  }

  /** 영수증 정리표 — 100건처럼 많으면 쪽을 나누고, 마지막 쪽에 전체 합계를 적는다 */
  function checklistPages(form, lines) {
    const pages = chunk(lines, CHECK_PER_PAGE);
    const grand = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
    return pages.map((pageLines, i) => checklistTableHtml(form, pageLines, {
      pageIndex: i, pageCount: pages.length,
      grandTotal: i === pages.length - 1 ? grand : null
    }));
  }

  /** 인쇄/미리보기 쪽 목록 (HTML 문자열 배열) */
  function pagesHtml(form) {
    const lines = Array.isArray(form.lines) ? form.lines : [];
    const out = [];
    if (form.detail && lines.length) {
      const pages = chunk(lines, PER_PAGE);
      const grand = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
      pages.forEach((pageLines, i) => out.push(detailPageHtml(form, pageLines, i, pages.length, grand)));
    } else {
      out.push(fillHtml(form));
    }
    if (form.checklist && lines.length) checklistPages(form, lines).forEach(h => out.push(h));
    return out;
  }

  function pagesBlockHtml(form) {
    return pagesHtml(form).map((html, i) => `<section class="pg" data-page="${i + 1}">${html}</section>`).join('');
  }

  function render(container, form) {
    container.innerHTML = pagesBlockHtml(form);
    fit(container);
  }

  function fit(container) {
    const tables = container.querySelectorAll('table');
    if (!tables.length) return;
    const avail = container.parentElement ? container.parentElement.clientWidth - 18 : 0;
    let total = 0;
    tables.forEach(table => {
      table.style.transform = 'none';
      const natural = table.offsetWidth || 750;
      const scale = avail > 0 ? Math.min(1, avail / natural) : 1;
      table.style.transformOrigin = 'top left';
      table.style.transform = scale < 1 ? `scale(${scale})` : 'none';
      total += table.offsetHeight * scale;
    });
    container.style.height = Math.ceil(total + (tables.length - 1) * 14) + 'px';
  }

  let lastForm = null;

  function print(form) {
    lastForm = form;
    const area = document.getElementById('printArea');
    area.innerHTML = pagesBlockHtml(form);
    // 인쇄 레이아웃이 반영될 시간을 준 뒤 인쇄 대화상자를 연다
    requestAnimationFrame(() => {
      setTimeout(() => {
        try { window.print(); } catch (e) { console.warn(e); }
      }, 60);
    });
  }

  function makePrintUrl(form) {
    const payload = JSON.stringify(form);
    const b64 = btoa(unescape(encodeURIComponent(payload)));
    return './print.html?d=' + encodeURIComponent(b64);
  }

  window.CEPrint = { render, fillHtml, pagesHtml, pagesBlockHtml, print, fit, values, makePrintUrl, PER_PAGE, CHECK_PER_PAGE, get last() { return lastForm; } };
})();
