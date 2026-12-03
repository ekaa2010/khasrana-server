-- Khasrana trusted records, STEP 4 — idempotent match writes (server v19).
-- Run in the Supabase SQL Editor for project ooyloaobatemfguiwyew.
-- Fixes retest v88 findings R02/R03 (ranked stats) and R04/R05 (match rows):
-- every finished match gets ONE stable match key; the ranked increment and
-- the match-row insert are both keyed by it, so a retry after a lost
-- response is a safe no-op instead of a double count.

-- 1) matches: stable per-match key + uniqueness (partial: legacy rows have
--    no key and stay untouched). The key is unique PER PLAYER ROW — every
--    seat of a match writes its own row under the SAME match key, so the
--    index must be (match_key, user_id): a match_key-only index would
--    silently drop every seat after the first.
alter table public.matches add column if not exists match_key text;
create unique index if not exists matches_match_key_uidx
  on public.matches (match_key, user_id) where match_key is not null;

-- 2) Ledger of applied ranked results, one row per (match, player).
--    RLS on with NO policies: only the service role (game server) can
--    read or write it.
create table if not exists public.ranked_applied (
  match_key  text not null,
  user_id    uuid not null references auth.users(id) on delete cascade,
  result     text not null check (result in ('win','loss','tie')),
  applied_at timestamptz not null default now(),
  primary key (match_key, user_id)
);
alter table public.ranked_applied enable row level security;

-- 3) Idempotent ranked increment: the ledger insert and the stats increment
--    happen in ONE transaction. A second call with the same match key is a
--    no-op, so the server may safely retry after a lost response.
create or replace function public.apply_ranked_result(p_user_id uuid, p_result text, p_match_key text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_result not in ('win','loss','tie') then
    raise exception 'invalid result %', p_result;
  end if;
  if p_match_key is not null then
    insert into public.ranked_applied (match_key, user_id, result)
    values (p_match_key, p_user_id, p_result)
    on conflict (match_key, user_id) do nothing;
    if not found then
      return; -- this match was already applied for this player
    end if;
  end if;
  insert into public.ranked_stats (user_id, played, wins, losses, ties, updated_at)
  values (
    p_user_id, 1,
    case when p_result = 'win'  then 1 else 0 end,
    case when p_result = 'loss' then 1 else 0 end,
    case when p_result = 'tie'  then 1 else 0 end,
    now()
  )
  on conflict (user_id) do update set
    played = public.ranked_stats.played + 1,
    wins   = public.ranked_stats.wins   + excluded.wins,
    losses = public.ranked_stats.losses + excluded.losses,
    ties   = public.ranked_stats.ties   + excluded.ties,
    updated_at = now();
end;
$$;

-- 4) The old 2-argument signature delegates with a NULL key (atomic
--    increment, no ledger) so a not-yet-updated server keeps working
--    during the rollout.
create or replace function public.apply_ranked_result(p_user_id uuid, p_result text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.apply_ranked_result(p_user_id, p_result, null);
end;
$$;
