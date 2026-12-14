-- Quick-add searches that returned nothing (title text only), to see what new users look for and miss.
create table if not exists search_misses (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null,
  query text not null,
  locale text,
  created_at timestamptz not null default now()
);
create index if not exists search_misses_created_idx on search_misses (created_at desc);
alter table search_misses enable row level security;
drop policy if exists "insert own search misses" on search_misses;
create policy "insert own search misses" on search_misses
  for insert to authenticated with check (auth.uid() = user_id);
