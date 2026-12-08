// bc2_vdct.js — quét REALTIME 2 Bưu Cục (QNI) Vân Đồn 1 + (QNI) Cô Tô 1 cho báo cáo bắn vào nhóm "AM Hưởng - vận hành BC Vân Đồn-Cô Tô"
// (đại nhân đặt 08/12/2026: 9h · 12h · 15h · 18h · 21h · 23h30). Ghi bc2_vdct_data.json cho scripts/bc2_vdct_send.py dựng ảnh + bắn Telegram.
// Chạy trên GitHub Actions (Node 20, fetch toàn cục). Env: GHN_SESSION (bắt buộc), DATA_API_TOKEN (tuỳ chọn nhưng nên có).
// NGUYÊN TẮC: KHÔNG bịa số — phần nào quét lỗi thì ghi err, bản ảnh hiện "không có dữ liệu", tuyệt đối KHÔNG đổi lỗi thành 0 đơn
// (bài học 07/12: lỗi mạng bị nuốt thành 0 → báo cáo toàn số 0 giả).
'use strict';
const fs = require('fs');
const path = require('path');

const SES = process.env.GHN_SESSION;
if (!SES) { console.error('THIEU env GHN_SESSION'); process.exit(1); }
const BASE = 'https://nhanh-api.ghn.vn';
const ROOT = path.join(__dirname, '..');
const DATA_TOKEN = (process.env.DATA_API_TOKEN || '').trim();
const DATA_BASE = (process.env.DATA_API_BASE || 'https://data-api-provider.ghn.vn').replace(/\/+$/, '');
const HUBS = [{ id: '23157000', name: '(QNI) Vân Đồn 1' }, { id: '23157001', name: '(QNI) Cô Tô 1' }];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ----- giờ VN (UTC+7) -----
const nowVN = new Date(Date.now() + 7 * 3600 * 1000);
const HOUR = nowVN.getUTCHours();
// Khung 23h30 có thể chạy trễ qua 00h → vẫn tính ngày HÔM TRƯỚC (cùng cách pull_gtc.js COD_ONLY)
const dayVN = (HOUR < 6) ? new Date(nowVN.getTime() - 86400000) : nowVN;
const DAY_ISO = process.env.DAY_ISO || dayVN.toISOString().slice(0, 10);       // DAY_ISO chỉ để kiểm đối chiếu ngày cũ
const EXCL06 = HOUR >= 18;   // cùng luật pull_gtc.js: 6h-18h giữ đơn mới 0-6h trong "chưa gán"; từ 18h loại

// ----- gọi API GHN nghiêm ngặt: lỗi mạng / token chết / phản hồi rỗng → THROW (không trả {data:[]} giả) -----
async function apiStrict(p, body, tries = 5) {
  let last = '';
  for (let k = 0; k < tries; k++) {
    try {
      const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + SES }, body: JSON.stringify(body) });
      if (r.status === 429) { last = 'HTTP 429'; await sleep(700 * (k + 1)); continue; }
      if (r.status === 401 || r.status === 403) throw Object.assign(new Error('GHN AUTH HTTP ' + r.status), { fatal: true });
      const j = await r.json();
      if (j && (j.code === 1003 || j.code === 1004 || j.code === 401) && (j.data == null)) throw Object.assign(new Error('GHN token het han (code ' + j.code + ')'), { fatal: true });
      if (j && Array.isArray(j.data) && j.data.length) return j;
      last = 'phan hoi rong ' + JSON.stringify(j || null).slice(0, 120);
    } catch (e) { if (e.fatal) throw e; last = String(e && e.message || e).slice(0, 120); }
    await sleep(600 * (k + 1));
  }
  throw new Error('API loi: ' + p.split('/').pop() + ' → ' + last);
}

// ----- Data API (SQL) — số liệu chuyến đi từng tài xế -----
async function dataApiQuery(sql, maxMs = 120000) {
  const t0 = Date.now(), H = { 'Authorization': 'Bearer ' + DATA_TOKEN, 'Content-Type': 'application/json' };
  let r;
  for (let k = 0; k < 3; k++) {
    try { r = await fetch(DATA_BASE + '/api/v2/queries', { method: 'POST', headers: H, body: JSON.stringify({ sql }) }); break; }
    catch (e) { if (k === 2) throw new Error('DATA_API_NETWORK ' + (e && e.message)); await sleep(1500 * (k + 1)); }
  }
  if (r.status === 401 || r.status === 403) throw new Error('DATA_API_AUTH HTTP ' + r.status);
  if (r.status === 429) throw new Error('DATA_API_QUOTA (429)');
  if (!r.ok) throw new Error('DATA_API_SUBMIT HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const b = await r.json(); const qid = b.queryId;
  const cols = (b.schema || []).map(c => c.name); const raw = (b.rows || []).slice();
  let more = !!b.hasMore, wait = 1000;
  while (more) {
    if (Date.now() - t0 > maxMs) throw new Error('DATA_API_TIMEOUT');
    const rn = await fetch(`${DATA_BASE}/api/v2/queries/${qid}/next`, { headers: { 'Authorization': 'Bearer ' + DATA_TOKEN } });
    if (rn.status === 503 || rn.status === 409) { await sleep(400); continue; }
    if (!rn.ok) throw new Error('DATA_API_NEXT HTTP ' + rn.status);
    const nb = await rn.json();
    if (!cols.length && nb.schema) nb.schema.forEach(c => cols.push(c.name));
    const got = nb.rows || []; raw.push(...got); more = !!nb.hasMore;
    if (more && !got.length) { await sleep(wait); wait = Math.min(wait * 1.6, 10000); } else wait = 1000;
  }
  return raw.map(a => Object.fromEntries(cols.map((c, i) => [c, a[i]])));
}

async function loadDrivers() {
  const T = 'sr_clean.lastmile__lastmile_trip_v2__trip', I = 'sr_clean.lastmile__lastmile_trip_v2__tripitem';
  const ids = HUBS.map(h => `'${h.id}'`).join(',');
  const sql = `SELECT t.hub_id AS hub_id, t.driver_id AS driver_id, t.driver_name AS driver_name,
 COUNT(DISTINCT t.trip_code) AS n_trip,
 SUM(CASE WHEN i.type = 'DELIVER' THEN 1 ELSE 0 END) AS gan_giao,
 SUM(CASE WHEN i.type = 'DELIVER' AND i.is_succeeded THEN 1 ELSE 0 END) AS gtc,
 SUM(CASE WHEN i.type = 'PICK' THEN 1 ELSE 0 END) AS gan_lay,
 SUM(CASE WHEN i.type = 'PICK' AND i.is_succeeded THEN 1 ELSE 0 END) AS ltc
FROM ${T} t LEFT JOIN ${I} i ON i.trip_code = t.trip_code AND i.dt = t.dt
WHERE t.dt = '${DAY_ISO}' AND t.status IN ('FINISHED','ON_TRIP') AND CAST(t.hub_id AS VARCHAR) IN (${ids})
GROUP BY t.hub_id, t.driver_id, t.driver_name`;
  const rows = await dataApiQuery(sql);
  const out = {}; HUBS.forEach(h => { out[h.id] = []; });
  rows.forEach(r => {
    const h = String(r.hub_id); if (!out[h]) return;
    out[h].push({ id: String(r.driver_id || ''), name: String(r.driver_name || '').trim(), ganGiao: +r.gan_giao || 0, ganLay: +r.gan_lay || 0, gtc: +r.gtc || 0, ltc: +r.ltc || 0 });
  });
  return out;
}

// Dự phòng khi Data API lỗi/hết hạn mức: đọc gtc_live.json (Action quét 30'/lần, đã commit) — có gán giao/lấy + GTC nhưng KHÔNG có LTC (ltc = null)
function driversFromLive() {
  const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8'));
  if (j.tripBlocked) throw new Error('gtc_live.json đang giữ số cũ (tripBlocked)');
  const out = {}; HUBS.forEach(h => { out[h.id] = null; });
  (j.bc || []).forEach(b => {
    const h = HUBS.find(x => x.name === b.bc); if (!h) return;
    out[h.id] = (b.nv || []).map(n => ({ id: String(n.id || ''), name: String(n.nv || '').trim(), ganGiao: n.ganGiao || 0, ganLay: n.ganLay || 0, gtc: n.gtc || 0, ltc: null }));
  });
  return { drivers: out, at: j.updatedAt };
}

// Chưa gán (get-general-info, chưa có chuyến) — cùng định nghĩa dashboard: DELIVER + DELIVER_PRIORITY (từ 18h loại mốc 0-6h)
async function chuaGanOf(hubId) {
  const j = await apiStrict('/api/core/oss/v1/report/get-general-info', { hub_ids: [hubId], view_mode: 'CLIENT', order_type: 'DAILY_TRIP_NONE' });
  let n = 0;
  (((j.data[0] || {}).general_infos) || []).forEach(g => {
    if (!/^DELIVER/.test(g.order_type)) return;
    const tot = g.total_order || 0; let u6 = 0;
    (g.order_inventories || []).forEach(x => { if (x.duration === '0_6') u6 += x.total_order || 0; });
    n += EXCL06 ? (tot - u6) : tot;
  });
  return n;
}

// Backlog (đại nhân chốt 08/12: lấy TẤT CẢ mốc từ 0-6h trở lên, gồm cả LẤY): Luân chuyển giao + Luân chuyển trả (get-backlog-transport-info, cộng 3 kiểu đóng kiện)
// · hàng LẤY (PICK/PICKING) + hàng TRẢ Shop (RETURN/RETURNING) (get-general-info, cộng 3 trạng thái chuyến) — cùng cách tonLC (p55) nhưng KHÔNG cắt mốc <36h/<48h
const ALL_B = ['0_6', '6_12', '12_24', '24_36', '36_48', '48_72', '72_96', '96_120', '120_192', '192'];
const STATES3 = ['DAILY_TRIP_NONE', 'DAILY_TRIP_COMPLETED', 'DAILY_TRIP_IN_PROGRESS'];
const bk = (inv, list) => list.map(b => (inv || []).filter(x => x.duration === b).reduce((s, x) => s + (x.total_order || 0), 0));
const add = (a, b) => a.map((v, i) => v + b[i]);
async function backlogOf(hubId) {
  let lcGiao = ALL_B.map(() => 0), lcTra = ALL_B.map(() => 0), lay = ALL_B.map(() => 0), traShop = ALL_B.map(() => 0);
  for (const pt of ['UNPACKED', 'PACKED', 'NO_NEED_TO_PACK']) {
    const j = await apiStrict('/api/core/oss/v1/report/get-backlog-transport-info', { hub_ids: [hubId], packing_type: pt });
    for (const g of ((j.data[0] || {}).general_infos || [])) {
      if (g.order_type === 'TRANSPORT_DELIVERY') lcGiao = add(lcGiao, bk(g.order_inventories, ALL_B));
      else if (g.order_type === 'TRANSPORT_RETURN') lcTra = add(lcTra, bk(g.order_inventories, ALL_B));
    }
  }
  for (const st of STATES3) {
    const j = await apiStrict('/api/core/oss/v1/report/get-general-info', { hub_ids: [hubId], view_mode: 'CLIENT', order_type: st });
    for (const g of ((j.data[0] || {}).general_infos || [])) {
      if (/^PICK/.test(g.order_type)) lay = add(lay, bk(g.order_inventories, ALL_B));
      else if (/^RETURN/.test(g.order_type)) traShop = add(traShop, bk(g.order_inventories, ALL_B));
    }
  }
  return { lcGiao, lcTra, lay, traShop };
}

// Thâm niên: cột E sheet Luong_NVBC (qua Vercel /api/nv-thamnien — job không đăng nhập Google được). Lỗi → null (ảnh ghi "—", không bịa)
async function loadTenure() {
  try {
    const r = await fetch('https://th-ng-2.vercel.app/api/nv-thamnien?t=' + Date.now());
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); if (!j.ok) throw new Error(j.error || 'not ok');
    return j.tn || {};
  } catch (e) { console.error('[tham-nien] LOI:', String(e && e.message || e).slice(0, 150)); return null; }
}

(async () => {
  const doc = { generatedAt: new Date().toISOString(), day: DAY_ISO, hourVN: HOUR, minuteVN: nowVN.getUTCMinutes(), excl06: EXCL06, source: null, sourceNote: '', errs: [], hubs: [] };
  console.log(`[bc2] ngay=${DAY_ISO} gio VN=${HOUR}:${String(nowVN.getUTCMinutes()).padStart(2, '0')} excl06=${EXCL06}`);

  // 1) tài xế: Data API → dự phòng gtc_live.json
  let drivers = null;
  if (DATA_TOKEN) {
    try { drivers = await loadDrivers(); doc.source = 'data-api'; doc.sourceNote = 'Data API (số chuyến đi trễ ~30 phút so với thực tế)'; console.log('[bc2] Data API OK'); }
    catch (e) { console.error('[bc2] Data API LOI → dùng gtc_live.json:', String(e && e.message || e).slice(0, 160)); doc.errs.push('Data API: ' + String(e && e.message || e).slice(0, 120)); }
  } else doc.errs.push('chưa có DATA_API_TOKEN');
  if (!drivers) {
    try { const d = driversFromLive(); drivers = d.drivers; doc.source = 'gtc_live'; doc.sourceNote = 'gtc_live.json lúc ' + d.at + ' (không có LTC)'; }
    catch (e) { doc.errs.push('gtc_live: ' + String(e && e.message || e).slice(0, 120)); drivers = {}; }
  }
  const tenure = await loadTenure();

  // 2) từng BC: chưa gán + backlog
  for (const h of HUBS) {
    const o = { id: h.id, name: h.name, drivers: drivers[h.id] || null, chuaGan: null, backlog: null, err: [] };
    if (!o.drivers) o.err.push('không có số liệu tài xế');
    try { o.chuaGan = await chuaGanOf(h.id); } catch (e) { o.err.push('chưa gán: ' + String(e && e.message || e).slice(0, 100)); if (e.fatal) throw e; }
    try { o.backlog = await backlogOf(h.id); } catch (e) { o.err.push('backlog: ' + String(e && e.message || e).slice(0, 100)); if (e.fatal) throw e; }
    if (o.drivers) {
      o.drivers = o.drivers.filter(d => d.ganGiao > 0 || d.ganLay > 0 || d.gtc > 0 || (d.ltc || 0) > 0)
        .map(d => ({ ...d, tn: tenure ? (tenure[d.id] || null) : null }))
        .sort((a, b) => b.gtc - a.gtc || b.ganGiao - a.ganGiao);
    }
    doc.hubs.push(o);
    console.log(`[bc2] ${h.name}: ${o.drivers ? o.drivers.length + ' NV' : 'KHONG CO NV'} · chua gan=${o.chuaGan} · backlog=${o.backlog ? 'OK' : 'LOI'}${o.err.length ? ' · loi: ' + o.err.join(' | ') : ''}`);
  }
  doc.tenureOk = !!tenure;
  fs.writeFileSync(path.join(ROOT, 'bc2_vdct_data.json'), JSON.stringify(doc));
  console.log('[bc2] ghi bc2_vdct_data.json xong');
})().catch(e => { console.error('[bc2] LOI NGHIEM TRONG:', String(e && e.message || e)); process.exit(2); });
