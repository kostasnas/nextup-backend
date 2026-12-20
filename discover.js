// discover.js
// Provider-aware "Top Shows" discovery, proxied through the backend
// so the TMDB key doesn't need to live in the client bundle for this
// feature — with a simple in-memory cache, since "Top Netflix shows
// in Greece" is identical for every user in that region, there's no
// reason to hit TMDB freshly per request.

const TMDB_BASE = "https://api.themoviedb.org/3";
const { throttle } = require("./tmdbThrottle");

const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12h — provider catalogs and popularity lists don't meaningfully change minute to minute
const cache = new Map(); // key -> { data, expiresAt }

function getCached(key) {
  const entry = cache.get(key);
  if (!entry || entry.expiresAt < Date.now()) return null;
  return entry.data;
}
function setCached(key, data) {
  cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

async function tmdbGet(path) {
  const apiKey = process.env.TMDB_API_KEY;
  const url = `${TMDB_BASE}${path}${path.includes("?") ? "&" : "?"}api_key=${apiKey}`;
  return throttle(async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`TMDB request failed (${res.status})`);
    return res.json();
  });
}

/**
 * Returns the streaming providers TMDB considers "popular" for a
 * region — used to build the filter chips. Deliberately NOT
 * hardcoding provider IDs (Netflix=8 is stable, but others vary by
 * region/source), so the chips and their IDs always match what TMDB
 * actually recognizes right now.
 */
async function getWatchProviders(region = "US") {
  const cacheKey = `providers:${region}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await tmdbGet(`/watch/providers/tv?watch_region=${region}`);
  const providers = (data.results || [])
    .filter((p) => p.display_priorities && p.display_priorities[region] !== undefined)
    .sort((a, b) => (a.display_priorities[region] ?? 999) - (b.display_priorities[region] ?? 999))
    .slice(0, 10)
    .map((p) => ({ id: p.provider_id, name: p.provider_name, logoPath: p.logo_path }));

  setCached(cacheKey, providers);
  return providers;
}

/**
 * Where a SPECIFIC show can be watched (via subscription) in a given
 * region — for the "Where to watch" section on Show Detail. Purely
 * informational, no affiliate links. Different from getWatchProviders
 * above, which lists ALL providers available in a region for
 * Explore's filter chips — this asks about one particular show.
 */
async function getShowWatchProviders(showId, region = "US") {
  const cacheKey = `showproviders:${showId}:${region}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await tmdbGet(`/tv/${showId}/watch/providers`);
  const regionData = data.results?.[region];

  // flatrate = subscription streaming, which is what "where can I
  // watch this" usually means. Deliberately excludes rent/buy-only
  // listings, so this never implies something is on a subscription
  // when it's actually pay-per-view.
  const providers = (regionData?.flatrate || []).map((p) => ({
    id: p.provider_id,
    name: p.provider_name,
    logoPath: p.logo_path,
  }));

  setCached(cacheKey, providers);
  return providers;
}

// Every way to watch one title in a region, grouped: subscription ("flatrate"), free (free + ad-supported), rent, buy.
// Used by the title pages so a film that is only on rent/buy (or still in cinemas) does not look like "nowhere to watch".
// The flat lists above stay as they are (they feed the Explore badges and filters, which care about subscriptions only).
async function getWatchProviderGroups(type, id, region = "US") {
  const cacheKey = `providergroups:${type}:${id}:${region}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;
  const data = await tmdbGet(`/${type === "movie" ? "movie" : "tv"}/${id}/watch/providers`);
  const r = data.results?.[region] || {};
  const map = (list) => (list || []).map((p) => ({ id: p.provider_id, name: p.provider_name, logoPath: p.logo_path }));
  const seen = new Set();
  const dedupe = (list) => list.filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true)));
  const flatrate = dedupe(map(r.flatrate));
  const free = dedupe([...map(r.free), ...map(r.ads)]);
  const rent = dedupe(map(r.rent));
  const buy = dedupe(map(r.buy));
  const groups = { flatrate, free, rent, buy };
  setCached(cacheKey, groups);
  return groups;
}

async function getMovieWatchProviders(movieId, region = "US") {
  const cacheKey = `movieproviders:${movieId}:${region}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await tmdbGet(`/movie/${movieId}/watch/providers`);
  const regionData = data.results?.[region];

  const providers = (regionData?.flatrate || []).map((p) => ({
    id: p.provider_id,
    name: p.provider_name,
    logoPath: p.logo_path,
  }));

  setCached(cacheKey, providers);
  return providers;
}

/**
 * The show's 16:9 backdrop image path — for the cinematic widget
 * (Widget 3), which needs a landscape banner rather than the vertical
 * poster. The `shows` table doesn't store backdrop_path today, so
 * this is fetched live from TMDB and cached like everything else
 * here (a show's backdrop essentially never changes).
 */
async function getShowBackdrop(showId) {
  const cacheKey = `backdrop:${showId}`;
  const cached = getCached(cacheKey);
  if (cached !== null) return cached;

  const data = await tmdbGet(`/tv/${showId}`);
  const backdropPath = data.backdrop_path || null;

  setCached(cacheKey, backdropPath);
  return backdropPath;
}

/**
 * The show's current poster path, fetched live from TMDB. The `shows`
 * row stores poster_path once (at add time), so a show added before
 * TMDB had artwork keeps an empty poster forever; refresh-poster uses
 * this to fill it in later.
 */
async function getShowPoster(showId) {
  const data = await tmdbGet(`/tv/${showId}`);
  return data.poster_path || null;
}

/**
 * Direct movie lookup by TMDB id — no search/matching involved, so
 * unlike searchMovie() in tmdbMatcher.js there's no ambiguity to
 * resolve. Used by the Bingers importer, which already has a
 * confident tmdb_id per movie from the export itself and just needs
 * the poster/overview/release date to store alongside it.
 */
async function getMovieDetails(movieId) {
  const cacheKey = `movie:${movieId}`;
  const cached = getCached(cacheKey);
  if (cached !== null) return cached;

  const data = await tmdbGet(`/movie/${movieId}`);
  const details = {
    title: data.title,
    posterPath: data.poster_path || null,
    releaseDate: data.release_date || null,
    runtime: data.runtime || null,
    overview: data.overview || null,
  };

  setCached(cacheKey, details);
  return details;
}

/**
 * "Top shows" for a region, optionally filtered to a specific
 * streaming provider. watch_monetization_type=flatrate excludes
 * rent/buy-only titles — otherwise a "Netflix" filter could surface
 * shows only available to purchase there, not actually streamable
 * with a subscription.
 */
async function getTopShows({ region = "US", providerId = null } = {}) {
  const cacheKey = `top2:${region}:${providerId || "all"}`; // top2: platform picks are now best-rated, not most popular
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = providerId
    ? await tmdbGet(`/discover/tv?watch_region=${region}&with_watch_providers=${providerId}&watch_monetization_type=flatrate&sort_by=vote_average.desc&vote_count.gte=500`)
    : await tmdbGet(`/tv/popular`);

  const shows = (data.results || []).slice(0, 20);
  setCached(cacheKey, shows);
  return shows;
}

/**
 * "Top shows for you": picks by what this person already watches.
 * Takes the genres of their most recently added watching/completed shows, asks TMDB discover for well-rated shows in
 * those genres (on the chosen platform if there is one), drops everything already on their lists and ranks what is
 * left by how many of their favourite genres it matches. Someone with fewer than 3 such shows gets the generic list.
 * `rows`: [{ status, tmdbId }] for every show on the user's lists, newest first.
 */
const FOR_YOU_TTL_MS = 30 * 60 * 1000; // short: the lists change as they track more
// Already-computed list for this person, if any: lets the route answer without first reading their whole watchlist.
function peekPersonalTopShows({ userId, region = "US", providerId = null }) {
  const hit = cache.get(`foryou:${userId}:${region}:${providerId || "all"}`);
  return hit && hit.expiresAt > Date.now() ? hit.data : null;
}

async function getPersonalTopShows({ userId, region = "US", providerId = null, rows = [] }) {
  const cacheKey = `foryou:${userId}:${region}:${providerId || "all"}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.data;

  const owned = new Set(rows.map((r) => r.tmdbId));
  const seeds = rows.filter((r) => r.status === "watching" || r.status === "completed").slice(0, 8);
  if (seeds.length < 3) return getTopShows({ region, providerId });

  // Genres per seed show (cached per show — they do not change).
  const genreLists = await Promise.all(seeds.map(async (r) => {
    const key = `tvgenres:${r.tmdbId}`;
    let g = getCached(key);
    if (!g) {
      try {
        const d = await tmdbGet(`/tv/${r.tmdbId}`);
        g = (d.genres || []).map((x) => x.id);
        setCached(key, g);
      } catch { g = []; }
    }
    return g;
  }));
  const weight = new Map();
  for (const g of genreLists) for (const id of g) weight.set(id, (weight.get(id) || 0) + 1);
  const top = [...weight.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (top.length === 0) return getTopShows({ region, providerId });

  const provider = providerId ? `&watch_region=${region}&with_watch_providers=${providerId}&watch_monetization_type=flatrate` : "";
  const base = `/discover/tv?with_genres=${top.map(([id]) => id).join("|")}&sort_by=popularity.desc&vote_average.gte=7&vote_count.gte=300${provider}`;
  const pages = await Promise.all([1, 2, 3].map((p) => tmdbGet(`${base}&page=${p}`).catch(() => ({ results: [] }))));
  const seen = new Set();
  const scored = [];
  pages.forEach((pg, pi) => (pg.results || []).forEach((show, i) => {
    if (owned.has(show.id) || seen.has(show.id)) return;
    seen.add(show.id);
    const match = (show.genre_ids || []).reduce((n, id) => n + (weight.get(id) || 0), 0);
    scored.push({ show, match, order: pi * 100 + i });
  }));
  scored.sort((a, b) => b.match - a.match || a.order - b.order);
  const shows = scored.slice(0, 20).map((x) => x.show);
  if (shows.length === 0) return getTopShows({ region, providerId });
  cache.set(cacheKey, { data: shows, expiresAt: Date.now() + FOR_YOU_TTL_MS });
  return shows;
}

/**
 * Weekly trending shows — TMDB's own algorithm, not region-specific
 * (the endpoint doesn't accept a watch_region param), so a single
 * global cache entry serves every user regardless of country.
 */
async function getTrending() {
  const cacheKey = "trending";
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await tmdbGet(`/trending/tv/week`);
  const shows = (data.results || []).slice(0, 20);
  setCached(cacheKey, shows);
  return shows;
}

/**
 * The full TV genre list — essentially static (TMDB adds/renames
 * genres extremely rarely), so this is the safest thing to cache of
 * everything here. One global entry, same 12h TTL as the rest for
 * simplicity rather than a separate longer-lived cache.
 */
async function getGenres() {
  const cacheKey = "genres";
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await tmdbGet(`/genre/tv/list`);
  const genres = data.genres || [];
  setCached(cacheKey, genres);
  return genres;
}

/**
 * A cast/crew member's profile for the "tap an actor" card on Show
 * Detail — photo, biography and their known-for filmography (movies
 * and TV combined, biggest roles first). A person's bio/filmography
 * changes rarely, so this is cached like everything else here.
 */
async function getPersonDetails(personId) {
  const cacheKey = `person:${personId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const data = await tmdbGet(`/person/${personId}?append_to_response=combined_credits`);

  // "Known for" = the roles they're actually known for, not the most popular titles they ever
  // passed through. Sorting by popularity alone put one-episode guest spots (Seinfeld, ER) ahead
  // of a lead role, so each credit is weighted by how big the part was: episode count for TV,
  // billing order for movies. Talk/news shows and playing themselves don't count as roles.
  const SELF = /^(self|himself|herself|themselves|narrator \(voice\))\b/i;
  const merged = new Map(); // same show can appear once per character
  for (const c of data.combined_credits?.cast || []) {
    if (!c.poster_path) continue; // drop credits with no artwork — nothing useful to show
    if ((c.genre_ids || []).some((g) => g === 10767 || g === 10763)) continue; // talk / news
    if (SELF.test(c.character || "")) continue;
    const key = `${c.media_type}-${c.id}`;
    const prev = merged.get(key);
    if (prev) {
      prev.episode_count = (prev.episode_count || 0) + (c.episode_count || 0);
      if (c.order != null && (prev.order == null || c.order < prev.order)) prev.order = c.order;
    } else merged.set(key, { ...c });
  }
  const roleWeight = (c) => {
    if (c.media_type === "tv") {
      const n = c.episode_count || 0;
      return n >= 10 ? 1 : n >= 4 ? 0.6 : 0.15;
    }
    if (c.order == null) return 0.4;
    return c.order <= 2 ? 1 : c.order <= 6 ? 0.6 : 0.25;
  };
  const score = (c) => roleWeight(c) * (1 + Math.log10(1 + (c.popularity || 0)));
  const credits = [...merged.values()]
    .sort((a, b) => score(b) - score(a))
    .slice(0, 20)
    .map((c) => ({
      id: c.id,
      mediaType: c.media_type, // "movie" | "tv"
      title: c.media_type === "movie" ? c.title : c.name,
      posterPath: c.poster_path,
      character: c.character || null,
      year: (c.release_date || c.first_air_date || "").slice(0, 4) || null,
    }));

  const person = {
    id: data.id,
    name: data.name,
    biography: data.biography || "",
    profilePath: data.profile_path || null,
    birthday: data.birthday || null,
    placeOfBirth: data.place_of_birth || null,
    knownForDepartment: data.known_for_department || null,
    credits,
  };

  setCached(cacheKey, person);
  return person;
}

module.exports = { getWatchProviders, getShowWatchProviders, getMovieWatchProviders, getShowBackdrop, getShowPoster, getMovieDetails, getTopShows, getPersonalTopShows, peekPersonalTopShows, getWatchProviderGroups, getTrending, getGenres, getPersonDetails };
