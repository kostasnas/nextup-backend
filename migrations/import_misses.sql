-- Titles imports could not match, without any user: title, year, source. Server only.
create table if not exists import_misses (
  source text not null,
  kind text not null,
  title text not null,
  year integer not null default 0,
  created_at timestamptz not null default now(),
  primary key (source, kind, title, year)
);
alter table import_misses enable row level security;
