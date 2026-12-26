// xFollowNudge.js
// One-off, 27 Dec 2026 at 19:00 Athens (17:00 UTC): "Follow Scenera" (X and Threads) to the most active people (100+ episodes,
// an episode marked or a sign-in in the last 14 days). In-app notification (type "x_follow_tip") + push to whoever
// has notifications on. Each person is written to push_nudge_log (kind "x_follow_2026") before the send, so a
// restart never sends twice. Right after deploy the developer gets a preview once.
const { getPool } = require("./db");
const { langOf } = require("./xmasGreeting");
const { ensureInitialized } = require("./pushNotifications");

const START = Date.parse("2026-12-27T17:00:00Z");
const END = Date.parse("2026-12-27T20:00:00Z");
const KIND = "x_follow_2026";
const ADMIN = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";
const TEST = /^(knasiovas(\+[^@]*)?@gmail\.com|kostasnas(\+[^@]*)?@gmail\.com|test@nextup\.app|brati\.arieta@gmail\.com|ariet\.blackeyed@gmail\.com)$/i;

// [title, body]
const T = {
  en: ["Follow Scenera 🎬", "Follow us (@kostas_nass on X · @kostas_scenera on Threads) and share your stats with us."],
  es: ["Sigue a Scenera 🎬", "Síguenos (@kostas_nass en X · @kostas_scenera en Threads) y comparte tus estadísticas con nosotros."],
  pt: ["Siga o Scenera 🎬", "Siga a gente (@kostas_nass no X · @kostas_scenera no Threads) e compartilhe suas estatísticas com a gente."],
  it: ["Segui Scenera 🎬", "Seguici (@kostas_nass su X · @kostas_scenera su Threads) e condividi con noi le tue statistiche."],
  fr: ["Suivez Scenera 🎬", "Suivez-nous (@kostas_nass sur X · @kostas_scenera sur Threads) et partagez vos statistiques avec nous."],
  de: ["Folge Scenera 🎬", "Folge uns (@kostas_nass auf X · @kostas_scenera auf Threads) und teile deine Statistiken mit uns."],
  pl: ["Obserwuj Scenera 🎬", "Obserwuj nas (@kostas_nass na X · @kostas_scenera na Threads) i podziel się z nami swoimi statystykami."],
  tr: ["Scenera'yı takip et 🎬", "Bizi takip et (X'te @kostas_nass · Threads'te @kostas_scenera) ve istatistiklerini bizimle paylaş."],
  id: ["Ikuti Scenera 🎬", "Ikuti kami (@kostas_nass di X · @kostas_scenera di Threads) dan bagikan statistikmu ke kami."],
  ru: ["Подписывайтесь на Scenera 🎬", "Подписывайтесь (@kostas_nass в X · @kostas_scenera в Threads) и делитесь с нами своей статистикой."],
  uk: ["Стежте за Scenera 🎬", "Підписуйтеся (@kostas_nass в X · @kostas_scenera в Threads) і діліться з нами своєю статистикою."],
  ar: ["تابع Scenera 🎬", "تابعنا (‎@kostas_nass على X · ‎@kostas_scenera على Threads) وشاركنا إحصائياتك."],
  hi: ["Scenera को फ़ॉलो करें 🎬", "हमें फ़ॉलो करें (X पर @kostas_nass · Threads पर @kostas_scenera) और अपने आँकड़े हमारे साथ शेयर करें।"],
  el: ["Ακολούθησε το Scenera 🎬", "Ακολούθησέ μας (@kostas_nass στο X · @kostas_scenera στο Threads) και μοιράσου τα στατιστικά σου μαζί μας."],
};

async function claim(userId, kind) {
  const { rowCount } = await getPool().query(
    `insert into push_nudge_log (user_id, kind) select $1::uuid, $2
      where not exists (select 1 from push_nudge_log where user_id = $1::uuid and kind = $2)`,
    [userId, kind]
  );
  return rowCount > 0;
}

async function sendOne(supabase, sendPushToUser, userId, lang) {
  const [title, body] = T[lang] || T.en;
  const { error } = await supabase.from("notifications").insert({ user_id: userId, type: "x_follow_tip", title, body, data: {} });
  if (error) console.error("X follow tip notification failed:", error.message);
  await Promise.resolve(sendPushToUser(supabase, userId, { title, body })).catch(() => {});
}

let running = false;
async function runXFollowNudge(supabase, sendPushToUser) {
  if (running) return;
  running = true;
  try {
    ensureInitialized();
    const now = Date.now();
    if (now < START) {
      if (await claim(ADMIN, `${KIND}_preview`)) {
        await sendOne(supabase, sendPushToUser, ADMIN, "el");
        console.log("X follow tip: preview sent to the developer");
      }
      return;
    }
    if (now > END) return;
    const { rows } = await getPool().query(
      `select u.id::text as user_id, u.email, u.raw_user_meta_data->>'language' as language,
              u.raw_user_meta_data->'acquisition'->>'locale' as locale
         from auth.users u
        where u.id <> $2::uuid
          and (select count(*) from watched_episodes e where e.user_id::text = u.id::text) >= 100
          and greatest(u.last_sign_in_at, (select max(watched_at) from watched_episodes e where e.user_id::text = u.id::text)) > now() - interval '14 days'
          and not exists (select 1 from push_nudge_log l where l.user_id = u.id and l.kind = $1)`,
      [KIND, ADMIN]
    );
    const people = rows.filter((p) => !TEST.test(p.email || ""));
    let sent = 0;
    for (const p of people) {
      if (!(await claim(p.user_id, KIND))) continue;
      await sendOne(supabase, sendPushToUser, p.user_id, langOf(p.language, p.locale));
      sent++;
      await new Promise((res) => setTimeout(res, 60));
    }
    if (people.length) console.log(`X follow tip: ${sent}/${people.length} people`);
  } catch (e) {
    console.error("X follow tip failed:", e.message);
  } finally {
    running = false;
  }
}

function mountXFollowNudge(supabase, sendPushToUser) {
  if (Date.now() > END) return;
  setTimeout(() => runXFollowNudge(supabase, sendPushToUser), 40000);
  setInterval(() => runXFollowNudge(supabase, sendPushToUser), 60000).unref();
}

module.exports = { mountXFollowNudge, runXFollowNudge };
