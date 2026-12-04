/**
 * Automated two-connection PostgreSQL concurrency regression test for
 * `public.complete_analysis_atomic`.
 *
 * Verifies that when a competing transaction transitions `public.analyses.status`
 * out of `('pending', 'running')` after `complete_analysis_atomic` passes its
 * initial eligibility check (while blocked deleting child rows), the final
 * guarded UPDATE raises `analysis_update_failed` and atomically rolls back all
 * child-table deletions, replacement inserts, parent column updates, and the
 * `analysis_completed` event insert.
 *
 * Run:
 *   node --test scripts/test-complete-analysis-concurrency.mjs
 *   (or: node scripts/test-complete-analysis-concurrency.mjs)
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const DEFAULT_PSQL_WIN = "C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe";
const PSQL_BIN =
  process.env.VERIS_PSQL_PATH ||
  (process.platform === "win32" && existsSync(DEFAULT_PSQL_WIN)
    ? DEFAULT_PSQL_WIN
    : "psql");

const DB_HOST = process.env.VERIS_CONCURRENCY_DB_HOST || "127.0.0.1";
const DB_PORT = process.env.VERIS_CONCURRENCY_DB_PORT || "5432";
const DB_USER = process.env.VERIS_CONCURRENCY_DB_USER || "postgres";
const DB_NAME = process.env.VERIS_CONCURRENCY_DB_NAME || "veris_concurrency";

// Safety guard: never allow running against a non-local host or non-test database.
if (DB_HOST !== "127.0.0.1" && DB_HOST !== "localhost") {
  throw new Error(
    `Refusing to run concurrency test against non-local host "${DB_HOST}".`,
  );
}
if (DB_NAME !== "veris_concurrency") {
  throw new Error(
    `Refusing to run concurrency test against database "${DB_NAME}" (expected "veris_concurrency").`,
  );
}

// Isolated test fixture UUIDs (distinct from manual investigation fixture 40000000-...-0001).
const IDS = {
  userId: "99000000-0000-4000-8000-000000000001",
  repoId: "99000000-0000-4000-8000-000000000002",
  prId: "99000000-0000-4000-8000-000000000003",
  analysisId: "99000000-0000-4000-8000-000000000004",
  changedFileId: "99000000-0000-4000-8000-000000000011",
  findingId: "99000000-0000-4000-8000-000000000012",
  riskFactorId: "99000000-0000-4000-8000-000000000013",
  affectedAreaId: "99000000-0000-4000-8000-000000000014",
  eventId: "99000000-0000-4000-8000-000000000015",
  headSha: "automated-concurrency-fixture-head-sha",
};

/**
 * Ensure PostgreSQL authentication works in process memory without printing,
 * exposing, or saving credentials to disk.
 */
function ensurePgAuthEnv() {
  const env = { ...process.env };
  try {
    execFileSync(
      PSQL_BIN,
      ["-h", DB_HOST, "-p", DB_PORT, "-U", DB_USER, "-d", DB_NAME, "-w", "-X", "-q", "-c", "SELECT 1;"],
      { env, stdio: "ignore" },
    );
    return env;
  } catch {
    if (process.platform === "win32") {
      const userPgPw = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "[Console]::Out.Write([Environment]::GetEnvironmentVariable('PGPASSWORD', 'User'))",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      if (userPgPw) {
        env.PGPASSWORD = userPgPw;
        execFileSync(
          PSQL_BIN,
          ["-h", DB_HOST, "-p", DB_PORT, "-U", DB_USER, "-d", DB_NAME, "-w", "-X", "-q", "-c", "SELECT 1;"],
          { env, stdio: "ignore" },
        );
        return env;
      }
      if (process.stdin.isTTY) {
        const pw = execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "$s = Read-Host -Prompt 'Enter password for postgres@127.0.0.1:5432/veris_concurrency' -AsSecureString; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringAuto($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }",
          ],
          { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] },
        );
        env.PGPASSWORD = pw;
        execFileSync(
          PSQL_BIN,
          ["-h", DB_HOST, "-p", DB_PORT, "-U", DB_USER, "-d", DB_NAME, "-w", "-X", "-q", "-c", "SELECT 1;"],
          { env, stdio: "ignore" },
        );
        return env;
      }
    }
    throw new Error(
      "PostgreSQL authentication required for postgres@127.0.0.1:5432/veris_concurrency. Set PGPASSWORD in your environment or run interactively in a TTY.",
    );
  }
}

function runOneShotSql(env, sql) {
  return execFileSync(
    PSQL_BIN,
    [
      "-h",
      DB_HOST,
      "-p",
      DB_PORT,
      "-U",
      DB_USER,
      "-d",
      DB_NAME,
      "-w",
      "-X",
      "-q",
      "-t",
      "-A",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      sql,
    ],
    { env, encoding: "utf8" },
  ).trim();
}

/**
 * Persistent interactive `psql` session. Query text is synchronized through
 * result files instead of stdout markers: on Windows, psql fully buffers a
 * pipe, so a blocked backend would hide the completion marker.
 */
class PsqlSession {
  constructor(name, env, workDir) {
    this.name = name;
    this.seq = 0;
    this.workDir = workDir;
    this.stderrBuf = "";
    this.inflight = false;
    this.pendingReject = null;
    this.proc = spawn(
      PSQL_BIN,
      [
        "-h",
        DB_HOST,
        "-p",
        DB_PORT,
        "-U",
        DB_USER,
        "-d",
        DB_NAME,
        "-w",
        "-X",
        "-q",
        "-t",
        "-A",
        "-v",
        "ON_ERROR_STOP=0",
      ],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    this.proc.stdout.on("data", () => {});
    this.proc.stderr.on("data", (chunk) => {
      this.stderrBuf += chunk;
    });
    this.proc.on("exit", (code) => {
      if (this.pendingReject) {
        const reject = this.pendingReject;
        this.pendingReject = null;
        this.inflight = false;
        reject(
          new Error(
            `psql session ${this.name} exited unexpectedly (code ${code}). stderr: ${this.stderrBuf}`,
          ),
        );
      }
    });
  }

  /**
   * Queue SQL and resolve when psql finishes it. Result rows are read from a
   * file opened with `\o`. A shell command after that file is closed creates
   * the done file, including when the SQL raises an error.
   */
  send(sql, timeoutMs = 8000) {
    if (this.inflight) {
      throw new Error(`Session ${this.name} already has an in-flight command.`);
    }
    this.inflight = true;
    this.seq += 1;
    this.stderrBuf = "";
    const outFile = path.join(this.workDir, `${this.name}-${this.seq}.out`);
    const doneFile = path.join(this.workDir, `${this.name}-${this.seq}.done`);
    for (const file of [outFile, doneFile]) {
      if (existsSync(file)) unlinkSync(file);
    }
    const outPsql = outFile.split("\\").join("/");
    this.proc.stdin.write(`\\o '${outPsql}'\n${sql.trim()}\n\\o\n\\! echo done> "${doneFile}"\n`);
    const started = Date.now();
    return new Promise((resolve, reject) => {
      this.pendingReject = reject;
      const timer = setInterval(() => {
        if (this.proc.exitCode !== null && !existsSync(doneFile)) {
          clearInterval(timer);
          this.pendingReject = null;
          this.inflight = false;
          reject(
            new Error(
              `psql session ${this.name} exited before finishing (code ${this.proc.exitCode}). stderr: ${this.stderrBuf}`,
            ),
          );
          return;
        }
        if (!existsSync(doneFile)) {
          if (Date.now() - started > timeoutMs) {
            clearInterval(timer);
            this.pendingReject = null;
            this.inflight = false;
            reject(
              new Error(
                `Timed out after ${timeoutMs}ms waiting for session ${this.name}. stderr="${this.stderrBuf}"`,
              ),
            );
          }
          return;
        }
        clearInterval(timer);
        this.pendingReject = null;
        this.inflight = false;
        const stdout = existsSync(outFile) ? readFileSync(outFile, "utf8").trim() : "";
        resolve({ stdout, stderr: this.stderrBuf.trim() });
      }, 20);
    });
  }

  async close() {
    if (this.proc.exitCode !== null) return;
    try {
      this.proc.stdin.write("\\q\n");
      this.proc.stdin.end();
    } catch {
      // ignore pipe close errors
    }
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          this.proc.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      this.proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

function setupIsolatedFixture(env) {
  runOneShotSql(
    env,
    `
    DELETE FROM public.analyses WHERE id = '${IDS.analysisId}';
    DELETE FROM public.pull_requests WHERE id = '${IDS.prId}';
    DELETE FROM public.repositories WHERE id = '${IDS.repoId}';
    DELETE FROM public.users WHERE id = '${IDS.userId}';

    INSERT INTO auth.users (id)
    VALUES ('${IDS.userId}')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.users (id, github_user_id, username, display_name)
    VALUES ('${IDS.userId}', 990000001, 'concurrency-test-user', 'Concurrency Test User');

    INSERT INTO public.repositories (
      id, github_repository_id, owner, name, full_name, default_branch, connected_by_user_id
    ) VALUES (
      '${IDS.repoId}', 990000002, 'veris-test', 'concurrency-repo', 'veris-test/concurrency-repo', 'main', '${IDS.userId}'
    );

    INSERT INTO public.pull_requests (
      id, github_pr_id, repository_id, number, title, author_login, source_branch, target_branch, status, head_sha
    ) VALUES (
      '${IDS.prId}', 990000003, '${IDS.repoId}', 9901, 'Concurrency guard test PR', 'concurrency-test-user', 'feat/race', 'main', 'open', '${IDS.headSha}'
    );

    INSERT INTO public.analyses (
      id, pull_request_id, analysis_version, status, head_sha, summary, context_stats
    ) VALUES (
      '${IDS.analysisId}', '${IDS.prId}', 1, 'running', '${IDS.headSha}', 'original-sentinel-summary', '{"fixture":"original"}'::jsonb
    );

    INSERT INTO public.analysis_changed_files (
      id, analysis_id, path, status, additions, deletions, category, is_binary, excluded_from_ai
    ) VALUES (
      '${IDS.changedFileId}', '${IDS.analysisId}', 'src/sentinel-original.ts', 'modified', 1, 1, 'backend', false, false
    );

    INSERT INTO public.analysis_findings (
      id, analysis_id, category, severity, title, summary, explanation, affected_files, confidence, is_inference, sort_order
    ) VALUES (
      '${IDS.findingId}', '${IDS.analysisId}', 'SECURITY', 'low', 'Sentinel finding', 'Sentinel summary', 'Sentinel explanation', '["src/sentinel-original.ts"]'::jsonb, 0.500, false, 0
    );

    INSERT INTO public.risk_factors (
      id, analysis_id, category, severity, score_contribution, title, description, source_file, metadata
    ) VALUES (
      '${IDS.riskFactorId}', '${IDS.analysisId}', 'SECURITY', 'low', 5, 'Sentinel risk factor', 'Sentinel risk description', 'src/sentinel-original.ts', '{"sentinel":true}'::jsonb
    );

    INSERT INTO public.affected_areas (
      id, analysis_id, file_path, affected_area, impact_type, confidence, explanation
    ) VALUES (
      '${IDS.affectedAreaId}', '${IDS.analysisId}', 'src/sentinel-original.ts', 'Backend', 'changed', 0.750, 'Sentinel affected area'
    );

    INSERT INTO public.analysis_events (
      id, analysis_id, pull_request_id, event_type, message, metadata
    ) VALUES (
      '${IDS.eventId}', '${IDS.analysisId}', '${IDS.prId}', 'fixture_sentinel', 'Original sentinel event', '{"sentinel":true}'::jsonb
    );
    `,
  );
}

function cleanupIsolatedFixture(env) {
  runOneShotSql(
    env,
    `
    DELETE FROM public.analyses WHERE id = '${IDS.analysisId}';
    DELETE FROM public.pull_requests WHERE id = '${IDS.prId}';
    DELETE FROM public.repositories WHERE id = '${IDS.repoId}';
    DELETE FROM public.users WHERE id = '${IDS.userId}';
    DELETE FROM auth.users WHERE id = '${IDS.userId}';
    `,
  );
}

async function waitForSessionBBlockedOnChildDelete(env, pidA, pidB, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = runOneShotSql(
      env,
      `
      SELECT json_build_object(
        'state', a.state,
        'wait_event_type', a.wait_event_type,
        'wait_event', a.wait_event,
        'blocked_by_a', (${Number(pidA)} = ANY(pg_blocking_pids(${Number(pidB)}))),
        'ungranted_locks', (
          SELECT count(*) FROM pg_locks l WHERE l.pid = ${Number(pidB)} AND NOT l.granted
        ),
        'target_rel', (
          SELECT c.relname
          FROM pg_locks l
          JOIN pg_class c ON c.oid = l.relation
          WHERE l.pid = ${Number(pidB)} AND c.relname = 'analysis_changed_files'
          LIMIT 1
        )
      )::text
      FROM pg_stat_activity a
      WHERE a.pid = ${Number(pidB)};
      `,
    );
    if (raw) {
      const status = JSON.parse(raw);
      if (
        status.blocked_by_a === true &&
        status.wait_event_type === "Lock" &&
        status.ungranted_locks > 0
      ) {
        return status;
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(
    `Timed out waiting for Session B (pid ${pidB}) to block on Session A (pid ${pidA}).`,
  );
}

test("complete_analysis_atomic execute is limited to service_role and the guarded update predicate is present", async () => {
  const env = ensurePgAuthEnv();
  const raw = runOneShotSql(
    env,
    `
    SELECT json_build_object(
      'prosecdef', p.prosecdef,
      'pronargs', p.pronargs,
      'proconfig', p.proconfig,
      'definition', pg_get_functiondef(p.oid),
      'public_execute', has_function_privilege('public', p.oid, 'EXECUTE'),
      'service_role_execute', has_function_privilege('service_role', p.oid, 'EXECUTE'),
      'anon_exists', EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon'),
      'authenticated_exists', EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated'),
      'anon_execute', CASE
        WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
          THEN has_function_privilege('anon', p.oid, 'EXECUTE')
        ELSE NULL
      END,
      'authenticated_execute', CASE
        WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
          THEN has_function_privilege('authenticated', p.oid, 'EXECUTE')
        ELSE NULL
      END
    )::text
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'complete_analysis_atomic';
    `,
  );
  const info = JSON.parse(raw);
  assert.equal(info.prosecdef, true);
  assert.equal(info.pronargs, 25);
  assert.ok(
    Array.isArray(info.proconfig) &&
      info.proconfig.some((entry) => entry.replace(/\s+/g, "") === "search_path=public"),
    `expected search_path=public, got ${JSON.stringify(info.proconfig)}`,
  );
  assert.equal(info.public_execute, false);
  assert.equal(info.service_role_execute, true);
  if (info.anon_exists) assert.equal(info.anon_execute, false);
  if (info.authenticated_exists) assert.equal(info.authenticated_execute, false);
  assert.match(info.definition, /and a\.status in \('pending', 'running'\)/);
  assert.match(
    info.definition,
    /and head_sha = p_head_sha\s+and status in \('pending', 'running'\)/,
  );
  assert.match(info.definition, /raise exception 'analysis_update_failed'/);
});

test("complete_analysis_atomic rejects concurrent status transition and atomically rolls back all child and event mutations", async () => {
  const env = ensurePgAuthEnv();
  const workDir = path.join(tmpdir(), "veris-concurrency-test");
  mkdirSync(workDir, { recursive: true });
  setupIsolatedFixture(env);

  const sessionA = new PsqlSession("A", env, workDir);
  const sessionB = new PsqlSession("B", env, workDir);

  try {
    const pidARes = await sessionA.send("SELECT pg_backend_pid();");
    const pidBRes = await sessionB.send("SELECT pg_backend_pid();");
    const pidA = Number.parseInt(pidARes.stdout, 10);
    const pidB = Number.parseInt(pidBRes.stdout, 10);
    assert.ok(Number.isInteger(pidA) && pidA > 0, `Invalid pidA: ${pidARes.stdout}`);
    assert.ok(Number.isInteger(pidB) && pidB > 0 && pidB !== pidA, `Invalid pidB: ${pidBRes.stdout}`);

    // Step 2: Connection A locks the sentinel child row in analysis_changed_files.
    const lockRes = await sessionA.send(`
      BEGIN;
      SELECT id FROM public.analysis_changed_files
      WHERE id = '${IDS.changedFileId}'
      FOR UPDATE;
    `);
    assert.equal(lockRes.stderr, "");
    assert.equal(lockRes.stdout, IDS.changedFileId);

    // Step 3: Connection B begins a transaction as service_role and calls complete_analysis_atomic.
    const beginB = await sessionB.send("BEGIN; SET LOCAL ROLE service_role;");
    assert.equal(beginB.stderr, "");

    const rpcPromise = sessionB.send(
      `
      SELECT public.complete_analysis_atomic(
        '${IDS.analysisId}'::uuid,
        '${IDS.prId}'::uuid,
        '${IDS.headSha}',
        'Replacement summary that must be rolled back',
        'review_recommended',
        1,
        15,
        3,
        'test-provider',
        'test-model',
        '{"replaced":true}'::jsonb,
        '{"fixture":"replaced"}'::jsonb,
        'MEDIUM',
        250,
        '[{"path":"src/replaced-by-rpc.ts","status":"modified","additions":15,"deletions":3,"category":"backend","is_binary":false,"excluded_from_ai":false}]'::jsonb,
        '[{"category":"SECURITY","severity":"high","title":"RPC replacement finding","summary":"s","explanation":"e","evidence":"ev","affected_files":["src/replaced-by-rpc.ts"],"confidence":0.9,"is_inference":false,"sort_order":0}]'::jsonb,
        '[{"category":"SECURITY","severity":"high","score_contribution":30,"title":"RPC replacement factor","description":"d","source_file":"src/replaced-by-rpc.ts","metadata":{}}]'::jsonb,
        'RPC completion event that must not persist',
        '{"attempt":"stale_rpc"}'::jsonb,
        45,
        90,
        'HIGH_COMPLIANCE',
        'MEDIUM',
        'REVIEW_RECOMMENDED',
        '[{"file_path":"src/replaced-by-rpc.ts","affected_area":"Backend","impact_type":"changed","confidence":0.9,"explanation":"RPC replacement area"}]'::jsonb
      );
      `,
      10000,
    );

    // Step 4: Deterministically confirm Connection B is blocked by Connection A on child deletion.
    const blockStatus = await waitForSessionBBlockedOnChildDelete(env, pidA, pidB);
    assert.equal(blockStatus.blocked_by_a, true);
    assert.equal(blockStatus.wait_event_type, "Lock");
    assert.equal(blockStatus.target_rel, "analysis_changed_files");

    // Step 5: Connection A transitions the parent analysis status to 'failed' and commits.
    const updateARes = await sessionA.send(`
      UPDATE public.analyses
      SET status = 'failed',
          error_message = 'concurrency-guard-fixture'
      WHERE id = '${IDS.analysisId}'
      RETURNING status, error_message;
      COMMIT;
    `);
    assert.equal(updateARes.stderr, "");
    assert.equal(updateARes.stdout, "failed|concurrency-guard-fixture");

    // Step 6: Connection B resumes and must fail with `analysis_update_failed`.
    const rpcRes = await rpcPromise;
    assert.match(rpcRes.stderr, /ERROR:\s+analysis_update_failed/);

    // Step 7: Connection B rolls back its aborted transaction.
    const rollbackRes = await sessionB.send("ROLLBACK;");
    assert.equal(rollbackRes.stderr, "");

    // Step 8: Verify atomic rollback — parent state and all 4 sentinel child rows
    // and sentinel event remain untouched, with zero replacement rows or completion events.
    const postStateRaw = runOneShotSql(
      env,
      `
      SELECT json_build_object(
        'analysis', (
          SELECT json_build_object(
            'status', a.status,
            'error_message', a.error_message,
            'summary', a.summary,
            'context_stats', a.context_stats,
            'completed_at', a.completed_at,
            'final_decision', a.final_decision
          )
          FROM public.analyses a
          WHERE a.id = '${IDS.analysisId}'
        ),
        'changed_files', (
          SELECT json_agg(json_build_object('id', cf.id, 'path', cf.path))
          FROM public.analysis_changed_files cf
          WHERE cf.analysis_id = '${IDS.analysisId}'
        ),
        'findings', (
          SELECT json_agg(json_build_object('id', af.id, 'title', af.title))
          FROM public.analysis_findings af
          WHERE af.analysis_id = '${IDS.analysisId}'
        ),
        'risk_factors', (
          SELECT json_agg(json_build_object('id', rf.id, 'title', rf.title))
          FROM public.risk_factors rf
          WHERE rf.analysis_id = '${IDS.analysisId}'
        ),
        'affected_areas', (
          SELECT json_agg(json_build_object('id', aa.id, 'file_path', aa.file_path))
          FROM public.affected_areas aa
          WHERE aa.analysis_id = '${IDS.analysisId}'
        ),
        'events', (
          SELECT json_agg(json_build_object('id', ae.id, 'event_type', ae.event_type))
          FROM public.analysis_events ae
          WHERE ae.analysis_id = '${IDS.analysisId}'
        )
      )::text;
      `,
    );

    const postState = JSON.parse(postStateRaw);
    assert.deepEqual(postState.analysis, {
      status: "failed",
      error_message: "concurrency-guard-fixture",
      summary: "original-sentinel-summary",
      context_stats: { fixture: "original" },
      completed_at: null,
      final_decision: null,
    });
    assert.deepEqual(postState.changed_files, [
      { id: IDS.changedFileId, path: "src/sentinel-original.ts" },
    ]);
    assert.deepEqual(postState.findings, [
      { id: IDS.findingId, title: "Sentinel finding" },
    ]);
    assert.deepEqual(postState.risk_factors, [
      { id: IDS.riskFactorId, title: "Sentinel risk factor" },
    ]);
    assert.deepEqual(postState.affected_areas, [
      { id: IDS.affectedAreaId, file_path: "src/sentinel-original.ts" },
    ]);
    assert.deepEqual(postState.events, [
      { id: IDS.eventId, event_type: "fixture_sentinel" },
    ]);
  } finally {
    await sessionA.close();
    await sessionB.close();
    cleanupIsolatedFixture(env);
    rmSync(workDir, { recursive: true, force: true });
  }
});
