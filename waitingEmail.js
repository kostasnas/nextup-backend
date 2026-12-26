// waitingEmail.js
// One-off email, 26 Dec 2026 at 20:00 Athens (18:00 UTC): "N episodes are waiting for you".
//  - Who: people who signed up in the last 10 days, have done nothing in the app for 3 days, and have at least one
//    aired episode they have not ticked in a show they are watching (same list as the app's "ready to watch").
//    People with no shows are left out. Test accounts and anyone who unsubscribed are left out.
//  - People with no push token also get a box: tap the bell on a show to get notified.
//  - What: the total (a number only up to 50), up to 3 shows in Continue-watching order with poster and next episode.
//    Links go to Google Play (its Open button opens the app; no App Links yet), plus a small link to the web app.
//  - Right after deploy the developer gets a preview (Greek and English) built from his own shows.
//  - Each person is written to push_nudge_log (kind "waiting_email_2026_12_26") before the send: never twice.
//  - Unsubscribe link and page are the ones from xmasEmail.js.
const { getPool } = require("./db");
const { langOf } = require("./xmasGreeting");
const { unsubUrl, claim, T: XT, esc, TEST } = require("./xmasEmail");

const START = Date.parse("2026-12-26T18:00:00Z");
const END = Date.parse("2026-12-26T21:00:00Z");
const KIND = "waiting_email_2026_12_26";
const LIMIT = 90;
const SITE = "https://scenera.online";
const ADMIN = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";
const FROM = "Scenera <hello@scenera.online>";
const REPLY_TO = "scenera.support@gmail.com";
const UTM = "utm_source=email&utm_medium=email&utm_campaign=waiting_2026_12";

// Plural form of "episode" by Intl.PluralRules category (falls back to "other").
const EP = {
  en: { one: "episode", other: "episodes" },
  el: { one: "επεισόδιο", other: "επεισόδια" },
  es: { one: "episodio", other: "episodios" },
  pt: { one: "episódio", other: "episódios" },
  it: { one: "episodio", other: "episodi" },
  fr: { one: "épisode", other: "épisodes" },
  de: { one: "Folge", other: "Folgen" },
  pl: { one: "odcinek", few: "odcinki", many: "odcinków", other: "odcinka" },
  tr: { other: "bölüm" },
  id: { other: "episode" },
  ru: { one: "серия", few: "серии", many: "серий", other: "серии" },
  uk: { one: "серія", few: "серії", many: "серій", other: "серії" },
  ar: { zero: "حلقة", one: "حلقة", two: "حلقة", few: "حلقات", many: "حلقة", other: "حلقة" },
  hi: { other: "एपिसोड" },
};
const cat = (lang, n) => { try { return new Intl.PluralRules(lang).select(n); } catch { return n === 1 ? "one" : "other"; } };
const ep = (lang, n) => { const f = EP[lang] || EP.en; return f[cat(lang, n)] || f.other; };
const one = (lang, n) => cat(lang, n) === "one";

// Shown only to people with no push token: title, text.
const BELL = {
  en: ["Don't miss new episodes", "Open Scenera and tap the bell on any show, and we'll let you know when a new episode comes out."],
  el: ["Μη χάνεις τα νέα επεισόδια", "Άνοιξε το Scenera και πάτησε το καμπανάκι σε μια σειρά για να σε ειδοποιούμε όταν βγαίνει νέο επεισόδιο."],
  es: ["No te pierdas los nuevos episodios", "Abre Scenera y toca la campana en cualquier serie para que te avisemos cuando salga un nuevo episodio."],
  pt: ["Não perca os novos episódios", "Abra o Scenera e toque no sino de qualquer série para avisarmos quando sair um novo episódio."],
  it: ["Non perderti i nuovi episodi", "Apri Scenera e tocca la campanella su una serie: ti avviseremo quando esce un nuovo episodio."],
  fr: ["Ne manquez aucun nouvel épisode", "Ouvrez Scenera et touchez la cloche sur une série : nous vous préviendrons à chaque nouvel épisode."],
  de: ["Verpasse keine neuen Folgen", "Öffne Scenera und tippe bei einer Serie auf die Glocke, dann sagen wir dir, wenn eine neue Folge erscheint."],
  pl: ["Nie przegap nowych odcinków", "Otwórz Scenera i dotknij dzwonka przy serialu, a damy Ci znać, gdy wyjdzie nowy odcinek."],
  tr: ["Yeni bölümleri kaçırma", "Scenera'yı aç ve bir dizide zile dokun, yeni bölüm çıktığında sana haber verelim."],
  id: ["Jangan lewatkan episode baru", "Buka Scenera dan ketuk lonceng di serial mana pun, kami akan memberitahumu saat episode baru keluar."],
  ru: ["Не пропускайте новые серии", "Откройте Scenera и нажмите на колокольчик у сериала — мы сообщим, когда выйдет новая серия."],
  uk: ["Не пропускайте нові серії", "Відкрийте Scenera і натисніть дзвіночок біля серіалу — ми повідомимо, коли вийде нова серія."],
  ar: ["لا تفوّت الحلقات الجديدة", "افتح Scenera واضغط على الجرس في أي مسلسل، وسننبّهك عند صدور حلقة جديدة."],
  hi: ["नए एपिसोड मिस न करें", "Scenera खोलें और किसी भी शो पर घंटी दबाएँ, नया एपिसोड आते ही हम आपको बताएँगे।"],
};

// Headline when there are more than 50, and the small link under the button.
const MANY = {
  en: ["New episodes are waiting for you", "or continue on the web"],
  el: ["Σε περιμένουν νέα επεισόδια", "ή συνέχισε στο web"],
  es: ["Te esperan nuevos episodios", "o continúa en la web"],
  pt: ["Novos episódios estão esperando por você", "ou continue na web"],
  it: ["Ti aspettano nuovi episodi", "oppure continua sul web"],
  fr: ["De nouveaux épisodes vous attendent", "ou continuez sur le web"],
  de: ["Neue Folgen warten auf dich", "oder im Web weitermachen"],
  pl: ["Czekają na Ciebie nowe odcinki", "lub kontynuuj w przeglądarce"],
  tr: ["Seni yeni bölümler bekliyor", "ya da web'de devam et"],
  id: ["Episode baru menunggumu", "atau lanjutkan di web"],
  ru: ["Вас ждут новые серии", "или продолжить в браузере"],
  uk: ["На вас чекають нові серії", "або продовжити в браузері"],
  ar: ["حلقات جديدة بانتظارك", "أو تابع على الويب"],
  hi: ["नए एपिसोड आपका इंतज़ार कर रहे हैं", "या वेब पर जारी रखें"],
};
const PLAY = "https://play.google.com/store/apps/details?id=com.scenera.app&referrer=utm_source%3Demail%26utm_medium%3Dwaiting_2026_12";

// heading(n, word), hello with name, hello without, intro, "Next", button
const W = {
  en: [(n, w) => `${n} ${w} ${n === 1 ? "is" : "are"} waiting for you`, (x) => `Hi ${x}!`, "Hi!", "Your shows keep going. Here's where you left off:", "Next", "Continue on Scenera"],
  el: [(n, w, o) => `Σε ${o ? "περιμένει" : "περιμένουν"} ${n} ${w}`, (x) => `Γεια σου ${x}!`, "Γεια σου!", "Οι σειρές σου συνεχίζουν. Δες από πού ξεκινάς:", "Επόμενο", "Συνέχισε στο Scenera"],
  es: [(n, w, o) => `Te ${o ? "espera" : "esperan"} ${n} ${w}`, (x) => `¡Hola, ${x}!`, "¡Hola!", "Tus series siguen. Aquí es donde lo dejaste:", "Siguiente", "Continúa en Scenera"],
  pt: [(n, w, o) => `${n} ${w} ${o ? "está esperando" : "estão esperando"} por você`, (x) => `Oi, ${x}!`, "Oi!", "Suas séries continuam. Veja onde você parou:", "Próximo", "Continue no Scenera"],
  it: [(n, w, o) => `Ti ${o ? "aspetta" : "aspettano"} ${n} ${w}`, (x) => `Ciao ${x}!`, "Ciao!", "Le tue serie vanno avanti. Ecco dove eri rimasto:", "Prossimo", "Continua su Scenera"],
  fr: [(n, w, o) => `${n} ${w} ${o ? "vous attend" : "vous attendent"}`, (x) => `Bonjour ${x} !`, "Bonjour !", "Vos séries continuent. Voici où vous vous êtes arrêté :", "Suivant", "Continuer sur Scenera"],
  de: [(n, w, o) => `${n} ${w} ${o ? "wartet" : "warten"} auf dich`, (x) => `Hallo ${x}!`, "Hallo!", "Deine Serien gehen weiter. Hier hast du aufgehört:", "Als Nächstes", "Weiter auf Scenera"],
  pl: [(n, w) => `${cat("pl", n) === "few" ? "Czekają" : "Czeka"} na Ciebie ${n} ${w}`, (x) => `Cześć ${x}!`, "Cześć!", "Twoje seriale trwają dalej. Tu skończyłeś:", "Następny", "Kontynuuj w Scenera"],
  tr: [(n, w) => `Seni ${n} ${w} bekliyor`, (x) => `Merhaba ${x}!`, "Merhaba!", "Dizilerin devam ediyor. İşte kaldığın yer:", "Sıradaki", "Scenera'da devam et"],
  id: [(n, w) => `${n} ${w} menunggumu`, (x) => `Hai ${x}!`, "Hai!", "Serialmu terus berlanjut. Ini tempat terakhir kamu berhenti:", "Berikutnya", "Lanjutkan di Scenera"],
  ru: [(n, w, o) => `Вас ${o ? "ждёт" : "ждут"} ${n} ${w}`, (x) => `Привет, ${x}!`, "Привет!", "Ваши сериалы продолжаются. Вот где вы остановились:", "Далее", "Продолжить в Scenera"],
  uk: [(n, w, o) => `На вас ${o ? "чекає" : "чекають"} ${n} ${w}`, (x) => `Привіт, ${x}!`, "Привіт!", "Ваші серіали тривають. Ось де ви зупинилися:", "Далі", "Продовжити в Scenera"],
  ar: [(n, w) => `${n} ${w} بانتظارك`, (x) => `مرحبًا ${x}!`, "مرحبًا!", "مسلسلاتك مستمرة. إليك أين توقفت:", "التالي", "تابع في Scenera"],
  hi: [(n, w, o) => `${n} ${w} आपका इंतज़ार ${o ? "कर रहा है" : "कर रहे हैं"}`, (x) => `नमस्ते ${x}!`, "नमस्ते!", "आपके शो जारी हैं। यहाँ से आगे देखें:", "अगला", "Scenera पर जारी रखें"],
};

async function waitingFor(userId) {
  const { rows } = await getPool().query(
    `select tmdb_id, title, poster_path, season_number, episode_number, gap_count
       from public.get_ready_to_watch_by_show($1::uuid, current_date)`,
    [userId]
  );
  return rows; // already in "Continue watching" order: most recently watched first
}

function buildEmail(lang, userId, name, shows, noPush) {
  const w = W[lang] || W.en;
  const xt = XT[lang] || XT.en;
  const total = shows.reduce((s, r) => s + r.gap_count, 0);
  const many = MANY[lang] || MANY.en;
  const heading = total > 50 ? many[0] : w[0](total, ep(lang, total), one(lang, total));
  const hello = name ? w[1](name) : w[2];
  const dir = lang === "ar" ? "rtl" : "ltr";
  const unsub = unsubUrl(userId, lang);
  const top = shows.slice(0, 3);
  const bell = BELL[lang] || BELL.en;
  const row = (s) => {
    const link = PLAY;
    const poster = s.poster_path ? `https://image.tmdb.org/t/p/w154${s.poster_path}` : null;
    const next = `${w[4]}: S${s.season_number}E${s.episode_number}`;
    return `<tr><td style="padding:6px 0"><a href="${link}" style="text-decoration:none;color:#1a1a1a"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td width="62" valign="middle">${poster ? `<img src="${poster}" width="56" alt="${esc(s.title)}" style="display:block;width:56px;height:auto;border-radius:6px;border:0">` : ""}</td>
<td valign="middle" style="padding:0 12px"><div style="font-size:16px;font-weight:bold">${esc(s.title)}</div><div style="font-size:14px;color:#6b6b6b;margin-top:2px">${esc(next)}</div></td>
</tr></table></a></td></tr>`;
  };
  const html = `<!doctype html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(heading)}</title></head>
<body style="margin:0;padding:0;background:#f2f1ee;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f1ee"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#14181C;color:#ffffff;padding:14px 20px;font-size:16px;font-weight:bold;letter-spacing:.5px">Scenera</td></tr>
<tr><td style="padding:22px 20px 6px">
  <h1 style="margin:0 0 8px;font-size:22px;line-height:1.3">${esc(heading)}</h1>
  <p style="margin:0;font-size:15px;line-height:1.5;color:#4a4a4a">${esc(hello)} ${esc(w[3])}</p>
</td></tr>
<tr><td style="padding:8px 20px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${top.map(row).join("")}</table></td></tr>
<tr><td align="center" style="padding:12px 20px 22px">
  <a href="${PLAY}" style="display:inline-block;background:#D8344B;color:#ffffff;text-decoration:none;font-size:16px;font-weight:bold;padding:14px 28px;border-radius:8px">${esc(w[5])}</a>
  <div style="margin-top:10px;font-size:13px"><a href="${SITE}/app?${UTM}" style="color:#6b6b6b;text-decoration:underline">${esc(many[1])}</a></div>
</td></tr>
${noPush ? `<tr><td style="padding:0 20px 20px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFF6D6;border-radius:8px"><tr><td style="padding:14px 16px"><a href="${PLAY}" style="text-decoration:none;display:block">
  <div style="font-size:15px;font-weight:bold;color:#5c4400">🔔 ${esc(bell[0])}</div>
  <div style="font-size:14px;line-height:1.5;color:#5c4400;margin-top:4px">${esc(bell[1])}</div>
</a></td></tr></table></td></tr>` : ""}
<tr><td style="padding:14px 20px;border-top:1px solid #eeeeee;font-size:12px;color:#8a8a8a">${esc(xt[5])} <a href="${unsub}" style="color:#8a8a8a;text-decoration:underline">${esc(xt[6])}</a></td></tr>
</table></td></tr></table></body></html>`;
  const text = `${heading}\n\n${hello} ${w[3]}\n\n${top.map((s) => `- ${s.title}: S${s.season_number}E${s.episode_number}`).join("\n")}\n\n${w[5]}: ${PLAY}\n${many[1]}: ${SITE}/app${noPush ? `\n\n${bell[0]}: ${bell[1]}` : ""}\n\n${xt[5]} ${xt[6]}: ${unsub}`;
  return { subject: `${heading} 🎬`, html, text, unsub };
}

async function send(to, userId, lang, name, shows, noPush) {
  const e = buildEmail(lang, userId, name, shows, noPush);
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM, to: [to], reply_to: REPLY_TO, subject: e.subject, html: e.html, text: e.text,
      headers: { "List-Unsubscribe": `<${e.unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      tags: [{ name: "campaign", value: "waiting_2026_12" }, { name: "lang", value: lang }],
    }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Resend ${r.status}: ${body?.message || "error"}`);
  return body.id;
}

const wait = (ms) => new Promise((res) => setTimeout(res, ms));

let running = false;
async function run() {
  if (running || !process.env.RESEND_API_KEY) return;
  running = true;
  const pool = getPool();
  try {
    const now = Date.now();
    if (now > END) return;
    if (await claim(ADMIN, `${KIND}_preview2`)) {
      const { rows: [me] } = await pool.query(`select email, raw_user_meta_data->>'display_name' as name from auth.users where id = $1::uuid`, [ADMIN]);
      const shows = await waitingFor(ADMIN);
      if (shows.length) {
        for (const l of ["el", "en"]) {
          await send(me.email, ADMIN, l, me.name, shows, true).catch((e) => console.error("Waiting email preview:", e.message));
          await wait(700);
        }
        console.log("Waiting email: preview sent to the developer");
      } else console.log("Waiting email: no preview, the developer has no waiting episodes");
    }
    if (now < START) return;
    const { rows: [{ n: done }] } = await pool.query(`select count(*)::int as n from push_nudge_log where kind = $1`, [KIND]);
    if (done >= LIMIT) return;
    const { rows } = await pool.query(
      `select u.id::text as user_id, u.email, u.raw_user_meta_data->>'display_name' as name,
              u.raw_user_meta_data->>'language' as language, u.raw_user_meta_data->'acquisition'->>'locale' as locale,
              not exists (select 1 from push_tokens t where t.user_id::text = u.id::text) as no_push
         from auth.users u
        where u.created_at > now() - interval '10 days'
          and u.email is not null and u.email_confirmed_at is not null and u.id <> $2::uuid
          and coalesce(u.raw_user_meta_data->>'email_opt_out', '') <> 'true'
          and exists (select 1 from user_watchlist w where w.user_id::text = u.id::text and w.status in ('watching','up_to_date'))
          and not exists (select 1 from push_nudge_log l where l.user_id = u.id and l.kind = $1)
          and greatest(u.created_at, u.last_sign_in_at,
                       (select max(watched_at) from watched_episodes e where e.user_id::text = u.id::text),
                       (select max(updated_at) from user_movie_watchlist m where m.user_id::text = u.id::text),
                       (select max(updated_at) from push_tokens t where t.user_id::text = u.id::text)) < now() - interval '3 days'
        order by u.created_at desc`,
      [KIND, ADMIN]
    );
    let sent = 0, room = LIMIT - done;
    for (const p of rows) {
      if (room <= 0) break;
      if (TEST.test(p.email)) continue;
      const shows = await waitingFor(p.user_id).catch(() => []);
      if (!shows.length) continue;
      if (!(await claim(p.user_id, KIND))) continue;
      room--;
      try {
        await send(p.email, p.user_id, langOf(p.language, p.locale), p.name, shows, p.no_push);
        sent++;
      } catch (e) {
        console.error("Waiting email failed:", e.message);
        if (/429|daily|quota/i.test(e.message)) break;
      }
      await wait(700);
    }
    if (sent) console.log(`Waiting email: ${sent} sent`);
  } catch (e) {
    console.error("Waiting email run failed:", e.message);
  } finally {
    running = false;
  }
}

function mountWaitingEmail() {
  if (Date.now() > END) return;
  setTimeout(run, 45000);
  setInterval(run, 60000).unref();
}

module.exports = { mountWaitingEmail, buildEmail, run };
