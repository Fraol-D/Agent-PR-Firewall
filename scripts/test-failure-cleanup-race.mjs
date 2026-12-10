/**
 * Real PostgreSQL interleavings for the application failure-cleanup guard.
 *
 * The application issues the failure status change, child deletes, and
 * analysis_failed insert as separate autocommit statements. This script uses
 * separate psql connections and the same statement boundaries.
 *
 * Scenario A: complete_analysis_atomic commits, then the guarded failure
 * UPDATE matches zero rows and does not delete children or insert an event.
 *
 * Scenario B: complete_analysis_atomic blocks on a child-row lock after its
 * eligibility check. The guarded failure UPDATE commits. The completion RPC
 * then resumes, raises analysis_update_failed, and rolls back. Child cleanup
 * runs only after that rollback and only for the failed analysis.
 *
 * Run:
 *   node --test scripts/test-failure-cleanup-race.mjs
 *
 * Authentication: local 127.0.0.1 / localhost and database veris_concurrency
 * only. psql -w uses PGPASSWORD or pgpass.conf. On Windows, a user-level
 * PGPASSWORD is also read. A TTY prompts with Read-Host and keeps the
 * password in process memory.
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

if (DB_HOST !== "127.0.0.1" && DB_HOST !== "localhost") {
  throw new Error(
    `Refusing to run failure-cleanup test against non-local host "${DB_HOST}".`,
  );
}
if (DB_NAME !== "veris_concurrency") {
  throw new Error(
    `Refusing to run failure-cleanup test against database "${DB_NAME}" (expected "veris_concurrency").`,
  );
}

const MANUAL_ANALYSIS_ID = "40000000-0000-4000-8000-000000000001";

function ensurePgAuthEnv() {
  const env = { ...process.env };
  const probe = [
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
    "-c",
    "SELECT 1;",
  ];
  try {
    execFileSync(PSQL_BIN, probe, { env, stdio: "ignore" });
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
        execFileSync(PSQL_BIN, probe, { env, stdio: "ignore" });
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
        execFileSync(PSQL_BIN, probe, { env, stdio: "ignore" });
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
    this.proc.stdin.write(
      `\\o '${outPsql}'\n${sql.trim()}\n\\o\n\\! echo done> "${doneFile}"\n`,
    );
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

function createFixture(prefix, label) {
  const id = (suffix) => `${prefix}-0000-4000-8000-${suffix}`;
  return {
    userId: id("000000000001"),
    repoId: id("000000000002"),
    prId: id("000000000003"),
    analysisId: id("000000000004"),
    changedFileId: id("000000000011"),
    findingId: id("000000000012"),
    riskFactorId: id("000000000013"),
    affectedAreaId: id("000000000014"),
    eventId: id("000000000015"),
    bystanderAnalysisId: id("000000000021"),
    bystanderChangedFileId: id("000000000031"),
    bystanderFindingId: id("000000000032"),
    bystanderRiskFactorId: id("000000000033"),
    bystanderAffectedAreaId: id("000000000034"),
    bystanderEventId: id("000000000035"),
    headSha: `${label}-head-sha`,
    githubUserId: Number(prefix.slice(0, 6) + "001"),
    githubRepoId: Number(prefix.slice(0, 6) + "002"),
    githubPrId: Number(prefix.slice(0, 6) + "003"),
    username: `${label}-user`,
    label,
  };
}

function assertNotManualFixture(ids) {
  const values = Object.values(ids).map(String);
  assert.equal(values.includes(MANUAL_ANALYSIS_ID), false);
}

function setupFixture(env, ids) {
  assertNotManualFixture(ids);
  runOneShotSql(
    env,
    `
    DELETE FROM public.analyses WHERE id IN ('${ids.analysisId}', '${ids.bystanderAnalysisId}');
    DELETE FROM public.pull_requests WHERE id = '${ids.prId}';
    DELETE FROM public.repositories WHERE id = '${ids.repoId}';
    DELETE FROM public.users WHERE id = '${ids.userId}';

    INSERT INTO auth.users (id)
    VALUES ('${ids.userId}')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.users (id, github_user_id, username, display_name)
    VALUES ('${ids.userId}', ${ids.githubUserId}, '${ids.username}', '${ids.label}');

    INSERT INTO public.repositories (
      id, github_repository_id, owner, name, full_name, default_branch, connected_by_user_id
    ) VALUES (
      '${ids.repoId}', ${ids.githubRepoId}, 'veris-test', '${ids.label}-repo',
      'veris-test/${ids.label}-repo', 'main', '${ids.userId}'
    );

    INSERT INTO public.pull_requests (
      id, github_pr_id, repository_id, number, title, author_login, source_branch, target_branch, status, head_sha
    ) VALUES (
      '${ids.prId}', ${ids.githubPrId}, '${ids.repoId}', ${ids.githubPrId},
      '${ids.label} PR', '${ids.username}', 'feat/fail-cleanup', 'main', 'open', '${ids.headSha}'
    );

    INSERT INTO public.analyses (
      id, pull_request_id, analysis_version, status, head_sha, summary, context_stats
    ) VALUES
      ('${ids.analysisId}', '${ids.prId}', 1, 'running', '${ids.headSha}', 'original-sentinel-summary', '{"fixture":"original"}'::jsonb),
      ('${ids.bystanderAnalysisId}', '${ids.prId}', 2, 'completed', '${ids.headSha}', 'bystander-summary', '{"fixture":"bystander"}'::jsonb);

    INSERT INTO public.analysis_changed_files (
      id, analysis_id, path, status, additions, deletions, category, is_binary, excluded_from_ai
    ) VALUES
      ('${ids.changedFileId}', '${ids.analysisId}', 'src/sentinel-original.ts', 'modified', 1, 1, 'backend', false, false),
      ('${ids.bystanderChangedFileId}', '${ids.bystanderAnalysisId}', 'src/bystander.ts', 'modified', 2, 0, 'backend', false, false);

    INSERT INTO public.analysis_findings (
      id, analysis_id, category, severity, title, summary, explanation, affected_files, confidence, is_inference, sort_order
    ) VALUES
      ('${ids.findingId}', '${ids.analysisId}', 'SECURITY', 'low', 'Sentinel finding', 'Sentinel summary', 'Sentinel explanation', '["src/sentinel-original.ts"]'::jsonb, 0.500, false, 0),
      ('${ids.bystanderFindingId}', '${ids.bystanderAnalysisId}', 'SECURITY', 'low', 'Bystander finding', 'Bystander summary', 'Bystander explanation', '["src/bystander.ts"]'::jsonb, 0.500, false, 0);

    INSERT INTO public.risk_factors (
      id, analysis_id, category, severity, score_contribution, title, description, source_file, metadata
    ) VALUES
      ('${ids.riskFactorId}', '${ids.analysisId}', 'SECURITY', 'low', 5, 'Sentinel risk factor', 'Sentinel risk description', 'src/sentinel-original.ts', '{"sentinel":true}'::jsonb),
      ('${ids.bystanderRiskFactorId}', '${ids.bystanderAnalysisId}', 'SECURITY', 'low', 1, 'Bystander risk factor', 'Bystander risk description', 'src/bystander.ts', '{"bystander":true}'::jsonb);

    INSERT INTO public.affected_areas (
      id, analysis_id, file_path, affected_area, impact_type, confidence, explanation
    ) VALUES
      ('${ids.affectedAreaId}', '${ids.analysisId}', 'src/sentinel-original.ts', 'Backend', 'changed', 0.750, 'Sentinel affected area'),
      ('${ids.bystanderAffectedAreaId}', '${ids.bystanderAnalysisId}', 'src/bystander.ts', 'Backend', 'changed', 0.500, 'Bystander affected area');

    INSERT INTO public.analysis_events (
      id, analysis_id, pull_request_id, event_type, message, metadata
    ) VALUES
      ('${ids.eventId}', '${ids.analysisId}', '${ids.prId}', 'fixture_sentinel', 'Original sentinel event', '{"sentinel":true}'::jsonb),
      ('${ids.bystanderEventId}', '${ids.bystanderAnalysisId}', '${ids.prId}', 'fixture_sentinel', 'Bystander event', '{"bystander":true}'::jsonb);
    `,
  );
}

function cleanupFixture(env, ids) {
  assertNotManualFixture(ids);
  runOneShotSql(
    env,
    `
    DELETE FROM public.analyses WHERE id IN ('${ids.analysisId}', '${ids.bystanderAnalysisId}');
    DELETE FROM public.pull_requests WHERE id = '${ids.prId}';
    DELETE FROM public.repositories WHERE id = '${ids.repoId}';
    DELETE FROM public.users WHERE id = '${ids.userId}';
    DELETE FROM auth.users WHERE id = '${ids.userId}';
    `,
  );
}

function readState(env, ids) {
  const raw = runOneShotSql(
    env,
    `
    SELECT json_build_object(
      'analysis', (
        SELECT json_build_object(
          'status', a.status,
          'error_message', a.error_message,
          'summary', a.summary,
          'context_stats', a.context_stats
        )
        FROM public.analyses a WHERE a.id = '${ids.analysisId}'
      ),
      'changed_files', (
        SELECT coalesce(json_agg(json_build_object('id', cf.id, 'path', cf.path) ORDER BY cf.path), '[]'::json)
        FROM public.analysis_changed_files cf WHERE cf.analysis_id = '${ids.analysisId}'
      ),
      'findings', (
        SELECT coalesce(json_agg(json_build_object('id', f.id, 'title', f.title) ORDER BY f.title), '[]'::json)
        FROM public.analysis_findings f WHERE f.analysis_id = '${ids.analysisId}'
      ),
      'risk_factors', (
        SELECT coalesce(json_agg(json_build_object('id', r.id, 'title', r.title) ORDER BY r.title), '[]'::json)
        FROM public.risk_factors r WHERE r.analysis_id = '${ids.analysisId}'
      ),
      'affected_areas', (
        SELECT coalesce(json_agg(json_build_object('id', aa.id, 'file_path', aa.file_path) ORDER BY aa.file_path), '[]'::json)
        FROM public.affected_areas aa WHERE aa.analysis_id = '${ids.analysisId}'
      ),
      'events', (
        SELECT coalesce(json_agg(json_build_object('id', e.id, 'event_type', e.event_type) ORDER BY e.event_type, e.id::text), '[]'::json)
        FROM public.analysis_events e WHERE e.analysis_id = '${ids.analysisId}'
      ),
      'bystander', (
        SELECT json_build_object(
          'status', a.status,
          'summary', a.summary,
          'context_stats', a.context_stats,
          'changed_files', (SELECT count(*) FROM public.analysis_changed_files cf WHERE cf.analysis_id = a.id),
          'findings', (SELECT count(*) FROM public.analysis_findings f WHERE f.analysis_id = a.id),
          'risk_factors', (SELECT count(*) FROM public.risk_factors r WHERE r.analysis_id = a.id),
          'affected_areas', (SELECT count(*) FROM public.affected_areas aa WHERE aa.analysis_id = a.id),
          'events', (
            SELECT coalesce(json_agg(e.event_type ORDER BY e.event_type), '[]'::json)
            FROM public.analysis_events e WHERE e.analysis_id = a.id
          )
        )
        FROM public.analyses a WHERE a.id = '${ids.bystanderAnalysisId}'
      )
    )::text;
    `,
  );
  return JSON.parse(raw);
}

function completionSql(ids) {
  return `
    SELECT public.complete_analysis_atomic(
      '${ids.analysisId}'::uuid,
      '${ids.prId}'::uuid,
      '${ids.headSha}',
      'Replacement summary that must stay when completion commits',
      'review_recommended',
      1, 15, 3,
      'test-provider',
      'test-model',
      '{"replaced":true}'::jsonb,
      '{"fixture":"replaced"}'::jsonb,
      'MEDIUM',
      250,
      '[{"path":"src/replaced-by-rpc.ts","status":"modified","additions":15,"deletions":3,"category":"backend","is_binary":false,"excluded_from_ai":false}]'::jsonb,
      '[{"category":"SECURITY","severity":"high","title":"RPC replacement finding","summary":"s","explanation":"e","evidence":"ev","affected_files":["src/replaced-by-rpc.ts"],"confidence":0.9,"is_inference":false,"sort_order":0}]'::jsonb,
      '[{"category":"SECURITY","severity":"high","score_contribution":30,"title":"RPC replacement factor","description":"d","source_file":"src/replaced-by-rpc.ts","metadata":{}}]'::jsonb,
      'RPC completion event',
      '{"attempt":"completion"}'::jsonb,
      45, 90, 'HIGH_COMPLIANCE', 'MEDIUM', 'REVIEW_RECOMMENDED',
      '[{"file_path":"src/replaced-by-rpc.ts","affected_area":"Backend","impact_type":"changed","confidence":0.9,"explanation":"RPC replacement area"}]'::jsonb
    );
  `;
}

/**
 * The same guarded UPDATE src/services/analyses.ts uses. One autocommit
 * statement, matching one PostgREST request.
 */
function guardedFailureUpdateSql(ids) {
  return `
    UPDATE public.analyses
    SET status = 'failed',
        completed_at = now(),
        duration_ms = 10,
        error_message = 'post-commit failure must not apply'
    WHERE id = '${ids.analysisId}'
      AND pull_request_id = '${ids.prId}'
      AND head_sha = '${ids.headSha}'
      AND status IN ('pending', 'running')
    RETURNING id;
  `;
}

function deleteChildrenSql(ids) {
  return [
    `DELETE FROM public.analysis_changed_files WHERE analysis_id = '${ids.analysisId}';`,
    `DELETE FROM public.analysis_findings WHERE analysis_id = '${ids.analysisId}';`,
    `DELETE FROM public.risk_factors WHERE analysis_id = '${ids.analysisId}';`,
    `DELETE FROM public.affected_areas WHERE analysis_id = '${ids.analysisId}';`,
  ];
}

function insertFailureEventSql(ids) {
  return `
    INSERT INTO public.analysis_events (
      analysis_id, pull_request_id, event_type, message, metadata
    ) VALUES (
      '${ids.analysisId}',
      '${ids.prId}',
      'analysis_failed',
      'post-commit failure must not apply',
      '{"duration_ms":10}'::jsonb
    );
  `;
}

async function waitForBlocked(env, pidHolder, pidWaiter, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = runOneShotSql(
      env,
      `
      SELECT json_build_object(
        'blocked_by_holder', (${Number(pidHolder)} = ANY(pg_blocking_pids(${Number(pidWaiter)}))),
        'wait_event_type', a.wait_event_type,
        'ungranted_locks', (
          SELECT count(*) FROM pg_locks l WHERE l.pid = ${Number(pidWaiter)} AND NOT l.granted
        ),
        'target_rel', (
          SELECT c.relname
          FROM pg_locks l
          JOIN pg_class c ON c.oid = l.relation
          WHERE l.pid = ${Number(pidWaiter)} AND c.relname = 'analysis_changed_files'
          LIMIT 1
        )
      )::text
      FROM pg_stat_activity a
      WHERE a.pid = ${Number(pidWaiter)};
      `,
    );
    if (raw) {
      const status = JSON.parse(raw);
      if (
        status.blocked_by_holder === true &&
        status.wait_event_type === "Lock" &&
        status.ungranted_locks > 0 &&
        status.target_rel === "analysis_changed_files"
      ) {
        return status;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Timed out waiting for pid ${pidWaiter} to block on pid ${pidHolder}.`,
  );
}

function assertBystanderIntact(state) {
  assert.deepEqual(state.bystander, {
    status: "completed",
    summary: "bystander-summary",
    context_stats: { fixture: "bystander" },
    changed_files: 1,
    findings: 1,
    risk_factors: 1,
    affected_areas: 1,
    events: ["fixture_sentinel"],
  });
}

test("scenario A: committed completion rejects a later guarded failure transition", async () => {
  const env = ensurePgAuthEnv();
  const ids = createFixture("97100000", "failure-cleanup-a");
  const workDir = path.join(tmpdir(), "veris-failure-cleanup-a");
  mkdirSync(workDir, { recursive: true });
  setupFixture(env, ids);
  const session = new PsqlSession("completion", env, workDir);
  try {
    const completed = await session.send(completionSql(ids));
    assert.equal(completed.stderr, "");

    const updated = runOneShotSql(env, guardedFailureUpdateSql(ids));
    assert.equal(updated, "");

    const state = readState(env, ids);
    assert.equal(state.analysis.status, "completed");
    assert.equal(state.analysis.error_message, null);
    assert.equal(state.analysis.summary, "Replacement summary that must stay when completion commits");
    assert.deepEqual(state.analysis.context_stats, { fixture: "replaced" });
    assert.equal(state.changed_files.length, 1);
    assert.equal(state.changed_files[0].path, "src/replaced-by-rpc.ts");
    assert.equal(state.findings.length, 1);
    assert.equal(state.findings[0].title, "RPC replacement finding");
    assert.equal(state.risk_factors.length, 1);
    assert.equal(state.risk_factors[0].title, "RPC replacement factor");
    assert.equal(state.affected_areas.length, 1);
    assert.equal(state.affected_areas[0].file_path, "src/replaced-by-rpc.ts");
    assert.deepEqual(
      state.events.map((event) => event.event_type),
      ["analysis_completed", "fixture_sentinel"],
    );
    assertBystanderIntact(state);
  } finally {
    await session.close();
    cleanupFixture(env, ids);
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("scenario B: in-flight completion loses to a committed guarded failure and rolls back", async () => {
  const env = ensurePgAuthEnv();
  const ids = createFixture("97200000", "failure-cleanup-b");
  const workDir = path.join(tmpdir(), "veris-failure-cleanup-b");
  mkdirSync(workDir, { recursive: true });
  setupFixture(env, ids);
  const locker = new PsqlSession("locker", env, workDir);
  const completion = new PsqlSession("completion", env, workDir);
  try {
    const lockerPid = Number.parseInt(
      (await locker.send("SELECT pg_backend_pid();")).stdout,
      10,
    );
    const completionPid = Number.parseInt(
      (await completion.send("SELECT pg_backend_pid();")).stdout,
      10,
    );
    assert.ok(lockerPid > 0 && completionPid > 0 && lockerPid !== completionPid);

    const locked = await locker.send(`
      BEGIN;
      SELECT id FROM public.analysis_changed_files
      WHERE id = '${ids.changedFileId}'
      FOR UPDATE;
    `);
    assert.equal(locked.stderr, "");
    assert.equal(locked.stdout, ids.changedFileId);

    const rpcPromise = completion.send(
      `BEGIN; ${completionSql(ids)}`,
      20000,
    );
    const blocked = await waitForBlocked(env, lockerPid, completionPid);
    assert.equal(blocked.target_rel, "analysis_changed_files");

    const updated = runOneShotSql(env, guardedFailureUpdateSql(ids));
    assert.equal(updated, ids.analysisId);

    const released = await locker.send("COMMIT;");
    assert.equal(released.stderr, "");

    const rpcRes = await rpcPromise;
    assert.match(rpcRes.stderr, /ERROR:\s+analysis_update_failed/);
    const rolledBack = await completion.send("ROLLBACK;");
    assert.equal(rolledBack.stderr, "");

    const beforeCleanup = readState(env, ids);
    assert.equal(beforeCleanup.analysis.status, "failed");
    assert.equal(beforeCleanup.analysis.error_message, "post-commit failure must not apply");
    assert.equal(beforeCleanup.analysis.summary, "original-sentinel-summary");
    assert.deepEqual(beforeCleanup.analysis.context_stats, { fixture: "original" });
    assert.deepEqual(beforeCleanup.changed_files, [
      { id: ids.changedFileId, path: "src/sentinel-original.ts" },
    ]);
    assert.deepEqual(beforeCleanup.findings, [
      { id: ids.findingId, title: "Sentinel finding" },
    ]);
    assert.deepEqual(beforeCleanup.risk_factors, [
      { id: ids.riskFactorId, title: "Sentinel risk factor" },
    ]);
    assert.deepEqual(beforeCleanup.affected_areas, [
      { id: ids.affectedAreaId, file_path: "src/sentinel-original.ts" },
    ]);
    assert.deepEqual(beforeCleanup.events, [
      { id: ids.eventId, event_type: "fixture_sentinel" },
    ]);
    assertBystanderIntact(beforeCleanup);

    for (const statement of deleteChildrenSql(ids)) {
      runOneShotSql(env, statement);
    }
    runOneShotSql(env, insertFailureEventSql(ids));

    const afterCleanup = readState(env, ids);
    assert.equal(afterCleanup.analysis.status, "failed");
    assert.deepEqual(afterCleanup.changed_files, []);
    assert.deepEqual(afterCleanup.findings, []);
    assert.deepEqual(afterCleanup.risk_factors, []);
    assert.deepEqual(afterCleanup.affected_areas, []);
    assert.deepEqual(
      afterCleanup.events.map((event) => event.event_type),
      ["analysis_failed", "fixture_sentinel"],
    );
    assertBystanderIntact(afterCleanup);
  } finally {
    await locker.close();
    await completion.close();
    cleanupFixture(env, ids);
    rmSync(workDir, { recursive: true, force: true });
  }
});
