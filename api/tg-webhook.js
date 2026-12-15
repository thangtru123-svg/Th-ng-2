// Telegram webhook của bot dashboard XBG.
// Lệnh /AM (tag 26 AM ở topic "Vận hành chung") ĐÃ TẮT 28/11/2026 theo đại nhân — BOT của Sếp đã nhắc chung các AM.
// Muốn bật lại: xem lịch sử git (commit trước "chore(tg): tắt lệnh /AM") để lấy TRIGGER_USERS + TAGS + nhánh tag.
// Webhook vẫn giữ để nhận DM đăng ký của @anhthuvu123 (báo chat_id cho dashboard p51).
const TOKEN = "7471088067:AAGje2KrjUTzlkIiU05h1bm21IUkB0J2J0s";
const SECRET = "xbg-tagall-7k9m2p";                 // khớp secret_token khi setWebhook
const ADMIN_CHAT = 1747498029;                       // DM @thangvohinh

// 08/12: đại nhân đặt — hễ bot bị/được thêm vào 1 nhóm MỚI (chat_id chưa biết) và có ai gõ gì trong đó,
// bot tự DM báo chat_id về ADMIN_CHAT, khỏi phải thêm bot lạ (RawDataBot…) vào nhóm để dò chat_id.
// Danh sách dưới đây là các chat_id ĐÃ BIẾT, gom từ mọi hằng số TG_*CHAT*/TG_*ID trong index.html + các
// script scripts/*.py — chưa chắc đủ 100% (còn vài room do sheet cấp phát, vd 24 nhóm AM qua Khoá ID,
// 4 room GĐV tỉnh dựng tay từng phiên không nằm trong repo) nên 1 room cũ lạ hoắc gặp lần đầu vẫn có thể
// bị báo nhầm là "mới" — không sao, chỉ là 1 tin DM thừa, đại nhân bảo con thêm luôn id đó vào danh sách.
const KNOWN_CHATS = new Set([
  -1003802272887, // TG_AGING_CHAT / TG_KD_CHAT (Aging/Backlog, Vận hành chung...)
  -1003237202833, // TG_BATON_VUNG_CHAT / TG_CHAT (Bưu Cục Bất Ổn)
  -1003278143195, // TG_CHAT (room BOT bất ổn)
  -5520203386,    // TG_BATON_BOT_CHAT (room BOT p34 Việt Yên)
  -1002572090380, // TG_KHOAID_EXTRA_CHAT (bắn thêm Khoá ID)
  -4931731378,    // TG_NSBG_CHAT
  -1002081101568, // TG_THANG_CHAT
  -1003725776625, // TG_LOW_CHAT
  -619907023,     // TG_TASK_CHAT
  -5386795695,    // TG_KTNS_CHAT
  -5155148023,    // TG_KTNS_HP_CHAT
  1747498029,     // ADMIN_CHAT — DM @thangvohinh
  5420832446,     // TG_ANHTHU_ID — DM @anhthuvu123
  -5462665350,    // Room "AM Hưởng - vận hành BC Vân đồn-cô tô" (id cũ, trước khi nâng cấp supergroup)
  -1005905800241, // cùng room sau khi nâng cấp supergroup 09/12
  -5140054881     // Room "KCT vùng XBG" (LXBG_KCT, kho chuyển tiếp) — bị báo "chat mới" lặp 15/12
]);
let _reportedThisWarm = new Set(); // chỉ để đỡ báo trùng nhiều lần trong lúc function còn "ấm" — reset khi cold start, không cần bền

export default async function handler(req, res) {
  if (req.method !== "POST") { res.status(200).send("ok"); return; }
  // chặn request lạ — chỉ nhận đúng secret của Telegram
  if ((req.headers["x-telegram-bot-api-secret-token"] || "") !== SECRET) { res.status(200).send("ok"); return; }
  try {
    let u = req.body;
    if (typeof u === "string") { try { u = JSON.parse(u); } catch (e) { u = {}; } }
    const m = (u && u.message) || {};
    const frm = ((m.from || {}).username || "").toLowerCase();
    const send = (chat_id, text) => fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id, text })
    });
    // DM riêng với bot từ @anhthuvu123: báo chat_id về @thangvohinh để gắn vào dashboard (p51 "Tình hình BC N-1")
    if (m.chat && m.chat.type === "private" && frm === "anhthuvu123") {
      await send(m.chat.id, "Đã đăng ký nhận báo cáo Tình hình Bưu Cục từ dashboard XBG.");
      await send(ADMIN_CHAT, "@anhthuvu123 vừa nhắn bot. chat_id = " + m.chat.id + " (điền vào TG_ANHTHU_ID trong index.html)");
    }
    // Nhóm/chat MỚI (chat_id chưa có trong KNOWN_CHATS) có người gõ gì đó → tự báo chat_id, khỏi dò tay
    if (m.chat && m.chat.id != null && !KNOWN_CHATS.has(m.chat.id) && !_reportedThisWarm.has(m.chat.id)) {
      _reportedThisWarm.add(m.chat.id);
      const c = m.chat;
      const label = c.title || c.username || [c.first_name, c.last_name].filter(Boolean).join(" ") || "(không tên)";
      await send(ADMIN_CHAT, "🆕 Bot thấy chat MỚI (chưa có trong danh sách biết):\nTên: " + label + "\nLoại: " + c.type + "\nchat_id = " + m.chat.id);
    }
  } catch (e) { /* luôn trả 200 để Telegram không retry dồn */ }
  res.status(200).send("ok");
}
