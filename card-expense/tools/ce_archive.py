#!/usr/bin/env python3
"""CardExpense v2.0 · 피클(파이썬) 쪽 정산 자동화 도구

앱이 Supabase에 동기화해 둔 지출을 '읽어서' 검수 → 회사 원본 양식(Ver.20210319) 엑셀 → PDF
→ Google Drive 보관(월별 폴더 + manifest + SHA-256) → 아카이빙 대장 기록 → (조건 충족 시에만) 사진 정리 큐.

원칙
  · 서비스 롤 키를 쓰지 않는다. 사용자 계정(이메일/비밀번호)으로 로그인해 RLS 범위 안에서만 읽고 쓴다.
  · 비밀번호는 환경변수로만 받는다(볼트의 이름 있는 비밀값).
  · 삭제는 기본이 '예행(dry-run)'이고, 아카이빙 검증을 통과한 달만 큐에 넣는다(30일 유예).

사용 예
  CE_EMAIL='me@example.com' python3 ce_archive.py inspect --month 2026-12
  CE_EMAIL=... python3 ce_archive.py build  --month 2026-12 --out work/out
  CE_EMAIL=... python3 ce_archive.py archive --month 2026-12 --drive-root CardExpense --drive-parent <folderId>
  CE_EMAIL=... python3 ce_archive.py prune  --month 2026-09 --dry-run
"""
import argparse, datetime as dt, hashlib, json, os, re, subprocess, sys, time, urllib.request, urllib.error, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
SUPABASE_URL = os.environ.get('CE_SUPABASE_URL', 'https://ngjxhautfkkqnnxuvgna.supabase.co')
SUPABASE_KEY = os.environ.get('CE_SUPABASE_KEY', 'sb_publishable_1D880nBkjdgdlwMRu6wKRA_5Qzr6Af8')
TEMPLATE = os.path.join(REPO, 'js', 'template.xlsx')
BUCKET = 'receipt-images'

# ---------------------------------------------------------------- HTTP
def _req(method, path, body=None, token=None, headers=None, raw=None):
    h = {'apikey': SUPABASE_KEY}
    data = None
    if raw is not None:
        data = raw
        h.update(headers or {})
    elif body is not None:
        data = json.dumps(body).encode()
        h['Content-Type'] = 'application/json'
        h.update(headers or {})
    elif headers:
        h.update(headers)
    if token:
        h['Authorization'] = 'Bearer ' + token
    r = urllib.request.Request(SUPABASE_URL + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=40) as res:
            b = res.read()
            ct = res.headers.get('Content-Type', '')
            return res.status, (json.loads(b) if b and 'json' in ct else b)
    except urllib.error.HTTPError as e:
        b = e.read()
        try:
            return e.code, json.loads(b)
        except Exception:
            return e.code, b.decode('utf-8', 'replace')

def login():
    email = os.environ.get('CE_EMAIL')
    pw = os.environ.get('CE_PASSWORD')
    if not email or not pw:
        sys.exit('CE_EMAIL / CE_PASSWORD 환경변수가 필요합니다(볼트의 이름 있는 비밀값).')
    st, b = _req('POST', '/auth/v1/token?grant_type=password', {'email': email, 'password': pw})
    if st != 200:
        sys.exit('로그인 실패 %s: %s' % (st, b))
    return b['access_token'], b['user']['id']

# ---------------------------------------------------------------- 데이터
def fetch_month(token, ym):
    st, rows = _req('GET', '/rest/v1/receipts?select=*&month=eq.%s&deleted_at=is.null&order=date.asc,seq.asc' % ym, token=token)
    if st != 200:
        sys.exit('지출 조회 실패 %s: %s' % (st, rows))
    st2, sets = _req('GET', '/rest/v1/user_settings?select=settings_json', token=token)
    sjson = (sets[0]['settings_json'] if st2 == 200 and sets else {}) or {}
    out = []
    for r in rows:
        d = dict(r.get('data') or {})
        out.append({
            'id': r['id'], 'date': r['date'], 'month': r['month'], 'vendor': r['vendor'] or '',
            'amount': int(r['amount'] or 0), 'bucket': r['bucket'] or '기타', 'itemId': r['item_id'] or '',
            'status': r['status'], 'approvalNo': r.get('approval_no') or '',
            'memo': r.get('memo') or '', 'hash': r.get('hash') or '',
            'photos': r.get('photo_paths') or [], 'ocrConf': d.get('ocrConf') or 0,
            'payMethod': r.get('pay_method') or '', 'updatedAt': r.get('updated_at'),
            'deletedAt': r.get('deleted_at'),
        })
    return out, sjson

# ---------------------------------------------------------------- 검수(dup.js 규칙 이식)
def _key(s): return re.sub(r'[^0-9a-z가-힣]', '', str(s or '').lower())

def _lev(a, b):
    if a == b: return 0
    if not a: return len(b)
    if not b: return len(a)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (0 if ca == cb else 1)))
        prev = cur
    return prev[-1]

def sim(a, b):
    ka, kb = _key(a), _key(b)
    if not ka or not kb: return 0.0
    if ka == kb: return 1.0
    return max(0.0, 1.0 - _lev(ka, kb) / max(len(ka), len(kb)))

def _digits(v): return re.sub(r'\D', '', str(v or ''))

def approval_of(r):
    d = _digits(r.get('approvalNo') or '')
    return d if len(d) >= 6 else ''

def hash_distance(a, b, bits=64):
    if not a or not b or len(a) != len(b): return None
    try:
        x = int(a, 16) ^ int(b, 16)
    except ValueError:
        return None
    return sum(bin((x >> i) & 0xffffffff).count('1') for i in range(0, bits, 32))

def dup_score(a, b):
    amt_a, amt_b = a['amount'], b['amount']
    if not amt_a: return None
    same_amount = amt_b > 0 and amt_a == amt_b
    date_same = bool(a['date'] and b['date'] and a['date'] == b['date'])
    vs = sim(a['vendor'], b['vendor']) if a['vendor'] and b['vendor'] else 0
    ap_a, ap_b = approval_of(a), approval_of(b)
    ap_same = bool(ap_a and ap_b and ap_a == ap_b)
    dist = hash_distance(a['hash'], b['hash'])
    hash_same = dist is not None and dist <= 7
    hash_near = dist is not None and dist <= 11
    s, reasons = 0, []
    if same_amount: s += 40; reasons.append('같은 금액')
    if date_same: s += 25; reasons.append('같은 날짜')
    if vs >= 0.995: s += 20; reasons.append('같은 상호')
    elif vs >= 0.8: s += 12; reasons.append('비슷한 상호')
    if ap_same: s += 38; reasons.append('승인번호 일치')
    if dist is not None:
        if hash_same: s += 40; reasons.append('같은 사진')
        elif hash_near: s += 22; reasons.append('비슷한 사진')
        elif dist <= 14: s += 8
    if same_amount:
        evidence = (1 if date_same else 0) + (1 if vs >= 0.8 else 0) + (1 if hash_near else 0) + (1 if ap_same else 0)
        if s < 62 or evidence == 0: return None
        return {'score': min(100, s), 'reasons': reasons, 'amountDiffers': False,
                'level': 'strong' if s >= 95 else ('likely' if s >= 78 else 'check')}
    if not ap_same and not hash_same: return None
    aux = (1 if date_same else 0) + (1 if vs >= 0.8 else 0) + (1 if hash_near else 0)
    reasons.insert(0, '금액 다름 (저장 %s원 · 이번 %s원)' % (format(amt_b, ','), format(amt_a, ',')))
    return {'score': max(66, min(98, s + 26)), 'reasons': reasons, 'amountDiffers': True,
            'level': 'strong' if (ap_same and (date_same or hash_near)) or hash_same else ('likely' if aux else 'check')}

def inspect(rows):
    issues = []
    # 중복 후보
    dups = []
    for i in range(len(rows)):
        for j in range(i + 1, len(rows)):
            r = dup_score(rows[i], rows[j])
            if r:
                dups.append({'a': rows[i]['id'], 'b': rows[j]['id'],
                             'a_vendor': rows[i]['vendor'], 'b_vendor': rows[j]['vendor'],
                             'a_amount': rows[i]['amount'], 'b_amount': rows[j]['amount'],
                             'score': r['score'], 'level': r['level'], 'reasons': r['reasons']})
    for r in rows:
        if r['amount'] <= 0:
            issues.append({'id': r['id'], 'kind': '금액 0/음수', 'detail': r['vendor']})
        elif r['amount'] >= 1000000:
            issues.append({'id': r['id'], 'kind': '고액 확인 필요', 'detail': '%s원 %s' % (format(r['amount'], ','), r['vendor'])})
        if r['status'] == 'draft':
            issues.append({'id': r['id'], 'kind': '임시 저장 상태', 'detail': r['vendor']})
        if not r['vendor'].strip():
            issues.append({'id': r['id'], 'kind': '상호명 없음', 'detail': r['date']})
        if (r['payMethod'] or '법인카드') == '법인카드' and not approval_of(r):
            issues.append({'id': r['id'], 'kind': '승인번호 없음', 'detail': '%s %s' % (r['date'], r['vendor'])})
        if r['date'] and r['date'][:7] != r['month']:
            issues.append({'id': r['id'], 'kind': '월 불일치', 'detail': '%s vs %s' % (r['date'], r['month'])})
        if r['ocrConf'] and float(r['ocrConf']) < 0.5:
            issues.append({'id': r['id'], 'kind': 'OCR 신뢰도 낮음(%.0f%%)' % (float(r['ocrConf']) * 100), 'detail': r['vendor']})
    totals = {'식대': 0, '유류대': 0, '숙박비': 0, '기타': 0}
    for r in rows:
        if r['status'] == 'draft': continue
        totals[bucket_of(r)] += r['amount']
    totals['all'] = sum(totals.values())
    return {
        'month': rows[0]['month'] if rows else None,
        'count': len(rows), 'count_billable': sum(1 for r in rows if r['status'] != 'draft'),
        'totals': totals, 'duplicates': dups, 'issues': issues,
        'photos': sum(len(r['photos']) for r in rows),
    }

# ---------------------------------------------------------------- 엑셀(원본 양식 유지)
DETAIL_FIRST_ROW, DETAIL_LAST_ROW = 13, 20
PER_PAGE = DETAIL_LAST_ROW - DETAIL_FIRST_ROW + 1
ROW_STYLE = {'A': '39', 'G': '38', 'H': '38', 'I': '31', 'J': '31', 'K': '32'}
SUM_ROW = 22            # v2.1.3: 숙박비 줄이 늘어 합계는 22행
LODGE_INSERT_AT = 16    # 숙박비 줄을 끼울 자리

def bucket_of(r):
    """v2.1.3 4분류 — 예전에 '기타'로 저장된 숙박 기록(itemId=lodging)도 숙박비로 본다."""
    b = r.get('bucket') or '기타'
    if b and b != '기타': return b
    return '숙박비' if (r.get('itemId') or '') == 'lodging' else '기타'

def shift_rows_down(xml, start):
    nums = [int(n) for n in re.findall(r'<row\b[^>]*?\br="(\d+)"', xml)]
    last = max(nums) if nums else 0
    for n in range(last, start - 1, -1):
        xml = xml.replace('<row r="%d"' % n, '<row r="%d"' % (n + 1))
        xml = re.sub(r'r="([A-Z]+)%d"' % n, lambda m: 'r="%s%d"' % (m.group(1), n + 1), xml)
    return xml

def insert_lodging_row(xml):
    """원본 템플릿은 그대로 두고, 채울 때만 16행 아래를 한 줄 내려
    13 식대 / 14 유류대 / 15 숙박비 / 16 기타(잡자재 구입 등) 4줄로 만든다."""
    if '숙박비' in xml: return xml
    xml = shift_rows_down(xml, LODGE_INSERT_AT)
    xml = re.sub(r'<mergeCell ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/>',
                 lambda m: '<mergeCell ref="%s%d:%s%d"/>' % (
                     m.group(1), int(m.group(2)) + (1 if int(m.group(2)) >= LODGE_INSERT_AT else 0),
                     m.group(3), int(m.group(4)) + (1 if int(m.group(4)) >= LODGE_INSERT_AT else 0)), xml)
    xml = xml.replace('SUM(G12:H20)', 'SUM(G12:H21)')
    xml = re.sub(r'(<dimension ref="A1:K)(\d+)("\/>)', lambda m: '%s%d%s' % (m.group(1), int(m.group(2)) + 1, m.group(3)), xml)
    m15 = re.search(r'<row r="15"[\s\S]*?</row>', xml)
    if not m15: return xml
    row16 = m15.group(0).replace('<row r="15"', '<row r="16"')
    row16 = re.sub(r'r="([A-Z]+)15"', lambda m: 'r="%s16"' % m.group(1), row16)
    row16 = set_text(row16, 'A16', '- 기타(잡자재 구입 등)')
    xml = set_text(xml, 'A15', '- 숙박비')
    xml = set_text(xml, 'A17', '※ 증빙 영수증은 식대, 유류대, 숙박비, 기타 항목별로 구분하여 첨부')
    xml = xml.replace('<row r="17"', row16 + '<row r="17"', 1)
    xml = xml.replace('</mergeCells>', '<mergeCell ref="A16:F16"/><mergeCell ref="G16:H16"/><mergeCell ref="I16:K16"/></mergeCells>')
    n = len(re.findall(r'<mergeCell ', xml))
    return re.sub(r'<mergeCells count="\d+">', '<mergeCells count="%d">' % n, xml)

def esc(t):
    return (str(t if t is not None else '').replace('&', '&amp;').replace('<', '&lt;')
            .replace('>', '&gt;').replace('"', '&quot;'))

def _cell_attrs(xml, ref):
    m = re.search(r'<c r="' + ref + r'"([^>]*?)(?:/>|>)', xml)
    if not m: return None
    s = re.search(r'\bs="(\d+)"', m.group(1))
    return {'style': s.group(1) if s else None}

def _replace_cell(xml, ref, inner, attrs, typ=None):
    style = ' s="%s"' % attrs['style'] if attrs and attrs.get('style') else ''
    t = ' t="%s"' % typ if typ else ''
    node = ('<c r="%s"%s%s/>' % (ref, style, t)) if inner is None else ('<c r="%s"%s%s>%s</c>' % (ref, style, t, inner))
    pat = re.compile(r'<c r="' + ref + r'"[^>]*?(?:/>|>[\s\S]*?</c>)')
    if not pat.search(xml): raise RuntimeError('셀 없음: ' + ref)
    return pat.sub(lambda m: node, xml, count=1)

def set_text(xml, ref, text):
    a = _cell_attrs(xml, ref)
    if not a: return xml
    if text in (None, ''): return _replace_cell(xml, ref, None, a)
    return _replace_cell(xml, ref, '<is><t xml:space="preserve">%s</t></is>' % esc(text), a, 'inlineStr')

def set_number(xml, ref, val):
    a = _cell_attrs(xml, ref)
    if not a: return xml
    if val in (None, '') or (isinstance(val, str) and not val.strip()): return _replace_cell(xml, ref, None, a)
    return _replace_cell(xml, ref, '<v>%s</v>' % float(val), a)

def excel_serial(iso):
    y, m, d = [int(x) for x in iso.split('-')]
    return (dt.date(y, m, d) - dt.date(1899, 12, 30)).days

def set_date(xml, ref, iso):
    a = _cell_attrs(xml, ref)
    if not a: return xml
    if not iso: return _replace_cell(xml, ref, None, a)
    return _replace_cell(xml, ref, '<v>%d</v>' % excel_serial(iso), a)

def set_formula_value(xml, ref, value):
    a = _cell_attrs(xml, ref)
    m = re.search(r'<c r="' + ref + r'"[^>]*>([\s\S]*?)</c>', xml)
    inner = m.group(1) if m else ''
    f = re.search(r'<f[^>]*>([\s\S]*?)</f>', inner)
    formula = f.group(1) if f else 'SUM(G12:H20)'
    return _replace_cell(xml, ref, '<f>%s</f><v>%s</v>' % (formula, float(value or 0)), a)

def set_style(xml, ref, style):
    pat = re.compile(r'<c r="' + ref + r'"([^>]*?)(/?)>')
    return pat.sub(lambda m: '<c r="%s"%s s="%s"%s>' % (ref, re.sub(r'\s*s="\d+"', '', m.group(1)), style, m.group(2)), xml, count=1)

def split_note_row_merge(xml):
    # 17행 안내 문구 병합 → 세부 내역에서는 3칸으로 (v2.1.3: 숙박비 줄이 늘어 18행)
    # (세부 모드는 13~20행을 영수증 줄로 쓰므로 ※ 안내 문구는 이 파일의 엑셀에는 나오지 않는다.
    #  요약 양식의 ※ 안내 행 줄바꿈은 앱 쪽 js/xlsx.js 가 맡는다 — v2.1.5)
    if '<mergeCell ref="A18:K18"/>' not in xml: return xml
    xml = xml.replace('<mergeCell ref="A18:K18"/>', '<mergeCell ref="A18:F18"/><mergeCell ref="G18:H18"/><mergeCell ref="I18:K18"/>')
    n = len(re.findall(r'<mergeCell ', xml))
    return re.sub(r'<mergeCells count="\d+">', '<mergeCells count="%d">' % n, xml)

def fill_header(xml, form):
    y, m = [int(x) for x in form['ym'].split('-')]
    xml = set_text(xml, 'I1', form['author'])
    xml = set_date(xml, 'I2', form['writeDate'])
    xml = set_text(xml, 'I3', form['dept'])
    xml = set_text(xml, 'E9', form.get('approval', ''))
    xml = set_text(xml, 'I9', form.get('card4', ''))
    xml = set_text(xml, 'E10', form.get('invoiceDate', ''))
    xml = set_text(xml, 'I10', form.get('expenseDate', ''))
    xml = set_text(xml, 'A12', '%d년 %d월 정산' % (y, m))
    return xml

def fill_page(xml, form, lines, page_index, page_count, grand):
    xml = fill_header(xml, form)
    y, m = [int(x) for x in form['ym'].split('-')]
    xml = set_text(xml, 'A12', '%d년 %d월 정산%s' % (y, m, ' (계속)' if page_count > 1 and page_index > 0 else ''))
    xml = split_note_row_merge(xml)
    sub = 0
    for i in range(PER_PAGE):
        row = DETAIL_FIRST_ROW + i
        line = lines[i] if i < len(lines) else None
        for col, st in ROW_STYLE.items():
            xml = set_style(xml, col + str(row), st)
        if line:
            sub += line['amount']
            xml = set_text(xml, 'A%d' % row, '#%d  %s  %s' % (line['no'], line['date'][5:].replace('-', '/'), line['vendor']))
            xml = set_number(xml, 'G%d' % row, line['amount'])
            xml = set_text(xml, 'I%d' % row, line['bucket'])
        else:
            xml = set_text(xml, 'A%d' % row, '')
            xml = set_number(xml, 'G%d' % row, None)
            xml = set_text(xml, 'I%d' % row, '')
    xml = set_text(xml, 'A%d' % SUM_ROW, '합   계' if page_count == 1 else '소   계')
    xml = set_formula_value(xml, 'G%d' % SUM_ROW, sub)
    xml = set_text(xml, 'I%d' % SUM_ROW, '' if page_count == 1 else '%d/%d쪽 · 전체 합계 %s원' % (page_index + 1, page_count, format(grand, ',')))
    return xml

def clone_sheet_xml(xml):
    xml = re.sub(r'<pageSetup([^>]*?)\s+r:id="[^"]*"', r'<pageSetup\1', xml)
    return xml

def add_sheet_to_package(parts, name, xml, index):
    path = 'xl/worksheets/sheet%d.xml' % index
    parts['files'][path] = xml
    rels = parts['rels']
    rids = [int(m) for m in re.findall(r'<Relationship Id="rId(\d+)"', rels)]
    rid = 'rId%d' % ((max(rids) if rids else 0) + 1)
    rels = rels.replace('</Relationships>', '<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet%d.xml"/></Relationships>' % (rid, index))
    wb = parts['workbook']
    ids = [int(x) for x in re.findall(r'<sheet [^>]*sheetId="(\d+)"', wb)]
    sid = (max(ids) if ids else 0) + 1
    wb = wb.replace('</sheets>', '<sheet name="%s" sheetId="%d" r:id="%s"/></sheets>' % (esc(name), sid, rid))
    ct = parts['contentTypes']
    ct = ct.replace('</Types>', '<Override PartName="/%s" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>' % path)
    parts['rels'], parts['workbook'], parts['contentTypes'] = rels, wb, ct

def build_xlsx(form, outdir):
    os.makedirs(outdir, exist_ok=True)
    lines = form['lines']
    pages = [lines[i:i + PER_PAGE] for i in range(0, len(lines), PER_PAGE)] or [[]]
    grand = sum(l['amount'] for l in lines)
    zin = zipfile.ZipFile(TEMPLATE, 'r')
    base = insert_lodging_row(zin.read('xl/worksheets/sheet1.xml').decode('utf-8'))
    parts = {'files': {}, 'rels': None, 'workbook': None, 'contentTypes': None}
    parts['rels'] = zin.read('xl/_rels/workbook.xml.rels').decode('utf-8')
    parts['workbook'] = zin.read('xl/workbook.xml').decode('utf-8')
    parts['contentTypes'] = zin.read('[Content_Types].xml').decode('utf-8')
    for pi, page in enumerate(pages):
        xml = fill_page(base, form, page, pi, len(pages), grand)
        if pi == 0:
            parts['files']['xl/worksheets/sheet1.xml'] = xml
        else:
            add_sheet_to_package(parts, '일반지출(%d)' % pi, clone_sheet_xml(xml), pi + 1)
    out = os.path.join(outdir, '정산품의서_%s_%s.xlsx' % (form['ym'].replace('-', ''), form['author']))
    zout = zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED)
    for item in zin.infolist():
        data = parts['files'].get(item.filename) if item.filename in parts['files'] else zin.read(item.filename)
        if item.filename == 'xl/_rels/workbook.xml.rels': data = parts['rels'].encode('utf-8')
        if item.filename == 'xl/workbook.xml':
            s = parts['workbook']
            if 'fullCalcOnLoad="1"' not in s:
                s = re.sub(r'<calcPr([^>]*?)\s*/>', lambda m: '<calcPr%s fullCalcOnLoad="1"/>' % m.group(1), s)
            data = s.encode('utf-8')
        if item.filename == '[Content_Types].xml': data = parts['contentTypes'].encode('utf-8')
        if isinstance(data, str): data = data.encode('utf-8')
        zout.writestr(item, data)
    for path, xml in parts['files'].items():
        if path != 'xl/worksheets/sheet1.xml':
            zout.writestr(path, xml.encode('utf-8') if isinstance(xml, str) else xml)
    zout.close(); zin.close()
    return out, len(pages), grand

# ---------------------------------------------------------------- PDF(확인·보관용)
def _wrap_pdf(c, text, width, font, size):
    """PDF 안내 문구를 지면 폭에 맞춰 줄바꿈한다(v2.1.5 — 오른쪽 여백 밖으로 넘지 않게)."""
    lines, cur = [], ''
    for ch in str(text or ''):
        trial = cur + ch
        if cur and c.stringWidth(trial, font, size) > width:
            lines.append(cur)
            cur = ch
        else:
            cur = trial
    if cur:
        lines.append(cur)
    return lines or ['']


def build_pdf(form, outdir):
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
    pdfmetrics.registerFont(UnicodeCIDFont('HYSMyeongJo-Medium'))
    F = 'HYSMyeongJo-Medium'
    out = os.path.join(outdir, '정산품의서_%s_%s.pdf' % (form['ym'].replace('-', ''), form['author']))
    W, H = A4
    c = canvas.Canvas(out, pagesize=A4)
    pages = [form['lines'][i:i + PER_PAGE] for i in range(0, len(form['lines']), PER_PAGE)] or [[]]
    grand = sum(l['amount'] for l in form['lines'])
    for pi, lines in enumerate(pages):
        c.setFont(F, 18)
        c.drawCentredString(W / 2, H - 60, '정 산 품 의 서')
        c.setFont(F, 9)
        c.drawString(60, H - 95, '작성부서: %s' % form['dept'])
        c.drawString(330, H - 95, '작성자: %s' % form['author'])
        c.drawString(60, H - 112, '작성일: %s' % form['writeDate'])
        c.drawString(330, H - 112, '카드 끝 4자리: %s' % (form.get('card4') or '-'))
        y = H - 150
        c.setFont(F, 12)
        y0, m0 = [int(x) for x in form['ym'].split('-')]
        c.drawString(60, y, '%d년 %d월 정산%s' % (y0, m0, ' (계속)' if len(pages) > 1 and pi > 0 else ''))
        y -= 26
        c.setFont(F, 9)
        c.line(60, y + 14, W - 60, y + 14)
        c.drawString(64, y, '연번 / 지출일 / 상호')
        c.drawString(W - 210, y, '분류')
        c.drawRightString(W - 64, y, '금액')
        y -= 18
        sub = 0
        for ln in lines:
            sub += ln['amount']
            c.drawString(64, y, '#%d  %s  %s' % (ln['no'], ln['date'][5:].replace('-', '/'), ln['vendor']))
            c.drawString(W - 210, y, ln['bucket'])
            c.drawRightString(W - 64, y, format(ln['amount'], ','))
            y -= 16
        c.line(60, y + 6, W - 60, y + 6)
        c.setFont(F, 10)
        c.drawString(64, y - 10, '합   계' if len(pages) == 1 else '소   계')
        c.drawRightString(W - 64, y - 10, format(sub, ','))
        if len(pages) > 1:
            c.setFont(F, 8)
            c.drawString(W - 240, y - 10, '%d/%d쪽 · 전체 %s원' % (pi + 1, len(pages), format(grand, ',')))
        c.setFont(F, 7.5)
        yy = 120
        for note in ['※ 증빙 영수증은 식대, 유류대, 숙박비, 기타 항목별로 구분하여 첨부',
                     '※ 각 항목의 영수증 합계금액과 정산품의서 기재 금액이 일치하는지 확인',
                     '※ 매월 사용분은 다음 달 첫 번째 주 금요일까지 작성 및 제출',
                     '※ 이 PDF는 피클이 확인·보관용으로 만든 사본입니다. 제출 정본은 앱 인쇄(엑셀) 경로를 쓰세요.']:
            for line in _wrap_pdf(c, note, W - 120, F, 7.5):
                if yy < 60: break
                c.drawString(60, yy, line); yy -= 13
        c.showPage()
    c.save()
    return out

# ---------------------------------------------------------------- Drive(gog CLI)
def _first_id(j, depth=0):
    """gog 결과에서 파일·폴더 id를 찾는다(응답 모양이 명령마다 달라 재귀 탐색)."""
    if depth > 4 or not isinstance(j, dict):
        return None
    for k in ('id', 'fileId', 'folderId'):
        v = j.get(k)
        if isinstance(v, str) and v:
            return v
    for v in j.values():
        r = _first_id(v, depth + 1)
        if r:
            return r
    return None


def gog(args):
    p = subprocess.run(['gog'] + args, capture_output=True, text=True, timeout=180)
    out = p.stdout.strip()
    try:
        j = json.loads(out)
    except Exception:
        j = {'ok': False, 'raw': out[:500], 'stderr': p.stderr[:300]}
    return j

def drive_mkdir(name, parent=None):
    args = ['drive', 'mkdir', name]
    if parent: args += ['--parent', parent]
    j = gog(args)
    return _first_id(j), j

def drive_ls(parent=None, maxn=200):
    args = ['drive', 'ls', '--max', str(maxn)]
    if parent: args += ['--parent', parent]
    j = gog(args)
    if not isinstance(j, dict): return []
    data = j.get('data') or {}
    return data.get('files') or []

def drive_ensure_folder(name, parent=None):
    """같은 이름의 폴더가 있으면 그대로 쓰고, 없을 때만 만든다(재보관 때 폴더가 쌓이지 않도록)."""
    for f in drive_ls(parent):
        if f.get('name') == name and 'folder' in (f.get('mimeType') or ''):
            return f.get('id')
    fid, _ = drive_mkdir(name, parent)
    return fid

def ws_path(p):
    a = os.path.abspath(p)
    root = '/workspace'
    return a[len(root) + 1:] if a.startswith(root + '/') else a


def drive_upload(path, parent):
    j = gog(['drive', 'upload', ws_path(path), '--parent', parent])
    if _first_id(j) is None:
        print('upload 실패/응답: ' + json.dumps(j, ensure_ascii=False)[:400], file=sys.stderr)
    return _first_id(j), j

def drive_download_sha(file_id, out_path, retry=1):
    """드라이브에서 내려받아 SHA-256을 돌려준다. 업로드 직후 일시적 실패를 위해 한 번 재시도."""
    last = None
    for attempt in range(retry + 1):
        if os.path.exists(out_path):
            try: os.remove(out_path)
            except Exception: pass
        j = gog(['drive', 'download', file_id, '--out', ws_path(out_path)])
        if os.path.exists(out_path):
            h = hashlib.sha256(open(out_path, 'rb').read()).hexdigest()
            if h:
                return h, j
        last = j
        if attempt < retry:
            time.sleep(1.5)
    return None, last

def drive_exists(file_id):
    """드라이브에 그 id의 파일이 실제로 있는지(메타데이터 조회)."""
    if not file_id: return False
    j = gog(['drive', 'get', file_id])
    if isinstance(j, dict) and j.get('ok') is False: return False
    return bool(_first_id(j))

def storage_download(token, path):
    st, b = _req('GET', '/storage/v1/object/%s/%s' % (BUCKET, path), token=token)
    if st != 200 or not isinstance(b, (bytes, bytearray)):
        return None
    return bytes(b)

# ---------------------------------------------------------------- 명령
def cmd_inspect(m):
    token, uid = login()
    rows, settings = fetch_month(token, m.month)
    rep = inspect(rows)
    rep['settings'] = {k: settings.get(k) for k in ('author', 'dept', 'card4', 'approval')}
    rep['user_id'] = uid
    print(json.dumps(rep, ensure_ascii=False, indent=2))

def form_of(rows, settings, ym, author=None, dept=None):
    lines = []
    n = 0
    for r in rows:
        if r['status'] == 'draft': continue
        n += 1
        lines.append({'no': n, 'date': r['date'], 'vendor': r['vendor'] or '지출', 'bucket': bucket_of(r), 'amount': r['amount']})
    return {
        'ym': ym, 'author': author or settings.get('author') or '작성자',
        'dept': dept or settings.get('dept') or '서비스팀',
        'writeDate': dt.date.today().isoformat(), 'approval': settings.get('approval') or '',
        'card4': settings.get('card4') or '', 'invoiceDate': '', 'expenseDate': '', 'lines': lines,
    }

def cmd_build(m):
    token, uid = login()
    rows, settings = fetch_month(token, m.month)
    form = form_of(rows, settings, m.month, m.author, m.dept)
    outdir = m.out or os.path.join('work', 'out')
    xlsx, pages, grand = build_xlsx(form, outdir)
    pdf = build_pdf(form, outdir)
    print(json.dumps({'xlsx': xlsx, 'pdf': pdf, 'pages': pages, 'lines': len(form['lines']),
                      'grand_total': grand, 'sha256_xlsx': hashlib.sha256(open(xlsx, 'rb').read()).hexdigest(),
                      'sha256_pdf': hashlib.sha256(open(pdf, 'rb').read()).hexdigest()}, ensure_ascii=False, indent=2))

def cmd_archive(m):
    token, uid = login()
    rows, settings = fetch_month(token, m.month)
    rep = inspect(rows)
    if not rows:
        sys.exit('해당 월에 지출이 없습니다: ' + m.month)
    form = form_of(rows, settings, m.month, m.author, m.dept)
    outdir = m.out or os.path.join('work', 'out', m.month)
    xlsx, pages, grand = build_xlsx(form, outdir)
    pdf = build_pdf(form, outdir)
    folder = drive_ensure_folder(m.drive_root or 'CardExpense', m.drive_parent)
    j1 = j2 = None
    sub = drive_ensure_folder(m.month, folder) if folder else None
    target = sub or folder
    if not target:
        sys.exit('드라이브 폴더를 만들지 못했습니다: %s / %s' % (json.dumps(j1, ensure_ascii=False)[:200], json.dumps(j2, ensure_ascii=False)[:200] if j2 else ''))
    up1, _ = drive_upload(xlsx, target)
    up2, _ = drive_upload(pdf, target)
    # v2.1: 영수증 사진도 드라이브에 함께 보관한다 — 나중에 클라우드 사진을 정리(prune)해도
    #       드라이브에서 같은 사진을 꺼내 복구할 수 있어야 하기 때문이다.
    photo_dir = drive_ensure_folder('photos', target)
    photos = []
    for r in rows:
        paths = r.get('photos') or []
        for idx, p in enumerate(paths):
            data = storage_download(token, p)
            if data is None:
                photos.append({'receipt_id': r['id'], 'idx': idx, 'storage_path': p, 'stored': False, 'reason': 'storage 다운로드 실패'})
                continue
            local = os.path.join(outdir, 'photo_%s_%d.jpg' % (r['id'][:12], idx))
            open(local, 'wb').write(data)
            fid, _ = drive_upload(local, photo_dir or target)
            photos.append({
                'receipt_id': r['id'], 'idx': idx, 'storage_path': p,
                'drive_file_id': fid, 'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data),
                'stored': bool(fid),
            })
    # manifest
    files = []
    for p, fid in ((xlsx, up1), (pdf, up2)):
        b = open(p, 'rb').read()
        files.append({'name': os.path.basename(p), 'bytes': len(b), 'sha256': hashlib.sha256(b).hexdigest(), 'drive_file_id': fid})
    manifest = {
        'app': 'CardExpense', 'version': '2.1.0', 'month': m.month, 'author': form['author'], 'dept': form['dept'],
        'generatedAt': dt.datetime.now().isoformat(timespec='seconds'),
        'receiptCount': rep['count_billable'], 'totalAmount': rep['totals']['all'], 'totals': rep['totals'],
        'driveFolderId': target, 'files': files, 'lineCount': len(form['lines']),
        'photos': photos, 'inspection': {'duplicates': rep['duplicates'], 'issues': rep['issues']},
    }
    mpath = os.path.join(outdir, '_manifest.json')
    open(mpath, 'w', encoding='utf-8').write(json.dumps(manifest, ensure_ascii=False, indent=2))
    up3, _ = drive_upload(mpath, target)
    # 검증: 재다운로드 후 해시 대조(엑셀·PDF + 사진 전부)
    verify = []
    for f in files:
        if not f['drive_file_id']:
            verify.append({'name': f['name'], 'verified': False, 'reason': '업로드 id 없음'}); continue
        tmp = os.path.join(outdir, 'verify_' + f['name'])
        got, _ = drive_download_sha(f['drive_file_id'], tmp)
        verify.append({'name': f['name'], 'verified': got == f['sha256'], 'sha256': got})
    pverify = []
    for ph in photos:
        if not ph.get('drive_file_id'):
            pverify.append({'receipt_id': ph['receipt_id'], 'idx': ph['idx'], 'verified': False}); continue
        tmp = os.path.join(outdir, 'verify_ph_%s_%s.jpg' % (ph['receipt_id'][:12], ph['idx']))
        got, _ = drive_download_sha(ph['drive_file_id'], tmp)
        pverify.append({'receipt_id': ph['receipt_id'], 'idx': ph['idx'], 'verified': got == ph['sha256']})
    ok = all(v['verified'] for v in verify) and all(v['verified'] for v in pverify)
    st, body = _req('POST', '/rest/v1/archive_manifests?on_conflict=user_id,month', [{
        'user_id': uid, 'month': m.month, 'id': 'm-' + uid[:8] + '-' + m.month,
        'drive_folder_id': target, 'receipt_count': rep['count_billable'],
        'total_amount': rep['totals']['all'],
        'sha256': files[0]['sha256'],
        'archived_at': dt.datetime.now().isoformat(timespec='seconds'),
        'photos': photos,
        'files': files,
        'app_version': '2.1.0',
        'invalidated_at': None, 'stale': False, 'invalid_reason': None,
    }], token=token, headers={'Prefer': 'resolution=merge-duplicates,return=minimal'})
    print(json.dumps({'month': m.month, 'drive_folder_id': target, 'photo_folder_id': photo_dir,
                      'uploaded': [up1, up2, up3], 'photos_stored': sum(1 for p in photos if p.get('stored')),
                      'verify': verify, 'photo_verify': pverify, 'verified': ok,
                      'manifest': mpath, 'xlsx': xlsx, 'pdf': pdf,
                      'db_status': st, 'db_body': body if st >= 300 else None}, ensure_ascii=False, indent=2))

def cmd_prune(m):
    """사진 정리 — v2.1: 대장 무효화·드라이브 실제 파일·해시 일치·복구 가능성을 모두 확인한 뒤에만 큐에 넣는다."""
    token, uid = login()
    st, mans = _req('GET', '/rest/v1/archive_manifests?select=*&month=eq.%s' % m.month, token=token)
    man = mans[0] if st == 200 and mans else None
    st, rows = _req('GET', '/rest/v1/receipts?select=id,date,amount,photo_paths&month=eq.%s&deleted_at=is.null' % m.month, token=token)
    rows = rows if isinstance(rows, list) else []
    cutoff = dt.date.today() - dt.timedelta(days=90)
    targets = []
    for r in rows:
        if not r.get('photo_paths'): continue
        try:
            d = dt.date.fromisoformat(r['date'])
        except Exception:
            continue
        if d <= cutoff:
            for p in r['photo_paths']:
                targets.append({'receipt_id': r['id'], 'path': p, 'date': r['date']})
    gate = {
        'month': m.month,
        'manifest_found': bool(man),
        'manifest_receipts': (man or {}).get('receipt_count'),
        'manifest_total': (man or {}).get('total_amount'),
        'manifest_stale': bool((man or {}).get('stale')),
        'invalidated_at': (man or {}).get('invalidated_at'),
        'targets': len(targets),
    }
    if not man:
        print(json.dumps({'gate': gate, 'action': '보류 — 아카이빙 대장 없음(드라이브 보관 확인 필요)', 'queued': 0}, ensure_ascii=False, indent=2))
        return
    if man.get('stale') or man.get('invalidated_at'):
        print(json.dumps({'gate': gate, 'action': '차단 — 보관 대장이 무효화됨(그 달 내역이 보관 뒤 바뀜). 재보관(archive) 후 다시 시도하세요.',
                          'invalid_reason': man.get('invalid_reason'), 'queued': 0}, ensure_ascii=False, indent=2))
        return
    # ① 대장에 적힌 엑셀·PDF가 드라이브에 실제로 있고 내용이 같은가
    outdir = m.out or os.path.join('work', 'out', m.month)
    os.makedirs(outdir, exist_ok=True)
    verify = []
    for f in (man.get('files') or []):
        fid = f.get('drive_file_id')
        if not fid or not drive_exists(fid):
            verify.append({'name': f.get('name'), 'verified': False, 'reason': '드라이브에 없음'}); continue
        tmp = os.path.join(outdir, 'prune_verify_' + str(f.get('name')))
        got, _ = drive_download_sha(fid, tmp)
        verify.append({'name': f.get('name'), 'verified': got == f.get('sha256'), 'sha256': got})
    # ② 정리 대상 사진이 드라이브에 있고 저장소 사본과 해시가 같은가 (=나중에 복구 가능)
    photo_index = {}
    for ph in (man.get('photos') or []):
        photo_index[(ph.get('receipt_id'), ph.get('idx'))] = ph
    rmap = {r['id']: r for r in rows}
    recoverable = []
    for t in targets:
        idx = (rmap.get(t['receipt_id'], {}).get('photo_paths') or []).index(t['path'])
        ph = photo_index.get((t['receipt_id'], idx))
        if not ph or not ph.get('drive_file_id'):
            recoverable.append({'receipt_id': t['receipt_id'], 'path': t['path'], 'ok': False, 'reason': '대장에 사진 기록 없음'}); continue
        tmp = os.path.join(outdir, 'prune_ph_%s_%s.jpg' % (t['receipt_id'][:12], idx))
        got, _ = drive_download_sha(ph['drive_file_id'], tmp)
        data = storage_download(token, t['path'])
        same_as_manifest = got == ph.get('sha256')
        same_as_storage = data is not None and hashlib.sha256(data).hexdigest() == got
        recoverable.append({'receipt_id': t['receipt_id'], 'path': t['path'], 'ok': bool(same_as_manifest and same_as_storage),
                            'drive_sha256': got, 'storage_present': data is not None})
    verified_ok = all(v['verified'] for v in verify) and all(p['ok'] for p in recoverable)
    gate['drive_verified'] = verified_ok
    if not verified_ok:
        print(json.dumps({'gate': gate, 'action': '차단 — 드라이브 파일/사진 검증 실패(존재·해시·복구 가능성). 정리를 하지 않았습니다.',
                          'files': verify, 'photos': recoverable, 'queued': 0}, ensure_ascii=False, indent=2))
        return
    if m.dry_run or not m.apply:
        print(json.dumps({'gate': gate, 'action': '예행(dry-run) — 실제 삭제 없음', 'files': verify, 'photos': recoverable,
                          'candidates': targets[:20]}, ensure_ascii=False, indent=2))
        return
    queued = 0
    for t, chk in zip(targets, recoverable):
        st, _ = _req('POST', '/rest/v1/photo_prune_queue?on_conflict=user_id,id', [{
            'user_id': uid, 'id': 'p-' + hashlib.sha1((t['path'] + t['receipt_id']).encode()).hexdigest()[:20],
            'receipt_id': t['receipt_id'], 'photo_path': t['path'],
            'verified_sha256': chk.get('drive_sha256'), 'drive_file_id': chk.get('drive_file_id'),
        }], token=token, headers={'Prefer': 'resolution=merge-duplicates,return=minimal'})
        if st < 300: queued += 1
    # 30일 유예가 지난 항목만 실제 삭제
    st, due = _req('GET', '/rest/v1/photo_prune_queue?select=*&delete_after=lt.%s&done_at=is.null' % dt.datetime.now().isoformat(timespec='seconds'), token=token)
    removed = 0
    for q in (due if isinstance(due, list) else []):
        st2, _ = _req('DELETE', '/storage/v1/object/%s/%s' % (BUCKET, q['photo_path']), token=token)
        if st2 < 300:
            _req('PATCH', '/rest/v1/photo_prune_queue?id=eq.%s' % q['id'], {'done_at': dt.datetime.now().isoformat(timespec='seconds')}, token=token)
            removed += 1
    print(json.dumps({'gate': gate, 'queued': queued, 'deleted_now': removed, 'photos': recoverable}, ensure_ascii=False, indent=2))

def cmd_recover(m):
    """드라이브 보관본에서 특정 영수증 사진을 실제로 꺼내 해시를 확인한다(복구 가능 증명)."""
    token, uid = login()
    st, mans = _req('GET', '/rest/v1/archive_manifests?select=*&month=eq.%s' % m.month, token=token)
    man = mans[0] if st == 200 and mans else None
    if not man:
        sys.exit('아카이빙 대장이 없습니다: ' + m.month)
    outdir = m.out or os.path.join('work', 'out', 'recover', m.month)
    os.makedirs(outdir, exist_ok=True)
    picks = [p for p in (man.get('photos') or []) if (not m.receipt or p.get('receipt_id') == m.receipt)]
    results = []
    for ph in picks:
        if not ph.get('drive_file_id'):
            results.append({'receipt_id': ph.get('receipt_id'), 'idx': ph.get('idx'), 'recovered': False, 'reason': '드라이브 id 없음'}); continue
        out = os.path.join(outdir, 'restored_%s_%s.jpg' % (str(ph.get('receipt_id'))[:12], ph.get('idx')))
        got, _ = drive_download_sha(ph['drive_file_id'], out)
        results.append({'receipt_id': ph.get('receipt_id'), 'idx': ph.get('idx'), 'sha256': got,
                        'expected': ph.get('sha256'), 'recovered': got == ph.get('sha256'), 'file': out})
    print(json.dumps({'month': m.month, 'receipt': m.receipt, 'photos': len(results),
                      'recovered': sum(1 for r in results if r.get('recovered')), 'results': results},
                     ensure_ascii=False, indent=2))

def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='cmd', required=True)
    for name in ('inspect', 'build', 'archive', 'prune', 'recover'):
        p = sub.add_parser(name)
        p.add_argument('--month', required=True)
        p.add_argument('--out')
        if name in ('build', 'archive'):
            p.add_argument('--author'); p.add_argument('--dept')
        if name == 'archive':
            p.add_argument('--drive-root', default='CardExpense'); p.add_argument('--drive-parent')
        if name == 'prune':
            p.add_argument('--dry-run', action='store_true'); p.add_argument('--apply', action='store_true')
        if name == 'recover':
            p.add_argument('--receipt')
    m = ap.parse_args()
    {'inspect': cmd_inspect, 'build': cmd_build, 'archive': cmd_archive, 'prune': cmd_prune, 'recover': cmd_recover}[m.cmd](m)

if __name__ == '__main__':
    main()
