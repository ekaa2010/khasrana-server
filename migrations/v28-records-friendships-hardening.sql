-- Apply only after reviewing this branch and verifying the live server
-- uses SUPABASE_SERVICE_KEY (health reports records:ok). No user rows
-- are rewritten/deleted. This is a transactional, idempotent migration.
begin;
set local lock_timeout = '5s';

-- Ranked results are authoritative server operations, never client RPCs.
-- Revoke PUBLIC as well as both API roles: revoking just anon does not
-- remove the default PUBLIC execute grant.
revoke execute on function public.apply_ranked_result(uuid, text) from public, anon, authenticated;
revoke execute on function public.apply_ranked_result(uuid, text, text) from public, anon, authenticated;
revoke execute on function public.record_match(text, uuid, text, jsonb, integer, text, text) from public, anon, authenticated;
grant execute on function public.apply_ranked_result(uuid, text) to service_role;
grant execute on function public.apply_ranked_result(uuid, text, text) to service_role;
grant execute on function public.record_match(text, uuid, text, jsonb, integer, text, text) to service_role;

-- service_role already owns table access and bypasses RLS. No definer
-- rights are needed; this additionally prevents privilege escalation
-- if someone accidentally re-grants EXECUTE in the future.
alter function public.apply_ranked_result(uuid, text) security invoker;
alter function public.apply_ranked_result(uuid, text, text) security invoker;
alter function public.record_match(text, uuid, text, jsonb, integer, text, text) security invoker;
alter function public.apply_ranked_result(uuid, text) set search_path = pg_catalog, public, pg_temp;
alter function public.apply_ranked_result(uuid, text, text) set search_path = pg_catalog, public, pg_temp;
alter function public.record_match(text, uuid, text, jsonb, integer, text, text) set search_path = pg_catalog, public, pg_temp;

-- The app inserts just requester/addressee, reads its own relations,
-- accepts via PATCH {status:'accepted'}, and declines/removes by DELETE.
-- Deny client-side edits to identities, id, timestamps or initial status.
revoke all privileges on table public.friendships from public, anon, authenticated;
revoke insert (id, requester, addressee, status, created_at),
       update (id, requester, addressee, status, created_at),
       references (id, requester, addressee, status, created_at)
  on table public.friendships from public, anon, authenticated;
grant select, delete on table public.friendships to authenticated;
grant insert (requester, addressee), update (status) on table public.friendships to authenticated;

alter table public.friendships enable row level security;
drop policy if exists "friends insert" on public.friendships;
create policy "friends insert" on public.friendships for insert to authenticated
  with check (requester = (select auth.uid()) and requester <> addressee and status = 'pending');

drop policy if exists "friends update" on public.friendships;
create policy "friends update" on public.friendships for update to authenticated
  using (addressee = (select auth.uid()) and status = 'pending')
  with check (addressee = (select auth.uid()) and status = 'accepted');

drop policy if exists "friends read" on public.friendships;
create policy "friends read" on public.friendships for select to authenticated
  using (requester = (select auth.uid()) or addressee = (select auth.uid()));
drop policy if exists "friends delete" on public.friendships;
create policy "friends delete" on public.friendships for delete to authenticated
  using (requester = (select auth.uid()) or addressee = (select auth.uid()));

-- Assert EFFECTIVE permissions before committing; inherited grants
-- are detected too. Any failure rolls back all changes.
do $$
declare
  f regprocedure;
  t regclass;
begin
  foreach f in array array[
    'public.apply_ranked_result(uuid,text)'::regprocedure,
    'public.apply_ranked_result(uuid,text,text)'::regprocedure,
    'public.record_match(text,uuid,text,jsonb,integer,text,text)'::regprocedure
  ] loop
    if has_function_privilege('anon',f,'EXECUTE')
       or has_function_privilege('authenticated',f,'EXECUTE')
       or not has_function_privilege('service_role',f,'EXECUTE') then
      raise exception 'Unsafe RPC ACL: %', f;
    end if;
  end loop;
  foreach t in array array['public.ranked_stats'::regclass,'public.ranked_applied'::regclass,'public.matches'::regclass] loop
    if not has_table_privilege('service_role',t,'INSERT')
       or not has_table_privilege('service_role',t,'SELECT') then
      raise exception 'Service role missing table privileges: %', t;
    end if;
  end loop;
  if not has_table_privilege('service_role','public.ranked_stats','UPDATE')
     or not (select rolbypassrls from pg_roles where rolname = 'service_role') then
    raise exception 'Service role must retain ranked update and RLS bypass';
  end if;
  if has_column_privilege('authenticated','public.friendships','requester','UPDATE')
     or has_column_privilege('authenticated','public.friendships','addressee','UPDATE')
     or has_column_privilege('authenticated','public.friendships','status','INSERT')
     or not has_column_privilege('authenticated','public.friendships','status','UPDATE')
     or not has_column_privilege('authenticated','public.friendships','requester','INSERT')
     or not has_column_privilege('authenticated','public.friendships','addressee','INSERT')
     or has_table_privilege('anon','public.friendships','SELECT') then
    raise exception 'Unsafe friendship ACL';
  end if;
end
$$;

commit;
