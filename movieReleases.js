// movieReleases.js
// "Coming to streaming" reminders for movies on someone's watchlist (status planned): one push 5 days
// before and one the day before the movie's DIGITAL release in that person's country (TMDB release
// type 4), at 19:00 on their phone. Runs inside the hourly /notifications/nudges job.
//  - Country: from the phone language saved at sign-up (pt-BR -> BR), else a guess from the language.
//  - No digital date in TMDB for that country -> no push (no guessing).
//  - The streaming service is named when TMDB already lists one for that country.
//  - The push shows the movie's backdrop and opens the movie page (data.type "movie").
//  - Each push is written to push_nudge_log as movie5:<tmdb> / movie1:<tmdb>, so it is sent once.

const { getPool } = require("./db");
const { ensureInitialized, sendPushToUser } = require("./pushNotifications");
const { langOf, localHour, tzFor } = require("./nudges");

const LOCAL_HOUR = 19;
const TMDB = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p/w780";

const T = {
  en: { d5: "🎬 {t} arrives on streaming in 5 days", d1: "🎬 {t} arrives on streaming tomorrow", body: "On your watchlist" },
  pt: { d5: "🎬 {t} chega ao streaming em 5 dias", d1: "🎬 {t} chega ao streaming amanhã", body: "Está na sua lista" },
  it: { d5: "🎬 {t} arriva in streaming tra 5 giorni", d1: "🎬 {t} arriva in streaming domani", body: "È nella tua lista" },
  es: { d5: "🎬 {t} llega al streaming en 5 días", d1: "🎬 {t} llega al streaming mañana", body: "Está en tu lista" },
  el: { d5: "🎬 Το {t} έρχεται στο streaming σε 5 μέρες", d1: "🎬 Το {t} έρχεται στο streaming αύριο", body: "Είναι στη λίστα σου" },
  tr: { d5: "🎬 {t} 5 gün sonra dijital platformlarda", d1: "🎬 {t} yarın dijital platformlarda", body: "Listende var" },
};
const COUNTRY_BY_LANG = { pt: "BR", it: "IT", es: "ES", el: "GR", tr: "TR", en: "US", de: "DE", fr: "FR", id: "ID", ru: "RU", pl: "PL", ar: "AE", hi: "IN" };

function countryOf(locale) {
  const m = String(locale || "").match(/^([a-z]{2})[-_]([A-Za-z]{2})/);
  if (m) return m[2].toUpperCase();
  return COUNTRY_BY_LANG[String(locale || "").slice(0, 2).toLowerCase()] || null;
}

function localDate(tz, locale, plusDays = 0) {
  const d = new Date(Date.now() + plusDays * 86400000);
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tzFor(tz, locale), year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

// One TMDB call per movie, country and language, kept for 12 hours.
const cache = new Map();
async function movieInfo(tmdbId, country, lang) {
  const key = `${tmdbId}|${country}|${lang}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 12 * 3600000) return hit.v;
  let v = null;
  try {
    const r = await fetch(`${TMDB}/movie/${tmdbId}?api_key=${process.env.TMDB_API_KEY}&language=${lang}-${country}&append_to_response=release_dates,watch/providers`);
    if (r.ok) {
      const m = await r.json();
      const rel = (m.release_dates?.results || []).find((x) => x.iso_3166_1 === country);
      const digital = (rel?.release_dates || []).filter((x) => x.type === 4 && x.release_date).map((x) => x.release_date.slice(0, 10)).sort()[0] || null;
      const provider = m["watch/providers"]?.results?.[country]?.flatrate?.[0]?.provider_name || null;
      v = { title: m.title, digital, provider, backdrop: m.backdrop_path ? IMG + m.backdrop_path : null };
    }
  } catch { /* network or TMDB trouble: try again next run */ }
  cache.set(key, { at: Date.now(), v });
  return v;
}

// dry: list what would be sent. hour: run for the people for whom it is this hour now.
// testUserId + tmdbId: send the "tomorrow" push for that movie to that person now, whatever the date.
async function runMovieReleases(supabase, { dry = false, hour = LOCAL_HOUR, testUserId = null, tmdbId = null } = {}) {
  ensureInitialized();
  const pool = getPool();
  const { rows: people } = await pool.query(
    `select u.id::text as user_id,
            u.raw_user_meta_data->>'language' as language,
            u.raw_user_meta_data->'acquisition'->>'locale' as locale,
            u.raw_user_meta_data->'acquisition'->>'tz' as tz,
            array(select m.tmdb_id from user_movie_watchlist w join movies m on m.id = w.movie_id
                   where w.user_id = u.id and w.status = 'planned' and m.tmdb_id is not null) as movies
       from auth.users u
      where exists (select 1 from push_tokens t where t.user_id::text = u.id::text)
        ${testUserId ? "and u.id::text = $1" : ""}`,
    testUserId ? [String(testUserId)] : []
  );

  const due = people.filter((p) => (testUserId ? true : p.movies.length > 0 && localHour(p.tz, p.locale) === hour));
  if (!due.length) return { checked: people.length, due: 0, sent: [] };

  const { rows: logRows } = await pool.query(
    `select user_id::text as user_id, kind from push_nudge_log
      where user_id::text = any($1::text[]) and kind like 'movie%' and sent_at > now() - interval '60 days'`,
    [due.map((p) => p.user_id)]
  );
  const sentBefore = new Set(logRows.map((r) => `${r.user_id}|${r.kind}`));

  const sent = [];
  for (const p of due) {
    const lang = langOf(p.language, p.locale);
    const tx = T[lang];
    const country = countryOf(p.locale) || COUNTRY_BY_LANG[lang];
    if (!country) continue;
    const in5 = localDate(p.tz, p.locale, 5);
    const in1 = localDate(p.tz, p.locale, 1);
    let count = 0;
    for (const id of testUserId && tmdbId ? [Number(tmdbId)] : p.movies) {
      if (count >= 2) break; // never more than two of these to one person in one evening
      const info = await movieInfo(id, country, lang);
      if (!info) continue;
      let step = null;
      if (testUserId && tmdbId) step = "1";
      else if (info.digital === in1) step = "1";
      else if (info.digital === in5) step = "5";
      if (!step) continue;
      const kind = `movie${step}:${id}`;
      if (!testUserId && sentBefore.has(`${p.user_id}|${kind}`)) continue;
      const title = tx[step === "1" ? "d1" : "d5"].replace("{t}", info.title);
      const body = info.provider ? `${tx.body} · ${info.provider}` : tx.body;
      count++;
      if (dry) { sent.push({ user: p.user_id.slice(0, 8), kind, title, body, date: info.digital }); continue; }
      const r = await sendPushToUser(supabase, p.user_id, {
        title, body, imageUrl: info.backdrop || undefined, data: { type: "movie", tmdbId: String(id) },
      });
      if (r.successCount > 0) await pool.query(`insert into push_nudge_log (user_id, kind) values ($1::uuid, $2)`, [p.user_id, kind]);
      sent.push({ user: p.user_id.slice(0, 8), kind, ok: r.successCount || 0 });
    }
  }
  return { checked: people.length, due: due.length, dry, sent };
}

module.exports = { runMovieReleases, countryOf, movieInfo };
