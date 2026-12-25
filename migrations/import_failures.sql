-- Failed import uploads (importFailures.js): file names only, never the contents. notified_at = told it's fixed.
create table if not exists import_failures (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  source text not null,
  status int,
  reason text,
  files jsonb,
  lang text,
  created_at timestamptz not null default now(),
  notified_at timestamptz
);
create index if not exists import_failures_source on import_failures (source, notified_at);
alter table import_failures enable row level security;
