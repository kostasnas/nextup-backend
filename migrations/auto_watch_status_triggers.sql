-- Keeps the series status in step with ticks made in the app (any app version):
--  * ticking the last episode that has aired -> 'watching' becomes 'up_to_date' (even when TMDB already lists a
--    future season, which the app's own "last episode of the last season" check doesn't handle)
--  * unticking an aired episode of an 'up_to_date' / 'completed' series -> back to 'watching'
create or replace function public.auto_up_to_date() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_show uuid;
begin
  if new.source is distinct from 'manual' then return null; end if;
  select e.show_id into v_show from episodes e where e.id = new.episode_id;
  if v_show is null then return null; end if;
  if not exists (select 1 from user_watchlist w where w.user_id = new.user_id and w.show_id = v_show and w.status = 'watching') then return null; end if;
  if exists (select 1 from episodes e
             where e.show_id = v_show and e.season_number > 0 and e.air_date <= current_date
               and not exists (select 1 from watched_episodes we where we.user_id = new.user_id and we.episode_id = e.id)) then
    return null;
  end if;
  update user_watchlist set status = 'up_to_date' where user_id = new.user_id and show_id = v_show and status = 'watching';
  return null;
end $$;
drop trigger if exists trg_auto_up_to_date on watched_episodes;
create trigger trg_auto_up_to_date after insert on watched_episodes for each row execute function public.auto_up_to_date();

create or replace function public.auto_back_to_watching() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_show uuid;
begin
  select e.show_id into v_show from episodes e
   where e.id = old.episode_id and e.season_number > 0 and e.air_date <= current_date;
  if v_show is null then return null; end if;
  update user_watchlist set status = 'watching'
   where user_id = old.user_id and show_id = v_show and status in ('up_to_date', 'completed');
  return null;
end $$;
drop trigger if exists trg_auto_back_to_watching on watched_episodes;
create trigger trg_auto_back_to_watching after delete on watched_episodes for each row execute function public.auto_back_to_watching();
