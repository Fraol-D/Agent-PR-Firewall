-- 007_tenant_isolation_rls.sql
-- Hardens tenant isolation by removing direct client write access (INSERT, UPDATE, DELETE)
-- through Supabase's public API (anon/authenticated roles).
-- All mutations are service-role only (bypassing RLS from trusted server routes/webhooks).
-- Existing *_select_own policies are preserved so authenticated users can still read their own rows.

-- Users
drop policy if exists "users_insert_own" on public.users;
drop policy if exists "users_update_own" on public.users;

-- Installations
drop policy if exists "installations_insert_own" on public.github_installations;
drop policy if exists "installations_update_own" on public.github_installations;

-- Repositories
drop policy if exists "repositories_insert_own" on public.repositories;
drop policy if exists "repositories_update_own" on public.repositories;
drop policy if exists "repositories_delete_own" on public.repositories;

-- Pull requests
drop policy if exists "pull_requests_insert_own" on public.pull_requests;
drop policy if exists "pull_requests_update_own" on public.pull_requests;

-- Tasks
drop policy if exists "tasks_insert_own" on public.tasks;

-- Analyses
drop policy if exists "analyses_insert_own" on public.analyses;
drop policy if exists "analyses_update_own" on public.analyses;

-- Policy configurations
drop policy if exists "policy_configurations_insert_own" on public.policy_configurations;
drop policy if exists "policy_configurations_update_own" on public.policy_configurations;

-- Revoke table-level write privileges from public API roles (defense in depth)
revoke insert, update, delete on table public.users, public.github_installations, public.repositories, public.pull_requests, public.tasks, public.analyses, public.risk_factors, public.affected_areas, public.analysis_events, public.policy_configurations, public.analysis_changed_files, public.analysis_findings from anon, authenticated;
