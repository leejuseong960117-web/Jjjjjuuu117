/* A4 인쇄용 양식 채우기 (원본 xlsx 서식 기반) · 인쇄/미리보기 */
(function () {
  'use strict';
  const { fmt, dateHuman, parseLooseDate, monthLongLabel, escapeHtml } = window.CE;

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

  function render(container, form) {
    container.innerHTML = fillHtml(form);
    fit(container);
  }

  function fit(container) {
    const table = container.querySelector('table');
    if (!table) return;
    const avail = container.parentElement ? container.parentElement.clientWidth - 18 : 0;
    const natural = table.offsetWidth || 750;
    const scale = avail > 0 ? Math.min(1, avail / natural) : 1;
    table.style.transformOrigin = 'top left';
    table.style.transform = scale < 1 ? `scale(${scale})` : 'none';
    container.style.height = (table.offsetHeight * scale) + 'px';
  }

  let lastForm = null;

  function print(form) {
    lastForm = form;
    const area = document.getElementById('printArea');
    area.innerHTML = fillHtml(form);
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

  window.CEPrint = { render, fillHtml, print, fit, values, makePrintUrl, get last() { return lastForm; } };
})();
