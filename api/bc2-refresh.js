// GET/POST /api/bc2-refresh — kích hoạt workflow "BC2 Vân Đồn 1 + Cô Tô 1" (bắn báo cáo vào nhóm AM Hưởng).
// Lịch GitHub hay trễ hàng giờ → cron NGOÀI (cron-job.org) gọi URL này đúng 9h · 12h · 15h · 18h · 21h · 23h30 giờ VN.
// Chỉ dispatch khi bây giờ nằm trong khung 30' kể từ 1 mốc (chống gọi nhầm giờ làm spam nhóm); script bên trong còn tự chống bắn trùng
// theo mốc (data_bc2/NGÀY.json). Thêm ?force=1 để chạy THỬ ngoài mốc — khi đó script chỉ gửi riêng @thangvohinh, KHÔNG bắn nhóm.
// Cần env GH_DISPATCH_TOKEN (PAT quyền actions:write) — cùng token /api/xbg-refresh đang dùng.
// ── Thêm 25/12: ?wf=blast → kích workflow "Bắn tất cả tự động" (kd-blast.yml) (từ 28/12 cron gọi lúc 08h10). Chỉ dispatch trong khung 08:00–08:40 và khi 50' gần nhất CHƯA có lần chạy nào
//    (chống bắn đôi khi cron gọi lặp / lịch GitHub chạy chen). ?force=1 → chạy THỬ (dry_run=1: ảnh vào DM @thangvohinh), bỏ qua khung giờ & chống trùng; ?mode=kd chỉ 4 ảnh Kinh doanh.
async function blast(req, res, token) {
  const H = { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'xbg-blast', 'Content-Type': 'application/json' };
  const base = 'https://api.github.com/repos/thangtru123-svg/Th-ng-2/actions/workflows/kd-blast.yml';
  const force = String((req.query && req.query.force) || '') === '1';
  const mode = String((req.query && req.query.mode) || '') === 'kd' ? 'kd' : 'all';
  const vn = new Date(Date.now() + 7 * 3600 * 1000), m = vn.getUTCHours() * 60 + vn.getUTCMinutes(), d = m - (8 * 60 + 10);   // 28/12: đại nhân dời lịch bắn lên 08h10 → khung cho phép 08:00–08:40
  if (!force && !(d >= -10 && d < 30)) { res.status(200).json({ ok: true, dispatched: false, reason: 'ngoài khung 08:00–08:40 giờ VN, không chạy' }); return; }
  if (!force) {
    const lr = await fetch(base + '/runs?per_page=5', { headers: H });
    if (!lr.ok) { res.status(502).json({ ok: false, step: 'list_runs', status: lr.status }); return; }
    const runs = ((await lr.json()).workflow_runs || []);
    const recent = runs.find(r => Date.now() - new Date(r.created_at).getTime() < 50 * 60 * 1000);
    if (recent) { res.status(200).json({ ok: true, dispatched: false, reason: 'đã có lần chạy trong 50 phút gần nhất (' + recent.event + ' · ' + recent.status + ')' }); return; }
  }
  const r = await fetch(base + '/dispatches', { method: 'POST', headers: H, body: JSON.stringify({ ref: 'main', inputs: { mode, dry_run: force ? '1' : '0' } }) });
  if (r.status === 204) { res.status(200).json({ ok: true, dispatched: true, mode, dry_run: force }); return; }
  const t = await r.text(); res.status(502).json({ ok: false, step: 'dispatch', status: r.status, body: t.slice(0, 200) });
}
// ── Thêm 02/01/2027: ?wf=nhac → kích workflow "Nhắc khung giờ báo cáo" (nhac-gio.yml, via=cron): bot nhắn riêng @thangvohinh.
//    Cron-job.org gọi lúc 10h00 · 15h00 · 22h00 giờ VN. Workflow tự chọn mốc gần nhất (ngoài mốc thì bỏ); ở đây chống gọi lặp: 20' gần nhất đã có lượt (cron) thì thôi.
async function nhac(req, res, token) {
  const H = { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'xbg-nhac', 'Content-Type': 'application/json' };
  const base = 'https://api.github.com/repos/thangtru123-svg/Th-ng-2/actions/workflows/nhac-gio.yml';
  const lr = await fetch(base + '/runs?event=workflow_dispatch&per_page=10', { headers: H });
  if (!lr.ok) { res.status(502).json({ ok: false, step: 'list_runs', status: lr.status }); return; }
  const runs = ((await lr.json()).workflow_runs || []);
  const recent = runs.find(r => String(r.display_title || '').includes('(cron)') && Date.now() - new Date(r.created_at).getTime() < 20 * 60 * 1000);
  if (recent) { res.status(200).json({ ok: true, dispatched: false, reason: 'đã có lượt nhắc (cron) trong 20 phút gần nhất (' + recent.status + ')' }); return; }
  const r = await fetch(base + '/dispatches', { method: 'POST', headers: H, body: JSON.stringify({ ref: 'main', inputs: { test: '0', via: 'cron' } }) });
  if (r.status === 204) { res.status(200).json({ ok: true, dispatched: true, wf: 'nhac' }); return; }
  const t = await r.text(); res.status(502).json({ ok: false, step: 'dispatch', status: r.status, body: t.slice(0, 200) });
}
const SLOTS = [[9, 0], [12, 0], [15, 0], [18, 0], [21, 0], [23, 30]];
export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') { res.status(405).json({ ok: false, error: 'GET/POST only' }); return; }
  const token = process.env.GH_DISPATCH_TOKEN;
  if (!token) { res.status(500).json({ ok: false, error: 'Chưa cấu hình GH_DISPATCH_TOKEN trên Vercel' }); return; }
  try {
    if (String((req.query && req.query.wf) || '') === 'blast') { await blast(req, res, token); return; }
    if (String((req.query && req.query.wf) || '') === 'nhac') { await nhac(req, res, token); return; }
    const vn = new Date(Date.now() + 7 * 3600 * 1000);
    const m = vn.getUTCHours() * 60 + vn.getUTCMinutes() + (vn.getUTCHours() < 1 ? 1440 : 0);   // 23h30 gọi trễ qua 00h vẫn thuộc mốc 23h30
    const slot = SLOTS.find(([h, mi]) => { const d = m - (h * 60 + mi); return d >= 0 && d < 30; });
    const force = String((req.query && req.query.force) || '') === '1';
    // ── 02/01/2027: ?job=b36 → báo cáo backlog LC giao/LC trả >36h + Trả Shop >48h THEO AM vào topic "Báo cáo 22h hàng ngày". Cron-job.org gọi lúc 23h00; chỉ dispatch trong khung 23:00–23:29 (cùng workflow bc2-vdct, script tự nhận khung giờ này và chống bắn trùng theo ngày).
    const job36 = String((req.query && req.query.job) || '') === 'b36';
    if (job36 && !(m >= 1380 && m < 1410)) { res.status(200).json({ ok: true, dispatched: false, reason: 'ngoài khung 23:00–23:29 giờ VN, không chạy' }); return; }
    if (!slot && !force && !job36) { res.status(200).json({ ok: true, dispatched: false, reason: 'ngoài khung mốc (9h/12h/15h/18h/21h/23h30), không chạy' }); return; }
    const r = await fetch('https://api.github.com/repos/thangtru123-svg/Th-ng-2/actions/workflows/bc2-vdct.yml/dispatches', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bc2-vdct', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'main' })
    });
    if (r.status === 204) { res.status(200).json({ ok: true, dispatched: true, slot: job36 ? 'b36 23h00' : (slot ? slot[0] + 'h' + (slot[1] ? slot[1] : '') : 'force (chạy thử)') }); return; }
    const t = await r.text(); res.status(502).json({ ok: false, status: r.status, body: t.slice(0, 200) });
  } catch (e) { res.status(500).json({ ok: false, error: String((e && e.message) || e) }); }
}
