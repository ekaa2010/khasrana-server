-- Khasrana trusted records — migration for the Supabase SQL Editor.
-- STEP 3 — run AFTER trusted-records.sql (STEP 1/2), once the ranked_stats
-- table exists. Adds an atomic increment function for competitive stats.
--
-- Why: the v16 server updated ranked_stats with a read-modify-write
-- (GET the row, add 1, POST it back). Two matches ending in parallel for
-- the same player could read the same starting row and one increment was
-- lost (retest R02 / TR-03: played stayed 1 instead of 2). This function
-- does the whole increment in a single INSERT ... ON CONFLICT statement,
-- which Postgres applies atomically per row, so parallel calls can no
-- longer overwrite each other.
--
-- The v18 server calls this via POST /rest/v1/rpc/apply_ranked_result with
-- the service-role key. Until this step is run, the server automatically
-- falls back to the old read-modify-write path (and logs a warning), so
-- running it late loses nothing but the race protection.
create or replace function public.apply_ranked_result(p_user_id uuid, p_result text)
returns void language sql as $$
  insert into public.ranked_stats (user_id, played, wins, losses, ties, updated_at)
  values (p_user_id, 1,
          case when p_result = 'win' then 1 else 0 end,
          case when p_result = 'loss' then 1 else 0 end,
          case when p_result = 'tie' then 1 else 0 end,
          now())
  on conflict (user_id) do update set
    played = public.ranked_stats.played + 1,
    wins = public.ranked_stats.wins + (case when p_result = 'win' then 1 else 0 end),
    losses = public.ranked_stats.losses + (case when p_result = 'loss' then 1 else 0 end),
    ties = public.ranked_stats.ties + (case when p_result = 'tie' then 1 else 0 end),
    updated_at = now();
$$;
