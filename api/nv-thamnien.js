// GET /api/nv-thamnien — trả Thâm niên (cột E "G03:Trên 3 năm" của sheet Luong_NVBC) của nhân viên 4 Bưu Cục
// Vân Đồn 1 (23157000) + Cô Tô 1 (23157001) + Hữu Lũng (20857000), để job GitHub Actions bắn báo cáo vào nhóm ghép theo ID nhân viên.
// Job Actions không đăng nhập Google được → đọc hộ bằng refresh token tài khoản @ghn của chủ (giống /api/bc-report-sheet).
// CHỈ trả {id: nhãn thâm niên} (nhãn khoảng thô như "G02:Trên 6 tháng - 3 năm"), KHÔNG trả tên/lương/số đơn;
// KHÔNG nhận tham số → không dùng làm proxy đọc sheet tuỳ ý. Chỉ 4 hub cố định bên dưới.
const CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN;
const SHEET_VOL_ID = '1BsqjKaWRHSq8RaiQ0AD-cGBU3jsF-fu0fEwqHmt6gu4';   // file chứa tab Luong_NVBC (gid 1037136548)
const HUB_CODES = ['23157000', '23157001', '20857000', '21993000'];  // Vân Đồn 1 · Cô Tô 1 · Hữu Lũng (thêm 21/12) · Tam Thanh (thêm 01/01/2027)

let _owner = { token: null, exp: 0 };
async function ownerToken() {
  const now = Date.now();
  if (_owner.token && now < _owner.exp - 60000) return _owner.token;
  const body = new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: REFRESH_TOKEN, grant_type: 'refresh_token' });
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const j = await r.json();
  if (!j.access_token) throw new Error('owner token: ' + (j.error_description || j.error || r.status));
  _owner = { token: j.access_token, exp: now + (j.expires_in || 3600) * 1000 };
  return _owner.token;
}

let _cache = { t: 0, data: null };
export default async function handler(req, res) {
  if (req.method !== 'GET') { res.status(405).json({ ok: false, error: 'GET only' }); return; }
  try {
    const now = Date.now();
    if (_cache.data && now - _cache.t < 10 * 60 * 1000) { res.setHeader('x-cache', 'hit'); res.status(200).json(_cache.data); return; }
    const tok = await ownerToken();
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_VOL_ID}/values/${encodeURIComponent('Luong_NVBC')}?majorDimension=ROWS`, { headers: { Authorization: 'Bearer ' + tok } });
    if (!r.ok) throw new Error('sheet Luong_NVBC HTTP ' + r.status);
    const rows = ((await r.json()).values || []).slice(1);
    // cột: [0]="mã-Tên" [1]="mã BC - (Tỉnh) Tên BC" [3]=ngày vào làm [4]=Thâm niên [5]=ngày "yy-mm-dd" → mỗi NV lấy dòng NGÀY MỚI NHẤT
    const best = {};
    for (const x of rows) {
      const bc = String(x[1] || '');
      if (!HUB_CODES.some(c => bc.startsWith(c))) continue;
      const m = /^(\d+)/.exec(String(x[0] || '').trim()); if (!m) continue;
      const tn = String(x[4] || '').trim(); if (!tn) continue;
      const d = String(x[5] || '');
      if (!best[m[1]] || d > best[m[1]].d) best[m[1]] = { d, tn };
    }
    const tn = {}; Object.keys(best).forEach(k => { tn[k] = best[k].tn; });
    const out = { ok: true, n: Object.keys(tn).length, tn };
    _cache = { t: now, data: out };
    res.setHeader('x-cache', 'miss');
    res.status(200).json(out);
  } catch (e) { res.status(500).json({ ok: false, error: String((e && e.message) || e) }); }
}
