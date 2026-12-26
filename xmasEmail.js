// xmasEmail.js
// One-off Christmas email, 25 Dec 2026, to people who get no push notifications (no device token).
//  - Right after deploy the developer gets a preview once (English, Italian, Spanish, Greek).
//  - At 18:00 Athens (16:00 UTC) it sends to the 90 most active people with no push token who have at least one
//    show or movie, in their language, through Resend. 90 and not 100: Resend's free plan allows 100 a day and the
//    sign-up emails from Supabase use the same account.
//  - Each person is written to push_nudge_log (kind "xmas_email_2026") before the send, so a restart never sends twice.
//  - Every email has an unsubscribe link (and the List-Unsubscribe header); it sets user_metadata.email_opt_out.
const crypto = require("crypto");
const { getPool } = require("./db");
const { langOf } = require("./xmasGreeting");

const START = Date.parse("2026-12-25T16:00:00Z");
const END = Date.parse("2026-12-25T19:00:00Z");
const KIND = "xmas_email_2026";
const LIMIT = 90;
const BASE = process.env.BACKEND_PUBLIC_URL || "https://nextup-backend-ccq7.onrender.com";
const SITE = "https://scenera.online";
const ADMIN = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";
const FROM = "Scenera <hello@scenera.online>";
const REPLY_TO = "scenera.support@gmail.com";
const UTM = "utm_source=email&utm_medium=email&utm_campaign=xmas2026";
// Home Alone, Klaus, Elf, The Holiday
const MOVIES = [771, 508965, 10719, 1581];
const TEST = /^(knasiovas(\+[^@]*)?@gmail\.com|kostasnas(\+[^@]*)?@gmail\.com|test@nextup\.app|brati\.arieta@gmail\.com|ariet\.blackeyed@gmail\.com)$/i;

const TMDB_LANG = { en: "en-US", es: "es-ES", pt: "pt-BR", it: "it-IT", fr: "fr-FR", de: "de-DE", pl: "pl-PL", tr: "tr-TR", id: "id-ID", ru: "ru-RU", uk: "uk-UA", ar: "ar-SA", hi: "hi-IN", el: "el-GR" };

// subject, heading, intro, button, tip, footer, unsubscribe word, unsubscribe page: question, button, done
const T = {
  en: ["4 Christmas movies for tonight", "Merry Christmas from Scenera", "Staying in tonight? Here are four favorites to watch with the family.", "Add them to your list", "Tip: turn on notifications in Scenera to know when new episodes of your shows come out.", "You get this because you have a Scenera account.", "Unsubscribe", "Stop emails from Scenera?", "Yes, unsubscribe", "Done. You won't get emails from Scenera anymore."],
  es: ["4 películas navideñas para esta noche", "Feliz Navidad de parte de Scenera", "¿Te quedas en casa esta noche? Aquí tienes cuatro favoritas para ver en familia.", "Añádelas a tu lista", "Consejo: activa las notificaciones en Scenera para saber cuándo salen nuevos episodios de tus series.", "Recibes esto porque tienes una cuenta en Scenera.", "Darse de baja", "¿Dejar de recibir correos de Scenera?", "Sí, darme de baja", "Listo. Ya no recibirás correos de Scenera."],
  pt: ["4 filmes de Natal para hoje à noite", "Feliz Natal do Scenera", "Vai ficar em casa hoje? Aqui vão quatro favoritos para ver com a família.", "Adicione à sua lista", "Dica: ative as notificações no Scenera para saber quando saem novos episódios das suas séries.", "Você recebe isto porque tem uma conta no Scenera.", "Cancelar inscrição", "Parar de receber e-mails do Scenera?", "Sim, cancelar", "Pronto. Você não vai mais receber e-mails do Scenera."],
  it: ["4 film di Natale per stasera", "Buon Natale da Scenera", "Resti a casa stasera? Ecco quattro classici da vedere in famiglia.", "Aggiungili alla tua lista", "Consiglio: attiva le notifiche in Scenera per sapere quando escono nuovi episodi delle tue serie.", "Ricevi questa email perché hai un account Scenera.", "Annulla iscrizione", "Non ricevere più email da Scenera?", "Sì, annulla iscrizione", "Fatto. Non riceverai più email da Scenera."],
  fr: ["4 films de Noël pour ce soir", "Joyeux Noël de la part de Scenera", "Vous restez à la maison ce soir ? Voici quatre classiques à voir en famille.", "Ajoutez-les à votre liste", "Astuce : activez les notifications dans Scenera pour savoir quand sortent les nouveaux épisodes de vos séries.", "Vous recevez cet e-mail car vous avez un compte Scenera.", "Se désabonner", "Ne plus recevoir d'e-mails de Scenera ?", "Oui, me désabonner", "C'est fait. Vous ne recevrez plus d'e-mails de Scenera."],
  de: ["4 Weihnachtsfilme für heute Abend", "Frohe Weihnachten von Scenera", "Bleibst du heute Abend zu Hause? Hier sind vier Lieblingsfilme für die ganze Familie.", "Zu deiner Liste hinzufügen", "Tipp: Aktiviere die Benachrichtigungen in Scenera, um zu wissen, wann neue Folgen deiner Serien erscheinen.", "Du erhältst diese E-Mail, weil du ein Scenera-Konto hast.", "Abmelden", "Keine E-Mails mehr von Scenera?", "Ja, abmelden", "Erledigt. Du bekommst keine E-Mails mehr von Scenera."],
  pl: ["4 świąteczne filmy na dziś wieczór", "Wesołych Świąt od Scenera", "Zostajesz dziś w domu? Oto cztery ulubione filmy do obejrzenia z rodziną.", "Dodaj je do swojej listy", "Wskazówka: włącz powiadomienia w Scenera, aby wiedzieć, kiedy wychodzą nowe odcinki Twoich seriali.", "Otrzymujesz tę wiadomość, ponieważ masz konto w Scenera.", "Wypisz się", "Nie chcesz już e-maili od Scenera?", "Tak, wypisz mnie", "Gotowe. Nie będziesz już dostawać e-maili od Scenera."],
  tr: ["Bu akşam için 4 yılbaşı filmi", "Scenera'dan mutlu yıllar", "Bu akşam evde misin? Aileyle izlemek için dört sevilen film.", "Listene ekle", "İpucu: Dizilerinin yeni bölümleri çıktığında haberdar olmak için Scenera'da bildirimleri aç.", "Bu e-postayı Scenera hesabın olduğu için alıyorsun.", "Abonelikten çık", "Scenera'dan e-posta almayı bırakmak mı istiyorsun?", "Evet, abonelikten çık", "Tamam. Artık Scenera'dan e-posta almayacaksın."],
  id: ["4 film Natal untuk malam ini", "Selamat Natal dari Scenera", "Di rumah saja malam ini? Ini empat film favorit untuk ditonton bersama keluarga.", "Tambahkan ke daftarmu", "Tips: nyalakan notifikasi di Scenera agar tahu saat episode baru serialmu keluar.", "Kamu menerima ini karena punya akun Scenera.", "Berhenti berlangganan", "Berhenti menerima email dari Scenera?", "Ya, berhenti", "Selesai. Kamu tidak akan menerima email dari Scenera lagi."],
  ru: ["4 праздничных фильма на вечер", "С праздниками от Scenera", "Остаётесь дома сегодня? Вот четыре любимых фильма для всей семьи.", "Добавить в список", "Совет: включите уведомления в Scenera, чтобы знать о выходе новых серий ваших сериалов.", "Вы получили это письмо, потому что у вас есть аккаунт Scenera.", "Отписаться", "Больше не получать письма от Scenera?", "Да, отписаться", "Готово. Вы больше не будете получать письма от Scenera."],
  uk: ["4 різдвяні фільми на вечір", "Веселого Різдва від Scenera", "Залишаєтеся вдома сьогодні? Ось чотири улюблені фільми для всієї родини.", "Додати до списку", "Порада: увімкніть сповіщення в Scenera, щоб знати про нові серії ваших серіалів.", "Ви отримали цей лист, бо маєте акаунт Scenera.", "Відписатися", "Більше не отримувати листи від Scenera?", "Так, відписатися", "Готово. Ви більше не отримуватимете листи від Scenera."],
  ar: ["4 أفلام للعطلة لهذه الليلة", "عطلة سعيدة من Scenera", "هل ستبقى في المنزل الليلة؟ إليك أربعة أفلام محبوبة لمشاهدتها مع العائلة.", "أضفها إلى قائمتك", "نصيحة: فعّل الإشعارات في Scenera لتعرف متى تصدر حلقات جديدة من مسلسلاتك.", "تصلك هذه الرسالة لأن لديك حسابًا في Scenera.", "إلغاء الاشتراك", "إيقاف رسائل Scenera؟", "نعم، ألغِ الاشتراك", "تم. لن تصلك رسائل من Scenera بعد الآن."],
  hi: ["आज रात के लिए 4 क्रिसमस फ़िल्में", "Scenera की ओर से क्रिसमस की शुभकामनाएँ", "आज रात घर पर हैं? परिवार के साथ देखने के लिए ये चार पसंदीदा फ़िल्में।", "अपनी सूची में जोड़ें", "सुझाव: Scenera में सूचनाएँ चालू करें ताकि आपके शो के नए एपिसोड आते ही पता चले।", "आपको यह ईमेल इसलिए मिला क्योंकि आपका Scenera खाता है।", "सदस्यता छोड़ें", "Scenera से ईमेल बंद करें?", "हाँ, सदस्यता छोड़ें", "हो गया। अब आपको Scenera से ईमेल नहीं मिलेंगे।"],
  el: ["4 χριστουγεννιάτικες ταινίες για απόψε", "Καλά Χριστούγεννα από το Scenera", "Μένεις μέσα απόψε; Ορίστε τέσσερις αγαπημένες να δεις με την οικογένεια.", "Πρόσθεσέ τες στη λίστα σου", "Συμβουλή: άνοιξε τις ειδοποιήσεις στο Scenera για να ξέρεις πότε βγαίνουν νέα επεισόδια από τις σειρές σου.", "Λαμβάνεις αυτό το email επειδή έχεις λογαριασμό στο Scenera.", "Διαγραφή", "Να σταματήσουν τα email από το Scenera;", "Ναι, διαγραφή", "Έγινε. Δεν θα λαμβάνεις πια email από το Scenera."],
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function unsubToken(userId) {
  const secret = process.env.EMAIL_UNSUB_SECRET || process.env.CRON_SECRET || "scenera";
  return crypto.createHmac("sha256", secret).update(String(userId)).digest("hex").slice(0, 32);
}
const unsubUrl = (userId, lang) => `${BASE}/email/unsubscribe?u=${userId}&t=${unsubToken(userId)}&l=${lang}`;

const movieCache = new Map();
async function moviesFor(lang) {
  if (movieCache.has(lang)) return movieCache.get(lang);
  const tl = TMDB_LANG[lang] || "en-US";
  const list = [];
  for (const id of MOVIES) {
    try {
      const r = await fetch(`https://api.themoviedb.org/3/movie/${id}?api_key=${process.env.TMDB_API_KEY}&language=${tl}`);
      const v = await r.json();
      let poster = v.poster_path;
      if (!poster) {
        const r2 = await fetch(`https://api.themoviedb.org/3/movie/${id}?api_key=${process.env.TMDB_API_KEY}&language=en-US`);
        poster = (await r2.json()).poster_path;
      }
      list.push({ id, title: v.title || v.original_title, year: String(v.release_date || "").slice(0, 4), poster: poster ? `https://image.tmdb.org/t/p/w342${poster}` : null });
    } catch (e) {
      console.error("Christmas email: TMDB", id, e.message);
    }
  }
  movieCache.set(lang, list);
  return list;
}

function cell(m) {
  const link = `${SITE}/t/movie/${m.id}?${UTM}`;
  return `<td width="50%" valign="top" style="padding:8px">
    <a href="${link}" style="text-decoration:none;color:#1a1a1a">
      ${m.poster ? `<img src="${m.poster}" width="230" alt="${esc(m.title)}" style="display:block;width:100%;max-width:230px;height:auto;border-radius:8px;border:0">` : ""}
      <div style="font-size:15px;font-weight:bold;margin-top:8px">${esc(m.title)}</div>
      <div style="font-size:13px;color:#6b6b6b">${esc(m.year)}</div>
    </a></td>`;
}

async function buildEmail(lang, userId) {
  const t = T[lang] || T.en;
  const ms = await moviesFor(lang);
  const rows = [];
  for (let i = 0; i < ms.length; i += 2) rows.push(`<tr>${cell(ms[i])}${ms[i + 1] ? cell(ms[i + 1]) : "<td></td>"}</tr>`);
  const dir = lang === "ar" ? "rtl" : "ltr";
  const unsub = unsubUrl(userId, lang);
  const html = `<!doctype html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(t[0])}</title></head>
<body style="margin:0;padding:0;background:#f2f1ee;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f1ee"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td><img src="${BASE}/xmas/${lang}.jpg" width="520" alt="${esc(t[1])}" style="display:block;width:100%;height:auto;border:0"></td></tr>
<tr><td style="padding:20px 20px 4px">
  <h1 style="margin:0 0 8px;font-size:22px">${esc(t[1])}</h1>
  <p style="margin:0;font-size:16px;line-height:1.5">${esc(t[2])}</p>
</td></tr>
<tr><td style="padding:8px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.join("")}</table></td></tr>
<tr><td align="center" style="padding:8px 20px 16px">
  <a href="${SITE}/app?${UTM}" style="display:inline-block;background:#D8344B;color:#ffffff;text-decoration:none;font-size:16px;font-weight:bold;padding:14px 28px;border-radius:8px">${esc(t[3])}</a>
</td></tr>
<tr><td style="padding:0 20px 20px"><p style="margin:0;font-size:14px;line-height:1.5;color:#4a4a4a">${esc(t[4])}</p></td></tr>
<tr><td style="padding:14px 20px;border-top:1px solid #eeeeee;font-size:12px;color:#8a8a8a">${esc(t[5])} <a href="${unsub}" style="color:#8a8a8a;text-decoration:underline">${esc(t[6])}</a></td></tr>
</table></td></tr></table></body></html>`;
  const text = `${t[1]}\n\n${t[2]}\n\n${ms.map((m) => `- ${m.title} (${m.year}): ${SITE}/t/movie/${m.id}`).join("\n")}\n\n${t[3]}: ${SITE}/app\n\n${t[4]}\n\n${t[5]} ${t[6]}: ${unsub}`;
  return { subject: t[0], html, text, unsub };
}

async function sendEmail(to, userId, lang) {
  if (!process.env.RESEND_API_KEY) throw new Error("RESEND_API_KEY is not set");
  const e = await buildEmail(lang, userId);
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM, to: [to], reply_to: REPLY_TO, subject: e.subject, html: e.html, text: e.text,
      headers: { "List-Unsubscribe": `<${e.unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      tags: [{ name: "campaign", value: "xmas2026" }, { name: "lang", value: lang }],
    }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Resend ${r.status}: ${body?.message || "error"}`);
  return body.id;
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
async function runXmasEmail() {
  if (running || !process.env.RESEND_API_KEY) return;
  running = true;
  const pool = getPool();
  try {
    const now = Date.now();
    if (now < START) {
      if (await claim(ADMIN, `${KIND}_preview2`)) {
        const { rows } = await pool.query(`select email from auth.users where id = $1::uuid`, [ADMIN]);
        for (const l of ["en", "it", "es", "el"]) {
          await sendEmail(rows[0].email, ADMIN, l).catch((e) => console.error("Christmas email preview:", e.message));
          await new Promise((res) => setTimeout(res, 700));
        }
        console.log("Christmas email: preview sent to the developer");
      }
      return;
    }
    if (now > END) return;
    const { rows: [{ n: done }] } = await pool.query(`select count(*)::int as n from push_nudge_log where kind = $1`, [KIND]);
    const room = LIMIT - done;
    if (room <= 0) return;
    const { rows } = await pool.query(
      `select u.id::text as user_id, u.email, u.raw_user_meta_data->>'language' as language,
              u.raw_user_meta_data->'acquisition'->>'locale' as locale
         from auth.users u
        where u.email is not null and u.email_confirmed_at is not null
          and u.id <> $2::uuid
          and coalesce(u.raw_user_meta_data->>'email_opt_out', '') <> 'true'
          and not exists (select 1 from push_tokens t where t.user_id::text = u.id::text)
          and (exists (select 1 from user_watchlist w where w.user_id::text = u.id::text)
               or exists (select 1 from user_movie_watchlist m where m.user_id::text = u.id::text))
          and not exists (select 1 from push_nudge_log l where l.user_id = u.id and l.kind = $1)
        order by greatest(u.last_sign_in_at,
                          (select max(watched_at) from watched_episodes e where e.user_id::text = u.id::text),
                          (select max(updated_at) from user_movie_watchlist m where m.user_id::text = u.id::text)) desc nulls last
        limit 300`,
      [KIND, ADMIN]
    );
    const people = rows.filter((p) => !TEST.test(p.email)).slice(0, room);
    let sent = 0;
    for (const p of people) {
      if (!(await claim(p.user_id, KIND))) continue;
      try {
        await sendEmail(p.email, p.user_id, langOf(p.language, p.locale));
        sent++;
      } catch (e) {
        console.error("Christmas email failed:", e.message);
        if (/429|daily|quota/i.test(e.message)) break;
      }
      await new Promise((res) => setTimeout(res, 700)); // Resend allows a few requests a second
    }
    if (people.length) console.log(`Christmas email: ${sent}/${people.length} people`);
  } catch (e) {
    console.error("Christmas email run failed:", e.message);
  } finally {
    running = false;
  }
}

function page(lang, inner) {
  const dir = lang === "ar" ? "rtl" : "ltr";
  return `<!doctype html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Scenera</title></head>
<body style="margin:0;font-family:Arial,Helvetica,sans-serif;background:#f2f1ee;color:#1a1a1a"><div style="max-width:420px;margin:60px auto;padding:24px;background:#fff;border-radius:12px;text-align:center">
<div style="font-size:20px;font-weight:bold;margin-bottom:16px">Scenera</div>${inner}</div></body></html>`;
}

async function optOut(userId) {
  await getPool().query(
    `update auth.users set raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || '{"email_opt_out": true}'::jsonb where id = $1::uuid`,
    [userId]
  );
}

function mountXmasEmail(app) {
  const valid = (u, t) => /^[0-9a-f-]{36}$/i.test(String(u || "")) && String(t || "") === unsubToken(u);
  // The link shows a confirm button (mail scanners that open links must not unsubscribe anyone).
  app.get("/email/unsubscribe", (req, res) => {
    const { u, t } = req.query;
    const lang = T[req.query.l] ? req.query.l : "en";
    const tt = T[lang];
    res.set("Cache-Control", "no-store");
    if (!valid(u, t)) return res.status(400).type("html").send(page(lang, "<p>Invalid link.</p>"));
    res.type("html").send(page(lang, `<p style="font-size:16px">${esc(tt[7])}</p>
<form method="post" action="/email/unsubscribe?u=${esc(u)}&t=${esc(t)}&l=${lang}"><button style="font-size:16px;padding:12px 24px;border:0;border-radius:8px;background:#1a1a1a;color:#fff;cursor:pointer">${esc(tt[8])}</button></form>`));
  });
  // One-click unsubscribe (Gmail's button sends this POST) and the form above.
  app.post("/email/unsubscribe", async (req, res) => {
    const { u, t } = req.query;
    const lang = T[req.query.l] ? req.query.l : "en";
    if (!valid(u, t)) return res.status(400).type("html").send(page(lang, "<p>Invalid link.</p>"));
    try {
      await optOut(u);
    } catch (e) {
      console.error("Unsubscribe failed:", e.message);
      return res.status(500).type("html").send(page(lang, "<p>Something went wrong. Please try again.</p>"));
    }
    res.type("html").send(page(lang, `<p style="font-size:16px">${esc(T[lang][9])}</p>`));
  });
  if (Date.now() < END) {
    setTimeout(runXmasEmail, 30000);
    setInterval(runXmasEmail, 60000).unref();
  }
}

module.exports = { mountXmasEmail, runXmasEmail, buildEmail, unsubToken, unsubUrl, claim, T, esc, TEST };
