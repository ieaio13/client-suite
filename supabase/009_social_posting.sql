-- Flokey update 9: post straight to Facebook Pages, Instagram and YouTube.
-- Run once in Supabase → SQL Editor (after 008). Safe to run again. Nothing is deleted.

-- Connected accounts. Access tokens are encrypted by the server before they are saved.
create table if not exists social_accounts (
  id           text primary key,
  workspace_id text not null,
  platform     text not null check (platform in ('facebook', 'instagram', 'youtube')),
  external_id  text not null,
  name         text not null default '',
  client_id    text not null default '',   -- which client's posts go here ('' = not chosen yet)
  token_enc    text not null,
  status       text not null default 'ok' check (status in ('ok', 'reconnect')),
  connected_by text not null default '',
  created_at   text not null default ''
);
create unique index if not exists social_accounts_uq on social_accounts(workspace_id, platform, external_id);
alter table social_accounts enable row level security;

-- One row per post and account: waiting, being sent, posted, failed or held for a check.
create table if not exists post_publications (
  id            text primary key,
  workspace_id  text not null,
  post_id       text not null references posts(id) on delete cascade,
  client_id     text not null default '',
  account_id    text not null,
  platform      text not null,
  account_name  text not null default '',
  status        text not null default 'queued' check (status in ('queued', 'publishing', 'posted', 'failed', 'held')),
  scheduled_at  timestamptz not null,
  content_hash  text not null default '',  -- what was approved to go out
  options       jsonb not null default '{}',
  state         jsonb not null default '{}',
  lease_until   timestamptz,
  rev           int  not null default 0,
  error         text not null default '',
  url           text not null default '',
  scheduled_by  text not null default '',
  posted_at     text not null default '',
  created_at    text not null default ''
);
create unique index if not exists post_publications_uq on post_publications(post_id, account_id);
create index if not exists post_publications_due_idx on post_publications(status, scheduled_at);
create index if not exists post_publications_ws_idx on post_publications(workspace_id);
alter table post_publications enable row level security;

-- Short-lived "which person started this connection" records.
create table if not exists social_oauth_states (
  state_hash   text primary key,
  workspace_id text not null,
  email        text not null,
  platform     text not null,
  expires_at   timestamptz not null
);
alter table social_oauth_states enable row level security;

-- Allow files up to 50 MB (the most Supabase's free plan accepts), so short videos fit.
update storage.buckets set file_size_limit = 52428800 where id = 'assets' and coalesce(file_size_limit, 0) < 52428800;
