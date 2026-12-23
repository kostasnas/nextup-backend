// feedbackReplies.js
// "How's Scenera?" messages: the developer sees each one translated to Greek, with who sent it, and can
// answer in Greek; the answer reaches the person translated to their language (push + their in-app
// notifications), and they can answer back through the same feedback box.
const { getPool } = require("./db");
const { translateText, LANGS } = require("./commentTranslate");
const { sendPushToUser } = require("./pushNotifications");
const { createNotification } = require("./notifications");

const ADMIN_ID = () => process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";

const REPLY_TITLE = {
  en: "The Scenera team replied 💬", es: "El equipo de Scenera te respondió 💬", pt: "A equipe do Scenera respondeu 💬",
  de: "Das Scenera-Team hat geantwortet 💬", fr: "L'équipe Scenera vous a répondu 💬", ar: "ردّ فريق Scenera 💬",
  tr: "Scenera ekibi yanıt verdi 💬", it: "Il team di Scenera ti ha risposto 💬", id: "Tim Scenera membalas 💬",
  hi: "Scenera टीम ने जवाब दिया 💬", ru: "Команда Scenera ответила 💬", pl: "Zespół Scenera odpowiedział 💬",
  uk: "Команда Scenera відповіла 💬", el: "Η ομάδα του Scenera σου απάντησε 💬",
};

// Their app language (or the phone's), plus a short line about them for the developer.
async function aboutUser(userId) {
  const { rows } = await getPool().query(
    `select u.raw_user_meta_data->>'language' as language, u.raw_user_meta_data->'acquisition'->>'locale' as locale,
            greatest(0, floor(extract(epoch from now() - u.created_at) / 86400))::int as days,
            (select count(*)::int from user_watchlist w where w.user_id = u.id) as shows,
            (select count(*)::int from watched_episodes e where e.user_id = u.id) as eps
       from auth.users u where u.id = $1::uuid`,
    [userId]
  );
  const r = rows[0] || {};
  let lang = String(r.language || r.locale || "en").toLowerCase().slice(0, 2);
  if (!LANGS[lang]) lang = "en";
  const label = [r.locale || lang, `${r.days ?? "?"} μέρες`, `${r.shows ?? 0} σειρές`, `${r.eps ?? 0} επεισόδια`].join(" · ");
  return { lang, label };
}

// After a feedback message is saved: push + in-app notification for the developer, in Greek.
async function notifyAdminOfFeedback(supabase, { userId, feedbackId, message, context }) {
  const about = await aboutUser(userId).catch(() => ({ lang: "en", label: "" }));
  let translation = null;
  let source = null;
  try {
    const t = await translateText(message, "el");
    source = t.source;
    if (!t.same) translation = t.translation;
  } catch (e) { console.error("Feedback translation failed:", e.message); }
  const greek = translation || message;
  const adminId = ADMIN_ID();
  const isReply = context === "Reply to Scenera team";
  const title = isReply ? "Απάντηση σε feedback" : "New feedback";
  await sendPushToUser(supabase, adminId, { title, body: (context && !isReply ? `${context}. ${greek}` : greek).slice(0, 120) }).catch(() => {});
  await createNotification(supabase, adminId, {
    type: "feedback", title,
    body: context && !isReply ? `${message}\n\n[${context}]` : message,
    data: { fromUserId: userId, feedbackId, translation, source, about: about.label, lang: about.lang },
  });
}

function isAdmin(req) { return String(req.userId) === String(ADMIN_ID()); }

// The developer's Greek answer, translated to the person's language (shown before sending).
async function previewReply({ toUserId, text }) {
  const { lang } = await aboutUser(toUserId);
  if (lang === "el") return { lang, translation: text };
  const t = await translateText(text, lang);
  return { lang, translation: t.same ? text : t.translation };
}

async function sendReply(supabase, { toUserId, translation, quote, notificationId }) {
  const { lang } = await aboutUser(toUserId);
  const title = REPLY_TITLE[lang] || REPLY_TITLE.en;
  const body = String(translation || "").trim().slice(0, 1500);
  await createNotification(supabase, toUserId, { type: "feedback_reply", title, body, data: { quote: String(quote || "").slice(0, 300) } });
  const push = await sendPushToUser(supabase, toUserId, { title, body: body.slice(0, 150), data: { type: "feedback_reply" } }).catch(() => null);
  if (notificationId) {
    await getPool().query(
      `update notifications set data = coalesce(data, '{}'::jsonb) || jsonb_build_object('replied', true, 'replyText', $2::text)
        where id = $1 and user_id = $3::uuid`,
      [notificationId, body.slice(0, 500), ADMIN_ID()]
    ).catch((e) => console.error("Mark feedback replied failed:", e.message));
  }
  return { ok: true, pushed: !!(push && push.successCount > 0) };
}

module.exports = { notifyAdminOfFeedback, previewReply, sendReply, isAdmin };
