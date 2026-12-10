# Veris Sandbox & Dev-Server Execution Design (SB1)

Status: **Planning-only slice implemented (`src/lib/analysis/sandbox/plan.ts`)**. No PR code execution exists yet.

## 1. Threat Model for Running Untrusted PR Code

A pull request—including fork PRs or compromised agent branches—can modify `package.json`, lockfiles, tests, build configs, and source files. Executing PR code inside Veris's host runtime would expose:

- **Credential & secret exfiltration:** reading `process.env` (GitHub App private key, Supabase service-role key, AI API keys) or metadata endpoints (`169.254.169.254`).
- **Lifecycle-script execution on install:** malicious `preinstall`/`install`/`postinstall`/`prepare`/`prepublish` hooks running before verification scripts are even checked.
- **Command injection & shell escapes:** passing untrusted script bodies or file paths through a shell (`sh -c`).
- **Outbound network abuse & lateral movement:** reverse shells, C2 callbacks, cryptomining, or probing internal services.
- **Resource exhaustion:** fork bombs, infinite loops, runaway memory/disk growth, or multi-gigabyte stdout floods.
- **Decision tampering:** crafted test output or spoofed exit codes attempting to downgrade a high-risk PR's merge decision.

## 2. Why SB1 Is Planning-Only

SB1 separates **what should run** from **how it runs**. Computing a pure, deterministic `SandboxPlan` first allows us to:

1. Validate package metadata, lockfile selection, argv construction, and static safety blockers with fast unit tests and zero blast radius.
2. Review and harden the threat model and isolation contract before introducing any sandbox provider SDK, network calls, database schema changes, or background workers.
3. Guarantee that no untrusted script body ever enters an argv array—commands only invoke fixed script names (`[pm, "run", scriptName]`).

## 3. Required Isolation for the Later Execution Step (SB2+)

Before executing any command from `SandboxPlan`, the runner MUST enforce all of the following:

- **Ephemeral microVM / sandbox per run:** fresh, single-use microVM or hardware-isolated sandbox destroyed immediately after the run (never shared across tenants, repos, or PRs).
- **Zero inherited secrets or environment:** do not pass Veris host env vars, tokens, or credentials into the sandbox; supply only a minimal allowlisted env (`CI=true`, `NODE_ENV`, `PATH`, `HOME`).
- **Network disabled after install:** allow registry-only egress during the `install` phase (or pre-warmed offline cache), then cut all outbound network access (`networkDuringRun: "none"`) before running `typecheck`, `lint`, `test`, `build`, or `dev`.
- **Install with `--ignore-scripts`:** every package manager install command disables lifecycle hooks (`--ignore-scripts`, plus `--frozen-lockfile` / `ci` when a lockfile is present).
- **Strict resource limits:** enforce CPU/memory caps alongside `SandboxPlan.limits` (`installTimeoutSec: 300`, `stepTimeoutSec: 300`, `devServerReadyTimeoutSec: 60`, `maxOutputBytes: 200_000` with hard truncation and log redaction).
- **Pinned, read-only source checkout:** fetch the exact PR `headSha` commit (never a mutable branch ref); mount source read-only or inside an ephemeral overlay so nothing mutates outside the sandbox.
- **Evidence-only decision boundary:** sandbox outputs are stored strictly as runtime evidence and may add findings or raise scrutiny, **never** lower risk or override a blocking merge decision.

## 4. How `plan.ts` Feeds the Future Runner

`planSandboxRun({ packageJson, filePaths, changedPaths })` returns a deterministic `SandboxPlan`:

1. **Gate check:** if `plan.runnable === false`, the runner skips execution and records `plan.blockers` and `plan.notes` as skipped-run evidence.
2. **Argv-only execution:** the runner executes each `SandboxCommand.command` directly via argv (`execFile`/sandbox exec API without a shell) in order: `install`, then `typecheck`, `lint`, `test`, `build` (with `build` skipped for docs/test-only PRs).
3. **Blocker handling:** `lifecycle_script` blockers are logged for transparency (skipped by `--ignore-scripts`); `suspicious_script` blockers strip the offending command or `devServer` from the plan before the runner sees it.
4. **Limit enforcement:** the runner applies `plan.limits` verbatim as per-phase timeouts, output byte ceilings, and post-install network policy.

## 5. Dev-Server Readiness Probe Design (Future)

When `plan.devServer` is non-null and `expectedPort` is known (parsed from `-p`, `--port`, `--port=`, `PORT=`, or framework defaults `3000` for Next.js / `5173` for Vite):

1. Start `plan.devServer.command` inside the already-network-isolated sandbox (no outbound egress, localhost loopback only).
2. Poll `http://127.0.0.1:<expectedPort>/` on a short bounded interval until an HTTP response is received or `devServerReadyTimeoutSec` (60s) expires.
3. Capture only the first HTTP status code, basic response headers (`content-type`), startup latency, and a bounded, redacted, **screenshot-free text summary** (e.g., page title or plain-text snippet + truncated server stderr/stdout within `maxOutputBytes`).
4. Immediately terminate the dev-server process group and tear down the sandbox; never expose the sandbox port externally.

## 6. Explicitly NOT Implemented Yet

The following are intentionally out of scope in SB1 and do **not** exist in the codebase yet:

- No `child_process`, `exec`, `spawn`, or local command execution.
- No Vercel Sandbox SDK, Firecracker/microVM client, or container runtime integration.
- No network calls, repository archive downloads, or dev-server HTTP probing.
- No new npm dependencies, API routes, background queue workers, UI components, database migrations, or environment variables.
- No integration into `runPullRequestAnalysis` or the decision engine.
