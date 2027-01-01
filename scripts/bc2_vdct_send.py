#!/usr/bin/env python3
# bc2_vdct_send.py — dựng 3 ảnh bảng (năng suất nhân sự Vân Đồn 1 · năng suất nhân sự Cô Tô 1 · backlog LC giao/LC trả/trả Shop theo mốc giờ)
# từ bc2_vdct_data.json (do scripts/bc2_vdct.js quét realtime) rồi bắn vào nhóm "AM Hưởng - Thảo luận - vận hành - BC Vân đồn-Cô Tô".
# (21/12: thêm nhóm Hữu Lũng — GROUPS) Đại nhân đặt 08/12/2026: bắn 9h · 12h · 15h · 18h · 21h · 23h30 hàng ngày.
# Dùng:  python3 scripts/bc2_vdct_send.py            → theo luật khung giờ (xem dưới)
#        python3 scripts/bc2_vdct_send.py --dry DIR  → chỉ dựng ảnh vào DIR, KHÔNG gửi
# Luật gửi: chạy (schedule/workflow_dispatch) TRONG 50' kể từ 1 mốc → bắn NHÓM + đánh dấu đã bắn mốc đó (data_bc2/NGÀY.json, chống bắn trùng);
#           chạy NGOÀI mọi mốc (chạy tay) → chỉ gửi riêng @thangvohinh (chạy thử); schedule GitHub trễ quá khung → bỏ qua, KHÔNG bắn.
#           Env TG_CHAT ép đích gửi (kiểm thử).
import json, os, sys, io, re, time, datetime, uuid, html as H, urllib.request, urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TG_TOKEN = os.environ.get('TG_TOKEN') or '7471088067:AAGje2KrjUTzlkIiU05h1bm21IUkB0J2J0s'
TG_GROUP = -1005905800241        # nhóm "AM Hưởng - Thảo luận - vận hành - BC Vân đồn-cô tô" — đã nâng cấp thành SUPERGROUP 09/12 (id cũ -5462665350 báo migrate_to_chat_id)
TG_HL = -5327270728               # nhóm "Bưu Cục Hữu Lũng - Lạng Sơn" (đại nhân thêm bot 21/12) — nhóm thường; nếu lên SUPERGROUP Telegram trả migrate_to_chat_id → tg_send_group tự đổi id + báo @thangvohinh
TG_TT = -5576510897               # nhóm Bưu Cục Tam Thanh (đại nhân thêm bot 01/01/2027) — nếu lên SUPERGROUP → tg_send_group tự đổi id + báo @thangvohinh
TG_B36_CHAT, TG_B36_THREAD = -1003802272887, 19513   # topic "Báo cáo 22h hàng ngày" (link t.me/c/3802272887/19513 — đại nhân gửi 02/01/2027): báo cáo backlog theo AM bắn 23h hàng ngày
TG_ADMIN = 1747498029             # @thangvohinh
# Mỗi nhóm = 1 bộ ảnh riêng (nhân sự từng BC + backlog các BC của nhóm). key: mã nhóm (dùng đánh dấu mốc đã bắn, chống bắn trùng riêng từng nhóm)
GROUPS = [
    {'key': '',   'chat': TG_GROUP, 'hubs': ['23157000', '23157001'], 'title': 'VÂN ĐỒN 1 · CÔ TÔ 1', 'long': 'VÂN ĐỒN 1 + CÔ TÔ 1'},
    {'key': 'HL', 'chat': TG_HL,    'hubs': ['20857000'],             'title': 'HỮU LŨNG',            'long': 'HỮU LŨNG'},
    {'key': 'TT', 'chat': TG_TT,    'hubs': ['21993000'],             'title': 'TAM THANH',           'long': 'TAM THANH'},
]
EVENT = os.environ.get('GITHUB_EVENT_NAME', '')
DRY = '--dry' in sys.argv
OUT = sys.argv[sys.argv.index('--dry') + 1] if DRY and len(sys.argv) > sys.argv.index('--dry') + 1 else os.path.join(ROOT, 'out_bc2')
os.makedirs(OUT, exist_ok=True)

SLOTS = [(9, 0), (12, 0), (15, 0), (18, 0), (21, 0), (23, 30)]
vnow = lambda: datetime.datetime.utcnow() + datetime.timedelta(hours=7)
_n = vnow(); _m = _n.hour * 60 + _n.minute + (1440 if _n.hour < 1 else 0)   # 23h30 chạy trễ qua 00h vẫn thuộc mốc 23h30 hôm trước
SLOT = next(((h, mi) for h, mi in SLOTS if 0 <= _m - (h * 60 + mi) < 50), None)
SLOT_DAY = (_n - datetime.timedelta(days=1)) if _n.hour < 1 else _n
SLOT_KEY = f'{SLOT[0]:02d}:{SLOT[1]:02d}' if SLOT else None
FORCE = os.environ.get('TG_CHAT')
if EVENT == 'schedule' and SLOT is None and not DRY and not FORCE and not (1380 <= _m < 1410):
    print(f'[bc2] lịch GitHub chạy TRỄ quá khung các mốc (bây giờ {_n:%H:%M}) → bỏ qua, không bắn.'); sys.exit(0)
# Bắn BỔ SUNG ngoài mốc (đại nhân ra lệnh): file data_bc2/manual.json {"groups": ["HL"]} (đẩy lên repo rồi dispatch workflow) → bắn thẳng vào nhóm liệt kê,
# KHÔNG đánh dấu mốc / KHÔNG chốt 15h (mốc chính thức sau đó vẫn bắn bình thường); chạy xong file bị xoá (workflow commit data_bc2) để không bắn lặp.
MANUAL_FILE = os.path.join(ROOT, 'data_bc2', 'manual.json')
try: MANUAL = json.load(open(MANUAL_FILE, encoding='utf-8')) if (os.path.exists(MANUAL_FILE) and not DRY) else None
except Exception: MANUAL = None
# DEMO (đại nhân xem thử cột mới): data_bc2/demo.json {"groups": ["TT"]} → chỉ dựng FILE EXCEL có cột "NV cập nhật chuyến gần nhất" của nhóm liệt kê, gửi RIÊNG @thangvohinh, không ảnh, không đánh dấu mốc; xong xoá cờ.
DEMO_FILE = os.path.join(ROOT, 'data_bc2', 'demo.json')
try: DEMO = json.load(open(DEMO_FILE, encoding='utf-8')) if (os.path.exists(DEMO_FILE) and not DRY) else None
except Exception: DEMO = None
if DEMO: MANUAL = None
GROUP_MODE = (not DRY) and (not DEMO) and (bool(FORCE) or bool(MANUAL) or (EVENT in ('schedule', 'workflow_dispatch') and SLOT is not None))
STATE = os.path.join(ROOT, 'data_bc2', SLOT_DAY.strftime('%Y-%m-%d') + '.json')
def chat_of(G): return int(FORCE) if FORCE else (G['chat'] if GROUP_MODE else TG_ADMIN)
def slot_k(G): return (G['key'] + '-' if G['key'] else '') + (SLOT_KEY or '')   # nhóm Vân Đồn–Cô Tô giữ khoá cũ '09:00'; nhóm Hữu Lũng 'HL-09:00'
try: _st0 = json.load(open(STATE, encoding='utf-8'))
except Exception: _st0 = {}
TODO = []
for _G in GROUPS:
    if DEMO:
        if _G['key'] in (DEMO.get('groups') or []): TODO.append(_G)
        continue
    if MANUAL:
        if _G['key'] in (MANUAL.get('groups') or []): TODO.append(_G)
        continue
    if GROUP_MODE and not FORCE and slot_k(_G) in (_st0.get('slots') or {}):
        print(f'[bc2] nhóm {_G["title"]}: mốc {SLOT_KEY} ngày {SLOT_DAY:%Y-%m-%d} ĐÃ bắn rồi → bỏ qua.')
    else: TODO.append(_G)
B36_FILE = os.path.join(ROOT, 'data_bc2', 'b36_demo.json')      # cờ gửi MẪU báo cáo backlog theo AM riêng @thangvohinh (02/01/2027); cờ chạy thật b36.json làm sau khi đại nhân duyệt mẫu
B36_DEMO = os.path.exists(B36_FILE) and not DRY
# Chạy THẬT: lượt chạy rơi vào khung 23:00–23:29 giờ VN (cron-job.org gọi /api/bc2-refresh?job=b36 lúc 23h00) và KHÔNG thuộc mốc nào của báo cáo BC → chỉ bắn báo cáo backlog theo AM vào topic
B36_REAL = (not DRY) and (not B36_DEMO) and SLOT is None and 1380 <= _m < 1410 and EVENT in ('workflow_dispatch', 'schedule') and not FORCE and not os.path.exists(os.path.join(ROOT, 'data_bc2', 'manual.json')) and not os.path.exists(os.path.join(ROOT, 'data_bc2', 'demo.json'))
B36 = B36_DEMO or B36_REAL
if B36: TODO = []
if not TODO and not B36: sys.exit(0)

doc = json.load(open(os.environ.get('BC2_DATA') or os.path.join(ROOT, 'bc2_vdct_data.json'), encoding='utf-8'))
ALL_HUBS = doc['hubs']
HUBS = ALL_HUBS      # đặt lại theo từng nhóm trong vòng lặp cuối file
G = GROUPS[0]

def tg(method, fields, files=None):
    if 'caption' in fields or 'text' in fields: fields = {**fields, 'parse_mode': 'HTML', 'disable_web_page_preview': 'true'}
    b = uuid.uuid4().hex; body = io.BytesIO()
    for k, v in fields.items(): body.write(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    for k, (name, data, ctype) in (files or {}).items():
        body.write(f'--{b}\r\nContent-Disposition: form-data; name="{k}"; filename="{name}"\r\nContent-Type: {ctype}\r\n\r\n'.encode()); body.write(data); body.write(b'\r\n')
    body.write(f'--{b}--\r\n'.encode())
    last = None
    for k in range(6):
        req = urllib.request.Request(f'https://api.telegram.org/bot{TG_TOKEN}/{method}', data=body.getvalue(), headers={'Content-Type': f'multipart/form-data; boundary={b}'})
        try: return json.loads(urllib.request.urlopen(req, timeout=60).read())
        except urllib.error.HTTPError as e:
            t = e.read().decode('utf-8', 'ignore')
            if e.code == 429: time.sleep(int((json.loads(t).get('parameters') or {}).get('retry_after', 5)) + 1); continue
            if e.code >= 500: last = f'HTTP {e.code}'; time.sleep(3 * (k + 1)); continue
            raise RuntimeError(f'Telegram {method} HTTP {e.code}: {t[:200]}')
        except (TimeoutError, OSError, urllib.error.URLError) as e: last = repr(e)[:120]; time.sleep(3 * (k + 1))
    raise RuntimeError(f'Telegram {method} thất bại: {last}')

# ---------- định dạng ----------
def vn(n): return f'{int(round(n)):,}'.replace(',', '.')
def pc(a, b): return None if not b else a / b * 100
def pcs(p): return '—' if p is None else (f'{p:.1f}'.replace('.', ',') + '%')
def pcol(p): return '#6B7280' if p is None else ('#15803D' if p >= 65 else ('#C2410C' if p >= 50 else '#B91C1C'))
def tn_lbl(s):
    if not s: return '—'
    return s.split(':', 1)[1].strip() if ':' in s else s
def short_name(n): return re.sub(r'^\(\w+\)\s*', '', n)
stamp = f"{doc['hourVN']:02d}:{doc['minuteVN']:02d} {doc['day'][8:10]}/{doc['day'][5:7]}/{doc['day'][0:4]}"
slot_txt = (f"mốc {SLOT[0]}h" + ('30' if SLOT[1] else '')) if SLOT else ('bắn bổ sung' if MANUAL else 'chạy thử')

CSS = """
*{box-sizing:border-box} body{margin:0;background:#fff;font-family:'Be Vietnam Pro','Inter','Segoe UI',Roboto,'DejaVu Sans',Arial,sans-serif;color:#111}
#card{width:1180px;padding:22px 24px 18px;background:#fff}
.ttl{font-size:23px;font-weight:800;color:#C2410C;letter-spacing:.2px}
.sub{font-size:13.5px;color:#4B5563;margin:5px 0 14px}
table{border-collapse:collapse;width:100%;font-size:15px}
th{background:#1F3864;color:#fff;padding:10px 8px;font-weight:700;text-align:center;border:1px solid #fff;line-height:1.3}
td{padding:8px 8px;text-align:center;border-bottom:1px solid #E5E7EB}
td.l{text-align:left}
tr.z td{background:#F5F7FA}
tr.un td{background:#FEF2F2;color:#991B1B;font-style:italic}
tr.tot td{background:#DCE6F1;font-weight:800;border-top:2px solid #1F3864}
tr.grp td{background:#FFF4EC;font-weight:800;color:#C2410C;text-align:left}
tr.sub td{background:#EEF2F7;font-weight:700}
td.old{background:#FEE2E2;color:#991B1B;font-weight:700} td.mid{background:#FEF3C7;color:#92400E;font-weight:700}
.na{color:#9CA3AF}
.note{font-size:12.5px;color:#4B5563;margin-top:12px;line-height:1.6}
"""

def page(inner): return f'<!doctype html><html><head><meta charset="utf-8"><link href="https://fonts.googleapis.com/css2?family=Be+Vietnam+Pro:wght@400;600;700;800&display=swap" rel="stylesheet"><style>{CSS}</style></head><body><div id="card">{inner}</div></body></html>'

# ---------- CỐ ĐỊNH tổng cần giao từ mốc 15h (đại nhân chốt 09/12) ----------
# Mốc 15h: chốt tổng đơn cần giao của từng BC = đã gán + chưa gán (số thật tại 15h) → lưu data_bc2/NGÀY.json["frozen"].
# Từ 15h trở đi (18h · 21h · 23h30): tổng cần giao CỐ ĐỊNH = số đã chốt, KHÔNG cộng thêm đơn nhập sau đó → %GTC Total = GTC ÷ số cố định; chưa gán = cố định − đã gán.
# Chưa có số chốt (vd mốc 15h bị lỡ) → dùng luật dự phòng theo mốc tuổi hàng (không tính đơn nhập sau 15h) của bc2_vdct.js.
try: FROZEN = (json.load(open(STATE, encoding='utf-8')).get('frozen')) or {}
except Exception: FROZEN = {}
NEW_FROZEN = {}
_tdec = _n.hour + _n.minute / 60 + (24 if _n.hour < 6 else 0)
AFTER15 = _tdec >= 15
def calc(h):
    d = h.get('drivers') or []; sg = sum(x['ganGiao'] for x in d); live = h.get('chuaGan'); ci = h.get('chuaGanInfo') or {}
    fz = FROZEN.get(h['id']) if AFTER15 else None
    if fz and fz.get('canGiao') is not None:
        can = fz['canGiao']; return {'sg': sg, 'chua': max(0, can - sg), 'can': can, 'mode': 'freeze', 'fz': fz}
    if live is None: return {'sg': sg, 'chua': None, 'can': None, 'mode': 'none'}
    if SLOT == (15, 0) and not FORCE and not DRY:
        tot = ci.get('total') if ci.get('total') is not None else live
        NEW_FROZEN[h['id']] = {'canGiao': sg + tot, 'daGan': sg, 'chuaGan': tot, 'at': stamp}
        return {'sg': sg, 'chua': tot, 'can': sg + tot, 'mode': 'snap15'}
    return {'sg': sg, 'chua': live, 'can': sg + live, 'mode': 'bucket' if AFTER15 else 'live'}
def can_note(h, c):
    if c['mode'] == 'freeze':
        fz = c['fz']; over = ' Đã gán hiện vượt mức cố định (đơn nhập sau 15h được gán thêm) nên chưa gán = 0.' if c['sg'] > c['can'] else ''
        return f' Từ mốc 15h tổng đơn cần giao của Bưu Cục được CỐ ĐỊNH = {vn(c["can"])} đơn (chốt lúc {fz.get("at", "15h")}, không cộng thêm đơn nhập sau đó); chưa gán = cố định − đã gán.{over}'
    if c['mode'] == 'snap15': return ' Mốc 15h: số này được chốt làm tổng đơn cần giao CỐ ĐỊNH cho các mốc sau (18h · 21h · 23h30).'
    if c['mode'] == 'bucket': return cut_note(h)
    return ' Trước 15h: chưa gán = đơn chưa có chuyến, tính đầy đủ; từ mốc 15h tổng cần giao sẽ được cố định.'

BK_LBL = {'0_6': '0-6h', '6_12': '6-12h', '12_24': '12-24h', '24_36': '24-36h', '36_48': '36-48h', '48_72': '48-72h', '72_96': '72-96h', '96_120': '96-120h', '120_192': '120-192h', '192': '>192h'}
def cut_note(h):   # chú thích luật "không tính đơn nhập sau 15h" (theo mốc tuổi hàng, KHÔNG có giờ nhập từng đơn)
    ci = h.get('chuaGanInfo')
    if not ci or not doc.get('ageCut'): return ' (trước 15h nên chưa loại đơn nào; luật: không tính đơn nhập sau 15h)'
    out = f' (không tính đơn nhập sau 15h: đã loại {vn(ci["excluded"])} đơn mốc ' + ', '.join(BK_LBL.get(b, b) for b in ci['exclB']) + ')' if ci['excluded'] else ' (không tính đơn nhập sau 15h: chưa có đơn nào bị loại)'
    st = [x for x in ci.get('straddle', [])]
    if st: out += '. Mốc ' + ', '.join(f'{BK_LBL.get(x["b"], x["b"])} ({vn(x["n"])} đơn, {"đã loại" if x["excluded"] else "giữ lại"})' for x in st) + ' lẫn đơn nhập trước/sau 15h nên tính theo quá nửa mốc, GHN không có giờ nhập từng đơn'
    return out
def tbl_nhansu(h):
    d = h['drivers']; c = calc(h); chua = c['chua']
    ltc_ok = all(x.get('ltc') is not None for x in d) if d else False
    rows = []
    for i, x in enumerate(d):
        p = pc(x['gtc'], x['ganGiao'])
        rows.append(f'<tr class="{"z" if i % 2 == 0 else ""}"><td>{H.escape(x["id"] or "—")}</td><td class="l">{H.escape(x["name"] or "(không rõ)")}</td><td>{H.escape(tn_lbl(x.get("tn")))}</td>'
                    f'<td>{vn(x["ganGiao"])}</td><td>{vn(x["ganLay"])}</td><td><b>{vn(x["gtc"])}</b></td><td>{vn(x["ltc"]) if x.get("ltc") is not None else "<span class=na>—</span>"}</td>'
                    f'<td style="color:{pcol(p)};font-weight:800">{pcs(p)}</td></tr>')
    sg = c['sg']; sl = sum(x['ganLay'] for x in d); sgt = sum(x['gtc'] for x in d); sltc = sum(x.get('ltc') or 0 for x in d)
    if chua is not None:
        lbl_ug = 'Tồn giao chưa gán' + (' (cố định theo mốc 15h)' if c['mode'] == 'freeze' else (' (đã loại đơn nhập sau 15h)' if (c['mode'] == 'bucket' and (h.get('chuaGanInfo') or {}).get('excluded')) else ''))
        rows.append(f'<tr class="un"><td>—</td><td class="l">{lbl_ug}</td><td>—</td><td>{vn(chua)}</td><td>—</td><td>—</td><td>—</td><td>—</td></tr>')
        can = c['can']; ptot = pc(sgt, can)
    else:
        rows.append('<tr class="un"><td>—</td><td class="l" colspan="7">Tồn giao chưa gán: không có dữ liệu</td></tr>')
        can = None; ptot = None
    rows.append(f'<tr class="tot"><td colspan="3" class="l">TỔNG {H.escape(short_name(h["name"]).upper())} ({len(d)} NV)</td><td>{vn(can) if can is not None else vn(sg)}</td><td>{vn(sl)}</td><td>{vn(sgt)}</td>'
                f'<td>{vn(sltc) if ltc_ok else "<span class=na>—</span>"}</td><td style="color:{pcol(ptot)}">{pcs(ptot)}</td></tr>')
    foot = (f'%GTC Total = GTC ÷ tổng đơn cần giao = {vn(sgt)} ÷ {vn(can)}' if can is not None else '%GTC Total chưa tính được vì thiếu số đơn chưa gán')
    inner = (f'<div class="ttl">VẬN HÀNH BƯU CỤC {H.escape(h["name"].upper())}</div>'
             f'<div class="sub">Năng suất nhân sự realtime · {slot_txt} · cập nhật {stamp}</div>'
             '<table><thead><tr><th style="width:92px">ID</th><th style="width:240px">Tên nhân viên</th><th style="width:170px">Thâm niên</th><th>Số đơn<br>gán giao</th><th>Số đơn<br>gán lấy</th><th>Số đơn<br>GTC</th><th>Số đơn<br>LTC</th><th>Tỉ lệ<br>GTC</th></tr></thead><tbody>'
             + ''.join(rows) + '</tbody></table>'
             f'<div class="note">{foot}. Tỉ lệ GTC từng NV = GTC ÷ đơn gán giao của NV. Chưa gán = đơn chưa có chuyến.' + can_note(h, c) + '<br>'
             'Màu tỉ lệ: xanh ≥ 65% · cam 50-65% · đỏ &lt; 50%.' + ('' if doc.get('tenureOk') else ' Thâm niên: không đọc được sheet, tạm để —.') + (' LTC: nguồn dự phòng không có LTC.' if not ltc_ok else '') + f'<br>Nguồn: {H.escape(doc.get("sourceNote") or "")}.</div>')
    return page(inner)

BK_COLS = ['0-6h', '6-12h', '12-24h', '24-36h', '36-48h', '48-72h', '72-96h', '96-120h', '120-192h', '>192h']
NB = len(BK_COLS)
BK_KINDS = [('g', 'lcGiao', 'Luân chuyển giao'), ('t', 'lcTra', 'Luân chuyển trả'), ('l', 'lay', 'Hàng lấy tồn'), ('s', 'traShop', 'Hàng trả Shop')]
def bcell(i, v):   # tô màu mốc tồn lâu: 96-120h cam, từ 120h đỏ
    cls = 'old' if (i >= 8 and v > 0) else ('mid' if (i == 7 and v > 0) else '')
    return f'<td class="{cls}">{vn(v) if v else "–"}</td>'

def tbl_backlog():
    rows = []; agg = {k: [0] * NB for k, _, _ in BK_KINDS}
    for h in HUBS:
        rows.append(f'<tr class="grp"><td colspan="{NB + 3}">{H.escape(h["name"])}</td></tr>')
        b = h.get('backlog')
        if not b:
            rows.append(f'<tr class="un"><td colspan="{NB + 3}" class="l">Không có dữ liệu backlog (quét lỗi)</td></tr>'); continue
        tot_b = 0
        for k, key, nm in BK_KINDS:
            arr = b[key]; s = sum(arr); tot_b += s
            agg[k] = [a + v for a, v in zip(agg[k], arr)]
            rows.append(f'<tr><td></td><td class="l">{nm}</td>' + ''.join(bcell(i, v) for i, v in enumerate(arr)) + f'<td><b>{vn(s)}</b></td></tr>')
        rows.append(f'<tr class="sub"><td></td><td class="l">Tổng tồn {H.escape(short_name(h["name"]))}</td>' + ''.join('<td></td>' for _ in BK_COLS) + f'<td>{vn(tot_b)}</td></tr>')
    if len(HUBS) > 1 and all(h.get('backlog') for h in HUBS):
        rows.append(f'<tr class="grp"><td colspan="{NB + 3}">TỔNG {len(HUBS)} BƯU CỤC</td></tr>'); grand = 0
        for k, key, nm in BK_KINDS:
            a = agg[k]; s = sum(a); grand += s
            rows.append(f'<tr class="tot"><td></td><td class="l">{nm}</td>' + ''.join(bcell(i, v) for i, v in enumerate(a)) + f'<td>{vn(s)}</td></tr>')
        rows.append(f'<tr class="tot"><td></td><td class="l">TỔNG BACKLOG {len(HUBS)} BC</td>' + ''.join('<td></td>' for _ in BK_COLS) + f'<td>{vn(grand)}</td></tr>')
    inner = (f'<div class="ttl">BACKLOG LUÂN CHUYỂN · LẤY · TRẢ SHOP — {G["title"]}</div>'
             f'<div class="sub">Tồn theo mốc giờ (từ 0-6h trở lên) · {slot_txt} · cập nhật {stamp}</div>'
             '<table><thead><tr><th style="width:26px"></th><th style="width:210px">Loại tồn</th>' + ''.join(f'<th>{c}</th>' for c in BK_COLS) + '<th>Tổng</th></tr></thead><tbody>' + ''.join(rows) + '</tbody></table>'
             '<div class="note">Luân chuyển giao / trả: đơn đang tồn tại BC (cộng cả 3 kiểu đóng kiện). Hàng lấy tồn và hàng trả Shop: cộng cả 3 trạng thái chuyến (chưa có / đã có / đang có chuyến). Đơn vị: đơn.<br>'
             'Màu ô: cam = mốc 96-120h · đỏ = từ 120h trở lên. Nguồn: Data API (bảng tồn kho ops.dtm_ops_backlog_order), ảnh chụp lúc ' + str(doc.get('backlogAt') or 'chưa rõ') + '.</div>')
    return page(inner.replace('width:1060px', 'width:1060px'))


# ---------- file Excel MÃ ĐƠN tồn từ mốc 12-24h trở lên (LC giao · LC trả · Trả Shop) — đính kèm mỗi lần bắn (đại nhân đặt 21/12) ----------
ORD_KINDS = [('lcGiao', 'LC giao', 'Luân chuyển giao'), ('lcTra', 'LC trả', 'Luân chuyển trả'), ('traShop', 'Trả Shop', 'Hàng trả Shop')]
def bk_lbl(h):
    for lo, hi, lb in [(0, 6, '0-6h'), (6, 12, '6-12h'), (12, 24, '12-24h'), (24, 36, '24-36h'), (36, 48, '36-48h'), (48, 72, '48-72h'), (72, 96, '72-96h'), (96, 120, '96-120h'), (120, 192, '120-192h')]:
        if lo <= h < hi: return lb
    return '>192h'
def make_xlsx(hubs, path):
    """Trả (số_đơn_tổng, ghi_chú_lệch) hoặc None nếu thiếu dữ liệu mã đơn."""
    if not hubs or any(not h.get('orders') or not h.get('backlog') for h in hubs): return None
    try: import openpyxl
    except ImportError:
        import subprocess; subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'openpyxl'], check=True); import openpyxl
    from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
    wb = openpyxl.Workbook(); ws0 = wb.active; ws0.title = 'Tổng hợp'
    HF = PatternFill('solid', fgColor='1F3864'); HFont = Font(bold=True, color='FFFFFF', name='Calibri', size=12); thin = Side(style='thin', color='BBBBBB'); BD = Border(left=thin, right=thin, top=thin, bottom=thin)
    def head(ws, r, vals):
        for c, v in enumerate(vals, 1):
            x = ws.cell(r, c, v); x.fill = HF; x.font = HFont; x.alignment = Alignment(horizontal='center', vertical='center', wrap_text=True); x.border = BD
    B0 = 0 if G['key'] == 'TT' else 2      # Tam Thanh lấy từ mốc 0-6h (đại nhân đặt 02/01/2027); nhóm khác từ 12-24h
    BKL = BK_COLS[B0:]
    ws0.cell(1, 1, f'Mã đơn tồn từ mốc {BKL[0]} trở lên — {G["title"]} — cập nhật {stamp}').font = Font(bold=True, size=14, color='C55A11')
    head(ws0, 3, ['Bưu Cục', 'Loại tồn'] + BKL + ['Tổng'])
    r = 4; total = 0; mism = []
    for h in hubs:
        for key, short, _ in ORD_KINDS:
            cnt = {b: 0 for b in BKL}
            for o in h['orders'][key]: cnt[bk_lbl(o[1])] += 1
            tot = sum(cnt.values()); total += tot
            exp = sum((h['backlog'][key] or [])[B0:])      # cùng ảnh chụp với bảng backlog → phải bằng tổng ô từ mốc bắt đầu
            if exp != tot: mism.append(f'{short_name(h["name"])} {short}: file {tot} ≠ bảng {exp}')
            for c, v in enumerate([short_name(h['name']), short] + [cnt[b] for b in BKL] + [tot], 1):
                x = ws0.cell(r, c, v); x.border = BD; x.alignment = Alignment(horizontal='left' if c <= 2 else 'center')
            r += 1
    for c, w in enumerate([22, 14] + [10] * len(BKL) + [10], 1): ws0.column_dimensions[openpyxl.utils.get_column_letter(c)].width = w
    for key, short, full in ORD_KINDS:
        ws = wb.create_sheet(short); head(ws, 1, ['STT', 'Bưu Cục', 'Mã đơn', 'Loại tồn', 'Mốc tuổi', 'Số giờ tồn', 'Nhóm khách', 'Trạng thái', 'NV cập nhật chuyến gần nhất'])
        rows = [(h, o) for h in hubs for o in h['orders'][key]]; rows.sort(key=lambda t: (-t[1][1], t[0]['name']))
        for i, (h, o) in enumerate(rows, 1):
            for c, v in enumerate([i, short_name(h['name']), o[0], full, bk_lbl(o[1]), o[1], o[2] or '—', o[3] or '—'], 1):
                x = ws.cell(i + 1, c, v); x.alignment = Alignment(horizontal='left' if c in (2, 3, 4) else 'center')
        for i, (h, o) in enumerate(rows, 1):   # cột I: NV cập nhật chuyến gần nhất (tripitem, 10 ngày); chưa từng lên chuyến → "—"
            x = ws.cell(i + 1, 9, (f'{o[4]} ({o[5]})' if len(o) > 5 and o[4] else '—')); x.alignment = Alignment(horizontal='left'); x.border = BD
        for c, w in enumerate([7, 20, 20, 20, 11, 12, 13, 24, 36], 1): ws.column_dimensions[openpyxl.utils.get_column_letter(c)].width = w
        ws.freeze_panes = 'A2'; ws.auto_filter.ref = f'A1:I{max(2, len(rows) + 1)}'
    wb.save(path); return total, mism

# ---------- chạy từng nhóm ----------
from playwright.sync_api import sync_playwright
def run_group(G_):
    global G, HUBS
    G = G_; HUBS = [h for h in ALL_HUBS if h['id'] in G['hubs']]
    # kiểm tra dữ liệu trước khi bắn NHÓM: không có số liệu thật thì chỉ báo @thangvohinh, KHÔNG bắn bảng rỗng/giả
    if not HUBS or all(not h.get('drivers') for h in HUBS):
        msg = f'BÁO CÁO {G["long"]} mốc ' + (SLOT_KEY or 'chạy thử') + ' KHÔNG BẮN ĐƯỢC: không lấy được số liệu nhân sự của Bưu Cục.\nLỗi: ' + '; '.join(doc.get('errs') or ['không rõ'])
        print(msg)
        if not DRY: tg('sendMessage', {'chat_id': TG_ADMIN, 'text': H.escape(msg)})
        return 3
    # thiếu số chưa gán / backlog (Data API lỗi lúc quét) → KHÔNG bắn ảnh thiếu + KHÔNG đánh dấu mốc: lượt dự phòng của GitHub trong 50' sau mốc sẽ quét lại.
    # Đã quá 35' sau mốc mà vẫn thiếu thì bắn bản thiếu (ghi rõ "không có dữ liệu") để báo cáo không mất hẳn.
    _thieu = [short_name(h['name']) for h in HUBS if not h.get('backlog') or h.get('chuaGan') is None]
    if _thieu and GROUP_MODE and not FORCE and not MANUAL and SLOT is not None and (_m - (SLOT[0] * 60 + SLOT[1])) < 35:
        msg = f'BÁO CÁO {G["long"]} mốc {SLOT_KEY} CHƯA BẮN: thiếu số chưa gán/backlog của {", ".join(_thieu)} (Data API lỗi lúc quét). Giữ nguyên mốc, lượt chạy dự phòng sẽ quét lại; quá 35 phút sau mốc mới bắn bản thiếu.\nLỗi: ' + '; '.join(doc.get('errs') or ['không rõ'])
        print(msg)
        try: tg('sendMessage', {'chat_id': TG_ADMIN, 'text': H.escape(msg[:900])})
        except Exception: pass
        return 0
    IMGS = []
    # ---------- dựng ảnh bằng Playwright ----------
    PAGES = [] if DEMO else ([(f'bc2_nhansu_{h["id"]}.png', tbl_nhansu(h)) for h in HUBS if h.get('drivers')] + [(f'bc2_backlog{G["key"]}.png', tbl_backlog())])
    with sync_playwright() as pw:
        try: br = pw.chromium.launch(channel='chrome')
        except Exception: br = pw.chromium.launch()
        for fn, html in PAGES:
            pg = br.new_page(viewport={'width': 1240, 'height': 900}, device_scale_factor=2)
            pg.set_content(html, wait_until='networkidle'); pg.evaluate('document.fonts && document.fonts.ready'); pg.wait_for_timeout(600)
            pth = os.path.join(OUT, fn); pg.query_selector('#card').screenshot(path=pth); IMGS.append(pth); pg.close()
        br.close()
    print('[bc2] đã dựng', len(IMGS), 'ảnh →', OUT)

    # ---------- chú thích ----------
    def hub_line(h):
        d = h.get('drivers')
        if not d: return f'{H.escape(short_name(h["name"]))}: không có dữ liệu nhân sự'
        c = calc(h); gt = sum(x['gtc'] for x in d); nm = H.escape(short_name(h['name']))
        if c['chua'] is None: return f'{nm}: GTC {vn(gt)} đơn · đã gán {vn(c["sg"])} đơn · chưa có số đơn chưa gán'
        tag = ' (cố định từ 15h)' if c['mode'] == 'freeze' else ''
        return f'{nm}: cần giao {vn(c["can"])} đơn{tag} (gán {vn(c["sg"])} + chưa gán {vn(c["chua"])}) · GTC {vn(gt)} đơn · %GTC Total {pcs(pc(gt, c["can"]))}'
    HEAD = f'<b>VẬN HÀNH BC {G["long"]} — {slot_txt.upper()}</b>\nCập nhật {stamp}' + ('' if GROUP_MODE else '\n[CHẠY THỬ — chỉ gửi riêng đại nhân]')
    # mỗi ảnh nhân sự kèm 1 dòng tên BC; ảnh backlog kèm tiêu đề
    CAPS = []
    for i, (fn, _) in enumerate(PAGES):
        if fn.startswith('bc2_backlog'): CAPS.append('<b>Backlog luân chuyển giao · luân chuyển trả · hàng lấy · hàng trả Shop</b> — theo từng mốc giờ (từ 0-6h)')
        elif i == 0: CAPS.append(HEAD + '\n\n' + '\n'.join('- ' + hub_line(h) for h in HUBS))
        else: CAPS.append('')
    if DRY: print('DRY — không gửi'); [print(re.sub(r'<[^>]+>', '', c) + '\n-----') for c in CAPS]; return 0

    sent = []
    chat = chat_of(G)
    for (fn, _), cap in zip(PAGES, CAPS):
        pth = os.path.join(OUT, fn)
        f = {'chat_id': chat}
        if cap: f['caption'] = cap[:1020]
        try: r = tg('sendPhoto', f, {'photo': (fn, open(pth, 'rb').read(), 'image/png')})
        except RuntimeError as e:
            m = re.search(r'migrate_to_chat_id"?\s*:\s*(-?\d+)', str(e))
            if not m: raise
            chat = int(m.group(1)); f['chat_id'] = chat      # nhóm vừa nâng cấp supergroup → gửi lại bằng id mới + báo @thangvohinh sửa hằng số
            tg('sendMessage', {'chat_id': TG_ADMIN, 'text': H.escape(f'Nhóm {G["title"]} đã nâng cấp supergroup: id mới {chat} — cần sửa hằng số trong scripts/bc2_vdct_send.py')})
            r = tg('sendPhoto', f, {'photo': (fn, open(pth, 'rb').read(), 'image/png')})
        sent.append(bool(r.get('ok')))
        time.sleep(1.2)
    print('[bc2] nhóm', G['title'], 'đã gửi', sent, '→ chat', chat)
    # file mã đơn: lỗi file KHÔNG làm mốc bị coi là chưa bắn (tránh bắn ảnh trùng) → chỉ báo @thangvohinh
    try:
        fn_x = f'MaDon_Backlog_tu{"0h" if G["key"] == "TT" else "12h"}_{G["title"].replace(" · ", "_").replace(" ", "")}_{doc["day"][8:10]}-{doc["day"][5:7]}_{doc["hourVN"]:02d}h{doc["minuteVN"]:02d}.xlsx'
        px = os.path.join(OUT, fn_x); res = make_xlsx(HUBS, px)
        if res is None: raise RuntimeError('thiếu dữ liệu mã đơn/backlog (quét tồn lỗi)')
        tot, mism = res
        capx = f'<b>Mã đơn Luân chuyển giao · Luân chuyển trả · Hàng trả Shop — từ mốc {"0-6h" if G["key"] == "TT" else "12-24h"} trở lên</b>\nTổng {vn(tot)} đơn · cập nhật {stamp}\nSheet Tổng hợp + 3 sheet chi tiết (lọc theo Bưu Cục, mốc, nhóm khách).'
        if DEMO: capx = '<b>[DEMO — chỉ gửi riêng đại nhân] Cột mới J "NV cập nhật chuyến gần nhất"</b> (tên + mã NV cập nhật đơn trong chuyến gần nhất, 10 ngày; "—" = đơn chưa từng lên chuyến)\n' + capx
        capx += '\nCột I: NV cập nhật đơn trong chuyến gần nhất (10 ngày) — "—" = đơn chưa từng lên chuyến.'
        if mism: capx += '\n⚠ Lệch với bảng backlog: ' + '; '.join(mism)[:300]
        tg('sendDocument', {'chat_id': chat, 'caption': capx[:1020]}, {'document': (fn_x, open(px, 'rb').read(), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')})
        print('[bc2] đã gửi file mã đơn', fn_x, tot, 'đơn', ('| LỆCH: ' + '; '.join(mism)) if mism else '')
    except Exception as e:
        print('[bc2] file mã đơn LỖI:', repr(e)[:200])
        try: tg('sendMessage', {'chat_id': TG_ADMIN, 'text': H.escape(f'File mã đơn nhóm {G["title"]} mốc {SLOT_KEY or "bổ sung"} không gửi được: {repr(e)[:180]}')})
        except Exception: pass

    if GROUP_MODE and not FORCE and not MANUAL and sent and all(sent):
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        try: st = json.load(open(STATE, encoding='utf-8'))
        except Exception: st = {}
        st.setdefault('slots', {})[slot_k(G)] = datetime.datetime.utcnow().isoformat() + 'Z'
        for _k, _v in NEW_FROZEN.items():   # chốt tổng cần giao mốc 15h (chỉ ghi lần đầu trong ngày) — chỉ BC của nhóm này
            if _k in G['hubs']: st.setdefault('frozen', {}).setdefault(_k, _v)
        json.dump(st, open(STATE, 'w', encoding='utf-8'), ensure_ascii=False)
    return 0 if all(sent) else 4

EXIT = 0
for _G in TODO:
    try: EXIT = EXIT or run_group(_G)
    except Exception as e:      # 1 nhóm lỗi không được chặn nhóm còn lại
        print('[bc2] nhóm', _G['title'], 'LỖI:', repr(e)[:300]); EXIT = EXIT or 4
        try: tg('sendMessage', {'chat_id': TG_ADMIN, 'text': H.escape(f'Báo cáo nhóm {_G["title"]} mốc {SLOT_KEY or "chạy thử"} LỖI: {repr(e)[:200]}')})
        except Exception: pass
def b36_run(real=False):
    STATE_B = os.path.join(ROOT, 'data_bc2', SLOT_DAY.strftime('%Y-%m-%d') + '.json')
    if real:
        try: _stb = json.load(open(STATE_B, encoding='utf-8'))
        except Exception: _stb = {}
        if 'B36' in (_stb.get('slots') or {}): print('[b36] hôm nay ĐÃ bắn rồi → bỏ qua.'); return 0
    d = json.load(open(os.path.join(ROOT, 'b36_data.json'), encoding='utf-8'))
    if d.get('err') or not d.get('hubs'):
        tg('sendMessage', {'chat_id': TG_ADMIN, 'text': H.escape('Báo cáo backlog theo AM KHÔNG dựng được: ' + str(d.get('err') or 'không có dữ liệu'))}); return 3
    ams = {}
    for h in d['hubs']:
        a = ams.setdefault(h['am'], {'am': h['am'], 'giao': 0, 'tra': 0, 'shop': 0, 'bc': 0}); a['giao'] += h['giao']; a['tra'] += h['tra']; a['shop'] += h['shop']; a['bc'] += 1
    for a in ams.values(): a['tot'] = a['giao'] + a['tra'] + a['shop']
    has = sorted([a for a in ams.values() if a['tot'] > 0], key=lambda a: (-a['tot'], a['am']))
    none = sorted([a for a in ams.values() if a['tot'] == 0], key=lambda a: a['am'])
    G_, T_, S_ = sum(a['giao'] for a in ams.values()), sum(a['tra'] for a in ams.values()), sum(a['shop'] for a in ams.values()); TOT = G_ + T_ + S_
    dd = f"{d['day'][8:10]}/{d['day'][5:7]}/{d['day'][0:4]}"; hh = f"{d['hourVN']:02d}:{d['minuteVN']:02d}"
    snap = (d.get('at') or '')[:16].replace('T', ' ')
    cell = lambda n: f'<td>{vn(n)}</td>' if n else '<td class="na">0</td>'
    rows = ''.join(f'<tr class="{"z" if i % 2 == 0 else ""}"><td>{i + 1}</td><td class="l"><b>{H.escape(a["am"])}</b> <span class="na">({a["bc"]} BC)</span></td>{cell(a["giao"])}{cell(a["tra"])}{cell(a["shop"])}<td><b>{vn(a["tot"])}</b></td></tr>' for i, a in enumerate(has))
    rows += f'<tr class="tot"><td colspan="2" class="l">TỔNG VÙNG ({len(ams)} AM · {len(d["hubs"])} BC)</td><td>{vn(G_)}</td><td>{vn(T_)}</td><td>{vn(S_)}</td><td>{vn(TOT)}</td></tr>'
    nonetxt = ('AM không có đơn tồn: <b>' + ', '.join(H.escape(a['am']) for a in none) + '</b> (0 đơn).') if none else 'Tất cả AM đều có đơn tồn.'
    inner = (f'<div class="ttl">BACKLOG LUÂN CHUYỂN &amp; TRẢ SHOP THEO AM — {hh} {dd}</div>'
             '<div class="sub">Vùng XBG · Lạng Sơn + Quảng Ninh · LC giao, LC trả: tồn trên 36h · Trả Shop: tồn trên 48h</div>'
             '<table><thead><tr><th style="width:56px">STT</th><th>AM</th><th>LC giao<br>&gt; 36h</th><th>LC trả<br>&gt; 36h</th><th>Trả Shop<br>&gt; 48h</th><th>Tổng</th></tr></thead><tbody>' + rows + '</tbody></table>'
             f'<div class="note">{nonetxt}<br>Đơn vị: đơn. Mốc tuổi tính từ lúc nhập bưu cục (LC giao/LC trả từ mốc 36-48h trở lên; Trả Shop từ mốc 48-72h trở lên). Sắp theo tổng đơn tồn giảm dần.<br>Nguồn: Data API bảng tồn kho, ảnh chụp {H.escape(snap)}.</div>')
    with sync_playwright() as pw:
        try: br = pw.chromium.launch(channel='chrome')
        except Exception: br = pw.chromium.launch()
        pg = br.new_page(viewport={'width': 1240, 'height': 900}, device_scale_factor=2)
        pg.set_content(page(inner), wait_until='networkidle'); pg.evaluate('document.fonts && document.fonts.ready'); pg.wait_for_timeout(600)
        pth = os.path.join(OUT, 'b36_backlog_am.png'); pg.query_selector('#card').screenshot(path=pth); br.close()
    cap = (f'<b>{"" if real else "[MẪU — chỉ gửi riêng đại nhân] "}BACKLOG TỒN THEO AM — {hh} {dd}</b>\nVùng: LC giao &gt;36h <b>{vn(G_)}</b> · LC trả &gt;36h <b>{vn(T_)}</b> · Trả Shop &gt;48h <b>{vn(S_)}</b> · Tổng <b>{vn(TOT)}</b> đơn\n' + re.sub(r'<[^>]+>', '', nonetxt).replace('&', '&amp;'))
    f = {'chat_id': TG_B36_CHAT, 'message_thread_id': TG_B36_THREAD, 'caption': cap[:1020]} if real else {'chat_id': TG_ADMIN, 'caption': cap[:1020]}
    r = tg('sendPhoto', f, {'photo': ('b36_backlog_am.png', open(pth, 'rb').read(), 'image/png')})
    print('[b36] đã gửi', 'TOPIC' if real else 'mẫu', bool(r.get('ok')), '| Vùng', G_, T_, S_)
    if real and r.get('ok'):
        try: st = json.load(open(STATE_B, encoding='utf-8'))
        except Exception: st = {}
        os.makedirs(os.path.dirname(STATE_B), exist_ok=True); st.setdefault('slots', {})['B36'] = datetime.datetime.utcnow().isoformat() + 'Z'; json.dump(st, open(STATE_B, 'w', encoding='utf-8'), ensure_ascii=False)
    return 0 if r.get('ok') else 4
if B36:
    try: EXIT = EXIT or b36_run(B36_REAL)
    except Exception as e:
        print('[b36] LỖI', repr(e)[:300]); EXIT = EXIT or 4
        try: tg('sendMessage', {'chat_id': TG_ADMIN, 'text': H.escape('Mẫu báo cáo backlog theo AM LỖI: ' + repr(e)[:200])})
        except Exception: pass
    if EXIT == 0 and B36_DEMO:
        try: os.remove(B36_FILE)
        except Exception: pass
if DEMO and EXIT == 0:
    try: os.remove(DEMO_FILE)
    except Exception: pass
if MANUAL and EXIT == 0:
    try: os.remove(MANUAL_FILE)      # đã bắn xong → xoá cờ (không xoá nếu lỗi để còn thử lại)
    except Exception: pass
sys.exit(EXIT)
