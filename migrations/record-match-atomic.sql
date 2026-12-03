-- Khasrana trusted records, STEP 5 — ONE atomic record operation (server v20).
-- Run in the Supabase SQL Editor for project ooyloaobatemfguiwyew.
-- Fixes retest v89 findings V89-01/03/04/05: until now the server wrote the
-- match row and the ranked increment as two separate REST calls, so a lost
-- response or a transient 5xx between them could leave a row without its
-- count (or the reverse). record_match does all three writes — idempotency
-- ledger, match row, ranked increment — in ONE transaction, keyed by the
-- match key: a retry with the same key returns 'duplicate' and changes
-- nothing, so the server may retry freely after any failure.

create or replace function public.record_match(
  p_match_key   text,
  p_user_id     uuid,
  p_result      text,
  p_players     jsonb,
  p_my_score    int,
  p_winner_name text,
  p_mode        text
)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_result not in ('win','loss','tie') then
    raise exception 'invalid result %', p_result;
  end if;
  insert into public.ranked_applied (match_key, user_id, result)
  values (p_match_key, p_user_id, p_result)
  on conflict (match_key, user_id) do nothing;
  if not found then
    return 'duplicate'; -- already recorded: change nothing
  end if;
  insert into public.matches (user_id, players, my_score, winner_name, result, mode, match_key)
  values (p_user_id, p_players, p_my_score, p_winner_name, p_result, p_mode, p_match_key);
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
  return 'recorded';
end;
$$;
