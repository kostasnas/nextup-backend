// movies.js
// Movie watchlist — much simpler than the shows/episodes system:
// just planned (watchlist) or watched, no per-episode tracking.

// Plain SQL, in one query: the REST client returned at most 1,000 rows (people with bigger lists saw only part of
// them) and timed out on very large lists (15,000+ movies). Same shape as before: the row plus `movies`, without
// the long overview text (the screens take it from TMDB).
async function getMovieWatchlist(supabase, userId) {
  const { rows } = await require("./db").getPool().query(
    `select w.*, case when m.id is null then null else to_jsonb(m) - 'overview' end as movies
       from user_movie_watchlist w left join movies m on m.id = w.movie_id
      where w.user_id = $1
      order by w.updated_at desc nulls last`, [userId]);
  return rows;
}

/**
 * Ensures a movies row exists for this TMDB movie, returns its
 * internal id — same "upsert the shared row, then reference it"
 * pattern the shows table already uses.
 */
async function upsertMovie(supabase, tmdbMovie) {
  const { data: existing } = await supabase
    .from("movies")
    .select("id")
    .eq("tmdb_id", tmdbMovie.tmdb_id)
    .maybeSingle();
  if (existing) return existing.id;

  const { data: inserted, error } = await supabase
    .from("movies")
    .insert({
      tmdb_id: tmdbMovie.tmdb_id,
      title: tmdbMovie.title,
      poster_path: tmdbMovie.poster_path,
      release_date: tmdbMovie.release_date || null,
      runtime: tmdbMovie.runtime || null,
      overview: tmdbMovie.overview || null,
    })
    .select("id")
    .single();
  if (error) {
    // Imports now insert movies concurrently: if another worker (or another user's import)
    // created the same tmdb_id first, use that row instead of failing.
    const { data: again } = await supabase.from("movies").select("id").eq("tmdb_id", tmdbMovie.tmdb_id).maybeSingle();
    if (again) return again.id;
    throw error;
  }
  return inserted.id;
}

async function setMovieStatus(supabase, userId, tmdbMovie, status, watchedAt = null) {
  const movieId = await upsertMovie(supabase, tmdbMovie);
  const payload = {
    user_id: userId,
    movie_id: movieId,
    status,
    updated_at: new Date().toISOString(),
  };
  // watchedAt lets an importer with a real historical date (e.g.
  // Bingers' export) record when the movie was actually watched,
  // instead of every import landing on "today". Existing callers
  // that don't pass one keep the old behavior exactly.
  if (status === "watched") payload.watched_at = watchedAt || new Date().toISOString();
  // Moving a movie back to planned/watching clears its watch date, so it does not keep looking watched.
  else payload.watched_at = null;

  const { error } = await supabase
    .from("user_movie_watchlist")
    .upsert(payload, { onConflict: "user_id,movie_id" });
  if (error) throw error;
  return { ok: true, movieId };
}

async function updateMovieEntry(supabase, userId, movieId, updates) {
  const { error } = await supabase
    .from("user_movie_watchlist")
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("movie_id", movieId);
  if (error) throw error;
  return { ok: true };
}

async function removeMovie(supabase, userId, movieId) {
  const { error } = await supabase
    .from("user_movie_watchlist")
    .delete()
    .eq("user_id", userId)
    .eq("movie_id", movieId);
  if (error) throw error;
  return { ok: true };
}

module.exports = { getMovieWatchlist, setMovieStatus, updateMovieEntry, removeMovie };
