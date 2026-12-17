// ==UserScript==
// @name         XBG – Đồng bộ truy thu NV (Looker → Google Sheet)
// @namespace    xbg-truythu
// @version      1.4
// @description  Mở báo cáo truy thu trên baocao.ghn.vn → tự cào bảng "Thống kê truy thu theo nhân viên" (chỉ NV còn làm việc, Ngày nghỉ việc = null) → đẩy vào Google Sheet riêng tư cho dashboard p61.
// @match        https://datastudio.google.com/embed/*
// @match        https://lookerstudio.google.com/embed/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @connect      googleusercontent.com
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  var REPORT_ID = '11c0b1a7-531d-4a71-bc1f-3a343fe2aa29';   // [OE-IA] BÁO CÁO TRUY THU
  var PAGE_NV   = 'p_9j8um0hxsd';                            // trang "Thống kê truy thu theo nhân viên"
  var AFTER_HOUR = 9.25;                                     // mỗi ngày tự chạy 1 lần, sau 09:15 (cùng giờ với script Lương hoa hồng)
  if (location.href.indexOf(REPORT_ID) < 0) return;

  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var running = false;
  var headless = location.hash.indexOf('xbgsync') >= 0;          // khung ẩn do chính script tạo ra để tự cào, người dùng không thấy

  /* ---------- cấu hình: hỏi 1 lần, lưu trong Tampermonkey (KHÔNG nằm trong file/repo) ---------- */
  function cfg(force) {
    var url = GM_getValue('webapp', ''), sec = GM_getValue('secret', '');
    if (force || !url || !sec) {
      url = (prompt('Dán Web App URL của Apps Script "truythu-nv-sync" (…/exec):', url) || '').trim();
      sec = (prompt('Dán SECRET (xem trong Nhật ký thực thi sau khi chạy hàm setup):', '') || '').trim();
      if (url && sec) { GM_setValue('webapp', url); GM_setValue('secret', sec); }
    }
    return { url: url, secret: sec };
  }
  GM_registerMenuCommand('Nhập lại URL / SECRET', function () { cfg(true); });
  GM_registerMenuCommand('Đồng bộ truy thu ngay', function () { start(true); });

  /* ---------- nút nổi + thông báo ---------- */
  var box = document.createElement('div');
  box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;font:600 12px Arial;background:#1F3864;color:#fff;padding:8px 12px;border-radius:18px;cursor:pointer;box-shadow:0 2px 8px #0005;max-width:320px';
  box.textContent = '⟳ Đồng bộ truy thu → p61';
  box.onclick = function () { start(true); };
  if (!headless) document.body.appendChild(box);
  function say(t, color) { box.textContent = t; box.style.background = color || '#1F3864'; }

  /* ---------- cào bảng (bảng ảo hoá: cuộn từng đoạn, 100 dòng/trang, dedupe theo STT toàn cục) ---------- */
  function infoOf() {
    var all = document.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var e = all[i];
      if (!e.children.length) { var m = (e.textContent || '').trim().match(/^(\d+) - (\d+) \/ (\d+)$/); if (m) return { a: +m[1], b: +m[2], n: +m[3], t: m[0] }; }
    }
    return null;
  }
  function firstRowSig() {
    var r = document.querySelector('.tableBody .centerColsContainer .row');
    return r ? Array.prototype.map.call(r.querySelectorAll('.cell'), function (x) { return x.innerText.trim(); }) : null;
  }
  function realClick(el) {                                         // phải bấm đúng phần tử .clickable-area (bấm ô tiêu đề ngoài cùng KHÔNG ăn)
    var r = el.getBoundingClientRect(), o = { bubbles: true, cancelable: true, button: 0, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(function (t) { el.dispatchEvent(t.indexOf('pointer') === 0 ? new PointerEvent(t, o) : new MouseEvent(t, o)); });
    el.click();
  }
  /* Sắp xếp cột "Ngày nghỉ việc" để dòng null (còn làm việc) nổi lên đầu → chỉ cần cào ~9 trang thay vì 59. Không được → trả false (cào hết). */
  async function sortNullFirst() {
    var h = Array.prototype.find.call(document.querySelectorAll('.headerCell'), function (e) { return /Ngày nghỉ việc/.test(e.innerText); });
    if (!h) return false;
    for (var i = 0; i < 3; i++) {
      var f = firstRowSig();
      if (f && f[3] === 'null' && f[0] === '1.') return true;
      var before = JSON.stringify(f);
      realClick(h.querySelector('.clickable-area') || h);
      for (var w = 0; w < 40 && JSON.stringify(firstRowSig()) === before; w++) await sleep(250);
      await sleep(600);
    }
    var g = firstRowSig();
    return !!(g && g[3] === 'null' && g[0] === '1.');
  }
  async function scrapeAll() {
    var got = {}, t0 = Date.now();
    var tries = 0;
    while (!document.querySelector('.tableBody .centerColsContainer .row') || !infoOf()) {
      if (++tries > 120) throw new Error('Không thấy bảng sau 60 giây');
      await sleep(500);
    }
    var total = infoOf().n, pages = Math.ceil(total / 100);
    var sorted = await sortNullFirst(), broken = false, early = false;   // sorted=true: null nằm đầu, được phép dừng sớm
    for (var pg = 1; pg <= pages + 2; pg++) {
      var inf = infoOf(), body = document.querySelector('.tableBody .centerColsContainer');
      if (!inf || !body) throw new Error('Mất bảng ở trang ' + pg);
      /* quét trang hiện tại; nếu còn thiếu STT thì quét lại với bước cuộn nhỏ hơn (bảng ảo hoá dễ sót dòng) */
      var steps = [200, 100, 50, 25];
      for (var pass = 0; pass < steps.length; pass++) {
        body.scrollTop = 0; await sleep(300);
        var guard = 0;
        for (;;) {
          document.querySelectorAll('.tableBody .centerColsContainer .row').forEach(function (r) {
            var c = Array.prototype.map.call(r.querySelectorAll('.cell'), function (x) { return x.innerText.trim(); });
            var stt = parseInt(c[0], 10);
            if (c.length >= 9 && stt >= inf.a && stt <= inf.b) got[stt] = c;     // chỉ nhận dòng thuộc trang hiện tại
          });
          if (body.scrollTop + body.clientHeight >= body.scrollHeight - 2 || ++guard > 400) break;
          body.scrollTop += steps[pass]; await sleep(150);
        }
        var miss = 0; for (var q = inf.a; q <= inf.b; q++) if (!got[q]) miss++;
        if (!miss) break;
      }
      say('⏳ Đang cào… trang ' + pg + '/' + (sorted ? '~' : '') + pages + ' (' + Object.keys(got).length + ' dòng)');
      if (sorted) {                                                 // kiểm tra giả định "null liền nhau ở đầu"
        var seenNon = false;
        for (var k = inf.a; k <= inf.b; k++) {
          var cc = got[k]; if (!cc) continue;
          if (cc[3] !== 'null') seenNon = true; else if (seenNon) broken = true;
        }
        if (broken) sorted = false;                                 // thứ tự không như mong đợi → cào hết cho chắc
        else if (seenNon) { early = true; break; }                  // đã qua hết vùng null → dừng sớm
      }
      if (inf.b >= inf.n) break;
      var next = document.querySelector('[aria-label="Next page"]');
      if (!next) throw new Error('Không thấy nút trang kế');
      var oldT = inf.t;
      next.click();
      var w = 0;
      while ((infoOf() || {}).t === oldT) { if (++w > 60) throw new Error('Trang kế không tải (trang ' + pg + ')'); await sleep(250); }
      await sleep(400);
    }
    return { rows: got, total: total, early: early, secs: Math.round((Date.now() - t0) / 1000) };
  }

  /* ---------- gộp + đẩy ---------- */
  function aggregate(rows) {
    var m = {}, nAll = 0;
    Object.keys(rows).forEach(function (k) {
      var c = rows[k]; nAll++;
      if (c[3] !== 'null') return;                                  // CHỈ NV còn làm việc (Ngày nghỉ việc = null)
      var id = (c[1].match(/^\s*(\d+)\s*-/) || [])[1]; if (!id) return;
      var num = function (s) { var v = parseInt(String(s).replace(/[^\d-]/g, ''), 10); return isNaN(v) ? 0 : v; };
      var e = m[id] || (m[id] = { id: id, name: c[1].replace(/^\s*\d+\s*-\s*/, ''), dv: c[4], da: 0, can: 0 });
      e.da += num(c[7]); e.can += num(c[8]);
    });
    return { list: Object.keys(m).map(function (k) { return m[k]; }), nAll: nAll };
  }
  function push(c, tsv) {
    return new Promise(function (res, rej) {
      GM_xmlhttpRequest({
        method: 'POST', url: c.url, timeout: 120000,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: 'secret=' + encodeURIComponent(c.secret) + '&data=' + encodeURIComponent(tsv),
        onload: function (r) { try { res(JSON.parse(r.responseText)); } catch (e) { rej(new Error('Phản hồi lạ từ Apps Script (HTTP ' + r.status + ')')); } },
        onerror: function () { rej(new Error('Lỗi mạng / @connect bị chặn')); },
        ontimeout: function () { rej(new Error('Apps Script quá thời gian')); }
      });
    });
  }

  async function start(manual) {
    if (running) return;
    var c = cfg(false);
    if (!c.url || !c.secret) { say('⚠ Chưa nhập URL/SECRET — bấm để nhập', '#B45309'); return; }
    if (!manual && Date.now() - GM_getValue('lock', 0) < 4 * 60e3) return;   // khung khác đang chạy
    if (!tableReady()) {                                                    // đang ở tab khác của báo cáo → chuyển sang trang NV rồi tự chạy
      GM_setValue('autorun', Date.now());
      location.replace(location.href.replace(/page\/p_[a-z0-9]+/, 'page/' + PAGE_NV));
      return;
    }
    running = true; GM_setValue('lock', Date.now());
    try {
      var s = await scrapeAll();
      var got = Object.keys(s.rows).length;
      for (var q = 1; q <= got; q++) if (!s.rows[q]) throw new Error('Thiếu dòng STT ' + q + ' — KHÔNG đẩy để khỏi ghi đè dữ liệu thiếu');
      if (!s.early && got < s.total) throw new Error('Chỉ cào được ' + got + '/' + s.total + ' dòng — KHÔNG đẩy để khỏi ghi đè dữ liệu thiếu');
      var ag = aggregate(s.rows);
      if (ag.list.length < 200) throw new Error('Chỉ ' + ag.list.length + ' NV còn làm việc — bất thường, KHÔNG đẩy');
      var tsv = ag.list.map(function (e) { return [e.id, e.name, e.dv, e.da, e.can].join('\t'); }).join('\n');
      say('⏳ Đang đẩy ' + ag.list.length + ' NV lên Sheet…');
      var r = await push(c, tsv);
      if (!r || !r.ok) throw new Error('Apps Script từ chối: ' + ((r && r.error) || 'không rõ'));
      GM_setValue('last', Date.now());
      say('✅ Đã đồng bộ ' + r.rows + ' NV còn làm việc (' + got + (s.early ? '' : '/' + s.total) + ' dòng Looker, ' + s.secs + 's) — ' + new Date().toLocaleTimeString('vi-VN'), '#15803D');
    } catch (e) {
      say('❌ ' + (e && e.message || e), '#B91C1C');
      GM_setValue('failUntil', Date.now() + 30 * 60e3);            // lỗi → 30 phút sau mới tự thử lại
      console.error('[truythu-sync]', e);
    } finally { running = false; GM_setValue('lock', 0); }
  }

  /* ---------- tự nhảy sang tab "Thống kê truy thu theo nhân viên" khi MỞ báo cáo ----------
     Mở báo cáo (baocao.ghn.vn) luôn rơi vào tab đầu "Danh sách truy thu" → script tự chuyển khung Looker sang trang NV, đỡ bấm tay.
     Chỉ nhảy 1 lần lúc nạp khung (đổi tab sau đó trong báo cáo là điều hướng nội bộ, không nạp lại script → không bị kéo ngược).
     Khung ẩn do script tự tạo (#xbgsync) thì bỏ qua vì đã nằm sẵn trang NV. */
  (function jumpToNV() {
    if (headless) return;
    var u = location.href.split('#')[0];
    if (u.indexOf('/page/' + PAGE_NV) >= 0) return;                 // đã ở đúng trang NV
    if (Date.now() - GM_getValue('jumpAt', 0) < 20000) return;      // vừa nhảy <20s trước → tránh vòng lặp nếu Looker đẩy ngược về
    GM_setValue('jumpAt', Date.now());
    var to = /\/page\/p_[a-z0-9]+/.test(u)
      ? u.replace(/\/page\/p_[a-z0-9]+/, '/page/' + PAGE_NV)
      : u.replace(/(\/reporting\/[0-9a-f-]+)/, '$1/page/' + PAGE_NV);
    if (to !== u) location.replace(to);
  })();

  /* ---------- tự chạy ---------- */
  function tableReady() {
    if (!document.querySelector('.tableBody .centerColsContainer .row') || !infoOf()) return false;
    return Array.prototype.some.call(document.querySelectorAll('.headerCell'), function (e) { return /Ngày nghỉ việc/.test(e.innerText); });
  }
  /* Mở báo cáo ở BẤT KỲ tab nào cũng tự chạy khi đến hạn (>6h):
     - đang xem đúng trang "Thống kê truy thu theo nhân viên" → cào ngay tại đó;
     - đang ở tab khác → tạo 1 khung ẩn (ngoài màn hình) nạp trang NV rồi cào trong đó, không đụng trang đang xem. */
  (async function auto() {
    var t0 = Date.now(), spawnedAt = 0, frame = null, shownLast = 0;
    for (;;) {
      await sleep(3000);
      var last = GM_getValue('last', 0);
      if (frame && (last > spawnedAt || Date.now() - spawnedAt > 4 * 60e3)) {   // khung ẩn xong (hoặc quá 4 phút) → dọn
        if (last <= spawnedAt) GM_setValue('failUntil', Date.now() + 30 * 60e3);
        frame.remove(); frame = null;
      }
      if (!headless && last && last !== shownLast && !running) { shownLast = last; say('✅ Đồng bộ truy thu lần cuối ' + new Date(last).toLocaleString('vi-VN'), '#15803D'); }
      if (running) continue;
      var nowD = new Date();
      var due = nowD.getHours() + nowD.getMinutes() / 60 >= AFTER_HOUR && (!last || new Date(last).toDateString() !== nowD.toDateString());
      var requested = Date.now() - GM_getValue('autorun', 0) < 3 * 60e3;       // vừa bấm nút từ tab khác
      if (!due && !requested) { if (headless) return; continue; }
      if (Date.now() < GM_getValue('failUntil', 0)) { if (headless) return; continue; }
      if (tableReady()) { GM_setValue('autorun', 0); await sleep(2500); start(false); continue; }
      if (!headless && !frame && Date.now() - t0 > 15000) {                    // không ở trang NV sau 15 giây → khung ẩn
        spawnedAt = Date.now();
        frame = document.createElement('iframe');
        frame.src = location.href.replace(/page\/p_[a-z0-9]+/, 'page/' + PAGE_NV).split('#')[0] + '#xbgsync';
        frame.style.cssText = 'position:fixed;left:-3000px;top:0;width:1500px;height:1000px;border:0;opacity:0;pointer-events:none';
        document.body.appendChild(frame);
      }
    }
  })();
})();
