/**
 * NHẬN DỮ LIỆU TRUY THU NV (từ userscript Tampermonkey) → ghi vào tab đầu của Sheet "TruyThu_NV_XBG".
 *
 * CÁCH CÀI (1 lần):
 *  1. Mở Sheet "TruyThu_NV_XBG (Looker, NV còn làm việc)" → Tiện ích mở rộng → Apps Script → dán đè file này → Lưu.
 *  2. Chọn hàm  setup  → Chạy → cấp quyền. Mở "Nhật ký thực thi" → copy dòng SECRET (chuỗi ngẫu nhiên).
 *  3. Triển khai → Tùy chọn triển khai mới → loại "Ứng dụng web" → Thực thi với tư cách: TÔI · Người có quyền truy cập: BẤT KỲ AI
 *     (bảo vệ bằng SECRET, không có SECRET thì bị từ chối) → Triển khai → copy URL (…/exec).
 *  4. Dán URL + SECRET vào userscript khi nó hỏi lần đầu (lưu trong Tampermonkey, KHÔNG nằm trong file/repo).
 *
 * Bảo vệ: sai SECRET → từ chối; < 200 dòng → từ chối (tránh ghi đè bằng dữ liệu thiếu); chỉ ghi tab đầu tiên.
 * Cột: A Mã NV · B Họ tên · C Đơn vị · D Đã truy thu · E Cần truy thu thêm · G1/G2 = thời điểm cập nhật (p61 đọc G2).
 */
var HEADER = ['Mã NV', 'Họ tên', 'Đơn vị làm việc', 'Đã truy thu', 'Cần truy thu thêm'];
var MIN_ROWS = 200;

function setup() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SECRET')) props.setProperty('SECRET', Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''));
  Logger.log('SECRET = ' + props.getProperty('SECRET'));
}

function _json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    var p = (e && e.parameter) || {};
    var secret = PropertiesService.getScriptProperties().getProperty('SECRET');
    if (!secret || p.secret !== secret) return _json({ ok: false, error: 'unauthorized' });
    var lines = String(p.data || '').split('\n').filter(function (l) { return l.trim() !== ''; });
    if (lines.length < MIN_ROWS) return _json({ ok: false, error: 'too_few_rows', n: lines.length });
    var rows = [], seen = {};
    for (var i = 0; i < lines.length; i++) {
      var c = lines[i].split('\t');
      var id = String(c[0] || '').trim();
      if (!/^\d+$/.test(id) || seen[id]) continue;                 // bỏ dòng hỏng / trùng mã NV
      seen[id] = 1;
      rows.push([Number(id), c[1] || '', c[2] || '', Number(c[3]) || 0, Number(c[4]) || 0]);
    }
    if (rows.length < MIN_ROWS) return _json({ ok: false, error: 'too_few_valid_rows', n: rows.length });
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    sh.clearContents();
    sh.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
    sh.getRange(2, 1, rows.length, HEADER.length).setValues(rows);
    var stamp = Utilities.formatDate(new Date(), 'Asia/Ho_Chi_Minh', 'dd/MM/yyyy HH:mm') + ' (Looker, dữ liệu 23h hôm trước)';
    sh.getRange('G1').setValue('Cập nhật lúc');
    sh.getRange('G2').setValue(stamp);
    SpreadsheetApp.flush();
    return _json({ ok: true, rows: rows.length });
  } catch (err) {
    return _json({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}
