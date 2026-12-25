// (File phụ — KHÔNG phải hàm riêng: Vercel Hobby tối đa 12 hàm, api/ đã đủ. Gọi qua /api/sheet?kd=1.)
// Doanh thu GTTC (chưa VAT) + số đơn theo NGÀY × KHU VỰC × AM — đọc thẳng Data API GHN (thay sheet "Kinh doanh" cho phần bắn Telegram topic Kinh doanh).
// Nguồn: sr_ghn_reporting.ops.Dtm_ops_DoanhThu_GTTC_V2 (chỉ XBG, bỏ sàn TMĐT, từ 01/01/2026) nối sr_dw_ghn.datawarehouse.dim_sales_owner để lấy AM
//   AM = quản lý nhóm (group_manager), trống thì quản lý team (team_manager) — cùng cách tính báo cáo "[VÙNG] DOANH THU_GDV" trang theo Sales Owner.
//   Khách đổi người phụ trách → doanh thu tháng cũ tính cho AM HIỆN TẠI.
// Lấy từ 01/08/2026 (bảng KD so sánh cùng kỳ T08).
// Env: DATA_API_TOKEN_DT (token Data API của tài khoản có bảng doanh thu — KHÔNG dùng chung token GTC live), tuỳ chọn ALLOWED_DOMAIN (mặc định ghn.vn).
// Số doanh thu theo AM là dữ liệu nhạy cảm: chỉ trả cho email @ghn đã đăng nhập, KHÔNG ghi vào repo công khai, không cache công khai.
const DATA_BASE = 'https://data-api-provider.ghn.vn';
const TOKEN = (process.env.DATA_API_TOKEN_DT || '').trim();
const ALLOWED_DOMAIN = (process.env.ALLOWED_DOMAIN || 'ghn.vn').toLowerCase();
const FROM = '2026-08-01';
const TTL = 30 * 60 * 1000; // quota Data API tính theo POST /queries (200/ngày). Chưa có số mới nhất (trước ~07:00 VN) → cache 30'; đã có số hôm qua → cache tới hết ngày VN (đại nhân chốt 25/12: chỉ lấy SỐ ĐẦU NGÀY, 1 lượt/ngày)
const vnNow = () => new Date(Date.now() + 7 * 3600 * 1000);
const vnDay = (d) => d.toISOString().slice(0, 10);
const vnYesterday = () => vnDay(new Date(Date.now() + 7 * 3600 * 1000 - 24 * 3600 * 1000));
const vnEndOfDayMs = () => { const n = vnNow(); return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1) - 7 * 3600 * 1000; };

const T_REV = 'sr_ghn_reporting.ops.Dtm_ops_DoanhThu_GTTC_V2';
const T_OWN = 'sr_dw_ghn.datawarehouse.dim_sales_owner';
const END = "date(days_sub(hours_add(now(), 7), 1))"; // hôm qua theo giờ VN (máy chủ chạy UTC)

const SQL_MAIN = `SELECT
    g.Load_date AS ngay,
    g.Team AS khu_vuc,
    IFNULL(o.group_manager_id, o.team_manager_id) AS ma_am,
    COALESCE(o.group_manager_name, o.team_manager_name, 'Chưa gắn AM') AS ten_am,
    SUM(g.SLDon) AS so_don,
    SUM(g.DoanhThu_NoVAT) AS doanh_thu
FROM ${T_REV} g
LEFT JOIN ${T_OWN} o ON o.client_id = g.MaKH
WHERE g.Load_date BETWEEN '${FROM}' AND ${END}
GROUP BY 1, 2, 3, 4
ORDER BY ngay DESC, khu_vuc, doanh_thu DESC`;
// Đối chiếu chống nhân đôi do JOIN: tổng KHÔNG nối bảng phải bằng tổng CÓ nối
const SQL_TOTAL = `SELECT SUM(SLDon) AS so_don, SUM(DoanhThu_NoVAT) AS doanh_thu FROM ${T_REV} WHERE Load_date BETWEEN '${FROM}' AND ${END}`;
const SQL_DUP = `SELECT COUNT(*) AS n_khach_trung FROM (SELECT client_id FROM ${T_OWN} GROUP BY client_id HAVING COUNT(*) > 1) x`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function dataApiQuery(sql, maxMs = 50000) {
  const t0 = Date.now(), H = { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
  const r = await fetch(DATA_BASE + '/api/v2/queries', { method: 'POST', headers: H, body: JSON.stringify({ sql }) });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error('data_api_auth'), { code: 502 });
  if (r.status === 429) throw Object.assign(new Error('data_api_quota'), { code: 429 });
  if (!r.ok) throw Object.assign(new Error('data_api_submit_' + r.status), { code: 502 });
  const b = await r.json(); const qid = b.queryId;
  const cols = (b.schema || []).map(c => c.name); const raw = (b.rows || []).slice();
  let more = !!b.hasMore, wait = 800;
  while (more) {
    if (Date.now() - t0 > maxMs) throw Object.assign(new Error('data_api_timeout'), { code: 504 });
    const rn = await fetch(`${DATA_BASE}/api/v2/queries/${qid}/next`, { headers: { 'Authorization': 'Bearer ' + TOKEN } });
    if (rn.status === 503 || rn.status === 409) { await sleep(400); continue; }
    if (!rn.ok) throw Object.assign(new Error('data_api_next_' + rn.status), { code: 502 });
    const nb = await rn.json();
    if (!cols.length && nb.schema) nb.schema.forEach(c => cols.push(c.name));
    const got = nb.rows || []; raw.push(...got); more = !!nb.hasMore;
    if (more && !got.length) { await sleep(wait); wait = Math.min(wait * 1.6, 5000); } else wait = 800;
  }
  return raw.map(a => Object.fromEntries(cols.map((c, i) => [c, a[i]])));
}

// ===== Xác thực người gọi: email @ghn (token Google của người xem) — cùng cách /api/sheet =====
const _caller = new Map();
async function verifyCaller(tok) {
  if (!tok) return null;
  const now = Date.now(), c = _caller.get(tok);
  if (c && now < c.exp) return c.email;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + tok } });
  if (!r.ok) return null;
  const j = await r.json(); const email = (j.email || '').toLowerCase();
  _caller.set(tok, { email, exp: now + 10 * 60 * 1000 });
  return email;
}

let _cache = null; // {body, exp}
let _inflight = null;
const num = v => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const iso = v => String(v == null ? '' : v).slice(0, 10);

async function load(withDup) {
  // Mặc định CHỈ 1 truy vấn (tốn 1 lượt quota). ?check=1 mới chạy thêm đối chiếu tổng không nối bảng + đếm khách trùng (đã kiểm 25/12: lệch 0, trùng 0).
  const [main, tot] = await Promise.all([dataApiQuery(SQL_MAIN), withDup ? dataApiQuery(SQL_TOTAL) : Promise.resolve(null)]);
  const rows = main.map(r => ({ ngay: iso(r.ngay), khu_vuc: r.khu_vuc || '', ma_am: r.ma_am == null ? '' : String(r.ma_am), ten_am: r.ten_am || 'Chưa gắn AM', so_don: num(r.so_don), doanh_thu: num(r.doanh_thu) }));
  const sumDon = rows.reduce((s, r) => s + r.so_don, 0), sumDt = rows.reduce((s, r) => s + r.doanh_thu, 0);
  if (!tot) return { from: FROM, to: rows.reduce((m, r) => (r.ngay > m ? r.ngay : m), ''), fetchedAt: new Date().toISOString(), n: rows.length, check: { ok: true, skipped: true }, rows };
  const t = tot[0] || {}, tDon = num(t.so_don), tDt = num(t.doanh_thu);
  // lệch >0,01% coi là JOIN bị nhân đôi/mất dòng → client KHÔNG được dùng số này làm chuẩn
  const lech = tDt ? Math.abs(sumDt - tDt) / tDt : 0;
  const check = { co_noi: { so_don: sumDon, doanh_thu: sumDt }, khong_noi: { so_don: tDon, doanh_thu: tDt }, lech_pct: +(lech * 100).toFixed(4), ok: lech < 0.0001 };
  if (withDup) { const d = await dataApiQuery(SQL_DUP); check.khach_trung_dim = num((d[0] || {}).n_khach_trung); }
  return { from: FROM, to: rows.reduce((m, r) => (r.ngay > m ? r.ngay : m), ''), fetchedAt: new Date().toISOString(), n: rows.length, check, rows };
}

// Dùng chung cho kịch bản chạy trên GitHub Actions (scripts/kd_blast.mjs) — cùng truy vấn, cùng đối chiếu, không qua HTTP/đăng nhập
export async function loadKd(withDup) { if (!TOKEN) throw new Error('chưa có DATA_API_TOKEN_DT'); return load(!!withDup); }

export default async function handler(req, res) {
  try {
    if (!TOKEN) { res.status(500).json({ error: 'not_configured' }); return; }
    const auth = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
    const email = await verifyCaller(auth);
    if (!email || !email.endsWith('@' + ALLOWED_DOMAIN)) { res.status(403).json({ error: 'forbidden' }); return; }

    const now = Date.now(), withDup = req.query.check === '1', fresh = req.query.fresh === '1';
    res.setHeader('Cache-Control', 'no-store');
    if (!fresh && !withDup && _cache && now < _cache.exp) { res.status(200).json(_cache.body); return; }
    if (!_inflight) _inflight = load(withDup).finally(() => { _inflight = null; });
    let body;
    try { body = await _inflight; }
    catch (e) { if (_cache) { res.status(200).json({ ..._cache.body, stale: true }); return; } throw e; } // lỗi tạm → trả bản cache cũ còn hơn báo lỗi
    if (body.check.ok) _cache = { body, exp: body.to === vnYesterday() ? vnEndOfDayMs() : now + TTL }; // chỉ cache khi đối chiếu khớp; có số hôm qua → giữ tới hết ngày
    res.status(200).json(body);
  } catch (e) {
    const m = String((e && e.message) || e);
    res.status((e && e.code) || 500).json({ error: m.slice(0, 120) });
  }
}
