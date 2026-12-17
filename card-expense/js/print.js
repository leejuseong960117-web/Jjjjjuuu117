/* A4 인쇄용 양식 채우기 (원본 xlsx 서식 기반) · 인쇄/미리보기
   v1.2: 세부 내역은 8행씩 쪽을 나누고, 마지막에 영수증 정리표(순번) 쪽을 붙인다.
   v2.1.5: ① ※ 안내 행이 내역 칸(금액 칸 경계선)을 넘지 않게 3칸으로 나눠 칸 안에서 줄바꿈
           ② 0.6px hair 테두리가 축소 미리보기에서 사라지지 않게 배율에 맞춰 두께를 보정
   v2.1.8: 인쇄용 페이지 주소를 ?query 대신 #hash(UTF-8 base64url) + localStorage 로 넘긴다
           → 대용량 데이터가 서버로 가 GitHub Pages 414(URI Too Long)가 나던 문제를 없앤다
   v2.1.9: 영수증 정리표 마지막 쪽 '전체 합계 (N건)' 의 N 을 전체 영수증 건수로 고친다
           임시 인쇄 데이터(ce_print_*) 만료(24시간)·개수 정리 규칙 추가
   v2.2.4: 작성자 칸을 다시 `{작성자} (인)` 으로 표시하고, 설정 → 내 도장의 투명 도장을
           두 곳(작성자 (인) 위 · 작성부서 담당 칸)에 자동으로 겹쳐 찍는다. */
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
      /* v2.2.4: 작성자 칸은 아래 authorCellHtml 이 `이름 (인)` 으로 직접 채운다 */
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
      sukbak: fmt(a['숙박비'] || 0),
      gita: fmt(a['기타'] || 0),
      total: fmt(form.total != null ? form.total : (Number(a['식대'] || 0) + Number(a['유류대'] || 0) + Number(a['숙박비'] || 0) + Number(a['기타'] || 0))),
      note12: n['__month'] || '',
      note13: n['식대'] || '',
      note14: n['유류대'] || '',
      note15: n['숙박비'] || '',
      note16: n['기타'] || ''
    };
  }

  /* ---- v2.1.3: 일반지출 양식에 '숙박비' 줄을 끼워 넣는다 ----
     13행 식대 · 14행 유류대 · 15행 숙박비 · 16행 기타(잡자재 구입 등)
     원본 양식(print-template.js)은 건드리지 않고, 렌더할 때 식대 줄을 복제해 기타 줄 앞에 넣는다.
     (복제라서 병합·테두리·폰트·행 높이가 원본 그대로다) */
  function ensureLodgingRow(table) {
    if (!table || table.getAttribute('data-lodging') === '1') return table;
    const trs = table.querySelectorAll('tbody > tr');
    const gitaRow = trs[14];            // 원본 15행 = 기타(잡자재 구입 등)
    const mealRow = trs[12];            // 원본 13행 = 식대 (같은 블록 중간 줄 서식)
    if (!gitaRow || !mealRow || gitaRow.children.length < 3 || mealRow.children.length < 3) return table;
    const row = mealRow.cloneNode(true);
    setCell(row.children[0], '- 숙박비');
    if (row.children[1]) row.children[1].innerHTML = '<span class="dn n" data-k="sukbak"></span>';
    if (row.children[2]) row.children[2].innerHTML = '<span class="dn" data-k="note15"></span>';
    if (gitaRow.children[2]) gitaRow.children[2].innerHTML = '<span class="dn" data-k="note16"></span>';
    gitaRow.parentNode.insertBefore(row, gitaRow);
    // 안내 문구도 4분류에 맞춘다(원본 양식 파일은 그대로 둔다)
    Array.prototype.forEach.call(table.querySelectorAll('tbody > tr'), tr => {
      const c = tr.children[0];
      if (c && c.textContent.indexOf('※ 증빙 영수증은') >= 0) {
        c.textContent = '※ 증빙 영수증은 식대, 유류대, 숙박비, 기타 항목별로 구분하여 첨부';
      }
    });
    table.setAttribute('data-lodging', '1');
    return table;
  }

  function fillHtml(form) {
    const v = values(form);
    const table = ensureLodgingRow(templateTable());
    table.querySelectorAll('[data-k]').forEach(el => {
      const k = el.getAttribute('data-k');
      el.textContent = v[k] != null ? v[k] : '';
    });
    /* 영수증 번호를 자동으로 넣지 않는다 — 비고는 사용자가 적은 글만 */
    const box = document.createElement('div');
    box.appendChild(table);
    decorateStamps(table, form);
    prepareGuideRows(box);
    prepareHairlines(box, 1);
    return box.innerHTML;
  }

  /* ---- v2.2.4: 작성자 `(인)` 복원 + 도장 두 곳 자동 날인 ----
     도장은 설정 → 내 도장에서 올린 투명 PNG(form.stamp)를 쓴다. 크기를 글자 크기(em) 기준으로
     잡아 두어 375px 축소 미리보기·A4 인쇄·PDF 어디서나 같은 비율로 겹친다.
     ① 작성자 칸의 `이름 (인)` 위  ② 왼쪽 결재란 `작성부서 → 담당` 값 칸 안 */
  const STAMP_AUTHOR_BOX_EM = 1.85;   // 작성자 칸 상자(1.85글자 높이)에 비율을 지켜 맞춘다
  const STAMP_DUTY_BOX_EM = 3;        // 담당 칸 상자(3글자 ≈ 44px)
  const STAMP_OPACITY = 0.92;         // 종이에 찍힌 느낌(원본 종이·글자가 비쳐 보이게)

  /** form 에서 지금 찍을 도장(없거나 '도장 찍기'가 꺼져 있으면 null) */
  function stampOf(form) {
    if (!form || form.stampOn === false) return null;
    const src = String(form.stamp || '');
    if (!/^data:image\//.test(src)) return null;
    const w = Number(form.stampW) || 0, h = Number(form.stampH) || 0;
    return { src: src, ratio: (w > 0 && h > 0) ? w / h : 1 };
  }

  /** 정사각 상자 안에 도장 비율을 지켜 맞춘 크기(em) */
  function stampBoxEm(info, boxEm) {
    const r = info.ratio > 0 ? info.ratio : 1;
    return (r >= 1) ? { w: boxEm, h: boxEm / r } : { w: boxEm * r, h: boxEm };
  }

  function em(n) { return (Math.round(n * 1000) / 1000) + 'em'; }

  /** 상자 가운데에 겹치는 도장 <img> (위치·크기를 모두 인라인 스타일로 — 미리보기·인쇄·PDF 공통) */
  function stampImgHtml(info, boxEm) {
    const s = stampBoxEm(info, boxEm);
    return '<img class="ce-stamp" src="' + info.src + '" alt="" aria-hidden="true" style="'
      + 'position:absolute;left:50%;top:50%;width:' + em(s.w) + ';height:' + em(s.h)
      + ';margin-left:' + em(-s.w / 2) + ';margin-top:' + em(-s.h / 2)
      + ';opacity:' + STAMP_OPACITY + ';pointer-events:none;-webkit-user-select:none;user-select:none">';
  }

  /** 작성자 칸: `이주성 (인)` — 도장이 있으면 (인) 글자 위에 겹친다. 이름이 비면 `(인)` 만 남기지 않는다. */
  function authorCellHtml(form) {
    const name = String((form && form.author) || '').trim();
    if (!name) return '';
    const info = stampOf(form);
    const mark = info
      ? '<span class="ce-stamp-mark" style="position:relative;display:inline-block">(인)' + stampImgHtml(info, STAMP_AUTHOR_BOX_EM) + '</span>'
      : '(인)';
    return escapeHtml(name) + ' ' + mark;
  }

  /** 왼쪽 결재란의 `작성부서 → 담당` 값 칸 — '담당' 이름줄 바로 다음 줄의 첫 칸 */
  function dutyCell(table) {
    if (!table) return null;
    const trs = table.querySelectorAll('tbody > tr');
    for (let i = 0; i < trs.length - 1; i++) {
      const tr = trs[i];
      if (tr.children.length < 4) continue;
      if ((tr.children[0].textContent || '').trim() !== '담당') continue;
      const next = trs[i + 1];
      return next && next.children[0] ? next.children[0] : null;
    }
    return null;
  }

  /** 표 한 장에 작성자 (인)과 도장 두 곳을 넣는다 */
  function decorateStamps(table, form) {
    if (!table) return table;
    const authorEl = table.querySelector('[data-k="author"]');
    if (authorEl) authorEl.innerHTML = authorCellHtml(form);
    const info = stampOf(form);
    if (!info) return table;
    const cell = dutyCell(table);
    if (cell) {
      cell.style.position = 'relative';
      cell.insertAdjacentHTML('beforeend', stampImgHtml(info, STAMP_DUTY_BOX_EM));
    }
    return table;
  }

  /* ---- 비고 칸(I12:K12·I13:K13·I14:K14·I15:K15)이 칸 밖으로 넘치지 않게 ----
     원본 서식은 비고 칸이 white-space:nowrap 이라 긴 문구가 옆 칸·표 밖으로 흘러나간다.
     칸 안에서만 줄바꿈하고, 어떤 경우에도 셀 경계를 넘지 않도록 overflow도 함께 잠근다. */
  const NOTE_KEYS = ['note12', 'note13', 'note14', 'note15', 'note16'];

  function wrapNoteCell(td) {
    if (!td) return;
    td.classList.add('note-cell');
    td.style.whiteSpace = 'normal';
    td.style.wordBreak = 'keep-all';
    td.style.overflowWrap = 'anywhere';
    td.style.overflow = 'hidden';
    td.style.verticalAlign = 'middle';
    Array.prototype.forEach.call(td.querySelectorAll('.dn'), sp => {
      sp.style.display = 'block';
      sp.style.minWidth = '0';
      sp.style.whiteSpace = 'normal';
      sp.style.wordBreak = 'keep-all';
      sp.style.overflowWrap = 'anywhere';
    });
  }

  /* ---- v2.1.5: ※ 안내 행이 내역 칸 밖(금액 칸)으로 넘어가지 않게 ----
     원본 양식의 17행은 A17:K17 한 칸(내역+금액+비고)으로 병합돼 있어, 긴 안내 문구가
     내역 칸 오른쪽 세로선을 넘어 금액 칸 위로 그려진다. 다른 안내 행(16·18·19행)과 같은
     3칸(내역 444 · 금액 115 · 비고 191)으로 나눠, 문구가 내역 칸 안에서만 줄바꿈되게 한다. */
  function wrapGuideCell(td) {
    if (!td) return;
    td.classList.add('guide-cell');
    td.style.whiteSpace = 'normal';
    td.style.wordBreak = 'keep-all';
    td.style.overflowWrap = 'anywhere';
    td.style.overflow = 'hidden';
    td.style.verticalAlign = 'middle';
  }

  function splitGuideRow(tr, proto) {
    if (!tr || !proto || tr.children.length !== 1 || proto.children.length < 3) return tr;
    const cell = tr.children[0];
    if (!cell || cell.colSpan < 2) return tr;
    const text = (cell.textContent || '').trim();
    const cells = Array.prototype.map.call(proto.children, c => c.cloneNode(true));
    cells.forEach(c => { c.innerHTML = ''; c.removeAttribute('data-k'); });
    tr.innerHTML = '';
    cells.forEach(c => tr.appendChild(c));
    // 표 오른쪽 바깥 테두리(2px)는 마지막 칸이 이어받는다
    if (cells[2]) cells[2].style.borderRight = '2px solid #000';
    if (cells[0]) cells[0].textContent = text;
    return tr;
  }

  /** 렌더된 표의 ※ 안내 행을 다른 행과 같은 3칸으로 나누고 칸 안 줄바꿈 서식을 건다 */
  function prepareGuideRows(root) {
    if (!root || !root.querySelectorAll) return root;
    Array.prototype.forEach.call(root.querySelectorAll('table'), table => {
      const trs = table.querySelectorAll('tbody > tr');
      Array.prototype.forEach.call(trs, (tr, i) => {
        const first = tr.children[0];
        if (!first) return;
        const text = (first.textContent || '').trim();
        if (text.charAt(0) !== '※') return;
        if (tr.children.length === 1) {
          let proto = null;
          for (let k = i - 1; k >= 0; k--) {
            if (trs[k].children.length >= 3) { proto = trs[k]; break; }
          }
          splitGuideRow(tr, proto);
        }
        wrapGuideCell(tr.children[0]);
      });
    });
    return root;
  }

  /* ---- v2.1.5: 표 안쪽 hair 테두리(0.6px)가 축소 화면에서 사라지지 않게 ----
     미리보기는 750px 폭 표를 화면 폭(아이폰 375px)에 맞춰 scale(0.5)로 줄인다.
     0.6px 테두리는 0.3px로 줄어 iOS에서 아예 그려지지 않으므로, hair 테두리 칸을
     표시해 두고 배율에 따라 1px(원본 크기·인쇄) 또는 2px(축소 미리보기)로 다시 그린다. */
  const HAIR_SIDES = ['Top', 'Right', 'Bottom', 'Left'];
  const HAIR_COLOR = '#6b7280';
  const HAIR_SCALE_LIMIT = 0.8;

  function pxOf(v) {
    const m = /^\s*([\d.]+)px/.exec(v || '');
    return m ? parseFloat(m[1]) : null;
  }

  function paintHair(cell, scale) {
    const sides = (cell.getAttribute('data-hair') || '').split(',');
    if (!sides.length || !sides[0]) return;
    const w = (scale != null && scale < HAIR_SCALE_LIMIT) ? 2 : 1;
    sides.forEach(side => { cell.style['border' + side] = w + 'px solid ' + HAIR_COLOR; });
  }

  /** 1px 미만 테두리(hair)에 표시를 달고, 주어진 배율에 맞는 두께로 다시 그린다 */
  function prepareHairlines(root, scale) {
    if (!root || !root.querySelectorAll) return root;
    Array.prototype.forEach.call(root.querySelectorAll('table td, table th'), cell => {
      if (!cell.getAttribute('data-hair')) {
        const sides = HAIR_SIDES.filter(side => {
          const w = pxOf(cell.style['border' + side + 'Width']);
          return w != null && w > 0 && w < 1;
        });
        if (!sides.length) return;
        cell.setAttribute('data-hair', sides.join(','));
      }
      paintHair(cell, scale);
    });
    return root;
  }

  /** 렌더된 미리보기·인쇄 문서의 비고 칸·※ 안내 행·hair 테두리를 정리한다 */
  function prepareNotes(root) {
    if (!root) return root;
    NOTE_KEYS.forEach(key => {
      (root.querySelectorAll ? root.querySelectorAll('[data-k="' + key + '"]') : [])
        .forEach(sp => wrapNoteCell(sp.closest('td')));
    });
    prepareGuideRows(root);
    prepareHairlines(root, 1);
    return root;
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
    const table = ensureLodgingRow(templateTable());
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
    const r21 = trs[21];   // v2.1.3: 숙박비 줄이 늘어 합계는 22행
    if (r21) {
      setCell(r21.children[0], pageCount > 1 ? '소   계' : '합   계');
      setCell(r21.children[1], fmt(subtotal));
      setCell(r21.children[2], pageCount > 1 ? `${pageIndex + 1}/${pageCount}쪽 · 전체 합계 ${fmt(grandTotal)}원` : '');
    }
    // 비고·분류 칸도 칸 밖으로 넘치지 않게 한다(세부 모드는 3번째 칸이 비고 자리)
    trs.forEach((tr, i) => { if (i >= 11 && tr.children[2]) wrapNoteCell(tr.children[2]); });
    const box = document.createElement('div');
    box.appendChild(table);
    decorateStamps(table, form);
    prepareGuideRows(box);
    prepareHairlines(box, 1);
    return box.innerHTML;
  }

  const CHECK_PER_PAGE = 30;   // 영수증 정리표 한 쪽에 들어가는 줄 수(100건이면 4쪽)

  function checklistTableHtml(form, lines, opts) {
    opts = opts || {};
    const pageTotal = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
    /* v2.1.9: '전체 합계 (N건)' 의 N 은 이 쪽 줄 수가 아니라 영수증 전체 건수 */
    const totalCount = opts.totalCount != null ? Number(opts.totalCount) : lines.length;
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
      <td colspan="4" style="${td};padding:4px;font-size:11.5px;font-weight:700;text-align:right">전체 합계 (${totalCount}건)</td>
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
      totalCount: lines.length,
      grandTotal: i === pages.length - 1 ? grand : null
    }));
  }

  /** 인쇄/미리보기 쪽 목록 (HTML 문자열 배열) */
  function pagesHtml(form) {
    /* v2.3.0: CS수당 신청서는 자기 양식(js/csprint.js)으로 쪽을 만든다 */
    if (form && form.kind === 'cs' && window.CECSr) return window.CECSr.pagesHtml(form);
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
    prepareNotes(container);
    fit(container);
  }

  function fit(container) {
    const tables = container.querySelectorAll('table');
    if (!tables.length) return;
    const avail = container.parentElement ? container.parentElement.clientWidth - 18 : 0;
    let total = 0;
    tables.forEach(table => {
      table.style.transform = 'none';
      prepareHairlines(table, 1);
      const natural = table.offsetWidth || 750;
      const scale = avail > 0 ? Math.min(1, avail / natural) : 1;
      prepareHairlines(table, scale);   // 축소 배율에서도 가로줄이 보이도록 두께 보정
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
    prepareNotes(area);
    // 인쇄 레이아웃이 반영될 시간을 준 뒤 인쇄 대화상자를 연다
    requestAnimationFrame(() => {
      setTimeout(() => {
        try { window.print(); } catch (e) { console.warn(e); }
      }, 60);
    });
  }

  /* ---- v2.1.8: 인쇄용 페이지에 데이터 넘기기 ----
     URL query string 은 서버(GitHub Pages)로 그대로 전송되어 길면 414 URI Too Long 이 난다.
     #hash 는 서버로 전송되지 않으므로 여기에 UTF-8 base64url 로 싣고,
     저장할 수 있으면 localStorage 에도 함께 넣어(#k=키) 아주 긴 경우의 대비책으로 쓴다. */
  const PRINT_STORE_PREFIX = 'ce_print_';
  const PRINT_HASH_MAX = 60000;   // hash 에 직접 싣는 base64url 최대 길이(넘으면 localStorage 키만)
  const PRINT_STORE_KEEP = 4;     // localStorage 에 남겨 둘 최근 인쇄 데이터 수
  const PRINT_STORE_TTL = 24 * 60 * 60 * 1000;   // v2.1.9: 임시 인쇄 데이터 만료(24시간)
  let printSeq = 0;
  let lastStoreStatus = { stored: false, reason: '' };

  function b64UrlEncodeJson(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    let bin = '';
    const STEP = 0x8000;
    for (let i = 0; i < bytes.length; i += STEP) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64UrlDecodeJson(str) {
    let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  /* ---- v2.1.9: 임시 인쇄 데이터(ce_print_*) 정리 규칙 ----
     키 모양: ce_print_<저장시각 base36>_<순번><난수>. 키에 저장 시각이 들어 있어 본문을 파싱하지 않아도 된다.
     · 24시간이 지났거나 시각을 읽을 수 없는 키는 지운다(만료).
     · 최근 PRINT_STORE_KEEP 건만 남기고 오래된 것부터 지운다. */
  function printKeyTime(key) {
    const rest = String(key || '').slice(PRINT_STORE_PREFIX.length);
    const head = rest.split('_')[0] || '';
    if (!/^[0-9a-z]+$/i.test(head)) return 0;
    const t = parseInt(head, 36);
    return (t > 1500000000000 && t < 4102444800000) ? t : 0;   // 2017~2100년 사이 값만 시각으로 인정
  }

  function prunePrintStore(keepKey, opts) {
    opts = opts || {};
    const max = opts.max != null ? Math.max(0, Number(opts.max) || 0) : PRINT_STORE_KEEP;
    const ttl = opts.ttl != null ? Number(opts.ttl) : PRINT_STORE_TTL;
    const now = Date.now();
    try {
      /* localStorage 는 지우는 도중 index 가 밀리므로, 먼저 키 목록을 모두 읽고 나서 지운다 */
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf(PRINT_STORE_PREFIX) === 0 && k !== keepKey) keys.push(k);
      }
      const fresh = [];
      keys.forEach(k => {
        const t = printKeyTime(k);
        if (!t || now - t > ttl) {
          try { localStorage.removeItem(k); } catch (e) { /* noop */ }
          return;
        }
        fresh.push({ key: k, t: t });
      });
      fresh.sort((a, b) => (a.t - b.t) || (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));
      const room = Math.max(0, max - (keepKey ? 1 : 0));
      while (fresh.length > room) {
        const old = fresh.shift();
        try { localStorage.removeItem(old.key); } catch (e) { /* noop */ }
      }
    } catch (e) { /* noop */ }
  }

  /** print.html 로드 직후·앱 시작 시 부르는 정리. keepKey 는 남길 키, removeKey 는 바로 지울 키 */
  function cleanupPrintStore(opts) {
    opts = opts || {};
    try {
      if (opts.removeKey) {
        const rk = String(opts.removeKey);
        if (rk.indexOf(PRINT_STORE_PREFIX) === 0) { try { localStorage.removeItem(rk); } catch (e) { /* noop */ } }
      }
      prunePrintStore(opts.keepKey || '', opts);
    } catch (e) { /* noop */ }
  }

  function storePrintForm(form) {
    lastStoreStatus = { stored: false, reason: '' };
    try {
      const key = PRINT_STORE_PREFIX + Date.now().toString(36) + '_' + (printSeq++).toString(36) + Math.random().toString(36).slice(2, 4);
      const body = JSON.stringify(form);
      try {
        prunePrintStore('');
        localStorage.setItem(key, body);
      } catch (e1) {
        // 저장 공간 부족(QuotaExceededError) 등: 지난 임시 데이터를 모두 비우고 한 번 더 시도한다
        try { prunePrintStore('', { max: 0 }); } catch (e2) { /* noop */ }
        localStorage.setItem(key, body);
      }
      prunePrintStore(key);
      lastStoreStatus = { stored: true, reason: '' };
      return key;
    } catch (e) {
      lastStoreStatus = { stored: false, reason: (e && e.name) || 'error' };
      return '';
    }
  }

  /** print.html 주소 — 데이터는 #hash(서버로 전송되지 않음)와 localStorage 에만 담는다 */
  function makePrintUrl(form) {
    const token = b64UrlEncodeJson(form);
    const key = storePrintForm(form);
    const parts = [];
    if (token.length <= PRINT_HASH_MAX) parts.push('d=' + token);
    if (key) parts.push('k=' + encodeURIComponent(key));
    if (!parts.length) parts.push('d=' + token);   // localStorage 도 못 쓰는 환경이면 hash 에라도
    return './print.html#' + parts.join('&');
  }

  /** print.html 이 주소·저장소에서 폼 데이터를 읽는다(#hash → #k localStorage → 예전 ?d=) */
  function readPrintForm() {
    let form = null, source = '';
    let storeKey = '';
    try {
      const h = new URLSearchParams(String(location.hash || '').replace(/^#/, ''));
      const d = h.get('d');
      if (d) {
        try { form = b64UrlDecodeJson(d); source = 'hash'; } catch (e) { form = null; }
      }
      const k = h.get('k') || '';
      if (k && k.indexOf(PRINT_STORE_PREFIX) === 0) storeKey = k;
      if (!form && storeKey) {
        try {
          const raw = localStorage.getItem(storeKey);
          if (raw) { form = JSON.parse(raw); source = 'store'; }
        } catch (e) { form = null; }
      }
      if (!form) {
        // v2.1.7 이전에 만들어진 ?d= 주소도 계속 열린다
        const raw = new URLSearchParams(location.search).get('d') || '';
        if (raw) {
          try { form = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(raw))))); source = 'query'; } catch (e) { form = null; }
        }
      }
    } catch (e) { form = null; }
    return { form: form, source: source, storeKey: storeKey };
  }

  window.CEPrint = { render, fillHtml, pagesHtml, pagesBlockHtml, print, fit, prepareNotes, prepareGuideRows, prepareHairlines, values, decorateStamps, stampOf, authorCellHtml, makePrintUrl, readPrintForm, cleanupPrintStore, printKeyTime, b64UrlEncodeJson, b64UrlDecodeJson, PRINT_STORE_PREFIX, PRINT_STORE_KEEP, PRINT_STORE_TTL, PER_PAGE, CHECK_PER_PAGE, get lastStoreStatus() { return lastStoreStatus; }, get last() { return lastForm; } };
})();
