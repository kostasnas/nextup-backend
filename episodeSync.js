// episodeSync.js
// Fetches a show's full episode list from TMDB (once per show, cached),
// then marks episodes as watched using the best data available:
//   1. Exact per-episode log (real dates), when the export included it
//   2. Count-based fallback ("first N episodes"), for everything else
// Also applies personal episode reactions from the emotion log, and
// decides whether a caught-up show is 'completed' (TMDB says ended)
// or 'up_to_date' (still ongoing, more episodes expected).

const TMDB_BASE = "https://api.themoviedb.org/3";
const { throttle } = require("./tmdbThrottle");

async function tmdbFetch(path) {
  return throttle(async () => {
    const apiKey = process.env.TMDB_API_KEY;
    const url = `${TMDB_BASE}${path}${path.includes("?") ? "&" : "?"}api_key=${apiKey}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`TMDB fetch failed (${res.status}): ${path}`);
    return res.json();
  });
}

// Genres + first-air year from a TMDB /tv/{id} payload, for the Stats screen.
function showMeta(show) {
  const genres = Array.isArray(show.genres) ? show.genres.map((g) => g.name).filter(Boolean) : null;
  const year = show.first_air_date ? parseInt(String(show.first_air_date).slice(0, 4), 10) : null;
  // Countries of origin (e.g. ["JP"], ["KR"]), for the Anime / K-Drama badges. [] when TMDB has none.
  const originCountry = Array.isArray(show.origin_country) ? show.origin_country.filter(Boolean) : null;
  return { genres, firstAirYear: Number.isFinite(year) ? year : null, originCountry };
}

// Season list as TMDB currently reports it: [{season_number, episode_count}], seasons > 0 only.
async function fetchSeasonList(tmdbId) {
  const show = await tmdbFetch(`/tv/${tmdbId}`);
  return (show.seasons || [])
    .filter((x) => x.season_number > 0)
    .map((x) => ({ season_number: x.season_number, episode_count: x.episode_count }));
}

// Light fetch (one TMDB call) used by the Stats backfill.
async function fetchShowMeta(tmdbId) {
  return showMeta(await tmdbFetch(`/tv/${tmdbId}`));
}

async function fetchAllEpisodes(tmdbId) {
  const show = await tmdbFetch(`/tv/${tmdbId}`);
  const seasonNumbers = (show.seasons || [])
    .map((s) => s.season_number)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);

  const episodes = [];
  const episodeRuntimes = []; // per-episode runtime, when TMDB has it — see episodeRunTime fallback below
  for (const seasonNumber of seasonNumbers) {
    const season = await tmdbFetch(`/tv/${tmdbId}/season/${seasonNumber}`);
    for (const ep of season.episodes || []) {
      episodes.push({
        tmdb_episode_id: ep.id,
        season_number: seasonNumber,
        episode_number: ep.episode_number,
        air_date: ep.air_date || null,
        title: ep.name || null,
      });
      if (typeof ep.runtime === "number" && ep.runtime > 0) episodeRuntimes.push(ep.runtime);
    }
  }

  episodes.sort((a, b) => {
    if (a.air_date && b.air_date) return a.air_date.localeCompare(b.air_date);
    if (a.season_number !== b.season_number) return a.season_number - b.season_number;
    return a.episode_number - b.episode_number;
  });

  // TMDB's episode_run_time is an array on the SHOW object (sometimes
  // a few values if the runtime changed over the show's life) — the
  // first entry is the best single "typical episode length" we can
  // offer without averaging across seasons. A real-world gap found
  // while backfilling (3 Oct 2026): a large share of shows have this
  // come back empty even though TMDB does have a `runtime` on most of
  // their individual episodes (fetched above into episodeRuntimes) —
  // so that's the fallback, averaged and rounded. Only when BOTH are
  // empty do we give up and return null, which callers (/stats/summary
  // in server.js) treat as "unknown" and estimate instead of guessing
  // a number here.
  let episodeRunTime = Array.isArray(show.episode_run_time) && show.episode_run_time.length > 0
    ? show.episode_run_time[0]
    : null;
  if (episodeRunTime == null && episodeRuntimes.length > 0) {
    episodeRunTime = Math.round(episodeRuntimes.reduce((sum, r) => sum + r, 0) / episodeRuntimes.length);
  }

  return { episodes, showStatus: show.status, episodeRunTime, ...showMeta(show) };
}

async function cacheEpisodes(supabase, showRowId, episodes) {
  if (episodes.length === 0) return [];

  const rows = episodes.map((ep) => ({ show_id: showRowId, ...ep }));
  // In pieces of 250 (a long-running show can have 1,000+ episodes) so one write never holds much memory.
  const data = [];
  for (let i = 0; i < rows.length; i += 250) {
    const { data: part, error } = await supabase
      .from("episodes")
      .upsert(rows.slice(i, i + 250), { onConflict: "show_id,season_number,episode_number" })
      .select();
    if (error) throw error;
    data.push(...(part || []));
  }

  return data.sort((a, b) => {
    if (a.season_number !== b.season_number) return a.season_number - b.season_number;
    return a.episode_number - b.episode_number;
  });
}

/**
 * Marks specific episodes as watched using real dates from the
 * export's per-episode log. Never overwrites an existing row
 * (ignoreDuplicates) — if it's already marked watched (from a
 * previous run, or about to be top-filled below), we leave it alone.
 */
async function applyEpisodeLog(supabase, userId, cachedEpisodes, episodeLog, source = "import_tvtime_log") {
  if (!episodeLog || episodeLog.length === 0) return 0;

  const byKey = {};
  cachedEpisodes.forEach((ep) => { byKey[`${ep.season_number}-${ep.episode_number}`] = ep; });

  const rows = [];
  for (const entry of episodeLog) {
    const ep = byKey[`${entry.season}-${entry.episode}`];
    if (!ep) continue;
    rows.push({
      user_id: userId,
      episode_id: ep.id,
      watched_at: entry.watchedAt || new Date().toISOString(),
      source,
    });
  }
  if (rows.length === 0) return 0;

  for (let i = 0; i < rows.length; i += 250) {
    const { error } = await supabase
      .from("watched_episodes")
      .upsert(rows.slice(i, i + 250), { onConflict: "user_id,episode_id", ignoreDuplicates: true });
    if (error) throw error;
  }
  return rows.length;
}

/**
 * Applies the user's personal reaction to specific episodes (only
 * where we have a confident mapping — see importParser.js). Only
 * touches rows that already exist (episode must be marked watched).
 */
async function applyEmotionLog(supabase, userId, cachedEpisodes, emotionLog) {
  if (!emotionLog || emotionLog.length === 0) return;

  const byKey = {};
  cachedEpisodes.forEach((ep) => { byKey[`${ep.season_number}-${ep.episode_number}`] = ep; });

  for (const entry of emotionLog) {
    if (!entry.reaction) continue;
    const ep = byKey[`${entry.season}-${entry.episode}`];
    if (!ep) continue;
    await supabase.from("watched_episodes").update({ reaction: entry.reaction }).eq("user_id", userId).eq("episode_id", ep.id);
  }
}

/**
 * Fills in the first N cached episodes as watched (existing
 * count-based approach), skipping any that are already marked —
 * never overwrites a real date with "now".
 */
async function markProgress(supabase, userId, cachedEpisodes, episodesSeenCount) {
  const toMark = cachedEpisodes.slice(0, episodesSeenCount);
  if (toMark.length === 0) return 0;

  const rows = toMark.map((ep) => ({
    user_id: userId,
    episode_id: ep.id,
    source: "import_tvtime",
  }));

  const { error } = await supabase
    .from("watched_episodes")
    .upsert(rows, { onConflict: "user_id,episode_id", ignoreDuplicates: true });
  if (error) throw error;
  return rows.length;
}

/**
 * Full pipeline for one show: fetch from TMDB, cache, mark progress
 * (exact log first, count-based fallback second), apply reactions,
 * and set the right watchlist status (completed vs up_to_date vs
 * left as watching).
 */
async function syncShowProgress(supabase, { userId, showRowId, tmdbId, episodesSeenCount, episodeLog, emotionLog, source }) {
  const { episodes, showStatus } = await fetchAllEpisodes(tmdbId);
  const cached = await cacheEpisodes(supabase, showRowId, episodes);

  // Both can contribute real marks for the same show (an exact Trakt/
  // TV-Time-log date for some episodes, a count-based guess filling in
  // the rest) — summed rather than just reporting one, otherwise a
  // Trakt sync (episodesSeenCount always 0, since every watch already
  // has a real date) always reported 0 marked even when applyEpisodeLog
  // actually wrote rows.
  const logMarkedCount = await applyEpisodeLog(supabase, userId, cached, episodeLog, source);
  const progressMarkedCount = await markProgress(supabase, userId, cached, episodesSeenCount);
  const markedCount = logMarkedCount + progressMarkedCount;
  await applyEmotionLog(supabase, userId, cached, emotionLog);

  const showHasEnded = showStatus === "Ended" || showStatus === "Canceled";
  const watchedEverything = cached.length > 0 && episodesSeenCount >= cached.length;

  if (watchedEverything) {
    const newStatus = showHasEnded ? "completed" : "up_to_date";
    await supabase
      .from("user_watchlist")
      .update({ status: newStatus })
      .eq("user_id", userId)
      .eq("show_id", showRowId)
      .neq("status", "dropped"); // don't resurrect a show the user explicitly dropped
  }

  return { totalEpisodes: cached.length, markedCount, showStatus };
}

module.exports = { tmdbFetch, fetchSeasonList, fetchShowMeta, fetchAllEpisodes, cacheEpisodes, markProgress, syncShowProgress };
