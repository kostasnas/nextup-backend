// importFailures.js
// When an import upload is rejected or breaks (any 4xx/5xx answer from POST /import/<source>), nobody heard about it:
// the import alert only ran after a file had been read. Now, on every failed upload:
//  - the developer gets a push (app only) with the source, the reason and the file names inside the zip,
//  - the failure is kept in import_failures (file names only, never the contents),
//  - the person sees, in their language, that we know about the problem and will tell them when it's fixed,
//    and gets the same line in their notifications.
// When the cause is fixed, /admin/import-fixed?source=trakt (shared secret) tells everyone whose upload from that
// source failed and who hasn't been told yet, in their language (notification + push), and marks them as told.
const AdmZip = require("adm-zip");
const { getPool } = require("./db");
const { langOf } = require("./xmasGreeting");

const ADMIN = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";
const COOLDOWN_MS = 10 * 60 * 1000;
const lastAlert = new Map();

const SOURCE = {
  "tvtime-zip": "TV Time", "scenera-zip": "Scenera", "scenera-extras": "Scenera", "movie-paradise-zip": "Movie Paradise",
  "simkl-zip": "Simkl", "sofatime-zip": "Sofa Time", "trakt-zip": "Trakt", "letterboxd-zip": "Letterboxd", "imdb-csv": "IMDb",
  tvtime: "TV Time", bingers: "Bingers", "bingers-csv": "Bingers",
};

// [answer shown in the import screen, notification title, notification body, fixed title, fixed body] — {s} = source
const T = {
  en: ["Something went wrong with your {s} file. We've been notified and are fixing it — you'll get a notification as soon as you can try again.", "We're fixing your {s} import", "Your file couldn't be read. We already know about it and will let you know as soon as it works.", "Your {s} import works now", "We fixed it. Tap here to try again."],
  es: ["Algo salió mal con tu archivo de {s}. Ya nos han avisado y lo estamos arreglando: te enviaremos una notificación en cuanto puedas intentarlo de nuevo.", "Estamos arreglando tu importación de {s}", "No pudimos leer tu archivo. Ya lo sabemos y te avisaremos en cuanto funcione.", "La importación de {s} ya funciona", "Lo hemos arreglado. Toca aquí para intentarlo de nuevo."],
  pt: ["Algo deu errado com seu arquivo do {s}. Já fomos avisados e estamos corrigindo — você vai receber uma notificação assim que puder tentar de novo.", "Estamos corrigindo sua importação do {s}", "Não conseguimos ler seu arquivo. Já sabemos disso e avisaremos assim que funcionar.", "A importação do {s} já funciona", "Corrigimos. Toque aqui para tentar de novo."],
  it: ["Qualcosa è andato storto con il tuo file di {s}. Siamo già stati avvisati e lo stiamo sistemando: riceverai una notifica appena potrai riprovare.", "Stiamo sistemando la tua importazione da {s}", "Non siamo riusciti a leggere il tuo file. Lo sappiamo già e ti avviseremo appena funziona.", "L'importazione da {s} ora funziona", "L'abbiamo sistemata. Tocca qui per riprovare."],
  fr: ["Un problème est survenu avec votre fichier {s}. Nous avons été prévenus et nous le corrigeons : vous recevrez une notification dès que vous pourrez réessayer.", "Nous corrigeons votre import {s}", "Votre fichier n'a pas pu être lu. Nous sommes au courant et vous préviendrons dès que ça fonctionne.", "L'import {s} fonctionne maintenant", "C'est corrigé. Touchez ici pour réessayer."],
  de: ["Mit deiner {s}-Datei ist etwas schiefgelaufen. Wir wurden benachrichtigt und beheben es – du bekommst eine Benachrichtigung, sobald du es erneut versuchen kannst.", "Wir beheben deinen {s}-Import", "Deine Datei konnte nicht gelesen werden. Wir wissen Bescheid und melden uns, sobald es funktioniert.", "Dein {s}-Import funktioniert jetzt", "Behoben. Tippe hier, um es erneut zu versuchen."],
  pl: ["Coś poszło nie tak z Twoim plikiem z {s}. Już o tym wiemy i to naprawiamy — dostaniesz powiadomienie, gdy będzie można spróbować ponownie.", "Naprawiamy Twój import z {s}", "Nie udało się odczytać pliku. Już o tym wiemy i damy znać, gdy zadziała.", "Import z {s} już działa", "Naprawione. Stuknij tutaj, aby spróbować ponownie."],
  tr: ["{s} dosyanda bir sorun oluştu. Haberimiz var ve düzeltiyoruz; tekrar deneyebileceğin anda bildirim alacaksın.", "{s} içe aktarımını düzeltiyoruz", "Dosyan okunamadı. Durumdan haberimiz var, çalıştığında sana haber vereceğiz.", "{s} içe aktarımı artık çalışıyor", "Düzelttik. Tekrar denemek için dokun."],
  id: ["Ada masalah dengan file {s} kamu. Kami sudah diberi tahu dan sedang memperbaikinya — kamu akan mendapat notifikasi begitu bisa mencoba lagi.", "Kami sedang memperbaiki impor {s} kamu", "File kamu tidak bisa dibaca. Kami sudah tahu dan akan memberi kabar begitu berhasil.", "Impor {s} sekarang berfungsi", "Sudah kami perbaiki. Ketuk di sini untuk mencoba lagi."],
  ru: ["С вашим файлом из {s} что-то пошло не так. Мы уже знаем и исправляем — вы получите уведомление, как только можно будет попробовать снова.", "Исправляем ваш импорт из {s}", "Не удалось прочитать файл. Мы уже знаем об этом и сообщим, как только всё заработает.", "Импорт из {s} теперь работает", "Исправлено. Нажмите, чтобы попробовать снова."],
  uk: ["З вашим файлом із {s} щось пішло не так. Ми вже знаємо і виправляємо — ви отримаєте сповіщення, щойно можна буде спробувати знову.", "Виправляємо ваш імпорт із {s}", "Не вдалося прочитати файл. Ми вже знаємо про це і повідомимо, щойно все запрацює.", "Імпорт із {s} тепер працює", "Виправлено. Натисніть, щоб спробувати знову."],
  ar: ["حدثت مشكلة في ملف {s} الخاص بك. تم إبلاغنا ونعمل على إصلاحها، وسيصلك إشعار فور إمكانية المحاولة مجددًا.", "نعمل على إصلاح استيراد {s}", "تعذّرت قراءة ملفك. نحن على علم بذلك وسنخبرك فور أن يعمل.", "استيراد {s} يعمل الآن", "أصلحناه. اضغط هنا للمحاولة مجددًا."],
  hi: ["आपकी {s} फ़ाइल में कुछ गड़बड़ हुई। हमें सूचना मिल गई है और हम इसे ठीक कर रहे हैं — दोबारा कोशिश करने लायक होते ही आपको सूचना मिलेगी।", "हम आपका {s} इम्पोर्ट ठीक कर रहे हैं", "आपकी फ़ाइल पढ़ी नहीं जा सकी। हमें पता है और ठीक होते ही बताएँगे।", "आपका {s} इम्पोर्ट अब काम करता है", "ठीक हो गया। दोबारा कोशिश करने के लिए यहाँ टैप करें।"],
  el: ["Κάτι πήγε στραβά με το αρχείο σου από το {s}. Έχουμε ήδη ειδοποιηθεί και το διορθώνουμε — θα λάβεις ειδοποίηση μόλις μπορείς να ξαναδοκιμάσεις.", "Διορθώνουμε την εισαγωγή σου από το {s}", "Δεν μπορέσαμε να διαβάσουμε το αρχείο σου. Το ξέρουμε ήδη και θα σε ειδοποιήσουμε μόλις δουλέψει.", "Η εισαγωγή από το {s} δουλεύει πλέον", "Το διορθώσαμε. Πάτα εδώ για να ξαναδοκιμάσεις."],
};
const say = (lang, i, s) => (T[lang] || T.en)[i].replace("{s}", s);

function fileNames(req) {
  const f = req.file;
  if (!f?.buffer) {
    // Multi-file uploads (TV Time CSVs, Bingers): their names and header rows.
    const all = Array.isArray(req.files) ? req.files : Object.values(req.files || {}).flat();
    if (!all.length) return { names: [], note: "no file" };
    return { names: all.map((x) => `${x.fieldname}: ${x.originalname}`).slice(0, 20), headers: all.slice(0, 6).map((x) => String(x.buffer?.slice(0, 200).toString("utf8") || "").split(/\r?\n/)[0]) };
  }
  try {
    if (/\.zip$/i.test(f.originalname || "") || f.buffer.slice(0, 2).toString() === "PK") {
      const names = new AdmZip(f.buffer).getEntries().filter((e) => !e.isDirectory).map((e) => e.entryName);
      return { names: names.slice(0, 80), count: names.length, size: f.size, original: f.originalname };
    }
    // CSV: its name and header row (column names only).
    const header = f.buffer.slice(0, 400).toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/)[0];
    return { names: [f.originalname], header, size: f.size };
  } catch (e) {
    return { names: [f.originalname], note: `unreadable: ${e.message}`, size: f.size };
  }
}

async function record(supabase, sendPushToUser, req, slug, status, reason) {
  const userId = req.userId;
  const source = SOURCE[slug] || slug;
  const info = fileNames(req);
  const lang = req._importLang;
  await getPool().query(
    `insert into import_failures (user_id, source, status, reason, files, lang) values ($1::uuid, $2, $3, $4, $5::jsonb, $6)`,
    [userId, source, status, String(reason || "").slice(0, 500), JSON.stringify(info), lang]
  ).catch((e) => console.error("import_failures insert failed (table created?):", e.message));
  if (userId === ADMIN) return; // own tests: logged, no alerts
  await supabase.from("notifications").insert({
    user_id: userId, type: "import_problem", title: say(lang, 1, source), body: say(lang, 2, source), data: { source },
  }).then(({ error }) => error && console.error("Import problem notification failed:", error.message));
  const key = `${userId}:${source}`;
  if (Date.now() - (lastAlert.get(key) || 0) < COOLDOWN_MS) return;
  lastAlert.set(key, Date.now());
  const files = info.header ? `header: ${info.header}` : `${info.count ?? info.names.length} files: ${info.names.slice(0, 6).join(", ")}`;
  await Promise.resolve(sendPushToUser(supabase, ADMIN, {
    title: `Import FAILED · ${source}`,
    body: `${status} · ${lang} · user ${String(userId).slice(0, 8)} · ${String(reason || "").slice(0, 90)} · ${files}`.slice(0, 240),
    appOnly: true,
  })).catch((e) => console.error("Import failure push failed:", e.message));
}

// Express middleware for POST /import/<source>: watches the answer and steps in when it is an error.
function watchImportFailures(supabase, sendPushToUser) {
  return (req, res, next) => {
    const m = req.method === "POST" && /^\/import\/([a-z-]+)$/.exec(req.path);
    if (!m || !SOURCE[m[1]]) return next();
    const slug = m[1];
    req._importLang = langOf(null, String(req.headers["accept-language"] || "").split(",")[0]);
    const json = res.json.bind(res);
    res.json = (body) => {
      const status = res.statusCode;
      // 401: not signed in; 409: an import is already running (the screen explains that itself).
      if (status >= 400 && status !== 401 && status !== 409 && req.userId) {
        const reason = body?.error || `HTTP ${status}`;
        record(supabase, sendPushToUser, req, slug, status, reason).catch((e) => console.error("Import failure record failed:", e.message));
        return json({ ...body, error: say(req._importLang, 0, SOURCE[slug]), detail: reason });
      }
      return json(body);
    };
    next();
  };
}

// The cause is fixed: tell everyone whose upload from this source failed and who hasn't been told yet.
async function notifyFixed(supabase, sendPushToUser, source) {
  const { rows } = await getPool().query(
    `select distinct on (user_id) id, user_id::text as user_id, lang from import_failures
      where lower(source) = lower($1) and notified_at is null order by user_id, created_at desc`,
    [source]
  );
  let told = 0;
  for (const r of rows) {
    const name = Object.values(SOURCE).find((s) => s.toLowerCase() === String(source).toLowerCase()) || source;
    const title = say(r.lang, 3, name);
    const body = say(r.lang, 4, name);
    const { error } = await supabase.from("notifications").insert({ user_id: r.user_id, type: "import_review", title, body, data: {} });
    if (error) { console.error("Import fixed notification failed:", error.message); continue; }
    await Promise.resolve(sendPushToUser(supabase, r.user_id, { title, body })).catch(() => {});
    await getPool().query(`update import_failures set notified_at = now() where user_id = $1::uuid and lower(source) = lower($2) and notified_at is null`, [r.user_id, source]);
    told++;
  }
  return { source, told };
}

function mountImportFixed(app, supabase, sendPushToUser) {
  app.get("/admin/import-fixed", async (req, res) => {
    if (!process.env.CRON_SECRET || (req.headers["x-cron-secret"] || req.query.secret) !== process.env.CRON_SECRET) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    if (!req.query.source) return res.status(400).json({ error: "source is required, e.g. ?source=Trakt" });
    try {
      res.json(await notifyFixed(supabase, sendPushToUser, String(req.query.source)));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

module.exports = { watchImportFailures, mountImportFixed, notifyFixed };
