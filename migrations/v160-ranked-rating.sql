-- V160 — ranked rating (Elo) for «المصنّف». NEEDS OWNER APPROVAL. Apply on STAGING first, then production.
-- Additive only: two new tables + one service-role function. Nothing existing is altered or dropped.
-- Rollback: see the bottom of this file.
begin;
create table if not exists public.ranked_ratings (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  season     int  not null default 1,
  rating     int  not null default 1000,
  games      int  not null default 0,
  wins       int  not null default 0,
  losses     int  not null default 0,
  ties       int  not null default 0,
  peak       int  not null default 1000,
  updated_at timestamptz not null default now()
);
create table if not exists public.ranked_rating_log (
  match_key  text not null,
  user_id    uuid not null references auth.users(id) on delete cascade,
  opponent   uuid,
  result     text not null check (result in ('win','loss','tie')),
  before     int  not null,
  after      int  not null,
  delta      int  not null,
  rated      boolean not null,
  created_at timestamptz not null default now(),
  primary key (match_key, user_id)
);
create index if not exists ranked_rating_log_pair_day on public.ranked_rating_log (user_id, opponent, created_at);
alter table public.ranked_ratings enable row level security;
alter table public.ranked_rating_log enable row level security;
drop policy if exists ranked_ratings_read on public.ranked_ratings;
create policy ranked_ratings_read on public.ranked_ratings for select using (true);          -- leaderboard is public
drop policy if exists ranked_rating_log_own on public.ranked_rating_log;
create policy ranked_rating_log_own on public.ranked_rating_log for select using (auth.uid() = user_id);
revoke insert, update, delete on public.ranked_ratings, public.ranked_rating_log from anon, authenticated;

-- Applies one ranked 1v1 result atomically and idempotently (same match_key => same answer, no second change).
-- K = 40 for a player's first 5 games, then 24. Same pair: at most 3 RATED games per UTC day (later ones unrated).
create or replace function public.kh_rating_apply(p_match_key text, p_a uuid, p_b uuid, p_result_a text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare ra public.ranked_ratings; rb public.ranked_ratings; ea numeric; sa numeric; ka int; kb int;
        da int; db int; pair_today int; is_rated boolean; res_b text; la public.ranked_rating_log; lb public.ranked_rating_log;
begin
  if p_result_a not in ('win','loss','tie') then raise exception 'BAD_RESULT'; end if;
  if p_a is null or p_b is null or p_a = p_b or p_match_key is null or length(p_match_key) > 100 then raise exception 'BAD_ARGS'; end if;
  select * into la from public.ranked_rating_log where match_key = p_match_key and user_id = p_a;
  if found then
    select * into lb from public.ranked_rating_log where match_key = p_match_key and user_id = p_b;
    return jsonb_build_object('replay', true, 'rated', la.rated,
      'a', jsonb_build_object('before', la.before, 'after', la.after, 'delta', la.delta),
      'b', jsonb_build_object('before', lb.before, 'after', lb.after, 'delta', lb.delta));
  end if;
  insert into public.ranked_ratings (user_id) values (p_a), (p_b) on conflict do nothing;
  -- lock both rows in a fixed order (no deadlock between concurrent matches)
  perform 1 from public.ranked_ratings where user_id in (p_a, p_b) order by user_id for update;
  select * into ra from public.ranked_ratings where user_id = p_a;
  select * into rb from public.ranked_ratings where user_id = p_b;
  select count(*) into pair_today from public.ranked_rating_log
   where user_id = p_a and opponent = p_b and rated and created_at >= date_trunc('day', now());
  is_rated := pair_today < 3;
  res_b := case p_result_a when 'win' then 'loss' when 'loss' then 'win' else 'tie' end;
  sa := case p_result_a when 'win' then 1 when 'loss' then 0 else 0.5 end;
  ea := 1 / (1 + power(10, (rb.rating - ra.rating) / 400.0));
  ka := case when ra.games < 5 then 40 else 24 end;
  kb := case when rb.games < 5 then 40 else 24 end;
  da := case when is_rated then round(ka * (sa - ea)) else 0 end;
  db := case when is_rated then round(kb * ((1 - sa) - (1 - ea))) else 0 end;
  update public.ranked_ratings set rating = greatest(100, rating + da), games = games + case when is_rated then 1 else 0 end,
    wins = wins + case when is_rated and p_result_a = 'win' then 1 else 0 end, losses = losses + case when is_rated and p_result_a = 'loss' then 1 else 0 end,
    ties = ties + case when is_rated and p_result_a = 'tie' then 1 else 0 end, peak = greatest(peak, rating + da), updated_at = now() where user_id = p_a;
  update public.ranked_ratings set rating = greatest(100, rating + db), games = games + case when is_rated then 1 else 0 end,
    wins = wins + case when is_rated and res_b = 'win' then 1 else 0 end, losses = losses + case when is_rated and res_b = 'loss' then 1 else 0 end,
    ties = ties + case when is_rated and res_b = 'tie' then 1 else 0 end, peak = greatest(peak, rating + db), updated_at = now() where user_id = p_b;
  insert into public.ranked_rating_log (match_key, user_id, opponent, result, before, after, delta, rated) values
    (p_match_key, p_a, p_b, p_result_a, ra.rating, greatest(100, ra.rating + da), greatest(100, ra.rating + da) - ra.rating, is_rated),
    (p_match_key, p_b, p_a, res_b,      rb.rating, greatest(100, rb.rating + db), greatest(100, rb.rating + db) - rb.rating, is_rated);
  return jsonb_build_object('replay', false, 'rated', is_rated,
    'a', jsonb_build_object('before', ra.rating, 'after', greatest(100, ra.rating + da), 'delta', greatest(100, ra.rating + da) - ra.rating, 'games', ra.games + case when is_rated then 1 else 0 end),
    'b', jsonb_build_object('before', rb.rating, 'after', greatest(100, rb.rating + db), 'delta', greatest(100, rb.rating + db) - rb.rating, 'games', rb.games + case when is_rated then 1 else 0 end));
end $$;
revoke execute on function public.kh_rating_apply(text, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.kh_rating_apply(text, uuid, uuid, text) to service_role;
commit;

-- ROLLBACK (only if needed; deletes the ranked ratings):
--   drop function if exists public.kh_rating_apply(text, uuid, uuid, text);
--   drop table if exists public.ranked_rating_log; drop table if exists public.ranked_ratings;
