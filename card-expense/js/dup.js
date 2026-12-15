/* 영수증 중복 후보 판정 — 날짜·금액·상호·승인번호·이미지 해시를 함께 본다.
   · 금액이 다르면 후보가 아니다(같은 금액의 별도 결제는 후보가 될 수 있음 → 사용자가 확인 후 등록).
   · 단건 등록 ↔ 저장된 지출, 단건 ↔ 일괄 대기 큐, 일괄 항목 ↔ 저장된 지출, 일괄 항목끼리 모두 비교한다.
   · 자동으로 막지 않고 '후보'만 알려 준다. */
(function () {
  'use strict';

  const T = {
    minScore: 62,        // 이 점수 이상이면 후보
    photoSame: 7,        // 해시 거리 ≤ 7 → 같은 사진
    photoNear: 11        // 해시 거리 ≤ 11 → 비슷한 사진
  };

  function keyOf(s) {
    if (window.CELearn && window.CELearn.keyOf) return window.CELearn.keyOf(s);
    return String(s == null ? '' : s).toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
  }
  function sim(a, b) {
    if (window.CELearn && window.CELearn.sim) return window.CELearn.sim(a, b);
    return keyOf(a) === keyOf(b) ? 1 : 0;
  }
  function digits(v) { return String(v == null ? '' : v).replace(/\D/g, ''); }
  function approvalOf(r) {
    if (!r) return '';
    const d = digits(r.approvalNo || (r.fields && r.fields.approvalNo && r.fields.approvalNo.value) ||
      (r.ocrFields && r.ocrFields.approvalNo && r.ocrFields.approvalNo.value) || '');
    return d.length >= 6 ? d : '';
  }

  /** 점수 계산. 후보가 아니면 null */
  function score(a, b) {
    if (!a || !b) return null;
    const amount = Number(a.amount) || 0;
    if (!amount || amount !== (Number(b.amount) || 0)) return null;

    let s = 40;
    const reasons = ['같은 금액'];

    if (a.date && b.date && a.date === b.date) { s += 25; reasons.push('같은 날짜'); }

    const vs = a.vendor && b.vendor ? sim(a.vendor, b.vendor) : 0;
    if (vs >= 0.995) { s += 20; reasons.push('같은 상호'); }
    else if (vs >= 0.8) { s += 12; reasons.push('비슷한 상호'); }

    const apA = approvalOf(a), apB = approvalOf(b);
    if (apA && apB && apA === apB) { s += 38; reasons.push('승인번호 일치'); }

    let dist = null;
    if (a.hash && b.hash && String(a.hash).length === String(b.hash).length) {
      try { dist = window.CEOcr && window.CEOcr.hashDistance ? window.CEOcr.hashDistance(a.hash, b.hash) : null; }
      catch (e) { dist = null; }
    }
    if (dist != null) {
      if (dist <= T.photoSame) { s += 40; reasons.push('같은 사진'); }
      else if (dist <= T.photoNear) { s += 22; reasons.push('비슷한 사진'); }
      else if (dist <= 14) { s += 8; }
    }

    // 같은 금액만 같고 날짜·상호·사진이 모두 다르면 후보로 보지 않는다
    const evidence = (a.date === b.date ? 1 : 0) + (vs >= 0.8 ? 1 : 0) + (dist != null && dist <= T.photoNear ? 1 : 0) + (apA && apB && apA === apB ? 1 : 0);
    if (s < T.minScore || evidence === 0) return null;
    return { score: Math.min(100, s), reasons: reasons, hashDistance: dist, level: s >= 95 ? 'strong' : (s >= 78 ? 'likely' : 'check') };
  }

  /** 큐 항목(일괄 등록 대기)을 비교용 레코드로 바꾼다 */
  function fromQueueItem(it) {
    const f = it.f || it.fields || {};
    return {
      id: 'queue:' + (it.id || ''),
      date: (it.f && it.f.date) || (it.fields && it.fields.date && it.fields.date.value) || '',
      vendor: (it.f && it.f.vendor) || (it.fields && it.fields.vendor && it.fields.vendor.value) || '',
      amount: Number((it.f && it.f.amount) || 0),
      approvalNo: approvalOf(it),
      hash: it.hash || '',
      status: 'queued',
      inQueue: true,
      queueItem: it
    };
  }

  /**
   * 후보 찾기
   * @param rec  {amount, date, vendor, approvalNo, hash, id}
   * @param opts {excludeId, includeQueue, queue, limit}
   * @returns [{row, score, reasons, level, inQueue, inBatch}]
   */
  async function findCandidates(rec, opts) {
    opts = opts || {};
    if (!rec || !(Number(rec.amount) > 0)) return [];
    const out = [];
    let rows = [];
    try { rows = await window.CEStore.allReceipts(); } catch (e) { rows = []; }
    for (const row of rows) {
      if (row.status === 'draft') continue;
      if (opts.excludeId && row.id === opts.excludeId) continue;
      if (rec.id && row.id === rec.id) continue;
      const r = score(rec, row);
      if (r) out.push({ row: row, score: r.score, reasons: r.reasons, level: r.level, hashDistance: r.hashDistance });
    }
    if (opts.includeQueue !== false) {
      let q = opts.queue;
      if (!q) { try { q = await window.CEStore.qAll(); } catch (e) { q = []; } }
      for (const it of q || []) {
        const pseudo = fromQueueItem(it);
        if (opts.excludeQueueId && it.id === opts.excludeQueueId) continue;
        if (opts.excludeIds && opts.excludeIds.indexOf(it.id) >= 0) continue;
        const r = score(rec, pseudo);
        if (r) out.push({ row: pseudo, score: r.score, reasons: r.reasons, level: r.level, hashDistance: r.hashDistance, inQueue: true });
      }
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, opts.limit || 3);
  }

  /** 일괄 항목끼리(같은 배치 안) 비교 */
  function findInBatch(rec, items, selfId) {
    const out = [];
    (items || []).forEach(it => {
      if (!it || it.id === selfId || it.status === 'saved') return;
      const pseudo = fromQueueItem(it);
      const r = score(rec, pseudo);
      if (r) out.push({ row: pseudo, score: r.score, reasons: r.reasons, level: r.level, inBatch: true, inQueue: true });
    });
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  function summary(cand) {
    if (!cand || !cand.row) return '';
    const row = cand.row;
    const where = cand.inBatch ? '이번 일괄 등록' : (cand.inQueue ? '일괄 등록 대기' : '저장된 지출');
    const d = window.CE && row.date ? window.CE.dateShort(row.date) : '';
    const amt = window.CE ? window.CE.won(row.amount || 0) : String(row.amount || '');
    return `${d} · ${row.vendor || '지출'} · ${amt} · ${where}`;
  }

  window.CEDup = { T, score, findCandidates, findInBatch, fromQueueItem, summary, approvalOf };
})();
