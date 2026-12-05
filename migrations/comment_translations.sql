-- Remembered translations of Scenera comments (Translate button), one per comment and target language.
-- A comment is never translated twice into the same language, so the AI is asked once per comment+language.
-- Written only by the backend (service role); RLS on with no policies so clients cannot read it directly.
create table if not exists comment_translations (
  comment_id uuid not null references episode_comments(id) on delete cascade,
  lang text not null,              -- target language code, e.g. 'el'
  source_lang text,                -- detected language of the comment, e.g. 'pt'
  same_language boolean not null default false, -- the comment was already in the target language
  translation text,
  created_at timestamptz not null default now(),
  primary key (comment_id, lang)
);
alter table comment_translations enable row level security;
