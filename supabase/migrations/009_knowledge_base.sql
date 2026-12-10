-- 009_knowledge_base.sql
-- Per-tenant knowledge base of past failures and reviewer feedback (schema only).
-- Additive and idempotent; all writes are service-role only (clients get SELECT only via RLS).
--
-- Dependencies:
--   - 001_initial_schema.sql (public.repositories, public.users, public.pull_requests,
--     public.analyses, public.user_owns_repository, public.set_updated_at)
--   - 003 (public.analysis_findings)
--
-- Ordering:
--   Meant to be applied after 007_tenant_isolation_rls.sql (the same SQL as the
--   untracked 007_leak_fix.sql) so the whole schema ends with consistent client write
--   lockdown, although this file also revokes writes on its own tables so it is safe
--   on its own.

-- ---------------------------------------------------------------------------
-- Failure patterns (normalized recurring failure patterns per repository)
-- ---------------------------------------------------------------------------
create table if not exists public.kb_failure_patterns (
  id uuid primary key default gen_random_uuid(),
  repository_id uuid not null references public.repositories (id) on delete cascade,
  -- stable normalized signature computed by the app (e.g., hash of path_glob + file_category + finding_category)
  pattern_key text not null,
  -- path glob such as src/app/api/**, **/migrations/*.sql, *.env*
  path_glob text not null
    check (char_length(path_glob) between 1 and 500),
  -- same vocabulary as analysis_changed_files.category
  file_category text not null default 'unknown',
  -- same vocabulary as analysis_findings.category
  finding_category text not null,
  -- free text such as auth, tenant isolation, data migration, public api
  risk_area text,
  -- short description of what typically goes wrong
  failure_mode text not null
    check (char_length(failure_mode) between 1 and 1000),
  typical_severity text
    check (typical_severity is null or typical_severity in ('info', 'low', 'medium', 'high', 'critical')),
  status text not null default 'active'
    check (status in ('active', 'suppressed', 'archived')),
  occurrence_count integer not null default 1
    check (occurrence_count >= 0),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  -- first analysis that produced this pattern
  source_analysis_id uuid references public.analyses (id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint kb_failure_patterns_repo_key_uniq unique (repository_id, pattern_key),
  -- target for the composite foreign key from outcomes, preventing cross-tenant pattern links
  constraint kb_failure_patterns_repo_id_uniq unique (repository_id, id)
);

comment on table public.kb_failure_patterns is
  'Per-repository normalized failure patterns learned from historical PR analyses and reviewer feedback.';

create index if not exists kb_failure_patterns_repo_status_idx
  on public.kb_failure_patterns (repository_id, status);
create index if not exists kb_failure_patterns_repo_finding_category_idx
  on public.kb_failure_patterns (repository_id, finding_category);
create index if not exists kb_failure_patterns_repo_last_seen_idx
  on public.kb_failure_patterns (repository_id, last_seen_at desc);

-- ---------------------------------------------------------------------------
-- Finding outcomes (reviewer labels: confirmed issue, false positive, overridden, accepted)
-- ---------------------------------------------------------------------------
create table if not exists public.kb_finding_outcomes (
  id uuid primary key default gen_random_uuid(),
  repository_id uuid not null references public.repositories (id) on delete cascade,
  analysis_id uuid references public.analyses (id) on delete set null,
  -- null means an analysis-level outcome such as a human override of the whole decision
  finding_id uuid references public.analysis_findings (id) on delete set null,
  pull_request_id uuid references public.pull_requests (id) on delete set null,
  -- nullable link to the normalized failure pattern
  pattern_id uuid,
  outcome text not null
    check (outcome in ('confirmed_issue', 'false_positive', 'overridden', 'accepted')),
  source text not null default 'reviewer_label'
    check (source in ('reviewer_label', 'human_override', 'merge_outcome', 'system')),
  -- mirrors the existing /api/analysis/[id]/override route
  override_action text
    check (override_action is null or override_action in ('approve', 'keep_blocked')),
  -- same values as analyses.final_decision at the time
  original_decision text
    check (original_decision is null or original_decision in (
      'LOW', 'REVIEW_RECOMMENDED', 'REVIEW_REQUIRED', 'BLOCKED'
    )),
  reason text
    check (reason is null or char_length(reason) <= 1000),
  reviewer_user_id uuid references public.users (id) on delete set null,
  -- snapshots so the knowledge survives re-analysis
  finding_category text,
  finding_severity text
    check (finding_severity is null or finding_severity in ('info', 'low', 'medium', 'high', 'critical')),
  finding_title text,
  -- snapshot of the file paths involved
  affected_paths text[] not null default '{}'::text[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- column-list SET NULL (Postgres 15+) so repository_id is never nulled
  constraint kb_finding_outcomes_pattern_fk
    foreign key (repository_id, pattern_id)
    references public.kb_failure_patterns (repository_id, id)
    on delete set null (pattern_id)
);

comment on table public.kb_finding_outcomes is
  'Per-repository reviewer labels and decision outcomes on findings and analyses, retaining snapshots across re-analysis.';

create index if not exists kb_finding_outcomes_repo_outcome_idx
  on public.kb_finding_outcomes (repository_id, outcome);
create index if not exists kb_finding_outcomes_repo_created_at_idx
  on public.kb_finding_outcomes (repository_id, created_at desc);
create index if not exists kb_finding_outcomes_pattern_outcome_idx
  on public.kb_finding_outcomes (pattern_id, outcome)
  where pattern_id is not null;
create index if not exists kb_finding_outcomes_analysis_id_idx
  on public.kb_finding_outcomes (analysis_id)
  where analysis_id is not null;
create index if not exists kb_finding_outcomes_finding_id_idx
  on public.kb_finding_outcomes (finding_id)
  where finding_id is not null;
create index if not exists kb_finding_outcomes_affected_paths_gin_idx
  on public.kb_finding_outcomes using gin (affected_paths);

-- Partial unique indexes so a reviewer has one current label per target
create unique index if not exists kb_finding_outcomes_finding_reviewer_uniq
  on public.kb_finding_outcomes (finding_id, reviewer_user_id)
  where finding_id is not null and reviewer_user_id is not null;
create unique index if not exists kb_finding_outcomes_analysis_reviewer_uniq
  on public.kb_finding_outcomes (analysis_id, reviewer_user_id)
  where finding_id is null and analysis_id is not null and reviewer_user_id is not null;

-- ---------------------------------------------------------------------------
-- Tenant-consistency and updated_at triggers
-- ---------------------------------------------------------------------------
create or replace function public.kb_failure_patterns_validate_scope()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.source_analysis_id is not null
     and (
       tg_op = 'INSERT'
       or new.repository_id is distinct from old.repository_id
       or new.source_analysis_id is distinct from old.source_analysis_id
     ) then
    if not exists (
      select 1
      from public.analyses a
      join public.pull_requests pr on pr.id = a.pull_request_id
      where a.id = new.source_analysis_id
        and pr.repository_id = new.repository_id
    ) then
      raise exception 'kb_scope_mismatch'
        using errcode = '23514',
              detail = 'source_analysis_id does not belong to repository_id';
    end if;
  end if;

  return new;
end;
$$;

create or replace function public.kb_finding_outcomes_validate_scope()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.analysis_id is not null
     and (
       tg_op = 'INSERT'
       or new.repository_id is distinct from old.repository_id
       or new.analysis_id is distinct from old.analysis_id
     ) then
    if not exists (
      select 1
      from public.analyses a
      join public.pull_requests pr on pr.id = a.pull_request_id
      where a.id = new.analysis_id
        and pr.repository_id = new.repository_id
    ) then
      raise exception 'kb_scope_mismatch'
        using errcode = '23514',
              detail = 'analysis_id does not belong to repository_id';
    end if;
  end if;

  if new.pull_request_id is not null
     and (
       tg_op = 'INSERT'
       or new.repository_id is distinct from old.repository_id
       or new.pull_request_id is distinct from old.pull_request_id
     ) then
    if not exists (
      select 1
      from public.pull_requests pr
      where pr.id = new.pull_request_id
        and pr.repository_id = new.repository_id
    ) then
      raise exception 'kb_scope_mismatch'
        using errcode = '23514',
              detail = 'pull_request_id does not belong to repository_id';
    end if;
  end if;

  if new.finding_id is not null
     and (
       tg_op = 'INSERT'
       or new.repository_id is distinct from old.repository_id
       or new.finding_id is distinct from old.finding_id
       or (new.analysis_id is not null and new.analysis_id is distinct from old.analysis_id)
     ) then
    if not exists (
      select 1
      from public.analysis_findings f
      join public.analyses a on a.id = f.analysis_id
      join public.pull_requests pr on pr.id = a.pull_request_id
      where f.id = new.finding_id
        and pr.repository_id = new.repository_id
        and (new.analysis_id is null or f.analysis_id = new.analysis_id)
    ) then
      raise exception 'kb_scope_mismatch'
        using errcode = '23514',
              detail = 'finding_id does not belong to repository_id or analysis_id';
    end if;
  end if;

  return new;
end;
$$;

do $$
begin
  if not exists (
    select 1
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal
      and n.nspname = 'public'
      and c.relname = 'kb_failure_patterns'
      and t.tgname = 'kb_failure_patterns_validate_scope'
  ) then
    create trigger kb_failure_patterns_validate_scope
      before insert or update on public.kb_failure_patterns
      for each row execute function public.kb_failure_patterns_validate_scope();
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal
      and n.nspname = 'public'
      and c.relname = 'kb_finding_outcomes'
      and t.tgname = 'kb_finding_outcomes_validate_scope'
  ) then
    create trigger kb_finding_outcomes_validate_scope
      before insert or update on public.kb_finding_outcomes
      for each row execute function public.kb_finding_outcomes_validate_scope();
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal
      and n.nspname = 'public'
      and c.relname = 'kb_failure_patterns'
      and t.tgname = 'kb_failure_patterns_set_updated_at'
  ) then
    create trigger kb_failure_patterns_set_updated_at
      before update on public.kb_failure_patterns
      for each row execute function public.set_updated_at();
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal
      and n.nspname = 'public'
      and c.relname = 'kb_finding_outcomes'
      and t.tgname = 'kb_finding_outcomes_set_updated_at'
  ) then
    create trigger kb_finding_outcomes_set_updated_at
      before update on public.kb_finding_outcomes
      for each row execute function public.set_updated_at();
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- Helper functions
-- ---------------------------------------------------------------------------

-- Convert a path glob to an anchored POSIX regular expression.
-- Examples:
--   src/**    -> ^src/.*$         (matches src/a/b.ts)
--   *.ts      -> ^[^/]*\.ts$      (matches a.ts, does not match a/b.ts)
--   **/x.sql  -> ^(.*/)?x\.sql$   (matches x.sql and db/x.sql)
create or replace function public.kb_glob_to_regex(p_glob text)
returns text
language sql
immutable
parallel safe
set search_path = public
as $$
  select '^' ||
    replace(
      replace(
        replace(
          replace(
            replace(
              replace(
                regexp_replace(p_glob, '([.+^$(){}|\[\]\\])', '\\\1', 'g'),
                '**/',
                chr(1)
              ),
              '**',
              chr(2)
            ),
            '*',
            '[^/]*'
          ),
          '?',
          '[^/]'
        ),
        chr(1),
        '(.*/)?'
      ),
      chr(2),
      '.*'
    ) || '$';
$$;

comment on function public.kb_glob_to_regex(text) is
  'Converts a file path glob to an anchored POSIX regex. Examples: src/** matches src/a/b.ts; *.ts matches a.ts but not a/b.ts; **/x.sql matches x.sql and db/x.sql.';

create or replace function public.kb_predict_failure_modes(
  p_repository_id uuid,
  p_paths text[],
  p_min_occurrences integer default 1,
  p_limit integer default 50
)
returns table (
  pattern_id uuid,
  path_glob text,
  matched_paths text[],
  finding_category text,
  file_category text,
  risk_area text,
  failure_mode text,
  typical_severity text,
  occurrence_count integer,
  confirmed_count bigint,
  false_positive_count bigint,
  overridden_count bigint,
  accepted_count bigint,
  confirmation_rate numeric,
  likelihood_score numeric
)
language sql
stable
security invoker
set search_path = public
as $$
  with matched as (
    select
      p.id as pattern_id,
      p.path_glob,
      array_agg(distinct t.path order by t.path) as matched_paths,
      p.finding_category,
      p.file_category,
      p.risk_area,
      p.failure_mode,
      p.typical_severity,
      p.occurrence_count
    from public.kb_failure_patterns p
    cross join lateral unnest(p_paths) as t(path)
    where p.repository_id = p_repository_id
      and p.status = 'active'
      and p.occurrence_count >= p_min_occurrences
      and t.path ~ public.kb_glob_to_regex(p.path_glob)
    group by p.id
  ),
  counts as (
    select
      o.pattern_id,
      count(*) filter (where o.outcome = 'confirmed_issue') as confirmed_count,
      count(*) filter (where o.outcome = 'false_positive') as false_positive_count,
      count(*) filter (where o.outcome = 'overridden') as overridden_count,
      count(*) filter (where o.outcome = 'accepted') as accepted_count
    from public.kb_finding_outcomes o
    where o.repository_id = p_repository_id
      and o.pattern_id in (select m.pattern_id from matched m)
    group by o.pattern_id
  )
  select
    m.pattern_id,
    m.path_glob,
    m.matched_paths,
    m.finding_category,
    m.file_category,
    m.risk_area,
    m.failure_mode,
    m.typical_severity,
    m.occurrence_count,
    coalesce(c.confirmed_count, 0::bigint) as confirmed_count,
    coalesce(c.false_positive_count, 0::bigint) as false_positive_count,
    coalesce(c.overridden_count, 0::bigint) as overridden_count,
    coalesce(c.accepted_count, 0::bigint) as accepted_count,
    round(
      coalesce(c.confirmed_count, 0::bigint)::numeric
        / nullif(coalesce(c.confirmed_count, 0::bigint) + coalesce(c.false_positive_count, 0::bigint), 0),
      3
    ) as confirmation_rate,
    round(
      (coalesce(c.confirmed_count, 0::bigint) + 1)::numeric
        / (coalesce(c.confirmed_count, 0::bigint) + coalesce(c.false_positive_count, 0::bigint) + 2),
      3
    ) as likelihood_score
  from matched m
  left join counts c on c.pattern_id = m.pattern_id
  order by likelihood_score desc, m.occurrence_count desc
  limit p_limit;
$$;

comment on function public.kb_predict_failure_modes(uuid, text[], integer, integer) is
  'Returns active failure patterns for a repository whose path_glob matches the given paths, ranked by Laplace-smoothed confirmation likelihood and occurrence count. Runs as SECURITY INVOKER so RLS applies to authenticated callers.';

-- ---------------------------------------------------------------------------
-- Row Level Security and privileges (service-role write only, matching 007)
-- ---------------------------------------------------------------------------
alter table public.kb_failure_patterns enable row level security;
alter table public.kb_finding_outcomes enable row level security;

-- Authenticated users may read rows only for repositories they own; no client write policies.
do $$
begin
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'kb_failure_patterns'
      and policyname = 'kb_failure_patterns_select_own'
  ) then
    create policy "kb_failure_patterns_select_own"
      on public.kb_failure_patterns for select
      using (public.user_owns_repository(repository_id));
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'kb_finding_outcomes'
      and policyname = 'kb_finding_outcomes_select_own'
  ) then
    create policy "kb_finding_outcomes_select_own"
      on public.kb_finding_outcomes for select
      using (public.user_owns_repository(repository_id));
  end if;
end
$$;

-- Revoke table-level privileges from public API roles (defense in depth)
revoke all on table public.kb_failure_patterns, public.kb_finding_outcomes from anon;
revoke insert, update, delete, truncate, references, trigger on table public.kb_failure_patterns, public.kb_finding_outcomes from authenticated;
grant select on table public.kb_failure_patterns, public.kb_finding_outcomes to authenticated;
grant all on table public.kb_failure_patterns, public.kb_finding_outcomes to service_role;

-- Function execution privileges
revoke all on function public.kb_glob_to_regex(text) from public, anon;
grant execute on function public.kb_glob_to_regex(text) to authenticated, service_role;

revoke all on function public.kb_predict_failure_modes(uuid, text[], integer, integer) from public, anon;
grant execute on function public.kb_predict_failure_modes(uuid, text[], integer, integer) to authenticated, service_role;

-- Trigger functions are internal; disallow direct calls from client roles
revoke all on function public.kb_failure_patterns_validate_scope() from public, anon, authenticated;
revoke all on function public.kb_finding_outcomes_validate_scope() from public, anon, authenticated;
