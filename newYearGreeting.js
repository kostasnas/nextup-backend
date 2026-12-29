// newYearGreeting.js
// One-off New Year greeting, 1 Jan 2027 at 12:00 Athens (10:00 UTC): a push to every device, in the person's
// language, with one picture for all (assets/newyear/2027.jpg, served at /newyear/2027.jpg; it has no words
// apart from "2027"). Same pattern as the Christmas greeting: a timer every minute sends between 12:00 and
// 15:00 Athens to everyone not sent yet; each person goes into push_nudge_log (kind "newyear2027") before the
// send, so a restart never sends twice. Before 12:00 the developer gets a preview once.
const path = require("path");
const fs = require("fs");
const { getPool } = require("./db");
const { ensureInitialized, sendPushToUser } = require("./pushNotifications");
const { langOf } = require("./xmasGreeting");

const START = Date.parse("2027-01-01T10:00:00Z");
const END = Date.parse("2027-01-01T13:00:00Z");
const KIND = "newyear2027";
const BASE = process.env.BACKEND_PUBLIC_URL || "https://nextup-backend-ccq7.onrender.com";
const ADMIN = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";

const T = {
  en: ["Happy New Year from Scenera! 🎆", "Thanks for being with us. Here's to a 2027 full of great stories."],
  el: ["Καλή χρονιά από το Scenera! 🎆", "Σ' ευχαριστούμε που είσαι μαζί μας. Να έχεις ένα 2027 γεμάτο υπέροχες ιστορίες."],
  es: ["¡Feliz Año Nuevo de parte de Scenera! 🎆", "Gracias por estar con nosotros. Que tu 2027 esté lleno de grandes historias."],
  pt: ["Feliz Ano Novo do Scenera! 🎆", "Obrigado por estar com a gente. Que seu 2027 seja cheio de ótimas histórias."],
  it: ["Buon anno da Scenera! 🎆", "Grazie per essere con noi. Ti auguriamo un 2027 pieno di grandi storie."],
  fr: ["Bonne année de la part de Scenera ! 🎆", "Merci d'être avec nous. Que votre 2027 soit rempli de belles histoires."],
  de: ["Frohes neues Jahr von Scenera! 🎆", "Danke, dass du dabei bist. Auf ein 2027 voller großartiger Geschichten."],
  pl: ["Szczęśliwego Nowego Roku od Scenera! 🎆", "Dziękujemy, że jesteś z nami. Niech Twój 2027 będzie pełen wspaniałych historii."],
  tr: ["Scenera'dan mutlu yıllar! 🎆", "Bizimle olduğun için teşekkürler. 2027'n harika hikâyelerle dolu olsun."],
  id: ["Selamat Tahun Baru dari Scenera! 🎆", "Terima kasih sudah bersama kami. Semoga 2027-mu penuh cerita hebat."],
  ru: ["С Новым годом от Scenera! 🎆", "Спасибо, что вы с нами. Пусть 2027 будет полон отличных историй."],
  uk: ["З Новим роком від Scenera! 🎆", "Дякуємо, що ви з нами. Нехай 2027 буде сповнений чудових історій."],
  ar: ["سنة جديدة سعيدة من Scenera! 🎆", "شكرًا لوجودك معنا. نتمنى لك عام 2027 مليئًا بالقصص الرائعة."],
  hi: ["Scenera की ओर से नया साल मुबारक! 🎆", "हमारे साथ रहने के लिए धन्यवाद। आपका 2027 शानदार कहानियों से भरा हो।"],
};

function message(lang) {
  const [title, body] = T[lang] || T.en;
  // Served from scenera.online (Vercel CDN, always warm): the first preview from Render, sent while it was
  // restarting, reached the Android app without its picture.
  return { title, body, imageUrl: "https://scenera.online/newyear-2027.jpg", data: { type: "newyear_2027" } };
}

async function claim(userId, kind) {
  const { rowCount } = await getPool().query(
    `insert into push_nudge_log (user_id, kind) select $1::uuid, $2
      where not exists (select 1 from push_nudge_log where user_id = $1::uuid and kind = $2)`,
    [userId, kind]
  );
  return rowCount > 0;
}

let running = false;
async function run(supabase) {
  if (running) return;
  running = true;
  try {
    ensureInitialized();
    const now = Date.now();
    if (now < START) {
      if (await claim(ADMIN, `${KIND}_preview2`)) {
        for (const l of ["el", "en"]) await sendPushToUser(supabase, ADMIN, message(l)).catch(() => {});
        console.log("New Year greeting: preview sent to the developer");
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
      if (!(await claim(p.user_id, KIND))) continue;
      const r = await sendPushToUser(supabase, p.user_id, message(langOf(p.language, p.locale))).catch(() => null);
      if (r && !r.error) sent++;
      await new Promise((res) => setTimeout(res, 40));
    }
    if (rows.length) console.log(`New Year greeting: ${sent}/${rows.length} people`);
  } catch (e) {
    console.error("New Year greeting failed:", e.message);
  } finally {
    running = false;
  }
}

function mountNewYear(app, supabase) {
  const file = path.join(__dirname, "assets", "newyear", "2027.jpg");
  app.get("/newyear/2027.jpg", (req, res) => {
    if (!fs.existsSync(file)) return res.status(404).end();
    res.set("Cache-Control", "public, max-age=86400");
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    res.sendFile(file);
  });
  if (Date.now() < END) {
    setTimeout(() => run(supabase), 120000); // well after start-up
    setInterval(() => run(supabase), 60000).unref();
  }
}

module.exports = { mountNewYear, message };
