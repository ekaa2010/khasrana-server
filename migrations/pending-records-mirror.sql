-- Khasrana trusted records, STEP 6 — durable pending-records mirror (server v21).
-- Run in the Supabase SQL Editor for project ooyloaobatemfguiwyew.
-- The game server keeps its pending match records in a local file outbox AND
-- mirrors each one here whenever PostgREST is reachable, so a queued record
-- survives even a full server redeploy: on boot the server reads this table
-- and delivers everything in it through the idempotent record_match
-- function, deleting each row only after confirmed delivery.
-- RLS on with NO policies: only the service role (game server) can touch it.

create table if not exists public.pending_records (
  match_key  text not null,
  user_id    uuid not null references auth.users(id) on delete cascade,
  payload    jsonb not null,
  created_at timestamptz not null default now(),
  primary key (match_key, user_id)
);
alter table public.pending_records enable row level security;
