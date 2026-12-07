-- Re-watch for movies, "Watch again later" for movies and shows, "Start watching again" for shows
-- (7 Dec 2026, from a feature request: "mark episodes and movies as re-watched, and/or plan to watch
-- again, and keep track of how many times"). Run this in the Supabase SQL editor. Safe to run twice.
-- The backend reads and writes these with its own connection (bypasses RLS), so RLS is on with no
-- policies: nothing is reachable straight from a browser.

-- 1. Episode rewatches get a date (for the statistics). If the column already exists this does nothing;
--    rows that existed before get the moment this ran, because their real dates were never stored.
alter table episode_rewatches add column if not exists created_at timestamptz not null default now();

-- 2. Movie rewatches: one row per extra viewing, same idea as episode_rewatches.
create table if not exists movie_rewatches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  movie_id uuid not null,
  created_at timestamptz not null default now()
);
create index if not exists movie_rewatches_user_movie_idx on movie_rewatches (user_id, movie_id);
create index if not exists movie_rewatches_user_date_idx on movie_rewatches (user_id, created_at);
alter table movie_rewatches enable row level security;

-- 3. "Watch again later": a flag on the movie and on the show, with the time it was set (list order).
alter table user_movie_watchlist add column if not exists watch_again boolean not null default false;
alter table user_movie_watchlist add column if not exists watch_again_at timestamptz;
alter table user_watchlist add column if not exists watch_again boolean not null default false;
alter table user_watchlist add column if not exists watch_again_at timestamptz;

-- 4. "Start watching again" on a show: `rewatching` is true only between pressing that button and
--    finishing the last episode again. `rewatch_from` remembers the status to go back to
--    ('completed' or 'up_to_date'); `rewatch_runs` counts how many full rewatches were finished.
--    A show you are just watching normally never has rewatching = true, so its per-episode
--    "Watched again" works exactly as before.
alter table user_watchlist add column if not exists rewatching boolean not null default false;
alter table user_watchlist add column if not exists rewatch_from text;
alter table user_watchlist add column if not exists rewatch_runs integer not null default 0;

-- 5. Admin replies to feature requests (the requester sees the reply; only the admin can write one).
create table if not exists feature_request_replies (
  id uuid primary key default gen_random_uuid(),
  feature_request_id uuid not null references feature_requests(id) on delete cascade,
  author_id uuid not null references auth.users(id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists feature_request_replies_req_idx on feature_request_replies (feature_request_id, created_at);
alter table feature_request_replies enable row level security;
