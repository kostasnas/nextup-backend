-- Reminder pushes sent by nudges.js (evening + away 2/5/10 days): weekly limit and away steps.
create table if not exists push_nudge_log (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null,
  sent_at timestamptz not null default now()
);
create index if not exists push_nudge_log_user_sent on push_nudge_log (user_id, sent_at desc);
alter table push_nudge_log enable row level security;
