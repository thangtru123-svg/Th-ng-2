#!/usr/bin/env python3
# thutien_bankiem.py — BẮN TELEGRAM mục "Thu tiền" (CHỈ tạo phiếu thu; đại nhân bỏ Bắn kiểm 18/12/2026) sau lượt nạp cuối của bảng nguồn.
# Nguồn số: gtc_live.json.thuTien do scripts/pull_gtc.js lấy từ Data API (bảng sr_iceberg.raw.batch__lastmile_server__lastmile_rms_production__ordercollection,
#   chưa nộp = Σ paid_amount khoản receipt_code rỗng, chỉ tháng hiện tại, loại kho 21157000). Script này KHÔNG gọi GHN/Data API, KHÔNG cần token.
# ⚠️ Bảng nguồn CHỈ nạp buổi tối (mỗi giờ 1 lượt ~19h15–23h20) → đây là số chốt cuối ngày. Bắn SAU 23h20: dispatch (cron-job.org → /api/xbg-refresh) từ 23h20,
#   script tự chờ tới 23h42 (gtc-live chạy :01/:31 + CDN raw cache vài phút) rồi lấy gtc_live.json MỚI NHẤT từ GitHub raw.
# Ảnh: CHỤP bằng đúng mã vẽ buildThuTienPage + _captureEl trong index.html (card #ttCardPT) → y hệt nút "Bắn Thu tiền TG" ở dashboard.
# Dùng:  python3 scripts/thutien_bankiem.py              → theo khung giờ (trong khung = bắn NHÓM; ngoài khung = chạy thử, chỉ DM @thangvohinh)
#        python3 scripts/thutien_bankiem.py --dry DIR    → tạo ảnh vào DIR, KHÔNG gửi, KHÔNG ghi json
#        THUTIEN_INPUT=file.json (chứa khối thuTien hoặc cả gtc_live.json) để thử bằng dữ liệu có sẵn
import json, os, sys, io, time, datetime, urllib.request, urllib.error, uuid
import re, base64, threading, functools, http.server

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TG_TOKEN = os.environ.get('TG_TOKEN') or '7471088067:AAGje2KrjUTzlkIiU05h1bm21IUkB0J2J0s'
TG_GROUP = int(os.environ.get('TG_CHAT') or -1003802272887)   # nhóm XBG; topic "Vấn đề chung" = General → không kèm thread
TG_ADMIN = 1747498029                                          # @thangvohinh
RAW_URL = 'https://raw.githubusercontent.com/thangtru123-svg/Th-ng-2/main/gtc_live.json'
DRY = '--dry' in sys.argv
OUT = sys.argv[sys.argv.index('--dry') + 1] if DRY and len(sys.argv) > sys.argv.index('--dry') + 1 else os.path.join(ROOT, 'out_thutien')
os.makedirs(OUT, exist_ok=True)
EVENT = os.environ.get('GITHUB_EVENT_NAME', '')
INPUT = os.environ.get('THUTIEN_INPUT')
WAIT_UNTIL = int(os.environ.get('THUTIEN_WAIT_MIN') or (23 * 60 + 42))   # phút trong ngày VN; chờ tới mốc này trước khi lấy số (chỉ khi bắn nhóm)

vnow = lambda: datetime.datetime.utcnow() + datetime.timedelta(hours=7)
_n = vnow(); _m = _n.hour * 60 + _n.minute
# Khung bắn: từ 23h20 tới 00h45 sáng hôm sau (cron GitHub/cron ngoài hay trễ). Lịch GitHub (22h47) rơi ngoài khung → tự bỏ qua.
IN_WIN = (_m >= 23 * 60 + 20) or (_m < 45)
_dd = (_n - datetime.timedelta(days=1)) if _n.hour < 6 else _n   # job qua 00h vẫn tính ngày hôm trước
DAY = _dd.strftime('%Y-%m-%d')
GROUP_MODE = (not DRY) and (bool(os.environ.get('TG_CHAT')) or (EVENT in ('schedule', 'workflow_dispatch') and IN_WIN))
if EVENT == 'schedule' and not IN_WIN and not DRY:
    print(f'[thutien] lịch GitHub chạy ngoài khung bắn 23h20–00h45 (bây giờ {_n:%H:%M}) → bỏ qua, không bắn.'); sys.exit(0)
if GROUP_MODE and not os.environ.get('TG_CHAT'):
    try: _prev = json.load(open(os.path.join(ROOT, 'data_thutien', DAY + '.json'), encoding='utf-8'))
    except Exception: _prev = {}
    if _prev.get('sentGroup'):
        print(f'[thutien] ngày {DAY} ĐÃ bắn nhóm rồi → không bắn lần 2.'); sys.exit(0)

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

def dm_admin(text):
    if DRY: print('[DRY] DM admin:', text); return
    try: tg('sendMessage', {'chat_id': TG_ADMIN, 'text': text[:1000]})
    except Exception as e: print('[thutien] DM admin lỗi:', e)

# ---------- lấy số: khối thuTien trong gtc_live.json ----------
def load_T():
    if INPUT:
        j = json.load(open(INPUT, encoding='utf-8')); return j.get('thuTien', j)
    try:
        req = urllib.request.Request(RAW_URL + '?t=' + str(int(time.time())), headers={'Cache-Control': 'no-cache'})
        return (json.loads(urllib.request.urlopen(req, timeout=60).read()) or {}).get('thuTien')
    except Exception as e:
        print('[thutien] không tải được gtc_live.json từ GitHub raw (' + repr(e)[:80] + ') → dùng bản trong checkout')
        return (json.load(open(os.path.join(ROOT, 'gtc_live.json'), encoding='utf-8')) or {}).get('thuTien')

if GROUP_MODE and not INPUT:
    nm = _n.hour * 60 + _n.minute
    if _n.hour >= 6 and nm < WAIT_UNTIL:
        print(f'[thutien] chờ tới {WAIT_UNTIL // 60:02d}:{WAIT_UNTIL % 60:02d} VN (sau lượt nạp cuối của bảng + lượt quét gtc-live) rồi mới lấy số…'); time.sleep((WAIT_UNTIL - nm) * 60 - _n.second)
T = load_T()
if not T or not isinstance(T.get('hubs'), list) or not T['hubs']:
    dm_admin('KIỂM TRA Thu tiền: gtc_live.json chưa có khối thuTien (lượt quét tối chưa chạy hoặc Data API lỗi). Không bắn nhóm.'); print('[thutien] không có thuTien'); sys.exit(0 if not GROUP_MODE else 3)
hubs = T['hubs']; tong = T.get('tong') or {}
loaded = str(T.get('loadedUntil') or '')[11:16] or '—'
bad = None
if T.get('date') != DAY: bad = f'khối thuTien là của ngày {T.get("date")}, chưa phải ngày {DAY} (bảng nguồn chưa có số hôm nay)'
elif len(hubs) < 28: bad = f'chỉ {len(hubs)}/32 Bưu Cục'
elif not (tong.get('thuHomNay') or 0) > 0: bad = 'tổng tiền thu trong ngày = 0 (nghi bảng nguồn chưa nạp đủ)'
if bad and GROUP_MODE:
    dm_admin('KIỂM TRA Thu tiền 23h: KHÔNG bắn nhóm vì ' + bad + '. Đại nhân xem lại gtc-live / bảng nguồn.'); print('[thutien] bỏ bắn nhóm:', bad); sys.exit(3)
if bad: print('[thutien] (chạy thử) cảnh báo:', bad)

# ---------- gộp theo BC (giống buildThuTienPage) ----------
vn = lambda n: f'{round(n):,}'.replace(',', '.')
tr = lambda n: f'{n / 1e6:,.1f}'.replace(',', 'X').replace('.', ',').replace('X', '.') + ' tr'
PT = [{'am': h.get('am') or '—', 'bc': h['name'], 'nv': int(h.get('nv') or 0), 'don': int(h.get('don') or 0), 'tien': int(h.get('tien') or 0)} for h in hubs if (h.get('tien') or 0) > 0]
PT.sort(key=lambda x: (x['am'], -x['tien']))
TOTAL = len(hubs)
dd = lambda iso: (iso[8:10] + '/' + iso[5:7]) if iso and len(iso) >= 10 else '—'
STAMP = f'{dd(T.get("date"))} (tới {loaded})'

# ---------- ảnh: CHỤP bằng đúng mã vẽ + _captureEl của dashboard p53 (index.html) ----------
IMG1 = os.path.join(OUT, 'thutien_phieuthu.png')
def render_image():
    html = open(os.path.join(ROOT, 'index.html'), encoding='utf-8').read()
    a0 = html.index('async function buildThuTienPage'); b0 = html.index('/* ===== p54', a0)
    c0 = html.index('async function _captureEl'); c1 = html.index('\n}\n', c0) + 3
    styles = '\n'.join(re.findall(r'<style[^>]*>.*?</style>', html, re.S)); links = '\n'.join(re.findall(r'<link[^>]+fonts[^>]*>', html))
    shell = ('<!doctype html><html><head><meta charset="utf-8">' + links + styles + '</head><body style="display:block;background:#fff">'
             '<div id="p53" class="page active" style="max-width:1200px;padding:16px"></div><script>function injectTgBtn(){}\n' + html[a0:b0] + '\n' + html[c0:c1] + '\nbuildThuTienPage();</script></body></html>')
    open(os.path.join(OUT, 'render.html'), 'w', encoding='utf-8').write(shell)
    json.dump({'thuTien': T}, open(os.path.join(OUT, 'gtc_live.json'), 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))   # trang p53 trong shell đọc file này
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=OUT)
    handler.log_message = lambda *a, **k: None
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler); threading.Thread(target=srv.serve_forever, daemon=True).start()
    from playwright.sync_api import sync_playwright
    got = None
    try:
        with sync_playwright() as pw:
            try: br = pw.chromium.launch(channel='chrome')
            except Exception: br = pw.chromium.launch()
            pg = br.new_page(viewport={'width': 1300, 'height': 900}); pg.goto(f'http://127.0.0.1:{srv.server_address[1]}/render.html')
            pg.wait_for_selector('#ttCardPT, .analysis-box', timeout=30000); pg.wait_for_timeout(1500)
            if pg.query_selector('#ttCardPT'):
                b64 = pg.evaluate("async (id) => { const b = await _captureEl(id, 2); const buf = new Uint8Array(await b.arrayBuffer()); let s = ''; buf.forEach(x => s += String.fromCharCode(x)); return btoa(s); }", 'ttCardPT')
                got = base64.b64decode(b64)
            br.close()
    finally: srv.shutdown()
    return got
SHOT = render_image() if PT else None
if SHOT: open(IMG1, 'wb').write(SHOT)
if PT and not SHOT: print('[thutien] LỖI: không chụp được ảnh bảng'); dm_admin('LỖI Thu tiền 23h: không chụp được ảnh bảng (playwright). Xem log Actions.'); sys.exit(3)

# ---------- chú thích — GIỮ Y HỆT sendThuTienToTelegram() trong index.html ----------
LN_PT = (f'❌ Chưa tạo phiếu thu: <b>{len(PT)}/{TOTAL} BC</b> · {sum(x["nv"] for x in PT)} NV · {vn(sum(x["don"] for x in PT))} đơn · <b>{tr(sum(x["tien"] for x in PT))}</b>' if PT else '✅ Tạo phiếu thu: tất cả BC đã hoàn tất')
WARN = ('⚠️ Số tới ' + loaded + ' — có thể chưa phải lượt nạp cuối của bảng\n') if (GROUP_MODE and loaded != '—' and loaded < '22:30') else ''
HDR1 = f'💵 <b>THU TIỀN — LẠNG SƠN + QUẢNG NINH</b>\n🕒 Số chốt tối {STAMP}\n\n' + WARN
# Tag @AM — mỗi chú thích tag đúng các AM còn tồn, ĐẶT CUỐI chú thích (khớp _amTags trong index.html)
AM_TG = {'Phạm Đức Thắng': 'thangvohinh', 'Chu Mạnh Dũng': 'DUNG_AM', 'Vi Văn Trịnh': 'trinhvv', 'Cao Xuân Minh': 'CaoXuanMinh', 'Vũ Hồng Thái': 'thai4568',
         'Nguyễn Phú Hưởng': 'NguyenphuHuongz3sz3', 'Lê Văn Lâm': 'lailalamday', 'Trần Thu Ba': 'ThuBaTheMoon', 'Cao Văn Đức': 'Duc_QN', 'Hạ Thị Lan Anh': 'mslananh8x'}
def am_tags(rows):
    out = []
    for r in rows:
        for x in re.split(r'[,;]', str(r.get('am') or '')):
            h = AM_TG.get(x.strip())
            if h and '@' + h not in out: out.append('@' + h)
    return ' '.join(out)
def cap_tags(cap, tags): return (cap[:1020 - len(tags) - 2] + '\n\n' + tags) if tags else cap[:1020]
CAP = cap_tags(HDR1 + LN_PT, am_tags(PT))
print(re.sub(r'<[^>]+>', '', CAP))
if DRY: print('DRY — không gửi'); sys.exit(0)

chat = TG_GROUP if GROUP_MODE else TG_ADMIN
if not GROUP_MODE: print('[thutien] CHẠY THỬ (ngoài khung bắn) → gửi riêng @thangvohinh')
if PT: ok = tg('sendPhoto', {'chat_id': chat, 'caption': CAP}, {'photo': (os.path.basename(IMG1), open(IMG1, 'rb').read(), 'image/png')}).get('ok')
else: ok = tg('sendMessage', {'chat_id': chat, 'text': CAP}).get('ok')
print('[thutien] đã gửi', ok)

# ---------- ghi dấu (chống bắn trùng trong ngày). KHÔNG chứa tên/mã tài xế ----------
doc = {'date': DAY, 'updatedAt': datetime.datetime.utcnow().replace(microsecond=0).isoformat() + 'Z', 'source': 'gtc_live.json.thuTien', 'snapshotDate': T.get('date'), 'loadedUntil': T.get('loadedUntil'),
       'pt': len(PT), 'total': TOTAL, 'tien': sum(x['tien'] for x in PT)}
if chat == TG_GROUP and ok: doc['sentGroup'] = True
os.makedirs(os.path.join(ROOT, 'data_thutien'), exist_ok=True)
for pth in (os.path.join(ROOT, 'thutien_bankiem.json'), os.path.join(ROOT, 'data_thutien', DAY + '.json')):
    json.dump(doc, open(pth, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
