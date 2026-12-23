create table if not exists share_cards (
  token text primary key,
  user_id uuid not null unique references auth.users(id) on delete cascade,
  image bytea not null,
  meta jsonb not null,
  updated_at timestamptz not null default now()
);
alter table share_cards enable row level security;
