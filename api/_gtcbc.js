// Chuẩn hoá sheet "GTC Total theo Bưu Cục" về DẠNG 7 CỘT CŨ.
//
// 23/12/2026 đại nhân cập nhật sheet này: thêm cột "Loại hàng" → mỗi (Bưu Cục, ngày) có tới 3 dòng
// (Hàng Mới Ca 1 · Hàng Mới Ca 2 · Hàng Tồn) + dòng "Grand Total" (AM trống) theo từng loại.
//   Layout mới : AM(0) · Bưu Cục(1) · Loại hàng(2) · Ngày(3) · Volume(4) · Tỉ lệ gán(5) · Tỉ lệ GTC(6) · Số đơn GTC(7)
//   Layout cũ  : AM(0) · Bưu Cục(1) · Ngày(2) · Volume(3) · Tỉ lệ gán(4) · Tỉ lệ GTC(5) · Số đơn GTC(6)
// Mọi code đọc sheet này đều theo layout cũ → gộp 3 loại hàng lại thành 1 dòng Total/ngày/BC để số hiển thị
// KHÔNG đổi. Đã đối chiếu 22/12: Σ 32 BC = 38.666 đơn cần giao / 25.283 đơn GTC = đúng dòng Grand Total sheet AM.
//   Volume = Σ Volume · Số đơn GTC = Σ Số đơn GTC · %gán = Σ(Vol × %gán) ÷ Σ Vol · %GTC = Σ GTC ÷ Σ Vol.
// Sheet còn ở layout cũ (không có cột "Loại hàng") → trả NGUYÊN BẢN.
// GHI CHÚ: bản sao cho trình duyệt nằm trong index.html (hàm _gtcBcFlatten) — sửa 1 nơi nhớ sửa nơi kia.

const _num = x => {
  let s = String(x == null ? '' : x).trim();
  const pct = /%$/.test(s);
  s = s.replace(/%/g, '').replace(/,/g, '');
  const v = parseFloat(s);
  if (isNaN(v)) return 0;
  return pct ? v / 100 : v;
};
const _fr = v => String(+v.toFixed(10));

export function flattenGtcBc(rows) {
  if (!rows || !rows.length) return rows;
  const h = rows[0] || [];
  if (!/lo[aạ]i\s*h[aà]ng/i.test(String(h[2] == null ? '' : h[2]))) return rows; // layout cũ → giữ nguyên
  const order = [], by = {};
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const am = String(r[0] == null ? '' : r[0]).trim();
    const bc = String(r[1] == null ? '' : r[1]).trim();
    const ng = String(r[3] == null ? '' : r[3]).trim();
    if (!bc || !ng || /grand total/i.test(bc) || /grand total/i.test(am)) continue; // dòng trống / tổng
    const k = bc + '\u0001' + ng;
    let o = by[k];
    if (!o) { o = by[k] = { am: '', bc, ng, vol: 0, gan: 0, n: 0 }; order.push(o); }
    if (!o.am && am) o.am = am;
    const vol = _num(r[4]);
    o.vol += vol;
    o.gan += vol * _num(r[5]);
    o.n += _num(r[7]);
  }
  const out = [['AM', 'Bưu Cục', 'Ngày', 'Volume', 'Tỉ lệ gán', 'Tỉ lệ GTC', 'Số đơn GTC']];
  for (const o of order) {
    out.push([o.am, o.bc, o.ng, String(Math.round(o.vol)),
      o.vol > 0 ? _fr(o.gan / o.vol) : '0', o.vol > 0 ? _fr(o.n / o.vol) : '0', String(Math.round(o.n))]);
  }
  return out;
}
