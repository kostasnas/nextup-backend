// yearEmail.js
// "Your 2026 on Scenera", sent at 19:00 Athens (17:00 UTC) on 30 and 31 Dec 2026.
//  - Email (Resend), up to 90 a day (the free plan allows 100 and Supabase sign-up emails use the same account),
//    to people with no push token who have a 2026 Rewind (10+ dated episodes this year), most active first.
//    Each person gets it once (push_nudge_log kind "year_email_2026"); day 2 continues the list.
//  - Push on 30 Dec to everyone with a push token who has a Rewind (kind "year_push_2026"). The tap opens the
//    app, where the "Your 2026 is ready" banner on the home screen opens the Rewind (REWIND_OPEN is on).
//  - Numbers come from buildRewind, the same as the in-app Rewind: hours, episodes, movies, top 5, busiest
//    weekday and month. Unsubscribe link and page are the ones from xmasEmail.js.
//  - Right after deploy the developer gets a preview (Greek and English) with his own numbers, and a push.
const { getPool, getStatsRows } = require("./db");
const { buildRewind } = require("./statsOverview");
const { langOf } = require("./xmasGreeting");
const { unsubUrl, claim, T: XT, esc, TEST } = require("./xmasEmail");
const { ensureInitialized } = require("./pushNotifications");

const YEAR = 2026;
const WINDOWS = [
  [Date.parse("2026-12-30T17:00:00Z"), Date.parse("2026-12-30T20:00:00Z")],
  [Date.parse("2026-12-31T17:00:00Z"), Date.parse("2026-12-31T20:00:00Z")],
];
const PUSH_WINDOW = WINDOWS[0];
const KIND = "year_email_2026";
const PUSH_KIND = "year_push_2026";
const PER_DAY = 90;
const SITE = "https://scenera.online";
const PLAY = "https://play.google.com/store/apps/details?id=com.scenera.app&referrer=utm_source%3Demail%26utm_medium%3Dyear_2026";
const ADMIN = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";
const FROM = "Scenera <hello@scenera.online>";
const REPLY_TO = "scenera.support@gmail.com";
const UTM = "utm_source=email&utm_medium=email&utm_campaign=year_2026";

// subject(h), heading, hours, episodes, movies, top 5, most active day, busiest month, button, web link
const W = {
  en: [(h) => `Your 2026 on Scenera: ${h} hours 🎬`, "Your year in series and movies", "hours", "episodes", "movies", "Your top 5 series", "Most active day", "Busiest month", "See your full 2026 Rewind", "or continue on the web"],
  el: [(h) => `Η χρονιά σου στο Scenera: ${h} ώρες 🎬`, "Η χρονιά σου σε σειρές και ταινίες", "ώρες", "επεισόδια", "ταινίες", "Οι 5 σειρές σου", "Πιο ενεργή μέρα", "Πιο γεμάτος μήνας", "Δες όλο το 2026 Rewind", "ή συνέχισε στο web"],
  es: [(h) => `Tu 2026 en Scenera: ${h} horas 🎬`, "Tu año en series y películas", "horas", "episodios", "películas", "Tus 5 series", "Día más activo", "Mes más intenso", "Ver tu 2026 Rewind completo", "o continúa en la web"],
  pt: [(h) => `Seu 2026 no Scenera: ${h} horas 🎬`, "Seu ano em séries e filmes", "horas", "episódios", "filmes", "Suas 5 séries", "Dia mais ativo", "Mês mais intenso", "Veja seu 2026 Rewind completo", "ou continue na web"],
  it: [(h) => `Il tuo 2026 su Scenera: ${h} ore 🎬`, "Il tuo anno in serie e film", "ore", "episodi", "film", "Le tue 5 serie", "Giorno più attivo", "Mese più intenso", "Guarda il tuo 2026 Rewind", "oppure continua sul web"],
  fr: [(h) => `Votre 2026 sur Scenera : ${h} heures 🎬`, "Votre année en séries et films", "heures", "épisodes", "films", "Vos 5 séries", "Jour le plus actif", "Mois le plus chargé", "Voir tout votre 2026 Rewind", "ou continuez sur le web"],
  de: [(h) => `Dein 2026 auf Scenera: ${h} Stunden 🎬`, "Dein Jahr in Serien und Filmen", "Stunden", "Folgen", "Filme", "Deine Top-5-Serien", "Aktivster Tag", "Vollster Monat", "Dein ganzes 2026 Rewind ansehen", "oder im Web weitermachen"],
  pl: [(h) => `Twój 2026 w Scenera: ${h} godz. 🎬`, "Twój rok w serialach i filmach", "godz.", "odcinki", "filmy", "Twoje 5 seriali", "Najaktywniejszy dzień", "Najbardziej pracowity miesiąc", "Zobacz cały 2026 Rewind", "lub kontynuuj w przeglądarce"],
  tr: [(h) => `Scenera'da 2026'n: ${h} saat 🎬`, "Dizi ve filmlerle yılın", "saat", "bölüm", "film", "En iyi 5 dizin", "En aktif gün", "En yoğun ay", "2026 Rewind'ının tamamını gör", "ya da web'de devam et"],
  id: [(h) => `2026-mu di Scenera: ${h} jam 🎬`, "Tahunmu dalam serial dan film", "jam", "episode", "film", "5 serial teratasmu", "Hari paling aktif", "Bulan tersibuk", "Lihat 2026 Rewind lengkapmu", "atau lanjutkan di web"],
  ru: [(h) => `Ваш 2026 в Scenera: ${h} ч 🎬`, "Ваш год в сериалах и фильмах", "часов", "серий", "фильмов", "Ваши топ-5 сериалов", "Самый активный день", "Самый насыщенный месяц", "Смотреть весь 2026 Rewind", "или продолжить в браузере"],
  uk: [(h) => `Ваш 2026 у Scenera: ${h} год 🎬`, "Ваш рік у серіалах і фільмах", "годин", "серій", "фільмів", "Ваші топ-5 серіалів", "Найактивніший день", "Найнасиченіший місяць", "Переглянути весь 2026 Rewind", "або продовжити в браузері"],
  ar: [(h) => `عامك 2026 على Scenera: ${h} ساعة 🎬`, "عامك في المسلسلات والأفلام", "ساعة", "حلقة", "فيلم", "أفضل 5 مسلسلات لك", "أكثر يوم نشاطًا", "أكثر شهر انشغالًا", "شاهد 2026 Rewind كاملًا", "أو تابع على الويب"],
  hi: [(h) => `Scenera पर आपका 2026: ${h} घंटे 🎬`, "सीरीज़ और फ़िल्मों में आपका साल", "घंटे", "एपिसोड", "फ़िल्में", "आपकी टॉप 5 सीरीज़", "सबसे सक्रिय दिन", "सबसे व्यस्त महीना", "अपना पूरा 2026 Rewind देखें", "या वेब पर जारी रखें"],
};
// Push: title, body
const P = {
  en: ["Your 2026 on Scenera is ready 🎬", "Your hours, your top series and more. Open the app to see it."],
  el: ["Η χρονιά σου στο Scenera είναι έτοιμη 🎬", "Οι ώρες σου, οι σειρές σου και πολλά ακόμα. Άνοιξε την εφαρμογή να τη δεις."],
  es: ["Tu 2026 en Scenera está listo 🎬", "Tus horas, tus series favoritas y más. Abre la app para verlo."],
  pt: ["Seu 2026 no Scenera está pronto 🎬", "Suas horas, suas séries favoritas e mais. Abra o app para ver."],
  it: ["Il tuo 2026 su Scenera è pronto 🎬", "Le tue ore, le tue serie preferite e altro. Apri l'app per vederlo."],
  fr: ["Votre 2026 sur Scenera est prêt 🎬", "Vos heures, vos séries préférées et plus. Ouvrez l'app pour le voir."],
  de: ["Dein 2026 auf Scenera ist fertig 🎬", "Deine Stunden, deine Top-Serien und mehr. Öffne die App und sieh es dir an."],
  pl: ["Twój 2026 w Scenera jest gotowy 🎬", "Twoje godziny, ulubione seriale i więcej. Otwórz aplikację, żeby zobaczyć."],
  tr: ["Scenera'da 2026'n hazır 🎬", "Saatlerin, en sevdiğin diziler ve fazlası. Görmek için uygulamayı aç."],
  id: ["2026-mu di Scenera sudah siap 🎬", "Jam tontonmu, serial favoritmu, dan lainnya. Buka aplikasinya untuk melihat."],
  ru: ["Ваш 2026 в Scenera готов 🎬", "Ваши часы, любимые сериалы и не только. Откройте приложение, чтобы посмотреть."],
  uk: ["Ваш 2026 у Scenera готовий 🎬", "Ваші години, улюблені серіали та більше. Відкрийте застосунок, щоб подивитися."],
  ar: ["عامك 2026 على Scenera جاهز 🎬", "ساعاتك ومسلسلاتك المفضلة والمزيد. افتح التطبيق لتراه."],
  hi: ["Scenera पर आपका 2026 तैयार है 🎬", "आपके घंटे, पसंदीदा सीरीज़ और बहुत कुछ। देखने के लिए ऐप खोलें।"],
};
const WEEKDAY_INDEX = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };
function dayName(lang, en) {
  const i = WEEKDAY_INDEX[en];
  if (i === undefined) return null;
  try { return new Intl.DateTimeFormat(lang, { weekday: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 0, 4 + i))); } catch { return en; }
}
const EL_MONTHS = ["Ιανουάριος", "Φεβρουάριος", "Μάρτιος", "Απρίλιος", "Μάιος", "Ιούνιος", "Ιούλιος", "Αύγουστος", "Σεπτέμβριος", "Οκτώβριος", "Νοέμβριος", "Δεκέμβριος"];
function monthName(lang, ym) {
  if (!ym) return null;
  const [y, m] = ym.split("-").map(Number);
  if (lang === "el") return EL_MONTHS[m - 1] || ym; // Intl gives the genitive ("Οκτωβρίου") in Greek
  try { return new Intl.DateTimeFormat(lang, { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, 15))); } catch { return ym; }
}
const cap = (s) => (s ? s.charAt(0).toLocaleUpperCase() + s.slice(1) : s);
const num = (lang, n) => { try { return new Intl.NumberFormat(lang).format(n); } catch { return String(n); } };

async function rewindOf(userId) {
  const r = buildRewind(await getStatsRows(userId), YEAR, "UTC");
  return r && r.eligible && r.top5 && r.top5.length ? r : null;
}

function buildEmail(lang, userId, r) {
  const w = W[lang] || W.en;
  const xt = XT[lang] || XT.en;
  const hours = Math.round((r.totalMinutes || 0) / 60);
  const dir = lang === "ar" ? "rtl" : "ltr";
  const unsub = unsubUrl(userId, lang);
  const day = cap(dayName(lang, r.weekdays?.most));
  const month = cap(monthName(lang, r.busiestMonth));
  const stat = (n, label) => `<td width="33%" align="center" style="padding:4px"><div style="background:#1f262d;border-radius:10px;padding:12px 4px"><div style="font-size:24px;font-weight:bold;color:#ffffff">${num(lang, n)}</div><div style="font-size:12px;color:#9aa5b1">${esc(label)}</div></div></td>`;
  const poster = (s, i) => `<td width="20%" valign="top" style="padding:0 3px"><a href="${PLAY}" style="text-decoration:none">${s.posterPath
    ? `<img src="https://image.tmdb.org/t/p/w154${s.posterPath}" width="96" alt="${esc(s.title)}" style="display:block;width:100%;max-width:96px;height:auto;border-radius:6px;border:0">`
    : `<div style="width:100%;height:120px;border-radius:6px;background:#ddd"></div>`}</a><div style="font-size:11px;color:#555;margin-top:4px;line-height:1.3">${i + 1}. ${esc(s.title)}</div></td>`;
  const facts = [day ? `${esc(w[6])}: <b>${esc(day)}</b>` : "", month ? `${esc(w[7])}: <b>${esc(month)}</b>` : ""].filter(Boolean).join(" · ");
  const html = `<!doctype html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(w[1])}</title></head>
<body style="margin:0;padding:0;background:#f2f1ee;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f1ee"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#14181C;padding:24px 18px 18px">
  <div style="font-size:12px;letter-spacing:1.5px;color:#E8A33D;font-weight:bold">SCENERA · ${YEAR}</div>
  <h1 style="margin:6px 0 14px;font-size:24px;line-height:1.25;color:#ffffff">${esc(w[1])}</h1>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${stat(hours, w[2])}${stat(r.episodes || 0, w[3])}${stat(r.movies || 0, w[4])}</tr></table>
</td></tr>
<tr><td style="padding:18px 15px 4px">
  <div style="font-size:16px;font-weight:bold;margin:0 3px 10px">${esc(w[5])}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${r.top5.slice(0, 5).map(poster).join("")}</tr></table>
  ${facts ? `<div style="font-size:14px;color:#444;margin:14px 3px 0;line-height:1.5">${facts}</div>` : ""}
</td></tr>
<tr><td align="center" style="padding:16px 18px 20px">
  <a href="${PLAY}" style="display:inline-block;background:#D8344B;color:#ffffff;text-decoration:none;font-size:16px;font-weight:bold;padding:14px 26px;border-radius:8px">${esc(w[8])}</a>
  <div style="margin-top:10px;font-size:13px"><a href="${SITE}/app?${UTM}" style="color:#6b6b6b;text-decoration:underline">${esc(w[9])}</a></div>
</td></tr>
<tr><td style="padding:14px 20px;border-top:1px solid #eeeeee;font-size:12px;color:#8a8a8a">${esc(xt[5])} <a href="${unsub}" style="color:#8a8a8a;text-decoration:underline">${esc(xt[6])}</a></td></tr>
</table></td></tr></table></body></html>`;
  const text = `${w[1]} (${YEAR})\n\n${num(lang, hours)} ${w[2]} · ${num(lang, r.episodes || 0)} ${w[3]} · ${num(lang, r.movies || 0)} ${w[4]}\n\n${w[5]}:\n${r.top5.slice(0, 5).map((s, i) => `${i + 1}. ${s.title}`).join("\n")}\n${day ? `\n${w[6]}: ${day}` : ""}${month ? `\n${w[7]}: ${month}` : ""}\n\n${w[8]}: ${PLAY}\n${w[9]}: ${SITE}/app\n\n${xt[5]} ${xt[6]}: ${unsub}`;
  return { subject: w[0](num(lang, hours)), html, text, unsub };
}

async function sendEmail(to, userId, lang, r) {
  const e = buildEmail(lang, userId, r);
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM, to: [to], reply_to: REPLY_TO, subject: e.subject, html: e.html, text: e.text,
      headers: { "List-Unsubscribe": `<${e.unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      tags: [{ name: "campaign", value: "year_2026" }, { name: "lang", value: lang }],
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Resend ${res.status}: ${body?.message || "error"}`);
}

// The picture is the poster of the person's #1 series of the year (as other pushes use a poster).
async function sendPush(supabase, sendPushToUser, userId, lang, r) {
  const [title, body] = P[lang] || P.en;
  const poster = r?.top5?.find((x) => x.posterPath)?.posterPath;
  const imageUrl = poster ? `https://image.tmdb.org/t/p/w500${poster}` : undefined;
  await Promise.resolve(sendPushToUser(supabase, userId, { title, body, imageUrl, data: { type: "year_2026" } })).catch(() => {});
}

const wait = (ms) => new Promise((res) => setTimeout(res, ms));
const inWindow = ([a, b], t) => t >= a && t <= b;

// People with 10+ episodes ticked in 2026, most first (the precise Rewind check runs per person).
const CANDIDATES = `
  select u.id::text as user_id, u.email, u.raw_user_meta_data->>'language' as language,
         u.raw_user_meta_data->'acquisition'->>'locale' as locale,
         coalesce(u.raw_user_meta_data->>'email_opt_out', '') = 'true' as opted_out,
         exists (select 1 from push_tokens t where t.user_id::text = u.id::text) as has_push,
         c.n
    from (select user_id, count(*) as n from watched_episodes
           where watched_at >= '2026-01-01' and watched_at < '2027-01-01' group by user_id having count(*) >= 10) c
    join auth.users u on u.id = c.user_id
   where u.id <> $2::uuid and u.email is not null
     and not exists (select 1 from push_nudge_log l where l.user_id = u.id and l.kind = $1)
   order by c.n desc`;

let running = false;
const noRewind = new Set(); // checked once and has no 2026 Rewind: don't rebuild it every minute
async function eligible(userId) {
  if (noRewind.has(userId)) return null;
  const r = await rewindOf(userId).catch(() => null);
  if (!r) noRewind.add(userId);
  return r;
}
async function run(supabase, sendPushToUser) {
  if (running) return;
  running = true;
  const pool = getPool();
  try {
    const now = Date.now();
    if (now > WINDOWS[1][1]) return;

    // Preview for the developer, once, right after deploy.
    if (await claim(ADMIN, `${KIND}_preview`)) {
      const r = await rewindOf(ADMIN).catch(() => null);
      const { rows: [me] } = await pool.query("select email from auth.users where id = $1::uuid", [ADMIN]);
      if (r && me?.email && process.env.RESEND_API_KEY) {
        for (const l of ["el", "en"]) { await sendEmail(me.email, ADMIN, l, r).catch((e) => console.error("Year email preview:", e.message)); await wait(700); }
      }
      console.log(`Year email: preview sent to the developer (${r ? "with numbers" : "no Rewind for this account"})`);
    }

    // Push preview for the developer (with the picture), once.
    if (await claim(ADMIN, `${PUSH_KIND}_preview2`)) {
      try { ensureInitialized(); await sendPush(supabase, sendPushToUser, ADMIN, "el", await rewindOf(ADMIN).catch(() => null)); } catch { /* ignore */ }
    }

    // Push, 30 Dec.
    if (inWindow(PUSH_WINDOW, now)) {
      ensureInitialized();
      const { rows } = await pool.query(CANDIDATES, [PUSH_KIND, ADMIN]);
      let sent = 0;
      for (const p of rows) {
        if (!p.has_push || TEST.test(p.email || "")) continue;
        const r = await eligible(p.user_id);
        if (!r) continue;
        if (!(await claim(p.user_id, PUSH_KIND))) continue;
        await sendPush(supabase, sendPushToUser, p.user_id, langOf(p.language, p.locale), r);
        sent++;
        await wait(60);
      }
      if (sent) console.log(`Year push: ${sent} sent`);
    }

    // Emails, 30 and 31 Dec, up to PER_DAY each day.
    const win = WINDOWS.find((w) => inWindow(w, now));
    if (win && process.env.RESEND_API_KEY) {
      const { rows: [{ n: today }] } = await pool.query(
        "select count(*)::int as n from push_nudge_log where kind = $1 and sent_at >= to_timestamp($2::double precision / 1000)", [KIND, win[0]]);
      let room = PER_DAY - today;
      if (room > 0) {
        const { rows } = await pool.query(CANDIDATES, [KIND, ADMIN]);
        let sent = 0;
        for (const p of rows) {
          if (room <= 0) break;
          if (p.has_push || p.opted_out || TEST.test(p.email || "")) continue;
          const r = await eligible(p.user_id);
          if (!r) continue;
          if (!(await claim(p.user_id, KIND))) continue;
          room--;
          try { await sendEmail(p.email, p.user_id, langOf(p.language, p.locale), r); sent++; }
          catch (e) { console.error("Year email failed:", e.message); if (/429|daily|quota/i.test(e.message)) break; }
          await wait(700);
        }
        if (sent) console.log(`Year email: ${sent} sent`);
      }
    }
  } catch (e) {
    console.error("Year email run failed:", e.message);
  } finally {
    running = false;
  }
}

function mountYearEmail(supabase, sendPushToUser) {
  if (Date.now() > WINDOWS[1][1]) return;
  setTimeout(() => run(supabase, sendPushToUser), 50000);
  setInterval(() => run(supabase, sendPushToUser), 60000).unref();
}

module.exports = { mountYearEmail, buildEmail, run };
