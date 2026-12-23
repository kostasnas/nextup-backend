-- Songs viewers added to a title's soundtrack ("I know this song plays in it"). Shared with everyone;
-- one row per person per song, so the count shows how many people added it.
create table if not exists soundtrack_viewer_songs (
  kind text not null,
  tmdb_id integer not null,
  track_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  track_title text not null,
  track_artist text,
  album_title text,
  cover_url text,
  created_at timestamptz not null default now(),
  primary key (kind, tmdb_id, track_id, user_id)
);
create index if not exists soundtrack_viewer_songs_title on soundtrack_viewer_songs (kind, tmdb_id);
alter table soundtrack_viewer_songs enable row level security;
