-- Same result as before, but it reads only the episodes of the person's own shows
-- (it used to read the whole episodes table, which timed out the Continue watching widget).
create or replace function public.get_ready_to_watch_by_show(p_user_id uuid, p_today date)
returns table(episode_id uuid, show_id uuid, tmdb_id integer, title text, poster_path text, season_number integer, episode_number integer, air_date date, gap_count integer, last_watched_at timestamp with time zone)
language sql stable as $$
  with tracked as materialized (
    select uw.show_id, s.tmdb_id, s.title, s.poster_path
    from user_watchlist uw join shows s on s.id = uw.show_id
    where uw.user_id = p_user_id and uw.status in ('watching', 'up_to_date')),
  eps as materialized (
    select e.id, e.show_id, e.season_number, e.episode_number, e.air_date
    from tracked t join episodes e on e.show_id = t.show_id),
  w as materialized (
    select x.show_id, x.id, we.watched_at
    from eps x join watched_episodes we on we.episode_id = x.id and we.user_id = p_user_id),
  gaps as (
    select x.id as episode_id, x.show_id, x.season_number, x.episode_number, x.air_date,
      row_number() over (partition by x.show_id order by x.air_date, x.season_number, x.episode_number) as rn,
      (count(*) over (partition by x.show_id))::integer as gap_count
    from eps x
    where x.air_date is not null and x.air_date < p_today and not exists (select 1 from w where w.id = x.id)),
  lw as (select w.show_id, max(w.watched_at) as last_watched_at from w group by w.show_id)
  select g.episode_id, g.show_id, t.tmdb_id, t.title, t.poster_path, g.season_number, g.episode_number, g.air_date, g.gap_count, lw.last_watched_at
  from gaps g join tracked t on t.show_id = g.show_id left join lw on lw.show_id = g.show_id
  where g.rn = 1
  order by (lw.last_watched_at is null) asc, lw.last_watched_at desc nulls last, g.air_date asc;
$$;
