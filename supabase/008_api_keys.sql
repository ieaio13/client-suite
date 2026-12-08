-- Flokey update 8: personal access keys for AI tools (Claude, ChatGPT, Cursor…)
-- that connect through the MCP server at /mcp.
-- Run once in Supabase → SQL Editor (after 007). Safe to run again. Nothing is deleted.

-- A key acts as the team member who created it, with their role and permissions.
-- Only a hash of the key is stored; the key itself is shown once when it's created.
create table if not exists api_keys (
  id           text primary key,
  workspace_id text not null,
  email        text not null,
  name         text not null default '',
  token_hash   text not null unique,
  prefix       text not null default '',
  created_at   text not null default '',
  last_used_at text not null default ''
);
create index if not exists api_keys_email_idx on api_keys(workspace_id, email);
alter table api_keys enable row level security;
