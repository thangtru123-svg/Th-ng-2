// pull_gtc.js — kéo GTC realtime toàn Vùng XBG (100 bưu cục) từ nhanh.ghn.vn
// Chạy trên GitHub Actions (Node 20, global fetch). Token: env GHN_SESSION.
// Output: gtc_live.json (số hiện tại) + nối 1 dòng vào gtc_history.json (để so cùng giờ hôm qua).
// Logic mirror ns_run.js (bản trình duyệt đã chạy ổn): GTC = isSucceeded của chuyến TẠO hôm nay (bỏ carry).
'use strict';
const fs = require('fs');
const path = require('path');

const SES = process.env.GHN_SESSION;
if (!SES) { console.error('THIEU env GHN_SESSION'); process.exit(1); }
const BASE = 'https://nhanh-api.ghn.vn';
const ROOT = path.join(__dirname, '..');
const COD_ONLY = process.env.COD_ONLY === '1'; // chế độ "chốt COD" 23h30/23h45: chỉ quét COD (GTB + chưa chốt) của 2 tỉnh Lạng Sơn + Quảng Ninh → cod_chot.json
const COD_TINH = ['Lạng Sơn', 'Quảng Ninh'];
let HUBS = JSON.parse(fs.readFileSync(path.join(ROOT, 'hub_map_bc.json'), 'utf8'));
if (COD_ONLY) HUBS = HUBS.filter(h => COD_TINH.includes(h.tinh));

// ----- thời gian VN (UTC+7) -----
let nowVN = new Date(Date.now() + 7 * 3600 * 1000); // dịch sang giờ VN
if (COD_ONLY && nowVN.getUTCHours() < 6) nowVN = new Date(nowVN.getTime() - 86400000); // job chốt 23h30/23h45 bị GitHub trễ qua 00h → vẫn tính ngày hôm trước
function idxOf(d) { return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate(); }
const TODAY = idxOf(nowVN);
const YD = idxOf(new Date(nowVN.getTime() - 86400000));
const HOUR = nowVN.getUTCHours();
const MIN = nowVN.getUTCMinutes();
const EXCL06 = HOUR >= 18; // 6h-18h giữ 0-6h; sau 18h loại

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let AUTH_BAD = 0, AUTH_OK = 0, NET_FAIL = 0; // số phản hồi "không có quyền" / số phản hồi có data / số lượt gọi hỏng mạng (fetch throw hết cả 5 lần thử — KHÔNG phải server trả về rỗng thật)
async function api(p, body, tries = 5) {
  for (let k = 0; k < tries; k++) {
    try {
      const r = await fetch(BASE + p, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + SES },
        body: JSON.stringify(body)
      });
      if (r.status === 401 || r.status === 403) {
        let bt = ''; let bj = null; try { bt = await r.text(); bj = JSON.parse(bt); } catch (e) {}
        // GHN thêm lớp chống truy cập tự động (reqsig) riêng cho /api/lastmile/trip/* — KHÁC với token hết hạn/hỏng.
        // Phân biệt để không coi "bị khoá reqsig" là "token chết" (tránh dừng toàn bộ script oan khi token vẫn sống).
        if (bj && typeof bj.code === 'string' && /reqsig/i.test(bj.code)) {
          if (!globalThis.__RSLOG) { globalThis.__RSLOG = 1; console.error(`[reqsig-debug] HTTP ${r.status} path=${p} body=${bt.replace(/\s+/g, ' ').slice(0, 300)} | secret len=${SES.length} parts=${SES.split('.').length}`); }
          throw Object.assign(new Error('REQSIG'), { reqsig: true });
        }
        console.error(`[auth-debug] HTTP ${r.status} path=${p} body=${bt.replace(/\s+/g, ' ').slice(0, 200)} | secret len=${SES.length} hasSpace=${/\s/.test(SES)} hasQuote=${/["']/.test(SES)} parts=${SES.split('.').length}`);
        throw Object.assign(new Error('AUTH'), { auth: true });
      }
      if (r.status === 429) { await sleep(500 * (k + 1)); continue; }
      const jj = await r.json();
      // token hết hạn/hỏng: GHN trả HTTP 400 {code:1004|401, data:null} (KHÔNG phải 401/403) → đếm để cuối bước quét biết, tránh ghi đè số thật bằng số 0
      if (jj && (jj.code === 1003 || jj.code === 1004 || jj.code === 401) && (jj.data === null || jj.data === undefined)) AUTH_BAD++; // 1003 = "Token is not alive", 1004/401 = không có quyền
      else if (jj && jj.data != null) AUTH_OK++;
      return jj;
    } catch (e) {
      if (e.auth || e.reqsig) throw e;
      await sleep(300 * (k + 1));
    }
  }
  // Hết cả "tries" lần mà KHÔNG lần nào return được (luôn throw ở catch) → lỗi MẠNG (DNS/timeout/ECONNREFUSED...),
  // KHÔNG phải server trả lời hợp lệ 0 kết quả. Trả {data:[]} để code gọi không vỡ, nhưng đếm riêng để
  // không bị coi là "quét xong, đúng là 0 đơn" (xem check AUTH_BAD/NET_FAIL phía dưới trước khi ghi đè file).
  NET_FAIL++;
  return { data: [] };
}

/* ===== DATA API (kho dữ liệu GHN, SQL StarRocks) — nguồn chuyến đi CHÍNH THỨC thay API /lastmile/trip/* bị khoá reqsig =====
   · Token: biến môi trường DATA_API_TOKEN (GitHub Secret) — KHÔNG ghi vào mã nguồn, KHÔNG in ra log.
   · Mỗi lần quét dùng 2 câu SQL (2 request trừ quota; /next không tính): ① tổng hợp theo hub × tài xế  ② đơn COD ≥ 1tr + đơn TTS COD<50k + chuyến treo qua ngày.
   · Phạm vi token: 35 hub Vùng XBG (gồm đủ 32 BC Lạng Sơn + Quảng Ninh). Dữ liệu trễ ~30 phút so với thực tế.
   · COD lấy từ cột collect_amount (varchar → CAST DOUBLE). ⚠️ Trước 22/11 cột này TRỐNG (chỉ contact_have_to_collect_amount ~3% đơn → thiếu ~85%); Data Team đã nạp đủ (cả lịch sử) ngày 22/11 — nếu số COD tụt bất thường (<~400 GTB≥1tr/ngày) hãy kiểm lại cột này trước. */
const DATA_TOKEN = (process.env.DATA_API_TOKEN || '').trim();
const DATA_BASE = (process.env.DATA_API_BASE || 'https://data-api-provider.ghn.vn').replace(/\/+$/, '');
const TODAY_ISO = `${String(TODAY).slice(0, 4)}-${String(TODAY).slice(4, 6)}-${String(TODAY).slice(6, 8)}`;
const WH_CACHE = (() => { try { const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8')).whNames; if (j && j.names) return { updated: String(j.updated || ''), names: { ...j.names } }; } catch (e) {} return { updated: '', names: {} }; })();
let DA = null; // {drivers,cod,hang,...} khi đọc được Data API; null → dùng đường cũ (API nhanh.ghn.vn) / giữ số lần quét trước

let LAST_QUOTA = null;
async function dataApiQuery(sql, maxMs = 240000) {
  const t0 = Date.now(), H = { 'Authorization': 'Bearer ' + DATA_TOKEN, 'Content-Type': 'application/json' };
  let r;
  // 02/01/2027: 429 luc 23h30 la gioi han tam thoi (lan chay sau 9 phut van con quota ~281) → cho roi thu lai, khong bo cuoc ngay
  for (let k = 0; k < 5; k++) {
    try { r = await fetch(DATA_BASE + '/api/v2/queries', { method: 'POST', headers: H, body: JSON.stringify({ sql }) }); }
    catch (e) { if (k === 4) throw new Error('DATA_API_NETWORK ' + (e && e.message)); console.warn(`[dq] loi mang, thu lai (${k + 1}/4)`); await sleep(5000 * (k + 1)); continue; }
    if (r.status === 429 && k < 4) {
      const ra = +r.headers.get('retry-after');
      const w = (isFinite(ra) && ra > 0 ? Math.min(ra, 90) : 15 * (k + 1)) * 1000;
      console.warn(`[dq] 429 — cho ${w / 1000}s roi thu lai (${k + 1}/4)`); await sleep(w); continue;
    }
    break;
  }
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error('DATA_API_AUTH HTTP ' + r.status), { dataAuth: true });
  if (r.status === 429) throw Object.assign(new Error('DATA_API_QUOTA (429)'), { dataQuota: true });
  if (!r.ok) throw new Error('DATA_API_SUBMIT HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const quota = r.headers.get('x-quota-remaining');
  if (quota != null && isFinite(+quota)) LAST_QUOTA = +quota;   // nhớ hạn mức còn lại để lượt sau biết mà tiết kiệm (ghi vào gtc_live.json.quotaLeft)
  console.log('[dq] quota còn ' + quota + ' :: ' + String(sql).replace(/\s+/g, ' ').slice(0, 75));   // đo số lượt mỗi câu truy vấn (02/01/2027, tối ưu hạn mức) — chỉ in đầu câu SQL, không in dữ liệu
  const b = await r.json(); const qid = b.queryId;
  const cols = (b.schema || []).map(c => c.name); const raw = (b.rows || []).slice();
  let more = !!b.hasMore, wait = 1000;
  while (more) {
    if (Date.now() - t0 > maxMs) throw new Error('DATA_API_TIMEOUT');
    const rn = await fetch(`${DATA_BASE}/api/v2/queries/${qid}/next`, { headers: { 'Authorization': 'Bearer ' + DATA_TOKEN } });
    if (rn.status === 503 || rn.status === 409) { await sleep(400); continue; }   // bận: gọi lại CÙNG /next (không nhảy con trỏ)
    if (!rn.ok) throw new Error('DATA_API_NEXT HTTP ' + rn.status + ' ' + (await rn.text()).slice(0, 200));
    const nb = await rn.json();
    if (!cols.length && nb.schema) nb.schema.forEach(c => cols.push(c.name));
    const got = nb.rows || []; raw.push(...got); more = !!nb.hasMore;
    if (more && !got.length) { await sleep(wait); wait = Math.min(wait * 1.6, 10000); } else wait = 1000;
  }
  return { rows: raw.map(a => Object.fromEntries(cols.map((c, i) => [c, a[i]]))), quota };
}

async function loadTripDataFromApi() {
  const T = 'sr_clean.lastmile__lastmile_trip_v2__trip', I = 'sr_clean.lastmile__lastmile_trip_v2__tripitem';
  const d0 = new Date(Date.UTC(+String(TODAY).slice(0, 4), +String(TODAY).slice(4, 6) - 1, +String(TODAY).slice(6, 8)) - 30 * 86400000).toISOString().slice(0, 10);
  const q1 = `SELECT t.hub_id AS hub_id, t.driver_id AS driver_id, t.driver_name AS driver_name,
 COUNT(DISTINCT t.trip_code) AS n_trip,
 COUNT(DISTINCT CASE WHEN t.status = 'ON_TRIP' THEN t.trip_code END) AS n_chua_xong,
 SUM(CASE WHEN i.type = 'DELIVER' THEN 1 ELSE 0 END) AS gan_giao,
 SUM(CASE WHEN i.type = 'DELIVER' AND i.is_succeeded THEN 1 ELSE 0 END) AS gtc,
 SUM(CASE WHEN i.type = 'PICK' THEN 1 ELSE 0 END) AS gan_lay,
 SUM(CASE WHEN i.type = 'DELIVER' AND i.order_code LIKE 'VNGH%' THEN 1 ELSE 0 END) AS tts_da,
 SUM(CASE WHEN i.type = 'DELIVER' AND i.order_code LIKE 'VNGH%' AND i.is_succeeded THEN 1 ELSE 0 END) AS tts_gtc
FROM ${T} t LEFT JOIN ${I} i ON i.trip_code = t.trip_code AND i.dt = t.dt
WHERE t.dt = '${TODAY_ISO}' AND t.status IN ('FINISHED','ON_TRIP')
GROUP BY t.hub_id, t.driver_id, t.driver_name`;
  const q2 = `SELECT 'cod' AS kind, t.hub_id AS hub_id, t.driver_id AS driver_id, t.driver_name AS driver_name, i.order_code AS code, CAST(i.collect_amount AS DOUBLE) AS cod, CAST(i.is_updated AS INT) AS upd, CAST(i.is_succeeded AS INT) AS ok, i.fail_code AS fail_code, i.fail_note AS fail_note, CAST(t.dt AS VARCHAR) AS d
FROM ${I} i JOIN ${T} t ON i.trip_code = t.trip_code AND i.dt = t.dt
WHERE t.dt = '${TODAY_ISO}' AND t.status IN ('FINISHED','ON_TRIP') AND i.type = 'DELIVER' AND CAST(i.collect_amount AS DOUBLE) >= 1000000
UNION ALL
SELECT 'tts' AS kind, t.hub_id AS hub_id, t.driver_id AS driver_id, t.driver_name AS driver_name, i.order_code AS code, CAST(i.collect_amount AS DOUBLE) AS cod, CAST(i.is_updated AS INT) AS upd, CAST(i.is_succeeded AS INT) AS ok, i.fail_code AS fail_code, i.fail_note AS fail_note, CAST(t.dt AS VARCHAR) AS d
FROM ${I} i JOIN ${T} t ON i.trip_code = t.trip_code AND i.dt = t.dt
WHERE t.dt = '${TODAY_ISO}' AND t.status IN ('FINISHED','ON_TRIP') AND i.type = 'DELIVER' AND i.order_code LIKE 'VNGH%' AND CAST(i.collect_amount AS DOUBLE) > 0 AND CAST(i.collect_amount AS DOUBLE) < 50000
UNION ALL
SELECT 'hang' AS kind, hub_id, driver_id, driver_name, trip_code AS code, CAST(0 AS DOUBLE) AS cod, CAST(0 AS INT) AS upd, CAST(0 AS INT) AS ok, CAST(NULL AS VARCHAR) AS fail_code, CAST(NULL AS VARCHAR) AS fail_note, CAST(dt AS VARCHAR) AS d
FROM ${T} WHERE status = 'ON_TRIP' AND dt < '${TODAY_ISO}' AND dt >= '${d0}'`;
  const r1 = await dataApiQuery(q1);
  const r2 = await dataApiQuery(q2);
  const drivers = {}, cod = {}, hang = {}, tts = {};
  r1.rows.forEach(r => {
    const h = String(r.hub_id);
    (drivers[h] = drivers[h] || []).push({ id: String(r.driver_id || ''), name: r.driver_name || '', nTrip: +r.n_trip || 0, nChuaXong: +r.n_chua_xong || 0,
      ganGiao: +r.gan_giao || 0, gtc: +r.gtc || 0, ganLay: +r.gan_lay || 0, ttsDa: +r.tts_da || 0, ttsGtc: +r.tts_gtc || 0 });
  });
  r2.rows.forEach(r => {
    const h = String(r.hub_id);
    if (r.kind === 'cod') (cod[h] = cod[h] || []).push({ ma: r.code, cod: +r.cod || 0, ok: +r.ok === 1, failCode: r.fail_code || '', failNote: r.fail_note || '', nv: r.driver_name || '', idnv: String(r.driver_id || '') });
    else if (r.kind === 'tts') (tts[h] = tts[h] || []).push({ ma: r.code, cod: +r.cod || 0, ok: +r.ok === 1, failCode: r.fail_code || '', nv: r.driver_name || '', idnv: String(r.driver_id || '') });
    else if (r.kind === 'hang') (hang[h] = hang[h] || []).push({ nv: r.driver_name || '(không rõ)', code: r.code, cd: +String(r.d).replace(/-/g, '') });
  });
  return { drivers, cod, hang, tts, quota: r2.quota, nHubs: Object.keys(drivers).length, nDriverRows: r1.rows.length, nCod: r2.rows.filter(r => r.kind === 'cod').length, nTts: r2.rows.filter(r => r.kind === 'tts').length, nHang: r2.rows.filter(r => r.kind === 'hang').length };
}

// ===== TỒN KHO từ Data API: bảng sr_iceberg.ops.dtm_ops_backlog_order (IT GHN cấp 10/12/2026; thay nhanh-api /core/oss bị chặn tự động) =====
// Ảnh chụp tồn từng đơn, làm mới ~mỗi giờ. Ánh xạ (đã đối chiếu 10/12 — xem memory data-api-backlog-table): chưa gán = DELIVER trừ action START_DELIVERY_TRIP;
// LC giao = TRANSPORT_DELIVERY · LC trả = TRANSPORT_RETURN · hàng lấy = PICK · Trả Shop = RETURN; mốc tuổi theo aging_h. Không có trọng lượng (kg) trong bảng.
let BLS = null; // { at, byHub: { hubId: rows[] } }
const BL_ALL = ['0_6', '6_12', '12_24', '24_36', '36_48', '48_72', '72_96', '96_120', '120_192', '192'];
const BL_EDGE = [6, 12, 24, 36, 48, 72, 96, 120, 192];
const blIdx = (h) => { h = +h || 0; let i = 0; while (i < BL_EDGE.length && h >= BL_EDGE[i]) i++; return i; };
// Đã gán = đã có trong chuyến hôm nay (join tripitem), hoặc trạng thái đang giao/đang thu tiền → KHÔNG tính vào Chưa gán (Tổng và TTS dùng chung)
const blAssignedToday = (r) => r.action === 'START_DELIVERY_TRIP' || +r.in_trip === 1 || r.status === 'delivering' || r.status === 'money_collect_delivering';
async function loadBacklogSnapshot(hubs, withWh = true) {
  const ids = hubs.map(h => String(+h.id)).join(',');
  // in_trip = đơn đã nằm trong chuyến giao HÔM NAY (tripitem DELIVER của chuyến FINISHED/ON_TRIP, cùng điều kiện với "Đã gán") → loại khỏi "Chưa gán", tránh đếm 2 lần
  // (đơn giao thất bại trong ngày vẫn nằm trong tồn kho với action DELIVER_FAILED nhưng đã được tính ở Đã gán — chênh ~4-6 nghìn đơn cuối ngày 10/12).
  const T = 'sr_clean.lastmile__lastmile_trip_v2__trip', I = 'sr_clean.lastmile__lastmile_trip_v2__tripitem';
  const base = `SELECT b.location_id AS location_id, b.backlog_type AS backlog_type, b.action AS action, b.status AS status, b.aging_h AS aging_h, b.client_group AS client_group, b.order_code AS order_code, CAST(b.snapshot_time AS VARCHAR) AS st${withWh ? ', b.deliver_warehouse_id AS dwh, b.return_warehouse_id AS rwh' : ''}`;
  let rows;
  try {
    ({ rows } = await dataApiQuery(`${base}, CASE WHEN x.order_code IS NULL THEN 0 ELSE 1 END AS in_trip FROM sr_iceberg.ops.dtm_ops_backlog_order b LEFT JOIN (SELECT DISTINCT i.order_code AS order_code FROM ${I} i JOIN ${T} t ON i.trip_code = t.trip_code AND i.dt = t.dt WHERE t.dt = '${TODAY_ISO}' AND i.type = 'DELIVER' AND t.status IN ('FINISHED','ON_TRIP')) x ON x.order_code = b.order_code WHERE b.location_id IN (${ids})`));
  } catch (e) {
    console.warn('[backlog-api] join chuyến hôm nay lỗi → dùng bảng tồn không join (Chưa gán có thể đếm trùng Đã gán): ' + String((e && e.message) || e).slice(0, 120));
    ({ rows } = await dataApiQuery(`${base}, CAST(NULL AS INT) AS in_trip FROM sr_iceberg.ops.dtm_ops_backlog_order b WHERE b.location_id IN (${ids})`));
  }
  if (!rows.length) throw new Error('bảng dtm_ops_backlog_order trả 0 dòng');
  const byHub = {}; let at = '';
  rows.forEach(r => { const k = String(r.location_id); (byHub[k] = byHub[k] || []).push(r); if (String(r.st) > at) at = String(r.st); });
  const atMs = Date.parse(at.replace(' ', 'T').slice(0, 19) + '+07:00');
  const ageMin = isNaN(atMs) ? 1e9 : (Date.now() - atMs) / 60000;
  if (ageMin > 150) throw new Error(`ảnh chụp tồn kho quá cũ (${at}, ${Math.round(ageMin)} phút) — không dùng`);
  return { at, ageMin: Math.round(ageMin), byHub };
}
async function proc(h) {
  const hub = String(h.id);
  // --- chưa gán + tồn + trọng lượng (general-info) ---
  let chuaGan = 0, canGiaoSnap = 0, wPick = 0, wDeliver = 0, wReturn = 0;
  let oPick = 0, oReturn = 0; // số đơn tồn kho lấy / trả (giao = canGiaoSnap)
  let dGiao5 = 0, dGiao8 = 0, dTra48 = 0; // tồn đọng giao>5ngày(120h), >8ngày(192h), trả>48h
  if (BLS && !COD_ONLY) {
    const rows = BLS.byHub[hub] || [];
    const hasTripInv = (r) => r.action === 'START_DELIVERY_TRIP';   // tồn kho: chưa lên xe
    const assignedToday = blAssignedToday;
    rows.forEach(r => {
      const age = +r.aging_h || 0;
      if (r.backlog_type === 'DELIVER') {
        if (age >= 192) dGiao8++;
        if (age >= 120) dGiao5++;
        if (!hasTripInv(r)) canGiaoSnap++;
        if (!assignedToday(r) && !(EXCL06 && age < 6)) chuaGan++;
      } else if (r.backlog_type === 'RETURN') { if (age >= 48) dTra48++; oReturn++; }
      else if (r.backlog_type === 'PICK' && r.action !== 'START_PICKING_TRIP') oPick++;
    });
    if (!rows.length) return { err: 'hub không có dòng nào trong bảng tồn kho' };
  } else if (!COD_ONLY) try {
    const sumB = (g, set) => { let s = 0; (g.order_inventories || []).forEach(x => { if (set.has(x.duration)) s += x.total_order || 0; }); return s; };
    const RET48 = new Set(['48_72', '72_96', '96_120', '120_192', '192']);
    // 08/12: đại nhân hỏi lại Giao >5/>8 ngày + Trả >48h đã cộng đủ 3 trạng thái chuyến chưa (chưa có chuyến/đã có
    // chuyến/đang có chuyến) — kiểm thấy bản cũ chỉ gọi order_type DAILY_TRIP_NONE (chưa có chuyến), THIẾU 2
    // trạng thái còn lại nên tồn đọng bị đếm THIẾU (đơn đã lên chuyến mà vẫn quá hạn không được tính). Sửa: cộng
    // dGiao5/dGiao8/dTra48 trên cả 3 trạng thái, giống cách bc2.returnShop48 (bcReportFor) và traShop (tonLcFor) đã
    // làm ở chỗ khác trong file này. chuaGan/canGiaoSnap/wPick/wDeliver/wReturn/oPick/oReturn GIỮ NGUYÊN chỉ lấy từ
    // NONE (đúng nghĩa "chưa gán" — không được cộng đơn đã lên chuyến vào đây).
    // ⚠️ Khai báo STATES3 RIÊNG ở đây (không dùng biến STATES3 khai báo trong IIFE phía dưới file) — proc() là hàm
    // top-level đứng TRƯỚC IIFE đó nên không nhìn thấy biến của IIFE, tham chiếu nhầm sẽ vỡ lúc chạy thật.
    const STATES3_LOCAL = ['DAILY_TRIP_NONE', 'DAILY_TRIP_COMPLETED', 'DAILY_TRIP_IN_PROGRESS'];
    for (const st of STATES3_LOCAL) {
      const gi = await api('/api/core/oss/v1/report/get-general-info', { hub_ids: [hub], view_mode: 'CLIENT', order_type: st });
      const infos = (((gi.data || [])[0] || {}).general_infos) || [];
      infos.forEach(g => {
        if (/^DELIVER/.test(g.order_type)) {
          dGiao8 += sumB(g, new Set(['192']));
          dGiao5 += sumB(g, new Set(['120_192', '192']));
          if (st === 'DAILY_TRIP_NONE') {
            const tot = g.total_order || 0; let u6 = 0;
            (g.order_inventories || []).forEach(x => { if (x.duration === '0_6') u6 += x.total_order || 0; });
            chuaGan += EXCL06 ? (tot - u6) : tot;
            canGiaoSnap += tot;
            wDeliver += g.total_weight || 0;
          }
        } else if (/^RETURN/.test(g.order_type)) {
          dTra48 += sumB(g, RET48);
          if (st === 'DAILY_TRIP_NONE') { wReturn += g.total_weight || 0; oReturn += g.total_order || 0; }
        } else if (g.order_type === 'PICK' && st === 'DAILY_TRIP_NONE') { wPick += g.total_weight || 0; oPick += g.total_order || 0; }
      });
    }
  } catch (e) { if (e.auth) throw e; }
  // --- chuyến tạo hôm nay: đã gán + GTC + theo nhân viên (tài xế) ---
  const seen = {}; let carry = 0; const nvM = {}; const hangM = {}; // hangM: chuyến treo qua ngày chưa kết thúc (ON_TRIP, tạo trước hôm nay)
  const codFail = []; // đơn GIAO THẤT BẠI (GTB = isSucceeded false VÀ có failCode/lý do) có COD >= 1tr (cần đối soát tiền hàng)
  const codPend = []; // đơn COD >= 1tr CHƯA CHỐT trạng thái (chưa giao xong, chưa có lý do thất bại)
  const codScope = COD_TINH.includes(h.tinh); // chỉ 2 tỉnh Lạng Sơn + Quảng Ninh
  const ttsCod = []; // đơn TTS (mã VNGH) có COD < 50k, mọi trạng thái — chỉ gom ở 2 tỉnh LSO+QNI
  const wantTts = (h.tinh === 'Lạng Sơn' || h.tinh === 'Quảng Ninh');
  const okOrders = new Set(); // mã đơn ĐÃ giao thành công (isSucceeded) ở bất kỳ chuyến nào → loại khỏi codFail
  // --- TTS (mã VNGH / nhóm |TTS|) theo từng BC cho p41: chưa gán (get-detail-by-status) + đã gán + GTC (đếm trong items chuyến) ---
  let ttsChuaGan = 0, ttsDa = 0, ttsGtcN = 0, ttsErr = null;
  if (BLS && !COD_ONLY && wantTts) {
    ttsChuaGan = 0;
    (BLS.byHub[hub] || []).forEach(r => { if (r.backlog_type === 'DELIVER' && !blAssignedToday(r) && String(r.client_group).toUpperCase() === 'TTS' && !(EXCL06 && (+r.aging_h || 0) < 6)) ttsChuaGan++; });
  } else if (!COD_ONLY && wantTts) {
    for (let k = 0; k < 4; k++) {
      const j = await api('/api/core/oss/v1/report/get-detail-by-status', { hub_id: hub, order_type: 'DAILY_TRIP_NONE', view_mode: 'CLIENT', status: ['DELIVER', 'DELIVER_PRIORITY'] });
      if (j && j.data && !Array.isArray(j.data) && Array.isArray(j.data.detail_backlog_types)) {
        ttsChuaGan = 0;
        j.data.detail_backlog_types.forEach(t => (t.details || []).forEach(d => {
          if (/\|TTS\|/.test(d.code)) { const tot = d.total_order || 0; let u6 = 0; (d.order_inventories || []).forEach(x => { if (x.duration === '0_6') u6 += x.total_order || 0; }); ttsChuaGan += EXCL06 ? (tot - u6) : tot; }
        }));
        ttsErr = null; break;
      }
      ttsErr = 'API rỗng/lỗi get-detail-by-status'; await sleep(500 * (k + 1)); // rỗng ≠ 0 đơn: gọi lại, vẫn lỗi thì ghi err (frontend hiện "chưa có")
    }
  }
  const nvOf = (name, id) => { const e = nvM[name] || (nvM[name] = { nv: name || '(không rõ)', id: id || '', ganGiao: 0, ganLay: 0, gtc: 0 }); if (id && !e.id) e.id = id; return e; };
  const fmtCd = (cd) => { const s = String(cd); return s.length === 8 ? `${s.slice(6, 8)}/${s.slice(4, 6)}` : String(cd); };
  if (!DA) for (const st of ['FINISHED', 'ON_TRIP']) {
    for (let pg = 1; pg <= 50; pg++) {
      const j = await api('/api/lastmile/trip/get-trip-list-by-hub', { hub_id: hub, status: st, is_ready: 0, offset: (pg - 1) * 100, limit: 100, reverse: 1, page: pg, size: 100 });
      const a = j.data || []; if (!a.length) break; let allOld = true;
      a.forEach(x => {
        const c = x.tripCode, cd = x.createDateIndex, ed = x.endDateIndex;
        if (cd === TODAY) {
          seen[c] = { dc: x.deliverCount || 0, ended: ed === TODAY, driver: x.driverName || '', driverId: String(x.driverId || '') };
          const nv = nvOf(x.driverName || '', String(x.driverId || ''));
          nv.ganGiao += x.deliverCount || 0; nv.ganLay += x.pickCount || 0;
        }
        if (cd === YD && ed === TODAY) carry++;
        if (st === 'ON_TRIP' && cd < TODAY) hangM[c] = { nv: x.driverName || '(không rõ)', ngay: fmtCd(cd), cd };
        if (cd >= YD || ed >= TODAY) allOld = false;
      });
      if (a.length < 100 || (st === 'FINISHED' && allOld)) break;
    }
  }
  const trips = Object.entries(seen);
  let daGan = trips.reduce((s, [, v]) => s + v.dc, 0);
  let nTripToday = trips.length;
  let nChuaXong = trips.filter(([, v]) => !v.ended).length;
  let gtc = 0;
  for (const [c, v] of trips) {
    if (v.dc <= 0) continue;
    let g = 0;
    for (let pg = 1; pg <= 15; pg++) {
      const j = await api('/api/lastmile/trip/get-trip-items', { trip_code: c, tripCode: c, typeList: ['DELIVER'], offset: (pg - 1) * 100, limit: 100, page: pg, size: 100 });
      const a = j.data || []; if (!a.length) break;
      a.forEach(it => {
        if (wantTts && String(it.orderCode || '').startsWith('VNGH')) { ttsDa++; if (it.isSucceeded === true) ttsGtcN++; }
        if (it.isSucceeded === true) { g++; okOrders.add(it.orderCode); }
        else if (codScope && (it.collectAmount || 0) >= 1000000) {
          if (it.isSucceeded === false && (it.failCode || it.failNote)) codFail.push({ ma: it.orderCode, cod: it.collectAmount, nv: v.driver, idnv: v.driverId, note: it.failNote || String(it.failCode) });
          else codPend.push({ ma: it.orderCode, cod: it.collectAmount, nv: v.driver, idnv: v.driverId });
        }
        // TTS COD < 50k (mã VNGH) — mọi trạng thái, chỉ 2 tỉnh
        if (wantTts) {
          const _cod = it.collectAmount || 0; const _oc = String(it.orderCode || '');
          if (_oc.startsWith('VNGH') && _cod > 0 && _cod < 50000) {
            // Giao thành công = isSucceeded true; Giao thất bại = false VÀ CÓ failCode (lý do lỗi);
            // Đang giao = chưa giao xong (isSucceeded false mà failCode rỗng, hoặc null/undefined)
            const _st = it.isSucceeded === true ? 'Giao thành công'
              : ((it.isSucceeded === false && it.failCode) ? 'Giao thất bại' : 'Đang giao');
            ttsCod.push({ ma: _oc, cod: _cod, st: _st, nv: v.driver, idnv: v.driverId });
          }
        }
      });
      if (a.length < 100) break;
    }
    gtc += g; nvOf(v.driver, v.driverId).gtc += g;
  }
  if (DA) { // số liệu chuyến đi từ Data API (đã tổng hợp theo hub × tài xế) — cùng ý nghĩa với đường cũ
    (DA.drivers[hub] || []).forEach(d => {
      const e = nvOf(d.name, d.id); e.ganGiao += d.ganGiao; e.ganLay += d.ganLay; e.gtc += d.gtc;
      daGan += d.ganGiao; gtc += d.gtc; nTripToday += d.nTrip; nChuaXong += d.nChuaXong;
      if (wantTts) { ttsDa += d.ttsDa; ttsGtcN += d.ttsGtc; }
    });
    (DA.cod[hub] || []).forEach(o => {
      if (o.ok) { okOrders.add(o.ma); return; }
      if (!codScope) return;
      if (o.failCode || o.failNote) codFail.push({ ma: o.ma, cod: o.cod, nv: o.nv, idnv: o.idnv, note: o.failNote || String(o.failCode) });
      else codPend.push({ ma: o.ma, cod: o.cod, nv: o.nv, idnv: o.idnv });
    });
    if (wantTts) (DA.tts[hub] || []).forEach(o => { ttsCod.push({ ma: o.ma, cod: o.cod, st: o.ok ? 'Giao thành công' : (o.failCode ? 'Giao thất bại' : 'Đang giao'), nv: o.nv, idnv: o.idnv }); });
    (DA.hang[hub] || []).forEach(t => { hangM[t.code] = { nv: t.nv, ngay: fmtCd(t.cd), cd: t.cd }; });
  }
  const nv = Object.values(nvM).filter(n => n.ganGiao > 0 || n.ganLay > 0 || n.gtc > 0)
    .map(n => ({ nv: n.nv, id: n.id, ganGiao: n.ganGiao, ganLay: n.ganLay, gtc: n.gtc, pct: n.ganGiao > 0 ? Math.round(n.gtc / n.ganGiao * 1000) / 10 : 0 }))
    .sort((a, b) => b.ganGiao - a.ganGiao);
  const hangTrips = Object.values(hangM).sort((a, b) => a.cd - b.cd).map(t => ({ nv: t.nv, ngay: t.ngay }));
  return { name: h.name, am: h.am, tinh: h.tinh, chuaGan, daGan, gtc, nTripToday, nChuaXong, carry, canGiaoSnap, wPick, wDeliver, wReturn, oPick, oReturn, dGiao5, dGiao8, dTra48, nv, hangTrips, codFail, codPend, ttsCod, okOrders: [...okOrders], tts: wantTts ? { chuaGan: ttsChuaGan, daGan: ttsDa, gtc: ttsGtcN, err: ttsErr } : null };
}

// ----- pool song song -----
async function pool(items, n, fn) {
  const out = []; let i = 0; let authErr = null;
  const run = async () => { while (i < items.length && !authErr) { const cur = items[i++]; try { out.push(await fn(cur)); } catch (e) { if (e.auth) { authErr = e; } else { out.push({ err: true, name: cur.name }); } } } };
  await Promise.all(Array.from({ length: n }, run));
  if (authErr) throw authErr;
  return out;
}

(async () => {
  if (COD_ONLY) { // khung chốt 23h30–23h45: nếu được gọi sớm (23h15–23h30) thì chờ tới 23h30 mới quét, để số liệu + giờ bắn nằm trong khung
    const v = new Date(Date.now() + 7 * 3600 * 1000); const mins = v.getUTCHours() * 60 + v.getUTCMinutes();
    // lịch dự phòng của GitHub hay chạy TRỄ hàng giờ (vd 04:25 sáng hôm sau) → quá khung chốt 23h15–00h45 thì thoát êm: khỏi tốn quota Data API + khỏi báo lỗi giả (chot_cod.py cũng tự bỏ qua ở bước sau)
    if (process.env.GITHUB_EVENT_NAME === 'schedule' && !(mins >= 23 * 60 + 15 || mins < 45)) { console.log(`[chot] lịch GitHub chạy TRỄ quá khung 23h15–00h45 (bây giờ ${String(v.getUTCHours()).padStart(2, '0')}:${String(v.getUTCMinutes()).padStart(2, '0')}) → bỏ qua, không quét.`); process.exit(0); }
    if (mins >= 23 * 60 + 15 && mins < 23 * 60 + 30) { const waitMs = ((23 * 60 + 30) - mins) * 60000 - v.getUTCSeconds() * 1000; console.log(`[chot] chờ ${Math.round(waitMs / 1000)}s tới 23h30`); await sleep(waitMs); }
  }
  console.log(`[pull] today=${TODAY} hourVN=${HOUR} excl06=${EXCL06} hubs=${HUBS.length}`);
  // ----- THĂM DÒ DATA API (chỉ khi có file probe_sql.txt): chạy từng câu SQL (mỗi dòng 1 câu), in schema + tối đa 60 dòng đầu — CHỈ dùng cho metadata (tên bảng/cột), không in dữ liệu thật -----
  if (fs.existsSync(path.join(ROOT, 'probe_sql.txt')) && DATA_TOKEN) {
    const qs = fs.readFileSync(path.join(ROOT, 'probe_sql.txt'), 'utf8').split('\n').map(x => x.trim()).filter(Boolean);
    for (const q of qs) {
      try { const rows = (await dataApiQuery(q)).rows; console.log(`[dprobe] OK ${rows.length} dòng :: ${q.slice(0, 120)}`); rows.slice(0, 60).forEach(r => console.log('[dprobe]   ' + JSON.stringify(r).slice(0, 220))); }
      catch (e) { console.log(`[dprobe] LỖI :: ${q.slice(0, 120)} → ${String((e && e.message) || e).slice(0, 220)}`); }
    }
    console.log('[dprobe] xong.'); process.exit(0);
  }
  // ----- THĂM DÒ KHOÁ (chỉ khi có probe_keys.flag): lấy 1 mã đơn tồn LC trả của Tam Thanh → get-multi, IN TÊN KHOÁ (đường dẫn + kiểu), KHÔNG in giá trị -----
  if (fs.existsSync(path.join(ROOT, 'probe_keys.flag')) && DATA_TOKEN) {
    const flat = (o, pre, out, d) => { if (d > 4) return; if (Array.isArray(o)) { out.push(pre + '[]'); if (o.length) flat(o[0], pre + '[]', out, d + 1); } else if (o && typeof o === 'object') { for (const k of Object.keys(o)) flat(o[k], pre ? pre + '.' + k : k, out, d + 1); } else out.push(pre + ':' + (o === null ? 'null' : typeof o)); };
    const rows = (await dataApiQuery("SELECT order_code FROM sr_iceberg.ops.dtm_ops_backlog_order WHERE location_id = 21993000 AND backlog_type = 'TRANSPORT_RETURN' AND aging_h >= 12 LIMIT 1")).rows;
    const oc = rows[0] && (rows[0].order_code || Object.values(rows[0])[0]); console.log('[pkeys] có mã mẫu:', !!oc);
    for (const dk of ['operation', 'delivery', 'return', 'picking', 'bag', 'package', 'packing', 'sorting', 'tracking', 'log', 'status', 'current', 'hub', 'transport']) {
      try {
        const r = await fetch('https://nhanh-api.ghn.vn/api/core/oms/get-multi', { method: 'POST', headers: { 'Authorization': 'Bearer ' + SES, 'Content-Type': 'application/json' }, body: JSON.stringify({ orderCodes: [oc], data: [dk] }) });
        const j = await r.json(); const o = (j && j.data && j.data[0]) || null; const out = []; if (o) flat(o, '', out, 0);
        console.log(`[pkeys] data=${dk} → HTTP ${r.status} code=${j && j.code} khoá: ${out.join(' ').slice(0, 1400)}`);
      } catch (e) { console.log(`[pkeys] data=${dk} LỖI ${String((e && e.message) || e).slice(0, 100)}`); }
    }
    console.log('[pkeys] xong.'); process.exit(0);
  }
  // ----- THĂM DÒ NGƯỜI THAO TÁC CUỐI (chỉ khi có probe_upd.flag): 40 đơn tồn Tam Thanh → get-multi operation; CHỈ in dạng/độ phủ, KHÔNG in giá trị -----
  if (fs.existsSync(path.join(ROOT, 'probe_upd.flag')) && DATA_TOKEN) {
    const cls = (v) => v == null || v === '' ? 'rong' : (/^\d+$/.test(String(v)) ? 'so(' + String(v).length + ')' : (/^[\w.+-]+@/.test(String(v)) ? 'email' : 'chu'));
    const rows = (await dataApiQuery("SELECT order_code, backlog_type FROM sr_iceberg.ops.dtm_ops_backlog_order WHERE location_id = 21993000 AND aging_h >= 12 LIMIT 40")).rows;
    const codes = rows.map(r => r.order_code);
    const r = await fetch('https://nhanh-api.ghn.vn/api/core/oms/get-multi', { method: 'POST', headers: { 'Authorization': 'Bearer ' + SES, 'Content-Type': 'application/json' }, body: JSON.stringify({ orderCodes: codes, data: ['operation'] }) });
    const j = await r.json(); const arr = (j && j.data) || []; const tally = {};
    for (const o of arr) for (const [nm, v] of [['core.updatedBy', o.core && o.core.updatedBy], ['operation.updatedBy', o.operation && o.operation.updatedBy], ['operation.loadedBy', o.operation && o.operation.loadedBy], ['operation.lastUpdatedTime', o.operation && o.operation.lastUpdatedTime ? 'co' : null]]) { const k = nm + '=' + cls(v); tally[k] = (tally[k] || 0) + 1; }
    console.log('[pupd] gửi', codes.length, 'nhận', arr.length, JSON.stringify(tally));
    const shp = (v) => String(v == null ? '' : v).replace(/[A-Za-zÀ-ỹ]/g, 'a').replace(/\d/g, '9').slice(0, 40);
    for (const f of ['core.updatedBy', 'operation.updatedBy', 'operation.loadedBy']) { const m = {}; for (const o of arr) { const v = f === 'core.updatedBy' ? (o.core || {}).updatedBy : (o.operation || {})[f.split('.')[1]]; m[shp(v)] = (m[shp(v)] || 0) + 1; } const dist = new Set(arr.map(o => f === 'core.updatedBy' ? (o.core || {}).updatedBy : (o.operation || {})[f.split('.')[1]])).size; console.log('[pupd] dạng', f, 'số giá trị khác nhau:', dist, JSON.stringify(m)); }
    console.log('[pupd] xong.'); process.exit(0);
  }
  // ----- CHẨN ĐOÁN (chỉ chạy khi có file probe.flag): gọi thử đúng các API script đang dùng, in mã/kiểu chặn từng khâu — chỉ ĐỌC, không ghi gtc_live.json -----
  if (fs.existsSync(path.join(ROOT, 'probe.flag'))) {
    const hub = String(HUBS[0].id);
    const tests = [
      ['nhanh-api core/oss get-general-info', 'POST', 'https://nhanh-api.ghn.vn/api/core/oss/v1/report/get-general-info', { hub_ids: [hub], view_mode: 'CLIENT', order_type: 'DAILY_TRIP_NONE' }],
      ['nhanh-api core/oss get-detail-by-status', 'POST', 'https://nhanh-api.ghn.vn/api/core/oss/v1/report/get-detail-by-status', { hub_id: '20792000', status: ['TRANSPORT_DELIVERY'] }],
      ['nhanh-api core/oss get-backlog-transport-info UNPACKED Tam Thanh', 'POST', 'https://nhanh-api.ghn.vn/api/core/oss/v1/report/get-backlog-transport-info', { hub_ids: ['21993000'], packing_type: 'UNPACKED' }],
      ['nhanh-api core/oss get-backlog-transport-info', 'POST', 'https://nhanh-api.ghn.vn/api/core/oss/v1/report/get-backlog-transport-info', { hub_ids: ['20792000'], packing_type: 'BAG' }],
      ['nhanh-api core/oms get-multi', 'POST', 'https://nhanh-api.ghn.vn/api/core/oms/get-multi', { orderCodes: ['X'], data: ['delivery'] }],
      ['nhanh-api lastmile/trip get-trip-list-by-hub', 'POST', 'https://nhanh-api.ghn.vn/api/lastmile/trip/get-trip-list-by-hub', { hub_id: hub, status: 'FINISHED', is_ready: 0, offset: 0, limit: 1, reverse: 1, page: 1, size: 1 }],
      ['inside-prd-api TMS get-upcoming-transports', 'POST', 'https://inside-prd-api.ghn.vn/tms/v1/transportation/get-upcoming-transports', { offset: 0, limit: 1, partnerTransportationCode: '', vehiclePlate: '', startTime: new Date(Date.now() - 86400e3).toISOString(), endTime: new Date().toISOString(), locationId: '20792000', locationType: 'GHN_HUB', source: 'INSIDE_WEB_APP/ktc-van-tai/transport/initialization' }],
      ['inside-prd-api TMS stop', 'GET', 'https://inside-prd-api.ghn.vn/tms/v1/stop?q=' + encodeURIComponent(JSON.stringify({ transportationCode: 'E261208V5S5KJW9' })), null],
    ];
    for (const [nm, m, u, b] of tests) {
      try {
        const r = await fetch(u, { method: m, headers: Object.assign({ 'Authorization': 'Bearer ' + SES }, b ? { 'Content-Type': 'application/json' } : {}), body: b ? JSON.stringify(b) : undefined });
        const t = await r.text(); let code = '';
        try { const j = JSON.parse(t); code = `code=${j.code || j.errorCode || j.status || ''} msg=${String(j.message || '').slice(0, 90)}`; } catch (e) { code = 'body(non-json)=' + t.replace(/\s+/g, ' ').slice(0, 120); }
        const hd = ['server', 'via', 'cf-ray', 'x-cache', 'x-amzn-requestid', 'x-request-id'].map(k => r.headers.get(k) ? `${k}=${r.headers.get(k)}` : '').filter(Boolean).join(' ');
        console.log(`[probe] ${nm} → HTTP ${r.status} ${code} | ${hd}`);
      } catch (e) { console.log(`[probe] ${nm} → LỖI MẠNG ${String((e && e.message) || e).slice(0, 100)}`); }
    }
    console.log('[probe] xong — không ghi dữ liệu.'); process.exit(0);
  }


  // ----- Dò sớm: API /lastmile/trip/* (chuyến đi) có đang bị GHN khoá chữ ký (reqsig_missing) không? -----
  // 1 lần gọi thử thay vì để 104 BC × 2 API đều lần lượt fail (tốn thời gian + quota). Nếu bị khoá:
  // KHÔNG quét phần phụ thuộc chuyến đi (GTC/đã gán/NV/COD) — giữ nguyên số lần quét gần nhất (KHÔNG bịa 0),
  // chỉ cập nhật phần không cần chuyến đi (Báo cáo 1 mục chưa gán+đơn mới, Báo cáo 2, hangMoi, tonLC).
  const NOW_ISO = new Date().toISOString();
  // ----- TIẾT KIỆM HẠN MẠC Data API (02/01/2027; quota 700/ngày, reset 07:00 VN) — không áp cho chốt COD (COD_ONLY) -----
  if (!COD_ONLY && DATA_TOKEN) {
    let skip = '';
    if (HOUR < 6 && MIN >= 30) skip = 'ban đêm 0h–6h chỉ quét mỗi giờ (bảng tồn chỉ có số mới mỗi giờ, không có chuyến giao)';
    try {
      const pv = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8'));
      const sameWindow = pv.quotaAt && String(pv.quotaAt).slice(0, 10) === NOW_ISO.slice(0, 10);   // quota reset 00:00 UTC → chỉ tin số đã ghi trong cùng ngày UTC
      const ql = sameWindow ? +pv.quotaLeft : NaN;
      if (isFinite(ql)) {
        if (ql < 40) skip = `hạn mức còn ${ql} < 40 → dừng quét tự động để dành cho chốt COD + báo cáo 3 room`;
        else if (ql < 80 && MIN < 30) skip = `hạn mức còn ${ql} < 80 → chỉ quét mỗi giờ (lượt :30)`;
      }
    } catch (e) {}
    if (skip) { console.log('[quota-guard] BỎ QUA lượt quét: ' + skip); process.exit(0); }
  }
  if (DATA_TOKEN) {   // nguồn chính thức: Data API (cả chốt COD 23h30)
    try {
      DA = await loadTripDataFromApi();
      HUBS = HUBS.filter(h => COD_TINH.includes(h.tinh));   // token chỉ thấy Vùng XBG; dashboard vốn đã lọc 2 tỉnh LSO+QNI
      console.log(`[data-api] OK — ${DA.nHubs} hub · ${DA.nDriverRows} dòng tài xế · ${DA.nCod} đơn COD≥1tr · ${DA.nTts} đơn TTS COD<50k · ${DA.nHang} chuyến treo · quota còn lại ${DA.quota}`);
    } catch (e) { console.error('[data-api] LỖI → dùng đường cũ / giữ số lần quét trước:', String((e && e.message) || e).slice(0, 200)); DA = null; }
  } else console.log('[data-api] chưa có DATA_API_TOKEN — dùng đường cũ');
  if (DATA_TOKEN && !COD_ONLY) {
    try { const _bh = [...HUBS, { id: '20792000' }, { id: '20773000' }]; try { BLS = await loadBacklogSnapshot(_bh, true); } catch (e0) { console.warn('[backlog-api] truy vấn kèm kho giao/kho trả lỗi → thử lại không có 2 cột đó (p60 theo Bưu Cục sẽ trống):', String((e0 && e0.message) || e0).slice(0, 120)); BLS = await loadBacklogSnapshot(_bh, false); } console.log(`[backlog-api] OK — ảnh chụp tồn ${BLS.at} (${BLS.ageMin} phút trước) · ${Object.keys(BLS.byHub).length}/${HUBS.length + 2} hub có dòng (gồm 2 KCT)`); }
    catch (e) { BLS = null; console.error('[backlog-api] LỖI → dùng đường cũ nhanh-api (có thể bị chặn):', String((e && e.message) || e).slice(0, 200)); }
  }
  let TRIP_BLOCKED = false;
  if (!DA) try {
    await api('/api/lastmile/trip/get-trip-list-by-hub', { hub_id: String(HUBS[0].id), status: 'FINISHED', is_ready: 0, offset: 0, limit: 1, reverse: 1, page: 1, size: 1 });
  } catch (e) {
    if (e.reqsig) TRIP_BLOCKED = true;
    else if (e.auth) { console.error('TOKEN GHN het han / khong hop le — can cap nhat GHN_SESSION'); process.exit(2); }
  }
  // 09/12 ~16h VN: GHN chặn gọi tự động (reqsig_blocked_user_agent) cả /api/core/oss/* từ máy chủ → mọi BC lỗi, vung/am/bc bị ghi toàn 0 suốt nhiều giờ.
  // Dò 1 lần: nếu get-general-info (chưa gán) bị chặn thì coi như TRIP_BLOCKED → GIỮ số lần quét tốt gần nhất, KHÔNG ghi 0.
  if (!TRIP_BLOCKED && !COD_ONLY && !BLS) try {
    await api('/api/core/oss/v1/report/get-general-info', { hub_ids: [String(HUBS[0].id)], view_mode: 'CLIENT', order_type: 'DAILY_TRIP_NONE' });
  } catch (e) { if (e.reqsig) TRIP_BLOCKED = true; else if (e.auth) { console.error('TOKEN GHN het han / khong hop le — can cap nhat GHN_SESSION'); process.exit(2); } }
  if (TRIP_BLOCKED && COD_ONLY) { console.error('REQSIG: API chuyen di dang bi khoa chu ky, khong the chot COD (khong co nguon thay the) — dung, khong ghi de bang 0.'); process.exit(2); }
  if (TRIP_BLOCKED) console.error('[reqsig] API /lastmile/trip/* dang bi khoa chu ky (reqsig_missing) — giu nguyen GTC/da gan/COD lan quet gan nhat, chi cap nhat phan khong can chuyen di.');

  let out, hubs, errN;
  if (TRIP_BLOCKED) {
    let prevOut = null; try { prevOut = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8')); } catch (e) {}
    if (!prevOut) { console.error('LOI: reqsig bi khoa va khong doc duoc gtc_live.json cu de giu so — dung, khong ghi de bang du lieu rong.'); process.exit(2); }
    // updatedAt GIỮ NGUYÊN mốc quét chuyến đi thật gần nhất (tripDataAt) — trang p41... hiển thị "cập nhật lúc" theo trường này, không được giả vờ số cũ là mới.
    // Các khối cập nhật thật (bcReport/hangMoi/tonLC) có generatedAt riêng = NOW_ISO.
    const _tripAt = prevOut.tripDataAt || prevOut.updatedAt;
    out = { ...prevOut, updatedAt: _tripAt, tripDataAt: _tripAt, refreshedAt: NOW_ISO, tripBlocked: true, tripBlockedNote: 'GHN chan goi tu dong (reqsig) — GTC/da gan/chua gan/COD giu nguyen so lan quet tot gan nhat (tripDataAt), KHONG ghi 0.' };
    hubs = []; errN = 0; // không quét lại — chỉ để các đoạn log phía dưới không vỡ
  } else {
  let res;
  try { res = await pool(HUBS, 10, proc); }
  catch (e) { if (e.auth) { console.error('TOKEN GHN het han / khong hop le — can cap nhat GHN_SESSION'); process.exit(2); } throw e; }

  if (AUTH_BAD > 0 && AUTH_OK === 0) { console.error(`TOKEN GHN het han: ${AUTH_BAD} phan hoi "Khong co quyen truy cap" (code 1004/401), 0 phan hoi hop le — KHONG ghi de du lieu. Can cap nhat GHN_SESSION.`); process.exit(2); }
  // 08/12: vu "chot COD ra toan so 0" — ca AUTH_BAD lan AUTH_OK deu = 0 vi loi la loi MANG (fetch throw het 5 lan,
  // khong phai HTTP 401/403 hay JSON code 1003/1004) nen check tren khong bat duoc, api() am tham tra {data:[]}
  // va code phia tren coi la "da quet, dung la 0 don". Them NET_FAIL: AUTH_OK===0 ma co loi mang > 0 thi KHONG
  // the biet ket qua that, tuyet doi khong ghi de bang 0 — dung lai, giu file cu, bao loi ro rang.
  if (NET_FAIL > 0 && AUTH_OK === 0) { console.error(`LOI MANG khi goi API GHN: ${NET_FAIL} luot goi that bai het ca 5 lan thu (DNS/timeout/ket noi), 0 phan hoi hop le trong suot luot quet — KHONG the phan biet "0 don that" voi "mang hong", nen KHONG ghi de du lieu. Thu lai sau.`); process.exit(2); }
  hubs = res.filter(r => !r.err);
  errN = res.length - hubs.length;
  // tổng hợp
  const amM = {}, bcL = [];
  let sum = { chuaGan: 0, daGan: 0, gtc: 0, nTripToday: 0, nChuaXong: 0, carry: 0, wPick: 0, wDeliver: 0, wReturn: 0, oPick: 0, oReturn: 0, canGiaoSnap: 0, dGiao5: 0, dGiao8: 0, dTra48: 0 };
  let hangTotal = 0;
  const codMap = new Map(); // dedup đơn COD giao thất bại theo mã đơn
  const pendMap = new Map(); // dedup đơn COD chưa chốt trạng thái
  const okAll = new Set();  // mã đơn ĐÃ giao thành công (toàn Vùng) → loại khỏi danh sách COD
  for (const h of hubs) (h.okOrders || []).forEach(c => okAll.add(c));
  for (const h of hubs) (h.codPend || []).forEach(o => { if (!okAll.has(o.ma)) pendMap.set(o.ma, { ma: o.ma, cod: o.cod, nv: o.nv, idnv: o.idnv, bc: h.name, am: h.am, tinh: h.tinh }); });
  for (const h of hubs) {
    const cg = h.chuaGan + h.daGan;
    const hangTrips = h.hangTrips || [];
    bcL.push({ bc: h.name, am: h.am, tinh: h.tinh, canGiao: cg, daGan: h.daGan, gtc: h.gtc, dGiao5: h.dGiao5, dGiao8: h.dGiao8, dTra48: h.dTra48, nv: h.nv || [], hang: hangTrips.length, hangTrips, tts: h.tts || null });
    const a = amM[h.am] || (amM[h.am] = { am: h.am, canGiao: 0, daGan: 0, gtc: 0, hang: 0 });
    a.canGiao += cg; a.daGan += h.daGan; a.gtc += h.gtc; a.hang += hangTrips.length;
    hangTotal += hangTrips.length;
    (h.codFail || []).forEach(o => { if (okAll.has(o.ma) || pendMap.has(o.ma)) return; codMap.set(o.ma, { ma: o.ma, cod: o.cod, nv: o.nv, idnv: o.idnv, bc: h.name, am: h.am, tinh: h.tinh, note: o.note }); });
    for (const k in sum) sum[k] += h[k] || 0;
  }
  // 08/12: Vùng TTS — cộng tts.chuaGan/daGan/gtc của từng BC (bcL[].tts đã có sẵn, chỉ 32 BC LSO+QNI nên hub nào
  // cũng wantTts=true) cho trang "Tổng quan TTS" (app xbg-live) — không gọi thêm API, chỉ gộp số đã quét.
  let ttsChuaGanV = 0, ttsDaGanV = 0, ttsGtcV = 0, ttsErrN = 0;
  bcL.forEach(b => { if (b.tts) { ttsChuaGanV += b.tts.chuaGan || 0; ttsDaGanV += b.tts.daGan || 0; ttsGtcV += b.tts.gtc || 0; if (b.tts.err) ttsErrN++; } });
  const vung = {
    canGiao: sum.chuaGan + sum.daGan, daGan: sum.daGan, gtc: sum.gtc, chuaGan: sum.chuaGan,
    nTrip: sum.nTripToday, nChuaXong: sum.nChuaXong,
    kgPick: Math.round(sum.wPick), kgDeliver: Math.round(sum.wDeliver), kgReturn: Math.round(sum.wReturn),
    oLay: sum.oPick, oGiao: sum.canGiaoSnap, oTra: sum.oReturn,
    dGiao5: sum.dGiao5, dGiao8: sum.dGiao8, dTra48: sum.dTra48, hang: hangTotal,
    tts: { canGiao: ttsChuaGanV + ttsDaGanV, daGan: ttsDaGanV, gtc: ttsGtcV, chuaGan: ttsChuaGanV, hubsErr: ttsErrN }
  };
  out = {
    updatedAt: new Date().toISOString(), excl06: EXCL06, hourVN: HOUR, hubsOk: hubs.length, hubsErr: errN,
    note: 'Realtime GTC trong ngay - chuyen tao hom nay, bo carry',
    vung,
    am: Object.values(amM).sort((a, b) => b.canGiao - a.canGiao),
    bc: bcL.sort((a, b) => b.canGiao - a.canGiao)
  };
  if (DA) out.dataApi = { source: 'Data API (sr_clean.lastmile__lastmile_trip_v2)', lagNote: 'dữ liệu chuyến đi trễ ~30 phút so với thực tế', asOf: new Date().toISOString() };
  // ===== Đơn giao thất bại có COD >= 1tr (đối soát tiền hàng) — nhúng vào gtc_live.json =====
  const codOrders = [...codMap.values()].sort((a, b) => b.cod - a.cod);
  const codAgg = (keyFn) => {
    const m = {};
    codOrders.forEach(o => { const k = keyFn(o); const g = m[k] || (m[k] = { key: k, soDon: 0, tongCod: 0, nvSet: new Set(), codMax: 0 }); g.soDon++; g.tongCod += o.cod; g.nvSet.add(o.idnv || o.nv); if (o.cod > g.codMax) g.codMax = o.cod; });
    return Object.values(m).map(g => ({ key: g.key, soDon: g.soDon, soNV: g.nvSet.size, tongCod: g.tongCod, codTB: g.soDon ? Math.round(g.tongCod / g.soDon) : 0, codMax: g.codMax })).sort((a, b) => b.tongCod - a.tongCod);
  };
  const codNV = new Set(); codOrders.forEach(o => codNV.add(o.idnv || o.nv));
  const codTong = codOrders.reduce((s, o) => s + o.cod, 0);
  out.cod = {
    nguong: 1000000, hubsOk: hubs.length,
    vung: { soDon: codOrders.length, tongCod: codTong, codTB: codOrders.length ? Math.round(codTong / codOrders.length) : 0, codMax: codOrders.length ? codOrders[0].cod : 0, soNV: codNV.size },
    byTinh: codAgg(o => o.tinh), byAM: codAgg(o => o.am), byBC: codAgg(o => o.bc),
    orders: codOrders
  };

  // ===== Đơn COD >= 1tr CHƯA CHỐT trạng thái (2 tỉnh) =====
  const pendOrders = [...pendMap.values()].sort((a, b) => b.cod - a.cod);
  const pendAgg = (keyFn) => { const m = {}; pendOrders.forEach(o => { const k = keyFn(o); const g = m[k] || (m[k] = { key: k, soDon: 0, tongCod: 0 }); g.soDon++; g.tongCod += o.cod; }); return Object.values(m).sort((a, b) => b.tongCod - a.tongCod); };
  out.codPending = { nguong: 1000000, soDon: pendOrders.length, tongCod: pendOrders.reduce((s, o) => s + o.cod, 0), byTinh: pendAgg(o => o.tinh), byAM: pendAgg(o => o.am), byBC: pendAgg(o => o.bc), orders: pendOrders };
  }
  if (COD_ONLY) {
    fs.writeFileSync(path.join(ROOT, 'cod_chot.json'), JSON.stringify({ updatedAt: out.updatedAt, hourVN: HOUR, today: TODAY, hubsOk: hubs.length, hubsErr: errN, cod: out.cod, codPending: out.codPending }));
    console.log(`[chot] OK hubsOk=${hubs.length} err=${errN} GTB=${out.cod.vung.soDon} (${out.cod.vung.tongCod}d) chuaChot=${out.codPending.soDon} (${out.codPending.tongCod}d)`);
    return;
  }

  // ===== Đơn TTS (mã VNGH) có COD < 50k — LSO+QNI, mọi trạng thái (dedup theo mã, ưu tiên: thành công > đang giao > thất bại) =====
  // reqsig khoá /lastmile/trip/* → không có h.ttsCod mới: giữ nguyên out.ttsCod đã carry-forward từ gtc_live.json cũ (set ở nhánh TRIP_BLOCKED phía trên).
  if (!TRIP_BLOCKED) {
    const _stPri = { 'Giao thành công': 3, 'Đang giao': 2, 'Giao thất bại': 1 };
    const ttsMap = new Map();
    for (const h of hubs) (h.ttsCod || []).forEach(o => {
      const ex = ttsMap.get(o.ma);
      if (!ex || (_stPri[o.st] || 0) > (_stPri[ex.st] || 0)) ttsMap.set(o.ma, { ma: o.ma, cod: o.cod, st: o.st, nv: o.nv, idnv: o.idnv, bc: h.name, tinh: h.tinh });
    });
    const ttsOrders = [...ttsMap.values()].sort((a, b) => b.cod - a.cod);
    const ttsStCount = {}; ttsOrders.forEach(o => { ttsStCount[o.st] = (ttsStCount[o.st] || 0) + 1; });
    out.ttsCod = {
      nguong: 50000, hubsOk: hubs.length,
      soDon: ttsOrders.length, tongCod: ttsOrders.reduce((s, o) => s + o.cod, 0), byStatus: ttsStCount,
      orders: ttsOrders
    };
  }

  // ===== BÁO CÁO VẬN HÀNH 2 BƯU CỤC (Đông Kinh + Bình Gia) — realtime chi tiết =====
  // Báo cáo 1 (cần giao Total + TTS) + Báo cáo 2 realtime (48h chưa gán, LC giao/trả>36h, hàng trả Shop>48h).
  // Aging>5N (total+TTS) và %GTC N-1 lấy riêng từ Sheet qua /api/bc-report-sheet (Action không đọc được Google).
  const BC_REPORT_HUBS = [
    { id: '21995000', name: '(LSO) Đông Kinh', dinhBien: 12 },
    { id: '21301000', name: '(LSO) Bình Gia', dinhBien: 7 }
  ];
  const _MOI = HOUR >= 14 ? new Set(['0_6', '6_12']) : new Set(['0_6']); // đơn mới: sáng(<14h)=0-6h · chiều(≥14h)=0-6h+6-12h
  const _TON_N1 = new Set(['6_12', '12_24', '24_36', '36_48', '48_72', '72_96', '96_120', '120_192', '192']); // Hàng tồn N-1 = tuổi hàng ≥ 6-12h (mọi mốc trừ 0-6h) — chụp cứng ở lần quét đầu ≥7h, giữ cả ngày
  const _GE48 = new Set(['48_72', '72_96', '96_120', '120_192', '192']);
  const _GE36 = new Set(['36_48', '48_72', '72_96', '96_120', '120_192', '192']);
  const _sumBk = (inv, set) => { let s = 0; (inv || []).forEach(x => { if (set.has(x.duration)) s += x.total_order || 0; }); return s; };
  const STATES3 = ['DAILY_TRIP_NONE', 'DAILY_TRIP_COMPLETED', 'DAILY_TRIP_IN_PROGRESS'];
  // ĐƠN MỚI KHÔNG ĐƯỢC GIẢM TRONG NGÀY: đơn giao xong biến mất khỏi báo cáo tồn đọng GHN → ghi nhớ MÃ đơn mới của mọi lần quét (lưu trong gtc_live.json.bcReport.seen,
  // reset theo ngày). Từ 07h (đại nhân chốt 02/11, tránh NV đi giao sớm GTC mất đơn): gom mã mốc 0-6h (từ 14h thêm 6-12h) Σ3 trạng thái; đơn mới = |hợp các mã đã thấy| (không tụt dù đơn đã giao).
  let prevBc = null; try { prevBc = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8')).bcReport || null; } catch (e) { prevBc = null; }
  const TTS_FLOOR_SEED = { 20261102: { '21995000': 79, '21301000': 54 } }; // đơn mới TTS đo thật 09:44 sáng 02/11
  const MOI_FLOOR_SEED = { 20261102: { '21995000': 411, '21301000': 260 } }; // 1 lần: số đơn mới đo thật lúc 09:44 sáng 02/11 (trước khi bắt đầu lưu mã) — xoá được sau ngày 02/11
  const _stTypes = { DAILY_TRIP_NONE: ['DELIVER', 'DELIVER_PRIORITY'], DAILY_TRIP_COMPLETED: ['DELIVER', 'DELIVER_PRIORITY'], DAILY_TRIP_IN_PROGRESS: ['DELIVERING', 'DELIVERING_PRIORITY'] };
  async function bcReportFor(cfg) {
    const id = cfg.id;
    // get-general-info × 3 trạng thái chuyến (Chưa có chuyến / Đã có chuyến / Đang có chuyến):
    //  chưa gán = NONE · đơn mới = Giao + Ưu tiên giao mốc 0-6h (chiều +6-12h) Σ3 trạng thái · hàng trả Shop>48h = Trả Σ3.
    //  ⚠️ Tên loại đổi theo trạng thái: NONE/COMPLETED = DELIVER·DELIVER_PRIORITY·RETURN; IN_PROGRESS = DELIVERING·DELIVERING_PRIORITY·RETURNING → khớp bằng regex.
    let chuaGan = 0, donMoi = 0, returnShop48 = 0, ganChuaGiao = 0; // ganChuaGiao = đơn giao ĐÃ GÁN chuyến mà CHƯA giao xong (Đã có chuyến + Đang có chuyến) — số tồn hiện tại, KHÔNG phải tổng đã gán trong ngày
    for (const st of STATES3) {
      const gi = await api('/api/core/oss/v1/report/get-general-info', { hub_ids: [id], view_mode: 'CLIENT', order_type: st });
      const infos = (((gi.data || [])[0] || {}).general_infos) || [];
      infos.forEach(g => {
        if (/^DELIVER/.test(g.order_type)) {
          donMoi += _sumBk(g.order_inventories, _MOI);
          if (st === 'DAILY_TRIP_NONE') chuaGan += g.total_order || 0; else ganChuaGiao += g.total_order || 0;
        } else if (/^RETURN/.test(g.order_type)) returnShop48 += _sumBk(g.order_inventories, _GE48);
      });
    }
    // get-detail-by-status: 48h chưa gán (NONE; total+TTS) + TTS mới (NONE + IN_PROGRESS) — TTS = nhóm TIKTOK SHOP, code |TTS|
    let cg48 = 0, cg48tts = 0, ttsChuaGan = 0, ttsDonMoi = 0;
    for (const [st, status] of [['DAILY_TRIP_NONE', ['DELIVER', 'DELIVER_PRIORITY']], ['DAILY_TRIP_IN_PROGRESS', ['DELIVERING', 'DELIVERING_PRIORITY']]]) {
      const j = await api('/api/core/oss/v1/report/get-detail-by-status', { hub_id: id, order_type: st, view_mode: 'CLIENT', status });
      const dts = ((j.data || {}).detail_backlog_types) || [];
      dts.forEach(t => (t.details || []).forEach(d => {
        const isT = /\|TTS\|/.test(d.code);
        if (isT) ttsDonMoi += _sumBk(d.order_inventories, _MOI);
        if (st === 'DAILY_TRIP_NONE') { cg48 += _sumBk(d.order_inventories, _GE48); if (isT) { cg48tts += _sumBk(d.order_inventories, _GE48); ttsChuaGan += d.total_order || 0; } }
      }));
    }
    // TTS đã gán chưa giao xong = nhóm |TTS| ở trạng thái Đã có chuyến + Đang có chuyến (get-detail-by-status, không cần API chuyến đi)
    let ttsGanChuaGiao = 0;
    for (const st of ['DAILY_TRIP_COMPLETED', 'DAILY_TRIP_IN_PROGRESS']) {
      const j = await api('/api/core/oss/v1/report/get-detail-by-status', { hub_id: id, order_type: st, view_mode: 'CLIENT', status: _stTypes[st] });
      (((j.data || {}).detail_backlog_types) || []).forEach(t => (t.details || []).forEach(d => { if (/\|TTS\|/.test(d.code)) ttsGanChuaGiao += d.total_order || 0; }));
    }
    // ---- đơn mới lũy kế trong ngày (mã đơn mốc 0-6h, chiều +6-12h) ----
    const seenPrev = (prevBc && prevBc.seen && prevBc.seen.date === TODAY && prevBc.seen.hubs && prevBc.seen.hubs[id]) || [];
    const seen = new Set(seenPrev);
    if (HOUR >= 7) {
      const buckets = HOUR >= 14 ? ['0_6', '6_12'] : ['0_6'];
      for (const st of STATES3) for (const ty of _stTypes[st]) for (const bk of buckets) {
        const j = await api('/api/core/oss/v1/report/get-detail-by-code', { code: `${id}|${ty}|${bk}`, view_mode: 'CLIENT', order_type: st });
        ((j.data || {}).order_codes || []).forEach(c => seen.add(String(c)));
      }
    }
    const prevHub = (prevBc && prevBc.date === TODAY && (prevBc.hubs || []).find(h => h.hubId === id)) || null;
    const floorMoi = Math.max(prevHub && prevHub.donMoi || 0, (MOI_FLOOR_SEED[TODAY] || {})[id] || 0);
    const floorTts = Math.max(prevHub && prevHub.tts && prevHub.tts.donMoi || 0, (TTS_FLOOR_SEED[TODAY] || {})[id] || 0);
    if (HOUR >= 7) {
      donMoi = Math.max(donMoi, seen.size, floorMoi);
      let tSeen = 0; seen.forEach(c => { if (c.startsWith('VNGH')) tSeen++; });
      ttsDonMoi = Math.max(ttsDonMoi, tSeen, floorTts);
    }
    // get-backlog-transport-info × 3 packing_type (đã/chưa/không cần đóng kiện): LC giao/trả >36h
    let lcGiao36 = 0, lcTra36 = 0;
    for (const pt of ['UNPACKED', 'PACKED', 'NO_NEED_TO_PACK']) {
      const j = await api('/api/core/oss/v1/report/get-backlog-transport-info', { hub_ids: [id], packing_type: pt });
      const infos = (((j.data || [])[0] || {}).general_infos) || [];
      infos.forEach(g => { const s = _sumBk(g.order_inventories, _GE36); if (g.order_type === 'TRANSPORT_DELIVERY') lcGiao36 += s; else if (g.order_type === 'TRANSPORT_RETURN') lcTra36 += s; });
    }
    // đã gán + NV thực đi phát: chuyến giao TẠO HÔM NAY ở cả FINISHED + ON_TRIP (sáng sớm chuyến còn ON_TRIP — bản cũ chỉ quét FINISHED nên ra 0)
    // reqsig khoá /lastmile/trip/* → bỏ qua (TRIP_BLOCKED), không bịa 0: daGan/canGiao/%Gán/đơn tồn/NVPTTT = null ("không có dữ liệu" ở frontend).
    let daGan = null; let nvPhat = null; const tripCodes = [];
    if (DA) {   // Data API: đã gán = Σ đơn giao trong chuyến tạo hôm nay; NVPTTT = số tài xế có đơn giao
      daGan = 0; nvPhat = 0;
      (DA.drivers[id] || []).forEach(d => { daGan += d.ganGiao; if (d.ganGiao > 0) nvPhat++; });
    } else if (!TRIP_BLOCKED) {
      daGan = 0; const drv = new Set();
      for (const st of ['FINISHED', 'ON_TRIP']) {
        for (let pg = 1; pg <= 40; pg++) {
          const j = await api('/api/lastmile/trip/get-trip-list-by-hub', { hub_id: id, status: st, is_ready: 0, offset: (pg - 1) * 100, limit: 100, reverse: 1, page: pg, size: 100 });
          const a = j.data || []; if (!a.length) break; let allOld = true;
          a.forEach(x => {
            if (x.createDateIndex === TODAY) { const dc = x.deliverCount || 0; daGan += dc; if (dc > 0) { tripCodes.push(x.tripCode); if (x.driverName) drv.add(x.driverName); } }
            if (x.createDateIndex >= YD || x.endDateIndex >= TODAY) allOld = false;
          });
          if (a.length < 100 || (st === 'FINISHED' && allOld)) break;
        }
      }
      nvPhat = drv.size;
    }
    // TTS đã gán = đơn mã VNGH trong các chuyến giao hôm nay (kể cả đã giao xong) — dedup theo mã
    const ttsAssigned = new Set();
    if (!TRIP_BLOCKED && !DA) {
      for (const c of tripCodes) {
        for (let pg = 1; pg <= 15; pg++) {
          const j = await api('/api/lastmile/trip/get-trip-items', { trip_code: c, tripCode: c, typeList: ['DELIVER'], offset: (pg - 1) * 100, limit: 100, page: pg, size: 100 });
          const a = j.data || []; if (!a.length) break;
          a.forEach(it => { if (String(it.orderCode || '').startsWith('VNGH')) ttsAssigned.add(it.orderCode); });
          if (a.length < 100) break;
        }
      }
    }
    const _pctOrNull = (a, b) => (a == null || b == null) ? null : (b ? Math.round(a / b * 1000) / 10 : 0);
    const canGiao = TRIP_BLOCKED ? null : daGan + chuaGan;
    const ttsDaGan = TRIP_BLOCKED ? null : (DA ? (DA.drivers[id] || []).reduce((s, d) => s + d.ttsDa, 0) : ttsAssigned.size);
    const ttsCan = TRIP_BLOCKED ? null : ttsDaGan + ttsChuaGan;
    return {
      name: cfg.name, hubId: id, dinhBien: cfg.dinhBien,
      canGiao, daGan, chuaGan, ganChuaGiao, pctGan: _pctOrNull(daGan, canGiao),
      donMoi, donTon: canGiao == null ? null : Math.max(0, canGiao - donMoi), nvPhat,
      tts: { canGiao: ttsCan, daGan: ttsDaGan, chuaGan: ttsChuaGan, ganChuaGiao: ttsGanChuaGiao, pctGan: _pctOrNull(ttsDaGan, ttsCan), donMoi: ttsDonMoi, donTon: ttsCan == null ? null : Math.max(0, ttsCan - ttsDonMoi) },
      bc2: { cg48, cg48tts, lcGiao36, lcTra36, returnShop48 },
      tripBlocked: TRIP_BLOCKED,
      _seen: HOUR >= 7 ? [...seen] : []
    };
  }
  try {
    const rep = [];
    for (const cfg of BC_REPORT_HUBS) { try { rep.push(await bcReportFor(cfg)); } catch (e) { rep.push({ name: cfg.name, hubId: cfg.id, dinhBien: cfg.dinhBien, err: String((e && e.message) || e) }); } }
    const seenOut = { date: TODAY, hubs: {} };
    rep.forEach(h => { if (h._seen) { seenOut.hubs[h.hubId] = h._seen; delete h._seen; } else if (h.err && prevBc && prevBc.seen && prevBc.seen.date === TODAY && prevBc.seen.hubs && prevBc.seen.hubs[h.hubId]) seenOut.hubs[h.hubId] = prevBc.seen.hubs[h.hubId]; }); // lỗi 1 hub → giữ nguyên mã đã lưu
    out.bcReport = { generatedAt: NOW_ISO, date: TODAY, hourVN: HOUR, moiMode: HOUR >= 14 ? '0-12h' : '0-6h', hubs: rep, seen: seenOut };
  } catch (e) { out.bcReport = { err: String((e && e.message) || e) }; }

  // ===== HÀNG VỀ REALTIME (p52 "Báo cáo hàng về Realtime") — TỔNG ĐƠN MỚI NGÀY N của 32 BC Lạng Sơn + Quảng Ninh =====
  // Cùng định nghĩa Báo cáo 1 (2 BC): đơn mới = Giao + Ưu tiên giao mốc 0-6h (từ 14h thêm 6-12h), cộng 3 trạng thái chuyến; từ 07h cộng dồn MÃ đơn đã thấy trong ngày
  // (đơn giao xong biến mất khỏi báo cáo tồn đọng) → không tụt. Mã lưu gọn: 8 ký tự cuối, nối liền theo hub (tránh phình gtc_live.json).
  // Ngày quá khứ lấy từ Sheet Data_Voltotal (Ca1+Ca2) ở dashboard; `yesterday` = giá trị cuối ngày hôm qua đo realtime (dự phòng khi Sheet chưa có ngày đó).
  try {
    let prevHm = null; try { prevHm = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8')).hangMoi || null; } catch (e) { prevHm = null; }
    const HM_HUBS = HUBS.filter(h => COD_TINH.includes(h.tinh));
    const dec8 = (str) => { const a = []; for (let i = 0; i + 8 <= (str || '').length; i += 8) a.push(str.slice(i, i + 8)); return a; };
    const k8 = (c) => String(c).slice(-8).padStart(8, '_');
    const prevSameDay = !!(prevHm && prevHm.date === TODAY);
    // ---- TTS (nhóm |TTS| / mã VNGH): Tồn N-1 + Mới ca 1/2/3 theo BC cho p41 — bắt đầu tích lũy mã từ lần quét đầu tiên của ngày (accFromT); ngày đầu triển khai (accFromT>8) ca/tồn TTS = null, không bịa ----
    const accFromT = (prevSameDay && prevHm.accFromT != null) ? prevHm.accFromT : HOUR;
    const _stStatus = { DAILY_TRIP_NONE: ['DELIVER', 'DELIVER_PRIORITY'], DAILY_TRIP_COMPLETED: ['DELIVER', 'DELIVER_PRIORITY'], DAILY_TRIP_IN_PROGRESS: ['DELIVERING', 'DELIVERING_PRIORITY'] };
    async function ttsInv(id, st) { // đơn TTS mới (mốc _MOI) + tồn (mốc _TON_N1) của 1 trạng thái chuyến; rỗng ≠ 0 → gọi lại, vẫn lỗi thì throw
      for (let k = 0; k < 4; k++) {
        const j = await api('/api/core/oss/v1/report/get-detail-by-status', { hub_id: id, order_type: st, view_mode: 'CLIENT', status: _stStatus[st] });
        if (j && j.data && !Array.isArray(j.data) && Array.isArray(j.data.detail_backlog_types)) {
          const o = { moi: 0, ton: 0 };
          j.data.detail_backlog_types.forEach(t => (t.details || []).forEach(d => { if (/\|TTS\|/.test(d.code)) { o.moi += _sumBk(d.order_inventories, _MOI); o.ton += _sumBk(d.order_inventories, _TON_N1); } }));
          return o;
        }
        await sleep(500 * (k + 1));
      }
      throw new Error('API rỗng/lỗi get-detail-by-status (' + st + ')');
    }
    async function hangMoiFor(h) {
      const id = String(h.id);
      let live = 0, tonLive = 0;
      let ttsLive = null; // {live, tonLive} của TTS; lỗi → null (giữ số lần trước)
      const bslCodes = [], bslCodesT = [];
      if (BLS) {
        // Nguồn bảng tồn kho Data API (ảnh chụp ~hàng giờ): đơn mới = DELIVER (mọi trạng thái chuyến) trong mốc _MOI, tồn N-1 = mốc _TON_N1; TTS = client_group 'TTS'.
        if (!(BLS.byHub[id] || []).length) throw new Error('hub không có dòng nào trong bảng tồn kho');
        let lT = 0, tT = 0;
        (BLS.byHub[id] || []).filter(r => r.backlog_type === 'DELIVER').forEach(r => {
          const bk = BL_ALL[blIdx(r.aging_h)]; const isT = String(r.client_group).toUpperCase() === 'TTS';
          if (_MOI.has(bk)) { live++; bslCodes.push(r.order_code); if (isT) { lT++; bslCodesT.push(r.order_code); } }
          if (_TON_N1.has(bk)) { tonLive++; if (isT) tT++; }
        });
        ttsLive = { live: lT, tonLive: tT };
      } else {
      for (const st of STATES3) {
        const gi = await api('/api/core/oss/v1/report/get-general-info', { hub_ids: [id], view_mode: 'CLIENT', order_type: st });
        (((gi.data || [])[0] || {}).general_infos || []).forEach(g => { if (/^DELIVER/.test(g.order_type)) { live += _sumBk(g.order_inventories, _MOI); tonLive += _sumBk(g.order_inventories, _TON_N1); } });
      }
      try { let lT = 0, tT = 0; for (const st of STATES3) { const o = await ttsInv(id, st); lT += o.moi; tT += o.ton; } ttsLive = { live: lT, tonLive: tT }; } catch (e) { if (e.auth) throw e; ttsLive = null; }
      }
      const seen = new Set(prevSameDay && prevHm.seen && prevHm.seen.hubs ? dec8(prevHm.seen.hubs[id]) : []);
      const seenT = new Set(prevSameDay && prevHm.seen && prevHm.seen.hubsT ? dec8(prevHm.seen.hubsT[id]) : []);
      if (BLS && HOUR >= 7) { bslCodes.forEach(c => seen.add(k8(c))); bslCodesT.forEach(c => seenT.add(k8(c))); }
      else if (HOUR >= 7) {
        const buckets = HOUR >= 14 ? ['0_6', '6_12'] : ['0_6'];
        for (const st of STATES3) for (const ty of _stTypes[st]) for (const bk of buckets) {
          const j = await api('/api/core/oss/v1/report/get-detail-by-code', { code: `${id}|${ty}|${bk}`, view_mode: 'CLIENT', order_type: st });
          ((j.data || {}).order_codes || []).forEach(c => { seen.add(k8(c)); if (String(c).startsWith('VNGH')) seenT.add(k8(c)); });
        }
      }
      const prevH = prevSameDay ? (prevHm.hubs || []).find(x => x.hubId === id) : null;
      const donMoi = HOUR >= 7 ? Math.max(live, seen.size, prevH ? prevH.donMoi || 0 : 0) : Math.max(live, prevH ? prevH.donMoi || 0 : 0);
      // --- Hàng tồn N-1: chụp cứng ở lần quét đầu ≥7h rồi giữ nguyên cả ngày (prevH.tonFrozen=true) ---
      let tonN1, tonFrozen;
      if (prevH && prevH.tonFrozen) { tonN1 = prevH.tonN1 || 0; tonFrozen = true; }
      else if (HOUR >= 7) { tonN1 = tonLive; tonFrozen = true; }
      else { tonN1 = tonLive; tonFrozen = false; }
      // --- Ca 1/2/3: chốt đơn mới tích lũy tại mốc 9h & 15h; mỗi ca đứng yên sau mốc của nó ---
      const _ps = (prevH && prevH.caSnap) || {};
      let at9 = (_ps.at9 != null) ? _ps.at9 : null, at15 = (_ps.at15 != null) ? _ps.at15 : null;
      if (HOUR >= 9 && at9 == null) at9 = donMoi;   // chốt ca1 ở lần quét đầu ≥9h
      if (HOUR >= 15 && at15 == null) at15 = donMoi; // chốt ca2 ở lần quét đầu ≥15h
      const ca1 = (at9 != null) ? at9 : donMoi;                                   // <9h: ca1 chạy realtime
      const ca2 = (at15 != null) ? (at15 - at9) : (at9 != null ? donMoi - at9 : 0); // 9h–15h: ca2 chạy realtime
      const ca3 = (at15 != null) ? (donMoi - at15) : 0;                            // ≥15h: ca3 chạy realtime (tham khảo)
      // --- TTS: cùng logic Tổng (tồn chụp cứng lần quét đầu 7h–12h; ca1/2/3 chốt ở 9h & 15h) ---
      const prevT = prevH && prevH.tts ? prevH.tts : null;
      let tts = prevT; // lỗi API → giữ số lần trước cùng ngày
      if (ttsLive) {
        const donMoiT = HOUR >= 7 ? Math.max(ttsLive.live, seenT.size, prevT ? prevT.donMoi || 0 : 0) : Math.max(ttsLive.live, prevT ? prevT.donMoi || 0 : 0);
        let tonN1T, tonFrozenT;
        if (prevT && prevT.tonFrozen) { tonN1T = prevT.tonN1; tonFrozenT = true; }
        else if (HOUR >= 7 && HOUR < 12) { tonN1T = ttsLive.tonLive; tonFrozenT = true; }
        else if (HOUR < 7) { tonN1T = ttsLive.tonLive; tonFrozenT = false; }
        else { tonN1T = null; tonFrozenT = false; } // sau 12h mà chưa chụp được tồn đầu ngày → không có số (không lấy tồn cuối ngày thay)
        const _pt = (prevT && prevT.caSnap) || {};
        let t9 = (_pt.at9 != null) ? _pt.at9 : null, t15 = (_pt.at15 != null) ? _pt.at15 : null;
        if (HOUR >= 9 && t9 == null) t9 = donMoiT;
        if (HOUR >= 15 && t15 == null) t15 = donMoiT;
        const valid = accFromT <= 8;
        const c1 = (t9 != null) ? t9 : donMoiT, c2 = (t15 != null) ? (t15 - t9) : (t9 != null ? donMoiT - t9 : 0), c3 = (t15 != null) ? (donMoiT - t15) : 0;
        tts = { donMoi: donMoiT, live: ttsLive.live, tonN1: tonN1T, tonFrozen: tonFrozenT, caSnap: { at9: t9, at15: t15 }, valid, ca1: valid ? c1 : null, ca2: valid ? c2 : null, ca3: valid ? c3 : null };
      }
      return { name: h.name, hubId: id, am: h.am, tinh: h.tinh, donMoi, live, tonN1, tonFrozen, caSnap: { at9, at15 }, ca1, ca2, ca3, tts, _seenT: HOUR >= 7 ? [...seenT].join('') : (prevSameDay && prevHm.seen && prevHm.seen.hubsT ? (prevHm.seen.hubsT[id] || '') : ''), _seen: HOUR >= 7 ? [...seen].join('') : (prevSameDay && prevHm.seen && prevHm.seen.hubs ? (prevHm.seen.hubs[id] || '') : '') };
    }
    const hmRes = await pool(HM_HUBS, 4, async (h) => { try { return await hangMoiFor(h); } catch (e) { if (e.auth) throw e; const prevH = prevSameDay ? (prevHm.hubs || []).find(x => x.hubId === String(h.id)) : null; return { name: h.name, hubId: String(h.id), am: h.am, tinh: h.tinh, donMoi: prevH ? prevH.donMoi || 0 : null, live: null, tonN1: prevH ? (prevH.tonN1 || 0) : null, tonFrozen: prevH ? !!prevH.tonFrozen : false, caSnap: prevH ? (prevH.caSnap || {}) : {}, ca1: prevH ? (prevH.ca1 != null ? prevH.ca1 : null) : null, ca2: prevH ? (prevH.ca2 != null ? prevH.ca2 : null) : null, ca3: prevH ? (prevH.ca3 != null ? prevH.ca3 : null) : null, tts: prevH ? (prevH.tts || null) : null, _seenT: prevSameDay && prevHm.seen && prevHm.seen.hubsT ? (prevHm.seen.hubsT[String(h.id)] || '') : '', err: String((e && e.message) || e), _seen: prevSameDay && prevHm.seen && prevHm.seen.hubs ? (prevHm.seen.hubs[String(h.id)] || '') : '' }; } });
    const seenHm = { date: TODAY, hubs: {}, hubsT: {} };
    hmRes.forEach(h => { seenHm.hubs[h.hubId] = h._seen || ''; seenHm.hubsT[h.hubId] = h._seenT || ''; delete h._seen; delete h._seenT; });
    // giá trị CUỐI ngày hôm qua (đo realtime) — chốt khi sang ngày mới, giữ nguyên cả ngày
    let yest = (prevHm && prevHm.yesterday) || null;
    if (prevHm && prevHm.date && prevHm.date !== TODAY) yest = { date: prevHm.date, mode: prevHm.moiMode, hubs: Object.fromEntries((prevHm.hubs || []).filter(x => x.donMoi != null).map(x => [x.name, x.donMoi])) };
    const accFrom = (prevSameDay && prevHm.accFrom != null) ? prevHm.accFrom : HOUR; // giờ bắt đầu tích lũy mã đơn trong ngày (<=7 là đủ cả ngày)
    out.hangMoi = { generatedAt: NOW_ISO, date: TODAY, hourVN: HOUR, moiMode: HOUR >= 14 ? '0-12h' : '0-6h', accFrom, accFromT, hubs: hmRes, yesterday: yest, seen: seenHm };
    console.log(`[hangmoi] ${hmRes.length} hub, tổng đơn mới ${hmRes.reduce((s2, x) => s2 + (x.donMoi || 0), 0)} (mốc ${out.hangMoi.moiMode}), lỗi ${hmRes.filter(x => x.err).length}`);
  } catch (e) { if (e && e.auth) throw e; out.hangMoi = { err: String((e && e.message) || e) }; }

  // ===== TỒN LC - TỒN TRẢ SHOP (p55) — 32 BC Lạng Sơn + Quảng Ninh =====
  // Nguồn 1 (nhanh.ghn.vn/lastmile/report/backlog-rotation): Luân chuyển GIAO + Luân chuyển TRẢ, từ mốc 36-48h trở lên → get-backlog-transport-info × 3 kiểu đóng kiện
  //   (chưa đóng kiện = UNPACKED, đã đóng kiện = PACKED, không cần đóng kiện = NO_NEED_TO_PACK; cộng cả 3 — cùng cách tính LC>36h của Báo cáo 2 BC).
  // Nguồn 2 (nhanh.ghn.vn/lastmile/report/backlog-lgt): đơn TRẢ (trả Shop), từ mốc 48-72h trở lên → get-general-info × 3 trạng thái chuyến
  //   (chưa có chuyến + đã có chuyến + đang có chuyến, cộng cả 3 — cùng cách tính hàng trả Shop>48h của Báo cáo 2 BC).
  // ⚠️ api() trả {data:[]} khi lỗi/hết lần thử → KHÔNG được coi là 0 đơn: phản hồi rỗng phải gọi lại, vẫn rỗng thì hub đó ghi err (frontend hiển thị "Chưa có", không bịa số 0).
  try {
    const LC_B = ['36_48', '48_72', '72_96', '96_120', '120_192', '192'];
    const TRA_B = ['48_72', '72_96', '96_120', '120_192', '192'];
    const bkArr = (inv, list) => list.map(b => (inv || []).filter(x => x.duration === b).reduce((s2, x) => s2 + (x.total_order || 0), 0));
    const addArr = (a, b) => a.map((v, i) => v + b[i]);
    let lastBad = '';
    const okApi = async (p, body) => {
      for (let k = 0; k < 4; k++) {
        const j = await api(p, body);
        if (j && Array.isArray(j.data) && j.data.length) return j;
        lastBad = JSON.stringify(j || null).slice(0, 160);
        await sleep(600 * (k + 1));
      }
      throw new Error('API rỗng/lỗi: ' + p.split('/').pop() + ' → ' + lastBad);
    };
    const TL_HUBS = HUBS.filter(h => COD_TINH.includes(h.tinh));
    // MÃ ĐƠN từng ô (đại nhân đặt 07/12 — file Excel backlog AM–BC–Mã đơn–Loại): mỗi ô có inventory.code → get-backlog-transport-detail-by-code (LC) /
    // get-detail-by-code (trả Shop) trả data.order_codes. Lỗi 1 ô KHÔNG làm hỏng số đếm của hub — ghi vào ordErr, frontend so với số đếm để cảnh báo thiếu.
    const detApi = async (p, body) => {
      for (let k = 0; k < 4; k++) {
        const j = await api(p, body);
        if (j && j.data && Array.isArray(j.data.order_codes)) return j.data.order_codes;
        await sleep(600 * (k + 1));
      }
      return null;
    };
    function tonLcFromBLS(h) {
      const id = String(h.id); const rows = BLS.byHub[id] || [];
      if (!rows.length) throw new Error('hub không có dòng nào trong bảng tồn kho');
      const lcGiao = LC_B.map(() => 0), lcTra = LC_B.map(() => 0), traShop = TRA_B.map(() => 0); const ords = [];
      rows.forEach(r => {
        const b = BL_ALL[blIdx(r.aging_h)], tp = r.backlog_type, oc = r.order_code;
        if (tp === 'TRANSPORT_DELIVERY' && LC_B.includes(b)) { lcGiao[LC_B.indexOf(b)]++; ords.push(['g', b, oc]); }
        else if (tp === 'TRANSPORT_RETURN' && LC_B.includes(b)) { lcTra[LC_B.indexOf(b)]++; ords.push(['t', b, oc]); }
        else if (b === '24_36' && (tp === 'TRANSPORT_DELIVERY' || tp === 'TRANSPORT_RETURN')) ords.push([tp === 'TRANSPORT_DELIVERY' ? 'g' : 't', b, oc]); // mốc 24-36h chỉ để xuất file Backlog (p59) — KHÔNG vào số đếm tonLC (≥36h)
        else if (tp === 'RETURN' && TRA_B.includes(b)) { traShop[TRA_B.indexOf(b)]++; ords.push(['s', b, oc]); }
      });
      return { name: h.name, hubId: id, am: h.am, tinh: h.tinh, lcGiao, lcTra, traShop, _ords: ords, _ordErr: 0 };
    }
    async function tonLcFor(h) {
      if (BLS) return tonLcFromBLS(h);
      const id = String(h.id);
      let lcGiao = LC_B.map(() => 0), lcTra = LC_B.map(() => 0), traShop = TRA_B.map(() => 0);
      const ords = []; let ordErr = 0;   // ords: [loại 'g'|'t'|'s', mốc, mã đơn]
      for (const pt of ['UNPACKED', 'PACKED', 'NO_NEED_TO_PACK']) {
        const j = await okApi('/api/core/oss/v1/report/get-backlog-transport-info', { hub_ids: [id], packing_type: pt });
        for (const g of ((j.data[0] || {}).general_infos || [])) {
          const isG = g.order_type === 'TRANSPORT_DELIVERY', isT = g.order_type === 'TRANSPORT_RETURN';
          if (isG) lcGiao = addArr(lcGiao, bkArr(g.order_inventories, LC_B));
          else if (isT) lcTra = addArr(lcTra, bkArr(g.order_inventories, LC_B));
          else continue;
          for (const x of (g.order_inventories || [])) {
            if (!LC_B.includes(x.duration) || !(x.total_order > 0)) continue;
            const oc = await detApi('/api/core/oss/v1/report/get-backlog-transport-detail-by-code', { code: x.code, packing_type: pt });
            if (!oc) { ordErr += x.total_order; continue; }
            oc.forEach(c => ords.push([isG ? 'g' : 't', x.duration, c]));
            if (oc.length !== x.total_order) ordErr += Math.abs(x.total_order - oc.length);
          }
        }
      }
      for (const st of STATES3) {
        const j = await okApi('/api/core/oss/v1/report/get-general-info', { hub_ids: [id], view_mode: 'CLIENT', order_type: st });
        for (const g of ((j.data[0] || {}).general_infos || [])) {
          if (!/^RETURN/.test(g.order_type)) continue;
          traShop = addArr(traShop, bkArr(g.order_inventories, TRA_B));
          for (const x of (g.order_inventories || [])) {
            if (!TRA_B.includes(x.duration) || !(x.total_order > 0)) continue;
            const oc = await detApi('/api/core/oss/v1/report/get-detail-by-code', { code: x.code, view_mode: 'CLIENT', order_type: st });
            if (!oc) { ordErr += x.total_order; continue; }
            oc.forEach(c => ords.push(['s', x.duration, c]));
            if (oc.length !== x.total_order) ordErr += Math.abs(x.total_order - oc.length);
          }
        }
      }
      return { name: h.name, hubId: id, am: h.am, tinh: h.tinh, lcGiao, lcTra, traShop, _ords: ords, _ordErr: ordErr };
    }
    const tlRes = await pool(TL_HUBS, 4, async (h) => { try { return await tonLcFor(h); } catch (e) { if (e.auth) throw e; return { name: h.name, hubId: String(h.id), am: h.am, tinh: h.tinh, lcGiao: null, lcTra: null, traShop: null, err: String((e && e.message) || e) }; } });
    // tách mã đơn ra khỏi tonLC.hubs → out.tonLCOrders {rows:[[tên BC, loại g|t|s, mốc, mã đơn]], errHubs:{tên BC: số đơn thiếu mã}} (nguồn file Excel backlog)
    const tlOrdRows = [], tlOrdErr = {};
    tlRes.forEach(x => {
      if (x._ords) x._ords.forEach(o => tlOrdRows.push([x.name, o[0], o[1], o[2]]));
      if (x._ordErr) tlOrdErr[x.name] = x._ordErr;
      delete x._ords; delete x._ordErr;
    });
    out.tonLCOrders = { generatedAt: NOW_ISO, date: TODAY, hourVN: HOUR, rows: tlOrdRows, errHubs: tlOrdErr, ...(BLS ? { lc24: true } : {}) };
    out.tonLC = { generatedAt: NOW_ISO, date: TODAY, hourVN: HOUR, buckets: { lc: LC_B, tra: TRA_B }, hubs: tlRes, ...(BLS ? { source: 'data-api:ops.dtm_ops_backlog_order', snapshotAt: BLS.at } : {}) };
    const _sm = (k) => tlRes.reduce((s2, x) => s2 + (x[k] ? x[k].reduce((a, b) => a + b, 0) : 0), 0);
    console.log(`[tonlc] ${tlRes.length} hub — LC giao ≥36h ${_sm('lcGiao')} · LC trả ≥36h ${_sm('lcTra')} · Trả Shop ≥48h ${_sm('traShop')} · lỗi ${tlRes.filter(x => x.err).length}`);
  } catch (e) { if (e && e.auth) throw e; out.tonLC = { err: String((e && e.message) || e) }; }

  // ===== KHO CHUYỂN TIẾP (KCT) QUẢNG NINH + LẠNG SƠN (đại nhân đặt 09/12 — làm theo bot KCT Hải Phòng của AM Quang, hiển thị trên dashboard p60) =====
  // Nguồn (đều /api/core/*, không dính reqsig): get-detail-by-status {hub_id, status:[TRANSPORT_DELIVERY,TRANSPORT_RETURN]} → tồn luân chuyển giao/trả CHIA THEO NHÓM KHÁCH
  // (TTS Express/Bulky/Reverse, SPE Express/Bulky/Reverse/SPX, KHÁC, Con Cưng…) × MỐC GIỜ; get-backlog-transport-detail-by-code {code "hub|loại|nhóm|mốc"} → MÃ ĐƠN thật;
  // /api/core/oms/get-multi {orderCodes} → delivery.cityName/districtName (QUẬN/HUYỆN ĐÍCH) + operation.items (số KIỆN). Cảnh báo ≥24h (mốc 24_36 trở lên).
  // ⚠️ api() trả {data:[]} khi lỗi mạng/rate-limit → KHÔNG được coi là 0: mọi lệnh có retry + đối chiếu số mã lấy được với số kỳ vọng (bài học AM Quang 14/09 + sự cố 07/12), hụt thì ghi short.
  try {
    const KCT_HUBS = [{ id: '20792000', name: 'KCT Quảng Ninh', tinh: 'Quảng Ninh' }, { id: '20773000', name: 'KCT Lạng Sơn', tinh: 'Lạng Sơn' }];
    const KBK = ['0_6', '6_12', '12_24', '24_36', '36_48', '48_72', '72_96', '96_120', '120_192', '192'];
    const KGE24 = new Set(['24_36', '36_48', '48_72', '72_96', '96_120', '120_192', '192']);
    let prevKct = null; try { prevKct = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8')).kct || null; } catch (e) { prevKct = null; }
    const kApi = async (p, body, check) => {
      let last = '';
      for (let k = 0; k < 4; k++) { const j = await api(p, body); if (check(j)) return j; last = JSON.stringify(j || null).slice(0, 120); await sleep(800 * (k + 1)); }
      throw new Error('KCT API rỗng/lỗi: ' + p.split('/').pop() + ' → ' + last);
    };
    // Nguồn BLS (bảng ops.dtm_ops_backlog_order): nhóm khách = client_group × service_type (bảng không có Bulky/Reverse/SPX/Con Cưng như bản cũ).
    // Loại action TRANSFER_TO_TRUCK (đã chuyển lên xe, rời kho) — đối chiếu 10/12 09:15 KCT Quảng Ninh: trả 40/40, giao TTS 549/549, SPE 357/356; tổng giao lệch ~4 đơn.
    function kctFromBLS(h) {
      const all = (BLS.byHub[String(h.id)] || []);
      if (!all.length) throw new Error('KCT không có dòng nào trong bảng tồn kho');
      const rows = all.filter(r => r.action !== 'TRANSFER_TO_TRUCK');
      const side = { giao: { groups: [], total: 0, ge24: 0 }, tra: { groups: [], total: 0, ge24: 0 } }; const codes = { giao: [], tra: [] };
      const hubNm = {}; HUBS.forEach(x => { hubNm[String(x.id)] = x.name; });   // id kho → tên BC (hub_map_bc.json)
      const gname = (r) => ({ TTS: 'TTS', SHOPEE: 'SPE', SME: 'SME' }[String(r.client_group).toUpperCase()] || String(r.client_group || 'KHÁC')) + ' ' + (r.service_type || '');
      for (const key of ['giao', 'tra']) {
        const tp = key === 'giao' ? 'TRANSPORT_DELIVERY' : 'TRANSPORT_RETURN'; const gm = {}; const bm = {};
        rows.filter(r => r.backlog_type === tp).forEach(r => {
          const nm = gname(r).trim(); const g = gm[nm] || (gm[nm] = { key: nm, name: nm, total: 0, b: {}, ge24: 0 });
          const bk = KBK[blIdx(r.aging_h)]; g.b[bk] = (g.b[bk] || 0) + 1; g.total++; if (KGE24.has(bk)) g.ge24++;
          side[key].total++; if (KGE24.has(bk)) side[key].ge24++; codes[key].push(r.order_code);
          // theo BƯU CỤC NHẬN: giao = kho giao (deliver_warehouse_id), trả = kho trả (return_warehouse_id); thiếu cột/giá trị → '(Không rõ)'
          const wid = key === 'giao' ? r.dwh : r.rwh; const wk = (wid == null || wid === '') ? '' : String(wid);
          const bn = wk ? (hubNm[wk] || ('Kho ' + wk)) : '(Không rõ)';
          const bg = bm[bn] || (bm[bn] = { key: bn, name: bn, id: wk, total: 0, b: {}, ge24: 0 }); bg.b[bk] = (bg.b[bk] || 0) + 1; bg.total++; if (KGE24.has(bk)) bg.ge24++;
        });
        side[key].groups = Object.values(gm).sort((a, b2) => b2.total - a.total);
        side[key].bc = Object.values(bm).sort((a, b2) => b2.total - a.total);
      }
      return { side, codes, excluded: all.length - rows.length };
    }
    // Kho nhận chưa có trong hub_map_bc.json (BC ngoài 32 BC theo dõi, kho trung chuyển...) → tra TÊN kho ở sr_dim.dim_warehouse (CHỈ lấy id + tên kho, không lấy cột người)
    // Tên kho gần như không đổi → lưu trong gtc_live.json.whNames, CHỈ hỏi Data API mã chưa có (và làm mới 1 lần/ngày) — trước đây mỗi lượt quét tốn 2 lượt hạn mức (02/01/2027)
    let _whChain = Promise.resolve();
    function whNamesFor(ids) {
      const run = async () => {
        const stale = WH_CACHE.updated !== TODAY_ISO;
        const miss = ids.filter(id => stale || !Object.prototype.hasOwnProperty.call(WH_CACHE.names, id));
        if (miss.length) {
          const { rows } = await dataApiQuery(`SELECT warehouse_id AS wid, warehouse_name AS wn FROM sr_dim.dim_warehouse WHERE warehouse_id IN (${miss.join(',')})`);
          const got = {}; rows.forEach(x => { if (x.wn) got[String(x.wid)] = String(x.wn); });
          miss.forEach(id => { WH_CACHE.names[id] = got[id] || (WH_CACHE.names[id] || ''); });
          if (stale) WH_CACHE.updated = TODAY_ISO;
        }
        const nm = {}; ids.forEach(id => { if (WH_CACHE.names[id]) nm[id] = WH_CACHE.names[id]; });
        return nm;
      };
      const pr = _whChain.then(run, run); _whChain = pr.catch(() => {}); return pr;
    }
    async function kctNameBc(r) {
      const lists = ['giao', 'tra'].map(k => (r[k] && r[k].bc) || []);
      const need = [...new Set(lists.flat().filter(x => x.id && x.name.startsWith('Kho ')).map(x => String(+x.id)))].filter(x => /^\d+$/.test(x));
      if (!need.length) return;
      try {
        const nm = await whNamesFor(need);
        lists.flat().forEach(x => { if (x.id && x.name.startsWith('Kho ') && nm[String(+x.id)]) { x.name = nm[String(+x.id)]; x.key = x.name; } });
        console.log(`[kct] tra tên kho: ${Object.keys(nm).length}/${need.length}`);
      } catch (e) { console.warn('[kct] tra tên kho lỗi (giữ nhãn "Kho <id>"):', String((e && e.message) || e).slice(0, 120)); }
    }
    async function kctScan(h) {
      let blsPre = null;
      if (BLS) blsPre = kctFromBLS(h);
      const d = blsPre ? { data: { detail_backlog_types: [] } } : await kApi('/api/core/oss/v1/report/get-detail-by-status', { hub_id: h.id, status: ['TRANSPORT_DELIVERY', 'TRANSPORT_RETURN'] }, j => j && j.data && Array.isArray(j.data.detail_backlog_types));
      const side = blsPre ? blsPre.side : { giao: { groups: [], total: 0, ge24: 0 }, tra: { groups: [], total: 0, ge24: 0 } };
      const combos = { giao: [], tra: [] };   // {code, n}
      for (const t of d.data.detail_backlog_types) {
        const key = t.backlog_type === 'TRANSPORT_DELIVERY' ? 'giao' : (t.backlog_type === 'TRANSPORT_RETURN' ? 'tra' : null); if (!key) continue;
        for (const x of (t.details || [])) {
          const b = {}; let ge24 = 0;
          for (const inv of (x.order_inventories || [])) { b[inv.duration] = (b[inv.duration] || 0) + (inv.total_order || 0); if (KGE24.has(inv.duration)) ge24 += inv.total_order || 0; if (inv.total_order > 0) combos[key].push({ code: inv.code, n: inv.total_order }); }
          const tot = KBK.reduce((s2, k2) => s2 + (b[k2] || 0), 0);
          side[key].groups.push({ key: String(x.code || '').split('|')[2] || x.name, name: x.name, total: x.total_order != null ? x.total_order : tot, b, ge24 });
          side[key].total += x.total_order != null ? x.total_order : tot; side[key].ge24 += ge24;
        }
        side[key].groups.sort((a, b2) => b2.total - a.total);
      }
      // quận/huyện đích: mã đơn từng tổ hợp → get-multi
      let shortCodes = 0, shortMulti = 0; const dist = { giao: {}, tra: {} };
      for (const key of ['giao', 'tra']) {
        const codes = blsPre ? blsPre.codes[key].slice() : [];
        for (const c of combos[key]) {
          let got = [];
          for (let k = 0; k < 3; k++) { const j = await api('/api/core/oss/v1/report/get-backlog-transport-detail-by-code', { code: c.code }); got = ((j && j.data) || {}).order_codes || []; if (got.length >= c.n) break; await sleep(1200); }
          if (got.length < c.n) { shortCodes += c.n - got.length; console.error(`[kct] hụt mã ${c.code}: kỳ vọng ${c.n}, lấy ${got.length}`); }
          codes.push(...got); await sleep(700);
        }
        const uniq = [...new Set(codes)];   // 1 đơn có thể nằm ở 2 tổ hợp → gửi get-multi mã DUY NHẤT (đối chiếu số nhận về với số mã duy nhất, tránh báo hụt giả)
        for (let i = 0; i < uniq.length; i += 2500) {
          const chunk = uniq.slice(i, i + 2500); let res = [];
          for (let k = 0; k < 3; k++) { const j = await api('/api/core/oms/get-multi', { orderCodes: chunk, data: ['operation,delivery,return,picking'] }); res = (j && j.data) || []; if (Array.isArray(res) && res.length >= chunk.length) break; await sleep(2000); }
          if (res.length < chunk.length) { shortMulti += chunk.length - res.length; console.error(`[kct] hụt get-multi ${h.name} ${key}: gửi ${chunk.length}, nhận ${res.length}`); }
          for (const it of res) {
            const dv = it.delivery || {}; const dn = (dv.cityName || '').trim() === h.tinh ? (dv.districtName || '(Không rõ)') : ('Ngoài ' + h.tinh);
            const o = dist[key][dn] || (dist[key][dn] = { don: 0, kien: 0 }); o.don++; o.kien += ((it.operation || {}).items || []).length || 1;
          }
          await sleep(500);
        }
      }
      const toArr = (m) => Object.keys(m).map(k2 => ({ d: k2, don: m[k2].don, kien: m[k2].kien })).sort((a, b2) => b2.don - a.don);
      return { id: h.id, name: h.name, tinh: h.tinh, giao: side.giao, tra: side.tra, dist: { giao: toArr(dist.giao), tra: toArr(dist.tra) }, short: { codes: shortCodes, multi: shortMulti }, ...(blsPre ? { source: 'data-api:ops.dtm_ops_backlog_order', snapshotAt: BLS.at, excludedOnTruck: blsPre.excluded } : {}) };
    }

    // ---------- GIAI ĐOẠN 2: XE CHẠY (TMS) — theo bot KCT Hải Phòng ----------
    // /tms/v1/transportation/get-upcoming-transports (chuyến sắp đến kho + thống kê giờ/tải trọng; locationType = 'GHN_HUB' bắt từ trang nhanh.ghn.vn/ktc-van-tai),
    // GET /tms/v1/stop?q={transportationCode} (lộ trình từng điểm dừng: giờ dự kiến/thực tế, seal) trên inside-prd-api.ghn.vn, Bearer GHN_SESSION.
    // Lỗi mạng/TMS → throw (phần xe lỗi riêng, KHÔNG làm hỏng phần tồn kho); hết hạn chuyến trễ vẫn gộp dồn lịch sử trong ngày (chuyến đến kho xong biến khỏi bảng "sắp đến").
    const TMS_BASE = 'https://inside-prd-api.ghn.vn';
    const tmsReq = async (method, p, payload) => {
      let last = '';
      for (let k = 0; k < 3; k++) {
        try {
          const opt = { method, headers: { 'Authorization': 'Bearer ' + SES } }; let url = TMS_BASE + p;
          if (method === 'POST') { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(payload); } else if (payload) url += '?' + new URLSearchParams(payload).toString();
          const r = await fetch(url, opt);
          if (r.status === 401 || r.status === 403) throw Object.assign(new Error('TMS AUTH HTTP ' + r.status), { fatal: true });
          if (r.status === 429) { last = 'HTTP 429'; await sleep(900 * (k + 1)); continue; }
          const j = await r.json();
          if (j && j.status === 'OK') return j;
          last = JSON.stringify(j || null).slice(0, 120);
        } catch (e) { if (e.fatal) throw e; last = String((e && e.message) || e).slice(0, 120); }
        await sleep(700 * (k + 1));
      }
      throw new Error('TMS lỗi ' + p.split('/').pop() + ' → ' + last);
    };
    const kctUpcoming = async (hubId, off) => {
      const vn = new Date(Date.now() + 7 * 3600e3); const d0 = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()) - 7 * 3600e3 + off * 86400e3;
      const j = await tmsReq('POST', '/tms/v1/transportation/get-upcoming-transports', { offset: 0, limit: 1000, partnerTransportationCode: '', vehiclePlate: '', startTime: new Date(d0).toISOString(), endTime: new Date(d0 + 86400e3 - 1).toISOString(), locationId: hubId, locationType: 'GHN_HUB', source: 'INSIDE_WEB_APP/ktc-van-tai/transport/initialization' });
      return (j.data || [{}])[0] || {};
    };
    const kctStops = async (code) => { const j = await tmsReq('GET', '/tms/v1/stop', { q: JSON.stringify({ transportationCode: code }) }); return (j.data || []).slice().sort((a, b) => (a.stopIndex || 0) - (b.stopIndex || 0)); };
    const isoD = (x) => { if (!x) return null; const d = new Date(String(x)); return isNaN(d) ? null : d; };
    const mnD = (a, b) => Math.round((a - b) / 60000);
    // Phân tích lộ trình: tìm CHẶNG đóng góp trễ lớn nhất so với kế hoạch (≥15p) — port từ analyze_kct_trip_stops của bot Hải Phòng
    function kctAnalyze(stops, now) {
      const tl = [], contrib = []; let prev = null;
      stops.forEach((s, i) => {
        const name = s.locationName || s.locationId || ('Điểm ' + (i + 1));
        const ea = isoD(s.expectedArrivalTime), ed = isoD(s.expectedDepartureTime), a = isoD(s.arrivalTime), d = isoD(s.departureTime);
        const planDwell = (ea && ed) ? mnD(ed, ea) : null; const sct = isoD(s.seal_checked_time);
        const e = { n: name, ad: (a && ea) ? mnD(a, ea) : null, dw: (a && d) ? mnD(d, a) : null, pd: planDwell, dd: (d && ed) ? mnD(d, ed) : null, st: s.status || '', sm: (a && sct) ? mnD(sct, a) : null };
        if (prev) {
          const pd_ = isoD(prev.departureTime), ped = isoD(prev.expectedDepartureTime);
          if (pd_ && ped && ea) {
            const planTr = mnD(ea, ped);
            if (a) { const over = mnD(a, pd_) - planTr; e.tr = mnD(a, pd_); e.ptr = planTr; if (over >= 15) contrib.push([over, `chạy chậm chặng ${prev.locationName}→${name}`]); }
            else { const over = mnD(now, pd_) - planTr; e.tr = mnD(now, pd_); e.ptr = planTr; e.live = 'run'; if (over >= 15) contrib.push([over, `đang chạy quá thời gian chặng ${prev.locationName}→${name}`]); }
          }
        }
        if (a && d && planDwell != null) { const over = e.dw - planDwell; if (over >= 15) contrib.push([over, `dừng lâu tại ${name}`]); }
        else if (a && !d && planDwell != null) { const over = mnD(now, a) - planDwell; e.dw = mnD(now, a); e.live = 'stay'; if (over >= 15) contrib.push([over, `đang dừng quá lâu tại ${name}`]); }
        if (i === 0 && !a && ea && now > ea && mnD(now, ea) >= 15) contrib.push([mnD(now, ea), `chưa đến điểm đầu ${name}`]);
        else if (i === 0 && a && ea && mnD(a, ea) >= 15) contrib.push([mnD(a, ea), `đến điểm đầu ${name} muộn`]);
        tl.push(e); prev = s;
      });
      const finished = stops.length > 0 && stops.every(s => s.status === 'COMPLETED');
      let cu, v;
      if (contrib.length) { contrib.sort((x, y) => y[0] - x[0]); cu = `${contrib[0][1]} (+${contrib[0][0]}p so với kế hoạch)`; if (contrib.length > 1) cu += '; ' + contrib.slice(1, 3).map(([o, t]) => `${t} (+${o}p)`).join('; '); v = contrib[0][0]; }
      else { cu = 'Không chặng nào vượt kế hoạch >15p (trễ nhẹ/kế thừa)'; v = 0; }
      return { cu, v, tl, f: finished ? 1 : 0 };
    }
    // Cảnh báo điểm dừng ĐANG diễn ra (không lưu trạng thái đã gửi — dashboard chỉ hiển thị tại thời điểm quét): sắp trễ / đang trễ / xe đã tới chưa rời quá giờ
    function kctStopAlerts(t, stops, now) {
      const out = [];
      stops.forEach((st, i) => {
        const name = st.locationName || st.locationId || ('Điểm ' + (i + 1));
        const ea = isoD(st.expectedArrivalTime), ed = isoD(st.expectedDepartureTime), a = isoD(st.arrivalTime), d = isoD(st.departureTime);
        const prev = i > 0 ? stops[i - 1] : null; const prevDep = prev ? isoD(prev.departureTime) : null;
        const base = { c: t.partnerTransportationCode, r: t.routeScheduleName || '', pl: t.vehiclePlate || '', dr: t.driverName || '', ph: t.driverPhone || '', n: name };
        if (!a && ea) {
          const left = (ea - now) / 60000;
          if ((i === 0 || prevDep) && left > 0 && left <= 6) out.push({ ...base, k: 'soon', ex: ea.toISOString(), left: Math.floor(left) });
          else if ((i === 0 || prevDep) && left <= 0) out.push({ ...base, k: 'late', ex: ea.toISOString(), late: Math.floor(-left) });
        } else if (a && !d && ed) {
          const over = (now - ed) / 60000;
          if (over >= 0) {
            const sct = isoD(st.seal_checked_time); let seal = null;
            if (sct) seal = { ok: 1, min: mnD(sct, a) }; else if ((st.tags || []).includes('SORTING') || st.checked_seal_code) seal = { ok: 0 };
            out.push({ ...base, k: 'dep', ex: ed.toISOString(), arr: a.toISOString(), dwell: mnD(now, a), plan: ea ? mnD(ed, ea) : null, late: Math.floor(over), seal });
          }
        }
      });
      return out;
    }
    async function kctTms(h, prevHub) {
      const nowD = new Date(); const dateKey = new Date(nowD.getTime() + 7 * 3600e3).toISOString().slice(0, 10);
      const blk0 = await kctUpcoming(h.id, 0); let blk1 = {}; try { blk1 = await kctUpcoming(h.id, 1); } catch (e) { if (e && e.fatal) throw e; }
      const t0 = blk0.list || [], t1 = blk1.list || [];
      const wdOf = (t) => { const w = t.willDropOff || {}; return { bk: +w.numOfPkgBulky || 0, up: +w.numOfPkg || 0, fw: +w.numOfPkgFwd || 0, fr: +w.numOfPkgFragile || 0 }; };
      const ent = (t) => { const x = isoD(t.expectedArrivalTime); const late = x && nowD > x ? Math.floor((nowD - x) / 60000) : 0; return { c: t.partnerTransportationCode || '', r: t.routeScheduleName || '', pl: t.vehiclePlate || '', dr: t.driverName || '', ph: t.driverPhone || '', t: t.typeOps || '', x: t.expectedArrivalTime || '', lm: late, s: +t.numberOfRemainingStops || 0, cap: +t.capacity || 0, wd: wdOf(t) }; };
      const today = t0.filter(t => t.partnerTransportationCode).map(ent);
      const tomorrow = t1.filter(t => t.partnerTransportationCode).map(ent).filter(e => { const x = isoD(e.x); return x && x - nowD <= 12 * 3600e3; });
      const late = today.filter(e => e.lm > 0).sort((a, b) => b.lm - a.lm);
      // lộ trình: chuyến trễ (≤40) + chuyến trong cửa sổ cảnh báo [-3h,+8h] (≤40), gộp không trùng
      const cache = {}; const need = new Set();
      late.slice(0, 40).forEach(e => need.add(e.c));
      [...today, ...tomorrow].filter(e => { const x = isoD(e.x); return x && x >= new Date(nowD.getTime() - 3 * 3600e3) && x <= new Date(nowD.getTime() + 8 * 3600e3); }).slice(0, 40).forEach(e => need.add(e.c));
      let stopErr = 0; const alerts = [];
      for (const code of need) {
        try { cache[code] = await kctStops(code); } catch (e) { if (e && e.fatal) throw e; stopErr++; }
        await sleep(150);
      }
      const byCode = {}; [...today, ...tomorrow].forEach(e => { byCode[e.c] = e; });
      for (const code of Object.keys(cache)) {
        const raw = [...t0, ...t1].find(t => t.partnerTransportationCode === code); if (raw) alerts.push(...kctStopAlerts(raw, cache[code], nowD));
      }
      late.forEach(e => { if (cache[e.c]) e.an = kctAnalyze(cache[e.c], nowD); });
      // lịch sử gộp dồn trong ngày (đại nhân/AM Quang: chuyến trễ rồi đến kho sẽ biến khỏi bảng "sắp đến" nên PHẢI lưu lại)
      const ph = (prevHub && prevHub.tmsHist && prevHub.tmsHist[dateKey]) || {};
      const hist = { ...ph };
      late.forEach(e => { const o = hist[e.c] || {}; const d = { c: e.c, m: Math.max(o.m || 0, e.lm), r: e.r, s: e.s, t: e.t, x: e.x, dr: e.dr, ph: e.ph }; if (e.an) { d.cu = e.an.cu; d.v = e.an.v; d.f = e.an.f; } else if (o.cu) { d.cu = o.cu; d.v = o.v; d.f = o.f; } hist[e.c] = d; });
      const pend = Object.values(hist).filter(d => !d.f && !late.some(e => e.c === d.c)).slice(0, 25);   // đã trễ nhưng không còn trong bảng (vd đã đến kho) → hỏi lại lộ trình chốt kết luận
      for (const d of pend) { try { const st = await kctStops(d.c); const an = kctAnalyze(st, nowD); d.cu = an.cu; d.v = an.v; d.f = an.f; } catch (e) { if (e && e.fatal) throw e; } await sleep(150); }
      const histAll = { ...((prevHub && prevHub.tmsHist) || {}), [dateKey]: hist };
      Object.keys(histAll).sort().slice(0, Math.max(0, Object.keys(histAll).length - 14)).forEach(k => { delete histAll[k]; });
      return { at: nowD.toISOString(), date: dateKey, n0: today.length, n1: t1.length, trips: [...today, ...tomorrow], hourly: blk0.hourlyMetric || {}, truck: blk0.truckMetric || {}, drop: blk0.totalWillDropOff || {}, alerts, stopErr, hist, histAll };
    }
    const kHubs = [];
    for (const h of KCT_HUBS) {
      const prevHub = prevKct && (prevKct.hubs || []).find(x => x.id === h.id);
      let r;
      try { r = await kctScan(h); try { await kctNameBc(r); } catch (_) {} }
      catch (e) { if (e && e.auth) throw e; console.error(`[kct] ${h.name} LỖI: ${String((e && e.message) || e).slice(0, 160)}`); const pv = prevKct && (prevKct.hubs || []).find(x => x.id === h.id && !x.err); r = pv ? { ...pv, stale: true, staleAt: pv.staleAt || prevKct.generatedAt } : { id: h.id, name: h.name, tinh: h.tinh, err: String((e && e.message) || e).slice(0, 160) }; }
      // XE CHẠY (TMS) chạy ĐỘC LẬP với phần tồn: tồn bị chặn/lỗi vẫn cập nhật được chuyến sắp đến/trễ/cảnh báo điểm dừng.
      try { r.tms = await kctTms(h, prevHub); r.tmsHist = r.tms.histAll; delete r.tms.histAll; delete r.tmsErr; console.log(`[kct-tms] ${h.name}: ${r.tms.n0} chuyến hôm nay (${r.tms.trips.filter(e => e.lm > 0 && e.x).length} trễ) · ${r.tms.alerts.length} cảnh báo điểm dừng · lỗi lộ trình ${r.tms.stopErr}`); }
      catch (e) { if (e && e.auth) throw e; r.tmsErr = String((e && e.message) || e).slice(0, 160); r.tmsHist = (prevHub || {}).tmsHist; console.error(`[kct-tms] ${h.name} LỖI: ${r.tmsErr}`); }
      kHubs.push(r);
    }
    out.kct = { generatedAt: NOW_ISO, date: TODAY, hourVN: HOUR, bk: KBK, ge24From: '24_36', hubs: kHubs };
  } catch (e) { if (e && e.auth) throw e; out.kct = { err: String((e && e.message) || e) }; }

  // LỊCH SỬ BACKLOG THEO NGÀY (đại nhân đặt 26/11 — theo dõi 5 BC tệ nhất mỗi ngày): chụp tonLC của lần quét ĐẦU TIÊN mỗi ngày từ 9h VN
  // (tổng theo BC: g = LC giao ≥36h, t = LC trả ≥36h, s = Trả Shop ≥48h), giữ 60 ngày. Lưu ngay trong gtc_live.json vì workflow chỉ commit gtc_live.json + gtc_history.json.
  // Hub lỗi/thiếu số KHÔNG ghi (không coi rỗng là 0); chỉ ghi khi ≥28/32 hub có số để tránh ảnh chụp thiếu.
  try {
    let prevH = {}; try { prevH = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8')).tonLCHist || {}; } catch (e) { prevH = {}; }
    if (HOUR >= 9 && !prevH[TODAY_ISO] && out.tonLC && !out.tonLC.err && Array.isArray(out.tonLC.hubs)) {
      const hh = {}; const sm = (a) => a.reduce((x, y) => x + y, 0);
      out.tonLC.hubs.forEach(x => { if (!x.err && x.lcGiao && x.lcTra && x.traShop) hh[x.name] = { g: sm(x.lcGiao), t: sm(x.lcTra), s: sm(x.traShop) }; });
      if (Object.keys(hh).length >= 28) { prevH[TODAY_ISO] = { at: out.tonLC.generatedAt, hubs: hh }; console.log('[tonlc-hist] chụp backlog ngày ' + TODAY_ISO + ' (' + Object.keys(hh).length + ' hub)'); }
    }
    Object.keys(prevH).sort().slice(0, Math.max(0, Object.keys(prevH).length - 60)).forEach(k => { delete prevH[k]; });
    out.tonLCHist = prevH;
  } catch (e) { console.warn('[tonlc-hist] lỗi: ' + ((e && e.message) || e)); }

  // CHỐT 22H HÀNG NGÀY (đại nhân đặt 27/11 — làm báo cáo tối so sánh backlog LC giao/trả + Trả Shop tăng giảm giữa các ngày):
  // chụp tonLC của lần quét ĐẦU TIÊN từ 22h VN (cron :13/:43 → thường 22h13). Cấu trúc như tonLCHist nhưng thêm mảng theo mức giờ (gb/tb/sb),
  // lưu `at` để biết giờ chụp thật. Hub lỗi KHÔNG ghi (không coi rỗng là 0); chỉ ghi khi ≥28/32 hub có số. Giữ 90 ngày.
  try {
    let prevC = {}; try { prevC = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8')).tonLCCut22 || {}; } catch (e) { prevC = {}; }
    if (HOUR >= 22 && !prevC[TODAY_ISO] && out.tonLC && !out.tonLC.err && Array.isArray(out.tonLC.hubs)) {
      const hc = {}; const sm2 = (a) => a.reduce((x, y) => x + y, 0);
      out.tonLC.hubs.forEach(x => { if (!x.err && x.lcGiao && x.lcTra && x.traShop) hc[x.name] = { g: sm2(x.lcGiao), t: sm2(x.lcTra), s: sm2(x.traShop), gb: x.lcGiao, tb: x.lcTra, sb: x.traShop }; });
      if (Object.keys(hc).length >= 28) { prevC[TODAY_ISO] = { at: out.tonLC.generatedAt, hourVN: HOUR, buckets: out.tonLC.buckets, hubs: hc }; console.log('[tonlc-cut22] chốt 22h ngày ' + TODAY_ISO + ' (' + Object.keys(hc).length + ' hub)'); }
    }
    Object.keys(prevC).sort().slice(0, Math.max(0, Object.keys(prevC).length - 90)).forEach(k => { delete prevC[k]; });
    out.tonLCCut22 = prevC;
  } catch (e) { console.warn('[tonlc-cut22] lỗi: ' + ((e && e.message) || e)); }
  // ===== TIỀN TÀI XẾ ĐANG GIỮ CHƯA NỘP (Data API, cấp 15/12/2026) — bảng sr_iceberg.raw.batch__lastmile_server__lastmile_rms_production__ordercollection =====
  // Quy tắc IT: chưa nộp = SUM(paid_amount) của khoản có receipt_code rỗng, CHỈ khoản phát sinh trong THÁNG HIỆN TẠI (khoản cuối tháng nộp sau 0h ngày 1 đứng yên ở "chưa nộp").
  // Đếm đơn = COUNT(DISTINCT order_code). Loại kho 21157000 (Kho Giao Hàng Nặng - TP Lạng Sơn). dt = ngày VN; now() máy chủ = UTC → luôn dùng hours_add(now(), 7).
  // ⚠️ Bảng CHỈ nạp buổi tối (mỗi giờ 1 lượt, ~19h15–23h20), ban ngày không có số mới → chỉ chạy truy vấn từ 19h VN và chỉ ghi khối khi bảng ĐÃ có dòng của hôm nay;
  //    ngoài khung đó giữ nguyên số chốt tối gần nhất (có ghi rõ ngày). KHÔNG dùng để theo dõi tiền đang giữ trong ngày.
  // Repo PUBLIC → chỉ lưu số tổng hợp theo Bưu Cục (KHÔNG lưu tên/mã tài xế, KHÔNG lưu mã đơn).
  try {
    let prevT = null; try { prevT = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8')).thuTien || null; } catch (e) { prevT = null; }
    out.thuTien = prevT;
    if (HOUR >= 19 && MIN >= 30 && DATA_TOKEN && !COD_ONLY) {   // bảng chỉ nạp mỗi giờ 1 lần → chỉ hỏi ở lượt :30 (tiết kiệm hạn mức)
      const TB = 'sr_iceberg.raw.batch__lastmile_server__lastmile_rms_production__ordercollection';
      const EXCL_WH = new Set(['21157000']);
      const wh = HUBS.filter(h => !EXCL_WH.has(String(h.id)));
      const ids = wh.map(h => String(+h.id)).filter(x => /^\d+$/.test(x)).join(',');
      const UN = "(receipt_code IS NULL OR receipt_code = '')";
      {
        const { rows } = await dataApiQuery(`SELECT location_id, CAST(MAX(dt) AS VARCHAR) AS mdt, CAST(MAX(hours_add(created_time, 7)) AS VARCHAR) AS mct, COUNT(DISTINCT CASE WHEN ${UN} THEN paid_user_id END) AS nv, COUNT(DISTINCT CASE WHEN ${UN} THEN order_code END) AS don, SUM(CASE WHEN ${UN} THEN paid_amount ELSE 0 END) AS tien, CAST(MIN(CASE WHEN ${UN} THEN hours_add(created_time, 7) END) AS VARCHAR) AS cu_nhat, SUM(CASE WHEN dt = date(hours_add(now(), 7)) THEN paid_amount ELSE 0 END) AS thu_hn FROM ${TB} WHERE dt >= date(date_trunc('month', hours_add(now(), 7))) AND location_id IN (${ids}) GROUP BY location_id`);
        const mx = (k) => rows.reduce((a, r) => (r[k] != null && String(r[k]) > a ? String(r[k]) : a), ''); const fresh = { mdt: mx('mdt'), mct: mx('mct') };   // gộp câu kiểm tra "bảng đã nạp chưa" vào câu chính (tiết kiệm 1 lượt/lần)
        if (fresh.mdt !== TODAY_ISO) { console.log(`[thutien] bảng chưa có số ngày ${TODAY_ISO} (mới nhất dt=${fresh.mdt || 'không có'}) → giữ số chốt cũ`); } else {
        const by = {}; rows.forEach(r => { by[String(r.location_id)] = r; });
        const num = (v) => { const x = +v; return isFinite(x) ? Math.round(x) : 0; };
        const hubsT = wh.map(h => { const r = by[String(h.id)] || {}; return { name: h.name, id: String(h.id), am: h.am || '', tinh: h.tinh || '', nv: num(r.nv), don: num(r.don), tien: num(r.tien), cuNhat: r.cu_nhat ? String(r.cu_nhat).slice(0, 19) : null, thuHomNay: num(r.thu_hn) }; });
        const sm3 = (k) => hubsT.reduce((a, x) => a + x[k], 0);
        out.thuTien = { generatedAt: NOW_ISO, date: TODAY_ISO, hourVN: HOUR, source: 'data-api:raw.…ordercollection', loadedUntil: fresh.mct ? String(fresh.mct).slice(0, 19) : null, excludedWh: [...EXCL_WH], hubs: hubsT, tong: { nv: sm3('nv'), don: sm3('don'), tien: sm3('tien'), thuHomNay: sm3('thuHomNay') } };
        console.log(`[thutien] OK ${TODAY_ISO} · ${hubsT.filter(x => x.tien > 0).length}/${hubsT.length} BC còn giữ · tổng ${out.thuTien.tong.tien} đ · dữ liệu tới ${out.thuTien.loadedUntil}`);
      }
      }
    }
  } catch (e) { console.warn('[thutien] lỗi (giữ số cũ): ' + String((e && e.message) || e).slice(0, 160)); }
  // Guard: khối tồn LC (tonLC/tonLCOrders) lỗi toàn bộ vì GHN chặn → giữ khối tốt gần nhất, đánh dấu stale (không để số 0 giả).
  try {
    const prevDisk = JSON.parse(fs.readFileSync(path.join(ROOT, 'gtc_live.json'), 'utf8'));
    const allErr = (b) => !b || b.err || !Array.isArray(b.hubs) || !b.hubs.length || b.hubs.every(x => x.err);
    if (allErr(out.tonLC) && prevDisk.tonLC && !allErr(prevDisk.tonLC)) {
      out.tonLC = { ...prevDisk.tonLC, stale: true, staleAt: prevDisk.tonLC.generatedAt, staleReason: 'GHN chan goi tu dong — giu so lan quet tot gan nhat' };
      if (prevDisk.tonLCOrders) out.tonLCOrders = prevDisk.tonLCOrders;
      console.error('[guard] tonLC loi toan bo → giu khoi tot gan nhat (' + prevDisk.tonLC.generatedAt + '), khong ghi 0.');
    }
  } catch (e) {}
  out.whNames = WH_CACHE;   // cache tên kho (xem whNamesFor)
  if (LAST_QUOTA != null) { out.quotaLeft = LAST_QUOTA; out.quotaAt = NOW_ISO; }   // hạn mức Data API còn lại sau lượt này — lượt sau dùng để tự tiết kiệm
  fs.writeFileSync(path.join(ROOT, 'gtc_live.json'), JSON.stringify(out));
  console.log(`[pull] OK hubsOk=${hubs.length} err=${errN} tripBlocked=${TRIP_BLOCKED} GTC=${out.vung.gtc} daGan=${out.vung.daGan} canGiao=${out.vung.canGiao} COD soDon=${out.cod.vung ? out.cod.vung.soDon : 'n/a (cod.err)'} tongCod=${out.cod.vung ? out.cod.vung.tongCod : 'n/a'} TTS<50k soDon=${out.ttsCod.soDon}`);

  // nối lịch sử (giữ 14 ngày gần nhất) để so cùng giờ hôm qua — bỏ qua khi TRIP_BLOCKED (số GTC/đã gán là số CŨ giữ lại,
  // không phải quan sát mới tại giờ này, ghi vào history sẽ làm sai lệch so sánh cùng giờ hôm qua)
  if (!TRIP_BLOCKED) {
    const hp = path.join(ROOT, 'gtc_history.json');
    let hist = []; try { hist = JSON.parse(fs.readFileSync(hp, 'utf8')); } catch (e) { hist = []; }
    hist.push({ t: out.updatedAt, hourVN: HOUR, gtc: out.vung.gtc, daGan: out.vung.daGan, canGiao: out.vung.canGiao, ttsGtc: out.vung.tts.gtc, ttsDaGan: out.vung.tts.daGan });
    const cutoff = Date.now() - 15 * 86400000;
    hist = hist.filter(x => new Date(x.t).getTime() >= cutoff);
    fs.writeFileSync(hp, JSON.stringify(hist));
  }
})().catch(e => { console.error('LOI:', e && e.message || e); process.exit(1); });
