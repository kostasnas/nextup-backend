// nudges.js
// Reminder pushes that bring people back, run by ONE hourly cron job (/notifications/nudges).
// Each run only looks at people for whom it is now 21:00 on their own phone (time zone saved at
// sign-up in user_metadata.acquisition.tz), so everyone gets it in their evening.
//
//  - Evening nudge: someone who opened the app in the last 2 days but marked nothing in the last
//    16 hours. At most 3 a week and never two evenings in a row. Four playful titles, in turn.
//  - Away nudges: after 2, 5 and 10 days without opening the app, one each, then nothing until
//    they come back. The 5-day one counts the real new episodes of their shows since then.
//  - Never more than one of these per person per day.
//
// Texts follow the app language (user_metadata.language), else the phone's language at sign-up,
// else English. Every send is written to push_nudge_log (migrations/push_nudge_log.sql), which
// holds the weekly limit and the "away" steps.
// This replaces the old engagement nudge and day-two nudge; their endpoints now send nothing.

const { getPool } = require("./db");
const { ensureInitialized, sendToTokens } = require("./pushNotifications");

const LOCAL_HOUR = 21;
const DAY = 86400000;

const T = {
  en: {
    evening: ["Did you watch anything today? 📺", "The popcorn is getting cold 🍿", "Remote in hand? Tell us what you watched 🎬", "One more episode? We won't judge 😏"],
    away2: ["Your shows are waiting 👀", "See what's ready to watch."],
    away5n: ["{n} new episodes since you left 📺", "Catch up in Scenera."],
    away5one: ["A new episode since you left 📺", "Catch up in Scenera."],
    away5none: ["What are you watching tonight?", "Check your Watching list and pick up where you left off."],
    away10: ["We saved your seat 🍿", "Pick up right where you left off."],
  },
  pt: {
    evening: ["Você assistiu a algo hoje? 📺", "A pipoca está esfriando 🍿", "Controle na mão? Conta pra gente o que você assistiu 🎬", "Só mais um episódio? A gente não julga 😏"],
    away2: ["Suas séries estão esperando 👀", "Veja o que já dá pra assistir."],
    away5n: ["{n} episódios novos desde que você saiu 📺", "Coloque em dia no Scenera."],
    away5one: ["Um episódio novo desde que você saiu 📺", "Coloque em dia no Scenera."],
    away5none: ["O que você vai assistir hoje à noite?", "Veja sua lista e continue de onde parou."],
    away10: ["Guardamos seu lugar 🍿", "Continue de onde parou."],
  },
  it: {
    evening: ["Hai visto qualcosa oggi? 📺", "I popcorn si stanno raffreddando 🍿", "Telecomando in mano? Dicci cosa hai visto 🎬", "Ancora un episodio? Non ti giudichiamo 😏"],
    away2: ["Le tue serie ti aspettano 👀", "Guarda cosa è pronto da vedere."],
    away5n: ["{n} nuovi episodi dalla tua ultima visita 📺", "Mettiti in pari su Scenera."],
    away5one: ["Un nuovo episodio dalla tua ultima visita 📺", "Mettiti in pari su Scenera."],
    away5none: ["Cosa guardi stasera?", "Apri la tua lista e riprendi da dove eri rimasto."],
    away10: ["Ti abbiamo tenuto il posto 🍿", "Riprendi da dove eri rimasto."],
  },
  es: {
    evening: ["¿Viste algo hoy? 📺", "Las palomitas se están enfriando 🍿", "¿Control en mano? Cuéntanos qué viste 🎬", "¿Un episodio más? No te juzgamos 😏"],
    away2: ["Tus series te esperan 👀", "Mira lo que ya puedes ver."],
    away5n: ["{n} episodios nuevos desde tu última visita 📺", "Ponte al día en Scenera."],
    away5one: ["Un episodio nuevo desde tu última visita 📺", "Ponte al día en Scenera."],
    away5none: ["¿Qué vas a ver esta noche?", "Revisa tu lista y sigue donde lo dejaste."],
    away10: ["Te guardamos el asiento 🍿", "Sigue justo donde lo dejaste."],
  },
  el: {
    evening: ["Είδες κάτι σήμερα; 📺", "Τα ποπκόρν κρυώνουν 🍿", "Τηλεκοντρόλ στο χέρι; Πες μας τι είδες 🎬", "Άλλο ένα επεισόδιο; Δεν σε κρίνουμε 😏"],
    away2: ["Οι σειρές σου περιμένουν 👀", "Δες τι είναι έτοιμο να δεις."],
    away5n: ["{n} νέα επεισόδια από την τελευταία σου επίσκεψη 📺", "Πρόλαβέ τα στο Scenera."],
    away5one: ["Ένα νέο επεισόδιο από την τελευταία σου επίσκεψη 📺", "Πρόλαβέ το στο Scenera."],
    away5none: ["Τι θα δεις απόψε;", "Άνοιξε τη λίστα σου και συνέχισε από εκεί που σταμάτησες."],
    away10: ["Σου κρατήσαμε τη θέση 🍿", "Συνέχισε από εκεί που σταμάτησες."],
  },
  tr: {
    evening: ["Bugün bir şey izledin mi? 📺", "Patlamışlar soğuyor 🍿", "Kumanda elinde mi? Ne izlediğini söyle 🎬", "Bir bölüm daha mı? Yargılamıyoruz 😏"],
    away2: ["Dizilerin seni bekliyor 👀", "İzlemeye hazır olanlara bak."],
    away5n: ["Son ziyaretinden beri {n} yeni bölüm 📺", "Scenera'da yetiş."],
    away5one: ["Son ziyaretinden beri yeni bir bölüm 📺", "Scenera'da yetiş."],
    away5none: ["Bu akşam ne izliyorsun?", "Listene bak, kaldığın yerden devam et."],
    away10: ["Yerini ayırdık 🍿", "Kaldığın yerden devam et."],
  },
};

// Time zone guess for accounts that never saved one (older sign-ups), from the phone language.
const TZ_BY_LOCALE = {
  "pt-BR": "America/Sao_Paulo", "pt-PT": "Europe/Lisbon", "it-IT": "Europe/Rome", "es-ES": "Europe/Madrid",
  "es-MX": "America/Mexico_City", "el-GR": "Europe/Athens", "tr-TR": "Europe/Istanbul", "en-US": "America/New_York",
  "en-GB": "Europe/London", "en-IN": "Asia/Kolkata", "id-ID": "Asia/Jakarta", "de-DE": "Europe/Berlin", "fr-FR": "Europe/Paris",
};

function langOf(language, locale) {
  for (const v of [language, locale]) {
    const l = String(v || "").slice(0, 2).toLowerCase();
    if (T[l]) return l;
  }
  return "en";
}

// The person's time zone if it is a valid one, else a guess from the phone language, else London.
function tzFor(tz, locale) {
  for (const z of [tz, TZ_BY_LOCALE[locale], "Europe/London"]) {
    if (!z) continue;
    try { new Intl.DateTimeFormat("en-GB", { timeZone: z }); return z; } catch { /* unknown zone name */ }
  }
  return "UTC";
}

function localHour(tz, locale) {
  for (const z of [tz, TZ_BY_LOCALE[locale], "Europe/London"]) {
    if (!z) continue;
    try {
      return Number(new Intl.DateTimeFormat("en-GB", { timeZone: z, hour: "2-digit", hourCycle: "h23" }).format(new Date()));
    } catch { /* unknown zone name: try the next */ }
  }
  return new Date().getUTCHours();
}

async function newEpisodesSince(pool, userId, since) {
  const { rows } = await pool.query(
    `select count(*)::int as n
       from episodes e
       join user_watchlist w on w.show_id = e.show_id
      where w.user_id::text = $1 and w.status in ('watching','up_to_date')
        and e.air_date > $2::date and e.air_date <= current_date
        and not exists (select 1 from watched_episodes we where we.episode_id = e.id and we.user_id::text = $1)`,
    [userId, since.toISOString().slice(0, 10)]
  );
  return rows[0]?.n || 0;
}

// Picks what (if anything) one person gets tonight. log: their push_nudge_log rows, newest first.
function pickNudge({ lastOpen, activeToday, log, now }) {
  const daysAway = Math.floor((now - lastOpen) / DAY);
  if (log.some((r) => now - r.sent_at < 20 * 3600000)) return null; // one per day at most
  if (daysAway >= 2) {
    const sinceOpen = log.filter((r) => r.sent_at > lastOpen).map((r) => r.kind);
    for (const [step, kind] of [[10, "away10"], [5, "away5"], [2, "away2"]]) {
      if (daysAway >= step) return sinceOpen.includes(kind) ? null : kind;
    }
    return null;
  }
  if (activeToday) return null;
  const evenings = log.filter((r) => r.kind === "evening");
  if (evenings.filter((r) => now - r.sent_at < 7 * DAY).length >= 3) return null;
  if (evenings.some((r) => now - r.sent_at < 44 * 3600000)) return null; // not two evenings in a row
  return "evening";
}

// dry: list who would get what, send nothing. hour: pretend it is this local hour for everyone
// (testing). testUserId + kind: send that one message to that one person now, nothing else.
async function runNudges(supabase, { dry = false, hour = LOCAL_HOUR, testUserId = null, kind = null } = {}) {
  ensureInitialized();
  const pool = getPool();
  const now = Date.now();
  const { rows: people } = await pool.query(
    `select t.user_id::text as user_id, max(t.updated_at) as last_open, array_agg(distinct t.token) as tokens,
            u.raw_user_meta_data->>'language' as language,
            u.raw_user_meta_data->'acquisition'->>'locale' as locale,
            u.raw_user_meta_data->'acquisition'->>'tz' as tz
       from push_tokens t join auth.users u on u.id = t.user_id::uuid
      ${testUserId ? "where t.user_id::text = $1" : ""}
      group by t.user_id, u.id`,
    testUserId ? [String(testUserId)] : []
  );

  const due = testUserId ? people : people.filter((p) => localHour(p.tz, p.locale) === hour);
  if (due.length === 0) return { checked: people.length, due: 0, sent: [] };
  const ids = due.map((p) => p.user_id);

  const { rows: logRows } = await pool.query(
    `select user_id::text as user_id, kind, sent_at from push_nudge_log
      where user_id::text = any($1::text[]) and sent_at > now() - interval '30 days' order by sent_at desc`,
    [ids]
  );
  const { rows: activeRows } = await pool.query(
    `select user_id::text as user_id from watched_episodes where user_id::text = any($1::text[]) and watched_at >= now() - interval '16 hours'
     union select user_id::text from user_movie_watchlist where user_id::text = any($1::text[]) and updated_at >= now() - interval '16 hours'`,
    [ids]
  );
  const active = new Set(activeRows.map((r) => r.user_id));

  const sent = [];
  for (const p of due) {
    const log = logRows.filter((r) => r.user_id === p.user_id).map((r) => ({ kind: r.kind, sent_at: new Date(r.sent_at).getTime() }));
    const lastOpen = new Date(p.last_open).getTime();
    const pick = testUserId && kind ? kind : pickNudge({ lastOpen, activeToday: active.has(p.user_id), log, now });
    if (!pick) continue;
    const tx = T[langOf(p.language, p.locale)];
    let title;
    let body;
    if (pick === "evening") {
      title = tx.evening[log.filter((r) => r.kind === "evening").length % tx.evening.length];
    } else if (pick === "away5") {
      const n = await newEpisodesSince(pool, p.user_id, new Date(lastOpen));
      [title, body] = n > 1 ? tx.away5n.map((s) => s.replace("{n}", n)) : n === 1 ? tx.away5one : tx.away5none;
    } else if (tx[pick]) {
      [title, body] = tx[pick];
    } else continue;
    if (dry) { sent.push({ user: p.user_id.slice(0, 8), kind: pick, title }); continue; }
    const result = await sendToTokens(supabase, p.tokens, { title, body });
    if (result.successCount > 0) {
      await pool.query(`insert into push_nudge_log (user_id, kind) values ($1::uuid, $2)`, [p.user_id, pick]);
    }
    sent.push({ user: p.user_id.slice(0, 8), kind: pick, ok: result.successCount, failed: result.failureCount });
  }
  return { checked: people.length, due: due.length, dry, sent };
}

module.exports = { runNudges, pickNudge, langOf, localHour, tzFor };
