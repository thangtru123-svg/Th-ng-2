// ==UserScript==
// @name         XBG – Đồng bộ dữ liệu báo cáo → Google Sheet (Lương hoa hồng + Truy thu)
// @namespace    xbg-truythu
// @version      2.5
// @description  1 script – 1 bảng điều khiển: mở báo cáo baocao.ghn.vn nào thì tự cào & đẩy dữ liệu báo cáo đó lên Google Sheet riêng (Lương hoa hồng NV → HH_NV; Truy thu NV còn làm việc → TruyThu_NV_XBG) cho dashboard p61.
// @match        https://datastudio.google.com/embed/*
// @match        https://lookerstudio.google.com/embed/*
// @match        https://baocao.ghn.vn/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      googleusercontent.com
// @run-at       document-idle
// ==/UserScript==

/* URL Web App + SECRET của từng việc được hỏi 1 lần rồi LƯU TRONG TAMPERMONKEY — không nằm trong file này, không đưa lên repo. */
(function () {
  'use strict';

  var JOBS = {
    hh: { id: '26025248-4939-4c29-a201-60a7ac70b35c', icon: '💵', name: 'Lương hoa hồng', page: 'p_jka7hnwdxc' },
    tt: { id: '11c0b1a7-531d-4a71-bc1f-3a343fe2aa29', icon: '⚖️', name: 'Truy thu', page: 'p_9j8um0hxsd' }
  };
  var cur = Object.keys(JOBS).filter(function (k) { return location.href.indexOf(JOBS[k].id) >= 0; })[0];
  var isBaocao = location.hostname === 'baocao.ghn.vn';              // trang baocao.ghn.vn (khung ngoài): chạy bộ điều phối, 1 nút cho cả 2 việc
  if (!cur && !isBaocao) return;                                     // khung Looker của báo cáo khác → bỏ qua

  var headless = location.hash.indexOf('xbgsync') >= 0;             // khung ẩn do chính script tạo (cào truy thu khi đang xem tab khác)
  var AFTER_HOUR = 9.25;                                             // cả 2 việc: mỗi ngày tự chạy 1 lần, sau 09:15
  var HH_MAX_ROWS = 1500, HH_CHUNK = 1500;                           // lương hoa hồng: bảng ≤ 1500 dòng mới tự chạy
  // Khung cào hiện thành ô xem trước nhỏ (thu 20%, góc trái dưới) chứ không ẩn hẳn: khung khác nguồn bị ẩn/ngoài màn hình bị Chrome bóp việc vẽ → Looker không vẽ thêm dòng khi cuộn → cào thiếu. Layout vẫn 1500x1000.
  var HIDDEN_CSS = 'position:fixed;left:12px;bottom:12px;width:1500px;height:1000px;border:2px solid #1F3864;background:#fff;transform:scale(0.2);transform-origin:0 100%;pointer-events:none;z-index:2147483000';
  var running = false;

  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var nf = function (n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.'); };
  var today = function () { var d = new Date(); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); };
  // đồng hồ không bị trình duyệt hãm khi tab chạy nền (dùng cho cào lương hoa hồng)
  var mc = new MessageChannel(), mcRes = null;
  mc.port1.onmessage = function () { var r = mcRes; mcRes = null; if (r) r(); };
  var yld = function () { return new Promise(function (r) { mcRes = r; mc.port2.postMessage(0); }); };
  var fsleep = async function (ms) { var e = performance.now() + ms; while (performance.now() < e) await yld(); };

  /* ================= cấu hình từng việc (hỏi 1 lần) ================= */
  function cfg(k, force) {
    var u = GM_getValue(k + '_webapp', ''), s = GM_getValue(k + '_secret', '');
    if (k === 'tt' && !u && GM_getValue('webapp', '')) {            // chuyển cấu hình từ script truy thu bản cũ
      u = GM_getValue('webapp', ''); s = GM_getValue('secret', '');
      GM_setValue('tt_webapp', u); GM_setValue('tt_secret', s);
    }
    if ((force || !u || !s) && !headless) {
      var nm = JOBS[k].name.toUpperCase();
      u = (prompt('[' + nm + '] Dán Web App URL của Apps Script (…/exec):', u) || '').trim();
      s = (prompt('[' + nm + '] Dán SECRET tương ứng:', '') || '').trim();
      if (u && s) { GM_setValue(k + '_webapp', u); GM_setValue(k + '_secret', s); }
    }
    return { url: u, secret: s };
  }

  /* ================= trạng thái dùng chung giữa các khung ================= */
  function say(k, text, color) { GM_setValue('st_' + k, JSON.stringify({ t: text, c: color || '', ts: Date.now() })); }
  function dueDaily(k) {
    var last = GM_getValue('last_' + k, 0), now = new Date();
    return now.getHours() + now.getMinutes() / 60 >= AFTER_HOUR && (!last || new Date(last).toDateString() !== now.toDateString());
  }
  function ago(ts) { return ts ? new Date(ts).toLocaleString('vi-VN') : 'chưa lần nào'; }

  /* ================= bảng điều khiển (1 bảng cho cả 2 việc) ================= */
  var rows = {}, btn = null;
  function buildPanel(btnText, btnFn, noteText) {
    var box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;width:330px;background:#fff;border:2px solid #1F3864;border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.25);font:12px/1.45 Arial,sans-serif;color:#222;padding:10px';
    box.innerHTML = '<div style="font-weight:800;color:#1F3864;margin-bottom:6px">⟳ Đồng bộ dữ liệu → Sheet p61</div>';
    Object.keys(JOBS).forEach(function (k) {
      var d = document.createElement('div');
      d.style.cssText = 'padding:4px 6px;margin-bottom:4px;border-radius:6px;background:#F5F7FA;white-space:pre-line' + (k === cur ? ';border-left:3px solid #F26522' : '');
      box.appendChild(d); rows[k] = d;
    });
    btn = document.createElement('button');
    btn.textContent = btnText;
    btn.style.cssText = 'margin-top:4px;background:#1F3864;color:#fff;border:0;border-radius:6px;padding:6px 12px;cursor:pointer;font-weight:700';
    btn.onclick = btnFn;
    box.appendChild(btn);
    var note = document.createElement('div');
    note.style.cssText = 'margin-top:5px;color:#666;font-size:11px';
    note.textContent = noteText;
    box.appendChild(note);
    document.body.appendChild(box);
    var paint = function () {
      Object.keys(JOBS).forEach(function (k) {
        var st = {}; try { st = JSON.parse(GM_getValue('st_' + k, '{}')); } catch (e) {}
        var last = GM_getValue('last_' + k, 0);
        rows[k].textContent = JOBS[k].icon + ' ' + JOBS[k].name + ': ' + (st.t || (last ? '✅ Lần cuối ' + ago(last) : 'Chưa đồng bộ lần nào'));
        rows[k].style.color = st.c || '#222';
      });
    };
    setInterval(paint, 1500); paint();
  }

  function runJob(k, manual) { return k === 'hh' ? runHH(manual) : runTT(manual); }

  /* ================= GỬI LÊN APPS SCRIPT ================= */
  function postForm(c, data) {                                       // truy thu: form-urlencoded
    return new Promise(function (res, rej) {
      GM_xmlhttpRequest({
        method: 'POST', url: c.url, timeout: 120000,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: 'secret=' + encodeURIComponent(c.secret) + '&data=' + encodeURIComponent(data),
        onload: function (r) { try { res(JSON.parse(r.responseText)); } catch (e) { rej(new Error('Phản hồi lạ từ Apps Script (HTTP ' + r.status + ')')); } },
        onerror: function () { rej(new Error('Lỗi mạng / @connect bị chặn')); },
        ontimeout: function () { rej(new Error('Apps Script quá thời gian')); }
      });
    });
  }
  function postJson(c, payload) {                                    // lương hoa hồng: JSON text/plain
    return new Promise(function (ok, bad) {
      GM_xmlhttpRequest({
        method: 'POST', url: c.url, timeout: 180000,
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        data: JSON.stringify(Object.assign({ secret: c.secret }, payload)),
        onload: function (r) { try { ok(JSON.parse(r.responseText)); } catch (e) { bad(new Error('Phản hồi lạ: ' + String(r.responseText).slice(0, 100))); } },
        onerror: function () { bad(new Error('Lỗi mạng hoặc thiếu @connect')); },
        ontimeout: function () { bad(new Error('Quá thời gian chờ')); }
      });
    });
  }

  /* ================================================================== */
  /* ===================== VIỆC 1: LƯƠNG HOA HỒNG ===================== */
  /* ================================================================== */
  function hhFindTable() {
    return Array.prototype.map.call(document.querySelectorAll('.totalsRow'), function (x) { return x.closest('.table'); })
      .find(function (t) { return t && /Lương đảm bảo/.test(t.textContent) && t.querySelector('.pageLabel'); });
  }
  function hhTotal(t) { var m = t.querySelector('.pageLabel').textContent.match(/\/\s*([\d.,]+)/); return m ? +m[1].replace(/[.,]/g, '') : 0; }

  async function hhScrape(t, progress) {
    var lab = function () { return t.querySelector('.pageLabel').textContent.trim(); };
    var total = hhTotal(t), pages = Math.ceil(total / 100);
    var pageNo = function () { var m = lab().match(/^(\d+)\s*-/); return m ? Math.floor((+m[1] - 1) / 100) + 1 : 0; };
    var waitChange = async function (before) { var e = performance.now() + 8000; while (lab() === before && performance.now() < e) await yld(); };
    var map = {};
    for (var p = 0; p < pages; p++) {
      var pre = (p * 100 + 1) + ' ', exp = Math.min(100, total - p * 100), ok = false, tries = 0, lastN = 0;
      while (!ok && tries < 8) {
        tries++;
        var nav = 0;
        while (!lab().startsWith(pre) && nav < 400) {
          var b = pageNo() < p + 1 ? t.querySelector('.pageForward') : t.querySelector('.pageBack');
          var bf = lab(); b.click(); await waitChange(bf); nav++;
        }
        if (!lab().startsWith(pre)) continue;
        var c = t.querySelector('.centerColsContainer');
        c.scrollTop = 0; await fsleep(150);
        var pmap = {}, g = 0, stall = 0;
        var sig = function () { var r = c.querySelectorAll('.row'); return r.length + '|' + (r[0] ? r[0].className : '') + '|' + (r.length ? r[r.length - 1].className : ''); };
        while (g < 400) {
          var rs = c.querySelectorAll('.row');
          for (var i = 0; i < rs.length; i++) {
            var vals = Array.prototype.map.call(rs[i].querySelectorAll('.cell-value'), function (e) { return e.textContent; });
            if (vals.length !== 17) continue;
            var key = vals[4] + '~' + vals[5] + '~' + vals[2];       // nhận diện dòng theo NỘI DUNG (NV~Ngày~Mã BC), không dựa số block/index của Looker
            if (pmap[key] === undefined) pmap[key] = vals;
          }
          if (Object.keys(pmap).length >= exp) break;
          var atEnd = c.scrollTop + c.clientHeight >= c.scrollHeight - 2;
          if (atEnd) { if (++stall >= 6) break; await fsleep(400); g++; continue; }   // tới đáy mà chưa đủ → chờ Looker vẽ thêm, tối đa ~2,4 giây
          var before = sig();
          c.scrollTop = Math.min(c.scrollTop + 200, c.scrollHeight);
          for (var w = 0; w < 40 && sig() === before; w++) await fsleep(30);   // chờ Looker vẽ khối dòng mới (khung bị bóp vẽ chậm) rồi mới cuộn tiếp
          g++;
        }
        lastN = Object.keys(pmap).length;
        if (lab().startsWith(pre) && lastN === exp) {
          ok = true;
          for (var k in pmap) map[k] = pmap[k];
        }
      }
      if (!ok) throw new Error('Đọc trang ' + (p + 1) + '/' + pages + ' thất bại (nhãn "' + lab() + '", đọc được ' + lastN + '/' + exp + ' dòng, khung ' + window.innerWidth + 'x' + window.innerHeight + ')');
      if (progress) progress(p + 1, pages);
    }
    return { map: map, total: total };
  }
  // 17 cột: Khối,Vùng,MãBC,BưuCục,NhânViên,Ngày,ĐơnLTC,ĐơnGTC,ĐơnGTBTT,LHH_LTC,LHH_GTC,LHH_GTBTT,PhạtCS,PhạtCheckin,ĐơnGiá,LươngĐảmBảo,NgàyCông
  function hhToRow(r) {
    if (r.length !== 17 || !/^\d{4}-\d{2}-\d{2}$/.test(r[5])) return null;
    return r.map(function (v, i) {
      if (i === 5) return +v.replace(/-/g, '');
      if (i === 2 || i >= 6) { var n = v.replace(/,/g, ''); return /^-?\d+(\.\d+)?$/.test(n) ? +n : v; }
      return v;
    });
  }
  var ymdToDate = function (n) { var s = String(n); return new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)); };
  var fmtYmd = function (n) { var s = String(n); return s.slice(6, 8) + '/' + s.slice(4, 6) + '/' + s.slice(0, 4); };

  async function runHH(manual) {
    if (running) return;
    var c = cfg('hh', false);
    if (!c.url || !c.secret) { say('hh', '⚠ Chưa nhập URL/SECRET — bấm nút để nhập', '#B45309'); return; }
    if (!manual && Date.now() - GM_getValue('lock_hh', 0) < 6 * 60e3) return;   // khung khác đang chạy
    running = true; GM_setValue('lock_hh', Date.now()); if (btn) btn.disabled = true;
    try {
      var t = hhFindTable();
      if (!t) throw new Error('Chưa thấy bảng lương hoa hồng');
      var total = hhTotal(t);
      if (!total) throw new Error('Bảng đang trống (0 dòng) – kiểm tra bộ lọc ngày');
      say('hh', '⏳ Đang đọc ' + nf(total) + ' dòng…');
      var sc = await hhScrape(t, function (p, n) { say('hh', '⏳ Đang đọc bảng: trang ' + p + '/' + n); });
      var rows2 = Object.keys(sc.map).map(function (k) { return hhToRow(sc.map[k]); }).filter(Boolean);
      var dates = rows2.map(function (r) { return r[5]; });
      var dMin = Math.min.apply(null, dates), dMax = Math.max.apply(null, dates), missing = total - rows2.length;
      say('hh', '⏳ Đã đọc ' + nf(rows2.length) + ' dòng (' + fmtYmd(dMin) + ' → ' + fmtYmd(dMax) + '). Đang kiểm tra Sheet…');
      var st = await postJson(c, { action: 'status' });
      if (!st.ok) throw new Error('Apps Script: ' + st.error);
      var warn = '';
      if (st.maxNgay && (ymdToDate(dMin) - ymdToDate(st.maxNgay)) / 864e5 > 1)
        warn += '\n⚠️ Sheet đang đến ' + fmtYmd(st.maxNgay) + ', bảng bắt đầu từ ' + fmtYmd(dMin) + ' → có thể LỠ ngày ở giữa, hãy lọc rộng hơn.';
      if (missing > 0)
        warn += '\n⚠️ Looker báo ' + nf(total) + ' dòng nhưng chỉ đọc được ' + nf(rows2.length) + ' (thiếu ' + missing + ' do lỗi phân trang) – nên lọc khoảng ngắn hơn (≤ 3 ngày).';
      var added = 0, updated = 0, sheetTotal = st.rows;
      for (var i = 0; i < rows2.length; i += HH_CHUNK) {
        say('hh', '⏳ Đang ghi vào Sheet… ' + Math.min(i + HH_CHUNK, rows2.length) + '/' + rows2.length);
        var r = await postJson(c, { action: 'upsert', rows: rows2.slice(i, i + HH_CHUNK) });
        if (!r.ok) throw new Error('Apps Script: ' + r.error);
        added += r.added; updated += r.updated; sheetTotal = r.total;
      }
      GM_setValue('hh_done', today() + '|' + total);
      GM_setValue('last_hh', Date.now());
      say('hh', '✅ +' + nf(added) + ' dòng mới, cập nhật ' + nf(updated) + '. Ngày ' + fmtYmd(dMin) + ' → ' + fmtYmd(dMax) + '. Sheet có ' + nf(sheetTotal) + ' dòng.' + warn, warn ? '#B45309' : '#15803D');
    } catch (e) {
      say('hh', '❌ ' + (e && e.message || e), '#B91C1C');
      GM_setValue('failUntil_hh', Date.now() + 30 * 60e3);
    } finally { running = false; GM_setValue('lock_hh', 0); if (btn) btn.disabled = false; }
  }

  async function hhAuto() {
    var pm = location.pathname.match(/\/page\/(\w+)/);               // nhảy sang đúng trang có bảng (giữ params)
    if (pm && pm[1] !== JOBS.hh.page) { location.replace(location.href.replace('/page/' + pm[1], '/page/' + JOBS.hh.page)); return; }
    var t = null, last = -1, stable = 0;
    for (var i = 0; i < 240; i++) {                                  // chờ bảng tải xong, tối đa ~2 phút
      await sleep(500);
      t = hhFindTable();
      if (t) { var n = hhTotal(t); if (n > 0 && n === last) stable++; else stable = 0; last = n; if (stable >= 4) break; }
    }
    if (!t || last <= 0) { say('hh', 'Không thấy bảng (hoặc bảng trống). Kiểm tra bộ lọc ngày rồi bấm "Đồng bộ ngay".', '#B45309'); return; }
    var h = new Date().getHours() + new Date().getMinutes() / 60;
    if (GM_getValue('hh_done', '') === today() + '|' + last) { say('hh', '✅ Hôm nay đã đồng bộ (' + nf(last) + ' dòng). Bấm nút nếu muốn chạy lại.', '#15803D'); return; }
    if (last > HH_MAX_ROWS) { say('hh', 'Bảng có ' + nf(last) + ' dòng (lớn) – không tự chạy. Bấm nút nếu đúng ý.', '#B45309'); return; }
    if (h < AFTER_HOUR) { say('hh', 'Chưa tới 09:15 (báo cáo cập nhật 09:00) – chưa tự chạy. Bấm nút nếu vẫn muốn.', '#B45309'); return; }
    runHH(false);
  }

  /* ================================================================== */
  /* ================= VIỆC 2: TRUY THU NV CÒN LÀM VIỆC ================ */
  /* ================================================================== */
  function ttInfo() {
    var all = document.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var e = all[i];
      if (!e.children.length) { var m = (e.textContent || '').trim().match(/^(\d+) - (\d+) \/ (\d+)$/); if (m) return { a: +m[1], b: +m[2], n: +m[3], t: m[0] }; }
    }
    return null;
  }
  function ttFirstRow() {
    var r = document.querySelector('.tableBody .centerColsContainer .row');
    return r ? Array.prototype.map.call(r.querySelectorAll('.cell'), function (x) { return x.innerText.trim(); }) : null;
  }
  function ttReady() {
    if (!document.querySelector('.tableBody .centerColsContainer .row') || !ttInfo()) return false;
    return Array.prototype.some.call(document.querySelectorAll('.headerCell'), function (e) { return /Ngày nghỉ việc/.test(e.innerText); });
  }
  function ttClick(el) {                                             // phải bấm đúng phần tử .clickable-area (bấm ô tiêu đề ngoài cùng KHÔNG ăn)
    var r = el.getBoundingClientRect(), o = { bubbles: true, cancelable: true, button: 0, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(function (t) { el.dispatchEvent(t.indexOf('pointer') === 0 ? new PointerEvent(t, o) : new MouseEvent(t, o)); });
    el.click();
  }
  /* Sắp xếp cột "Ngày nghỉ việc" để dòng null (còn làm việc) nổi lên đầu → chỉ cần cào ~9 trang thay vì 59. Không được → cào hết. */
  async function ttSortNullFirst() {
    var h = Array.prototype.find.call(document.querySelectorAll('.headerCell'), function (e) { return /Ngày nghỉ việc/.test(e.innerText); });
    if (!h) return false;
    for (var i = 0; i < 3; i++) {
      var f = ttFirstRow();
      if (f && f[3] === 'null' && f[0] === '1.') return true;
      var before = JSON.stringify(f);
      ttClick(h.querySelector('.clickable-area') || h);
      for (var w = 0; w < 40 && JSON.stringify(ttFirstRow()) === before; w++) await sleep(250);
      await sleep(600);
    }
    var g = ttFirstRow();
    return !!(g && g[3] === 'null' && g[0] === '1.');
  }
  async function ttScrape() {
    var got = {}, t0 = Date.now(), tries = 0;
    while (!ttReady()) { if (++tries > 120) throw new Error('Không thấy bảng sau 60 giây'); await sleep(500); }
    var total = ttInfo().n, pages = Math.ceil(total / 100);
    var sorted = await ttSortNullFirst(), broken = false, early = false;
    for (var pg = 1; pg <= pages + 2; pg++) {
      var inf = ttInfo(), body = document.querySelector('.tableBody .centerColsContainer');
      if (!inf || !body) throw new Error('Mất bảng ở trang ' + pg);
      var steps = [200, 100, 50, 25];                                // quét lại bước nhỏ dần đến khi đủ STT (bảng ảo hoá dễ sót dòng)
      for (var pass = 0; pass < steps.length; pass++) {
        body.scrollTop = 0; await sleep(300);
        var guard = 0;
        for (;;) {
          document.querySelectorAll('.tableBody .centerColsContainer .row').forEach(function (r) {
            var c = Array.prototype.map.call(r.querySelectorAll('.cell'), function (x) { return x.innerText.trim(); });
            var stt = parseInt(c[0], 10);
            if (c.length >= 9 && stt >= inf.a && stt <= inf.b) got[stt] = c;
          });
          if (body.scrollTop + body.clientHeight >= body.scrollHeight - 2 || ++guard > 400) break;
          body.scrollTop += steps[pass]; await sleep(150);
        }
        var miss = 0; for (var q = inf.a; q <= inf.b; q++) if (!got[q]) miss++;
        if (!miss) break;
      }
      say('tt', '⏳ Đang cào… trang ' + pg + '/' + (sorted ? '~' : '') + pages + ' (' + Object.keys(got).length + ' dòng)');
      if (sorted) {                                                  // kiểm tra giả định "null liền nhau ở đầu"
        var seenNon = false;
        for (var k = inf.a; k <= inf.b; k++) {
          var cc = got[k]; if (!cc) continue;
          if (cc[3] !== 'null') seenNon = true; else if (seenNon) broken = true;
        }
        if (broken) sorted = false;                                  // thứ tự không như mong đợi → cào hết cho chắc
        else if (seenNon) { early = true; break; }                   // đã qua hết vùng null → dừng sớm
      }
      if (inf.b >= inf.n) break;
      var next = document.querySelector('[aria-label="Next page"]');
      if (!next) throw new Error('Không thấy nút trang kế');
      var oldT = inf.t; next.click();
      var w = 0;
      while ((ttInfo() || {}).t === oldT) { if (++w > 60) throw new Error('Trang kế không tải (trang ' + pg + ')'); await sleep(250); }
      await sleep(400);
    }
    return { rows: got, total: total, early: early, secs: Math.round((Date.now() - t0) / 1000) };
  }
  function ttAggregate(rows) {
    var m = {};
    Object.keys(rows).forEach(function (k) {
      var c = rows[k];
      if (c[3] !== 'null') return;                                   // CHỈ NV còn làm việc (Ngày nghỉ việc = null)
      var id = (c[1].match(/^\s*(\d+)\s*-/) || [])[1]; if (!id) return;
      var num = function (s) { var v = parseInt(String(s).replace(/[^\d-]/g, ''), 10); return isNaN(v) ? 0 : v; };
      var e = m[id] || (m[id] = { id: id, name: c[1].replace(/^\s*\d+\s*-\s*/, ''), dv: c[4], da: 0, can: 0 });
      e.da += num(c[7]); e.can += num(c[8]);
    });
    return Object.keys(m).map(function (k) { return m[k]; });
  }

  async function runTT(manual) {
    if (running) return;
    var c = cfg('tt', false);
    if (!c.url || !c.secret) { say('tt', '⚠ Chưa nhập URL/SECRET — bấm nút để nhập', '#B45309'); return; }
    if (!manual && Date.now() - GM_getValue('lock_tt', 0) < 4 * 60e3) return;   // khung khác đang chạy
    if (!ttReady()) {                                                // đang ở tab khác của báo cáo → chuyển sang trang NV rồi tự chạy
      GM_setValue('autorun_tt', Date.now());
      location.replace(location.href.replace(/page\/p_[a-z0-9]+/, 'page/' + JOBS.tt.page));
      return;
    }
    running = true; GM_setValue('lock_tt', Date.now()); if (btn) btn.disabled = true;
    try {
      var s = await ttScrape();
      var got = Object.keys(s.rows).length;
      for (var q = 1; q <= got; q++) if (!s.rows[q]) throw new Error('Thiếu dòng STT ' + q + ' — KHÔNG đẩy để khỏi ghi đè dữ liệu thiếu');
      if (!s.early && got < s.total) throw new Error('Chỉ cào được ' + got + '/' + s.total + ' dòng — KHÔNG đẩy để khỏi ghi đè dữ liệu thiếu');
      var list = ttAggregate(s.rows);
      if (list.length < 200) throw new Error('Chỉ ' + list.length + ' NV còn làm việc — bất thường, KHÔNG đẩy');
      var tsv = list.map(function (e) { return [e.id, e.name, e.dv, e.da, e.can].join('\t'); }).join('\n');
      say('tt', '⏳ Đang đẩy ' + list.length + ' NV lên Sheet…');
      var r = await postForm(c, tsv);
      if (!r || !r.ok) throw new Error('Apps Script từ chối: ' + ((r && r.error) || 'không rõ'));
      GM_setValue('last_tt', Date.now());
      say('tt', '✅ ' + r.rows + ' NV còn làm việc (' + got + (s.early ? '' : '/' + s.total) + ' dòng Looker, ' + s.secs + 's) — ' + new Date().toLocaleTimeString('vi-VN'), '#15803D');
    } catch (e) {
      say('tt', '❌ ' + (e && e.message || e), '#B91C1C');
      GM_setValue('failUntil_tt', Date.now() + 30 * 60e3);           // lỗi → 30 phút sau mới tự thử lại
      console.error('[xbg-sync]', e);
    } finally { running = false; GM_setValue('lock_tt', 0); if (btn) btn.disabled = false; }
  }

  /* Mở báo cáo truy thu ở BẤT KỲ tab nào cũng tự chạy khi đến hạn (mỗi ngày 1 lần, sau 09:15):
     - đang ở trang "Thống kê truy thu theo nhân viên" → cào ngay tại đó;
     - đang ở tab khác → tạo 1 khung ẩn (ngoài màn hình) nạp trang NV rồi cào trong đó, không đụng trang đang xem. */
  async function ttAuto() {
    var t0 = Date.now(), spawnedAt = 0, frame = null;
    for (;;) {
      await sleep(3000);
      var last = GM_getValue('last_tt', 0);
      if (frame && (last > spawnedAt || Date.now() - spawnedAt > 4 * 60e3)) {   // khung ẩn xong (hoặc quá 4 phút) → dọn
        if (last <= spawnedAt) GM_setValue('failUntil_tt', Date.now() + 30 * 60e3);
        frame.remove(); frame = null;
      }
      if (running) continue;
      var due = dueDaily('tt');
      var requested = Date.now() - GM_getValue('autorun_tt', 0) < 3 * 60e3;     // vừa bấm nút từ tab khác
      if (!due && !requested) { if (headless) return; continue; }
      if (Date.now() < GM_getValue('failUntil_tt', 0)) { if (headless) return; continue; }
      if (ttReady()) { GM_setValue('autorun_tt', 0); await sleep(2500); runTT(false); continue; }
      if (!headless && !frame && Date.now() - t0 > 15000) {
        spawnedAt = Date.now();
        frame = document.createElement('iframe');
        frame.src = location.href.replace(/page\/p_[a-z0-9]+/, 'page/' + JOBS.tt.page).split('#')[0] + '#xbgsync';
        frame.style.cssText = HIDDEN_CSS;
        document.body.appendChild(frame);
      }
    }
  }

  /* ================================================================== */
  /* ===== BỘ ĐIỀU PHỐI trên baocao.ghn.vn: 1 nút chạy cả 2 việc ========= */
  /* Với mỗi việc: gọi API baocao lấy link nhúng của báo cáo đó → mở 1 khung ẩn (ngoài màn hình) → script trong khung tự cào & đẩy → dọn khung → việc kế. */
  var DASH = { hh: '64a7c1b8b6e809b80c0d003e', tt: '63bd175cd4435a369fade891' };   // mã dashboard trên baocao.ghn.vn
  var orchRunning = false;
  function orchAlive() { return Date.now() - GM_getValue('orch_alive', 0) < 15000; }
  function stOf(k) { try { return JSON.parse(GM_getValue('st_' + k, '{}')); } catch (e) { return {}; } }

  async function embedUrl(k) {
    var uid = GM_getValue('uid', '');
    if (!uid) {
      uid = (prompt('Nhập User ID baocao (số in chìm trên báo cáo, dạng "GHN 1234567"):', '') || '').trim();
      if (!/^\d+$/.test(uid)) throw new Error('Chưa có User ID hợp lệ');
      GM_setValue('uid', uid);
    }
    var tk = localStorage.getItem('token_report'), ip = localStorage.getItem('IP');
    if (!tk) throw new Error('Chưa đăng nhập baocao.ghn.vn');
    var r = await fetch('https://baocao-api.ghn.vn/baocao-service/report/dashboard/detail', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'token': tk, 'remote-ip': ip || '' },
      body: JSON.stringify({ id: DASH[k], user_id: +uid })
    }).then(function (x) { return x.json(); });
    var m = JSON.stringify(r).match(/https:[^"]*?(?:looker|data)studio\.google\.com\/embed[^"]*/);
    if (!m) throw new Error('Không lấy được link báo cáo ' + JOBS[k].name + ' (kiểm tra User ID)');
    return JSON.parse('"' + m[0] + '"').replace(/page\/\w+/, 'page/' + JOBS[k].page).split('#')[0];
  }
  async function orchOne(k, force) {
    var c = cfg(k, false);
    if (!c.url || !c.secret) { say(k, '⚠ Chưa nhập URL/SECRET — dùng menu Tampermonkey "Nhập lại URL/SECRET"', '#B45309'); return false; }
    var before = GM_getValue('last_' + k, 0), t0 = Date.now();
    say(k, '⏳ Đang mở khung ẩn…');
    var url = await embedUrl(k);
    var f = document.createElement('iframe');
    f.src = url + '#xbgsync' + (force ? '-force' : '');
    f.style.cssText = HIDDEN_CSS;
    document.body.appendChild(f);
    var ok = false;
    while (Date.now() - t0 < 8 * 60e3) {
      await sleep(2000);
      if (GM_getValue('last_' + k, 0) > before) { ok = true; break; }
      var st = stOf(k);
      if (st.ts > t0 && /^[❌⚠]/.test(st.t || '')) break;           // khung ẩn báo lỗi/cảnh báo → dừng chờ
    }
    f.remove();
    if (!ok && !(stOf(k).ts > t0)) say(k, '❌ Khung ẩn không phản hồi (quá 8 phút)', '#B91C1C');
    return ok;
  }
  function due(k) {                                                  // mỗi việc 1 lần/ngày, sau 09:15
    if (Date.now() < GM_getValue('failUntil_' + k, 0)) return false;
    return dueDaily(k);
  }
  async function orchestrate(force) {
    if (orchRunning) return;
    orchRunning = true; if (btn) btn.disabled = true;
    try {
      for (var i = 0, ks = ['hh', 'tt']; i < ks.length; i++) {
        var k = ks[i];
        if (!force && !due(k)) continue;
        try { await orchOne(k, force); }
        catch (e) { say(k, '❌ ' + (e && e.message || e), '#B91C1C'); GM_setValue('failUntil_' + k, Date.now() + 30 * 60e3); }
      }
    } finally { orchRunning = false; if (btn) btn.disabled = false; }
  }
  function startOrchestrator() {
    buildPanel('Đồng bộ cả 2 ngay', function () { orchestrate(true); },
      'Tự chạy khi đại nhân mở baocao.ghn.vn: cả Lương hoa hồng và Truy thu mỗi ngày 1 lần, sau 09:15. Chạy trong khung ẩn, không đổi trang đang xem.');
    GM_setValue('orch_alive', Date.now());
    setInterval(function () { GM_setValue('orch_alive', Date.now()); }, 5000);
    GM_registerMenuCommand('Đồng bộ cả 2 ngay', function () { orchestrate(true); });
    GM_registerMenuCommand('Nhập lại URL/SECRET – Lương hoa hồng', function () { cfg('hh', true); });
    GM_registerMenuCommand('Nhập lại URL/SECRET – Truy thu', function () { cfg('tt', true); });
    GM_registerMenuCommand('Nhập lại User ID baocao', function () { GM_setValue('uid', ''); alert('Lần đồng bộ kế tiếp sẽ hỏi lại User ID.'); });
    setTimeout(function () { orchestrate(false); }, 8000);
    setInterval(function () { orchestrate(false); }, 30 * 60e3);     // tab baocao để mở → 30 phút kiểm tra đến hạn 1 lần
  }

  /* ===== chạy trong khung ẩn (do bộ điều phối tạo): chờ bảng rồi cào + đẩy đúng 1 lần ===== */
  async function headlessRun() {
    if (cur === 'tt') {
      var n = 0; while (!ttReady() && n++ < 240) await sleep(500);
      if (!ttReady()) { say('tt', '⚠ Không thấy bảng trong khung ẩn', '#B45309'); return; }
      await sleep(2500); await runTT(true); return;
    }
    var t = null, last = -1, stable = 0;
    for (var i = 0; i < 240; i++) {
      await sleep(500);
      t = hhFindTable();
      if (t) { var m = hhTotal(t); if (m > 0 && m === last) stable++; else stable = 0; last = m; if (stable >= 4) break; }
    }
    if (!t || last <= 0) { say('hh', '⚠ Không thấy bảng (hoặc bảng trống) trong khung ẩn', '#B45309'); return; }
    if (last > HH_MAX_ROWS) { say('hh', '⚠ Bảng có ' + nf(last) + ' dòng (lớn) – không tự chạy', '#B45309'); return; }
    await runHH(true);
  }

  /* ================= khởi động ================= */
  (async function main() {
    if (isBaocao) { if (window.top === window.self) startOrchestrator(); return; }
    if (headless) { await headlessRun(); return; }
    if (window.top !== window.self) { await sleep(3000); if (orchAlive()) return; }   // đang nằm trong baocao.ghn.vn và bộ điều phối còn sống → nó lo hết
    buildPanel('Đồng bộ ' + JOBS[cur].name + ' ngay', function () { runJob(cur, true); },
      'Việc còn lại tự chạy khi mở báo cáo của nó (hoặc dùng trang baocao.ghn.vn để chạy cả 2 một nút).');
    GM_registerMenuCommand('Đồng bộ ' + JOBS[cur].name + ' ngay', function () { runJob(cur, true); });
    GM_registerMenuCommand('Nhập lại URL/SECRET – ' + JOBS[cur].name, function () { cfg(cur, true); });
    if (cur === 'hh') hhAuto(); else ttAuto();
  })();
})();
