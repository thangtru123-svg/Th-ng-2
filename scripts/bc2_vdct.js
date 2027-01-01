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
const HUBS = [{ id: '23157000', name: '(QNI) Vân Đồn 1' }, { id: '23157001', name: '(QNI) Cô Tô 1' }, { id: '20857000', name: '(LSO) Hữu Lũng' }, { id: '21993000', name: '(LSO) Tam Thanh' }];   // Hữu Lũng thêm 21/12 → nhóm riêng "Bưu Cục Hữu Lũng - Lạng Sơn" (-5327270728); Tam Thanh thêm 01/01/2027 → nhóm riêng (-5576510897)
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ----- giờ VN (UTC+7) -----
const nowVN = new Date(Date.now() + 7 * 3600 * 1000);
const HOUR = nowVN.getUTCHours();
// Khung 23h30 có thể chạy trễ qua 00h → vẫn tính ngày HÔM TRƯỚC (cùng cách pull_gtc.js COD_ONLY)
const dayVN = (HOUR < 6) ? new Date(nowVN.getTime() - 86400000) : nowVN;
const DAY_ISO = process.env.DAY_ISO || dayVN.toISOString().slice(0, 10);       // DAY_ISO chỉ để kiểm đối chiếu ngày cũ
// Luật CHƯA GÁN (đại nhân chốt 09/12): KHÔNG tính đơn NHẬP SAU 15h. GHN chỉ cho số theo MỐC TUỔI hàng (0-6h, 6-12h, 12-24h…), không có giờ nhập từng đơn
// (tra từng đơn phải gọi /api/lastmile/* — bị khoá chữ ký reqsig từ máy chủ) → làm theo mốc: tại thời điểm T, đơn nhập sau 15h có tuổi < A = T − 15h.
//  · mốc nằm TRỌN trong [0, A) → loại hẳn (chắc chắn nhập sau 15h)
//  · mốc bị A cắt ngang → lẫn đơn trước/sau 15h: loại nếu A ≥ điểm giữa mốc (quá nửa mốc nhập sau 15h), ngược lại giữ — sai số tối đa nửa mốc, ghi rõ trong ảnh
const CUT_HOUR = 15;
const T_DEC = HOUR + nowVN.getUTCMinutes() / 60 + (HOUR < 6 ? 24 : 0);
const A_AGE = T_DEC - CUT_HOUR;   // ≤ 0 (trước 15h) → chưa có đơn nào nhập sau 15h → không loại gì
const EDGE = { '0_6': [0, 6], '6_12': [6, 12], '12_24': [12, 24], '24_36': [24, 36], '36_48': [36, 48], '48_72': [48, 72], '72_96': [72, 96], '96_120': [96, 120], '120_192': [120, 192], '192': [192, 1e9] };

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
  for (let k = 0; k < 5; k++) {   // 25/12 21h: mạng GitHub→Data API đứt >1 phút, 3 lần thử/nghỉ 1,5–3s là không đủ → 5 lần, nghỉ 4/8/12/16s
    try { r = await fetch(DATA_BASE + '/api/v2/queries', { method: 'POST', headers: H, body: JSON.stringify({ sql }) }); break; }
    catch (e) { if (k === 4) throw new Error('DATA_API_NETWORK ' + (e && e.message)); await sleep(4000 * (k + 1)); }
  }
  if (r.status === 401 || r.status === 403) throw new Error('DATA_API_AUTH HTTP ' + r.status);
  if (r.status === 429) throw new Error('DATA_API_QUOTA (429)');
  if (!r.ok) throw new Error('DATA_API_SUBMIT HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  console.log('[dq] quota còn ' + r.headers.get('x-quota-remaining') + ' :: ' + String(sql).replace(/\s+/g, ' ').slice(0, 75));   // đo số lượt mỗi câu truy vấn (02/01/2027)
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

// ===== TỒN KHO (chưa gán + backlog LC giao/trả + hàng lấy + Trả Shop): từ Data API bảng sr_iceberg.ops.dtm_ops_backlog_order (IT cấp 10/12) =====
// Từ 09/12 GHN chặn gọi tự động nhanh-api (/api/core/oss/* → 403 reqsig_blocked_user_agent) nên chuyển sang bảng này (ảnh chụp tồn theo từng đơn, có anchor_time + aging_h).
// Đối chiếu 10/12 00:40 với nhanh-api cũ: Vân Đồn 1 chưa gán 424/424, khớp từng mốc; LC giao/hàng lấy/Trả Shop ±vài đơn do lệch thời điểm chụp.
//   chưa gán = backlog_type DELIVER trừ action START_DELIVERY_TRIP (đã lên chuyến — khớp DAILY_TRIP_IN_PROGRESS của hub 20952000: 84/84)
//   LC giao = TRANSPORT_DELIVERY · LC trả = TRANSPORT_RETURN · hàng lấy = PICK · Trả Shop = RETURN; mốc tuổi theo aging_h (giờ).
// Luật 15h: loại đơn có anchor_time > 15:00 ngày báo cáo (chính xác từng đơn, thay cho luật mốc tuổi xấp xỉ cũ).
const ALL_B = ['0_6', '6_12', '12_24', '24_36', '36_48', '48_72', '72_96', '96_120', '120_192', '192'];
const B_EDGE = [6, 12, 24, 36, 48, 72, 96, 120, 192];
const bIdx = (h) => { h = +h || 0; let i = 0; while (i < B_EDGE.length && h >= B_EDGE[i]) i++; return i; };
let BL = null; // { at, byHub: { hubId: rows[] } }
async function loadBacklogSnapshot() {
  if (!DATA_TOKEN) throw new Error('chưa có DATA_API_TOKEN');
  const ids = HUBS.map(h => String(+h.id)).join(',');
  const rows = await dataApiQuery(`SELECT location_id, order_code, client_group, status, backlog_type, action, aging_h, CAST(anchor_time AS VARCHAR) AS anchor_time, CAST(snapshot_time AS VARCHAR) AS snapshot_time FROM sr_iceberg.ops.dtm_ops_backlog_order WHERE location_id IN (${ids})`);
  if (!rows.length) throw new Error('bảng dtm_ops_backlog_order trả 0 dòng cho các BC (chưa có ảnh chụp?)');
  const byHub = {}; let at = '';
  rows.forEach(r => { const k = String(r.location_id); (byHub[k] = byHub[k] || []).push(r); if (String(r.snapshot_time) > at) at = String(r.snapshot_time); });
  return { at, byHub };
}
function chuaGanOf(hubId) {
  const rows = ((BL && BL.byHub[String(hubId)]) || []).filter(r => r.backlog_type === 'DELIVER' && r.action !== 'START_DELIVERY_TRIP');
  const cutStr = `${DAY_ISO} ${String(CUT_HOUR).padStart(2, '0')}:00:00`;
  const exclRows = A_AGE > 0 ? rows.filter(r => String(r.anchor_time) > cutStr) : [];
  const exclSet = new Set(); exclRows.forEach(r => exclSet.add(ALL_B[bIdx(r.aging_h)]));
  const failed = rows.filter(r => /^DELIVER_FAILED/.test(r.action || '')).length;
  return { kept: rows.length - exclRows.length, total: rows.length, excluded: exclRows.length, exclB: ALL_B.filter(b => exclSet.has(b)), straddle: [], failed };
}
function backlogOf(hubId) {
  const rows = (BL && BL.byHub[String(hubId)]) || [];
  const mk = (type) => { const v = ALL_B.map(() => 0); rows.filter(r => r.backlog_type === type).forEach(r => { v[bIdx(r.aging_h)]++; }); return v; };
  return { lcGiao: mk('TRANSPORT_DELIVERY'), lcTra: mk('TRANSPORT_RETURN'), lay: mk('PICK'), traShop: mk('RETURN') };
}

// Danh sách MÃ ĐƠN tồn từ mốc 12-24h trở lên (aging_h ≥ 12) của LC giao / LC trả / Trả Shop — bắn kèm file Excel mỗi lần (đại nhân đặt 21/12).
// Chỉ nằm trong bc2_vdct_data.json trên máy chạy Actions (KHÔNG commit — repo công khai), rồi bc2_vdct_send.py dựng xlsx gửi Telegram.
const MIN_AGE_H = 12;
const MIN_AGE_BY_HUB = { '21993000': 0 };   // Tam Thanh: đại nhân đặt 02/01/2027 lấy mã đơn từ mốc 0-6h trở đi (các BC khác vẫn từ 12h)
function ordersOf(hubId) {
  const rows = (BL && BL.byHub[String(hubId)]) || [];
  const mk = (type) => rows.filter(r => r.backlog_type === type && (+r.aging_h || 0) >= (MIN_AGE_BY_HUB[String(hubId)] ?? MIN_AGE_H))
    .map(r => [String(r.order_code || ''), +r.aging_h || 0, String(r.client_group || ''), String(r.status || '')]).filter(x => x[0]).sort((x, y) => y[1] - x[1]);
  return { lcGiao: mk('TRANSPORT_DELIVERY'), lcTra: mk('TRANSPORT_RETURN'), traShop: mk('RETURN') };
}

// NV cập nhật chuyến GẦN NHẤT của từng đơn tồn (bảng tripitem: update_user_id/name, lấy dòng last_updated_time mới nhất trong 10 ngày). Đơn chưa từng lên chuyến → không có (để "—").
// KHÔNG phải "thao tác cuối cùng" theo nghĩa GHN (quét kho/đóng kiện không ghi ở đây). Lỗi → null (KHÔNG bịa).
async function loadOrderUsers(codes) {
  const out = {}; const uniq = [...new Set(codes)].filter(c => /^[A-Za-z0-9_\-]+$/.test(c));
  for (let i = 0; i < uniq.length; i += 400) {
    const list = uniq.slice(i, i + 400).map(c => `'${c}'`).join(',');
    const rows = await dataApiQuery(`SELECT order_code, update_user_id, update_user_name FROM (SELECT order_code, update_user_id, update_user_name, ROW_NUMBER() OVER (PARTITION BY order_code ORDER BY last_updated_time DESC) AS rn FROM sr_clean.lastmile__lastmile_trip_v2__tripitem WHERE dt >= DATE_SUB(CURRENT_DATE(), 10) AND update_user_name IS NOT NULL AND update_user_name <> '' AND order_code IN (${list})) z WHERE rn = 1`);
    for (const r of rows) out[String(r.order_code)] = { id: String(r.update_user_id || ''), name: String(r.update_user_name || '') };
  }
  return out;
}

// ===== BÁO CÁO BACKLOG THEO AM (đại nhân đặt 02/01/2027, topic "Báo cáo 22h hàng ngày"): LC giao + LC trả từ mốc 36h · Trả Shop từ mốc 48h, gộp theo AM, 32 BC LSO+QNI =====
// Chạy khi lượt chạy rơi vào khung 23:00–23:29 VN (hoặc có cờ data_bc2/b36_demo.json = gửi mẫu riêng @thangvohinh). Lỗi → ghi err, KHÔNG đổi thành 0.
async function b36Collect() {
  const out = { at: null, day: DAY_ISO, hourVN: HOUR, minuteVN: nowVN.getUTCMinutes(), hubs: [], err: null };
  try {
    const live = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8'));
    const hubs = ((live.tonLC || {}).hubs || []).filter(h => h.hubId && h.am).map(h => ({ id: String(h.hubId), name: h.name, am: h.am, tinh: h.tinh }));
    if (!hubs.length) throw new Error('gtc_live.json không có danh sách BC/AM');
    if (!DATA_TOKEN) throw new Error('chưa có DATA_API_TOKEN');
    const ids = hubs.map(h => h.id).join(',');
    const rows = await withNetRetry(() => dataApiQuery(`SELECT location_id, backlog_type, COUNT(*) AS n FROM sr_iceberg.ops.dtm_ops_backlog_order WHERE location_id IN (${ids}) AND ((backlog_type IN ('TRANSPORT_DELIVERY','TRANSPORT_RETURN') AND aging_h >= 36) OR (backlog_type = 'RETURN' AND aging_h >= 48)) GROUP BY location_id, backlog_type`), 'backlog AM');
    const snap = await withNetRetry(() => dataApiQuery(`SELECT CAST(MAX(snapshot_time) AS VARCHAR) AS t FROM sr_iceberg.ops.dtm_ops_backlog_order`), 'snapshot');
    out.at = snap[0] && (snap[0].t || Object.values(snap[0])[0]) || null;
    const M = {}; for (const r of rows) { const k = String(r.location_id); (M[k] = M[k] || {})[r.backlog_type] = +r.n || 0; }
    out.hubs = hubs.map(h => ({ ...h, giao: (M[h.id] || {}).TRANSPORT_DELIVERY || 0, tra: (M[h.id] || {}).TRANSPORT_RETURN || 0, shop: (M[h.id] || {}).RETURN || 0 }));
    console.log(`[b36] OK ${hubs.length} BC, ảnh chụp ${out.at}`);
  } catch (e) { out.err = String(e && e.message || e).slice(0, 200); console.error('[b36] LỖI:', out.err); }
  fs.writeFileSync(path.join(ROOT, 'b36_data.json'), JSON.stringify(out));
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

// thử lại cả lượt quét khi lỗi MẠNG (không thử lại lỗi token/quota/SQL để khỏi tốn quota)
async function withNetRetry(fn, label, n = 3, waitMs = 20000) {
  for (let k = 1; ; k++) {
    try { return await fn(); }
    catch (e) { const m = String((e && e.message) || e); if (!m.includes('DATA_API_NETWORK') || k >= n) throw e; console.error(`[bc2] ${label} lỗi mạng (lượt ${k}/${n}) → chờ ${waitMs / 1000}s thử lại`); await sleep(waitMs); }
  }
}

(async () => {
  const doc = { generatedAt: new Date().toISOString(), day: DAY_ISO, hourVN: HOUR, minuteVN: nowVN.getUTCMinutes(), cutHour: CUT_HOUR, ageCut: Math.max(0, +A_AGE.toFixed(2)), source: null, sourceNote: '', errs: [], hubs: [] };
  console.log(`[bc2] ngay=${DAY_ISO} gio VN=${HOUR}:${String(nowVN.getUTCMinutes()).padStart(2, '0')} cat15h: tuoi<${Math.max(0, +A_AGE.toFixed(2))}h`);

  // 1) tài xế: Data API → dự phòng gtc_live.json
  let drivers = null;
  if (DATA_TOKEN) {
    try { drivers = await withNetRetry(loadDrivers, 'quét tài xế'); doc.source = 'data-api'; doc.sourceNote = 'Data API (số chuyến đi trễ ~30 phút so với thực tế)'; console.log('[bc2] Data API OK'); }
    catch (e) { console.error('[bc2] Data API LOI → dùng gtc_live.json:', String(e && e.message || e).slice(0, 160)); doc.errs.push('Data API: ' + String(e && e.message || e).slice(0, 120)); }
  } else doc.errs.push('chưa có DATA_API_TOKEN');
  if (!drivers) {
    try { const d = driversFromLive(); drivers = d.drivers; doc.source = 'gtc_live'; doc.sourceNote = 'gtc_live.json lúc ' + d.at + ' (không có LTC)'; }
    catch (e) { doc.errs.push('gtc_live: ' + String(e && e.message || e).slice(0, 120)); drivers = {}; }
  }
  const tenure = await loadTenure();

  // 2) tồn kho từ Data API (1 truy vấn cho cả 3 BC) rồi từng BC: chưa gán + backlog
  let BL_ERR = '';
  try { BL = await withNetRetry(loadBacklogSnapshot, 'quét tồn kho'); doc.backlogAt = BL.at; console.log('[bc2] backlog Data API OK — ảnh chụp ' + BL.at); } catch (e) { BL = null; BL_ERR = String(e && e.message || e).slice(0, 160); doc.errs.push('Tồn kho Data API: ' + BL_ERR); console.error('[bc2] Tồn kho Data API LOI: ' + BL_ERR); }
  for (const h of HUBS) {
    const o = { id: h.id, name: h.name, drivers: drivers[h.id] || null, chuaGan: null, backlog: null, err: [] };
    if (!o.drivers) o.err.push('không có số liệu tài xế');
    if (BL) { const cg = chuaGanOf(h.id); o.chuaGan = cg.kept; o.chuaGanInfo = cg; o.backlog = backlogOf(h.id); o.orders = ordersOf(h.id); } else { o.err.push('chưa gán/backlog: ' + BL_ERR); }
    if (o.drivers) {
      o.drivers = o.drivers.filter(d => d.ganGiao > 0 || d.ganLay > 0 || d.gtc > 0 || (d.ltc || 0) > 0)
        .map(d => ({ ...d, tn: tenure ? (tenure[d.id] || null) : null }))
        .sort((a, b) => b.gtc - a.gtc || b.ganGiao - a.ganGiao);
    }
    doc.hubs.push(o);
    console.log(`[bc2] ${h.name}: ${o.drivers ? o.drivers.length + ' NV' : 'KHONG CO NV'} · chua gan=${o.chuaGan}${o.chuaGanInfo && o.chuaGanInfo.excluded ? ' (da loai ' + o.chuaGanInfo.excluded + ' don nhap sau 15h)' : ''} · backlog=${o.backlog ? 'OK' : 'LOI'}${o.err.length ? ' · loi: ' + o.err.join(' | ') : ''}`);
  }
  // NV cập nhật chuyến gần nhất cho từng mã đơn tồn (gắn vào o.orders[loại][i][4..5]); lỗi thì bỏ qua (cột để "—")
  try {
    const allC = []; for (const o of doc.hubs) if (o.orders) for (const k of Object.keys(o.orders)) o.orders[k].forEach(x => allC.push(x[0]));
    if (DATA_TOKEN && allC.length) {
      const U = await withNetRetry(() => loadOrderUsers(allC), 'NV cập nhật chuyến'); let hit = 0;
      for (const o of doc.hubs) if (o.orders) for (const k of Object.keys(o.orders)) o.orders[k].forEach(x => { const u = U[x[0]]; x[4] = u ? u.name : ''; x[5] = u ? u.id : ''; if (u) hit++; });
      console.log(`[bc2] NV cập nhật chuyến: ${hit}/${allC.length} đơn có tên`);
    }
  } catch (e) { console.error('[bc2] NV cập nhật chuyến LỖI (bỏ qua):', String(e && e.message || e).slice(0, 150)); }
  const _mm = HOUR * 60 + nowVN.getUTCMinutes();
  if ((_mm >= 1380 && _mm < 1410) || fs.existsSync(path.join(ROOT, 'data_bc2', 'b36_demo.json'))) await b36Collect();   // khung 23:00–23:29 = báo cáo backlog theo AM (bắn topic 23h)
  doc.tenureOk = !!tenure;
  fs.writeFileSync(path.join(ROOT, 'bc2_vdct_data.json'), JSON.stringify(doc));
  console.log('[bc2] ghi bc2_vdct_data.json xong');
})().catch(e => { console.error('[bc2] LOI NGHIEM TRONG:', String(e && e.message || e)); process.exit(2); });
