-- KHASRANA SCHEMA BASELINE — generated from verified production catalog extracts
-- Source: extract/ JSONs in ekaa2010/khasrana-parity (md5-verified). Do not edit by hand; regenerate.
begin;
create schema if not exists kh_econ;
-- Schema-level ACL (verified against production pg_namespace 2026-12-10):
-- kh_econ grants USAGE to service_role; without it every invoker function that
-- touches kh_econ fails for the server with 42501. Table grants alone (below)
-- are NOT sufficient. public schema ACL is the platform default on both.
grant usage on schema kh_econ to service_role;

create table kh_econ.wallet (
  uid uuid not null,
  earned bigint not null default 0,
  purchased bigint not null default 0,
  xp bigint not null default 0,
  rank_points bigint not null default 0,
  online_played bigint not null default 0,
  online_wins bigint not null default 0,
  permanent_adfree boolean not null default false,
  membership text,
  membership_until timestamptz,
  created_at timestamptz not null default now()
);

create table kh_econ.activity (
  uid uuid not null,
  day date not null,
  won boolean not null
);

create table kh_econ.catalog (
  sku text not null,
  price integer not null,
  kind text not null
);

create table kh_econ.daily (
  uid uuid not null,
  day date not null,
  rewarded integer not null default 0
);

create table kh_econ.entrant (
  tournament_id text not null,
  uid uuid not null,
  fee integer not null
);

create table kh_econ.fx_receipt (
  uid uuid not null,
  event_key text not null,
  sku text not null,
  status text not null,
  created_at timestamptz not null default now()
);

create table kh_econ.inventory (
  uid uuid not null,
  sku text not null,
  qty integer not null
);

create table kh_econ.ledger (
  uid uuid not null,
  event_key text not null,
  earned_delta bigint not null,
  purchased_delta bigint not null,
  reason text not null,
  created_at timestamptz not null default now()
);

create table kh_econ.match_claim (
  match_id text not null,
  mode text not null,
  created_at timestamptz not null default now()
);

create table kh_econ.operation (
  id text not null,
  request jsonb not null,
  response jsonb,
  created_at timestamptz not null default now()
);

create table kh_econ.payment (
  provider text not null,
  order_id text not null,
  uid uuid,
  product_id text not null,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table kh_econ.pending_free (
  match_id text not null,
  participants uuid[] not null,
  winner uuid,
  enqueued_at timestamptz not null default now(),
  done_at timestamptz,
  attempts integer not null default 0,
  last_error text
);

create table kh_econ.release_v153 (
  version integer not null
);

create table kh_econ.royal_match (
  match_id text not null,
  stake integer not null,
  status text not null,
  created_at timestamptz not null default now()
);

create table kh_econ.royal_seat (
  match_id text not null,
  uid uuid not null,
  active boolean not null default true
);

create table kh_econ.tournament (
  id text not null,
  kind text not null,
  owner uuid,
  capacity integer not null,
  fee integer not null,
  create_fee integer not null,
  prizes jsonb not null,
  status text not null,
  created_at timestamptz not null default now()
);

create table public.friendships (
  id bigint generated always as identity not null,
  requester uuid not null,
  addressee uuid not null,
  status text not null default 'pending'::text,
  created_at timestamptz not null default now()
);

create table public.matches (
  id bigint generated always as identity not null,
  user_id uuid not null,
  played_at timestamptz not null default now(),
  players jsonb not null,
  my_score integer not null,
  winner_name text,
  result text not null,
  mode text not null default 'online'::text,
  match_key text
);

create table public.pending_records (
  match_key text not null,
  user_id uuid not null,
  payload jsonb not null,
  created_at timestamptz not null default now()
);

create table public.profiles (
  id uuid not null,
  username text not null,
  friend_code text not null,
  display_name text,
  avatar text,
  photo_url text,
  settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table public.ranked_applied (
  match_key text not null,
  user_id uuid not null,
  result text not null,
  applied_at timestamptz not null default now()
);

create table public.ranked_stats (
  user_id uuid not null,
  played integer not null default 0,
  wins integer not null default 0,
  losses integer not null default 0,
  ties integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table kh_econ.catalog add constraint catalog_pkey PRIMARY KEY (sku);
alter table kh_econ.daily add constraint daily_pkey PRIMARY KEY (uid, day);
alter table kh_econ.entrant add constraint entrant_pkey PRIMARY KEY (tournament_id, uid);
alter table kh_econ.fx_receipt add constraint fx_receipt_pkey PRIMARY KEY (uid, event_key);
alter table kh_econ.inventory add constraint inventory_pkey PRIMARY KEY (uid, sku);
alter table kh_econ.ledger add constraint ledger_pkey PRIMARY KEY (uid, event_key);
alter table kh_econ.match_claim add constraint match_claim_pkey PRIMARY KEY (match_id);
alter table kh_econ.operation add constraint operation_pkey PRIMARY KEY (id);
alter table kh_econ.payment add constraint payment_pkey PRIMARY KEY (provider, order_id);
alter table kh_econ.pending_free add constraint pending_free_pkey PRIMARY KEY (match_id);
alter table kh_econ.release_v153 add constraint release_v153_pkey PRIMARY KEY (version);
alter table kh_econ.royal_match add constraint royal_match_pkey PRIMARY KEY (match_id);
alter table kh_econ.royal_seat add constraint royal_seat_pkey PRIMARY KEY (match_id, uid);
alter table kh_econ.tournament add constraint tournament_pkey PRIMARY KEY (id);
alter table kh_econ.wallet add constraint wallet_pkey PRIMARY KEY (uid);
alter table public.friendships add constraint friendships_pkey PRIMARY KEY (id);
alter table public.matches add constraint matches_pkey PRIMARY KEY (id);
alter table public.pending_records add constraint pending_records_pkey PRIMARY KEY (match_key, user_id);
alter table public.profiles add constraint profiles_pkey PRIMARY KEY (id);
alter table public.ranked_applied add constraint ranked_applied_pkey PRIMARY KEY (match_key, user_id);
alter table public.ranked_stats add constraint ranked_stats_pkey PRIMARY KEY (user_id);
alter table public.friendships add constraint friendships_requester_addressee_key UNIQUE (requester, addressee);
alter table public.profiles add constraint profiles_friend_code_key UNIQUE (friend_code);
alter table public.profiles add constraint profiles_username_key UNIQUE (username);
alter table kh_econ.catalog add constraint catalog_kind_check CHECK ((kind = ANY (ARRAY['use'::text, 'permanent'::text])));
alter table kh_econ.catalog add constraint catalog_price_check CHECK ((price > 0));
alter table kh_econ.daily add constraint daily_rewarded_check CHECK ((rewarded >= 0));
alter table kh_econ.entrant add constraint entrant_fee_check CHECK ((fee >= 0));
alter table kh_econ.fx_receipt add constraint fx_receipt_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'refunded'::text])));
alter table kh_econ.inventory add constraint inventory_qty_check CHECK ((qty >= 0));
alter table kh_econ.match_claim add constraint match_claim_mode_check CHECK ((mode = ANY (ARRAY['free'::text, 'royal'::text])));
alter table kh_econ.release_v153 add constraint release_v153_version_check CHECK ((version = 153));
alter table kh_econ.royal_match add constraint royal_match_stake_check CHECK ((stake = ANY (ARRAY[50, 200, 500, 1000])));
alter table kh_econ.royal_match add constraint royal_match_status_check CHECK ((status = ANY (ARRAY['reserved'::text, 'settled'::text, 'tie'::text, 'void'::text])));
alter table kh_econ.tournament add constraint tournament_capacity_check CHECK ((capacity = ANY (ARRAY[4, 8, 16, 32, 64])));
alter table kh_econ.tournament add constraint tournament_create_fee_check CHECK ((create_fee >= 0));
alter table kh_econ.tournament add constraint tournament_fee_check CHECK ((fee >= 0));
alter table kh_econ.tournament add constraint tournament_kind_check CHECK ((kind = ANY (ARRAY['custom'::text, 'daily'::text, 'weekly'::text, 'monthly'::text, 'prince'::text, 'free'::text])));
alter table kh_econ.tournament add constraint tournament_status_check CHECK ((status = ANY (ARRAY['open'::text, 'started'::text, 'settled'::text, 'cancelled'::text])));
alter table kh_econ.wallet add constraint wallet_earned_check CHECK ((earned >= 0));
alter table kh_econ.wallet add constraint wallet_membership_check CHECK ((membership = ANY (ARRAY['weekly'::text, 'monthly'::text])));
alter table kh_econ.wallet add constraint wallet_online_played_check CHECK ((online_played >= 0));
alter table kh_econ.wallet add constraint wallet_online_wins_check CHECK ((online_wins >= 0));
alter table kh_econ.wallet add constraint wallet_purchased_check CHECK ((purchased >= 0));
alter table kh_econ.wallet add constraint wallet_rank_points_check CHECK ((rank_points >= 0));
alter table kh_econ.wallet add constraint wallet_xp_check CHECK ((xp >= 0));
alter table public.profiles add constraint profiles_username_shape CHECK ((((char_length(username) >= 3) AND (char_length(username) <= 20)) AND (username !~ '[\s\u0001-\u001F\u007F-\u009F​‎‏‪-‮⁠⁦-⁩﻿]'::text)));
alter table public.ranked_applied add constraint ranked_applied_result_check CHECK ((result = ANY (ARRAY['win'::text, 'loss'::text, 'tie'::text])));
alter table kh_econ.activity add constraint activity_uid_fkey FOREIGN KEY (uid) REFERENCES kh_econ.wallet(uid);
alter table kh_econ.daily add constraint daily_uid_fkey FOREIGN KEY (uid) REFERENCES kh_econ.wallet(uid);
alter table kh_econ.entrant add constraint entrant_tournament_id_fkey FOREIGN KEY (tournament_id) REFERENCES kh_econ.tournament(id);
alter table kh_econ.entrant add constraint entrant_uid_fkey FOREIGN KEY (uid) REFERENCES kh_econ.wallet(uid);
alter table kh_econ.fx_receipt add constraint fx_receipt_sku_fkey FOREIGN KEY (sku) REFERENCES kh_econ.catalog(sku);
alter table kh_econ.fx_receipt add constraint fx_receipt_uid_fkey FOREIGN KEY (uid) REFERENCES kh_econ.wallet(uid);
alter table kh_econ.inventory add constraint inventory_uid_fkey FOREIGN KEY (uid) REFERENCES kh_econ.wallet(uid);
alter table kh_econ.ledger add constraint ledger_uid_fkey FOREIGN KEY (uid) REFERENCES kh_econ.wallet(uid);
alter table kh_econ.payment add constraint payment_uid_fkey FOREIGN KEY (uid) REFERENCES kh_econ.wallet(uid);
alter table kh_econ.royal_match add constraint royal_match_match_id_fkey FOREIGN KEY (match_id) REFERENCES kh_econ.match_claim(match_id);
alter table kh_econ.royal_seat add constraint royal_seat_match_id_fkey FOREIGN KEY (match_id) REFERENCES kh_econ.royal_match(match_id);
alter table kh_econ.royal_seat add constraint royal_seat_uid_fkey FOREIGN KEY (uid) REFERENCES kh_econ.wallet(uid);
alter table kh_econ.tournament add constraint tournament_owner_fkey FOREIGN KEY (owner) REFERENCES kh_econ.wallet(uid);
alter table kh_econ.wallet add constraint wallet_uid_fkey FOREIGN KEY (uid) REFERENCES auth.users(id);
alter table public.friendships add constraint friendships_addressee_fkey FOREIGN KEY (addressee) REFERENCES auth.users(id) ON DELETE CASCADE;
alter table public.friendships add constraint friendships_requester_fkey FOREIGN KEY (requester) REFERENCES auth.users(id) ON DELETE CASCADE;
alter table public.matches add constraint matches_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
alter table public.pending_records add constraint pending_records_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
alter table public.profiles add constraint profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;
alter table public.ranked_applied add constraint ranked_applied_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
alter table public.ranked_stats add constraint ranked_stats_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

CREATE INDEX kh_econ_activity_user_day ON kh_econ.activity USING btree (uid, day);
CREATE INDEX kh_econ_fx_pending ON kh_econ.fx_receipt USING btree (created_at) WHERE (status = 'pending'::text);
CREATE UNIQUE INDEX kh_econ_one_active_royal ON kh_econ.royal_seat USING btree (uid) WHERE active;
CREATE UNIQUE INDEX matches_match_key_uidx ON public.matches USING btree (match_key, user_id) WHERE (match_key IS NOT NULL);
CREATE INDEX ranked_stats_points_idx ON public.ranked_stats USING btree (((played + (wins * 3))) DESC);

CREATE OR REPLACE FUNCTION public.apply_ranked_result(p_user_id uuid, p_result text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$ begin perform public.apply_ranked_result(p_user_id, p_result, null); end; $function$;
revoke execute on function public.apply_ranked_result(p_user_id uuid, p_result text) from public, anon, authenticated;
grant execute on function public.apply_ranked_result(p_user_id uuid, p_result text) to service_role;

CREATE OR REPLACE FUNCTION public.apply_ranked_result(p_user_id uuid, p_result text, p_match_key text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$ begin if p_result not in ('win','loss','tie') then raise exception 'invalid result %', p_result; end if; if p_match_key is not null then insert into public.ranked_applied (match_key, user_id, result) values (p_match_key, p_user_id, p_result) on conflict (match_key, user_id) do nothing; if not found then return; end if; end if; insert into public.ranked_stats (user_id, played, wins, losses, ties, updated_at) values (p_user_id, 1, case when p_result = 'win' then 1 else 0 end, case when p_result = 'loss' then 1 else 0 end, case when p_result = 'tie' then 1 else 0 end, now()) on conflict (user_id) do update set played = public.ranked_stats.played + 1, wins = public.ranked_stats.wins + excluded.wins, losses = public.ranked_stats.losses + excluded.losses, ties = public.ranked_stats.ties + excluded.ties, updated_at = now(); end; $function$;
revoke execute on function public.apply_ranked_result(p_user_id uuid, p_result text, p_match_key text) from public, anon, authenticated;
grant execute on function public.apply_ranked_result(p_user_id uuid, p_result text, p_match_key text) to service_role;

CREATE OR REPLACE FUNCTION kh_econ.capture_activity()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
 if new.online_played=old.online_played+1 then
 insert into kh_econ.activity values(new.uid,(now() at time zone 'Africa/Cairo')::date,new.online_wins=old.online_wins+1);
 end if;
 return new;
end $function$;
revoke execute on function kh_econ.capture_activity() from public, anon, authenticated;
grant execute on function kh_econ.capture_activity() to service_role;

CREATE OR REPLACE FUNCTION kh_econ.change_balance(u uuid, k text, e bigint, p bigint, r text)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
 update kh_econ.wallet set earned=earned+e,purchased=purchased+p
 where uid=u and earned+e>=0 and purchased+p>=0;
 if not found then raise exception 'INSUFFICIENT_COINS_OR_NO_WALLET'; end if;
 insert into kh_econ.ledger(uid,event_key,earned_delta,purchased_delta,reason) values(u,k,e,p,r);
end $function$;
revoke execute on function kh_econ.change_balance(u uuid, k text, e bigint, p bigint, r text) from public, anon, authenticated;
grant execute on function kh_econ.change_balance(u uuid, k text, e bigint, p bigint, r text) to service_role;

CREATE OR REPLACE FUNCTION public.kh_clean_name(t text)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
declare
  s text;
begin
  s := coalesce(t, '');
  s := regexp_replace(s, $re$[\u0001-\u001F\u007F-\u009F​‎‏‪-‮⁠⁦-⁩﻿]$re$, '', 'g');
  s := btrim(regexp_replace(s, '\s+', ' ', 'g'));
  s := btrim(left(s, 20));
  if s = '' or public.kh_name_blocked(s) then
    return 'لاعب';
  end if;
  return s;
end;
$function$;
revoke execute on function public.kh_clean_name(t text) from public, anon, authenticated;
grant execute on function public.kh_clean_name(t text) to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_core(op text, u uuid, k text, payload jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare req jsonb; old kh_econ.operation%rowtype; w kh_econ.wallet%rowtype; item kh_econ.catalog%rowtype;
 qty int; oldqty int; cost bigint; paid bigint; factor int; result jsonb; d text; ek text; amount bigint;
begin
 if op='init' then k:='init'; elsif op='daily' then k:='daily:'||(now() at time zone 'Africa/Cairo')::date::text;
 elsif op='tutorial' then k:='tutorial'; elsif op='cpu100' then k:='cpu100'; end if;
 if k is null or length(k)>240 or length(k)=0 then raise exception 'BAD_EVENT'; end if;
 ek:=u::text||':'||op||':'||k; req:=jsonb_build_object('op',op,'uid',u,'payload',payload);
 insert into kh_econ.operation(id,request) values(ek,req) on conflict do nothing;
 select * into old from kh_econ.operation where id=ek for update;
 if old.request<>req then raise exception 'EVENT_CONFLICT'; end if;
 if old.response is not null then return old.response; end if;
 if op='init' then
 insert into kh_econ.wallet(uid) values(u) on conflict do nothing;
 if found then perform kh_econ.change_balance(u,'welcome',200,0,'welcome'); end if;
 result:='{"ok":true}';
 else
 select * into w from kh_econ.wallet where uid=u for update;
 if not found then raise exception 'NO_WALLET'; end if;
 if op in ('daily','tutorial','cpu100') then
 amount:=case op when 'daily' then 20 when 'tutorial' then 50 else 200 end;
 if op='cpu100' and coalesce((payload->>'server_verified_count')::int,0)<100 then raise exception 'CPU_NOT_VERIFIED'; end if;
 perform kh_econ.change_balance(u,ek,amount,0,op); result:=jsonb_build_object('coins',amount);
 elsif op='buy' then
 select * into item from kh_econ.catalog where sku=payload->>'sku';
 if not found then raise exception 'BAD_SKU'; end if;
 qty:=(payload->>'qty')::int;
 if qty is null or qty not in(1,5,10,25) or (item.kind='permanent' and qty<>1) then raise exception 'BAD_QTY'; end if;
 select coalesce((select i.qty from kh_econ.inventory i where i.uid=u and i.sku=item.sku),0) into oldqty;
 if item.kind='permanent' and oldqty>0 then raise exception 'ALREADY_OWNED'; end if;
 factor:=case qty when 1 then 100 when 5 then 95 when 10 then 90 else 85 end;
 cost:=ceil(item.price::numeric*qty*factor*(case when w.membership='monthly' and w.membership_until>now() then 85 else 100 end)/10000);
 paid:=least(w.purchased,cost);
 perform kh_econ.change_balance(u,ek,-(cost-paid),-paid,'shop:'||item.sku);
 insert into kh_econ.inventory values(u,item.sku,qty) on conflict(uid,sku) do update set qty=kh_econ.inventory.qty+excluded.qty;
 result:=jsonb_build_object('cost',cost,'sku',item.sku,'qty',oldqty+qty);
 elsif op='consume' then
 select * into item from kh_econ.catalog where sku=payload->>'sku' and kind='use';
 if not found then raise exception 'NOT_CONSUMABLE'; end if;
 update kh_econ.inventory set qty=kh_econ.inventory.qty-1 where uid=u and sku=item.sku and kh_econ.inventory.qty>0 returning kh_econ.inventory.qty into oldqty;
 if not found then raise exception 'NO_STOCK'; end if;
 result:=jsonb_build_object('sku',item.sku,'remaining',oldqty);
 else raise exception 'BAD_OP'; end if;
 end if;
 update kh_econ.operation set response=result where id=ek; return result;
end $function$;
revoke execute on function public.kh_econ_core(op text, u uuid, k text, payload jsonb) from public, anon, authenticated;
grant execute on function public.kh_econ_core(op text, u uuid, k text, payload jsonb) to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_flush_free()
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE r kh_econ.pending_free%rowtype; p uuid; n int:=0;
BEGIN
 FOR r IN SELECT * FROM kh_econ.pending_free WHERE done_at IS NULL
  ORDER BY attempts,enqueued_at LIMIT 25 FOR UPDATE SKIP LOCKED LOOP
  BEGIN
   FOREACH p IN ARRAY r.participants LOOP PERFORM public.kh_econ_core('init',p,'init','{}'::jsonb); END LOOP;
   PERFORM public.kh_econ_match('free',r.match_id,r.participants,0,r.winner,'{}'::uuid[],false);
   UPDATE kh_econ.pending_free SET done_at=now(),last_error=NULL WHERE match_id=r.match_id;
   n:=n+1;
  EXCEPTION WHEN OTHERS THEN
   UPDATE kh_econ.pending_free SET attempts=attempts+1,last_error=left(SQLSTATE,5) WHERE match_id=r.match_id;
  END;
 END LOOP;
 RETURN n;
END $function$;
revoke execute on function public.kh_econ_flush_free() from public, anon, authenticated;
grant execute on function public.kh_econ_flush_free() to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_health()
 RETURNS jsonb
 LANGUAGE sql
 SET search_path TO ''
AS $function$
 SELECT jsonb_build_object('version',153,'fxCatalogVersion',2,'products',
  (SELECT count(*) FROM kh_econ.catalog WHERE kind='use'),'pendingFree',
  (SELECT count(*) FROM kh_econ.pending_free WHERE done_at IS NULL))
 WHERE EXISTS(SELECT 1 FROM kh_econ.release_v153 WHERE version=153);
$function$;
revoke execute on function public.kh_econ_health() from public, anon, authenticated;
grant execute on function public.kh_econ_health() to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_match(op text, m text, participants uuid[], stake integer DEFAULT 0, winner uuid DEFAULT NULL::uuid, forfeits uuid[] DEFAULT '{}'::uuid[], voided boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare e text; req jsonb; old kh_econ.operation%rowtype; u uuid; w kh_econ.wallet%rowtype; n int; d date; cnt int; amt int; xp_gain int; win_rank int; needed_played int; needed_wins int; fee int:=0; payout int:=0; a jsonb:='{}'; final_status text; matchrow kh_econ.royal_match%rowtype; ids uuid[];
begin
 if m is null or length(m) not between 1 and 240 or op not in ('free','reserve','settle') then raise exception 'BAD_MATCH'; end if;
 if op='settle' then
   select * into matchrow from kh_econ.royal_match where match_id=m for update;
   if not found then raise exception 'NO_MATCH'; end if;
   select array_agg(uid order by uid) into ids from kh_econ.royal_seat where match_id=m;
   if participants is not null and (select array_agg(x order by x) from unnest(participants) x) is distinct from ids then raise exception 'BAD_PLAYERS'; end if;
   stake:=matchrow.stake;
 else
   select array_agg(x order by x) into ids from unnest(participants) x;
 end if;
 n:=cardinality(ids);
 if n is null or n not between 2 and 4 or array_position(ids,null) is not null or n<>(select count(distinct x) from unnest(ids) x) then raise exception 'BAD_PLAYERS'; end if;
 forfeits:=coalesce((select array_agg(x order by x) from unnest(forfeits) x),'{}'::uuid[]);
 if array_position(forfeits,null) is not null or cardinality(forfeits)<>(select count(distinct x) from unnest(forfeits) x) or not (forfeits<@ids) or cardinality(forfeits)>=n or (winner is not null and (not (winner=any(ids)) or winner=any(forfeits))) then raise exception 'BAD_RESULT'; end if;
 if op='reserve' and (winner is not null or voided or cardinality(forfeits)>0) then raise exception 'BAD_RESERVE'; end if;
 if op='free' and (voided or stake<>0 or (winner is null and cardinality(forfeits)>0)) then raise exception 'BAD_FREE'; end if;
 if op='settle' and (voided and winner is not null or cardinality(forfeits)>0) then raise exception 'BAD_SETTLE'; end if;
 e:='match:'||op||':'||m;req:=jsonb_build_object('participants',ids,'stake',stake,'winner',winner,'forfeits',forfeits,'voided',voided);
 insert into kh_econ.operation(id,request) values(e,req) on conflict do nothing;
 select * into old from kh_econ.operation where id=e for update;
 if old.request<>req then raise exception 'EVENT_CONFLICT'; end if;
 if old.response is not null then return old.response; end if;
 perform uid from kh_econ.wallet where uid=any(ids) order by uid for update;
 if (select count(*) from kh_econ.wallet where uid=any(ids))<>n then raise exception 'NO_WALLET'; end if;
 if op='free' then
   insert into kh_econ.match_claim values(m,'free',now());
   d:=(now() at time zone 'Africa/Cairo')::date;
   foreach u in array ids loop
     if u=any(forfeits) then a:=a||jsonb_build_object(u::text,0);continue;end if;
     select coalesce((select rewarded from kh_econ.daily where uid=u and day=d),0) into cnt;
     amt:=case when cnt>=8 then 0 when winner is null then 25 when winner=u then 40 else 15 end;
     if amt>0 then
       perform kh_econ.change_balance(u,e,amt,0,case when winner is null then 'free_tie' when winner=u then 'free_win' else 'free_loss' end);
       insert into kh_econ.daily values(u,d,1) on conflict(uid,day) do update set rewarded=kh_econ.daily.rewarded+1;
     end if;
     update kh_econ.wallet set xp=xp+10,rank_points=rank_points+case when winner=u then 4 else 1 end,online_played=online_played+1,online_wins=online_wins+case when winner=u then 1 else 0 end where uid=u;
     a:=a||jsonb_build_object(u::text,amt);
   end loop;
 else
   if stake is null or stake not in (50,200,500,1000) then raise exception 'BAD_STAKE';end if;
   needed_played:=case stake when 50 then 3 else 0 end;
   needed_wins:=case stake when 50 then 0 when 200 then 10 when 500 then 30 else 100 end;
   xp_gain:=case stake when 50 then 15 when 200 then 20 when 500 then 25 else 35 end;
   win_rank:=case stake when 50 then 6 when 200 then 9 when 500 then 12 else 16 end;
   if op='reserve' then
     insert into kh_econ.match_claim values(m,'royal',now());
     insert into kh_econ.royal_match values(m,stake,'reserved',now());
     foreach u in array ids loop
       select * into w from kh_econ.wallet where uid=u;
       if w.online_played<needed_played or w.online_wins<needed_wins then raise exception 'TIER_LOCKED';end if;
       perform kh_econ.change_balance(u,e,-stake,0,'royal_entry');
       insert into kh_econ.royal_seat values(m,u,true);
     end loop;
     a:=jsonb_build_object('status','reserved','pot',n*stake,'stake',stake);
   else
     if matchrow.status<>'reserved' then raise exception 'NOT_RESERVED';end if;
     foreach u in array ids loop
       if winner is null then perform kh_econ.change_balance(u,e,stake,0,'royal_refund');
       elsif u=winner then fee:=((n-1)*stake)/10;payout:=n*stake-fee;perform kh_econ.change_balance(u,e,payout,0,'royal_win');end if;
       if not voided then update kh_econ.wallet set xp=xp+xp_gain,rank_points=rank_points+case when winner=u then win_rank else 1 end,online_played=online_played+1,online_wins=online_wins+case when winner=u then 1 else 0 end where uid=u;end if;
     end loop;
     final_status:=case when voided then 'void' when winner is null then 'tie' else 'settled' end;
     update kh_econ.royal_match set status=final_status where match_id=m;
     update kh_econ.royal_seat set active=false where match_id=m;
     a:=jsonb_build_object('status',final_status,'fee',fee,'payout',payout,'refunded',winner is null);
   end if;
 end if;
 update kh_econ.operation set response=a where id=e;return a;
end $function$;
revoke execute on function public.kh_econ_match(op text, m text, participants uuid[], stake integer, winner uuid, forfeits uuid[], voided boolean) from public, anon, authenticated;
grant execute on function public.kh_econ_match(op text, m text, participants uuid[], stake integer, winner uuid, forfeits uuid[], voided boolean) to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_mission(u uuid, mission_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare d date:=(now() at time zone 'Africa/Cairo')::date; first_day date; target int; prize int; actual int; ek text; old kh_econ.operation%rowtype; result jsonb;
begin
 first_day:=d;
 case mission_key when 'daily_play3' then target:=3;prize:=30;
 when 'daily_win2' then target:=2;prize:=45;
 when 'weekly_play20' then target:=20;prize:=150;first_day:=date_trunc('week',d::timestamp)::date;
 else raise exception 'BAD_MISSION';end case;
 ek:='mission:'||u::text||':'||mission_key||':'||first_day::text;
 insert into kh_econ.operation(id,request) values(ek,jsonb_build_object('mission',mission_key)) on conflict do nothing;
 select * into old from kh_econ.operation where id=ek for update;
 if old.response is not null then return old.response;end if;
 perform uid from kh_econ.wallet where uid=u for update;
 if not found then raise exception 'NO_WALLET';end if;
 select count(*) into actual from kh_econ.activity where uid=u and day between first_day and d and (mission_key<>'daily_win2' or won);
 if actual<target then raise exception 'MISSION_INCOMPLETE';end if;
 perform kh_econ.change_balance(u,ek,prize,0,'mission:'||mission_key);
 result:=jsonb_build_object('coins',prize);
 update kh_econ.operation set response=result where id=ek;
 return result;
end $function$;
revoke execute on function public.kh_econ_mission(u uuid, mission_key text) from public, anon, authenticated;
grant execute on function public.kh_econ_mission(u uuid, mission_key text) to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_missions(u uuid)
 RETURNS jsonb
 LANGUAGE sql
 SET search_path TO ''
AS $function$
 WITH today AS (SELECT (now() at time zone 'Africa/Cairo')::date AS d),
 tasks AS (
  SELECT 'daily_play3'::text AS key,3 AS target,30 AS prize,d AS start_day,d AS end_day,false AS wins FROM today
  UNION ALL SELECT 'daily_win2',2,45,d,d,true FROM today
  UNION ALL SELECT 'weekly_play20',20,150,date_trunc('week',d::timestamp)::date,d,false FROM today
 )
 SELECT coalesce(jsonb_object_agg(t.key,jsonb_build_object(
   'progress',least(t.target,(SELECT count(*) FROM kh_econ.activity a WHERE a.uid=u AND a.day BETWEEN t.start_day AND t.end_day AND (NOT t.wins OR a.won))),
   'target',t.target,'prize',t.prize,
   'claimed',EXISTS(SELECT 1 FROM kh_econ.operation o WHERE o.id='mission:'||u::text||':'||t.key||':'||t.start_day::text AND o.response IS NOT NULL)
  )), '{}'::jsonb) FROM tasks t;
$function$;
revoke execute on function public.kh_econ_missions(u uuid) from public, anon, authenticated;
grant execute on function public.kh_econ_missions(u uuid) to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_online_fx(op text, u uuid, k text, product text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE r kh_econ.fx_receipt%rowtype;
BEGIN
 IF k IS NULL OR length(k) NOT BETWEEN 1 AND 225 OR k NOT LIKE 'fx:%' OR op NOT IN ('consume','deliver','refund') THEN
  RAISE EXCEPTION 'BAD_EVENT';
 END IF;
 IF op='consume' THEN
  PERFORM public.kh_econ_core('init',u,'init','{}'::jsonb);
  INSERT INTO kh_econ.fx_receipt(uid,event_key,sku,status) VALUES(u,k,product,'pending')
     ON CONFLICT(uid,event_key) DO NOTHING;
  SELECT * INTO r FROM kh_econ.fx_receipt f WHERE f.uid=u AND f.event_key=k FOR UPDATE;
  IF r.sku IS DISTINCT FROM product THEN RAISE EXCEPTION 'EVENT_CONFLICT'; END IF;
  IF r.status='pending' THEN
    PERFORM public.kh_econ_core('consume',u,k,jsonb_build_object('sku',product));
  END IF;
  RETURN jsonb_build_object('status',r.status);
 END IF;
 SELECT * INTO r FROM kh_econ.fx_receipt f WHERE f.uid=u AND f.event_key=k FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
 IF r.sku IS DISTINCT FROM product THEN RAISE EXCEPTION 'EVENT_CONFLICT'; END IF;
 IF r.status='pending' THEN
  IF op='deliver' THEN
   UPDATE kh_econ.fx_receipt f SET status='delivered' WHERE f.uid=u AND f.event_key=k;
   r.status:='delivered';
  ELSE
   UPDATE kh_econ.fx_receipt f SET status='refunded' WHERE f.uid=u AND f.event_key=k;
   INSERT INTO kh_econ.inventory(uid,sku,qty) VALUES(u,product,1)
   ON CONFLICT(uid,sku) DO UPDATE SET qty=kh_econ.inventory.qty+1;
   r.status:='refunded';
  END IF;
 END IF;
 RETURN jsonb_build_object('status',r.status);
END $function$;
revoke execute on function public.kh_econ_online_fx(op text, u uuid, k text, product text) from public, anon, authenticated;
grant execute on function public.kh_econ_online_fx(op text, u uuid, k text, product text) to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_queue_free(m text, players uuid[], winner uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE ids uuid[]; existing kh_econ.pending_free%rowtype;
BEGIN
 SELECT array_agg(x ORDER BY x) INTO ids FROM unnest(players) x;
 IF m IS NULL OR length(m) NOT BETWEEN 1 AND 100 OR cardinality(ids) NOT BETWEEN 2 AND 4
    OR ids IS NULL OR array_position(ids,NULL) IS NOT NULL OR cardinality(ids)<>(SELECT count(DISTINCT x) FROM unnest(ids) x)
    OR (winner IS NOT NULL AND NOT winner=ANY(ids)) THEN RAISE EXCEPTION 'BAD_MATCH'; END IF;
 INSERT INTO kh_econ.pending_free(match_id,participants,winner) VALUES(m,ids,winner)
  ON CONFLICT(match_id) DO NOTHING;
 SELECT * INTO existing FROM kh_econ.pending_free WHERE match_id=m FOR UPDATE;
 IF existing.participants IS DISTINCT FROM ids OR existing.winner IS DISTINCT FROM winner THEN RAISE EXCEPTION 'EVENT_CONFLICT'; END IF;
 RETURN jsonb_build_object('queued',true,'settled',existing.done_at IS NOT NULL);
END $function$;
revoke execute on function public.kh_econ_queue_free(m text, players uuid[], winner uuid) from public, anon, authenticated;
grant execute on function public.kh_econ_queue_free(m text, players uuid[], winner uuid) to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_reconcile_fx()
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE r record; n integer:=0;
BEGIN
 FOR r IN SELECT uid,event_key,sku FROM kh_econ.fx_receipt
   WHERE status='pending' AND created_at < now()-interval '2 minutes'
   ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED LOOP
   PERFORM public.kh_econ_online_fx('refund',r.uid,r.event_key,r.sku);
   n:=n+1;
 END LOOP;
 RETURN n;
END $function$;
revoke execute on function public.kh_econ_reconcile_fx() from public, anon, authenticated;
grant execute on function public.kh_econ_reconcile_fx() to service_role;

CREATE OR REPLACE FUNCTION public.kh_econ_snapshot(u uuid)
 RETURNS jsonb
 LANGUAGE sql
 SET search_path TO ''
AS $function$
 select jsonb_build_object('coins',w.earned+w.purchased,'royalEligible',w.earned,'xp',w.xp,'rank',w.rank_points,'played',w.online_played,'wins',w.online_wins,
 'plan',case when w.membership_until>now() then w.membership end,'planUntil',case when w.membership_until>now() then w.membership_until end,
 'adfree',w.permanent_adfree or coalesce(w.membership_until>now(),false),
 'inventory',coalesce((select jsonb_object_agg(i.sku,i.qty) from kh_econ.inventory i where i.uid=u),'{}'::jsonb),
 'ledger',coalesce((select jsonb_agg(to_jsonb(l) order by l.created_at desc) from (select event_key as event,earned_delta+purchased_delta as delta,reason,created_at from kh_econ.ledger where uid=u order by created_at desc limit 30) l),'[]'::jsonb))
 from kh_econ.wallet w where w.uid=u;
$function$;
revoke execute on function public.kh_econ_snapshot(u uuid) from public, anon, authenticated;
grant execute on function public.kh_econ_snapshot(u uuid) to service_role;

CREATE OR REPLACE FUNCTION public.kh_name_blocked(t text)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
declare
  low  text := lower(coalesce(t, ''));
  norm text;
  sq   text;
  w    text;
  tok  text;
  ar   text[] := array[
    'شرموط','شرميط','قحب','قواد','معرص','عرصا','متناك','منيوك','منايك',
    'كسخت','كسم','طياز','خوال','خولات','نياك','انكح','زبر',
    'ابنالكلب','ابنالقحبه','ابنالشرموطه','ابنالعرص','ابنالخول',
    'ابنالمتناكه','ابنالوسخه','ابنالحرام','ابنالكحبه',
    'يلعن','لعنه','ملعون','كسامك','كسابوك','طيزك','طيزها'];
  lat  text[] := array[
    'fuck','motherfucker','bitch','whore','slut','cunt','dickhead',
    'asshole','bastard','nigger','nigga','faggot','porn','pussy',
    'kosomak','kosom','sharmoota','sharmouta','sharmuta','khawal'];
begin
  if low ~ $re$(https?://|www\.|t\.me|wa\.me|discord\.gg|bit\.ly|tinyurl\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|[a-z0-9-]{2,}\.(com|net|org|io|me|gg|ly|tv|info|xyz|site|online|app|dev|co|eg|club|link|live|top|buzz|pro|fun)(\y|/))$re$ then
    return true;
  end if;

  norm := regexp_replace(low, $re$[ً-ٰٟ]$re$, '', 'g');
  norm := replace(norm, 'ـ', '');
  norm := translate(norm, 'إأآةىؤئ', 'اااهيوي');
  sq   := regexp_replace(norm, $re$[\s.\-_~*•·,،/\\|()\[\]{}<>:;"'!؟?@#^+=]+$re$, '', 'g');
  sq   := regexp_replace(sq, '(.)\1{2,}', '\1', 'g');

  if position('دوتكوم' in sq) > 0 or position('دوتنت' in sq) > 0
     or sq ~ '[a-z0-9-]{2,}(dot|دوت)(com|net|كوم|نت)' then
    return true;
  end if;

  foreach w in array ar loop
    if position(regexp_replace(w, '(.)\1{2,}', '\1', 'g') in sq) > 0 then
      return true;
    end if;
  end loop;

  for tok in select regexp_split_to_table(norm, '[^a-z0-9]+') loop
    if tok <> '' and regexp_replace(tok, '(.)\1{2,}', '\1', 'g') = any (lat) then
      return true;
    end if;
  end loop;
  if sq = any (lat) then
    return true;
  end if;

  return false;
end;
$function$;
revoke execute on function public.kh_name_blocked(t text) from public, anon, authenticated;
grant execute on function public.kh_name_blocked(t text) to service_role;

CREATE OR REPLACE FUNCTION public.kh_profiles_name_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  -- username: a link / clear profanity is rejected (the app shows its own message first)
  if (tg_op = 'INSERT' or new.username is distinct from old.username)
     and new.username is not null
     and public.kh_name_blocked(new.username) then
    raise exception 'username_not_allowed' using errcode = '23514';
  end if;

  -- display name: sanitised, never rejected (fallback 'لاعب')
  if new.display_name is not null then
    new.display_name := public.kh_clean_name(new.display_name);
  end if;

  -- the same name rides in settings.name
  if jsonb_typeof(new.settings -> 'name') = 'string' then
    new.settings := jsonb_set(new.settings, '{name}', to_jsonb(public.kh_clean_name(new.settings ->> 'name')));
  end if;

  return new;
end;
$function$;
revoke execute on function public.kh_profiles_name_guard() from public, anon, authenticated;
grant execute on function public.kh_profiles_name_guard() to service_role;

CREATE OR REPLACE FUNCTION public.record_match(p_match_key text, p_user_id uuid, p_result text, p_players jsonb, p_my_score integer, p_winner_name text, p_mode text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$ begin if p_result not in ('win','loss','tie') then raise exception 'invalid result %', p_result; end if; insert into public.ranked_applied (match_key, user_id, result) values (p_match_key, p_user_id, p_result) on conflict (match_key, user_id) do nothing; if not found then return 'duplicate'; end if; insert into public.matches (user_id, players, my_score, winner_name, result, mode, match_key) values (p_user_id, p_players, p_my_score, p_winner_name, p_result, p_mode, p_match_key); insert into public.ranked_stats (user_id, played, wins, losses, ties, updated_at) values (p_user_id, 1, case when p_result = 'win' then 1 else 0 end, case when p_result = 'loss' then 1 else 0 end, case when p_result = 'tie' then 1 else 0 end, now()) on conflict (user_id) do update set played = public.ranked_stats.played + 1, wins = public.ranked_stats.wins + excluded.wins, losses = public.ranked_stats.losses + excluded.losses, ties = public.ranked_stats.ties + excluded.ties, updated_at = now(); return 'recorded'; end; $function$;
revoke execute on function public.record_match(p_match_key text, p_user_id uuid, p_result text, p_players jsonb, p_my_score integer, p_winner_name text, p_mode text) from public, anon, authenticated;
grant execute on function public.record_match(p_match_key text, p_user_id uuid, p_result text, p_players jsonb, p_my_score integer, p_winner_name text, p_mode text) to service_role;

CREATE TRIGGER kh_econ_activity AFTER UPDATE OF online_played ON kh_econ.wallet FOR EACH ROW EXECUTE FUNCTION kh_econ.capture_activity();
CREATE TRIGGER kh_profiles_name_guard BEFORE INSERT OR UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION kh_profiles_name_guard();

alter table kh_econ.activity enable row level security;
alter table kh_econ.catalog enable row level security;
alter table kh_econ.daily enable row level security;
alter table kh_econ.entrant enable row level security;
alter table kh_econ.fx_receipt enable row level security;
alter table kh_econ.inventory enable row level security;
alter table kh_econ.ledger enable row level security;
alter table kh_econ.match_claim enable row level security;
alter table kh_econ.operation enable row level security;
alter table kh_econ.payment enable row level security;
alter table kh_econ.pending_free enable row level security;
alter table kh_econ.release_v153 enable row level security;
alter table kh_econ.royal_match enable row level security;
alter table kh_econ.royal_seat enable row level security;
alter table kh_econ.tournament enable row level security;
alter table kh_econ.wallet enable row level security;
alter table public.friendships enable row level security;
alter table public.matches enable row level security;
alter table public.pending_records enable row level security;
alter table public.profiles enable row level security;
alter table public.ranked_applied enable row level security;
alter table public.ranked_stats enable row level security;
create policy "friends delete" on public.friendships for delete to authenticated using (((requester = auth.uid()) OR (addressee = auth.uid())));
create policy "friends insert" on public.friendships for insert to authenticated with check ((requester = auth.uid()));
create policy "friends read" on public.friendships for select to authenticated using (((requester = auth.uid()) OR (addressee = auth.uid())));
create policy "friends update" on public.friendships for update to authenticated using (((addressee = auth.uid()) OR (requester = auth.uid())));
create policy "matches read own" on public.matches for select to authenticated using ((user_id = auth.uid()));
create policy "players insert own computer matches only" on public.matches for insert to authenticated with check (((auth.uid() = user_id) AND (mode = 'computer'::text)));
create policy "profiles insert own" on public.profiles for insert to authenticated with check ((id = auth.uid()));
create policy "profiles read" on public.profiles for select to authenticated using (true);
create policy "profiles update own" on public.profiles for update to authenticated using ((id = auth.uid()));
create policy "ranked stats are public" on public.ranked_stats for select to anon, authenticated using (true);

grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.activity to postgres;
grant INSERT, SELECT on kh_econ.activity to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.catalog to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.catalog to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.daily to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.daily to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.entrant to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.entrant to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.fx_receipt to postgres;
grant INSERT, SELECT, UPDATE on kh_econ.fx_receipt to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.inventory to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.inventory to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.ledger to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.ledger to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.match_claim to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.match_claim to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.operation to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.operation to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.payment to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.payment to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.pending_free to postgres;
grant INSERT, SELECT, UPDATE on kh_econ.pending_free to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.release_v153 to postgres;
grant SELECT on kh_econ.release_v153 to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.royal_match to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.royal_match to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.royal_seat to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.royal_seat to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.tournament to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.tournament to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on kh_econ.wallet to postgres;
grant DELETE, INSERT, SELECT, UPDATE on kh_econ.wallet to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.friendships to anon;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.friendships to authenticated;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.friendships to postgres;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.friendships to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.matches to anon;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.matches to authenticated;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.matches to postgres;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.matches to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.pending_records to anon;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.pending_records to authenticated;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.pending_records to postgres;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.pending_records to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.profiles to anon;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.profiles to authenticated;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.profiles to postgres;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.profiles to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.ranked_applied to anon;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.ranked_applied to authenticated;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.ranked_applied to postgres;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.ranked_applied to service_role;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.ranked_stats to anon;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.ranked_stats to authenticated;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.ranked_stats to postgres;
grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.ranked_stats to service_role;

commit;
