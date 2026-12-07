// watchAgain.js
// Re-watch for movies, "Watch again later" for movies and shows, and "Start watching again" for shows
// (feature request of 7 Dec 2026). Columns and tables: migrations/rewatch_watch_again.sql.
//
// Rules worth keeping in mind:
//  - A movie's rewatch is one row in movie_rewatches (like episode_rewatches). Tapping "Watched again"
//    also clears its "Watch again later" flag: you did watch it again.
//  - Per-episode "Watched again" works exactly as before for any show. Only a show with
//    user_watchlist.rewatching = true (set by "Start watching again") is treated specially: rewatching
//    its LAST aired episode finishes the rewatch (status goes back, flag clears, rewatch_runs + 1).
//  - A show you are watching normally never has rewatching = true, so nothing about it changes.

const { getPool } = require("./db");

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function movieRowId(supabase, tmdbId) {
  const id = parseInt(tmdbId, 10);
  if (!Number.isInteger(id)) throw httpError(400, "bad movie id");
  const { data, error } = await supabase.from("movies").select("id").eq("tmdb_id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw httpError(404, "movie not found");
  return data.id;
}

async function showRowId(supabase, tmdbId) {
  const id = parseInt(tmdbId, 10);
  if (!Number.isInteger(id)) throw httpError(400, "bad show id");
  const { data, error } = await supabase.from("shows").select("id").eq("tmdb_id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw httpError(404, "show not found");
  return data.id;
}

// ---------- Movies ----------

async function getMovieRewatchInfo(supabase, userId, tmdbId) {
  const movieId = await movieRowId(supabase, tmdbId);
  const { data: rows, error } = await supabase
    .from("movie_rewatches")
    .select("created_at")
    .eq("user_id", userId)
    .eq("movie_id", movieId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  const { data: wl } = await supabase
    .from("user_movie_watchlist")
    .select("watch_again")
    .eq("user_id", userId)
    .eq("movie_id", movieId)
    .maybeSingle();
  return { count: (rows || []).length, last: rows && rows.length ? rows[rows.length - 1].created_at : null, watchAgain: !!(wl && wl.watch_again) };
}

// Adds one viewing. Only for a movie that is on the user's list as watched (a rewatch of something
// you never watched makes no sense). Clears "Watch again later".
async function logMovieRewatch(supabase, userId, tmdbId) {
  const movieId = await movieRowId(supabase, tmdbId);
  const { data: wl, error: wlErr } = await supabase
    .from("user_movie_watchlist")
    .select("status")
    .eq("user_id", userId)
    .eq("movie_id", movieId)
    .maybeSingle();
  if (wlErr) throw wlErr;
  if (!wl || wl.status !== "watched") throw httpError(409, "mark the movie as watched first");
  const { error } = await supabase.from("movie_rewatches").insert({ user_id: userId, movie_id: movieId });
  if (error) throw error;
  await supabase
    .from("user_movie_watchlist")
    .update({ watch_again: false, watch_again_at: null })
    .eq("user_id", userId)
    .eq("movie_id", movieId);
  return getMovieRewatchInfo(supabase, userId, tmdbId);
}

// Undoes the latest viewing (an accidental tap).
async function removeMovieRewatch(supabase, userId, tmdbId) {
  const movieId = await movieRowId(supabase, tmdbId);
  const { data, error } = await supabase
    .from("movie_rewatches")
    .select("id")
    .eq("user_id", userId)
    .eq("movie_id", movieId)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  if (data && data.length) {
    const { error: delErr } = await supabase.from("movie_rewatches").delete().eq("id", data[0].id);
    if (delErr) throw delErr;
  }
  return getMovieRewatchInfo(supabase, userId, tmdbId);
}

async function setMovieWatchAgain(supabase, userId, tmdbId, on) {
  const movieId = await movieRowId(supabase, tmdbId);
  const { data: wl, error: wlErr } = await supabase
    .from("user_movie_watchlist")
    .select("status")
    .eq("user_id", userId)
    .eq("movie_id", movieId)
    .maybeSingle();
  if (wlErr) throw wlErr;
  if (!wl) throw httpError(409, "add the movie to your list first");
  const { error } = await supabase
    .from("user_movie_watchlist")
    .update({ watch_again: !!on, watch_again_at: on ? new Date().toISOString() : null })
    .eq("user_id", userId)
    .eq("movie_id", movieId);
  if (error) throw error;
  return { watchAgain: !!on };
}

// ---------- Shows ----------

async function getShowWatchAgainInfo(supabase, userId, tmdbId) {
  const showId = await showRowId(supabase, tmdbId);
  const { data, error } = await supabase
    .from("user_watchlist")
    .select("status, watch_again, rewatching, rewatch_runs")
    .eq("user_id", userId)
    .eq("show_id", showId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return { onList: false, watchAgain: false, rewatching: false, runs: 0, status: null };
  return { onList: true, watchAgain: !!data.watch_again, rewatching: !!data.rewatching, runs: data.rewatch_runs || 0, status: data.status };
}

async function setShowWatchAgain(supabase, userId, tmdbId, on) {
  const showId = await showRowId(supabase, tmdbId);
  const { data: wl, error: wlErr } = await supabase
    .from("user_watchlist")
    .select("status")
    .eq("user_id", userId)
    .eq("show_id", showId)
    .maybeSingle();
  if (wlErr) throw wlErr;
  if (!wl) throw httpError(409, "add the show to your list first");
  const { error } = await supabase
    .from("user_watchlist")
    .update({ watch_again: !!on, watch_again_at: on ? new Date().toISOString() : null })
    .eq("user_id", userId)
    .eq("show_id", showId);
  if (error) throw error;
  return { watchAgain: !!on };
}

// "Start watching again": only from Completed or Up to date. The episodes stay ticked; the show goes to
// Watching with rewatching = true, and leaves the "Watch again later" list because you started.
async function startShowRewatch(supabase, userId, tmdbId) {
  const showId = await showRowId(supabase, tmdbId);
  const { data: wl, error } = await supabase
    .from("user_watchlist")
    .select("status, rewatching")
    .eq("user_id", userId)
    .eq("show_id", showId)
    .maybeSingle();
  if (error) throw error;
  if (!wl) throw httpError(409, "add the show to your list first");
  if (wl.rewatching) return getShowWatchAgainInfo(supabase, userId, tmdbId);
  if (wl.status !== "completed" && wl.status !== "up_to_date") throw httpError(409, "only a finished show can be started again");
  const { error: upErr } = await supabase
    .from("user_watchlist")
    .update({ status: "watching", rewatching: true, rewatch_from: wl.status, watch_again: false, watch_again_at: null, updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("show_id", showId);
  if (upErr) throw upErr;
  return getShowWatchAgainInfo(supabase, userId, tmdbId);
}

// Gives up a rewatch in progress without finishing it: back to the status it had.
async function cancelShowRewatch(supabase, userId, tmdbId) {
  const showId = await showRowId(supabase, tmdbId);
  const { data: wl, error } = await supabase
    .from("user_watchlist")
    .select("rewatching, rewatch_from")
    .eq("user_id", userId)
    .eq("show_id", showId)
    .maybeSingle();
  if (error) throw error;
  if (!wl || !wl.rewatching) return getShowWatchAgainInfo(supabase, userId, tmdbId);
  const { error: upErr } = await supabase
    .from("user_watchlist")
    .update({ status: wl.rewatch_from || "completed", rewatching: false, rewatch_from: null, updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("show_id", showId);
  if (upErr) throw upErr;
  return getShowWatchAgainInfo(supabase, userId, tmdbId);
}

// Called after every episode rewatch tap. Does nothing unless the show is in "Start watching again" mode
// AND the tapped episode is the last aired one; then it closes the rewatch.
async function finishShowRewatchIfLast(userId, episodeId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `select e.show_id, e.season_number, e.episode_number, w.rewatching, w.rewatch_from, w.status
       from episodes e
       join user_watchlist w on w.show_id = e.show_id and w.user_id = $2
      where e.id = $1`,
    [episodeId, userId]
  );
  const row = rows[0];
  if (!row || !row.rewatching) return { finished: false };

  // The person moved the show to another status by hand during the rewatch (Dropped, Planned, ...):
  // respect that choice, just end the rewatch mode so it cannot overwrite it later.
  if (row.status !== "watching") {
    await pool.query("update user_watchlist set rewatching = false, rewatch_from = null where user_id = $1 and show_id = $2", [userId, row.show_id]);
    return { finished: false };
  }

  // Last aired regular episode of the show (specials, season 0, are not part of watching a show).
  const { rows: last } = await pool.query(
    `select season_number, episode_number from episodes
      where show_id = $1 and season_number > 0 and air_date is not null and air_date <= current_date
      order by season_number desc, episode_number desc limit 1`,
    [row.show_id]
  );
  const lastEp = last[0];
  if (!lastEp || lastEp.season_number !== row.season_number || lastEp.episode_number !== row.episode_number) {
    return { finished: false };
  }
  const back = row.rewatch_from || "completed";
  await pool.query(
    `update user_watchlist
        set status = $3, rewatching = false, rewatch_from = null, rewatch_runs = rewatch_runs + 1,
            watch_again = false, watch_again_at = null, updated_at = now()
      where user_id = $1 and show_id = $2`,
    [userId, row.show_id, back]
  );
  return { finished: true, status: back };
}

// ---------- The list ----------

async function listWatchAgain(userId) {
  const pool = getPool();
  const { rows: movies } = await pool.query(
    `select m.tmdb_id, m.title, m.poster_path, w.watched_at, w.watch_again_at,
            (select count(*) from movie_rewatches r where r.user_id = w.user_id and r.movie_id = w.movie_id)::int as rewatches,
            (select max(r.created_at) from movie_rewatches r where r.user_id = w.user_id and r.movie_id = w.movie_id) as last_rewatch
       from user_movie_watchlist w join movies m on m.id = w.movie_id
      where w.user_id = $1 and w.watch_again = true
      order by w.watch_again_at desc nulls last`,
    [userId]
  );
  const { rows: shows } = await pool.query(
    `select s.tmdb_id, s.title, s.poster_path, w.status, w.rewatch_runs, w.watch_again_at
       from user_watchlist w join shows s on s.id = w.show_id
      where w.user_id = $1 and w.watch_again = true
      order by w.watch_again_at desc nulls last`,
    [userId]
  );
  const items = [
    ...movies.map((r) => ({ kind: "movie", tmdbId: r.tmdb_id, title: r.title, posterPath: r.poster_path, rewatches: r.rewatches, lastRewatch: r.last_rewatch, watchedAt: r.watched_at, addedAt: r.watch_again_at })),
    ...shows.map((r) => ({ kind: "show", tmdbId: r.tmdb_id, title: r.title, posterPath: r.poster_path, rewatches: r.rewatch_runs || 0, lastRewatch: null, status: r.status, addedAt: r.watch_again_at })),
  ].sort((a, b) => String(b.addedAt || "").localeCompare(String(a.addedAt || "")));
  return items;
}

// Titles from the person's own library to put on "Watch again later".
// Everything seen except Planned: watched movies and shows that are Completed, Up to date, Watching or
// Dropped. Optional text narrows by title. Most recently watched first, 30 per page (offset),
// kind = all | show | movie, status = any | completed | up_to_date | watching | dropped (a show status
// leaves the movies out, they have none). Each hit says whether it is already on the list.
async function searchWatchAgainCandidates(userId, q, { kind = "all", offset = 0, limit = 30, status = "any" } = {}) {
  const st = ["completed", "up_to_date", "watching", "dropped"].includes(status) ? status : null;
  const text = String(q || "").trim().slice(0, 80);
  const off = Math.max(0, parseInt(offset, 10) || 0);
  const lim = Math.min(50, Math.max(1, parseInt(limit, 10) || 30));
  const need = off + lim;
  const like = text ? `%${text.replace(/[\\%_]/g, (c) => "\\" + c)}%` : null;
  const pool = getPool();
  let movies = [];
  let shows = [];
  if (kind !== "show" && !st) {
    ({ rows: movies } = await pool.query(
      `select m.tmdb_id, m.title, m.poster_path, w.watch_again, w.watched_at as at
         from user_movie_watchlist w join movies m on m.id = w.movie_id
        where w.user_id = $1 and w.status = 'watched' and ($2::text is null or m.title ilike $2)
        order by w.watched_at desc nulls last, m.title limit $3`,
      [userId, like, need]
    ));
  }
  if (kind !== "movie") {
    ({ rows: shows } = await pool.query(
      `with last as (
         select e.show_id, max(we.watched_at) as at
           from watched_episodes we join episodes e on e.id = we.episode_id
          where we.user_id = $1 group by e.show_id)
       select s.tmdb_id, s.title, s.poster_path, w.watch_again, w.status, last.at
         from user_watchlist w join shows s on s.id = w.show_id left join last on last.show_id = w.show_id
        where w.user_id = $1
          and w.status <> 'planned' and ($4::text is null or w.status = $4)
          and ($2::text is null or s.title ilike $2)
        order by last.at desc nulls last, s.title limit $3`,
      [userId, like, need, st]
    ));
  }
  const when = (r) => (r.at ? new Date(r.at).getTime() : 0);
  return [
    ...shows.map((r) => ({ kind: "show", tmdbId: r.tmdb_id, title: r.title, posterPath: r.poster_path, status: r.status, watchAgain: !!r.watch_again, at: when(r) })),
    ...movies.map((r) => ({ kind: "movie", tmdbId: r.tmdb_id, title: r.title, posterPath: r.poster_path, status: "watched", watchAgain: !!r.watch_again, at: when(r) })),
  ].sort((x, y) => y.at - x.at || x.title.localeCompare(y.title)).slice(off, need).map(({ at, ...rest }) => rest);
}

// Re-watch totals for the Stats screen: episodes and movies watched again, hours, this month.
async function rewatchStats(userId) {
  const pool = getPool();
  const { rows } = await pool.query(
    `select
       (select count(*) from episode_rewatches where user_id = $1)::int as episode_rewatches,
       (select count(*) from movie_rewatches where user_id = $1)::int as movie_rewatches,
       (select count(*) from episode_rewatches where user_id = $1 and created_at >= date_trunc('month', now()))::int as episode_rewatches_month,
       (select count(*) from movie_rewatches where user_id = $1 and created_at >= date_trunc('month', now()))::int as movie_rewatches_month,
       coalesce((select sum(coalesce(s.avg_episode_runtime, 42)) from episode_rewatches r
                   join episodes e on e.id = r.episode_id join shows s on s.id = e.show_id
                  where r.user_id = $1), 0)::int as episode_minutes,
       coalesce((select sum(coalesce(m.runtime, 100)) from movie_rewatches r join movies m on m.id = r.movie_id
                  where r.user_id = $1), 0)::int as movie_minutes`,
    [userId]
  );
  const r = rows[0];
  return {
    episodes: r.episode_rewatches,
    movies: r.movie_rewatches,
    episodesMonth: r.episode_rewatches_month,
    moviesMonth: r.movie_rewatches_month,
    minutes: r.episode_minutes + r.movie_minutes,
  };
}

module.exports = {
  getMovieRewatchInfo, logMovieRewatch, removeMovieRewatch, setMovieWatchAgain,
  getShowWatchAgainInfo, setShowWatchAgain, startShowRewatch, cancelShowRewatch, finishShowRewatchIfLast,
  listWatchAgain, rewatchStats, searchWatchAgainCandidates,
};
