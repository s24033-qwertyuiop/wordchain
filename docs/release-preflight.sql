-- WORD CHAIN release candidate: read-only Supabase preflight
-- Run this in Supabase SQL Editor and share the result tables.
-- This script is READ ONLY. It does not change schema, data, grants, or policies.

-- 1) Confirm all browser-called RPCs exist with expected argument names.
select
  p.proname as function_name,
  pg_get_function_identity_arguments(p.oid) as arguments,
  pg_get_function_result(p.oid) as returns,
  p.prosecdef as security_definer,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_can_execute,
  has_function_privilege('anon', p.oid, 'EXECUTE') as anon_can_execute
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in (
    'wc2_create', 'wc2_get', 'wc2_join', 'wc2_start',
    'wc2_timeout', 'wc2_word', 'wc2_chat_send', 'wc2_reaction_send',
    'wc_finalize_match', 'wc_timeout', 'wc_word'
  )
order by p.proname, arguments;

-- 2) Inspect the actual server-side timeout/finalization code.
-- Confirm wc_timeout checks matchDeadline for SCORE mode and calls
-- wc_finalize_match when a match finishes.
select
  p.proname as function_name,
  pg_get_functiondef(p.oid) as definition
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('wc_timeout', 'wc_finalize_match')
order by p.proname;

-- 3) Confirm RLS and grants on profile/history/chat/reaction tables.
select
  c.relname as table_name,
  c.relrowsecurity as rls_enabled,
  c.relforcerowsecurity as force_rls,
  has_table_privilege('authenticated', c.oid, 'SELECT') as authenticated_can_select,
  has_table_privilege('authenticated', c.oid, 'INSERT') as authenticated_can_insert,
  has_table_privilege('anon', c.oid, 'SELECT') as anon_can_select,
  has_table_privilege('anon', c.oid, 'INSERT') as anon_can_insert
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relkind = 'r'
  and c.relname in (
    'wc_profiles', 'wc_match_history', 'wc_rankings',
    'wc_seasons', 'chat_messages', 'reactions', 'wc_room_members'
  )
order by c.relname;

-- 4) Show policies protecting user-specific and room-specific records.
select
  schemaname, tablename, policyname, roles, cmd, qual, with_check
from pg_policies
where schemaname = 'public'
  and tablename in (
    'wc_profiles', 'wc_match_history', 'wc_rankings',
    'wc_seasons', 'chat_messages', 'reactions', 'wc_room_members'
  )
order by tablename, policyname;

-- 5) Confirm the profile/history columns used by the current frontend.
select table_name, ordinal_position, column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'public'
  and table_name in ('wc_profiles', 'wc_match_history')
order by table_name, ordinal_position;
