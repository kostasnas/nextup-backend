// movieCollections.js
// Which franchise ("The Dark Knight Collection") each movie belongs to, stored on the shared movies row
// (migrations/movie_collections.sql) so the Movies tab can show "Your sagas" with progress without asking TMDB
// for every movie on every visit.
//
// The column is filled lazily and in the background: a person's own unchecked movies when they open the tab,
// a single movie when it is added, and an admin call for everything already stored. Imports never wait for it.

const { throttle } = require("./tmdbThrottle");
const { forEachConcurrent } = require("./concurrency");
const { getPool } = require("./db");

const TMDB_BASE = "https://api.themoviedb.org/3";
const FILL_PER_VISIT = 150; // one person's unchecked movies handled per Movies tab visit
const MAX_SAGAS = 30;

async function fetchMovieCollection(tmdbId) {
  const movie = await throttle(async () => {
    const res = await fetch(`${TMDB_BASE}/movie/${tmdbId}?api_key=${process.env.TMDB_API_KEY}`);
    if (res.status === 404) return { missing: true };
    if (!res.ok) throw new Error(`TMDB fetch failed (${res.status}): /movie/${tmdbId}`);
    return res.json();
  });
  const c = movie.belongs_to_collection;
  return c && c.id ? { id: c.id, name: c.name || null } : null;
}

// Asks TMDB about one stored movie and records the answer. A network or TMDB error leaves it unchecked for next time.
async function fillMovieCollection(supabase, movie) {
  try {
    const col = await fetchMovieCollection(movie.tmdb_id);
    await supabase.from("movies").update({
      collection_id: col ? col.id : null,
      collection_name: col ? col.name : null,
      collection_checked_at: new Date().toISOString(),
    }).eq("id", movie.id);
    return true;
  } catch (err) {
    console.error(`Movie collection lookup failed for tmdb_id=${movie.tmdb_id}:`, err.message);
    return false;
  }
}

const filling = new Set(); // user ids whose batch is already running

// Fire and forget: fills one batch of this person's unchecked movies. Returns how many were left before it started.
// Plain SQL: the REST join with an exact count timed out for people with very large lists (15,000+ movies).
async function startFillForUser(supabase, userId) {
  const { rows } = await getPool().query(
    `select m.id, m.tmdb_id, count(*) over ()::int as pending
       from user_movie_watchlist w join movies m on m.id = w.movie_id
      where w.user_id = $1 and m.collection_checked_at is null
      limit $2`, [userId, FILL_PER_VISIT]);
  const pending = rows[0]?.pending || 0;
  if (rows.length === 0 || filling.has(userId)) return pending;
  filling.add(userId);
  forEachConcurrent(rows.map((r) => ({ id: r.id, tmdb_id: r.tmdb_id })), 6, (m) => fillMovieCollection(supabase, m))
    .catch((e) => console.error("Movie collection fill failed:", e.message))
    .finally(() => filling.delete(userId));
  return pending;
}

// The person's sagas: every franchise they have at least one movie from, with how many of those they watched.
// The total number of films in a franchise comes from TMDB in the app (it already loads the saga page from there).
// Counted in the database in one query (it used to page through every movie, 1,000 at a time, and timed out on big lists).
async function getSagas(supabase, userId) {
  const pending = await startFillForUser(supabase, userId);
  const { rows } = await getPool().query(
    `with r as (
       select w.status, w.updated_at, m.collection_id, m.collection_name, m.poster_path,
              row_number() over (partition by m.collection_id order by w.updated_at desc nulls last) as rn
         from user_movie_watchlist w join movies m on m.id = w.movie_id
        where w.user_id = $1 and m.collection_id is not null)
     select collection_id as id, max(collection_name) as name,
            (count(*) filter (where status = 'watched'))::int as seen, count(*)::int as listed,
            max(updated_at) as latest,
            coalesce(array_agg(poster_path order by updated_at desc nulls last) filter (where rn <= 3 and poster_path is not null), '{}') as posters
       from r group by collection_id
      order by (count(*) filter (where status = 'watched') > 0) desc, max(updated_at) desc nulls last
      limit $2`, [userId, MAX_SAGAS]);
  const sagas = rows.map((s) => ({ id: s.id, name: s.name, seen: s.seen, listed: s.listed, posters: (s.posters || []).slice(0, 3), latest: s.latest }));
  return { sagas, pending };
}

module.exports = { fillMovieCollection, getSagas };
