// GET/POST /api/bc2-refresh — kích hoạt workflow "BC2 Vân Đồn 1 + Cô Tô 1" (bắn báo cáo vào nhóm AM Hưởng).
// Lịch GitHub hay trễ hàng giờ → cron NGOÀI (cron-job.org) gọi URL này đúng 9h · 12h · 15h · 18h · 21h · 23h30 giờ VN.
// Chỉ dispatch khi bây giờ nằm trong khung 30' kể từ 1 mốc (chống gọi nhầm giờ làm spam nhóm); script bên trong còn tự chống bắn trùng
// theo mốc (data_bc2/NGÀY.json). Thêm ?force=1 để chạy THỬ ngoài mốc — khi đó script chỉ gửi riêng @thangvohinh, KHÔNG bắn nhóm.
// Cần env GH_DISPATCH_TOKEN (PAT quyền actions:write) — cùng token /api/xbg-refresh đang dùng.
const SLOTS = [[9, 0], [12, 0], [15, 0], [18, 0], [21, 0], [23, 30]];
export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') { res.status(405).json({ ok: false, error: 'GET/POST only' }); return; }
  const token = process.env.GH_DISPATCH_TOKEN;
  if (!token) { res.status(500).json({ ok: false, error: 'Chưa cấu hình GH_DISPATCH_TOKEN trên Vercel' }); return; }
  try {
    const vn = new Date(Date.now() + 7 * 3600 * 1000);
    const m = vn.getUTCHours() * 60 + vn.getUTCMinutes() + (vn.getUTCHours() < 1 ? 1440 : 0);   // 23h30 gọi trễ qua 00h vẫn thuộc mốc 23h30
    const slot = SLOTS.find(([h, mi]) => { const d = m - (h * 60 + mi); return d >= 0 && d < 30; });
    const force = String((req.query && req.query.force) || '') === '1';
    if (!slot && !force) { res.status(200).json({ ok: true, dispatched: false, reason: 'ngoài khung mốc (9h/12h/15h/18h/21h/23h30), không chạy' }); return; }
    const r = await fetch('https://api.github.com/repos/thangtru123-svg/Th-ng-2/actions/workflows/bc2-vdct.yml/dispatches', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bc2-vdct', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'main' })
    });
    if (r.status === 204) { res.status(200).json({ ok: true, dispatched: true, slot: slot ? slot[0] + 'h' + (slot[1] ? slot[1] : '') : 'force (chạy thử)' }); return; }
    const t = await r.text(); res.status(502).json({ ok: false, status: r.status, body: t.slice(0, 200) });
  } catch (e) { res.status(500).json({ ok: false, error: String((e && e.message) || e) }); }
}
