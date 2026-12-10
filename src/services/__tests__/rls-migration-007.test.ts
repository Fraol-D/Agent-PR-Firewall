import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const MIGRATION_URL = new URL(
  "../../../supabase/migrations/007_tenant_isolation_rls.sql",
  import.meta.url,
);

const EXPECTED_DROPPED_POLICIES: ReadonlyArray<readonly [string, string]> = [
  ["installations_insert_own", "public.github_installations"],
  ["installations_update_own", "public.github_installations"],
  ["repositories_insert_own", "public.repositories"],
  ["repositories_update_own", "public.repositories"],
  ["repositories_delete_own", "public.repositories"],
  ["pull_requests_insert_own", "public.pull_requests"],
  ["pull_requests_update_own", "public.pull_requests"],
  ["tasks_insert_own", "public.tasks"],
  ["analyses_insert_own", "public.analyses"],
  ["analyses_update_own", "public.analyses"],
  ["policy_configurations_insert_own", "public.policy_configurations"],
  ["policy_configurations_update_own", "public.policy_configurations"],
  ["users_insert_own", "public.users"],
  ["users_update_own", "public.users"],
];

const EXPECTED_REVOKE_LINE =
  "revoke insert, update, delete on table public.users, public.github_installations, public.repositories, public.pull_requests, public.tasks, public.analyses, public.risk_factors, public.affected_areas, public.analysis_events, public.policy_configurations, public.analysis_changed_files, public.analysis_findings from anon, authenticated;";

describe("007_tenant_isolation_rls.sql migration", () => {
  const sql = readFileSync(MIGRATION_URL, "utf8");

  it("drops every client write RLS policy idempotently on its exact table", () => {
    for (const [policyName, tableName] of EXPECTED_DROPPED_POLICIES) {
      const escapedTable = tableName.replace(".", "\\.");
      const pattern = new RegExp(
        `drop\\s+policy\\s+if\\s+exists\\s+"?${policyName}"?\\s+on\\s+${escapedTable}\\s*;`,
        "i",
      );
      assert.match(
        sql,
        pattern,
        `Expected idempotent drop policy for ${policyName} on ${tableName}`,
      );
    }
  });

  it("revokes insert, update, and delete on all application tables from anon and authenticated", () => {
    const normalizedSql = sql.replace(/\s+/g, " ").toLowerCase();
    assert.ok(
      normalizedSql.includes(EXPECTED_REVOKE_LINE.toLowerCase()),
      "Expected revoke insert, update, delete statement for all 12 tables from anon, authenticated",
    );
  });

  it("preserves *_select_own policies and does not drop tables", () => {
    assert.doesNotMatch(
      sql,
      /drop\s+policy\s+if\s+exists\s+"?[a-z0-9_]+_select_own"?/i,
      "Migration must not drop *_select_own policies",
    );
    assert.doesNotMatch(
      sql,
      /\bdrop\s+table\b/i,
      "Migration must not drop tables",
    );
  });
});
