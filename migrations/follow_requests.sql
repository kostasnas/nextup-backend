-- Follow requests: asking to follow a private profile. Run once in the Supabase SQL editor.
-- A row means: requester_id asked to follow target_id and the target hasn't answered yet.
create table if not exists follow_requests (
  requester_id uuid not null references auth.users(id) on delete cascade,
  target_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (requester_id, target_id),
  check (requester_id <> target_id)
);
create index if not exists follow_requests_target_idx on follow_requests (target_id, created_at desc);
alter table follow_requests enable row level security;
