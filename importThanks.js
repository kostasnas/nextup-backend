// importThanks.js
// "Thanks for bringing your history to Scenera!" — one message per person after their first
// import that brought something in, asking how it went (the tap opens the feedback box in the app).
//  - Push: the evening after the import (20:00 on their phone, at least 12 hours later), to people
//    who have notifications on. Runs inside the hourly nudges job.
//  - In the app: GET /me/import-thanks says whether it is still due, so people without
//    notifications see the same thanks card on their next visit (POST .../seen records it).
// Either way it is written to push_nudge_log as kind "import_thanks", so nobody gets it twice.

const { getPool } = require("./db");
const { ensureInitialized, sendPushToUser } = require("./pushNotifications");
const { langOf, localHour } = require("./nudges");

const LOCAL_HOUR = 20;
const T = {
  en: ["Thanks for bringing your history to Scenera! 🍿", "Your opinion matters to us. Tell us how it went →"],
  pt: ["Obrigado por trazer seu histórico para o Scenera! 🍿", "Sua opinião importa pra gente. Conta como foi →"],
  it: ["Grazie per aver portato la tua cronologia su Scenera! 🍿", "La tua opinione conta per noi. Dicci com'è andata →"],
  es: ["¡Gracias por traer tu historial a Scenera! 🍿", "Tu opinión nos importa. Cuéntanos qué tal →"],
  el: ["Σε ευχαριστούμε που έφερες το ιστορικό σου στο Scenera! 🍿", "Η γνώμη σου μετράει για εμάς. Πες μας πώς σου φάνηκε →"],
  tr: ["Geçmişini Scenera'ya taşıdığın için teşekkürler! 🍿", "Fikrin bizim için önemli. Nasıl geçtiğini anlat →"],
};

// Someone whose import is done, at least 12 hours old (so they've seen their history) and not more
// than 30 days old, and who hasn't had the thanks yet.
const DUE_SQL = `exists (select 1 from import_jobs j where j.user_id = u.id and j.status = 'completed'
                   and coalesce(j.matched_records, 0) > 0
                   and coalesce(j.completed_at, j.created_at) < now() - interval '12 hours'
                   and coalesce(j.completed_at, j.created_at) > now() - interval '30 days')
  and not exists (select 1 from push_nudge_log l where l.user_id = u.id and l.kind = 'import_thanks')`;

async function runImportThanks(supabase, { dry = false, hour = LOCAL_HOUR, testUserId = null } = {}) {
  ensureInitialized();
  const pool = getPool();
  const { rows } = await pool.query(
    `select u.id::text as user_id, u.raw_user_meta_data->>'language' as language,
            u.raw_user_meta_data->'acquisition'->>'locale' as locale, u.raw_user_meta_data->'acquisition'->>'tz' as tz
       from auth.users u
      where exists (select 1 from push_tokens t where t.user_id::text = u.id::text)
        and ${testUserId ? "u.id::text = $1" : DUE_SQL}`,
    testUserId ? [String(testUserId)] : []
  );
  const due = testUserId ? rows : rows.filter((p) => localHour(p.tz, p.locale) === hour);
  const sent = [];
  for (const p of due) {
    const [title, body] = T[langOf(p.language, p.locale)] || T.en;
    if (dry) { sent.push({ user: p.user_id.slice(0, 8), title }); continue; }
    const r = await sendPushToUser(supabase, p.user_id, { title, body, data: { type: "feedback" } }).catch((e) => ({ error: e.message }));
    if (!testUserId && r?.successCount > 0) await pool.query(`insert into push_nudge_log (user_id, kind) values ($1::uuid, 'import_thanks')`, [p.user_id]);
    sent.push({ user: p.user_id.slice(0, 8), result: r?.error || "sent" });
  }
  return { candidates: rows.length, due: due.length, dry, sent };
}

// For the app: imported = has a finished import (the notifications card is then worded around it),
// shows = how many series are in their lists, due = the thanks card should show.
async function importThanksState(userId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `select exists (select 1 from import_jobs j where j.user_id = u.id and j.status = 'completed' and coalesce(j.matched_records, 0) > 0) as imported,
            (select count(*)::int from user_watchlist w where w.user_id = u.id) as shows,
            (${DUE_SQL}) as due
       from auth.users u where u.id = $1::uuid`,
    [userId]
  );
  return rows[0] || { imported: false, shows: 0, due: false };
}

async function markImportThanksSeen(userId) {
  await getPool().query(
    `insert into push_nudge_log (user_id, kind) select $1::uuid, 'import_thanks'
      where not exists (select 1 from push_nudge_log where user_id = $1::uuid and kind = 'import_thanks')`,
    [userId]
  );
}

module.exports = { runImportThanks, importThanksState, markImportThanksSeen };
