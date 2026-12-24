// xmasGreeting.js
// One-off Christmas greeting, 24 Dec 2026 at 20:00 Athens time (18:00 UTC): a push to every device, in the
// person's language, with the picture assets/xmas/<lang>.jpg (served at /xmas/<lang>.jpg). Push only, no app change.
//  - A timer checks every minute; between 20:00 and 23:00 Athens it sends to everyone not sent yet. Each person is
//    written to push_nudge_log (kind "xmas2026") before the send, so a restart never sends twice.
//  - Before 20:00 the developer gets a preview once (English, Italian, Portuguese), kind "xmas2026_test".
const path = require("path");
const fs = require("fs");
const { getPool } = require("./db");
const { ensureInitialized, sendPushToUser } = require("./pushNotifications");

const START = Date.parse("2026-12-24T18:00:00Z");
const END = Date.parse("2026-12-24T21:00:00Z");
const KIND = "xmas2026";
const BASE = process.env.BACKEND_PUBLIC_URL || "https://nextup-backend-ccq7.onrender.com";
const ADMIN = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";

const T = {
  en: ["Merry Christmas from Scenera 🎄", "Thank you for being with us this year. Happy holidays, and happy watching!"],
  es: ["¡Feliz Navidad de parte de Scenera! 🎄", "Gracias por estar con nosotros este año. ¡Felices fiestas y a disfrutar de tus series!"],
  pt: ["Feliz Natal do Scenera! 🎄", "Obrigado por estar com a gente este ano. Boas festas e boas maratonas!"],
  it: ["Buon Natale da Scenera! 🎄", "Grazie per essere stato con noi quest'anno. Buone feste e buona visione!"],
  fr: ["Joyeux Noël de la part de Scenera ! 🎄", "Merci d'avoir été avec nous cette année. Joyeuses fêtes et bon visionnage !"],
  de: ["Frohe Weihnachten von Scenera! 🎄", "Danke, dass du dieses Jahr dabei warst. Schöne Feiertage und viel Spaß beim Schauen!"],
  pl: ["Wesołych Świąt od Scenera! 🎄", "Dziękujemy, że jesteś z nami w tym roku. Spokojnych świąt i miłego oglądania!"],
  tr: ["Scenera'dan mutlu yıllar! ✨", "Bu yıl bizimle olduğun için teşekkürler. İyi tatiller ve keyifli izlemeler!"],
  id: ["Selamat Natal dari Scenera! 🎄", "Terima kasih sudah bersama kami tahun ini. Selamat berlibur dan selamat menonton!"],
  ru: ["С наступающим от Scenera! ✨", "Спасибо, что были с нами в этом году. Хороших праздников и приятного просмотра!"],
  uk: ["Веселого Різдва від Scenera! 🎄", "Дякуємо, що були з нами цього року. Гарних свят і приємного перегляду!"],
  ar: ["كل عام وأنتم بخير من Scenera ✨", "شكرًا لكونكم معنا هذا العام. عطلة سعيدة ومشاهدة ممتعة!"],
  hi: ["Scenera की ओर से क्रिसमस की शुभकामनाएँ! 🎄", "इस साल हमारे साथ रहने के लिए धन्यवाद। छुट्टियाँ मुबारक, और देखते रहिए!"],
  el: ["Καλά Χριστούγεννα από το Scenera! 🎄", "Σε ευχαριστούμε που ήσουν μαζί μας φέτος. Καλές γιορτές και καλή θέαση!"],
};

function langOf(language, locale) {
  for (const v of [language, locale]) {
    const l = String(v || "").slice(0, 2).toLowerCase();
    if (T[l]) return l;
  }
  return "en";
}

function message(lang) {
  const [title, body] = T[lang] || T.en;
  return { title, body, imageUrl: `${BASE}/xmas/${lang}.jpg` };
}

async function sendOne(supabase, userId, lang, kind) {
  const pool = getPool();
  const { rowCount } = await pool.query(
    `insert into push_nudge_log (user_id, kind) select $1::uuid, $2
      where not exists (select 1 from push_nudge_log where user_id = $1::uuid and kind = $2)`,
    [userId, kind]
  );
  if (!rowCount) return "already";
  const r = await sendPushToUser(supabase, userId, message(lang)).catch((e) => ({ error: e.message }));
  return r?.error || `ok ${r?.successCount ?? 0}`;
}

let running = false;
async function runXmas(supabase) {
  if (running) return;
  running = true;
  try {
    ensureInitialized();
    const now = Date.now();
    if (now < START) {
      // Preview for the developer (once).
      const { rows } = await getPool().query(`select 1 from push_nudge_log where user_id = $1::uuid and kind = $2`, [ADMIN, `${KIND}_test2`]);
      if (!rows.length) {
        await getPool().query(`insert into push_nudge_log (user_id, kind) values ($1::uuid, $2)`, [ADMIN, `${KIND}_test2`]);
        for (const l of ["en", "it", "pt"]) await sendPushToUser(supabase, ADMIN, message(l)).catch(() => {});
        console.log("Christmas greeting: preview sent to the developer");
      }
      return;
    }
    if (now > END) return;
    const { rows } = await getPool().query(
      `select u.id::text as user_id, u.raw_user_meta_data->>'language' as language,
              u.raw_user_meta_data->'acquisition'->>'locale' as locale
         from auth.users u
        where exists (select 1 from push_tokens t where t.user_id::text = u.id::text)
          and not exists (select 1 from push_nudge_log l where l.user_id = u.id and l.kind = $1)`,
      [KIND]
    );
    let sent = 0;
    for (const p of rows) {
      const r = await sendOne(supabase, p.user_id, langOf(p.language, p.locale), KIND);
      if (String(r).startsWith("ok")) sent++;
      await new Promise((res) => setTimeout(res, 40)); // gentle on the database and FCM
    }
    if (rows.length) console.log(`Christmas greeting: ${sent}/${rows.length} people`);
  } catch (e) {
    console.error("Christmas greeting failed:", e.message);
  } finally {
    running = false;
  }
}

function mountXmas(app, supabase) {
  const dir = path.join(__dirname, "assets", "xmas");
  app.get("/xmas/:lang.jpg", (req, res) => {
    const lang = T[req.params.lang] ? req.params.lang : "en";
    const file = path.join(dir, `${lang}.jpg`);
    if (!fs.existsSync(file)) return res.status(404).end();
    res.set("Cache-Control", "public, max-age=86400");
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    res.sendFile(file);
  });
  if (Date.now() < END) {
    setTimeout(() => runXmas(supabase), 20000);
    setInterval(() => runXmas(supabase), 60000).unref();
  }
}

module.exports = { mountXmas, runXmas, message, langOf };
