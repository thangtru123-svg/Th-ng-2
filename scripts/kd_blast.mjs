// Tự bắn 4 ảnh Kinh doanh (Doanh thu theo AM: ngày/tuần/tháng + Target tháng) vào topic Kinh doanh — chạy trên GitHub Actions, KHÔNG cần ai mở máy/đăng nhập.
// Cách làm: mở CHÍNH trang dashboard đang chạy trên Vercel bằng trình duyệt không giao diện (Playwright), bỏ qua màn đăng nhập/quyền Ở TRONG runner này,
// rồi gọi đúng hàm bắn có sẵn (_kdBlastCore). Số liệu: runner tự đọc Google Sheet (refresh token trong Secrets) + Data API (token trong Secrets) và đưa cho trang
// qua page.route — KHÔNG thêm cửa hậu nào trên web Vercel.
// Env: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, DATA_API_TOKEN_DT; tuỳ chọn SITE_URL, DRY_RUN=1 (ảnh gửi vào DM @thangvohinh thay vì topic Kinh doanh)
const gh = (lv, m) => console.log('::' + lv + '::' + String(m).replace(/[\r\n]+/g, ' | ').slice(0, 400)); // hiện ở mục Annotations của GitHub Actions (không chứa số liệu/khóa)
let chromium, loadKd;
try { ({ chromium } = await import('playwright')); ({ loadKd } = await import('../api/_kd.js')); }
catch (e) { gh('error', 'nạp thư viện lỗi: ' + (e && e.message)); process.exit(1); }
process.on('unhandledRejection', e => { gh('error', 'unhandledRejection: ' + (e && e.message)); });

const SITE = process.env.SITE_URL || 'https://th-ng-2.vercel.app/';
const DRY = process.env.DRY_RUN === '1';
const MODE = process.env.MODE === 'all' ? 'all' : 'kd'; // all = nút "Bắn tất cả" ngoài sidebar · kd = chỉ 4 ảnh Kinh doanh (mặc định khi thiếu biến → giữ hành vi cũ)
const DM_CHAT = '1747498029'; // @thangvohinh — chỉ để thử/báo lỗi
const log = (...a) => { console.log('[kd-blast]', ...a); gh('notice', a.join(' ')); }; // KHÔNG in số liệu/doanh thu ra log (repo công khai)

/* ===== đọc Google Sheet như /api/sheet (bằng refresh token tài khoản @ghn của chủ sheet) ===== */
let _own = { t: null, exp: 0 };
async function ownerToken() {
  if (_own.t && Date.now() < _own.exp - 60000) return _own.t;
  const body = new URLSearchParams({ client_id: process.env.GOOGLE_OAUTH_CLIENT_ID, client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET, refresh_token: process.env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token' });
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const j = await r.json();
  if (!j.access_token) throw new Error('owner token: ' + (j.error || r.status));
  _own = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return _own.t;
}
const _titles = {};
async function gidToTitle(tok, id, gid) {
  if (!_titles[id]) {
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=sheets(properties(sheetId,title))`, { headers: { Authorization: 'Bearer ' + tok } });
    if (!r.ok) throw new Error('meta ' + r.status);
    const j = await r.json(); const m = { _first: (j.sheets && j.sheets[0] && j.sheets[0].properties.title) || 'Sheet1' };
    (j.sheets || []).forEach(s => { m[String(s.properties.sheetId)] = s.properties.title; });
    _titles[id] = m;
  }
  if (gid == null || gid === '') return _titles[id]._first;
  return _titles[id][String(gid)] || _titles[id]._first;
}
const toCsv = rows => (rows || []).map(r => (r || []).map(c => { c = (c == null ? '' : String(c)); return /[",\n\r]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c; }).join(',')).join('\n');
async function sheetCsv(id, gid, name) {
  const tok = await ownerToken();
  if (!name) name = await gidToTitle(tok, id, gid);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent("'" + name.replace(/'/g, "''") + "'")}?valueRenderOption=FORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`;
  let r;
  for (let t = 0; t < 4; t++) { r = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } }); if (r.status !== 429) break; await new Promise(z => setTimeout(z, 1500 * (t + 1))); }
  if (!r.ok) throw Object.assign(new Error('sheets_' + r.status), { status: r.status });
  const vals = (await r.json()).values || [];
  const w = vals.reduce((m, rw) => Math.max(m, (rw || []).length), 0);
  return toCsv(vals.map(rw => { const c = (rw || []).slice(); while (c.length < w) c.push(''); return c; }));
}

/* ===== chạy ===== */
for (const k of ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'DATA_API_TOKEN_DT']) {
  if (!process.env[k]) { console.error('[kd-blast] thiếu secret ' + k); process.exit(2); }
}
const browser = await chromium.launch({ args: ['--no-sandbox'] });
let exitCode = 0;
try {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh' });
  const page = await ctx.newPage();
  page.on('dialog', d => d.accept().catch(() => {})); // confirm/alert trong trang → đồng ý (không treo)
  page.on('pageerror', e => log('pageerror:', String(e && e.message).slice(0, 160)));
  page.on('requestfailed', r => { try { const u = new URL(r.url()); gh('warning', 'requestfailed ' + u.host + u.pathname.slice(0, 60) + ' ' + (r.failure() && r.failure().errorText)); } catch (_) {} });
  page.on('console', m => { if (m.type() === 'warning' || m.type() === 'error') gh('warning', 'console: ' + m.text().replace(/\d/g, '#').slice(0, 160)); });
  // bỏ qua đăng nhập + quyền bắn — chỉ trong trình duyệt của runner này
  await page.addInitScript(() => { sessionStorage.setItem('_role', 'admin'); sessionStorage.setItem('_ae', 'kd-blast-bot'); sessionStorage.setItem('_an', 'Tự động 08:30'); Object.defineProperty(window, '_gToken', { get() { return 'robot'; }, set() {}, configurable: false }); });
  await page.route(u => /accounts\.google\.com|gsi\/client/.test(u.href), r => r.abort()); // không nạp thư viện đăng nhập Google

  page.on('response', r => { try { const u = new URL(r.url()); if (r.status() >= 400 && u.pathname !== '/api/sheet') gh('warning', 'HTTP ' + r.status() + ' ' + u.host + u.pathname.replace(/bot[^/]+/, 'bot…').slice(0, 70)); if (u.pathname === '/api/sheet') { const nm = u.searchParams.get('kd') ? 'kd=1' : (u.searchParams.get('sheet') || ('gid=' + u.searchParams.get('gid'))); console.log('[kd-blast] api/sheet', nm, '->', r.status()); if (r.status() !== 200) gh('warning', 'api/sheet ' + nm + ' -> ' + r.status()); } } catch (_) {} });
  let kdCache = null;
  await page.route(u => u.pathname === '/api/sheet', async route => {
    const u = new URL(route.request().url());
    try {
      if (u.searchParams.get('kd') === '1') {
        kdCache = kdCache || await loadKd(false);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(kdCache) });
      }
      const csv = await sheetCsv(u.searchParams.get('id'), u.searchParams.get('gid'), u.searchParams.get('sheet'));
      return route.fulfill({ status: 200, contentType: 'text/csv; charset=utf-8', body: csv });
    } catch (e) {
      const st = e && e.status === 429 ? 429 : 500;
      return route.fulfill({ status: st, contentType: 'application/json', body: JSON.stringify({ error: String(e && e.message).slice(0, 100) }) });
    }
  });
  await page.route(u => /docs\.google\.com\/spreadsheets\/d\//.test(u.href), async route => { // dự phòng: nếu trang lỡ gọi thẳng Google Sheets → runner tự trả
    try {
      const u = new URL(route.request().url()); const id = (u.pathname.match(/\/d\/([A-Za-z0-9_-]+)/) || [])[1];
      const csv = await sheetCsv(id, u.searchParams.get('gid'), u.searchParams.get('sheet'));
      return route.fulfill({ status: 200, contentType: 'text/csv; charset=utf-8', headers: { 'access-control-allow-origin': '*' }, body: csv });
    } catch (e) { return route.fulfill({ status: 500, contentType: 'text/plain', headers: { 'access-control-allow-origin': '*' }, body: String(e && e.message).slice(0, 80) }); }
  });
  if (DRY) { // thử: đổi nơi nhận Telegram sang DM @thangvohinh (sửa chat_id, bỏ message_thread_id trong form gửi ảnh/tài liệu/tin)
    await page.route(u => /api\.telegram\.org\/bot[^/]+\/send[A-Za-z]+/.test(u.href), async route => {
      const req = route.request(); const ct = req.headers()['content-type'] || '';
      if (ct.includes('multipart/form-data')) {
        let b = req.postDataBuffer().toString('latin1');
        b = b.replace(/(name="chat_id"\r\n\r\n)-?\d+/, '$1' + DM_CHAT).replace(/--[^\r\n]+\r\nContent-Disposition: form-data; name="message_thread_id"\r\n\r\n\d+\r\n/, '');
        return route.continue({ postData: Buffer.from(b, 'latin1') });
      }
      try { const j = JSON.parse(req.postData() || '{}'); j.chat_id = DM_CHAT; delete j.message_thread_id; return route.continue({ postData: JSON.stringify(j) }); } catch (_) { return route.continue(); }
    });
  }

  log('mở dashboard…');
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => typeof init === 'function' && typeof _kdBlastCore === 'function', null, { timeout: 60000 });
  await page.evaluate(() => { const o = document.getElementById('authOverlay'); if (o) o.style.display = 'none'; try { _startRoleObserver(); } catch (_) {} });
  log('nạp dữ liệu (init)…');
  await page.evaluate(() => init());
  if (MODE === 'all') {
    log('Bắn tất cả: bắt đầu…'); const t0 = Date.now();
    const prog = setInterval(async () => { try { const t = await page.evaluate(() => ((document.getElementById('tgSidebarBtn') || {}).innerText || '')); console.log('[kd-blast] tiến độ:', String(t).replace(/\s+/g, ' ').slice(0, 90)); } catch (_) {} }, 60000);
    try { await page.evaluate(() => { window._TG_LAST_FAILS = undefined; return sendAllToTelegram(); }); } finally { clearInterval(prog); }
    const fails = await page.evaluate(() => window._TG_LAST_FAILS);
    const mins = ((Date.now() - t0) / 60000).toFixed(1);
    if (!Array.isArray(fails)) { exitCode = 1; throw new Error('Bắn tất cả không chạy tới cuối (' + mins + ' phút)'); }
    if (fails.length) { exitCode = 1; throw new Error('Bắn tất cả xong sau ' + mins + ' phút nhưng THIẾU ' + fails.length + ' mục: ' + fails.join('; ')); }
    log('XONG Bắn tất cả sau', mins, 'phút', DRY ? '(thử → DM @thangvohinh)' : '(đã bắn vào các topic)');
  } else {
  log('mở trang Kinh Doanh và bắn…');
  await page.evaluate(() => { const n = document.querySelector(`[onclick="show('p22',this)"]`); if (n) n.click(); });
  await page.waitForTimeout(1500);
  let res = null;
  for (let k = 1; k <= 3; k++) { // giống Bắn tất cả: thử tối đa 3 lần, bảng nào đã gửi thì không gửi lại
    const diag = await page.evaluate(async () => { window.__kdDone = window.__kdDone || new Set(); let be = ''; if (!document.getElementById('kd-am-day')) { try { await buildKinhDoanhPage(); } catch (e) { be = 'build ném lỗi: ' + (e && e.message); } } const el = document.getElementById('p22'); return be || (document.getElementById('kd-am-day') ? '' : 'p22: ' + ((el && el.innerText) || '(không có p22)').replace(/\s+/g, ' ').replace(/\d/g, '#').slice(0, 200)); });
    if (diag) log('chẩn đoán:', diag);
    res = await page.evaluate(async () => await _kdBlastCore(window.__kdDone));
    log('lần', k, res && res.ok ? 'OK' : 'lỗi: ' + (res && res.err));
    if (res && res.ok) break;
    await page.waitForTimeout(3000);
  }
  const src = await page.evaluate(() => window._KD_SRC || '?');
  log('nguồn doanh thu:', src);
  if (!res || !res.ok) { exitCode = 1; throw new Error('bắn không thành công: ' + (res && res.err)); }
  if (src !== 'sql') log('CẢNH BÁO: đã bắn bằng sheet dự phòng (Data API chưa đọc được)');
  log('XONG', DRY ? '(thử → DM @thangvohinh)' : '(đã bắn vào topic Kinh doanh)');
  }
} catch (e) {
  exitCode = exitCode || 1;
  console.error('[kd-blast] LỖI:', String(e && e.message).slice(0, 300)); gh('error', 'LỖI: ' + (e && e.message));
  try { // báo lỗi vào DM @thangvohinh (không chứa số liệu)
    const pg = (browser.contexts()[0] || {}).pages ? browser.contexts()[0].pages()[0] : null;
    if (pg) await pg.evaluate(async (m, dm) => { try { await _tgSend(dm, null, '⚠️ <b>Tự bắn 08:30 LỖI</b>\n' + m); } catch (_) {} }, String(e && e.message).slice(0, 300), Number(DM_CHAT));
  } catch (_) {}
} finally {
  await browser.close();
}
process.exit(exitCode);
