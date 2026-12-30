// server.js — Nextup/Scenera backend
require("./instrument.js"); // Sentry — must load before anything else
const Sentry = require("@sentry/node");
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const AdmZip = require("adm-zip");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const { createClient } = require("@supabase/supabase-js");
const { parseGdprExport } = require("./importParser");
const { parseBingersExport } = require("./bingersParser");
const { parseMovieParadiseExport } = require("./movieParadiseParser");
const { parseSimklExport } = require("./simklParser");
const { parseSofaTimeExport } = require("./sofaTimeParser");
const { parseTraktExport } = require("./traktParser");
const { parseLetterboxdExport } = require("./letterboxdParser");
const { reportImportIssue } = require("./importAlert");
const { parseImdbRatingsExport } = require("./imdbParser");
const { matchShows, matchShow, searchShow, searchMovie, matchMovie, matchMovieStrict, findByImdbId, findShowByTvdbId, getShowDetails } = require("./tmdbMatcher");
const { syncShowProgress, fetchAllEpisodes, cacheEpisodes, fetchShowMeta, fetchSeasonList } = require("./episodeSync");
const { getOrCreateInviteCode, findInviterByCode } = require("./invites");
const { sendFriendRequest, listFriends, acceptFriendRequest, declineFriendRequest, removeFriend, getFriendFavorites, getFriendWatching } = require("./friends");
const { sendMessage, getMessages, deleteMessage, markDelivered } = require("./messages");
const { getComments, getCommentCountsForShow, addComment, deleteComment, toggleCommentLike, getEpisodeContext, getMovieComments, addMovieComment, getMovieContext, getMovieCommentCount } = require("./episodeComments");
const { translateComment } = require("./commentTranslate");
const { fixTitle } = require("./searchFix");
const { forEachConcurrent } = require("./concurrency");
// Imports are paced so a big history (tens of thousands of titles) doesn't swamp the database: on 24 Dec 2026
// a 488-show import pushed the free-plan database (0.5 GB) out of memory and the app went down for ~15 minutes.
const MOVIE_IMPORT_CONCURRENCY = 6;
const SHOW_IMPORT_PAUSE_MS = 120; // after each show of an import
const importPause = () => new Promise((r) => setTimeout(r, SHOW_IMPORT_PAUSE_MS));
const { getMovieWatchlist, setMovieStatus, updateMovieEntry, removeMovie } = require("./movies");
const { fillMovieCollection, getSagas } = require("./movieCollections");
const { getFavoriteCharacters, addFavoriteCharacter, removeFavoriteCharacter, getCharacterVoteCounts } = require("./favoriteCharacters");
const { buildAccountExport, buildExportZip } = require("./accountExport");
const { mountReleaseCards } = require("./releaseCards");
const { listFeatureRequests, createFeatureRequest, toggleVote, addReply } = require("./featureRequests");
const { logRewatch, removeRewatch, getRewatchCountsForShow } = require("./episodeRewatches");
const watchAgain = require("./watchAgain");
const { getEmotionCountsForShow } = require("./episodeEmotions");
const { createConnectUrl, handleCallback, disconnectTrakt, getTraktStatus } = require("./traktAuth");
const { syncAllTraktUsers } = require("./traktSync");
const { findUserByEmail, findUserByUsername, getSignupRank, getPioneerNumber, getStatsRows, getPool } = require("./db");
const { buildOverview, buildYear, buildMonth, buildRewind, topPercent, RANK_SQL } = require("./statsOverview");
const { getShowCommunityRating } = require("./showRatings");
const { createNotification, syncImportReviewNotification, notifyEpisodeWatchersOfComment, notifyMovieWatchersOfComment, listNotifications, getUnreadCount, markAllRead, markRead, markManyRead, clearRead, purgeOldRead } = require("./notifications");
const { runSmokeTest: runCommsSmokeTest } = require("./commsuni");
const { pollNotifications: pollCommsNotifications } = require("./commsFeed");
const { mountComms } = require("./commsBoard");
const { mountCommsWrite } = require("./commsWrite");

const app = express();

// Safety net: an unhandled promise rejection anywhere in the process
// (not just inside an Express request) crashes the whole Node process
// by default from Node 15+ — this is exactly what took the backend
// down before (express-rate-limit rejecting outside asyncHandler's
// try/catch, via the trust-proxy issue fixed below). Reporting to
// Sentry and NOT exiting keeps the server alive so one bad rejection
// can't take down every route/user at once. This is a backstop, not
// a substitute for fixing the actual source — every occurrence here
// should still get investigated and wrapped properly at its origin,
// the way we did for express-rate-limit (trust proxy) and
// tmdbThrottle.js's drainQueue().
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
  Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)));
});

// Render sits behind a reverse proxy — without this, express-rate-limit
// throws on the X-Forwarded-For header it sees, as an unhandled
// rejection that crashes the whole process (not just the one route).
// "1" trusts only the immediate proxy hop (Render itself), not an
// arbitrary chain of forwarded headers.
app.set("trust proxy", 1);
app.use(helmet());

// CORS goes BEFORE the rate limiter so a 429 still carries CORS headers —
// otherwise the browser reports a rate-limited request as a bare
// "Failed to fetch" instead of the real error.
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin) || PREVIEW_ORIGIN.test(origin)) return callback(null, true);
    // Refuse quietly: the browser blocks the request anyway, and throwing here sent every crawler's visit to Sentry as an error.
    return callback(null, false);
  },
}));

// Catches abuse/flooding across every endpoint, not just AI chat —
// generous enough that no real user should ever hit it in normal use.
// The stricter aiChatRateLimiter below still applies on top of this
// for that one specifically expensive route.
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests — please slow down and try again later." },
}));
// Capacitor's Android WebView (no custom hostname/androidScheme set
// in capacitor.config.json) loads the app from https://localhost, so
// that's the Origin header every real request from the app carries.
// http://localhost:5173 is Vite's dev server, kept so local `npm run
// dev` testing keeps working. Requests with no Origin header at all
// (native HTTP clients, curl, server-to-server, cron pings) are
// allowed through — CORS is a browser-enforced mechanism and doesn't
// meaningfully restrict non-browser callers anyway, and every
// data-mutating route still requires a valid Supabase JWT regardless
// of origin.
// "null" is added for the local broadcast-test-tool.html — browsers
// send the literal string "null" as Origin when a page is opened
// directly from disk (file://) rather than served over http(s). Only
// relevant for that one local testing tool; every real request from
// the Scenera app itself still comes from https://localhost.
//
// https://scenera-web.vercel.app is the web/PWA build's real deployed
// origin — added once that build started making real browser fetches
// here, which (unlike the Android WebView) are actually subject to
// CORS enforcement.
// Vercel branch previews of the web app (e.g. scenera-web-git-christmas-preview-...vercel.app).
// Pinned to this team's slug, so only previews of our own project match.
const PREVIEW_ORIGIN = /^https:\/\/scenera-web-git-[a-z0-9-]+-kostas-projects-76455284\.vercel\.app$/;
const ALLOWED_ORIGINS = ["https://localhost", "http://localhost:5173", "null", "https://scenera-web.vercel.app", "https://scenera.online", "https://www.scenera.online"];

// /share-card takes a card picture (a few MB), so it has its own larger body limit (shareCards.js).
app.use((req, res, next) => (req.path === "/share-card" ? next() : express.json()(req, res, next)));
// Failed import uploads: developer push, kept in import_failures, and the person told we are on it (importFailures.js).
app.use((req, res, next) => require("./importFailures").watchImportFailures(supabase, (...a) => sendPushToUser(...a))(req, res, next)); // supabase and sendPushToUser are set further down

// Two separate instances since the two import paths have very
// different realistic sizes. Individual TV Time CSV exports are a
// few MB at most even for a heavy watch history; the full "download
// all my data" GDPR zip bundles 50+ files and can be much larger.
// Without an explicit limit, multer's memoryStorage will happily
// buffer an arbitrarily large upload straight into RAM on Render's
// free tier — the same kind of unbounded-resource risk that took the
// whole process down before, just via a different door.
const uploadCsv = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB per individual CSV field
});
const uploadZip = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 150 * 1024 * 1024 }, // 150MB for the full GDPR export zip
});

// Supabase sits behind Cloudflare, which now and then answers a single request with a 502/503/504 page. That reached users as
// "Couldn't load episodes right now". Reads (GET/HEAD) are safe to repeat, so they get up to two more tries; writes are never repeated.
async function supabaseFetch(input, init) {
  const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return fetch(input, init);
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(input, init);
      if (![502, 503, 504].includes(res.status) || attempt >= 2) return res;
    } catch (e) {
      if (attempt >= 2) throw e;
    }
    await new Promise((r) => setTimeout(r, 300 * (attempt + 1) ** 2)); // 300 ms, then 1.2 s
  }
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  { global: { fetch: supabaseFetch } }
);

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing Authorization header" });

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    console.warn(`requireAuth rejected token: ${error?.status || ""} ${error?.code || ""} ${error?.message || "no user"}`);
    // `code` (e.g. session_not_found, bad_jwt, session_expired) is Supabase's own
    // machine-readable reason — safe to expose, and it tells us whether the
    // session was revoked server-side vs. the token simply expired.
    return res.status(401).json({ error: "Invalid or expired session", code: error?.code || error?.name || "no_user" });
  }

  req.userId = data.user.id;
  req.userEmail = data.user.email;
  req.userTz = data.user.user_metadata?.acquisition?.tz || null; // the phone's reported time zone, if any
  // So an error in Sentry says whose request it was (id only, never the email).
  try { Sentry.getIsolationScope().setUser({ id: data.user.id }); } catch { /* never break a request over this */ }
  next();
}

app.get("/", async (req, res) => {
  // Touches the database on every health check — this is also what
  // keeps the free-tier Supabase project from auto-pausing after 7
  // days with no activity (the old static "ok" response never
  // touched it at all). A DB hiccup here doesn't fail the health
  // check itself — the server process is still genuinely up — but
  // it's logged so it's visible if it keeps happening.
  try {
    await supabase.from("shows").select("id").limit(1);
    res.json({ status: "ok", service: "nextup-backend" });
  } catch (e) {
    console.error("Health check DB ping failed:", e.message);
    res.json({ status: "ok", service: "nextup-backend", db: "unreachable" });
  }
});

const { getWatchProviders, getShowWatchProviders, getMovieWatchProviders, getShowBackdrop, getShowPoster, getMovieDetails, getTopShows, getPersonalTopShows, peekPersonalTopShows, getWatchProviderGroups, getTrending, getGenres, getPersonDetails } = require("./discover");
const { getRottenTomatoesRating } = require("./rottenTomatoes");
const { getMovieCommunityRating } = require("./movieRatings");
const { getFriendsActivityFeed, getFriendsSummary } = require("./feed");

// Streaming-provider-aware "Top Shows" — public, cached, no auth
// needed since results are identical for everyone in the same
// region. Proxied through here instead of calling TMDB directly from
// the app so the API key doesn't need to live in the client bundle
// for this specific feature.
app.get("/discover/watch-providers", asyncHandler(async (req, res) => {
  const region = (req.query.region || "US").toUpperCase();
  const providers = await getWatchProviders(region);
  res.json(providers);
}));

// Where a specific show can be streamed — for the "Where to watch"
// section on Show Detail. Public, cached, no auth needed (same
// reasoning as above).
app.get("/shows/:id/watch-providers", asyncHandler(async (req, res) => {
  const region = (req.query.region || "US").toUpperCase();
  if (req.query.groups) return res.json(await getWatchProviderGroups("tv", req.params.id, region));
  const providers = await getShowWatchProviders(req.params.id, region);
  res.json(providers);
}));

app.get("/movies/:id/watch-providers", asyncHandler(async (req, res) => {
  const region = (req.query.region || "US").toUpperCase();
  if (req.query.groups) return res.json(await getWatchProviderGroups("movie", req.params.id, region));
  const providers = await getMovieWatchProviders(req.params.id, region);
  res.json(providers);
}));

// Batch version of the two /watch-providers routes above, for the
// "Where to Stream" filter on the person's own Watchlist (both shows
// and movies) — fetching one title at a time from the client would be
// one request per watchlist row. getShowWatchProviders/
// getMovieWatchProviders are already cached per title+region for 12h
// (see discover.js), so this just fans out concurrently through that
// same cache rather than adding a second one here.
//
// Deliberately returns raw providerIds per title rather than doing the
// "is this on one of my services" filtering here — the person's chosen
// services live in their own Supabase user_metadata (same pattern as
// theme/accent/language, see i18n.jsx), which this endpoint has no
// reason to know about; the frontend already has it from the session
// and does the matching client-side.
// "Remaining: N episodes · ~X hours" for the shows the person is watching: aired (air_date up to
// today), non-special, not yet watched. Shows whose episode list was never synced simply have
// nothing here, so no number is shown rather than a wrong one. Uses the show's average runtime
// (TMDB), with a typical 42 minutes when TMDB has none.
app.get("/watchlist/remaining", requireAuth, asyncHandler(async (req, res) => {
  const DEFAULT_EPISODE_MINUTES = 42;
  const today = new Date().toISOString().slice(0, 10);

  // Counted in the database in one query. It used to read every episode of every show and every watched episode
  // through the REST client, 1,000 rows at a time, and timed out for people with big libraries.
  const { rows } = await getPool().query(
    `select e.show_id,
            (count(*) filter (where e.air_date <= $2::date))::int as remaining,
            (count(*) filter (where e.air_date <= $2::date) * coalesce(max(s.avg_episode_runtime), $3))::int as minutes,
            (count(*) filter (where e.air_date > $2::date))::int as upcoming
       from user_watchlist uw
       join shows s on s.id = uw.show_id
       join episodes e on e.show_id = uw.show_id
      where uw.user_id = $1 and uw.status = 'watching'
        and e.season_number > 0 and e.air_date is not null
        and not exists (select 1 from watched_episodes we where we.user_id = $1 and we.episode_id = e.id)
      group by e.show_id`, [req.userId, today, DEFAULT_EPISODE_MINUTES]);
  const out = {};
  for (const r of rows) {
    const o = { remaining: r.remaining, minutes: r.minutes };
    if (r.upcoming > 0) o.upcoming = r.upcoming;
    if (r.remaining > 0 || r.upcoming > 0) out[r.show_id] = o;
  }
  res.json(out);
}));

app.get("/watchlist/availability", requireAuth, asyncHandler(async (req, res) => {
  const region = (req.query.region || "US").toUpperCase();

  const [{ data: showRows, error: showErr }, { data: movieRows, error: movieErr }] = await Promise.all([
    supabase.from("user_watchlist").select("shows(tmdb_id)").eq("user_id", req.userId).in("status", ["planned", "watching"]),
    supabase.from("user_movie_watchlist").select("movies(tmdb_id)").eq("user_id", req.userId).eq("status", "planned"),
  ]);
  if (showErr) throw showErr;
  if (movieErr) throw movieErr;

  const showTmdbIds = [...new Set((showRows || []).map((r) => r.shows?.tmdb_id).filter(Boolean))];
  const movieTmdbIds = [...new Set((movieRows || []).map((r) => r.movies?.tmdb_id).filter(Boolean))];

  const CONCURRENCY = 8;
  async function fetchAll(ids, fetcher, type) {
    const out = {};
    for (let i = 0; i < ids.length; i += CONCURRENCY) {
      const batch = ids.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (id) => {
          try {
            const providers = await fetcher(id, region);
            out[id] = providers.map((p) => p.id);
          } catch (e) {
            console.error(`watchlist/availability: failed to fetch ${type} ${id}:`, e.message);
            out[id] = [];
          }
        })
      );
    }
    return out;
  }

  const [showProviders, movieProviders] = await Promise.all([
    fetchAll(showTmdbIds, getShowWatchProviders, "show"),
    fetchAll(movieTmdbIds, getMovieWatchProviders, "movie"),
  ]);

  res.json({ shows: showProviders, movies: movieProviders });
}));

// Streaming availability for an arbitrary batch of titles (Explore rows
// and genre/theme results) — same raw providerIds-per-title shape as
// /watchlist/availability, but for ids the caller passes in rather than
// the user's own watchlist. Public (TMDB provider data isn't per-user,
// same as the watch-providers routes above), capped per type so it can't
// be used to fan out unbounded TMDB calls; results come from the same
// 12h cache in discover.js.
app.get("/discover/availability", asyncHandler(async (req, res) => {
  const region = (req.query.region || "US").toUpperCase();
  const MAX_IDS = 60;
  const parseIds = (raw) => [...new Set(String(raw || "").split(",").map((s) => parseInt(s, 10)).filter((n) => Number.isInteger(n) && n > 0))].slice(0, MAX_IDS);
  const tvIds = parseIds(req.query.tv);
  const movieIds = parseIds(req.query.movie);

  const CONCURRENCY = 8;
  async function fetchAll(ids, fetcher, type) {
    const out = {};
    for (let i = 0; i < ids.length; i += CONCURRENCY) {
      const batch = ids.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (id) => {
          try {
            const providers = await fetcher(id, region);
            out[id] = providers.map((p) => p.id);
          } catch (e) {
            console.error(`discover/availability: failed to fetch ${type} ${id}:`, e.message);
            out[id] = [];
          }
        })
      );
    }
    return out;
  }

  const [shows, movies] = await Promise.all([
    fetchAll(tvIds, getShowWatchProviders, "show"),
    fetchAll(movieIds, getMovieWatchProviders, "movie"),
  ]);
  res.json({ shows, movies });
}));

// Actor/cast-member detail card — photo, bio, filmography. Public,
// cached, no auth needed (same reasoning as the watch-providers routes).
app.get("/people/:id", asyncHandler(async (req, res) => {
  const person = await getPersonDetails(req.params.id);
  res.json(person);
}));

// Scenera's own aggregate rating for a show — public, no auth needed,
// not cached since it's a cheap aggregate query and changes as people
// rate the show.
app.get("/shows/:id/community-rating", asyncHandler(async (req, res) => {
  const rating = await getShowCommunityRating(req.params.id);
  res.json(rating);
}));

// Rotten Tomatoes score (via OMDb, see rottenTomatoes.js) — public,
// cached, no auth needed. Always returns 200 with null fields instead
// of erroring when OMDB_API_KEY isn't set or a title has no RT score,
// since this is a nice-to-have badge the rest of Show/Movie Detail
// should never depend on.
app.get("/shows/:id/rotten-tomatoes", asyncHandler(async (req, res) => {
  const result = await getRottenTomatoesRating(req.params.id, "tv");
  res.json(result || { score: null, imdbRating: null, imdbId: null });
}));

app.get("/movies/:id/rotten-tomatoes", asyncHandler(async (req, res) => {
  const result = await getRottenTomatoesRating(req.params.id, "movie");
  res.json(result || { score: null, imdbRating: null, imdbId: null });
}));

// Scenera's own aggregate rating for a movie — public, no auth
// needed, movie-side equivalent of /shows/:id/community-rating above.
// Public emotion tally for a movie (counts per reaction across all users).
app.get("/movies/:id/emotion-counts", asyncHandler(async (req, res) => {
  const { rows } = await getPool().query(
    `select umw.reaction, count(*)::int as count
       from user_movie_watchlist umw join movies m on m.id = umw.movie_id
      where m.tmdb_id = $1 and umw.reaction is not null group by umw.reaction`, [req.params.id]);
  res.json(Object.fromEntries(rows.map((r) => [r.reaction, r.count])));
}));

app.get("/movies/:id/community-rating", asyncHandler(async (req, res) => {
  const rating = await getMovieCommunityRating(req.params.id);
  res.json(rating);
}));

// Public per-episode comments — visible to every Scenera user, not
// just friends. Free for everyone; this is the community/discussion
// feature, not a Pro perk.
app.get("/shows/:id/comment-counts", requireAuth, asyncHandler(async (req, res) => {
  const counts = await getCommentCountsForShow(req.params.id);
  res.json(counts);
}));

app.get("/shows/:id/rewatch-counts", requireAuth, asyncHandler(async (req, res) => {
  const counts = await getRewatchCountsForShow(req.userId, req.params.id);
  res.json(counts);
}));

// Public "Emotion Vote" tally — see episodeEmotions.js. Same
// auth-required-but-not-user-scoped convention as comment-counts
// above (the data itself is global, counting every user's reaction).
app.get("/shows/:id/emotion-counts", requireAuth, asyncHandler(async (req, res) => {
  const counts = await getEmotionCountsForShow(req.params.id);
  res.json(counts);
}));

// Trakt OAuth connect flow — "Auto-Tracking (Scrobbling)". See
// traktAuth.js for the full flow explanation.
app.get("/trakt/connect", requireAuth, asyncHandler(async (req, res) => {
  const url = await createConnectUrl(supabase, req.userId);
  res.json({ url });
}));

// TEMPORARY — diagnosing the "client_id is required" error Kostas hit
// testing the real Connect button. Shows exactly what client_id value
// the server actually has for TRAKT_CLIENT_ID (masked), to rule out a
// stray whitespace/newline from a clipboard paste on Render. Remove
// once confirmed working.
app.get("/trakt/debug-client-id", asyncHandler(async (req, res) => {
  if (req.query.secret !== process.env.CRON_SECRET) return res.status(401).json({ error: "Unauthorized" });
  const raw = process.env.TRAKT_CLIENT_ID || "";
  res.json({
    length: raw.length,
    trimmedLength: raw.trim().length,
    startsWithMatch: raw.trim().startsWith("5e7BQHL1"),
    endsWithMatch: raw.trim().endsWith("hfAfON4"),
    hasLeadingOrTrailingWhitespace: raw !== raw.trim(),
    hasInternalWhitespace: /\s/.test(raw.trim()),
  });
}));

// TEMPORARY — shows the exact authorize URL createConnectUrl would
// hand to the app right now (no DB write, fake state/verifier), so we
// can inspect it directly instead of guessing what the real Connect
// button produced. Remove once confirmed working.
app.get("/trakt/debug-url", asyncHandler(async (req, res) => {
  if (req.query.secret !== process.env.CRON_SECRET) return res.status(401).json({ error: "Unauthorized" });
  const { getClientId } = require("./traktAuth");
  const crypto = require("crypto");
  const base = process.env.BACKEND_PUBLIC_URL || "https://nextup-backend-ccq7.onrender.com";
  // Real-shaped code_challenge this time (SHA256 of a real verifier,
  // same as the live flow) — a too-short fake one may have been why
  // the first debug URL also errored, independent of client_id.
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: getClientId(),
    redirect_uri: `${base}/trakt/callback`,
    state: "debugstate123",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  res.json({ url: `https://auth.trakt.tv/oauth/authorize?${params}` });
}));

// Public — Trakt redirects the user's browser straight here with no
// Bearer token available, so this route can't use requireAuth; the
// `state` param (created while the user WAS authenticated, above) is
// what recovers which Scenera user this belongs to. Renders a plain
// HTML page since a real browser lands here, not our app's fetch code.
app.get("/trakt/callback", asyncHandler(async (req, res) => {
  const { code, state, error } = req.query;
  if (error) {
    return res.send(`<html><body style="font-family: sans-serif; text-align:center; padding-top:80px;">
      <h2>Trakt connection cancelled</h2><p>You can close this tab and try again from Scenera.</p></body></html>`);
  }
  try {
    await handleCallback(supabase, code, state);
    res.send(`<html><body style="font-family: sans-serif; text-align:center; padding-top:80px;">
      <h2>✅ Trakt connected!</h2><p>You can close this tab and go back to Scenera.</p></body></html>`);
  } catch (e) {
    console.error("Trakt callback failed:", e.message);
    res.send(`<html><body style="font-family: sans-serif; text-align:center; padding-top:80px;">
      <h2>Something went wrong</h2><p>${e.message}</p><p>You can close this tab and try again from Scenera.</p></body></html>`);
  }
}));

app.get("/trakt/status", requireAuth, asyncHandler(async (req, res) => {
  const status = await getTraktStatus(supabase, req.userId);
  res.json(status);
}));

app.delete("/trakt/connection", requireAuth, asyncHandler(async (req, res) => {
  const result = await disconnectTrakt(supabase, req.userId);
  res.json(result);
}));

app.post("/episodes/:id/rewatch", requireAuth, asyncHandler(async (req, res) => {
  const result = await logRewatch(supabase, req.userId, req.params.id);
  // Only a show in "Start watching again" mode reacts to this, and only on its last aired episode.
  let finish = { finished: false };
  try { finish = await watchAgain.finishShowRewatchIfLast(req.userId, req.params.id); }
  catch (e) { console.error("finishShowRewatchIfLast failed:", e.message); }
  res.json({ ...result, ...finish });
}));

// Re-watch for movies, "Watch again later" (movies and shows), "Start watching again" (shows).
const watchAgainRoute = (fn) => asyncHandler(async (req, res) => {
  try { res.json(await fn(req)); }
  catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
});
app.get("/movies/:tmdbId/rewatch", requireAuth, watchAgainRoute((req) => watchAgain.getMovieRewatchInfo(supabase, req.userId, req.params.tmdbId)));
app.post("/movies/:tmdbId/rewatch", requireAuth, watchAgainRoute((req) => watchAgain.logMovieRewatch(supabase, req.userId, req.params.tmdbId)));
app.delete("/movies/:tmdbId/rewatch", requireAuth, watchAgainRoute((req) => watchAgain.removeMovieRewatch(supabase, req.userId, req.params.tmdbId)));
app.put("/movies/:tmdbId/watch-again", requireAuth, watchAgainRoute((req) => watchAgain.setMovieWatchAgain(supabase, req.userId, req.params.tmdbId, !!req.body.on)));
app.get("/shows/:tmdbId/watch-again", requireAuth, watchAgainRoute((req) => watchAgain.getShowWatchAgainInfo(supabase, req.userId, req.params.tmdbId)));
app.put("/shows/:tmdbId/watch-again", requireAuth, watchAgainRoute((req) => watchAgain.setShowWatchAgain(supabase, req.userId, req.params.tmdbId, !!req.body.on)));
app.post("/shows/:tmdbId/start-rewatch", requireAuth, watchAgainRoute((req) => watchAgain.startShowRewatch(supabase, req.userId, req.params.tmdbId)));
app.delete("/shows/:tmdbId/start-rewatch", requireAuth, watchAgainRoute((req) => watchAgain.cancelShowRewatch(supabase, req.userId, req.params.tmdbId)));
app.get("/watch-again/search", requireAuth, asyncHandler(async (req, res) => { res.json(await watchAgain.searchWatchAgainCandidates(req.userId, req.query.q, { kind: ["show", "movie"].includes(req.query.kind) ? req.query.kind : "all", offset: req.query.offset, status: req.query.status })); }));
app.get("/watch-again", requireAuth, asyncHandler(async (req, res) => { res.json(await watchAgain.listWatchAgain(req.userId)); }));
app.get("/stats/rewatches", requireAuth, asyncHandler(async (req, res) => { res.json(await watchAgain.rewatchStats(req.userId)); }));

app.delete("/episodes/:id/rewatch", requireAuth, asyncHandler(async (req, res) => {
  const result = await removeRewatch(supabase, req.userId, req.params.id);
  res.json(result);
}));

// Change when episodes were watched: one episode, or a whole season ({ episodeId } or { showTmdbId, season }).
// date = "YYYY-MM-DD" in the person's own day; stored at noon UTC so it stays on that day in any time zone.
// Not in the future (1 day of slack for time zones), not before the episode aired.
app.patch("/episodes/watched-date", requireAuth, asyncHandler(async (req, res) => {
  const { episodeId, showTmdbId, season, date } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return res.status(400).json({ error: "bad_date" });
  const at = new Date(`${date}T12:00:00Z`);
  if (isNaN(at) || at.getTime() > Date.now() + 36 * 3600e3) return res.status(400).json({ error: "future_date" });
  let eps = [];
  if (episodeId) {
    const { data } = await supabase.from("episodes").select("id, air_date").eq("id", episodeId);
    eps = data || [];
  } else if (showTmdbId && Number.isInteger(Number(season))) {
    const { data: show } = await supabase.from("shows").select("id").eq("tmdb_id", Number(showTmdbId)).maybeSingle();
    if (show) {
      const { data } = await supabase.from("episodes").select("id, air_date").eq("show_id", show.id).eq("season_number", Number(season));
      eps = data || [];
    }
  } else return res.status(400).json({ error: "missing_target" });
  if (!eps.length) return res.status(404).json({ error: "not_found" });
  // Only episodes this person has marked as watched.
  const { data: mine } = await supabase.from("watched_episodes").select("episode_id")
    .eq("user_id", req.userId).in("episode_id", eps.map((e) => e.id));
  const watched = new Set((mine || []).map((r) => r.episode_id));
  const targets = eps.filter((e) => watched.has(e.id));
  if (!targets.length) return res.status(404).json({ error: "not_watched" });
  const tooEarly = targets.filter((e) => e.air_date && date < e.air_date);
  if (episodeId && tooEarly.length) return res.status(400).json({ error: "before_air_date", airDate: tooEarly[0].air_date });
  const ok = targets.filter((e) => !(e.air_date && date < e.air_date)).map((e) => e.id);
  if (!ok.length) return res.status(400).json({ error: "before_air_date" });
  const { error } = await supabase.from("watched_episodes").update({ watched_at: at.toISOString() })
    .eq("user_id", req.userId).in("episode_id", ok);
  if (error) throw error;
  res.json({ updated: ok.length, skipped: targets.length - ok.length, watchedAt: at.toISOString() });
}));

// Movie watchlist — separate from the shows system entirely, since
// movies have no episodes, just planned/watched.
app.get("/movies", requireAuth, asyncHandler(async (req, res) => {
  const list = await getMovieWatchlist(supabase, req.userId);
  res.json(list);
}));

// "Your sagas" on the Movies tab: the franchises the person has movies from, with how many they watched.
app.get("/movies/sagas", requireAuth, asyncHandler(async (req, res) => {
  res.json(await getSagas(supabase, req.userId));
}));

app.post("/movies/watchlist", requireAuth, asyncHandler(async (req, res) => {
  const { tmdb_id, title, poster_path, release_date, runtime, overview, status } = req.body;
  if (!tmdb_id || !title || !status) return res.status(400).json({ error: "tmdb_id, title, and status are required" });
  // keep_existing: a movie that is already on the list keeps its status (the community list adds to "planned" with this,
  // so a movie you already watched is never moved back).
  if (req.body.keep_existing) {
    const { data: mv } = await supabase.from("movies").select("id").eq("tmdb_id", tmdb_id).maybeSingle();
    if (mv) {
      const { data: have } = await supabase.from("user_movie_watchlist").select("status").eq("user_id", req.userId).eq("movie_id", mv.id).maybeSingle();
      if (have) return res.json({ ok: true, movieId: mv.id, kept: have.status });
    }
  }
  const result = await setMovieStatus(supabase, req.userId, { tmdb_id, title, poster_path, release_date, runtime, overview }, status);
  // Learn which franchise this movie belongs to (best effort, after the answer is sent; imports do not go through here).
  fillMovieCollection(supabase, { id: result.movieId, tmdb_id }).catch(() => {});
  res.json(result);
}));

app.patch("/movies/watchlist/:movieId", requireAuth, asyncHandler(async (req, res) => {
  const { status, rating, is_favorite, watched_at, reaction } = req.body;
  const updates = {};
  if (reaction !== undefined) updates.reaction = reaction;
  if (status !== undefined) updates.status = status;
  if (rating !== undefined) updates.rating = rating;
  if (is_favorite !== undefined) updates.is_favorite = is_favorite;
  if (watched_at !== undefined) updates.watched_at = watched_at;
  else if (status !== undefined && status !== "watched") updates.watched_at = null;
  const result = await updateMovieEntry(supabase, req.userId, req.params.movieId, updates);
  res.json(result);
}));

app.delete("/movies/watchlist/:movieId", requireAuth, asyncHandler(async (req, res) => {
  const result = await removeMovie(supabase, req.userId, req.params.movieId);
  res.json(result);
}));

app.get("/favorite-characters", requireAuth, asyncHandler(async (req, res) => {
  const list = await getFavoriteCharacters(supabase, req.userId);
  res.json(list);
}));

app.post("/favorite-characters", requireAuth, asyncHandler(async (req, res) => {
  const { tmdbPersonId, personName, profilePath, sourceType, sourceTmdbId, sourceTitle, characterName, isAnime, showTitle, showTmdbId } = req.body;
  if (!tmdbPersonId || !personName || !sourceType || !sourceTmdbId || !sourceTitle) {
    return res.status(400).json({ error: "tmdbPersonId, personName, sourceType, sourceTmdbId, and sourceTitle are required" });
  }
  const result = await addFavoriteCharacter(supabase, req.userId, { tmdbPersonId, personName, profilePath, sourceType, sourceTmdbId, sourceTitle, characterName, isAnime: !!isAnime, showTitle, showTmdbId });
  res.json(result);
}));

app.delete("/favorite-characters/:sourceType/:sourceTmdbId/:tmdbPersonId", requireAuth, asyncHandler(async (req, res) => {
  const result = await removeFavoriteCharacter(supabase, req.userId, req.params.tmdbPersonId, req.params.sourceType, req.params.sourceTmdbId);
  res.json(result);
}));

// Public "Fictional Character Vote" tally — no auth required, same
// as /roadmap: this is a per-show/movie leaderboard everyone sees,
// not personal data. { [tmdbPersonId]: voteCount }.
app.get("/character-votes/:sourceType/:sourceTmdbId", asyncHandler(async (req, res) => {
  const counts = await getCharacterVoteCounts(supabase, req.params.sourceType, req.params.sourceTmdbId);
  res.json(counts);
}));

// Headline totals for the "Shows · Movies · Hours" stats share card
// (StatsScreen) — "shows" counts distinct shows with at least one
// watched episode (not just added to a list), matching what "hours"
// is actually built from. Aggregated in JS rather than a Postgres
// function, same reasoning as getCharacterVoteCounts above: one
// person's watched_episodes is never large enough for a bespoke RPC
// to be worth it.
app.get("/stats/summary", requireAuth, asyncHandler(async (req, res) => {
  // Used only for the (rare) show where TMDB has never given us an
  // episode_run_time — better to estimate with a typical episode
  // length than to silently under-count that show's hours as zero.
  const DEFAULT_EPISODE_MINUTES = 42;

  // Plain SQL (not supabase-js): the REST client caps a response at 1,000 rows, which
  // silently under-counted anyone with more than 1,000 watched episodes (7,814 episodes
  // showed as 791 hours instead of ~6,100).
  const pool = getPool();
  const [{ rows: epRows }, { rows: movieRows }] = await Promise.all([
    pool.query(
      `select count(distinct e.show_id)::int as shows,
              coalesce(sum(coalesce(s.avg_episode_runtime, $2)), 0)::float as minutes
         from watched_episodes we
         join episodes e on e.id = we.episode_id
         join shows s on s.id = e.show_id
        where we.user_id = $1`, [req.userId, DEFAULT_EPISODE_MINUTES]),
    pool.query(
      `select count(*)::int as count, coalesce(sum(coalesce(m.runtime, 0)), 0)::float as minutes
         from user_movie_watchlist w
         left join movies m on m.id = w.movie_id
        where w.user_id = $1 and w.status = 'watched'`, [req.userId]),
  ]);

  const totalHours = Math.round((epRows[0].minutes + movieRows[0].minutes) / 60);
  res.json({ showsCount: epRows[0].shows, moviesCount: movieRows[0].count, totalHours });
}));

// Rich Stats screen data. Date-based figures only use episodes with a real
// watch date (see statsOverview.isDated); totals use everything.
app.get("/stats/overview", requireAuth, asyncHandler(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(buildOverview(await getStatsRows(req.userId)));
}));

// "My year on screen" share card: the person's totals for one calendar year (default: this year).
app.get("/stats/year", requireAuth, asyncHandler(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const nowYear = new Date().getUTCFullYear();
  const year = req.query.year === undefined ? nowYear : Number.parseInt(req.query.year, 10);
  if (!Number.isInteger(year) || year < 2000 || year > nowYear) return res.status(400).json({ error: "Invalid year" });
  res.json(buildYear(await getStatsRows(req.userId), year));
}));

// "2026 Rewind" stories. For now only the accounts in REWIND_EMAILS (default: the developer's) get it;
// REWIND_OPEN=1 opens it to everyone with no app update needed (the app hides Rewind on 403).
const REWIND_EMAILS = (process.env.REWIND_EMAILS || "knasiovas@gmail.com").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
const rewindAllowed = (email) => process.env.REWIND_OPEN === "1" || REWIND_EMAILS.includes(String(email || "").toLowerCase());
const rankCache = new Map(); // year -> { at, minutes: number[] }  (everyone's minutes, refreshed hourly)
async function yearMinutesOfEveryone(year) {
  const hit = rankCache.get(year);
  if (hit && Date.now() - hit.at < 3600000) return hit.minutes;
  const { rows } = await getPool().query(RANK_SQL, [`${year}-01-01T00:00:00Z`, `${year + 1}-01-01T00:00:00Z`]);
  const minutes = rows.map((r) => Number(r.minutes));
  rankCache.set(year, { at: Date.now(), minutes });
  return minutes;
}

app.get("/stats/rewind", requireAuth, asyncHandler(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!rewindAllowed(req.userEmail)) return res.status(403).json({ error: "not available yet" });
  const nowYear = new Date().getUTCFullYear();
  const year = req.query.year === undefined ? nowYear : Number.parseInt(req.query.year, 10);
  if (!Number.isInteger(year) || year < 2000 || year > nowYear) return res.status(400).json({ error: "Invalid year" });
  const out = buildRewind(await getStatsRows(req.userId), year, req.userTz);
  let rank = null;
  try {
    // The ranking query uses the plain episode minutes, so compare like with like (no movies).
    const mine = out.top5.length ? (await yearMinutesOfEveryone(year)) : [];
    const myEpisodeMinutes = Math.round(out.totalMinutes - (out.movieMinutes || 0));
    rank = topPercent(mine, myEpisodeMinutes);
  } catch (e) { console.error("rewind rank failed:", e.message); }
  res.json({ ...out, rank });
}));

// "My month" share card: totals for one calendar month (default: this month).
app.get("/stats/month", requireAuth, asyncHandler(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const now = new Date();
  const year = req.query.year === undefined ? now.getUTCFullYear() : Number.parseInt(req.query.year, 10);
  const month = req.query.month === undefined ? now.getUTCMonth() + 1 : Number.parseInt(req.query.month, 10);
  if (!Number.isInteger(year) || year < 2000 || year > now.getUTCFullYear() || !Number.isInteger(month) || month < 1 || month > 12) return res.status(400).json({ error: "Invalid month" });
  res.json(buildMonth(await getStatsRows(req.userId), year, month));
}));

// "Surprise Me" — picks one random title off the person's own watchlist
// (shows they're watching/planned to watch next episode of, movies
// they've planned but not watched yet), optionally filtered to what
// fits in the time they say they have right now. Reuses the exact
// same runtime data /stats/summary already relies on — shows.
// avg_episode_runtime (backfilled from TMDB at sync time, see
// episodeSync.js) and movies.runtime — so this needed no new data
// plumbing, just a new way to query what's already there.
app.get("/surprise-pick", requireAuth, asyncHandler(async (req, res) => {
  // Same fallback value and reasoning as /stats/summary above — a
  // show TMDB never gave us an episode runtime for still needs SOME
  // estimate, rather than being silently treated as "0 minutes" (which
  // would make it match every time filter, including "I have 5 min").
  const DEFAULT_EPISODE_MINUTES = 42;
  const maxMinutes = req.query.maxMinutes ? parseInt(req.query.maxMinutes, 10) : null;

  const { data: showRows, error: showErr } = await supabase
    .from("user_watchlist")
    .select("shows(id, tmdb_id, title, poster_path, avg_episode_runtime)")
    .eq("user_id", req.userId)
    .in("status", ["planned", "watching"]);
  if (showErr) throw showErr;

  const { data: movieRows, error: movieErr } = await supabase
    .from("user_movie_watchlist")
    .select("movies(id, tmdb_id, title, poster_path, runtime)")
    .eq("user_id", req.userId)
    .eq("status", "planned");
  if (movieErr) throw movieErr;

  let pool = [
    ...(showRows || [])
      .filter((r) => r.shows)
      .map((r) => ({
        type: "show",
        tmdbId: r.shows.tmdb_id,
        title: r.shows.title,
        posterPath: r.shows.poster_path,
        estimatedMinutes: r.shows.avg_episode_runtime || DEFAULT_EPISODE_MINUTES,
      })),
    ...(movieRows || [])
      .filter((r) => r.movies)
      .map((r) => ({
        type: "movie",
        tmdbId: r.movies.tmdb_id,
        title: r.movies.title,
        posterPath: r.movies.poster_path,
        estimatedMinutes: r.movies.runtime || null,
      })),
  ];

  // A time filter only means something for items we actually have a
  // runtime estimate for — a movie TMDB never gave a runtime to can't
  // be confidently said to "fit" a 45-minute window, so it's excluded
  // rather than guessed at. Without a filter, everything's eligible.
  if (maxMinutes !== null && !Number.isNaN(maxMinutes)) {
    pool = pool.filter((item) => item.estimatedMinutes !== null && item.estimatedMinutes <= maxMinutes);
  }

  if (pool.length === 0) {
    return res.json({ pick: null });
  }

  const pick = pool[Math.floor(Math.random() * pool.length)];
  // Other posters from the same pool, only for the spinning strip in the app (the pick is placed at
  // the end of the spin by the client). Shuffled, no duplicates of the pick, only titles with a poster.
  const others = pool.filter((item) => item !== pick && item.posterPath);
  for (let i = others.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [others[i], others[j]] = [others[j], others[i]];
  }
  const strip = others.slice(0, 14).map((item) => ({ posterPath: item.posterPath, title: item.title }));
  res.json({ pick, poolSize: pool.length, strip });
}));

const ADMIN_USER_ID = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";

app.get("/feature-requests", requireAuth, asyncHandler(async (req, res) => {
  const list = await listFeatureRequests(supabase, req.userId, { isAdmin: req.userId === ADMIN_USER_ID });
  res.json(list);
}));

// Only the developer account can answer. The person who wrote the request gets an in-app notification and a push.
app.post("/feature-requests/:id/reply", requireAuth, asyncHandler(async (req, res) => {
  if (req.userId !== ADMIN_USER_ID) return res.status(403).json({ error: "only the developer can reply" });
  const body = String(req.body.body || "").trim();
  if (!body) return res.status(400).json({ error: "body is required" });
  if (body.length > 1000) return res.status(400).json({ error: "body must be 1000 characters or fewer" });
  const result = await addReply(supabase, req.userId, req.params.id, body);
  if (!result) return res.status(404).json({ error: "request not found" });
  // The request may have been posted by the developer account itself: nothing to notify then.
  if (result.requesterId && result.requesterId !== req.userId) {
    createNotification(supabase, result.requesterId, {
      type: "feature_request_reply",
      title: "Kostas replied to your idea",
      body,
      data: { featureRequestId: req.params.id, label: result.title },
    }).catch((e) => console.error("Failed to save feature request reply notification:", e.message));
    sendPushToUser(supabase, result.requesterId, { title: "Kostas replied to your idea", body: body.slice(0, 120) })
      .catch((e) => console.error("Failed to push feature request reply:", e.message));
  }
  res.json(result.reply);
}));

// Public, read-only mirror of the feature-request board — shown on
// the web landing page (before sign-in) so visitors and the TV Time
// Refugees community can see what's planned/shipped without an
// account. No vote counts hidden, but no per-user fields (isMine,
// votedByMe) since there's no user here.
app.get("/roadmap", asyncHandler(async (req, res) => {
  const list = await listFeatureRequests(supabase, null);
  const publicList = list.map(({ id, title, description, status, createdAt, voteCount }) => ({
    id, title, description, status, createdAt, voteCount,
  }));
  res.json(publicList);
}));

app.post("/feature-requests", requireAuth, asyncHandler(async (req, res) => {
  const title = (req.body.title || "").trim();
  const description = (req.body.description || "").trim();
  if (!title) return res.status(400).json({ error: "title is required" });
  if (title.length > 140) return res.status(400).json({ error: "title must be 140 characters or fewer" });
  if (description.length > 1000) return res.status(400).json({ error: "description must be 1000 characters or fewer" });
  const created = await createFeatureRequest(supabase, req.userId, title, description);

  // Tell the developer a new suggestion arrived (the board has no admin UI, so otherwise nobody
  // would see it until they opened the table). Fire-and-forget: never block or fail the user's post.
  const adminId = process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886";
  sendPushToUser(supabase, adminId, {
    title: "New feature request",
    body: title.slice(0, 120),
  }).catch((e) => console.error("Failed to notify admin of feature request:", e.message));
  createNotification(supabase, adminId, { type: "feature_request", title: "New feature request", body: description ? `${title}\n\n${description}` : title, data: { fromUserId: req.userId } })
    .catch((e) => console.error("Failed to save feature request notification:", e.message));

  res.json(created);
}));

// In-app "How's Scenera?" message. Stored in app_feedback and pushed to the developer.
app.post("/feedback", requireAuth, asyncHandler(async (req, res) => {
  const message = String(req.body.message || "").trim();
  if (!message) return res.status(400).json({ error: "message is required" });
  if (message.length > 1000) return res.status(400).json({ error: "message must be 1000 characters or fewer" });
  // Optional machine-written context from the app (e.g. "Import: Letterboxd, 0 of 396 matched" after a
  // failed import): stored with the message and put first in the push, so the exact numbers reach the
  // developer even if the person rewrote the text.
  const context = String(req.body.context || "").trim().slice(0, 200);
  const stored = context ? `${message}\n\n[${context}]` : message;
  const { data: row, error } = await supabase.from("app_feedback").insert({ user_id: req.userId, message: stored }).select("id").single();
  if (error) throw error;
  res.json({ ok: true });
  // Push + in-app notification for the developer, translated to Greek, with who sent it (feedbackReplies.js).
  notifyAdminOfFeedback(supabase, { userId: req.userId, feedbackId: row?.id || null, message, context })
    .catch((e) => console.error("Failed to notify admin of feedback:", e.message));
}));

// The developer answers a feedback message in Greek: preview the translation, then send it.
app.post("/admin/feedback/preview", requireAuth, asyncHandler(async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Forbidden" });
  const { toUserId, text } = req.body || {};
  if (!toUserId || !String(text || "").trim()) return res.status(400).json({ error: "toUserId and text are required" });
  res.json(await previewReply({ toUserId, text: String(text).trim().slice(0, 1500) }));
}));
app.post("/admin/feedback/reply", requireAuth, asyncHandler(async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Forbidden" });
  const { toUserId, translation, quote, notificationId } = req.body || {};
  if (!toUserId || !String(translation || "").trim()) return res.status(400).json({ error: "toUserId and translation are required" });
  res.json(await sendReply(supabase, { toUserId, translation, quote, notificationId }));
}));

app.post("/feature-requests/:id/vote", requireAuth, asyncHandler(async (req, res) => {
  const result = await toggleVote(supabase, req.userId, req.params.id);
  res.json(result);
}));

app.get("/episodes/:id/comments", requireAuth, asyncHandler(async (req, res) => {
  const comments = await getComments(req.params.id, req.userId);
  res.json(comments);
}));

app.post("/episodes/:id/comments", requireAuth, asyncHandler(async (req, res) => {
  const { content, imageUrl, parentId } = req.body;
  const trimmed = (content || "").trim();
  if (!trimmed && !imageUrl) return res.status(400).json({ error: "content or imageUrl is required" });
  const comment = await addComment(supabase, req.params.id, req.userId, trimmed, imageUrl, parentId || null);

  // In-app only, not a push — see notifications.js. Same fire-and-forget
  // pattern as the like notification below — notify the comment being
  // replied to's author, never for replying to your own comment.
  if (comment.parentAuthorId && comment.parentAuthorId !== req.userId) {
    getEpisodeContext(req.params.id)
      .then((ctx) => {
        const where = ctx ? `${ctx.show_title} S${ctx.season_number}E${ctx.episode_number}` : "an episode";
        return createNotification(supabase, comment.parentAuthorId, {
          type: "comment_reply",
          title: "Someone replied to your comment",
          body: `New reply on ${where}: "${trimmed.slice(0, 80)}"`,
          data: { episodeId: req.params.id, label: where },
        });
      })
      .catch((e) => console.error("Failed to create comment-reply notification:", e.message));
  }

  // A new top-level comment: tell people who already watched this episode (no comment text,
  // to avoid spoilers; see notifications.js). Fire-and-forget, never blocks or fails the post.
  if (!comment.parent_id) {
    getEpisodeContext(req.params.id)
      .then((ctx) => {
        const where = ctx ? `${ctx.show_title} S${ctx.season_number}E${ctx.episode_number}` : "an episode";
        return notifyEpisodeWatchersOfComment(req.params.id, req.userId, where);
      })
      .catch((e) => console.error("Failed to notify watchers of a new comment:", e.message));
  }

  res.json(comment);
}));

app.get("/movies/:tmdbId/comments", requireAuth, asyncHandler(async (req, res) => {
  const comments = await getMovieComments(req.params.tmdbId, req.userId);
  res.json(comments);
}));

app.get("/movies/:tmdbId/comments/count", requireAuth, asyncHandler(async (req, res) => {
  if (!/^\d+$/.test(String(req.params.tmdbId))) return res.status(400).json({ error: "invalid movie id" });
  res.json({ count: await getMovieCommentCount(req.params.tmdbId) });
}));

app.post("/movies/:tmdbId/comments", requireAuth, asyncHandler(async (req, res) => {
  const { content, imageUrl, parentId, title } = req.body;
  const trimmed = (content || "").trim();
  if (!trimmed && !imageUrl) return res.status(400).json({ error: "content or imageUrl is required" });
  if (!/^\d+$/.test(String(req.params.tmdbId))) return res.status(400).json({ error: "invalid movie id" });
  const comment = await addMovieComment(supabase, req.params.tmdbId, req.userId, trimmed, imageUrl, parentId || null);

  if (comment.parentAuthorId && comment.parentAuthorId !== req.userId) {
    getMovieContext(req.params.tmdbId, title)
      .then((ctx) => {
        const where = ctx?.title || "a movie";
        return createNotification(supabase, comment.parentAuthorId, {
          type: "comment_reply",
          title: "Someone replied to your comment",
          body: `New reply on ${where}: "${trimmed.slice(0, 80)}"`,
          data: { movieId: Number(req.params.tmdbId), label: where },
        });
      })
      .catch((e) => console.error("Failed to create movie comment-reply notification:", e.message));
  }

  // A new top-level movie comment: tell people who marked the movie watched (no comment text).
  if (!comment.parent_id) {
    getMovieContext(req.params.tmdbId, title)
      .then((ctx) => notifyMovieWatchersOfComment(req.params.tmdbId, req.userId, ctx?.title || "a movie"))
      .catch((e) => console.error("Failed to notify watchers of a new movie comment:", e.message));
  }

  res.json(comment);
}));

app.delete("/comments/:id", requireAuth, asyncHandler(async (req, res) => {
  const result = await deleteComment(supabase, req.params.id, req.userId);
  res.json(result);
}));

// "Did you mean": the app asks this only after a title search (and its own spelling variants) found nothing.
// Open to visitors without an account too (the landing-page search), so the limits go by IP.
const searchFixLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: "Too many searches, try again in a minute" } });
const searchFixDailyLimiter = rateLimit({ windowMs: 24 * 60 * 60 * 1000, max: 100, standardHeaders: false, legacyHeaders: false, message: { error: "Too many searches today" } });
app.get("/search/fix", searchFixDailyLimiter, searchFixLimiter, asyncHandler(async (req, res) => {
  try {
    res.json({ title: await fixTitle(req.query.q, req.query.kind) });
  } catch (e) {
    console.warn("search fix failed:", e.message);
    res.json({ title: null });
  }
}));

// "Translate" button on a Scenera comment: ?lang=<the reader's app language>. Cached per comment + language.
const commentTranslateLimiter = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.userId || req.ip, message: { error: "Too many translations, try again in a minute" } });
app.get("/comments/:id/translate", requireAuth, commentTranslateLimiter, asyncHandler(async (req, res) => {
  try {
    res.json(await translateComment(req.params.id, req.query.lang));
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    throw e;
  }
}));

app.post("/comments/:id/like", requireAuth, asyncHandler(async (req, res) => {
  const result = await toggleCommentLike(supabase, req.userId, req.params.id);

  // In-app only, not a push — see notifications.js. Notify the
  // comment's author, but never for liking your own comment, and
  // never let a notification failure fail the like itself —
  // fire-and-forget with its own catch.
  if (result.liked && result.commentAuthorId !== req.userId) {
    const ctxPromise = result.movieTmdbId
      ? getMovieContext(result.movieTmdbId).then((ctx) => ({ where: ctx?.title || "a movie", data: { movieId: result.movieTmdbId } }))
      : getEpisodeContext(result.episodeId).then((ctx) => ({
          where: ctx ? `${ctx.show_title} S${ctx.season_number}E${ctx.episode_number}` : "an episode",
          data: { episodeId: result.episodeId },
        }));
    ctxPromise
      .then(({ where, data }) =>
        createNotification(supabase, result.commentAuthorId, {
          type: "comment_like",
          title: "Someone liked your comment",
          body: `Your comment on ${where} got a like.`,
          data: { ...data, label: where },
        })
      )
      .catch((e) => console.error("Failed to create comment-like notification:", e.message));
  }

  res.json({ liked: result.liked, likeCount: result.likeCount });
}));

app.get("/notifications", requireAuth, asyncHandler(async (req, res) => {
  purgeOldRead(req.userId); // read ones older than 14 days; fire-and-forget, never blocks the list
  const [items, unreadCount] = await Promise.all([
    listNotifications(req.userId),
    getUnreadCount(req.userId),
  ]);
  res.json({ items, unreadCount });
}));

app.post("/notifications/mark-all-read", requireAuth, asyncHandler(async (req, res) => {
  const result = await markAllRead(supabase, req.userId);
  res.json(result);
}));

app.post("/notifications/read-many", requireAuth, asyncHandler(async (req, res) => {
  res.json(await markManyRead(req.userId, req.body?.ids));
}));

app.post("/notifications/clear-read", requireAuth, asyncHandler(async (req, res) => {
  res.json(await clearRead(req.userId, req.body?.ids));
}));

app.post("/notifications/:id/read", requireAuth, asyncHandler(async (req, res) => {
  const result = await markRead(supabase, req.userId, req.params.id);
  res.json(result);
}));

// GIF picker for episode comments (EpisodeCommentsScreen) — proxied
// through the backend, unlike TMDB's key, so GIPHY_API_KEY stays a
// server-side secret rather than shipping inside the Android bundle.
// requireAuth just to keep our (rate-limited, 100/hr on the beta key)
// Giphy quota from being spent by anyone outside the app. Returns the
// same shape either way: { gifs: [{ id, url, previewUrl }] } — url is
// what gets stored as the comment's image_url (same column real photo
// uploads already use, see addComment/episodeComments.js), previewUrl
// is a smaller version for the picker grid.
function mapGiphyResults(data) {
  return (data.data || []).map((g) => ({
    id: g.id,
    url: g.images?.fixed_height?.url || g.images?.original?.url,
    previewUrl: g.images?.fixed_width?.url || g.images?.fixed_width_small?.url || g.images?.fixed_height_small?.url,
  })).filter((g) => g.url);
}

// The beta key allows 100 Giphy calls per hour for the WHOLE app (GIPHY refused a production key), so
// results are cached in memory: the same search / the trending list is fetched once per window and
// shared by everyone. Failures are not cached.
const GIF_CACHE_TTL_MS = 15 * 60 * 1000;
const gifCache = new Map(); // key -> { at, gifs }
async function cachedGifs(key, url, failMessage, res) {
  const hit = gifCache.get(key);
  if (hit && Date.now() - hit.at < GIF_CACHE_TTL_MS) return res.json({ gifs: hit.gifs });
  const giphyRes = await fetch(url);
  if (giphyRes.status === 429) return res.status(429).json({ error: "GIFs are busy right now, try again in a bit" });
  if (!giphyRes.ok) return res.status(502).json({ error: failMessage });
  const gifs = mapGiphyResults(await giphyRes.json());
  gifCache.set(key, { at: Date.now(), gifs });
  if (gifCache.size > 300) gifCache.delete(gifCache.keys().next().value);
  res.json({ gifs });
}

app.get("/gifs/search", requireAuth, asyncHandler(async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.json({ gifs: [] });
  await cachedGifs(`s:${q.toLowerCase()}`,
    `https://api.giphy.com/v1/gifs/search?api_key=${process.env.GIPHY_API_KEY}&q=${encodeURIComponent(q)}&limit=24&rating=pg-13`,
    "GIF search failed", res);
}));

app.get("/gifs/trending", requireAuth, asyncHandler(async (req, res) => {
  await cachedGifs("trending",
    `https://api.giphy.com/v1/gifs/trending?api_key=${process.env.GIPHY_API_KEY}&limit=24&rating=pg-13`,
    "GIF trending fetch failed", res);
}));


// Same list, picked from what the signed-in user watches (falls back to the generic list for new users).
app.get("/discover/for-you", requireAuth, asyncHandler(async (req, res) => {
  const region = (req.query.region || "US").toUpperCase();
  const providerId = req.query.provider_id || null;
  // Switching platforms back and forth asks for lists already computed: answer those straight away.
  const ready = peekPersonalTopShows({ userId: req.userId, region, providerId });
  if (ready) return res.json(ready);
  const { data, error } = await supabase
    .from("user_watchlist").select("status, shows(tmdb_id)")
    .eq("user_id", req.userId).order("created_at", { ascending: false }).limit(500);
  if (error) throw error;
  const rows = (data || []).filter((r) => r.shows?.tmdb_id).map((r) => ({ status: r.status, tmdbId: r.shows.tmdb_id }));
  res.json(await getPersonalTopShows({ userId: req.userId, region, providerId, rows }));
}));

// Remote on/off switches for features (see the app's lib/flags.js). Rows live in the feature_flags table; anything not
// listed counts as ON in the app. Cached for a minute so a switch flips quickly without hitting the database per request.
let flagsCache = { at: 0, data: {} };
app.get("/config/flags", asyncHandler(async (req, res) => {
  if (Date.now() - flagsCache.at > 60 * 1000) {
    const { data, error } = await supabase.from("feature_flags").select("key, enabled");
    // If the table is missing or unreachable, keep the last known list (empty at first = everything on).
    flagsCache = { at: Date.now(), data: error ? flagsCache.data : Object.fromEntries((data || []).map((r) => [r.key, r.enabled])) };
  }
  res.set("Cache-Control", "public, max-age=30");
  res.json(flagsCache.data);
}));

app.get("/discover/top-shows", asyncHandler(async (req, res) => {
  const region = (req.query.region || "US").toUpperCase();
  const providerId = req.query.provider_id || null;
  const shows = await getTopShows({ region, providerId });
  res.json(shows);
}));

// Same reasoning as the two routes above — public, cached, keeps the
// TMDB key server-side. Also lets the Explore "home" data (trending +
// genres + providers + top-shows) be prefetched cheaply right after
// login, since none of it hits TMDB uncached per request.
app.get("/discover/trending", asyncHandler(async (req, res) => {
  const shows = await getTrending();
  res.json(shows);
}));

app.get("/discover/genres", asyncHandler(async (req, res) => {
  const genres = await getGenres();
  res.json(genres);
}));

// Fallback for phones that cannot reach api.themoviedb.org directly (see tmdbProxy.js).
const { tmdbProxy } = require("./tmdbProxy");
const { tvmazeCast } = require("./tvmazeCast");
app.get("/tmdb/*", asyncHandler(tmdbProxy));
app.get("/tvmaze/cast", asyncHandler(tvmazeCast));

app.get("/health-full", asyncHandler(async (req, res) => {
  const { error } = await supabase.from("shows").select("id").limit(1);
  if (error) throw error;
  res.json({ status: "ok", db: "reachable" });
}));

async function processImport(userId, files) {
  const { shows, movies, episodeLogByShow, emotionLogByShow, stats } = parseGdprExport(files);
  const watchingCandidates = shows.filter((s) => s.episodesSeenCount > 0).length;
  console.log(
    `Parsed ${shows.length} shows, ${watchingCandidates} have episodesSeenCount > 0. ` +
    `Episode log: ${stats.hasEpisodeLog ? "present" : "not present"}, Emotion log: ${stats.hasEmotionLog ? "present" : "not present"}. ` +
    `Movies: ${movies.length} found (best-effort — see importParser.js caveat).`
  );

  await assertNoImportRunning(userId);
  const { data: job, error: jobError } = await supabase
    .from("import_jobs")
    .insert({ user_id: userId, source: "tvtime", status: "matching", total_records: stats.totalShows })
    .select()
    .single();
  if (jobError) throw jobError;

  const matched = await matchShows(shows);

  let matchedCount = 0;
  let unmatchedCount = 0;
  const unmatchedShows = [];

  for (const show of matched) {
    if (show.match.status === "matched") {
      matchedCount++;
      await upsertShowProgress(userId, show, job.id, {
        episodeLog: episodeLogByShow[show.title] || null,
        emotionLog: emotionLogByShow[show.title] || null,
      });
    } else {
      unmatchedShows.push(show); // handled after the movies (it may be a film, see below)
    }
  }

  let movieMatchedCount = 0;
  let movieUnmatchedCount = 0;
  const unmatchedMovies = []; // titles that didn't come over (kept for the developer, see importAlert.js)
  await forEachConcurrent(movies, MOVIE_IMPORT_CONCURRENCY, async (movie) => {
    try {
      const results = await searchMovie(movie.title);
      if (!results || results.length === 0) { movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null }); return; }
      const best = results[0];
      await setMovieStatus(supabase, userId, {
        tmdb_id: best.id,
        title: best.title,
        poster_path: best.poster_path,
        release_date: best.release_date || null,
        runtime: null,
        overview: best.overview || null,
      }, "watched");
      movieMatchedCount++;
    } catch (e) {
      console.error(`Movie import: failed to match/insert "${movie.title}":`, e.message);
      movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null });
    }
  });

  // TV Time keeps some films in the show list ("The Terminator", "A Silent Voice"...). A "show" TMDB has no
  // show for is tried as a film (near-exact title only) and, if it is one, goes to the person's watched movies.
  let convertedToMovies = 0;
  const unmatchedShowTitles = [];
  for (const show of unmatchedShows) {
    try {
      const film = await matchMovieStrict(show.title);
      if (film) {
        await setMovieStatus(supabase, userId, {
          tmdb_id: film.id, title: film.title, poster_path: film.poster_path,
          release_date: film.release_date || null, runtime: null, overview: film.overview || null,
        }, "watched");
        matchedCount++;
        convertedToMovies++;
        continue;
      }
    } catch (e) {
      console.error(`Import: film fallback failed for "${show.title}":`, e.message);
    }
    unmatchedCount++;
    unmatchedShowTitles.push(show.title);
    await supabase.from("import_unmatched").insert({
      import_job_id: job.id,
      raw_title: show.title,
      candidate_tmdb_ids: (show.match.candidates || []).map((c) => c.id),
    });
  }

  await supabase
    .from("import_jobs")
    .update({
      status: unmatchedCount > 0 ? "needs_review" : "completed",
      matched_records: matchedCount,
      unmatched_records: unmatchedCount,
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return {
    jobId: job.id, matchedCount, unmatchedCount, totalShows: stats.totalShows, watchingCandidates, warning: stats.warning,
    movieMatchedCount, movieUnmatchedCount, totalMovies: stats.totalMovies, unmatchedMovies,
    convertedToMovies, unmatchedTitleSample: unmatchedShowTitles.slice(0, 6),
  };
}

app.post(
  "/import/tvtime",
  requireAuth,
  uploadCsv.fields([
    { name: "user_tv_show_data", maxCount: 1 },
    { name: "show_seen_episode_latest", maxCount: 1 },
    { name: "followed_tv_show", maxCount: 1 },
    { name: "tv_show_rate", maxCount: 1 },
    { name: "seen_episode_source", maxCount: 1 },
    { name: "episode_emotion", maxCount: 1 },
    { name: "tracking-prod-records-v2", maxCount: 1 },
  ]),
  asyncHandler(async (req, res) => {
    const files = {};
    for (const [field, arr] of Object.entries(req.files)) {
      files[`${field}.csv`] = arr[0].buffer.toString("utf8");
    }
    const result = await processImport(req.userId, files);
    reportImportIssue(supabase, sendPushToUser, req.userId, "TV Time", result);
    res.json(result);
  })
);

// tv_show_rate.csv holds show ratings only; newer exports from people who never rated a show don't include it
// (seen 28 Dec 2026: a 68-file export without it was refused). The parser treats a missing file as empty.
const REQUIRED_FILES = ["user_tv_show_data.csv", "show_seen_episode_latest.csv", "followed_tv_show.csv"];
const OPTIONAL_FILES = [
  "tv_show_rate.csv", "seen_episode_source.csv", "episode_emotion.csv", "tracking-prod-records-v2.csv",
  "seen_movie.csv", "seen_movie_source.csv", "movie_seen.csv", "user_movie_data.csv",
];

app.post("/import/tvtime-zip", requireAuth, uploadZip.single("export_zip"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "export_zip file is required" });

  const zip = new AdmZip(req.file.buffer);
  const entries = zip.getEntries();

  const files = {};
  for (const needed of REQUIRED_FILES) {
    const entry = entries.find((e) => e.entryName.toLowerCase().endsWith(needed));
    if (!entry) {
      return res.status(400).json({
        error: `Could not find ${needed} inside the uploaded zip. Make sure you uploaded the full TV Time GDPR export.`,
      });
    }
    files[needed] = entry.getData().toString("utf8");
  }
  for (const optional of OPTIONAL_FILES) {
    const entry = entries.find((e) => e.entryName.toLowerCase().endsWith(optional));
    if (entry) files[optional] = entry.getData().toString("utf8");
  }

  const result = await processImport(req.userId, files);
  reportImportIssue(supabase, sendPushToUser, req.userId, "TV Time", result);
  res.json(result);
}));

// Scenera import — re-imports a zip made by Scenera's own "Export my data"
// (new account, or restoring after a reset). Every row already has a TMDB id,
// so there is no title matching. Reuses the same two-step pipeline as the other
// importers: upsertShowProgress here, then the client calls /sync-episodes,
// which marks the episodes (with their original dates and reactions).
const { parseSceneraZip } = require("./sceneraParser");
async function processSceneraImport(userId, buffer) {
  const { shows, movies, stats } = parseSceneraZip(buffer);
  await assertNoImportRunning(userId);
  const { data: job, error: jobError } = await supabase
    .from("import_jobs")
    .insert({ user_id: userId, source: "scenera", status: "matching", total_records: stats.totalShows })
    .select()
    .single();
  if (jobError) throw jobError;

  let matchedCount = 0;
  for (const show of shows) {
    try {
      await upsertShowProgress(
        userId,
        { title: show.title, match: { tmdbId: show.tmdbId }, episodesSeenCount: 0, isArchived: false },
        job.id,
        {
          episodeLog: show.episodeLog.length > 0 ? show.episodeLog : null,
          emotionLog: show.emotionLog.length > 0 ? show.emotionLog : null,
        }
      );
      // upsertShowProgress guesses watching/planned; put back the exact status,
      // rating and favorite the person had.
      const { data: row } = await supabase.from("shows").select("id").eq("tmdb_id", show.tmdbId).single();
      if (row) {
        const restore = { status: show.status };
        if (show.rating != null) restore.rating = show.rating;
        if (show.isFavorite) restore.is_favorite = true;
        await supabase.from("user_watchlist").update(restore).eq("user_id", userId).eq("show_id", row.id);
      }
      matchedCount++;
    } catch (e) {
      console.error(`Scenera import: show "${show.title}" (tmdb_id ${show.tmdbId}) failed:`, e.message);
    }
  }

  let movieMatchedCount = 0;
  await forEachConcurrent(movies, MOVIE_IMPORT_CONCURRENCY, async (movie) => {
    try {
      const details = await getMovieDetails(movie.tmdbId);
      const { movieId } = await setMovieStatus(
        supabase,
        userId,
        {
          tmdb_id: movie.tmdbId,
          title: details.title || movie.title,
          poster_path: details.posterPath,
          release_date: details.releaseDate,
          runtime: details.runtime,
          overview: details.overview,
        },
        movie.status,
        movie.watchedAt
      );
      if (movie.rating != null) await updateMovieEntry(supabase, userId, movieId, { rating: movie.rating });
      movieMatchedCount++;
    } catch (e) {
      console.error(`Scenera import: movie "${movie.title}" (tmdb_id ${movie.tmdbId}) failed:`, e.message);
    }
  });

  await supabase
    .from("import_jobs")
    .update({
      status: "completed",
      matched_records: matchedCount,
      unmatched_records: stats.totalShows - matchedCount,
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return {
    jobId: job.id,
    matchedCount,
    unmatchedCount: stats.totalShows - matchedCount,
    totalShows: stats.totalShows,
    warning: null,
    movieMatchedCount,
    movieUnmatchedCount: stats.totalMovies - movieMatchedCount,
    totalMovies: stats.totalMovies,
  };
}

app.post("/import/scenera-zip", requireAuth, uploadZip.single("export_zip"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "export_zip file is required" });
  res.json(await processSceneraImport(req.userId, req.file.buffer));
}));

// Second phase of a Scenera import — call AFTER /sync-episodes, with the same zip.
// Restores what needs episodes to exist: "Watched again" taps, your own comments
// and replies (original dates kept), and favorite characters. Safe to run twice:
// rewatches are topped up to the exported count, comments are skipped when the same
// text/date already exists on that episode or movie, characters are upserted.
app.post("/import/scenera-extras", requireAuth, uploadZip.single("export_zip"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "export_zip file is required" });
  const userId = req.userId;
  const { extras } = parseSceneraZip(req.file.buffer);

  // (tmdb show id, season, episode) -> episodes.id, from what sync already cached.
  const tmdbIds = [...new Set([...extras.rewatches.map((r) => r.tmdbId), ...extras.comments.filter((c) => c.tmdbId).map((c) => c.tmdbId)])];
  const epMap = new Map();
  if (tmdbIds.length > 0) {
    const { data: showRows } = await supabase.from("shows").select("id, tmdb_id").in("tmdb_id", tmdbIds);
    const byShowId = new Map((showRows || []).map((r) => [r.id, r.tmdb_id]));
    const showIds = [...byShowId.keys()];
    for (let i = 0; i < showIds.length; i += 50) {
      const { data: eps } = await supabase.from("episodes").select("id, show_id, season_number, episode_number").in("show_id", showIds.slice(i, i + 50)).limit(20000);
      for (const e of eps || []) epMap.set(`${byShowId.get(e.show_id)}-${e.season_number}-${e.episode_number}`, e.id);
    }
  }
  const epId = (tmdbId, season, episode) => epMap.get(`${tmdbId}-${season}-${episode}`);

  // Rewatches: top up to the exported count per episode.
  let rewatchesRestored = 0;
  const wantRewatch = new Map();
  for (const r of extras.rewatches) {
    const id = epId(r.tmdbId, r.season, r.episode);
    if (id) wantRewatch.set(id, (wantRewatch.get(id) || 0) + 1);
  }
  if (wantRewatch.size > 0) {
    const ids = [...wantRewatch.keys()];
    const have = new Map();
    for (let i = 0; i < ids.length; i += 100) {
      const { data } = await supabase.from("episode_rewatches").select("episode_id").eq("user_id", userId).in("episode_id", ids.slice(i, i + 100));
      for (const row of data || []) have.set(row.episode_id, (have.get(row.episode_id) || 0) + 1);
    }
    const rows = [];
    for (const [id, want] of wantRewatch) {
      for (let k = have.get(id) || 0; k < want; k++) rows.push({ user_id: userId, episode_id: id });
    }
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabase.from("episode_rewatches").insert(rows.slice(i, i + 500));
      if (error) console.error("Scenera extras: rewatch insert failed:", error.message);
      else rewatchesRestored += rows.slice(i, i + 500).length;
    }
  }

  // Private notes (keyed by TMDB id, no episodes needed).
  let notesRestored = 0;
  for (const n of extras.notes) {
    const { error } = await supabase
      .from("user_title_notes")
      .upsert({ user_id: userId, media_type: n.mediaType, tmdb_id: n.tmdbId, note: n.note, updated_at: n.updatedAt || new Date().toISOString() }, { onConflict: "user_id,media_type,tmdb_id" });
    if (error) console.error("Scenera extras: note failed:", error.message);
    else notesRestored++;
  }

  // Favorite characters.
  let charactersRestored = 0;
  for (const c of extras.characters) {
    const { id, user_id, ...row } = c;
    const { error } = await supabase
      .from("favorite_characters")
      .upsert({ ...row, user_id: userId }, { onConflict: "user_id,tmdb_person_id,source_type,source_tmdb_id" });
    if (error) console.error("Scenera extras: favorite character failed:", error.message);
    else charactersRestored++;
  }

  // Comments: parents before replies, skipping any that already exist.
  const resolved = extras.comments
    .map((c) => ({ ...c, episodeId: c.movieTmdbId ? null : epId(c.tmdbId, c.season, c.episode) }))
    .filter((c) => c.movieTmdbId || c.episodeId);
  const targetKey = (c) => (c.movieTmdbId ? `m${c.movieTmdbId}` : `e${c.episodeId}`);
  const existing = new Set();
  const { data: mine } = await supabase.from("episode_comments").select("episode_id, movie_tmdb_id, content, created_at").eq("user_id", userId).limit(20000);
  for (const r of mine || []) {
    existing.add(`${r.movie_tmdb_id ? `m${r.movie_tmdb_id}` : `e${r.episode_id}`}|${new Date(r.created_at).getTime()}|${r.content}`);
  }
  const idMap = new Map(); // exported comment id -> id of the restored comment
  let commentsRestored = 0;
  const ordered = [...resolved.filter((c) => !c.parentOldId), ...resolved.filter((c) => c.parentOldId)];
  for (const c of ordered) {
    const dupKey = `${targetKey(c)}|${c.createdAt ? new Date(c.createdAt).getTime() : "now"}|${c.content}`;
    if (existing.has(dupKey)) continue;
    let parentId = null;
    if (c.parentOldId) {
      parentId = idMap.get(c.parentOldId) || null;
      if (!parentId) {
        // The parent is someone else's comment: keep the reply only if it still exists.
        const { data: p } = await supabase.from("episode_comments").select("id").eq("id", c.parentOldId).maybeSingle();
        parentId = p?.id || null;
      }
    }
    const row = {
      user_id: userId,
      content: c.content,
      image_url: c.imageUrl,
      parent_id: parentId,
      ...(c.movieTmdbId ? { movie_tmdb_id: c.movieTmdbId } : { episode_id: c.episodeId }),
      ...(c.createdAt ? { created_at: c.createdAt } : {}),
    };
    const { data: inserted, error } = await supabase.from("episode_comments").insert(row).select("id").single();
    if (error) { console.error("Scenera extras: comment insert failed:", error.message); continue; }
    existing.add(dupKey);
    if (c.oldId) idMap.set(c.oldId, inserted.id);
    commentsRestored++;
  }

  res.json({ rewatchesRestored, charactersRestored, notesRestored, commentsRestored, commentsSkipped: extras.comments.length - commentsRestored });
}));

// Bingers import — unlike TV Time, every row in a Bingers export
// already carries a real tmdb_id, so bingersParser.js hands us shows
// that are pre-matched (show.match.status === "matched" for every
// one of them). That means this skips the whole matchShows() fuzzy
// title-search step entirely: no TMDB search calls, no confidence
// threshold, no import_unmatched review queue for shows. Movies are
// looked up individually by id (getMovieDetails) purely to fill in
// poster/overview — the id itself is already trusted.
async function processBingersImport(userId, files) {
  const { shows, movies, stats } = parseBingersExport(files);
  console.log(
    `Bingers import: ${shows.length} shows (${stats.showsWithEpisodeData} with episode data), ` +
    `${movies.length} movies (${stats.watchedMovies} watched).`
  );

  await assertNoImportRunning(userId);
  const { data: job, error: jobError } = await supabase
    .from("import_jobs")
    .insert({ user_id: userId, source: "bingers", status: "matching", total_records: stats.totalShows })
    .select()
    .single();
  if (jobError) throw jobError;

  let matchedCount = 0;
  for (const show of shows) {
    matchedCount++;
    await upsertShowProgress(userId, show, job.id, {
      // Bingers gives real per-episode dates directly (watches.csv),
      // not just a count — so every show goes through the same exact
      // "episode log" path TV Time only gets for the minority of
      // users whose export happened to include tracking-prod-records-v2.csv.
      episodeLog: show.episodeLog && show.episodeLog.length > 0 ? show.episodeLog : null,
      emotionLog: null,
    });
  }

  let movieMatchedCount = 0;
  let movieUnmatchedCount = 0;
  const unmatchedMovies = []; // titles that didn't come over (kept for the developer, see importAlert.js)
  await forEachConcurrent(movies, MOVIE_IMPORT_CONCURRENCY, async (movie) => {
    try {
      const details = await getMovieDetails(movie.tmdbId);
      await setMovieStatus(
        supabase,
        userId,
        {
          tmdb_id: movie.tmdbId,
          title: details.title || movie.title,
          poster_path: details.posterPath,
          release_date: details.releaseDate,
          runtime: details.runtime,
          overview: details.overview,
        },
        movie.isWatched ? "watched" : "planned",
        movie.watchedAt
      );
      movieMatchedCount++;
    } catch (e) {
      console.error(`Bingers import: failed to import movie "${movie.title}" (tmdb_id ${movie.tmdbId}):`, e.message);
      movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null });
    }
  });

  await supabase
    .from("import_jobs")
    .update({
      status: "completed", // no unmatched shows possible — every row already had a tmdb_id
      matched_records: matchedCount,
      unmatched_records: 0,
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return {
    jobId: job.id,
    matchedCount,
    unmatchedCount: 0,
    totalShows: stats.totalShows,
    watchingCandidates: stats.showsWithEpisodeData,
    warning: null,
    movieMatchedCount,
    movieUnmatchedCount,
    unmatchedMovies,
    totalMovies: stats.totalMovies,
  };
}

app.post(
  "/import/bingers",
  requireAuth,
  uploadCsv.fields([
    { name: "library", maxCount: 1 },
    { name: "watches", maxCount: 1 },
    { name: "ratings", maxCount: 1 },
    { name: "lists", maxCount: 1 },
  ]),
  asyncHandler(async (req, res) => {
    if (!req.files?.library) {
      return res.status(400).json({ error: "library.csv is required (the file listing your shows and movies)." });
    }
    const files = {};
    for (const [field, arr] of Object.entries(req.files)) {
      files[`${field}.csv`] = arr[0].buffer.toString("utf8");
    }
    const result = await processBingersImport(req.userId, files);
    reportImportIssue(supabase, sendPushToUser, req.userId, "Bingers", result);
    res.json(result);
  })
);

// Movie Paradise import — reads data.json out of the uploaded zip
// (movieParadiseParser.js ignores the individual CSVs, which just
// restate the same data less conveniently). Same pre-matched-tmdb_id
// shortcut as Bingers. v1 scope only — see movieParadiseParser.js's
// file header for what's NOT imported yet (comments/GIFs, character
// favorites) and why; commentsSkipped/reactionsSkipped are returned
// here so the frontend can show an honest count rather than silently
// dropping them.
async function processMovieParadiseImport(userId, files) {
  const { shows, movies, stats } = parseMovieParadiseExport(files);
  if (stats.error) {
    const e = new Error(stats.error);
    e.status = 400;
    throw e;
  }
  console.log(
    `Movie Paradise import: ${shows.length} shows (${stats.showsWithEpisodeData} with episode data), ` +
    `${movies.length} movies (${stats.watchedMovies} watched). ` +
    `Comments: ${stats.importableComments}/${stats.totalComments} importable (not yet wired up — v1 scope).`
  );

  await assertNoImportRunning(userId);
  const { data: job, error: jobError } = await supabase
    .from("import_jobs")
    .insert({ user_id: userId, source: "movie_paradise", status: "matching", total_records: stats.totalShows })
    .select()
    .single();
  if (jobError) throw jobError;

  // The export sometimes carries ids that were never TMDB ids (negative numbers for entries of its own).
  // Such a row can never get episodes, so look the title up on TMDB instead; if there is no exact
  // title match the show is left out rather than saved as a dead entry.
  const normTitle = (t) => String(t || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  for (const show of shows) {
    if (show.match.tmdbId > 0) continue;
    try {
      const results = await searchShow(show.title);
      const hit = (results || []).find((r) => normTitle(r.name) === normTitle(show.title) || normTitle(r.original_name) === normTitle(show.title));
      if (hit) show.match.tmdbId = hit.id;
    } catch (e) {
      console.error(`Movie Paradise import: title lookup failed for "${show.title}":`, e.message);
    }
  }

  let matchedCount = 0;
  const unmatchedShowTitles = []; // shows left out for lack of a real TMDB id (retried later, see pendingTitles.js)
  for (const show of shows) {
    if (!(show.match.tmdbId > 0)) { unmatchedShowTitles.push(show.title); continue; } // still no real TMDB id: not imported (counted as unmatched)
    matchedCount++;
    await upsertShowProgress(userId, show, job.id, {
      episodeLog: show.episodeLog && show.episodeLog.length > 0 ? show.episodeLog : null,
      emotionLog: null,
    });
  }

  let movieMatchedCount = 0;
  let movieUnmatchedCount = 0;
  const unmatchedMovies = []; // titles that didn't come over (kept for the developer, see importAlert.js)
  await forEachConcurrent(movies, MOVIE_IMPORT_CONCURRENCY, async (movie) => {
    try {
      const details = await getMovieDetails(movie.tmdbId);
      await setMovieStatus(
        supabase,
        userId,
        {
          tmdb_id: movie.tmdbId,
          title: details.title || movie.title,
          poster_path: details.posterPath,
          release_date: details.releaseDate,
          runtime: details.runtime,
          overview: details.overview,
        },
        movie.isWatched ? "watched" : "planned",
        movie.watchedAt
      );
      movieMatchedCount++;
    } catch (e) {
      console.error(`Movie Paradise import: failed to import movie "${movie.title}" (tmdb_id ${movie.tmdbId}):`, e.message);
      movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null });
    }
  });

  await supabase
    .from("import_jobs")
    .update({
      status: "completed",
      matched_records: matchedCount,
      unmatched_records: 0,
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return {
    jobId: job.id,
    matchedCount,
    unmatchedCount: 0,
    totalShows: stats.totalShows,
    watchingCandidates: stats.showsWithEpisodeData,
    warning: null,
    movieMatchedCount,
    movieUnmatchedCount,
    unmatchedMovies,
    unmatchedShowTitles,
    totalMovies: stats.totalMovies,
    commentsNote: stats.totalComments > 0
      ? `${stats.totalComments} comment(s) found in your export but not imported yet — comment/GIF import is still being built.`
      : null,
  };
}

app.post("/import/movie-paradise-zip", requireAuth, uploadZip.single("export_zip"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "export_zip file is required" });

  const zip = new AdmZip(req.file.buffer);
  const entries = zip.getEntries();
  const dataEntry = entries.find((e) => e.entryName.toLowerCase().endsWith("data.json"));
  if (!dataEntry) {
    return res.status(400).json({ error: "Could not find data.json inside the uploaded zip. Make sure you uploaded the full Movie Paradise export." });
  }

  const files = { "data.json": dataEntry.getData().toString("utf8") };
  const result = await processMovieParadiseImport(req.userId, files);
  reportImportIssue(supabase, sendPushToUser, req.userId, "Movie Paradise", result);
  res.json(result);
}));

// Simkl import — same pre-matched-tmdb_id shortcut as Bingers/Movie
// Paradise. Genuine wrinkle handled by simklParser.js, not here: a
// fully "completed" show has no per-episode dates in the export, just
// an aggregate count — episodeLog comes through null for those, and
// upsertShowProgress/syncShowProgress already know to fall back to
// the count-based fill-in in that case (same as every other source).
// Simkl sometimes still carries a TMDB id that TMDB has deleted or merged into another entry, so
// that show came over with no episodes (TMDB 404 on every sync). Before importing, check the ids we
// haven't synced successfully before, and swap a dead one for the show found by its TVDB or IMDb id.
async function resolveStaleSimklIds(shows) {
  const ids = [...new Set(shows.map((s) => s.match.tmdbId))];
  const known = new Set();
  for (let i = 0; i < ids.length; i += 300) {
    const { data } = await supabase.from("shows").select("tmdb_id").in("tmdb_id", ids.slice(i, i + 300)).not("episodes_synced_at", "is", null);
    for (const r of data || []) known.add(r.tmdb_id);
  }
  let fixed = 0;
  await forEachConcurrent(shows.filter((s) => !known.has(s.match.tmdbId)), 4, async (show) => {
    try {
      await getShowDetails(show.match.tmdbId);
      return; // still there
    } catch (e) {
      if (!/\b404\b/.test(e.message)) return; // a network hiccup, not a dead id: leave it to the normal retry
    }
    let hit = show.altIds?.tvdb ? await findShowByTvdbId(show.altIds.tvdb) : null;
    if (!hit && show.altIds?.imdb) hit = await findByImdbId(show.altIds.imdb).then((r) => r.tv).catch(() => null);
    if (hit?.id && hit.id !== show.match.tmdbId) {
      console.log(`Simkl import: tmdb_id ${show.match.tmdbId} is gone, using ${hit.id} for "${show.title}"`);
      show.match.tmdbId = hit.id;
      if (hit.poster_path) show.match.posterPath = hit.poster_path;
      fixed++;
    }
  });
  return fixed;
}

async function processSimklImport(userId, files) {
  const { shows, movies, stats } = parseSimklExport(files);
  if (stats.error) {
    const e = new Error(stats.error);
    e.status = 400;
    throw e;
  }
  console.log(
    `Simkl import: ${shows.length} shows (${stats.showsWithEpisodeData} with exact episode dates), ` +
    `${movies.length} movies (${stats.watchedMovies} watched).`
  );

  await assertNoImportRunning(userId);
  await resolveStaleSimklIds(shows).catch((e) => console.error("Simkl id check failed:", e.message));
  const { data: job, error: jobError } = await supabase
    .from("import_jobs")
    .insert({ user_id: userId, source: "simkl", status: "matching", total_records: stats.totalShows })
    .select()
    .single();
  if (jobError) throw jobError;

  let matchedCount = 0;
  for (const show of shows) {
    matchedCount++;
    await upsertShowProgress(userId, show, job.id, {
      episodeLog: show.episodeLog,
      emotionLog: null,
    });
  }

  let movieMatchedCount = 0;
  let movieUnmatchedCount = 0;
  const unmatchedMovies = []; // titles that didn't come over (kept for the developer, see importAlert.js)
  await forEachConcurrent(movies, MOVIE_IMPORT_CONCURRENCY, async (movie) => {
    try {
      const details = await getMovieDetails(movie.tmdbId);
      await setMovieStatus(
        supabase,
        userId,
        {
          tmdb_id: movie.tmdbId,
          title: details.title || movie.title,
          poster_path: details.posterPath,
          release_date: details.releaseDate,
          runtime: details.runtime,
          overview: details.overview,
        },
        movie.isWatched ? "watched" : "planned",
        movie.watchedAt
      );
      movieMatchedCount++;
    } catch (e) {
      console.error(`Simkl import: failed to import movie "${movie.title}" (tmdb_id ${movie.tmdbId}):`, e.message);
      movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null });
    }
  });

  await supabase
    .from("import_jobs")
    .update({
      status: "completed",
      matched_records: matchedCount,
      unmatched_records: 0,
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return {
    jobId: job.id,
    matchedCount,
    unmatchedCount: 0,
    totalShows: stats.totalShows,
    watchingCandidates: stats.showsWithEpisodeData,
    warning: null,
    movieMatchedCount,
    movieUnmatchedCount,
    unmatchedMovies,
    totalMovies: stats.totalMovies,
  };
}

app.post("/import/simkl-zip", requireAuth, uploadZip.single("export_zip"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "export_zip file is required" });

  const zip = new AdmZip(req.file.buffer);
  const entries = zip.getEntries();
  const dataEntry = entries.find((e) => e.entryName.toLowerCase().endsWith("simklbackup.json"));
  if (!dataEntry) {
    return res.status(400).json({ error: "Could not find SimklBackup.json inside the uploaded zip. Make sure you uploaded the file from simkl.com/apps/backup's \"DOWNLOAD BACKUP\" button (not the CSV option)." });
  }

  const files = { "SimklBackup.json": dataEntry.getData().toString("utf8") };
  const result = await processSimklImport(req.userId, files);
  reportImportIssue(supabase, sendPushToUser, req.userId, "Simkl", result);
  res.json(result);
}));

// Sofa Time's export is 6 JSON files inside a zip, each named with a
// timestamp suffix that varies per export (e.g.
// "watchlistShow_(2026_09_29_14_08_28).json") — matched here by prefix
// rather than exact name, then remapped to the canonical keys
// sofaTimeParser.js expects.
const SOFA_TIME_FILE_PREFIXES = {
  "watchlistShow.json": "watchlistshow",
  "watchedShow.json": "watchedshow",
  "stopWatchingShow.json": "stopwatchingshow",
  "watchlistMovie.json": "watchlistmovie",
  "watchedMovie.json": "watchedmovie",
  "stopWatchingMovie.json": "stopwatchingmovie",
};

async function processSofaTimeImport(userId, files) {
  const { shows, movies, stats } = parseSofaTimeExport(files);
  if (stats.error) {
    const e = new Error(stats.error);
    e.status = 400;
    throw e;
  }
  console.log(
    `Sofa Time import: ${shows.length} shows (${stats.showsWithEpisodeData} with exact episode dates), ` +
    `${movies.length} movies (${stats.watchedMovies} watched).`
  );

  await assertNoImportRunning(userId);
  const { data: job, error: jobError } = await supabase
    .from("import_jobs")
    .insert({ user_id: userId, source: "sofa_time", status: "matching", total_records: stats.totalShows })
    .select()
    .single();
  if (jobError) throw jobError;

  let matchedCount = 0;
  for (const show of shows) {
    matchedCount++;
    await upsertShowProgress(userId, show, job.id, {
      episodeLog: show.episodeLog,
      emotionLog: null,
    });
  }

  let movieMatchedCount = 0;
  let movieUnmatchedCount = 0;
  const unmatchedMovies = []; // titles that didn't come over (kept for the developer, see importAlert.js)
  await forEachConcurrent(movies, MOVIE_IMPORT_CONCURRENCY, async (movie) => {
    try {
      const details = await getMovieDetails(movie.tmdbId);
      await setMovieStatus(
        supabase,
        userId,
        {
          tmdb_id: movie.tmdbId,
          title: details.title || movie.title,
          poster_path: details.posterPath,
          release_date: details.releaseDate,
          runtime: details.runtime,
          overview: details.overview,
        },
        movie.isWatched ? "watched" : "planned",
        movie.watchedAt
      );
      movieMatchedCount++;
    } catch (e) {
      console.error(`Sofa Time import: failed to import movie "${movie.title}" (tmdb_id ${movie.tmdbId}):`, e.message);
      movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null });
    }
  });

  await supabase
    .from("import_jobs")
    .update({
      status: "completed",
      matched_records: matchedCount,
      unmatched_records: 0,
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return {
    jobId: job.id,
    matchedCount,
    unmatchedCount: 0,
    totalShows: stats.totalShows,
    watchingCandidates: stats.showsWithEpisodeData,
    warning: null,
    movieMatchedCount,
    movieUnmatchedCount,
    unmatchedMovies,
    totalMovies: stats.totalMovies,
  };
}

app.post("/import/sofatime-zip", requireAuth, uploadZip.single("export_zip"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "export_zip file is required" });

  const zip = new AdmZip(req.file.buffer);
  const entries = zip.getEntries();

  const files = {};
  const missing = [];
  for (const [canonicalName, prefix] of Object.entries(SOFA_TIME_FILE_PREFIXES)) {
    const entry = entries.find((e) => {
      const base = e.entryName.split("/").pop().toLowerCase();
      return base.startsWith(prefix);
    });
    if (entry) {
      files[canonicalName] = entry.getData().toString("utf8");
    } else {
      missing.push(canonicalName);
    }
  }
  if (missing.length > 0) {
    return res.status(400).json({ error: `Could not find ${missing.join(", ")} inside the uploaded zip. Make sure you uploaded the full Sofa Time export (all 6 files).` });
  }

  const result = await processSofaTimeImport(req.userId, files);
  reportImportIssue(supabase, sendPushToUser, req.userId, "Sofa Time", result);
  res.json(result);
}));

// Trakt's export is a big zip of ~40 JSON files with fixed names (no
// timestamp suffix, unlike Sofa Time) — only a handful are used, matched
// by exact name.
const TRAKT_REQUIRED_FILES = ["watched-shows.json", "watched-history.json"];
const TRAKT_OPTIONAL_FILES = ["watched-movies.json", "ratings-shows.json", "ratings-movies.json", "lists-favorites.json", "lists-watchlist.json"];

async function processTraktImport(userId, files) {
  const { shows, movies, stats } = parseTraktExport(files);
  if (stats.error) {
    const e = new Error(stats.error);
    e.status = 400;
    throw e;
  }
  console.log(
    `Trakt import: ${shows.length} shows (${stats.showsWithEpisodeData} with exact episode dates), ` +
    `${movies.length} movies (${stats.watchedMovies} watched).`
  );

  await assertNoImportRunning(userId);
  const { data: job, error: jobError } = await supabase
    .from("import_jobs")
    .insert({ user_id: userId, source: "trakt", status: "matching", total_records: stats.totalShows })
    .select()
    .single();
  if (jobError) throw jobError;

  let matchedCount = 0;
  for (const show of shows) {
    matchedCount++;
    await upsertShowProgress(userId, show, job.id, {
      episodeLog: show.episodeLog,
      emotionLog: null,
    });
  }

  let movieMatchedCount = 0;
  let movieUnmatchedCount = 0;
  const unmatchedMovies = []; // titles that didn't come over (kept for the developer, see importAlert.js)
  await forEachConcurrent(movies, MOVIE_IMPORT_CONCURRENCY, async (movie) => {
    try {
      const details = await getMovieDetails(movie.tmdbId);
      await setMovieStatus(
        supabase,
        userId,
        {
          tmdb_id: movie.tmdbId,
          title: details.title || movie.title,
          poster_path: details.posterPath,
          release_date: details.releaseDate,
          runtime: details.runtime,
          overview: details.overview,
        },
        movie.isWatched ? "watched" : "planned",
        movie.watchedAt
      );
      movieMatchedCount++;
    } catch (e) {
      console.error(`Trakt import: failed to import movie "${movie.title}" (tmdb_id ${movie.tmdbId}):`, e.message);
      movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null });
    }
  });

  await supabase
    .from("import_jobs")
    .update({
      status: "completed",
      matched_records: matchedCount,
      unmatched_records: 0,
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return {
    jobId: job.id,
    matchedCount,
    unmatchedCount: 0,
    totalShows: stats.totalShows,
    watchingCandidates: stats.showsWithEpisodeData,
    warning: null,
    movieMatchedCount,
    movieUnmatchedCount,
    unmatchedMovies,
    totalMovies: stats.totalMovies,
  };
}

app.post("/import/trakt-zip", requireAuth, uploadZip.single("export_zip"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "export_zip file is required" });

  const zip = new AdmZip(req.file.buffer);
  const entries = zip.getEntries().filter((e) => !e.isDirectory && !/(^|\/)(__MACOSX|\.)/.test(e.entryName));

  // Big Trakt accounts get their files split into pages: watched-history-1.json, watched-history-2.json, …
  // (small ones a single watched-history.json). Every page of a file is read and the arrays joined.
  const pagesOf = (name) => {
    const stem = name.replace(/\.json$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${stem}(?:[-_ ]?\\(?\\d+\\)?)?\\.json$`, "i");
    return entries
      .filter((e) => re.test(e.entryName.split("/").pop()))
      .sort((a, b) => a.entryName.localeCompare(b.entryName, undefined, { numeric: true }));
  };
  const readJoined = (name) => {
    const pages = pagesOf(name);
    if (pages.length === 0) return null;
    if (pages.length === 1) return pages[0].getData().toString("utf8").replace(/^\uFEFF/, "");
    const all = [];
    for (const e of pages) {
      try {
        const v = JSON.parse(e.getData().toString("utf8").replace(/^\uFEFF/, ""));
        if (Array.isArray(v)) all.push(...v);
      } catch { /* unreadable page: skipped */ }
    }
    return JSON.stringify(all);
  };

  const files = {};
  const missing = [];
  for (const name of TRAKT_REQUIRED_FILES) {
    const content = readJoined(name);
    if (content != null) files[name] = content;
    else missing.push(name);
  }
  if (missing.length > 0) {
    // File names only (no contents), so the next failure shows what the zip really holds.
    Sentry.captureMessage("Trakt import: expected files missing", {
      level: "warning",
      extra: { missing, files: entries.map((e) => e.entryName).slice(0, 80), count: entries.length },
    });
    return res.status(400).json({ error: `Could not find ${missing.join(", ")} inside the uploaded zip. Make sure you uploaded the full Trakt data export.` });
  }
  for (const name of TRAKT_OPTIONAL_FILES) {
    const content = readJoined(name);
    if (content != null) files[name] = content;
  }

  const result = await processTraktImport(req.userId, files);
  reportImportIssue(supabase, sendPushToUser, req.userId, "Trakt", result);
  res.json(result);
}));

// Letterboxd's export is a fixed folder layout (no timestamp suffixes
// like Sofa Time, no risk of the wrong file if matched by exact
// relative path rather than basename alone — deleted/diary.csv and
// orphaned/diary.csv share a basename with the real diary.csv this
// needs). diary.csv/watched.csv/ratings.csv are all optional
// individually (parser falls back gracefully — see letterboxdParser.js),
// but at least one of diary.csv/watched.csv is required or there's
// nothing to import.
const LETTERBOXD_FILES = ["diary.csv", "watched.csv", "watchlist.csv", "ratings.csv", "likes/films.csv"];

async function processLetterboxdImport(userId, files) {
  const { movies, stats } = parseLetterboxdExport(files);

  await assertNoImportRunning(userId);
  const { data: job, error: jobError } = await supabase
    .from("import_jobs")
    .insert({ user_id: userId, source: "letterboxd", status: "matching", total_records: stats.totalMovies })
    .select()
    .single();
  if (jobError) throw jobError;

  let movieMatchedCount = 0;
  let movieUnmatchedCount = 0;
  const unmatchedMovies = []; // titles that didn't come over (kept for the developer, see importAlert.js)
  await forEachConcurrent(movies, MOVIE_IMPORT_CONCURRENCY, async (movie) => {
    try {
      const match = await matchMovie(movie.title, movie.year);
      if (match.status !== "matched") { movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null }); return; }
      const details = await getMovieDetails(match.tmdbId);
      await setMovieStatus(
        supabase,
        userId,
        // getMovieDetails returns { title, posterPath, releaseDate, runtime, overview } (no id):
        // the TMDB id is the one we matched on. Reading details.id / .poster_path / .release_date
        // here left tmdb_id undefined, so every film failed and the whole import came back 0 matched.
        { tmdb_id: match.tmdbId, title: details.title || movie.title, poster_path: details.posterPath, release_date: details.releaseDate, runtime: details.runtime, overview: details.overview },
        movie.isWatched ? "watched" : "planned",
        movie.watchedAt
      );
      movieMatchedCount++;
    } catch (e) {
      console.error(`Letterboxd import: failed to match/import "${movie.title}" (${movie.year}):`, e.message);
      movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null });
    }
  });

  await supabase
    .from("import_jobs")
    .update({
      status: "completed",
      matched_records: movieMatchedCount,
      unmatched_records: movieUnmatchedCount,
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return {
    jobId: job.id,
    matchedCount: 0,
    unmatchedCount: 0,
    totalShows: 0,
    watchingCandidates: 0,
    // Letterboxd is films-only — nothing to say about shows, but the
    // ratings/likes caveat (see letterboxdParser.js header) is worth
    // surfacing to the person rather than silently dropping their data.
    warning: (stats.ratingsSkipped > 0 || stats.likesSkipped > 0)
      ? `Star ratings and likes aren't imported yet (${stats.ratingsSkipped} rating(s), ${stats.likesSkipped} like(s) found in your export) — your watched films and watchlist were imported normally.`
      : null,
    movieMatchedCount,
    movieUnmatchedCount,
    unmatchedMovies,
    totalMovies: stats.totalMovies,
  };
}

app.post("/import/letterboxd-zip", requireAuth, uploadZip.single("export_zip"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "export_zip file is required" });

  const zip = new AdmZip(req.file.buffer);
  const entries = zip.getEntries();

  const files = {};
  for (const name of LETTERBOXD_FILES) {
    const entry = entries.find((e) => e.entryName.toLowerCase().replace(/\\/g, "/") === name);
    if (entry) files[name] = entry.getData().toString("utf8");
  }
  if (!files["diary.csv"] && !files["watched.csv"]) {
    return res.status(400).json({ error: "Could not find diary.csv or watched.csv inside the uploaded zip. Make sure you uploaded the full Letterboxd data export (Settings → Data → Export Your Data)." });
  }

  const result = await processLetterboxdImport(req.userId, files);
  reportImportIssue(supabase, sendPushToUser, req.userId, "Letterboxd", result);
  res.json(result);
}));

// IMDb's export (profile -> Your ratings -> Export) is a single
// ratings.csv, not a zip like every other source above — uploadCsv
// (not uploadZip) accepts it directly. Verified against a real export
// from Kostas's own IMDb account (4 Oct 2026, 2 movies + 2 TV series).
async function processImdbImport(userId, fileContent) {
  const { shows, movies, stats } = parseImdbRatingsExport(fileContent);

  await assertNoImportRunning(userId);
  const { data: job, error: jobError } = await supabase
    .from("import_jobs")
    .insert({ user_id: userId, source: "imdb", status: "matching", total_records: stats.totalShows + stats.totalMovies })
    .select()
    .single();
  if (jobError) throw jobError;

  let showMatchedCount = 0;
  let showUnmatchedCount = 0;
  for (const show of shows) {
    try {
      const { tv } = await findByImdbId(show.imdbId);
      if (!tv) { showUnmatchedCount++; continue; }
      await upsertShowProgress(
        userId,
        {
          title: show.title,
          match: { status: "matched", tmdbId: tv.id, posterPath: tv.poster_path || null },
          episodesSeenCount: 0,
          isArchived: false,
        },
        job.id,
        { forceWatching: true } // rated on IMDb -> watched, but no per-episode data to count
      );
      showMatchedCount++;
    } catch (e) {
      console.error(`IMDb import: failed to match/import show "${show.title}" (${show.imdbId}):`, e.message);
      showUnmatchedCount++;
    }
  }

  let movieMatchedCount = 0;
  let movieUnmatchedCount = 0;
  const unmatchedMovies = []; // titles that didn't come over (kept for the developer, see importAlert.js)
  await forEachConcurrent(movies, MOVIE_IMPORT_CONCURRENCY, async (movie) => {
    try {
      const { movie: tmdbMovie } = await findByImdbId(movie.imdbId);
      if (!tmdbMovie) { movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null }); return; }
      const details = await getMovieDetails(tmdbMovie.id);
      await setMovieStatus(
        supabase,
        userId,
        {
          tmdb_id: tmdbMovie.id,
          title: details.title || movie.title,
          poster_path: details.posterPath,
          release_date: details.releaseDate,
          runtime: details.runtime,
          overview: details.overview,
        },
        "watched",
        movie.watchedAt
      );
      movieMatchedCount++;
    } catch (e) {
      console.error(`IMDb import: failed to match/import movie "${movie.title}" (${movie.imdbId}):`, e.message);
      movieUnmatchedCount++, unmatchedMovies.push({ title: movie.title, year: movie.year ?? null });
    }
  });

  await supabase
    .from("import_jobs")
    .update({
      status: "completed",
      matched_records: showMatchedCount + movieMatchedCount,
      unmatched_records: showUnmatchedCount + movieUnmatchedCount,
      completed_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return {
    jobId: job.id,
    matchedCount: showMatchedCount,
    unmatchedCount: showUnmatchedCount,
    totalShows: stats.totalShows,
    watchingCandidates: showMatchedCount,
    warning: (stats.episodesSkipped > 0 || stats.unknownTypeSkipped > 0)
      ? `${stats.episodesSkipped} individually-rated episode(s) and ${stats.unknownTypeSkipped} other row(s) in your export weren't imported — only movie and full-series ratings are supported right now.`
      : null,
    movieMatchedCount,
    movieUnmatchedCount,
    unmatchedMovies,
    totalMovies: stats.totalMovies,
  };
}

app.post("/import/imdb-csv", requireAuth, uploadCsv.single("ratings_csv"), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "ratings_csv file is required" });

  const fileContent = req.file.buffer.toString("utf8");
  const result = await processImdbImport(req.userId, fileContent);
  reportImportIssue(supabase, sendPushToUser, req.userId, "IMDb", result);
  res.json(result);
}));

// One import at a time per person: a second tap (or an automatic retry of the upload) while the
// first is still being processed would run the same import twice. Jobs stuck in "matching" for
// longer than this (e.g. the server restarted mid-import) no longer count, so nobody is locked out.
const IMPORT_RUNNING_WINDOW_MS = 15 * 60 * 1000;
async function assertNoImportRunning(userId) {
  const since = new Date(Date.now() - IMPORT_RUNNING_WINDOW_MS).toISOString();
  const { data, error } = await supabase
    .from("import_jobs")
    .select("id")
    .eq("user_id", userId)
    .eq("status", "matching")
    .gt("created_at", since)
    .limit(1);
  if (error) return; // never block an import because of a failed check
  if (data && data.length > 0) {
    const e = new Error("An import is already running. Please wait for it to finish.");
    e.status = 409;
    throw e;
  }
}

async function upsertShowProgress(userId, show, jobId, extras = {}) {
  await importPause();
  const tmdbId = show.match.tmdbId;

  const { data: existingShow } = await supabase.from("shows").select("id, poster_path").eq("tmdb_id", tmdbId).single();

  let showRowId;
  if (existingShow) {
    showRowId = existingShow.id;
    if (show.match.posterPath && !existingShow.poster_path) {
      await supabase.from("shows").update({ poster_path: show.match.posterPath }).eq("id", showRowId);
    }
  } else {
    const { data: newShow, error } = await supabase
      .from("shows")
      .insert({ tmdb_id: tmdbId, title: show.title, poster_path: show.match.posterPath || null })
      .select()
      .single();
    if (error) throw error;
    showRowId = newShow.id;
  }

  await supabase.from("user_watchlist").upsert(
    {
      user_id: userId,
      show_id: showRowId,
      // forceWatching covers a source that knows the whole show was
      // watched (e.g. a rated IMDb series) but has no episode-level
      // data at all to produce a real episodesSeenCount from — see
      // imdbParser.js. Without it such a show would wrongly land on
      // "planned" (0 episodes seen) despite being rated/watched.
      status: show.isArchived ? "dropped" : (show.episodesSeenCount > 0 || extras.forceWatching) ? "watching" : "planned",
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,show_id" }
  );

  if (jobId) {
    await supabase.from("import_job_shows").insert({
      import_job_id: jobId,
      show_id: showRowId,
      tmdb_id: tmdbId,
      episodes_seen_count: show.episodesSeenCount || 0,
      episode_log: extras.episodeLog || null,
      emotion_log: extras.emotionLog || null,
    });
  }
}

async function getOwnedJob(jobId, userId) {
  const { data, error } = await supabase.from("import_jobs").select("*").eq("id", jobId).single();
  if (error || !data) {
    const notFound = new Error("Job not found");
    notFound.status = 404;
    throw notFound;
  }
  if (data.user_id !== userId) {
    const forbidden = new Error("Not your import job");
    forbidden.status = 403;
    throw forbidden;
  }
  return data;
}

// Imports whose episode details were never (fully) fetched: the first step of an import only lists the
// shows, and the app fetches the episodes in a second step. If the app was closed during it, nothing
// continued it. The app asks here on start and carries on quietly. Jobs younger than 20 minutes are
// left alone (the import screen is probably still running them).
app.get("/import/pending", requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await getPool().query(
    `select j.id as job_id, count(*)::int as remaining
       from import_jobs j
       join import_job_shows s on s.import_job_id = j.id
      where j.user_id = $1 and s.synced = false and j.created_at < now() - interval '20 minutes'
      group by j.id, j.created_at
      order by j.created_at`,
    [req.userId]
  );
  res.json({ jobs: rows.map((r) => ({ jobId: r.job_id, remaining: r.remaining })) });
}));

// Progress of the FIRST import step (upload + matching), which the upload request itself only answers
// once everything is done. The app asks this every few seconds while it waits: how many of the
// show titles have been saved so far. doneShows is null for sources that only import movies (nothing
// to count per job there), so the app just shows the elapsed wait for those.
app.get("/import/active", requireAuth, asyncHandler(async (req, res) => {
  const since = new Date(Date.now() - IMPORT_RUNNING_WINDOW_MS).toISOString();
  const { data: job } = await supabase
    .from("import_jobs")
    .select("id, source, total_records, created_at")
    .eq("user_id", req.userId)
    .eq("status", "matching")
    .gt("created_at", since)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!job) return res.json({ active: false });
  let doneShows = null;
  if (job.source !== "letterboxd") {
    const { rows } = await getPool().query("select count(*)::int as n from import_job_shows where import_job_id = $1", [job.id]);
    doneShows = rows[0].n;
  }
  res.json({ active: true, jobId: job.id, source: job.source, total: job.total_records, doneShows, startedAt: job.created_at });
}));

app.get("/import/status/:jobId", requireAuth, asyncHandler(async (req, res) => {
  const job = await getOwnedJob(req.params.jobId, req.userId);
  res.json(job);
}));

app.post("/import/:jobId/sync-episodes", requireAuth, asyncHandler(async (req, res) => {
  const { jobId } = req.params;
  await getOwnedJob(jobId, req.userId);

  // The app calls this repeatedly with a small `limit` so every request is short and it can
  // show real progress ("120/615"). With no limit it still does everything in one call.
  // `skipTmdbIds` lists shows that already failed this run, so a failing show can't block
  // the loop by being picked again and again.
  const limit = Number.isInteger(req.body?.limit) && req.body.limit > 0 ? Math.min(req.body.limit, 100) : null;
  const skip = Array.isArray(req.body?.skipTmdbIds) ? req.body.skipTmdbIds.filter(Number.isInteger) : [];

  let query = supabase
    .from("import_job_shows")
    .select("*")
    .eq("import_job_id", jobId)
    .eq("synced", false);
  if (skip.length > 0) query = query.not("tmdb_id", "in", `(${skip.join(",")})`);
  if (limit) query = query.limit(limit);
  const { data: jobShows, error } = await query;
  if (error) throw error;

  let syncedCount = 0;
  let failedCount = 0;
  const failures = [];

  await forEachConcurrent(jobShows, 8, async (jobShow) => {
    try {
      await syncShowProgress(supabase, {
        userId: req.userId,
        showRowId: jobShow.show_id,
        tmdbId: jobShow.tmdb_id,
        episodesSeenCount: jobShow.episodes_seen_count,
        episodeLog: jobShow.episode_log,
        emotionLog: jobShow.emotion_log,
      });
      await supabase.from("import_job_shows").update({ synced: true }).eq("id", jobShow.id);
      syncedCount++;
    } catch (err) {
      failedCount++;
      failures.push({ tmdbId: jobShow.tmdb_id, error: err.message });
      console.error(`Episode sync failed for tmdb_id ${jobShow.tmdb_id}:`, err.message);
    }
  });

  const { count: totalCount } = await supabase
    .from("import_job_shows").select("id", { count: "exact", head: true }).eq("import_job_id", jobId);
  const { count: pendingCount } = await supabase
    .from("import_job_shows").select("id", { count: "exact", head: true }).eq("import_job_id", jobId).eq("synced", false);

  res.json({
    totalShows: totalCount ?? jobShows.length,
    remaining: pendingCount ?? 0,
    syncedCount,
    failedCount,
    failures: failures.slice(0, 10),
    failedTmdbIds: failures.map((f) => f.tmdbId),
  });
}));

// Titles from this person's imports that still wait for a decision, so the review screen can be opened again later
// (not only right after an import). Oldest 100 first.
app.get("/import/unmatched-open", requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await getPool().query(
    `select * from (
       select distinct on (lower(u.raw_title)) u.id, u.raw_title, u.candidate_tmdb_ids, u.import_job_id
         from import_unmatched u
         join import_jobs j on j.id = u.import_job_id
        where j.user_id = $1 and u.resolved = false
        order by lower(u.raw_title), j.created_at desc, u.id
     ) t
     order by t.raw_title
     limit 100`,
    [req.userId]
  );
  res.json({ rows });
}));

// The same title often sits in several of one person's imports (they imported more than once). Handling it once
// closes all of them, so it is not offered again.
async function closeSameTitleRows(userId, rawTitle, tmdbId) {
  try {
    await getPool().query(
      `update import_unmatched u set resolved = true, resolved_tmdb_id = coalesce($3::int, u.resolved_tmdb_id)
         from import_jobs j
        where j.id = u.import_job_id and j.user_id = $1 and u.resolved = false and lower(u.raw_title) = lower($2)`,
      [userId, rawTitle, tmdbId == null ? null : Number(tmdbId)]
    );
  } catch (e) {
    console.error("closeSameTitleRows failed:", e.message);
  }
}

// "Skip" in the review screen: the title stops being offered (nothing is added).
app.post("/import/unmatched/:rowId/dismiss", requireAuth, asyncHandler(async (req, res) => {
  const { data: row, error } = await supabase
    .from("import_unmatched")
    .select("id, raw_title, import_jobs!inner(user_id)")
    .eq("id", req.params.rowId)
    .single();
  if (error || !row) return res.status(404).json({ error: "Unmatched row not found" });
  if (row.import_jobs.user_id !== req.userId) return res.status(403).json({ error: "Not your import job" });
  await supabase.from("import_unmatched").update({ resolved: true }).eq("id", req.params.rowId);
  await closeSameTitleRows(req.userId, row.raw_title, null);
  await syncImportReviewNotification(req.userId);
  res.json({ ok: true });
}));

app.get("/import/:jobId/unmatched", requireAuth, asyncHandler(async (req, res) => {
  await getOwnedJob(req.params.jobId, req.userId);
  const { data, error } = await supabase.from("import_unmatched").select("*").eq("import_job_id", req.params.jobId);
  if (error) throw error;
  res.json(data);
}));

app.post("/import/unmatched/:rowId/resolve", requireAuth, asyncHandler(async (req, res) => {
  const { tmdbId } = req.body;
  const { data: row, error } = await supabase
    .from("import_unmatched")
    .select("*, import_jobs!inner(user_id)")
    .eq("id", req.params.rowId)
    .single();
  if (error || !row) return res.status(404).json({ error: "Unmatched row not found" });
  if (row.import_jobs.user_id !== req.userId) return res.status(403).json({ error: "Not your import job" });

  await supabase.from("import_unmatched").update({ resolved_tmdb_id: tmdbId, resolved: true }).eq("id", req.params.rowId);
  await upsertShowProgress(req.userId, { title: row.raw_title, match: { tmdbId }, episodesSeenCount: 0, isArchived: false }, row.import_job_id, {});
  await closeSameTitleRows(req.userId, row.raw_title, tmdbId);
  await syncImportReviewNotification(req.userId);
  res.json({ ok: true });
}));

// Admin: re-tries a finished import's leftover titles with the film fallback (shared-secret protected, same
// pattern as the cron endpoints). Titles that are films go to that person's watched movies and the row is closed.
app.post("/admin/import/:jobId/rematch", asyncHandler(async (req, res) => {
  if (!process.env.CRON_SECRET || req.headers["x-cron-secret"] !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { data: job, error: jobErr } = await supabase.from("import_jobs").select("id, user_id, matched_records, unmatched_records").eq("id", req.params.jobId).single();
  if (jobErr || !job) return res.status(404).json({ error: "Import job not found" });
  const { data: rows, error: rowsErr } = await supabase.from("import_unmatched").select("id, raw_title").eq("import_job_id", job.id).eq("resolved", false);
  if (rowsErr) throw rowsErr;
  const converted = [];
  const remaining = [];
  for (const row of rows || []) {
    try {
      // First as a show (the matcher has been improved since the import ran), then as a film.
      const show = await matchShow(row.raw_title);
      if (show.status === "matched") {
        await upsertShowProgress(job.user_id, { title: row.raw_title, match: { tmdbId: show.tmdbId }, episodesSeenCount: 0, isArchived: false }, job.id, {});
        await supabase.from("import_unmatched").update({ resolved: true, resolved_tmdb_id: show.tmdbId }).eq("id", row.id);
        converted.push(`${row.raw_title} -> show ${show.tmdbId}`);
        continue;
      }
      const film = await matchMovieStrict(row.raw_title);
      if (film) {
        await setMovieStatus(supabase, job.user_id, {
          tmdb_id: film.id, title: film.title, poster_path: film.poster_path,
          release_date: film.release_date || null, runtime: null, overview: film.overview || null,
        }, "watched");
        await supabase.from("import_unmatched").update({ resolved: true }).eq("id", row.id);
        converted.push(`${row.raw_title} -> ${film.title} (${(film.release_date || "").slice(0, 4)})`);
        continue;
      }
    } catch (e) {
      console.error(`Rematch: "${row.raw_title}" failed:`, e.message);
    }
    remaining.push(row.raw_title);
  }
  if (converted.length) {
    await supabase.from("import_jobs").update({
      matched_records: (job.matched_records || 0) + converted.length,
      unmatched_records: remaining.length,
      status: remaining.length ? "needs_review" : "completed",
    }).eq("id", job.id);
  }
  if (converted.length) await syncImportReviewNotification(job.user_id);
  res.json({ converted, remaining });
}));

const aiChatRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests — please slow down and try again in a minute." },
});

const AI_DAILY_LIMIT = 5;

// Must exactly match the entitlement identifier configured in the
// Must exactly match the entitlement IDENTIFIER configured in the
// RevenueCat dashboard — "scenera_pro" (not the display name "Scenera Pro").
const REVENUECAT_ENTITLEMENT_ID = "scenera_pro";
const REVENUECAT_SECRET_KEY = process.env.REVENUECAT_SECRET_KEY;

// Asks RevenueCat directly whether this user currently holds an
// active "Scenera Pro" entitlement — the RevenueCat app_user_id is
// always the same as our own Supabase user id (see how the SDK is
// configured on the frontend), so no extra mapping is needed.
// Fails closed (treats errors as "not Pro") rather than open, since
// the failure mode of under-granting Pro is a minor inconvenience,
// while over-granting it would mean unlimited free AI usage.
async function isUserPro(userId) {
  try {
    const res = await fetch(`https://api.revenuecat.com/v1/subscribers/${userId}`, {
      headers: { Authorization: `Bearer ${REVENUECAT_SECRET_KEY}` },
    });
    if (!res.ok) return false;
    const data = await res.json();
    const entitlement = data.subscriber?.entitlements?.[REVENUECAT_ENTITLEMENT_ID];
    if (!entitlement) return false;
    if (!entitlement.expires_date) return true; // non-expiring entitlement
    return new Date(entitlement.expires_date) > new Date();
  } catch (e) {
    console.error("RevenueCat Pro check failed:", e.message);
    return false;
  }
}

// Gives the frontend everything it needs to detect a "gap" in
// watched episodes across ALL seasons at once — the show detail
// screen otherwise only ever knows about the single season currently
// being viewed, which isn't enough to notice "you marked episode 5
// but never marked 1-4" if those earlier episodes are in a season
// the person never opened this visit. Reuses the same
// fetchAllEpisodes/cacheEpisodes pipeline the import already relies
// on, rather than duplicating that TMDB-fetching logic here.
// Powers the Android home-screen widget — the single soonest-upcoming
// unwatched episode across everything the user is tracking. Kept to
// exactly one item for a clean, simple V1 widget rather than a list.
app.get("/widget/next-up", requireAuth, asyncHandler(async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);

  // One direct query instead of the embedded Supabase select: that one joined every future episode of every
  // show the person tracks and timed out ("canceling statement due to statement timeout", Sentry NODE-EXPRESS-9)
  // for people with many shows. Here the database starts from this person's tracked shows, takes only
  // episodes not yet watched by them (so nothing is capped at 1000 rows) and stops at the first one.
  const { rows: nextRows } = await getPool().query(
    `select e.id, e.air_date, e.show_id, s.tmdb_id, s.title, s.poster_path
       from user_watchlist w
       join episodes e on e.show_id = w.show_id
       join shows s on s.id = w.show_id
      where w.user_id = $1
        and w.status in ('watching', 'up_to_date')
        and e.air_date >= $2
        and not exists (select 1 from watched_episodes we where we.episode_id = e.id and we.user_id = $1)
      order by e.air_date asc
      limit 1`,
    [req.userId, today]
  );
  const row = nextRows[0];
  if (!row) return res.json({ hasNext: false });
  const next = { id: row.id, air_date: row.air_date instanceof Date ? row.air_date.toISOString().slice(0, 10) : row.air_date, show_id: row.show_id, shows: { tmdb_id: row.tmdb_id, title: row.title, poster_path: row.poster_path } };
  const isWatched = (r) => Array.isArray(r.watched_episodes) && r.watched_episodes.length > 0;

  // Progress-bar data for Widget 1: of this show's episodes that have
  // already aired, how many has the user watched. "currentEpisode" is
  // the next one up (watchedCount + 1), matching the "Ep X of Y"
  // phrasing the widget shows rather than a raw watched count. Same
  // embedded-watched-status approach as above, scoped to just this
  // show's aired episodes (never the user's whole watch history).
  const { data: showEpisodes, error: epErr } = await supabase
    .from("episodes")
    .select("id, watched_episodes(user_id)")
    .eq("show_id", next.show_id)
    .not("air_date", "is", null)
    .lte("air_date", today)
    .eq("watched_episodes.user_id", req.userId);
  if (epErr) throw epErr;

  const totalEpisodes = (showEpisodes || []).length;
  const watchedCount = (showEpisodes || []).filter(isWatched).length;
  const currentEpisode = totalEpisodes > 0 ? Math.min(watchedCount + 1, totalEpisodes) : 0;
  const progressPercentage = totalEpisodes > 0 ? Math.round((watchedCount / totalEpisodes) * 100) : 0;

  res.json({
    hasNext: true,
    tmdbId: next.shows.tmdb_id,
    title: next.shows.title,
    airDate: next.air_date,
    posterPath: next.shows.poster_path,
    currentEpisode,
    totalEpisodes,
    progressPercentage,
  });
}));

// Shared by /widget/continue-watching and /widget/watch-next-list: the
// earliest already-aired, unwatched episode for EACH show the user is
// actively tracking, one row per show, already sorted (recency of
// actual viewing first, then earliest gap air date as tiebreak — see
// the SQL function's ORDER BY for the exact rule).
//
// This used to be N+1 JS-side queries (2 round trips PER tracked
// show, all fired in parallel via Promise.all) — for someone tracking
// dozens of shows, that's 100+ simultaneous requests to Supabase on
// every single widget refresh, across 2-3 widgets calling this
// independently near-simultaneously on every app open. That pattern
// amplified a routine Supabase slowdown into an outage-feeling one for
// the user (see the Sept 28 incident) and would only get worse as the
// user base grows, so it's now a single call to a Postgres function
// (get_ready_to_watch_by_show, defined directly in Supabase) that does
// the same work — matching gap-selection and sort logic — in one
// round trip no matter how many shows are tracked.
async function getReadyToWatchByShow(userId, today) {
  const { data, error } = await supabase.rpc("get_ready_to_watch_by_show", {
    p_user_id: userId,
    p_today: today,
  });
  if (error) throw error;

  return (data || []).map((row) => ({
    id: row.episode_id,
    show_id: row.show_id,
    season_number: row.season_number,
    episode_number: row.episode_number,
    air_date: row.air_date,
    shows: {
      id: row.show_id,
      tmdb_id: row.tmdb_id,
      title: row.title,
      poster_path: row.poster_path,
    },
    lastWatchedAt: row.last_watched_at,
    gapCount: row.gap_count,
  }));
}

// Second widget — "Poster Clock": a decorative live clock overlaid on
// a full-bleed backdrop from one of the user's tracked shows, picked
// once per calendar day (stable all day, changes tomorrow) from
// everything in "watching"/"up_to_date" status. This replaces the old
// "Ready to Watch" widget (episodes ready to check in) — that concept
// kept surfacing confusing numbers (backlog shows with huge unwatched
// counts mixed in with genuinely new episodes) and was dropped
// entirely rather than patched again; this widget carries no
// episode-readiness logic at all, it's purely "your shows, on your
// home screen". getReadyToWatchByShow() below is still used by the
// Continue Watching and Watch Next widgets — only this endpoint changed.
app.get("/widget/poster-clock", requireAuth, asyncHandler(async (req, res) => {
  const { data: trackedRows, error: trackedErr } = await supabase
    .from("user_watchlist")
    .select("shows(id, tmdb_id, title, poster_path)")
    .eq("user_id", req.userId)
    .in("status", ["watching", "up_to_date"]);
  if (trackedErr) throw trackedErr;

  const shows = (trackedRows || []).map((r) => r.shows).filter(Boolean);
  if (shows.length === 0) return res.json({ hasShow: false });

  // Deterministic pick that's stable for the whole day (so the widget
  // doesn't change show on every periodic refresh) but rotates daily —
  // a simple string hash of today's date + user id, modulo the
  // tracked-shows count. Doesn't need to be cryptographically random,
  // just evenly spread and reproducible within the same day.
  const today = new Date().toISOString().slice(0, 10);
  const seed = `${req.userId}-${today}`;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  const pick = shows[hash % shows.length];

  // Not every TMDB show has a backdrop_path (some have none at all),
  // and the fetch itself can fail transiently. Either way the widget
  // shouldn't render as a bare black box — fall back to the show's
  // poster (already stored locally, no extra TMDB call) so there's
  // always something behind the clock.
  let backdropPath = null;
  try {
    backdropPath = await getShowBackdrop(pick.tmdb_id);
  } catch (err) {
    console.error("widget/poster-clock: backdrop fetch failed:", err.message);
    Sentry.captureException(err, { tags: { widget: "poster-clock" } });
  }

  res.json({
    hasShow: true,
    tmdbId: pick.tmdb_id,
    title: pick.title,
    backdropPath,
    posterPath: pick.poster_path || null,
  });
}));

// Third widget — a wide cinematic banner for whichever show is most
// "front of mind" right now: reuses the same earliest-unwatched-aired
// pick as /widget/ready-to-watch (falling back to the soonest-upcoming
// premiere from /widget/next-up's pool if nothing is ready), but adds
// a live TMDB backdrop fetch since `shows` has no backdrop_path column.
// The widget refreshes often and this is the heaviest question for the database: each person's answer is kept
// 10 minutes (and an older one is used if the database doesn't answer), so one slow phone can't tie up the pool.
const widgetCwCache = new Map();
app.get("/widget/continue-watching", requireAuth, (req, res, next) => {
  const hit = widgetCwCache.get(req.userId);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return res.json(hit.body);
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode < 400) {
      widgetCwCache.set(req.userId, { at: Date.now(), body });
      if (widgetCwCache.size > 5000) widgetCwCache.delete(widgetCwCache.keys().next().value);
    }
    return json(body);
  };
  req.widgetStale = hit?.body || null;
  next();
}, asyncHandler(async (req, res) => {
  try {
    return await continueWatchingWidget(req, res);
  } catch (e) {
    if (req.widgetStale) return res.json(req.widgetStale);
    throw e;
  }
}));
async function continueWatchingWidget(req, res) {
  const today = new Date().toISOString().slice(0, 10);

  const readyShows = await getReadyToWatchByShow(req.userId, today);
  let pick = readyShows[0];

  if (!pick) {
    // Nothing ready to watch — fall back to the soonest upcoming
    // premiere so the widget still has something cinematic to show.
    // Plain SQL, starting from the person's shows (the REST join started from every future episode and timed out).
    const { rows: up } = await getPool().query(
      `select e.id, e.show_id, e.season_number, e.episode_number, e.air_date, s.tmdb_id, s.title
         from user_watchlist uw join shows s on s.id = uw.show_id join episodes e on e.show_id = uw.show_id
        where uw.user_id = $1 and uw.status in ('watching', 'up_to_date') and e.air_date >= $2::date
        order by e.air_date asc limit 1`, [req.userId, today]);
    pick = up[0] ? { ...up[0], shows: { id: up[0].show_id, tmdb_id: up[0].tmdb_id, title: up[0].title } } : undefined;
  }

  if (!pick) return res.json({ hasShow: false });

  let backdropPath = null;
  try {
    backdropPath = await getShowBackdrop(pick.shows.tmdb_id);
  } catch (err) {
    console.error("widget/continue-watching: backdrop fetch failed:", err.message);
  }

  res.json({
    hasShow: true,
    tmdbId: pick.shows.tmdb_id,
    title: pick.shows.title,
    seasonNumber: pick.season_number,
    episodeNumber: pick.episode_number,
    backdropPath,
  });
}

// Powers the "Watch Next" home-screen LIST widget (multiple shows at
// once, each with a background-markable checkbox) — same underlying
// pick-and-order logic as /widget/ready-to-watch (recency of actual
// viewing first, oldest gap as tiebreaker), just returning the whole
// list instead of only the top one. Capped at 15 rows — plenty for a
// scrollable widget list without ever needing pagination there.
app.get("/widget/watch-next-list", requireAuth, asyncHandler(async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);

  // Sentry NODE-EXPRESS-A (28 Sep 2026): a transient Supabase outage
  // (Cloudflare 502 upstream of Supabase) during this call surfaced as
  // an unhandled 500 from this endpoint, 11 times in ~30 minutes. This
  // is a background widget refresh with no one watching for an error
  // screen — there's nothing useful to show the person for a blip that
  // isn't their fault, and it isn't actionable for us either. Same
  // graceful-degrade shape as the backdrop fetch in
  // /widget/continue-watching above: log it, return an empty list
  // instead of a 500, and let the next scheduled refresh pick it back
  // up once Supabase is back.
  let readyShows = [];
  try {
    readyShows = await getReadyToWatchByShow(req.userId, today);
  } catch (err) {
    console.error("widget/watch-next-list: getReadyToWatchByShow failed:", err.message);
  }

  res.json({
    items: readyShows.slice(0, 15).map((r) => ({
      episodeId: r.id,
      tmdbId: r.shows.tmdb_id,
      title: r.shows.title,
      posterPath: r.shows.poster_path,
      seasonNumber: r.season_number,
      episodeNumber: r.episode_number,
    })),
  });
}));

// Powers the "Upcoming Episodes" home-screen LIST widget — the
// soonest still-unaired episode for EACH tracked show, sorted
// chronologically (soonest first). Read-only (no checkbox), so unlike
// getReadyToWatchByShow this doesn't need any watched-status check at
// all — a not-yet-aired episode is never "watched". Queried per show
// for the same reason as getReadyToWatchByShow: a global
// most-recent-N-rows query can silently drop a show whose next
// episode is further out than 15 other shows' nearer ones.
async function getUpcomingByShow(userId, today) {
  const { data: trackedRows, error: trackedErr } = await supabase
    .from("user_watchlist")
    .select("show_id, shows(id, tmdb_id, title, poster_path)")
    .eq("user_id", userId)
    .in("status", ["watching", "up_to_date"]);
  if (trackedErr) throw trackedErr;

  const perShow = await Promise.all(
    (trackedRows || [])
      .filter((tw) => tw.shows)
      .map(async (tw) => {
        const { data: eps, error: epErr } = await supabase
          .from("episodes")
          .select("id, season_number, episode_number, air_date")
          .eq("show_id", tw.show_id)
          .gte("air_date", today)
          .order("air_date", { ascending: true })
          .limit(1);
        if (epErr) throw epErr;
        const next = (eps || [])[0];
        return next ? { ...next, shows: tw.shows } : null;
      })
  );

  return perShow.filter(Boolean).sort((a, b) => (a.air_date < b.air_date ? -1 : 1));
}

app.get("/widget/upcoming-list", requireAuth, asyncHandler(async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);

  // Same graceful-degrade reasoning as /widget/watch-next-list above
  // (Sentry NODE-EXPRESS-A, 28 Sep 2026 Supabase outage) — this pulls
  // from the same per-show Supabase query path, so it's exposed to the
  // identical failure mode.
  let upcoming = [];
  try {
    upcoming = await getUpcomingByShow(req.userId, today);
  } catch (err) {
    console.error("widget/upcoming-list: getUpcomingByShow failed:", err.message);
  }

  res.json({
    items: upcoming.slice(0, 15).map((r) => ({
      episodeId: r.id,
      tmdbId: r.shows.tmdb_id,
      title: r.shows.title,
      posterPath: r.shows.poster_path,
      seasonNumber: r.season_number,
      episodeNumber: r.episode_number,
      airDate: r.air_date,
    })),
  });
}));

// Called directly by the native side (a background BroadcastReceiver,
// not the app UI) when the person taps the checkbox on a "Watch Next"
// widget row — marks that one episode watched without ever opening
// the app. Deliberately its own tiny endpoint rather than routing
// through the app's own Supabase-direct write path: the widget only
// carries a bearer access token (via requireAuth, same as every other
// /widget/* route), no live Supabase client/session.
app.post("/widget/mark-watched", requireAuth, asyncHandler(async (req, res) => {
  const { episodeId } = req.body || {};
  if (!episodeId) return res.status(400).json({ error: "episodeId is required" });

  const { error } = await supabase
    .from("watched_episodes")
    .upsert(
      { user_id: req.userId, episode_id: episodeId, source: "manual" },
      { onConflict: "user_id,episode_id" }
    );
  if (error) throw error;

  res.json({ ok: true });
}));

// How long a cached episode list is trusted before we go back to TMDB
// for a still-airing show. Ended/canceled shows never go stale (their
// episode list can't change), so they skip this entirely once synced.
const EPISODE_SYNC_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

// A show's poster_path is stored once, when it's first added. If TMDB
// had no artwork yet at that moment (new/announced shows), the card in
// the Shows list stayed blank forever. The app calls this when a show
// is opened and its stored poster differs from TMDB's current one.
app.post("/shows/:tmdbId/refresh-poster", requireAuth, asyncHandler(async (req, res) => {
  const tmdbId = Number(req.params.tmdbId);
  if (!Number.isInteger(tmdbId)) return res.status(400).json({ error: "Invalid show id" });

  const { data: showRow } = await supabase.from("shows").select("id, poster_path").eq("tmdb_id", tmdbId).maybeSingle();
  if (!showRow) return res.json({ posterPath: null, updated: false });

  const posterPath = await getShowPoster(tmdbId);
  if (!posterPath || posterPath === showRow.poster_path) return res.json({ posterPath: showRow.poster_path, updated: false });

  const { error } = await supabase.from("shows").update({ poster_path: posterPath }).eq("id", showRow.id);
  if (error) throw error;
  res.json({ posterPath, updated: true });
}));

app.get("/shows/:tmdbId/full-progress", requireAuth, asyncHandler(async (req, res) => {
  const tmdbId = req.params.tmdbId;

  const { data: showRow } = await supabase
    .from("shows")
    .select("id, status, episodes_synced_at")
    .eq("tmdb_id", tmdbId)
    .single();
  if (!showRow) {
    // Not tracked at all yet — nothing could possibly be marked
    // watched, so there's no gap to detect. (In practice the frontend
    // only calls this once a show is already tracked, since that's
    // the only way to mark an episode watched in the first place.)
    return res.json({ episodes: [], watchedEpisodeIds: [], showStatus: null });
  }

  // Was this show's episode list already synced recently enough to
  // trust as-is? An ended/canceled show's episode list can never
  // change again, so any past sync is good forever. A still-airing
  // show can get new episodes at any time, so we only trust a sync
  // from within the last few hours.
  const isFinished = showRow.status === "Ended" || showRow.status === "Canceled";
  const syncedRecently = showRow.episodes_synced_at &&
    Date.now() - new Date(showRow.episodes_synced_at).getTime() < EPISODE_SYNC_TTL_MS;
  const neverSynced = !showRow.episodes_synced_at;

  // A show can be "never synced" yet already have its episode list: imports write the whole list
  // (not only the watched ones). Serve that straight away and sync with TMDB in the background,
  // instead of making the first open wait on TMDB (ticks stayed dimmed for several seconds).
  let preloadedEpisodes = null;
  if (neverSynced) {
    const { data: pre, error: preErr } = await supabase
      .from("episodes")
      .select("id, season_number, episode_number, air_date")
      .eq("show_id", showRow.id)
      .order("season_number", { ascending: true })
      .order("episode_number", { ascending: true });
    if (preErr) throw preErr;
    if (pre && pre.length > 0) preloadedEpisodes = pre;
  }

  let cached, showStatus;
  if (neverSynced && !preloadedEpisodes) {
    // Nothing cached at all yet for this show, for ANY user — there's
    // no stale-but-usable data to fall back on, so this one request
    // has to actually wait on TMDB. Every other view of this same show,
    // by this user or anyone else, benefits from the cache this writes.
    const fetched = await fetchAllEpisodes(tmdbId);
    cached = await cacheEpisodes(supabase, showRow.id, fetched.episodes);
    showStatus = fetched.showStatus;
    await supabase
      .from("shows")
      .update({ status: showStatus, episodes_synced_at: new Date().toISOString(), avg_episode_runtime: fetched.episodeRunTime })
      .eq("id", showRow.id);
    // Separate update so a missing genres column (migration not run yet) can never break the sync above.
    await supabase.from("shows").update({ genres: fetched.genres, first_air_year: fetched.firstAirYear }).eq("id", showRow.id);
    // Own update again: origin_country needs migrations/shows_origin_country.sql; before that it just fails quietly.
    await supabase.from("shows").update({ origin_country: fetched.originCountry }).eq("id", showRow.id).then(() => {}, () => {});
  } else {
    // We have SOMETHING cached — serve it immediately even if stale,
    // so the person never waits on TMDB for a show that's already
    // been synced once. If it's due for a refresh (still-airing show
    // past the TTL), kick that off in the background: it updates the
    // cache for next time but never blocks this response.
    let existingEpisodes = preloadedEpisodes;
    if (!existingEpisodes) {
      const { data, error: epErr } = await supabase
        .from("episodes")
        .select("id, season_number, episode_number, air_date")
        .eq("show_id", showRow.id)
        .order("season_number", { ascending: true })
        .order("episode_number", { ascending: true });
      if (epErr) throw epErr;
      existingEpisodes = data;
    }
    cached = existingEpisodes || [];
    showStatus = showRow.status;

    if (neverSynced || (!isFinished && !syncedRecently)) {
      fetchAllEpisodes(tmdbId)
        .then(async (fetched) => {
          await cacheEpisodes(supabase, showRow.id, fetched.episodes);
          await supabase
            .from("shows")
            .update({ status: fetched.showStatus, episodes_synced_at: new Date().toISOString(), avg_episode_runtime: fetched.episodeRunTime })
            .eq("id", showRow.id);
          await supabase.from("shows").update({ genres: fetched.genres, first_air_year: fetched.firstAirYear }).eq("id", showRow.id);
          await supabase.from("shows").update({ origin_country: fetched.originCountry }).eq("id", showRow.id).then(() => {}, () => {});
        })
        .catch((err) => console.error(`Background episode sync failed for tmdbId=${tmdbId}:`, err.message));
    }
  }

  // Filter by the show (a join), NOT by .in(<every episode id>): a show with
  // hundreds of episodes made that request URL too long / hit the default
  // 1000-row cap, the error was swallowed, and every episode came back as
  // "not watched" (then marking one failed with a duplicate-key error).
  // Paged so a show with >1000 watched episodes still comes back whole.
  const watchedIds = [];
  let firstWatchedAt = null, lastWatchedAt = null; // earliest / latest watch date, for "Started · Finished" on the show page
  for (let from = 0; ; from += 1000) {
    const { data: page, error: wErr } = await supabase
      .from("watched_episodes")
      .select("episode_id, watched_at, episodes!inner(show_id)")
      .eq("user_id", req.userId)
      .eq("episodes.show_id", showRow.id)
      .order("episode_id", { ascending: true })
      .range(from, from + 999);
    if (wErr) throw wErr;
    (page || []).forEach((w) => {
      watchedIds.push(w.episode_id);
      if (w.watched_at) {
        if (!firstWatchedAt || w.watched_at < firstWatchedAt) firstWatchedAt = w.watched_at;
        if (!lastWatchedAt || w.watched_at > lastWatchedAt) lastWatchedAt = w.watched_at;
      }
    });
    if (!page || page.length < 1000) break;
  }

  res.json({
    // air_date: lets the app tell "seen everything that has aired" (Up to date) right away.
    episodes: cached.map((e) => ({ id: e.id, season_number: e.season_number, episode_number: e.episode_number, air_date: e.air_date || null })),
    watchedEpisodeIds: watchedIds,
    firstWatchedAt,
    lastWatchedAt,
    showStatus,
  });
}));

// Invite a friend: my own short invite code (created on first use).
app.get("/invite/code", requireAuth, asyncHandler(async (req, res) => {
  res.json({ code: await getOrCreateInviteCode(req.userId) });
}));

// For a freshly signed-up person who came through an invite link: the inviter's name (never id/email).
app.get("/invite/inviter", requireAuth, asyncHandler(async (req, res) => {
  const inviter = await findInviterByCode(String(req.query.code || "").toLowerCase());
  if (!inviter || inviter.id === req.userId) return res.json({ inviter: null });
  res.json({ inviter: { name: inviter.name, canFollow: await require("./follows").isPublicUser(inviter.id) } });
}));

// The person tapped "Add as friend" on that prompt: sends a normal friend request to the inviter.
app.post("/invite/accept", requireAuth, asyncHandler(async (req, res) => {
  const inviter = await findInviterByCode(String(req.body?.code || "").toLowerCase());
  if (!inviter) return res.json({ ok: true });
  res.json(await sendFriendRequest(supabase, req.userId, { id: inviter.id }));
}));

// "Follow only" on that prompt: follows the inviter without a friend request (needs their profile to be public).
app.post("/invite/follow", requireAuth, asyncHandler(async (req, res) => {
  const inviter = await findInviterByCode(String(req.body?.code || "").toLowerCase());
  if (!inviter || inviter.id === req.userId) return res.json({ ok: true });
  try {
    res.json(await require("./follows").follow(supabase, req.userId, inviter.id));
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    throw e;
  }
}));

app.post("/friends/request", requireAuth, asyncHandler(async (req, res) => {
  const { email, username } = req.body;
  if (!email && !username) return res.status(400).json({ error: "email or username is required" });
  const target = username ? await findUserByUsername(username) : await findUserByEmail(email);
  const result = await sendFriendRequest(supabase, req.userId, target);
  res.json(result);
}));

// Lets a user pick their own username — used so people can be added
// as a friend without ever sharing their email (e.g. inviting a
// whole online community to "search my username and add me").
// Case-insensitive uniqueness is enforced at the DB level; a 23505
// (unique violation) here means it's already taken.
app.post("/profile/username", requireAuth, asyncHandler(async (req, res) => {
  const { username } = req.body;
  if (!username || !/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: "Username must be 3-20 characters — letters, numbers, and underscores only." });
  }
  const { error } = await supabase
    .from("user_profiles")
    .upsert({ user_id: req.userId, username }, { onConflict: "user_id" });
  if (error) {
    if (error.code === "23505") {
      return res.status(409).json({ error: "That username is already taken." });
    }
    throw error;
  }
  res.json({ ok: true, username });
}));

app.get("/profile/username", requireAuth, asyncHandler(async (req, res) => {
  const { data } = await supabase.from("user_profiles").select("username").eq("user_id", req.userId).maybeSingle();
  res.json({ username: data?.username || null });
}));

// Early-account "ticket": number = signup order (created_at), tier by range.
// Only the first 1,000 accounts get one; everyone else gets { ticket: null }.
app.get("/profile/pioneer", requireAuth, asyncHandler(async (req, res) => {
  // The stored number never moves (see getPioneerNumber). If it can't be read or written
  // (e.g. no permission on auth.users), fall back to the live signup rank, as before.
  let number = null, joined = null;
  try {
    const row = await getPioneerNumber(req.userId);
    if (row) { number = row.number; joined = row.created_at; }
  } catch (e) {
    console.error("pioneer number lookup failed, using live rank:", e.message);
    const row = await getSignupRank(req.userId);
    if (row) { number = row.rank; joined = row.created_at; }
  }
  if (!number || number > 1000) return res.json({ ticket: null });
  const tier = number <= 100 ? "premiere" : number <= 500 ? "matinee" : "early";
  res.json({ ticket: { number, tier, joined } });
}));

// "Export my data" — the account's full data as JSON (see accountExport.js).
// Registered before DELETE /account only for readability; different method.
app.get("/account/export", requireAuth, asyncHandler(async (req, res) => {
  const payload = await buildAccountExport(supabase, req.userId, req.userEmail);
  res.setHeader("Cache-Control", "no-store");
  res.json(payload);
}));

// Same export as a zip (JSON + one CSV per list + README) — what the app downloads.
app.get("/account/export.zip", requireAuth, asyncHandler(async (req, res) => {
  const payload = await buildAccountExport(supabase, req.userId, req.userEmail);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/zip");
  res.send(buildExportZip(payload));
}));

// Marketing helper: upcoming doramas/anime/Turkish series as ready-to-post
// cards (page at /tools/release-cards). Public TMDB data only, cached.
mountReleaseCards(app, asyncHandler);
require("./xmasGreeting").mountXmas(app, supabase); // one-off Christmas greeting, 24 Dec 2026 20:00 Athens
require("./newYearGreeting").mountNewYear(app, supabase); // one-off New Year greeting, 1 Jan 2027 12:00 Athens, push with picture
require("./xmasEmail").mountXmasEmail(app); // one-off Christmas email, 25 Dec 2026 18:00 Athens, to people with no push
require("./waitingEmail").mountWaitingEmail(); // one-off email, 26 Dec 2026 20:00 Athens: "N episodes are waiting for you" to new people away 3 days
require("./yearEmail").mountYearEmail(supabase, (...a) => sendPushToUser(...a)); // "Your 2026 on Scenera": 30 + 31 Dec 2026 19:00 Athens, email (90/day, no push) + push on 30 Dec
require("./importFailures").mountImportFixed(app, supabase, (...a) => sendPushToUser(...a)); // /admin/import-fixed?source=Trakt: tells people whose upload failed that it works now
require("./publicProfileNudge").mountPublicProfileNudge(supabase, (...a) => sendPushToUser(...a)); // one-off, 26 Dec 2026 19:00 Athens: "make your profile public" tip
require("./xFollowNudge").mountXFollowNudge(supabase, (...a) => sendPushToUser(...a)); // one-off, 27 Dec 2026 19:00 Athens: "follow us on X"
mountComms(app, { requireAuth, asyncHandler });
mountCommsWrite(app, { requireAuth, asyncHandler });
require("./journey").mountJourney(app, { requireAuth, asyncHandler });
require("./friendProfile").mountFriendProfile(app, { supabase, requireAuth, asyncHandler });
require("./follows").mountFollows(app, { supabase, requireAuth, asyncHandler });
require("./badges").mountBadges(app, { requireAuth, asyncHandler });
// Locked to the developer account while TMDB's answer on image use is pending (see scenes.js).
require("./scenes").mountScenes(app, { supabase, requireAuth, asyncHandler });
// One-off admin call that finishes imports whose episode step never completed (see finishImports.js).
require("./finishImports").mountFinishImports(app, {
  supabase, asyncHandler, syncShowProgress, forEachConcurrent,
  // sendPushToUser is required further down this file; looked up only when an alert is actually sent.
  sendAlert: (title, body) => sendPushToUser(supabase, process.env.ADMIN_USER_ID || "47d65eeb-e49b-4854-a5e4-64b468541886", { title, body: String(body).slice(0, 160) }),
});
// Titles an import could not find on TMDB are retried weekly and added to Planned (see pendingTitles.js).
require("./pendingTitles").mountPendingTitles({
  supabase, forEachConcurrent, searchMovie, searchShow,
  sendPushToUser: (...args) => sendPushToUser(...args), // required further down this file
});
// Custom lists (needs migrations/user_lists.sql) + the public /l/:slug page.
require("./lists").mountLists(app, { supabase, requireAuth, asyncHandler });
// My Top 10 movies per year (needs migrations/top_movies.sql).
require("./topMovies").mountTopMovies(app, { requireAuth, asyncHandler });
require("./communitySuggest").mountCommunitySuggest(app, { requireAuth, asyncHandler });
// Live feed: closed test for the e-mails in LIVE_TESTERS until LIVE_OPEN=true (see live.js). Tables are created on first use.
require("./live").mountLive(app, { requireAuth, asyncHandler, supabase, sendPushToUser: (...args) => sendPushToUser(...args) }); // sendPushToUser is required further down this file
// Soundtrack songs of a title + the ones a person saved (needs migrations/user_saved_tracks.sql for saving).
require("./soundtracks").mountSoundtracks(app, { requireAuth, asyncHandler });
require("./shareCards").mountShareCards(app, { requireAuth, asyncHandler, express });
require("./titlePages").mountTitlePages(app, { asyncHandler });

// Real, in-app account deletion — required by Google Play policy
// alongside the web-based deletion link already in delete-account.html
// (that page stays as the fallback for someone who's already
// uninstalled the app). Deletes every row this account owns first —
// regardless of whether foreign keys cascade automatically — then
// deletes the auth.users row itself last, so nothing is ever left
// pointing at a user_id that no longer exists.
app.delete("/account", requireAuth, asyncHandler(async (req, res) => {
  const userId = req.userId;

  await supabase.from("watched_episodes").delete().eq("user_id", userId);
  await supabase.from("user_watchlist").delete().eq("user_id", userId);
  await supabase.from("ai_usage_daily").delete().eq("user_id", userId);
  await supabase.from("push_tokens").delete().eq("user_id", userId);
  await supabase.from("user_title_notes").delete().eq("user_id", userId);
  await supabase.from("friend_connections").delete().or(`requester_id.eq.${userId},recipient_id.eq.${userId}`);
  // Live posts, replies, likes and reports by this account. Not best-effort: if it fails the deletion fails and can be
  // retried, so public posts never outlive the account.
  await require("./live").deleteUserLiveData(userId);

  // Best-effort — import history and the avatar file aren't core
  // personal-identity data once disconnected from the account, so a
  // failure here shouldn't block the actual account deletion below.
  try {
    await supabase.from("import_jobs").delete().eq("user_id", userId);
  } catch (e) {
    console.error(`Import history cleanup failed for ${userId} (non-fatal):`, e.message);
  }
  // Every uploaded file lives under "<userId>/" in its bucket: the avatar and the pictures attached to comments.
  // (Deleting the rows does not remove storage objects, so they are listed and removed here.)
  for (const bucket of ["avatars", "comment-images"]) {
    try {
      const { data: files } = await supabase.storage.from(bucket).list(userId, { limit: 1000 });
      if (files?.length) await supabase.storage.from(bucket).remove(files.map((f) => `${userId}/${f.name}`));
    } catch (e) {
      console.error(`${bucket} cleanup failed for ${userId} (non-fatal):`, e.message);
    }
  }

  const { error } = await supabase.auth.admin.deleteUser(userId);
  if (error) throw error;

  res.json({ ok: true });
}));

app.get("/friends", requireAuth, asyncHandler(async (req, res) => {
  const result = await listFriends(supabase, req.userId);
  res.json(result);
}));

// Friends Activity Feed v1 (see feed.js) — recent episode/movie
// watches from this user's accepted friends, newest first. Kept for
// now but no longer used by the client, which moved to the grouped
// /feed/friends view below (a flat feed doesn't scale past a
// handful of friends).
app.get("/feed", requireAuth, asyncHandler(async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
  const events = await getFriendsActivityFeed(supabase, req.userId, limit);
  res.json(events);
}));

// Activity Feed v2 — one row per friend (name, avatar, most recent
// watch time), sorted by recency. The client drills into a friend's
// own shows via /friends/:id/watching below.
app.get("/feed/friends", requireAuth, asyncHandler(async (req, res) => {
  const summary = await getFriendsSummary(supabase, req.userId);
  res.json(summary);
}));

app.post("/friends/:id/accept", requireAuth, asyncHandler(async (req, res) => {
  const result = await acceptFriendRequest(supabase, req.params.id, req.userId);
  res.json(result);
}));

app.post("/friends/:id/decline", requireAuth, asyncHandler(async (req, res) => {
  const result = await declineFriendRequest(supabase, req.params.id, req.userId);
  res.json(result);
}));

app.delete("/friends/:id", requireAuth, asyncHandler(async (req, res) => {
  const result = await removeFriend(supabase, req.params.id, req.userId);
  res.json(result);
}));

app.get("/friends/:id/favorites", requireAuth, asyncHandler(async (req, res) => {
  const result = await getFriendFavorites(supabase, req.params.id, req.userId);
  res.json(result);
}));

// Shows a friend has watched, with episode-watched count and their
// most recent episode per show — backs the Activity Feed's per-friend
// drill-down (see getFriendWatching in friends.js).
app.get("/friends/:id/watching", requireAuth, asyncHandler(async (req, res) => {
  const result = await getFriendWatching(supabase, req.params.id, req.userId);
  res.json(result);
}));

// Messaging between already-accepted friends is free, same tier as
// viewing/managing the friends list — only sending NEW requests and
// viewing favorites are the Pro-gated parts of this feature.
app.get("/friends/:id/messages", requireAuth, asyncHandler(async (req, res) => {
  const result = await getMessages(supabase, req.params.id, req.userId);
  res.json(result);
}));

app.post("/friends/:id/messages", requireAuth, asyncHandler(async (req, res) => {
  const { content, ref } = req.body;
  const text = typeof content === "string" ? content.trim() : "";
  // A message needs text, or a card (an episode or movie sent on its own).
  if (!text && !(ref && typeof ref === "object")) return res.status(400).json({ error: "content is required" });
  if (text.length > 4000) return res.status(400).json({ error: "content is too long" });
  const result = await sendMessage(supabase, req.params.id, req.userId, text, ref);
  if (!text && !result.ref_kind) return res.status(400).json({ error: "content is required" });
  res.json(result);
}));

// The app reports in when it opens or returns to the foreground: messages sent to this person have reached it.
app.post("/messages/delivered", requireAuth, asyncHandler(async (req, res) => {
  res.json(await markDelivered(supabase, req.userId));
}));

app.delete("/messages/:id", requireAuth, asyncHandler(async (req, res) => {
  const result = await deleteMessage(supabase, req.params.id, req.userId);
  res.json(result);
}));

app.post("/ai/chat", requireAuth, aiChatRateLimiter, asyncHandler(async (req, res) => {
  const { message, history = [], locale = "en" } = req.body;
  if (!message) return res.status(400).json({ error: "message is required" });

  const today = new Date().toISOString().slice(0, 10);
  const { data: usage } = await supabase
    .from("ai_usage_daily")
    .select("count, bonus_messages")
    .eq("user_id", req.userId)
    .eq("usage_date", today)
    .single();
  const currentCount = usage?.count || 0;
  // Extra allowance earned by watching a rewarded ad — see POST /ai/bonus.
  const bonusMessages = usage?.bonus_messages || 0;
  const pro = await isUserPro(req.userId);

  if (!pro && currentCount >= AI_DAILY_LIMIT + bonusMessages) {
    return res.status(429).json({
      error: "You've reached today's AI chat limit. Try again tomorrow.",
      bonusAvailable: bonusMessages === 0,
    });
  }

  const { data: watchlist } = await supabase
    .from("user_watchlist")
    .select("status, shows(title)")
    .eq("user_id", req.userId)
    .in("status", ["watching", "completed"])
    .order("updated_at", { ascending: false })
    .limit(120);

  const completedTitles = (watchlist || [])
    .filter((w) => w.status === "completed")
    .map((w) => w.shows?.title)
    .filter(Boolean);
  const watchingTitles = (watchlist || [])
    .filter((w) => w.status === "watching")
    .map((w) => w.shows?.title)
    .filter(Boolean);

  const { data: movieWatchlist } = await supabase
    .from("user_movie_watchlist")
    .select("status, movies(title)")
    .eq("user_id", req.userId)
    .limit(120);

  const watchedMovieTitles = (movieWatchlist || [])
    .filter((m) => m.status === "watched")
    .map((m) => m.movies?.title)
    .filter(Boolean);

  // Maps the frontend's locale codes to a plain language name the
  // model can follow reliably — cheaper and more robust than asking
  // it to interpret a raw locale code like "id" or "hi" itself.
  const LOCALE_NAMES = {
    en: "English", es: "Spanish", pt: "Portuguese", de: "German", fr: "French",
    ar: "Arabic", tr: "Turkish", it: "Italian", id: "Indonesian", hi: "Hindi", ru: "Russian", pl: "Polish",
  };
  const languageName = LOCALE_NAMES[locale] || "English";
  const languageInstruction = languageName === "English" ? "" : ` Respond in ${languageName} — the user's app language is set to ${languageName}, regardless of what language they write their message in.`;

  const systemPrompt = `You are Scenera's TV show and movie recommendation assistant. Give concise, specific recommendations (2-4 titles max per answer, shows and/or movies as fits the request), each with a one-sentence reason tied to the user's taste. Avoid generic disclaimers or long intros — get straight to the recommendations.${languageInstruction}

Do NOT recommend anything in the user's lists below — only suggest titles they haven't already tracked.

User's completed shows: ${completedTitles.slice(0, 80).join(", ") || "none yet"}
User's currently watching shows: ${watchingTitles.slice(0, 40).join(", ") || "none yet"}
User's watched movies: ${watchedMovieTitles.slice(0, 80).join(", ") || "none yet"}`;

  // Shared by both the plain-text path (everyone) and the structured
  // path's fallback (see catch block below) — one place that knows
  // how to get an ordinary free-text recommendation out of Groq.
  async function getFreeTextReply() {
    const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b",
        messages: [{ role: "system", content: systemPrompt }, ...history, { role: "user", content: message }],
        temperature: 0.7,
        max_tokens: 1500, // this model produces an internal reasoning trace before the actual reply, which can consume the whole token budget on its own for large watchlists (Sentry: finish_reason "length" with empty content, full reasoning trace)
      }),
    });
    if (!groqRes.ok) {
      const errText = await groqRes.text();
      throw new Error(`Groq API error (${groqRes.status}): ${errText}`);
    }
    const groqData = await groqRes.json();
    const content = groqData.choices?.[0]?.message?.content;
    if (!content) {
      // This has been happening specifically when the person writes
      // in Greek — logging the actual shape Groq returned instead of
      // guessing why, so the next occurrence is diagnosable from
      // Render logs rather than a repeat of "no idea why."
      console.error("Groq returned no content. finish_reason:", groqData.choices?.[0]?.finish_reason, "full choice:", JSON.stringify(groqData.choices?.[0]));
      Sentry.captureMessage("Groq free-text reply had empty content", { extra: { groqChoice: groqData.choices?.[0] } });
    }
    return content || "Sorry, I couldn't come up with a suggestion right now.";
  }

  // response_format: json_object asks Groq to enforce valid JSON —
  // but the model can still occasionally fail that validation on its
  // own (a real Groq-side error, not a bug in our parsing), and that
  // must never surface as a hard error to the person using this. Any
  // failure here — the Groq call itself, or a response that yields
  // zero usable recommendations — falls back to a plain-text reply
  // (getFreeTextReply below), so the conversation always produces
  // *something* useful.
  try {
    // Every show the user has EVER tracked, any status (not just
    // completed/watching above, which were only ever meant as taste
    // context) — used below as a deterministic backstop. The prompt
    // instruction is a strong hint, but models can still slip, so
    // this cross-check guarantees a show already on the user's list
      // never gets recommended back to them, regardless of what the
      // model actually returns.
      const { data: trackedRows } = await supabase
        .from("user_watchlist")
        .select("shows(tmdb_id)")
        .eq("user_id", req.userId);
      const trackedTvTmdbIds = new Set((trackedRows || []).map((r) => r.shows?.tmdb_id).filter(Boolean));

      const { data: trackedMovieRows } = await supabase
        .from("user_movie_watchlist")
        .select("movies(tmdb_id)")
        .eq("user_id", req.userId);
      const trackedMovieTmdbIds = new Set((trackedMovieRows || []).map((r) => r.movies?.tmdb_id).filter(Boolean));

      const structuredSystemPrompt = `You are Scenera's TV show and movie recommendation assistant. Based on the conversation and the user's watch history below, recommend 5-6 titles (shows and/or movies, as fits the request) tied to their taste — more than you'd normally suggest, since some may turn out to already be on the user's list and get filtered out before they're shown.${languageInstruction}${languageName !== "English" ? ` Write the "reason" field in ${languageName}; keep "title" and "type" as-is (an English title lookup key, not translated).` : ""}
Respond ONLY with a JSON object in exactly this shape, no text outside the JSON: {"recommendations": [{"title": "Name", "type": "tv" or "movie", "reason": "one sentence tied to the user's taste"}]}

Try to avoid the user's lists below where it's obvious, but don't spend time meticulously cross-checking every title against them — a separate system already filters out anything already tracked before the person sees it, so a few overlaps here are fine and expected.

User's completed shows: ${completedTitles.slice(0, 80).join(", ") || "none yet"}
User's currently watching shows: ${watchingTitles.slice(0, 40).join(", ") || "none yet"}
User's watched movies: ${watchedMovieTitles.slice(0, 80).join(", ") || "none yet"}`;

      const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        },
        body: JSON.stringify({
          model: "openai/gpt-oss-120b",
          messages: [{ role: "system", content: structuredSystemPrompt }, ...history, { role: "user", content: message }],
          temperature: 0.7,
          max_tokens: 1500, // was 500, then 800 — same root cause as the free-text path: this model's internal reasoning trace can consume the whole budget before the actual JSON content, especially for large watchlists
          response_format: { type: "json_object" },
        }),
      });

      if (!groqRes.ok) {
        const errText = await groqRes.text();
        throw new Error(`Groq API error (${groqRes.status}): ${errText}`);
      }
      const groqData = await groqRes.json();
      const parsed = JSON.parse(groqData.choices?.[0]?.message?.content || "{}");
      const recommendations = Array.isArray(parsed.recommendations) ? parsed.recommendations : [];

      // Look each recommended title up on TMDB so the frontend gets a
      // real tmdb_id + poster to render as a tappable card — not just
      // a name. A title that doesn't resolve to any TMDB result (rare,
      // but possible — e.g. a slightly garbled title), or that turns
      // out to already be on the user's list (the backstop above),
      // is silently dropped rather than shown as a dead or redundant
      // card.
      const resolved = await Promise.all(
        recommendations.slice(0, 6).map(async (rec) => {
          try {
            const isMovie = rec.type === "movie";
            const results = isMovie ? await searchMovie(rec.title) : await searchShow(rec.title);
            if (!results || results.length === 0) return null;
            const best = results[0];
            const trackedSet = isMovie ? trackedMovieTmdbIds : trackedTvTmdbIds;
            if (trackedSet.has(best.id)) return null;
            return {
              tmdbId: best.id,
              title: isMovie ? best.title : best.name,
              posterPath: best.poster_path || null,
              reason: rec.reason || "",
              mediaType: isMovie ? "movie" : "tv",
            };
          } catch (e) {
            console.error(`TMDB lookup failed for AI recommendation "${rec.title}":`, e.message);
            return null;
          }
        })
      );

      const filtered = resolved.filter(Boolean).slice(0, 5);
      if (filtered.length === 0) {
        // Not a bug — the model can legitimately end up recommending
        // only shows that turn out to already be tracked, or titles
        // that don't resolve on TMDB. Handled here directly (not via
        // the catch block below) so this expected, recoverable case
        // doesn't get reported to Sentry as if it were an error.
        console.log("Structured AI response had no usable recommendations after filtering — falling back to free text");
        const reply = await getFreeTextReply();
        await supabase.from("ai_usage_daily").upsert(
          { user_id: req.userId, usage_date: today, count: currentCount + 1 },
          { onConflict: "user_id,usage_date" }
        );
        return res.json({ type: "text", reply });
      }

      await supabase.from("ai_usage_daily").upsert(
        { user_id: req.userId, usage_date: today, count: currentCount + 1 },
        { onConflict: "user_id,usage_date" }
      );
      return res.json({ type: "structured", recommendations: filtered });
    } catch (e) {
      console.error("Structured AI response failed, falling back to free text:", e.message);
      Sentry.captureException(e);
      const reply = await getFreeTextReply();
      await supabase.from("ai_usage_daily").upsert(
        { user_id: req.userId, usage_date: today, count: currentCount + 1 },
        { onConflict: "user_id,usage_date" }
      );
      return res.json({ type: "text", reply });
    }
}));

// Called after the client confirms a rewarded ad was watched to
// completion (AdMob's Rewarded event). Capped at one grant per
// calendar day per user so someone can't just keep replaying ads for
// unlimited free AI chat — this is the same trade-off apps that offer
// "watch an ad for a bonus" always make.
const AI_BONUS_MESSAGES = 3;
app.post("/ai/bonus", requireAuth, asyncHandler(async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const { data: usage } = await supabase
    .from("ai_usage_daily")
    .select("count, bonus_messages")
    .eq("user_id", req.userId)
    .eq("usage_date", today)
    .single();

  if ((usage?.bonus_messages || 0) > 0) {
    return res.status(429).json({ error: "You've already claimed today's bonus messages." });
  }

  const payload = { user_id: req.userId, usage_date: today, bonus_messages: AI_BONUS_MESSAGES };
  if (!usage) payload.count = 0;
  await supabase.from("ai_usage_daily").upsert(payload, { onConflict: "user_id,usage_date" });

  res.json({ ok: true, bonusMessages: AI_BONUS_MESSAGES });
}));

const { sendDailyUpcomingNotifications, checkUpcomingPremieres, sendDailyEngagementNudge, sendDayTwoNudge, sendNewUserCatchUp, sendPushToUser } = require("./pushNotifications");
const { reconcileWatchingStatuses } = require("./statusReconciliation");

// Triggers the full daily maintenance sweep:
//   1. Reconcile statuses — catches any "watching" show that's
//      actually fully caught up and flips it to completed/up_to_date,
//      so nothing stays stuck from imports or multi-session catch-ups.
//   2. "New episode is out today" notifications for watching shows.
//   3. "Up to date" shows premiering within 5 days — promotes to
//      Watching with a countdown and notifies.
//   4. A generic daily re-engagement nudge to every registered device
//      (helps general habit-forming, and specifically helps satisfy
//      Google Play Closed Testing's daily-engagement review check).
// Protected by a shared secret since this is meant to be called once
// a day by an external scheduler (e.g. cron-job.org), not by the app
// or by end users. Registered for both GET and POST since some free
// cron services only support GET.
// Scheduled jobs answer the scheduler at once (202) and do the work afterwards: cron-job.org gives up
// after 30 s, and the daily job had grown past that, so every run showed as failed. The outcome of each
// run is logged ("[cron] <name> ...") and kept in memory for /admin/cron-status. ?wait=1 runs it the old
// way and returns the result (for a manual check). A job that is still running is not started twice.
const cronRuns = {};
function runCronJob(name, req, res, work) {
  if (req.query.wait === "1") {
    return work().then((result) => res.json(result));
  }
  const cur = cronRuns[name];
  if (cur?.running) return res.status(202).json({ started: false, alreadyRunning: true, since: cur.startedAt });
  const run = { running: true, startedAt: new Date().toISOString() };
  cronRuns[name] = run;
  res.status(202).json({ started: true, job: name });
  const t0 = Date.now();
  work()
    .then((result) => {
      Object.assign(run, { running: false, ok: true, seconds: Math.round((Date.now() - t0) / 1000), result });
      console.log(`[cron] ${name} done in ${run.seconds}s:`, JSON.stringify(result).slice(0, 3000));
    })
    .catch((e) => {
      Object.assign(run, { running: false, ok: false, seconds: Math.round((Date.now() - t0) / 1000), error: e.message });
      console.error(`[cron] ${name} failed after ${run.seconds}s:`, e.message);
    });
}
// Last run of each scheduled job since the server started: /admin/cron-status?secret=...
app.get("/admin/cron-status", (req, res) => {
  if (!process.env.CRON_SECRET || (req.headers["x-cron-secret"] || req.query.secret) !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  res.json(cronRuns);
});

const dailyMaintenanceHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  return runCronJob("daily-upcoming", req, res, async () => {
    // New-episode pushes first: they are what people notice, and a slow or failing reconcile
    // must not hold them back.
    const dailyEpisodes = await sendDailyUpcomingNotifications(supabase).catch((e) => ({ error: e.message }));
    const upcomingPremieres = await checkUpcomingPremieres(supabase).catch((e) => ({ error: e.message }));
    const reconciliation = await reconcileWatchingStatuses(supabase).catch((e) => ({ error: e.message }));
    return { dailyEpisodes, upcomingPremieres, reconciliation };
  });
});
// CommsUni connectivity check (admin only, same shared-secret pattern as the cron
// endpoints). Reads the synthetic mock show; add ?write=1 to also post one test comment
// on it. Reports status codes only — the API key is never returned.
app.get("/admin/comms-smoke", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  res.json(await runCommsSmokeTest({ write: req.query.write === "1" }));
}));

// CommsUni notification feed -> in-app inbox (replies and likes on our users' Community comments).
// Meant for an external scheduler (cron-job.org) every 2-5 minutes, same secret as the other /admin routes.
// Safe to call more often: it answers "too_soon" instead of hitting the API twice within 30 s.
const commsPollHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"] || req.query.secret;
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  res.json(await pollCommsNotifications(supabase));
});
app.get("/admin/comms-poll", commsPollHandler);
app.post("/admin/comms-poll", commsPollHandler);

// Why does a title get the wrong soundtrack? Shows every album Deezer returns for it and what the ranking did with each.
// Same secret as the other /admin routes. Example: /admin/soundtrack-debug?secret=...&title=Lupin&year=2021&composer=Mathieu%20Lamboley
app.get("/admin/soundtrack-debug", asyncHandler(async (req, res) => {
  if (!process.env.CRON_SECRET || (req.headers["x-cron-secret"] || req.query.secret) !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const titles = [req.query.title, req.query.original_title].filter(Boolean).map(String);
  if (!titles.length) return res.status(400).json({ error: "title is required" });
  const year = parseInt(req.query.year, 10);
  const composers = String(req.query.composer || "").split(",").map((c) => c.trim()).filter(Boolean);
  res.json({ commit: (process.env.RENDER_GIT_COMMIT || "").slice(0, 7) || null, ...(await require("./soundtracks").debugAlbums(titles, Number.isInteger(year) ? year : null, composers)) });
}));

// Pin the right albums for a title when the automatic choice is wrong. Deezer album ids come from /admin/soundtrack-debug.
// Example: /admin/soundtrack-set?secret=...&title=Lupin&year=2021&ids=194504862,234039352   (no ids = remove the pin)
app.get("/admin/soundtrack-set", asyncHandler(async (req, res) => {
  if (!process.env.CRON_SECRET || (req.headers["x-cron-secret"] || req.query.secret) !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const titles = [req.query.title, req.query.original_title].filter(Boolean).map(String);
  if (!titles.length) return res.status(400).json({ error: "title is required" });
  const year = parseInt(req.query.year, 10);
  const ids = String(req.query.ids || "").split(",").map((x) => x.trim()).filter((x) => /^\d{1,13}$/.test(x)).slice(0, 8);
  res.json({ pinned: await require("./soundtracks").pinAlbums(titles, Number.isInteger(year) ? year : null, ids) });
}));

// Weekly "what people on my app are watching" post (see weeklyPost.js). Same secret as the other
// /admin routes, in the header or ?secret=. The page holds the images and ready captions; the PNG
// route serves one image (?lang=en|pt). /notify is for cron-job.org on Tuesday morning: it renders
// the English image (so a failure shows up then) and sends the developer a push + inbox line.
const ADMIN_PAGE_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; script-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'";
app.get("/admin/weekly-post", asyncHandler(async (req, res) => {
  if (!adminSecretOk(req)) return res.status(401).json({ error: "Unauthorized" });
  res.set({ "Cache-Control": "no-store", "Content-Security-Policy": ADMIN_PAGE_CSP }).type("html").send(await require("./weeklyPost").renderAdminPage(String(req.query.secret || "")));
}));
app.get("/admin/weekly-post.png", asyncHandler(async (req, res) => {
  if (!adminSecretOk(req)) return res.status(401).json({ error: "Unauthorized" });
  const { png } = await require("./weeklyPost").renderWeeklyPost(String(req.query.lang || "en"));
  res.set("Cache-Control", "no-store").type("png").send(png);
}));
const weeklyPostNotifyHandler = asyncHandler(async (req, res) => {
  if (!adminSecretOk(req)) return res.status(401).json({ error: "Unauthorized" });
  return runCronJob("weekly-post-notify", req, res, async () => {
  let body;
  try {
    const { list } = await require("./weeklyPost").renderWeeklyPost("en");
    body = `#1 this week: ${list.shows[0].title}. Open the weekly-post admin page.`;
  } catch (e) {
    body = `Weekly post failed: ${e.message}`.slice(0, 200);
  }
  await sendPushToUser(supabase, ADMIN_USER_ID, { title: "Weekly post is ready", body }).catch((e) => console.error("Weekly post push failed:", e.message));
  createNotification(supabase, ADMIN_USER_ID, { type: "feedback", title: "Weekly post is ready", body }).catch(() => {});
  return { ok: true, body };
  });
});
app.get("/admin/weekly-post/notify", weeklyPostNotifyHandler);
app.post("/admin/weekly-post/notify", weeklyPostNotifyHandler);

// Season-finale posts (see finalePost.js). Page + PNG (?tmdb=<id>&lang=en|pt) + a daily evening cron
// (/notify, e.g. 20:00 Athens) that pushes the developer only when a finale's post time falls in the next 24 h.
app.get("/admin/finale-post", asyncHandler(async (req, res) => {
  if (!adminSecretOk(req)) return res.status(401).json({ error: "Unauthorized" });
  res.set({ "Cache-Control": "no-store", "Content-Security-Policy": ADMIN_PAGE_CSP }).type("html").send(await require("./finalePost").renderAdminPage(String(req.query.secret || "")));
}));
app.get("/admin/finale-post.png", asyncHandler(async (req, res) => {
  if (!adminSecretOk(req)) return res.status(401).json({ error: "Unauthorized" });
  const png = await require("./finalePost").renderFinalePng(String(req.query.tmdb || ""), String(req.query.lang || "en"));
  res.set("Cache-Control", "no-store").type("png").send(png);
}));
const finalePostNotifyHandler = asyncHandler(async (req, res) => {
  if (!adminSecretOk(req)) return res.status(401).json({ error: "Unauthorized" });
  return runCronJob("finale-post-notify", req, res, async () => {
  const fp = require("./finalePost");
  const list = await fp.finalesForTonight();
  const sent = [];
  for (const f of list) {
    const when = f.postAt ? `post at ${fp.athens(f.postAt)} (Athens)` : `aired ${f.airDate}, time unknown`;
    const body = `${f.title} S${f.season} finale — ${when}. Open the finale-post admin page.`;
    await sendPushToUser(supabase, ADMIN_USER_ID, { title: "Finale post", body }).catch((e) => console.error("Finale push failed:", e.message));
    createNotification(supabase, ADMIN_USER_ID, { type: "feedback", title: "Finale post", body }).catch(() => {});
    sent.push(body);
  }
  return { ok: true, sent };
  });
});
app.get("/admin/finale-post/notify", finalePostNotifyHandler);
app.post("/admin/finale-post/notify", finalePostNotifyHandler);

app.get("/notifications/send-daily-upcoming", dailyMaintenanceHandler);
app.post("/notifications/send-daily-upcoming", dailyMaintenanceHandler);

// Separate endpoint (and separate cron schedule — e.g. 21:00 instead
// of 18:30) so the generic "did you watch today?" nudge never lands
// in the same moment as the "new episode is out" notification. Two
// pushes arriving together read as spam; spread out, each has a
// clear, distinct reason to exist.
const engagementNudgeHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  // Replaced by the hourly /notifications/nudges job (nudges.js); kept so an old cron entry does no harm.
  res.json({ replacedBy: "/notifications/nudges", sent: 0 });
});

// "Day two" nudge for brand-new accounts: people who signed up 24-48 hours
// ago and have not opened the app since get a title-only "Did you watch
// anything today?". Meant for its own once-a-day cron job (evening), same
// shared secret as the other jobs. Add ?dry=1 to only count who would get
// it, without sending anything.
const dayTwoNudgeHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  // Replaced by the hourly /notifications/nudges job (nudges.js); kept so an old cron entry does no harm.
  res.json({ replacedBy: "/notifications/nudges", sent: 0 });
});
app.get("/notifications/send-day-two-nudge", dayTwoNudgeHandler);
app.post("/notifications/send-day-two-nudge", dayTwoNudgeHandler);

// Evening and "away" reminders (nudges.js). Meant for an HOURLY cron job: each run handles the
// people for whom it is 21:00 locally. ?dry=1 lists who would get what without sending;
// &hour=N pretends it is N o'clock everywhere (to test with dry=1).
const { runNudges } = require("./nudges");
const { runMovieReleases } = require("./movieReleases");
const { runImportThanks, importThanksState, markImportThanksSeen } = require("./importThanks");
const { notifyAdminOfFeedback, previewReply, sendReply, isAdmin } = require("./feedbackReplies");
const nudgesHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const hour = req.query.hour !== undefined ? Number(req.query.hour) : undefined;
  const opts = { dry: req.query.dry === "1", hour: Number.isInteger(hour) ? hour : undefined };
  // Same hourly job also sends the "coming to streaming" movie reminders (movieReleases.js, at 19:00 local).
  const both = async () => ({
    nudges: await runNudges(supabase, opts),
    movies: await runMovieReleases(supabase, { dry: opts.dry, hour: Number.isInteger(hour) ? hour : undefined }).catch((e) => ({ error: e.message })),
    importThanks: await runImportThanks(supabase, { dry: opts.dry, hour: Number.isInteger(hour) ? hour : undefined }).catch((e) => ({ error: e.message })),
  });
  if (opts.dry) return res.json(await both()); // a dry run shows its list right away
  return runCronJob("nudges", req, res, both);
});
app.get("/notifications/nudges", nudgesHandler);
app.post("/notifications/nudges", nudgesHandler);

// Sends one reminder of the given kind (evening, away2, away5, away10) to one person now, to see it
// on a real phone. Body: { "testUserId": "<uuid>", "kind": "away5" }. Logged like a real one.
app.post("/admin/nudge-test", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { testUserId, kind } = req.body || {};
  if (!testUserId || !["evening", "away2", "away5", "away10"].includes(kind)) return res.status(400).json({ error: "testUserId and kind (evening, away2, away5, away10) are required" });
  res.json(await runNudges(supabase, { testUserId, kind }));
}));

// The import thanks (importThanks.js): what the app should show, and that it was shown.
app.get("/me/import-thanks", requireAuth, asyncHandler(async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  res.json(await importThanksState(req.userId));
}));
app.post("/me/import-thanks/seen", requireAuth, asyncHandler(async (req, res) => {
  await markImportThanksSeen(req.userId);
  res.json({ ok: true });
}));
// Sends the import thanks push to one person now (not logged). Body: { "testUserId": "<uuid>" }.
app.post("/admin/import-thanks-test", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { testUserId } = req.body || {};
  if (!testUserId) return res.status(400).json({ error: "testUserId is required" });
  res.json(await runImportThanks(supabase, { testUserId }));
}));

// Sends the "arrives on streaming tomorrow" push for one movie to one person now, to see it on a phone.
// Body: { "testUserId": "<uuid>", "tmdbId": 1170608 }. Logged like a real one.
app.post("/admin/movie-release-test", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { testUserId, tmdbId } = req.body || {};
  if (!testUserId || !tmdbId) return res.status(400).json({ error: "testUserId and tmdbId are required" });
  res.json(await runMovieReleases(supabase, { testUserId, tmdbId }));
}));

// One-off catch-up: everyone who signed up in the last `days` days (default
// 10) and has not opened the app in the last 24 hours gets the first nudge
// of the sequence ("Did you watch anything today?", title-only). Manual
// only. Body: { "days": 10, "dry": true } to count without sending,
// { "testUserId": "<uuid>" } to send it to one user only, and
// { "message": "popcorn" } to send the second, playful one instead.
app.post("/admin/send-newuser-nudge", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { days, dry, testUserId, message } = req.body || {};
  const result = await sendNewUserCatchUp(supabase, {
    days: days === undefined ? undefined : Number(days),
    dry: dry === true,
    testUserId: testUserId || null,
    message: message === "popcorn" ? "popcorn" : "first",
  });
  res.json(result);
}));

// Trakt auto-tracking sync — pulls new watch history for every
// connected user since their last sync and applies it (see
// traktSync.js). Same shared-secret cron pattern as the other
// scheduled maintenance endpoints above; meant to run every hour or
// so once a scheduler is pointed at it.
const traktSyncHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  return runCronJob("trakt-sync", req, res, async () => ({ results: await syncAllTraktUsers(supabase) }));
});
app.get("/trakt/sync-all", traktSyncHandler);
app.post("/trakt/sync-all", traktSyncHandler);
app.get("/notifications/send-engagement-nudge", engagementNudgeHandler);
app.post("/notifications/send-engagement-nudge", engagementNudgeHandler);

// Same reconciliation, exposed on its own so it can be run immediately
// (e.g. to fix already-stuck statuses right now) without waiting for
// the daily schedule, or re-run manually any time.
const reconcileOnlyHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const result = await reconcileWatchingStatuses(supabase);
  res.json(result);
});
app.get("/admin/reconcile-statuses", reconcileOnlyHandler);
app.post("/admin/reconcile-statuses", reconcileOnlyHandler);

// One-time catch-up for shows tracked before avg_episode_runtime
// existed (see the "Hours watched" stats work) — new shows and any
// show whose episodes get re-synced pick this up automatically (see
// fetchAllEpisodes call sites above), but an already-synced, finished
// show never gets re-synced on its own, so it would otherwise be
// stuck with avg_episode_runtime = null forever. Safe to call more
// than once: it only ever targets rows that are still null, and does
// nothing once every show has a value (or TMDB genuinely has none for
// it, in which case it's silently skipped and stays null).
const backfillRuntimesHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { data: showsMissingRuntime, error } = await supabase
    .from("shows")
    .select("id, tmdb_id")
    .is("avg_episode_runtime", null);
  if (error) throw error;

  let updated = 0;
  let failed = 0;
  for (const show of showsMissingRuntime || []) {
    try {
      const fetched = await fetchAllEpisodes(show.tmdb_id);
      if (fetched.episodeRunTime != null) {
        await supabase.from("shows").update({ avg_episode_runtime: fetched.episodeRunTime }).eq("id", show.id);
        updated++;
      }
    } catch (err) {
      failed++;
      console.error(`Runtime backfill failed for show tmdb_id=${show.tmdb_id}:`, err.message);
    }
  }
  res.json({ checked: (showsMissingRuntime || []).length, updated, failed });
});
app.get("/admin/backfill-episode-runtimes", backfillRuntimesHandler);
app.post("/admin/backfill-episode-runtimes", backfillRuntimesHandler);

// Backfill genres + first-air year for shows tracked before those columns
// existed (Stats screen). Batches of 60 per call so it stays inside the
// request timeout; just repeat the URL until "remaining" is 0. Secret via
// x-cron-secret header or ?secret= so it can be run from a browser.
const backfillShowMetaHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"] || req.query.secret;
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { data: rows, error } = await supabase
    .from("shows").select("id, tmdb_id").is("genres", null).limit(60);
  if (error) throw error;
  let updated = 0, failed = 0;
  for (const show of rows || []) {
    try {
      const meta = await fetchShowMeta(show.tmdb_id);
      // empty array (not null) when TMDB has no genres, so it is not retried forever
      await supabase.from("shows").update({ genres: meta.genres || [], first_air_year: meta.firstAirYear }).eq("id", show.id);
      updated++;
    } catch (err) {
      failed++;
      console.error(`Show meta backfill failed for tmdb_id=${show.tmdb_id}:`, err.message);
    }
  }
  const { count } = await supabase.from("shows").select("id", { count: "exact", head: true }).is("genres", null);
  res.json({ checked: (rows || []).length, updated, failed, remaining: count ?? null });
});
// READ-ONLY report: shows whose season/episode list in our DB no longer matches what TMDB
// reports now (e.g. The Girl from Oslo: DB has season 2, TMDB lists only season 1). Changes
// nothing. Paged: ?offset=0&limit=40, repeat with the returned nextOffset until it is null.
// Secret via x-cron-secret header or ?secret=.
app.get("/admin/season-diff", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"] || req.query.secret;
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const limit = Math.min(60, Math.max(1, parseInt(req.query.limit, 10) || 40));
  const pool = getPool();
  const { rows: shows } = await pool.query(
    `select s.id, s.tmdb_id, s.title from shows s
      where exists (select 1 from episodes e where e.show_id = s.id)
      order by s.tmdb_id offset $1 limit $2`, [offset, limit]);
  const { rows: total } = await pool.query(
    `select count(*)::int n from shows s where exists (select 1 from episodes e where e.show_id = s.id)`);
  const diffs = [];
  let failed = 0;
  for (const sh of shows) {
    try {
      const tmdb = await fetchSeasonList(sh.tmdb_id);
      const { rows: db } = await pool.query(
        `select e.season_number, count(distinct e.id)::int as episodes, count(distinct e.id) filter (where w.id is not null)::int as watched
           from episodes e left join watched_episodes w on w.episode_id = e.id
          where e.show_id = $1 and e.season_number > 0 group by e.season_number`, [sh.id]);
      const tmdbMap = new Map(tmdb.map((x) => [x.season_number, x.episode_count]));
      const dbMap = new Map(db.map((x) => [x.season_number, x]));
      const onlyInDb = db.filter((x) => !tmdbMap.has(x.season_number));
      const onlyInTmdb = tmdb.filter((x) => !dbMap.has(x.season_number)).map((x) => x.season_number);
      const countDiff = db.filter((x) => tmdbMap.has(x.season_number) && tmdbMap.get(x.season_number) !== x.episodes)
        .map((x) => ({ season: x.season_number, db: x.episodes, tmdb: tmdbMap.get(x.season_number) }));
      if (onlyInDb.length || onlyInTmdb.length || countDiff.length) {
        diffs.push({ tmdb_id: sh.tmdb_id, title: sh.title,
          only_in_db: onlyInDb.map((x) => ({ season: x.season_number, episodes: x.episodes, watched: x.watched })),
          only_in_tmdb: onlyInTmdb, episode_count_differs: countDiff });
      }
    } catch (err) {
      failed++;
      console.error(`season-diff failed for tmdb_id=${sh.tmdb_id}:`, err.message);
    }
  }
  const next = offset + shows.length;
  res.json({ checked: shows.length, failed, totalShows: total[0].n, nextOffset: next < total[0].n ? next : null, diffs });
}));

// One-click version of season-diff: /admin/season-diff-start kicks off a background scan of ALL
// shows (read-only), /admin/season-diff-result shows progress and, once done, only the shows where
// our DB has seasons TMDB no longer lists (the "Girl from Oslo" case). Held in memory only.
let seasonScan = { running: false, done: 0, total: 0, failed: 0, startedAt: null, finishedAt: null, onlyInDb: [] };
const adminSecretOk = (req) => process.env.CRON_SECRET && (req.headers["x-cron-secret"] || req.query.secret) === process.env.CRON_SECRET;
app.get("/admin/season-diff-start", asyncHandler(async (req, res) => {
  if (!adminSecretOk(req)) return res.status(401).json({ error: "Unauthorized" });
  if (seasonScan.running) return res.json({ started: false, message: "already running", done: seasonScan.done, total: seasonScan.total });
  const pool = getPool();
  const { rows: shows } = await pool.query(
    `select s.id, s.tmdb_id, s.title from shows s where exists (select 1 from episodes e where e.show_id = s.id) order by s.tmdb_id`);
  seasonScan = { running: true, done: 0, total: shows.length, failed: 0, startedAt: new Date().toISOString(), finishedAt: null, onlyInDb: [] };
  const scan = seasonScan;
  (async () => {
    for (const sh of shows) {
      try {
        const tmdb = await fetchSeasonList(sh.tmdb_id);
        const tmdbSet = new Set(tmdb.map((x) => x.season_number));
        const { rows: db } = await pool.query(
          `select e.season_number, count(distinct e.id)::int as episodes, count(distinct e.id) filter (where w.id is not null)::int as watched
             from episodes e left join watched_episodes w on w.episode_id = e.id
            where e.show_id = $1 and e.season_number > 0 group by e.season_number`, [sh.id]);
        const extra = db.filter((x) => !tmdbSet.has(x.season_number));
        if (extra.length) scan.onlyInDb.push({ tmdb_id: sh.tmdb_id, title: sh.title,
          seasons: extra.map((x) => ({ season: x.season_number, episodes: x.episodes, watched_by_anyone: x.watched })) });
      } catch (err) { scan.failed++; console.error(`season-diff-all failed tmdb_id=${sh.tmdb_id}:`, err.message); }
      scan.done++;
    }
    scan.running = false; scan.finishedAt = new Date().toISOString();
  })();
  res.json({ started: true, total: shows.length, next: "open /admin/season-diff-result in a few minutes" });
}));
app.get("/admin/season-diff-result", asyncHandler(async (req, res) => {
  if (!adminSecretOk(req)) return res.status(401).json({ error: "Unauthorized" });
  res.json({ running: seasonScan.running, progress: `${seasonScan.done}/${seasonScan.total}`, failed: seasonScan.failed,
    finishedAt: seasonScan.finishedAt, count: seasonScan.onlyInDb.length, onlyInDb: seasonScan.onlyInDb });
}));

// Fills the franchise of movies stored before the collection columns existed (migrations/movie_collections.sql).
// 60 movies per call; repeat the URL until "remaining" is 0. Secret via x-cron-secret header or ?secret=.
const backfillMovieCollectionsHandler = asyncHandler(async (req, res) => {
  if (!adminSecretOk(req)) return res.status(401).json({ error: "Unauthorized" });
  const { data: rows, error } = await supabase.from("movies").select("id, tmdb_id").is("collection_checked_at", null).limit(60);
  if (error) throw error;
  let updated = 0, failed = 0;
  await forEachConcurrent(rows || [], 6, async (m) => { (await fillMovieCollection(supabase, m)) ? updated++ : failed++; });
  const { count } = await supabase.from("movies").select("id", { count: "exact", head: true }).is("collection_checked_at", null);
  res.json({ checked: (rows || []).length, updated, failed, remaining: count ?? null });
});
app.get("/admin/backfill-movie-collections", backfillMovieCollectionsHandler);
app.post("/admin/backfill-movie-collections", backfillMovieCollectionsHandler);

app.get("/admin/backfill-show-meta", backfillShowMetaHandler);
app.post("/admin/backfill-show-meta", backfillShowMetaHandler);

// Backfill the country of origin per show (Anime / K-Drama badges). Needs
// migrations/shows_origin_country.sql first. 60 shows per call: repeat the URL until "remaining" is 0.
// Same secret as the other /admin endpoints (x-cron-secret header or ?secret=).
const backfillShowOriginHandler = asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"] || req.query.secret;
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { data: rows, error } = await supabase
    .from("shows").select("id, tmdb_id").is("origin_country", null).limit(60);
  if (error) return res.status(500).json({ error: error.message, hint: "Run migrations/shows_origin_country.sql in the Supabase SQL editor first." });
  let updated = 0, failed = 0;
  for (const show of rows || []) {
    try {
      const meta = await fetchShowMeta(show.tmdb_id);
      // empty array (not null) when TMDB has no country, so it is not retried forever
      await supabase.from("shows").update({ origin_country: meta.originCountry || [] }).eq("id", show.id);
      updated++;
    } catch (err) {
      failed++;
      console.error(`Show origin backfill failed for tmdb_id=${show.tmdb_id}:`, err.message);
    }
  }
  const { count } = await supabase.from("shows").select("id", { count: "exact", head: true }).is("origin_country", null);
  res.json({ checked: (rows || []).length, updated, failed, remaining: count ?? null });
});
app.get("/admin/backfill-show-origin", backfillShowOriginHandler);
app.post("/admin/backfill-show-origin", backfillShowOriginHandler);

// One-off backfill for movies with a null poster_path — mainly ones
// created by the Trakt sync bug fixed 4 Οκτ 2026 (traktSync.js used to
// create a movie row with just {tmdb_id, title}, no TMDB lookup, so
// poster/release_date/runtime/overview all landed null). The sync
// itself is fixed going forward; this catches any rows that bug
// already created before the fix (Kostas found Toy Story 5 and Moana
// blank in Movies → Watched).
const backfillMoviePostersHandler = asyncHandler(async (req, res) => {
  // Accepts the secret either as the x-cron-secret header (curl/scripts)
  // or a ?secret= query param — the latter so this one-off maintenance
  // call can be run by just pasting a URL into a browser, no terminal
  // needed (4 Οκτ 2026: Kostas doesn't code himself, see project notes).
  const providedSecret = req.headers["x-cron-secret"] || req.query.secret;
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { data: moviesMissingPoster, error } = await supabase
    .from("movies")
    .select("id, tmdb_id")
    .is("poster_path", null);
  if (error) throw error;

  let updated = 0;
  let failed = 0;
  for (const movie of moviesMissingPoster || []) {
    try {
      const details = await getMovieDetails(movie.tmdb_id);
      await supabase.from("movies").update({
        poster_path: details.posterPath || null,
        release_date: details.releaseDate || null,
        runtime: details.runtime || null,
        overview: details.overview || null,
      }).eq("id", movie.id);
      updated++;
    } catch (err) {
      failed++;
      console.error(`Poster backfill failed for movie tmdb_id=${movie.tmdb_id}:`, err.message);
    }
  }
  res.json({ checked: (moviesMissingPoster || []).length, updated, failed });
});
app.get("/admin/backfill-movie-posters", backfillMoviePostersHandler);
app.post("/admin/backfill-movie-posters", backfillMoviePostersHandler);

// Sends a custom push notification to every registered device —
// reusable for announcements like "new version available", not tied
// to any show/episode. Title and body are supplied in the request
// body, e.g.: { "title": "Update available", "body": "..." }
const { sendBroadcastNotification, checkTokenHealth } = require("./broadcastNotification");
// Counts how many users still have a working push token (a dry run, nothing is sent) and removes
// the dead ones. Same secret as the other admin routes.
app.post("/admin/push-health", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  res.json(await checkTokenHealth(supabase));
}));

app.post("/admin/broadcast", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const result = await sendBroadcastNotification(supabase, req.body);
  res.json(result);
}));

// Sends a custom, one-off push notification to ONE specific user —
// useful for manual/demo purposes (e.g. testing what a notification
// looks like) without waiting for the automatic daily jobs above.
// Body: { "userId": "...", "title": "...", "body": "...", "imageUrl": "..." (optional) }
app.post("/admin/send-to-user", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { userId, title, body, imageUrl } = req.body;
  if (!userId || !title || !body) {
    return res.status(400).json({ error: "userId, title, and body are required" });
  }
  const result = await sendPushToUser(supabase, userId, { title, body, imageUrl });
  res.json(result);
}));

// One-off "welcome to Scenera" push notification (device push only)
// to everyone who signed up in the last N days (default 3). Manual
// trigger, not on a schedule — see welcomeMessages.js.
// Body: { "days": 3 } (optional)
const { sendWelcomeMessages } = require("./welcomeMessages");
app.post("/admin/send-welcome", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const days = req.body?.days || 3;
  const result = await sendWelcomeMessages(supabase, { days });
  res.json(result);
}));

// READ-ONLY check of the TMDB -> TVDB movie id mapping used for shared movie
// comments (see tvdbMovie.js). Shows, per TMDB movie id, whether a TVDB id was
// found and if not why — to judge Wikidata's coverage on real titles.
// Body: { "tmdbIds": [550, 603, 27205] } (max 20)
const { lookupMovieTvdb } = require("./tvdbMovie");
app.post("/admin/movie-tvdb-check", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const ids = (Array.isArray(req.body?.tmdbIds) ? req.body.tmdbIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 20);
  if (ids.length === 0) return res.status(400).json({ error: "tmdbIds (array of TMDB movie ids) is required" });
  const results = [];
  for (const id of ids) {
    try { results.push({ tmdbId: id, ...(await lookupMovieTvdb(id)) }); }
    catch (e) { results.push({ tmdbId: id, tvdbId: null, reason: `error: ${e.message}` }); }
  }
  res.json({ found: results.filter((r) => r.tvdbId).length, total: results.length, results });
}));

// READ-ONLY experiment (see animePilot.js): shows one anime's TMDB season
// layout next to AniList's, to judge whether AniList numbering would help.
// Writes nothing. Body: { "tmdbId": 37854, "search": "One Piece" (optional) }
const { runAnimePilot } = require("./animePilot");
app.post("/admin/anime-pilot", asyncHandler(async (req, res) => {
  const providedSecret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || providedSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    res.json(await runAnimePilot({ tmdbId: req.body?.tmdbId, search: req.body?.search }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}));

Sentry.setupExpressErrorHandler(app);

app.use((err, req, res, next) => {
  // multer throws a distinct error type (not our own asyncHandler
  // path) when an upload is rejected for size/shape reasons — surface
  // that as a normal 400 instead of a generic 500, since it's a
  // client mistake (or abuse attempt), not a server fault.
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload rejected: ${err.message}` });
  }
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || "Internal server error" });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Nextup backend running on port ${PORT}`));
