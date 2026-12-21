-- Pages Manager: its own schema in the Supabase project it shares with KATAL Team (one free project).
-- Nothing here touches KATAL's tables, people or sign-in. The browser and the agents never reach these
-- tables directly: only the "pm-api" function does (the schema is not exposed, and row-level security
-- is on with no policies, so the public keys can't read a row even if it were).
-- Run once (idempotent). Files are in the private storage bucket "pm-files".

create schema if not exists pm;
revoke all on schema pm from public, anon, authenticated;

-- People and agents. pages: a JSON list of page ids, or "all". can: { create, createRaw, raw, output,
-- caption, schedule, approve, posted } (the admin can do everything). Passwords and API keys are kept
-- only as hashes; key_hint is the key's last 4 characters, to tell keys apart.
create table if not exists pm.users (
  id text primary key,
  name text not null,
  username text not null unique,
  kind text not null check (kind in ('admin', 'agent')),
  pages jsonb not null default '[]',
  can jsonb not null default '{}',
  instructions text not null default '',
  pass_hash text not null default '',
  key_hash text not null default '',
  key_hint text not null default '',
  active boolean not null default true,
  fails int not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists users_key_hash on pm.users (key_hash) where key_hash <> '';

-- Signed-in browsers: only the token's hash is kept.
create table if not exists pm.sessions (
  token_hash text primary key,
  user_id text not null references pm.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  seen_at timestamptz not null default now()
);

-- The clients' pages. links: [{ platform, url }].
create table if not exists pm.pages (
  id text primary key,
  name text not null,
  color text not null default '#b39463',
  info text not null default '',
  links jsonb not null default '[]',
  website text not null default '',
  needs_approval boolean not null default true,
  created_at timestamptz not null default now()
);

-- One card: a post, a story or a campaign. Its number (POM001…) is its id.
-- raw / output: [{ id, name, type: image | video | file | link, path (in the bucket) or url, thumb, size, by, at }].
-- publish_at: 'YYYY-MM-DD HH:MM', Dubai time ('' = not set). status: draft → approved → posted.
create table if not exists pm.cards (
  id text primary key,
  page_id text not null references pm.pages (id) on delete cascade,
  kind text not null check (kind in ('post', 'story', 'campaign')),
  title text not null default '',
  platforms jsonb not null default '[]',
  raw jsonb not null default '[]',
  output jsonb not null default '[]',
  instructions text not null default '',
  caption text not null default '',
  publish_at text not null default '',
  status text not null default 'draft' check (status in ('draft', 'approved', 'posted')),
  post_link text not null default '',
  scratch boolean not null default false,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists cards_page on pm.cards (page_id);
-- A card's share link (only the admin makes one): whoever has it sees the output and the caption. '' = no link.
alter table pm.cards add column if not exists share_token text not null default '';
create unique index if not exists cards_share on pm.cards (share_token) where share_token <> '';

-- Who did what, on which card (the card's History).
create table if not exists pm.log (
  id bigserial primary key,
  card_id text not null default '',
  page_id text not null default '',
  user_id text not null default '',
  who text not null default '',
  what text not null,
  at timestamptz not null default now()
);
create index if not exists log_card on pm.log (card_id, id);

-- Numbers: POM (cards), U (users), P (pages).
create table if not exists pm.counters (name text primary key, n int not null default 0);
insert into pm.counters (name, n) values ('POM', 0), ('U', 0), ('P', 0) on conflict do nothing;

alter table pm.users enable row level security;
alter table pm.sessions enable row level security;
alter table pm.pages enable row level security;
alter table pm.cards enable row level security;
alter table pm.log enable row level security;
alter table pm.counters enable row level security;
revoke all on all tables in schema pm from public, anon, authenticated;
revoke all on all sequences in schema pm from public, anon, authenticated;

-- The files: private, 50 MB each at most (the free plan's limit). Only the function hands out links.
insert into storage.buckets (id, name, public, file_size_limit)
values ('pm-files', 'pm-files', false, 52428800)
on conflict (id) do nothing;
