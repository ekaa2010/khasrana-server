-- Clean-room platform stubs (what Supabase provides and the baseline assumes). Local PG only.
do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$;
create schema if not exists auth; create schema if not exists storage; create schema if not exists supabase_migrations; create schema if not exists realtime;
create table if not exists auth.users(id uuid primary key);
create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
create table if not exists storage.buckets(id text primary key, public boolean default false, file_size_limit bigint, allowed_mime_types text[]);
create table if not exists supabase_migrations.schema_migrations(version text primary key);
grant usage on schema public to anon,authenticated,service_role;
-- Emulate Supabase platform default privileges for objects created by role postgres (observed on production 2026-12-11):
alter default privileges for role postgres in schema public grant all on tables to postgres, anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to postgres, anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to postgres, anon, authenticated, service_role;
