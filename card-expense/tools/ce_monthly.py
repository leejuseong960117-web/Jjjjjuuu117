#!/usr/bin/env python3
"""CardExpense v2.1 · 매월 1일 전월 정산 준비 (예약 작업이 호출하는 진입점)

하는 일
  1) 전월 지출을 읽어 검수(inspect) — 중복 후보·이상 내역 확인
  2) 이상이 없으면 원본 양식(Ver.20210319) 엑셀 + A4 PDF 생성 → 드라이브 보관 → 대장 기록 → 재다운로드 해시 검증
  3) 이상이 있으면 아무것도 보관하지 않고 목록만 돌려준다(사용자가 확인한 뒤 확정)

사용
  CE_EMAIL=... CE_PASSWORD=... python3 ce_monthly.py --month 2026-11
  ... --dry-run            검수만
  ... --drive-root CardExpense --drive-parent <folderId>

출력: 한 덩어리 JSON (예약 작업 보고용)
  {"status": "ok" | "needs_review" | "verify_failed" | "empty", ...}
"""
import argparse
import datetime as dt
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import ce_archive as ce  # noqa: E402


def prev_month(today=None):
    d = today or dt.date.today()
    first = d.replace(day=1)
    last_prev = first - dt.timedelta(days=1)
    return last_prev.strftime('%Y-%m')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--month', default=None, help='YYYY-MM (기본: 지난달)')
    ap.add_argument('--out', default=None)
    ap.add_argument('--drive-root', default='CardExpense')
    ap.add_argument('--drive-parent', default=None)
    ap.add_argument('--dry-run', action='store_true')
    m = ap.parse_args()
    month = m.month or prev_month()

    token, uid = ce.login()
    rows, settings = ce.fetch_month(token, month)
    rep = ce.inspect(rows)
    summary = {
        'month': month,
        'count': rep['count'],
        'count_billable': rep['count_billable'],
        'totals': rep['totals'],
        'duplicates': len(rep['duplicates']),
        'issues': len(rep['issues']),
        'photos': rep['photos'],
    }
    if not rows:
        print(json.dumps({'status': 'empty', **summary, 'message': '해당 월 지출이 없습니다.'}, ensure_ascii=False))
        return 0
    if m.dry_run:
        print(json.dumps({'status': 'inspect_only', **summary,
                          'duplicate_list': rep['duplicates'], 'issue_list': rep['issues']}, ensure_ascii=False, indent=1))
        return 0
    if rep['duplicates'] or rep['issues']:
        print(json.dumps({'status': 'needs_review', **summary,
                          'duplicate_list': rep['duplicates'], 'issue_list': rep['issues'],
                          'message': '이상 내역이 있어 보관하지 않았습니다. 확인 후 확정해 주세요.'}, ensure_ascii=False, indent=1))
        return 0

    # 보관(엑셀·PDF·사진 업로드 + 재다운로드 해시 검증 + 대장 기록)
    outdir = m.out or os.path.join('work', 'out', 'monthly', month)
    args = argparse.Namespace(month=month, out=outdir, author=None, dept=None,
                              drive_root=m.drive_root, drive_parent=m.drive_parent)
    ce.cmd_archive(args)
    # cmd_archive는 표준출력으로 상세 JSON을 낸다 → 마지막 JSON 줄을 요약에 담는다
    print(json.dumps({'status': 'ok', **summary, 'out': outdir,
                      'message': '전월 정산 엑셀·PDF·사진을 드라이브에 보관하고 대장을 기록했습니다.'}, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
