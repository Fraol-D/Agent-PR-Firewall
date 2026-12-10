/**
 * Pure, side-effect-free sandbox execution planner (SB1).
 *
 * Inspects a repository's parsed `package.json`, file paths, and PR changed
 * paths to produce a deterministic execution plan for a future isolated
 * sandbox runner. Performs NO code execution, NO filesystem/network I/O, and
 * NO environment access.
 */

export type SandboxCommandKind =
  | "install"
  | "typecheck"
  | "lint"
  | "test"
  | "build"
  | "dev";

export type SandboxPackageManager = "npm" | "pnpm" | "yarn" | "bun";

export type SandboxBlockerCode =
  | "lifecycle_script"
  | "suspicious_script"
  | "no_package_json"
  | "unsupported_package_manager"
  | "invalid_package_json";

export interface SandboxCommand {
  kind: SandboxCommandKind;
  /** Argv array (never a shell string); only references fixed script names. */
  command: string[];
  script: string | null;
  reason: string;
}

export interface SandboxBlocker {
  code: SandboxBlockerCode;
  message: string;
  script?: string;
}

export interface SandboxDevServerPlan {
  command: string[];
  script: string;
  expectedPort: number | null;
}

export interface SandboxLimits {
  installTimeoutSec: number;
  stepTimeoutSec: number;
  devServerReadyTimeoutSec: number;
  maxOutputBytes: number;
  networkDuringRun: "none";
}

export interface SandboxPlan {
  packageManager: SandboxPackageManager | null;
  commands: SandboxCommand[];
  devServer: SandboxDevServerPlan | null;
  blockers: SandboxBlocker[];
  runnable: boolean;
  limits: SandboxLimits;
  notes: string[];
}

export interface SandboxPlanInput {
  packageJson: unknown;
  /** Repository file paths, used to detect lockfiles. */
  filePaths: string[];
  changedPaths: string[];
}

export const SANDBOX_LIMITS: Readonly<SandboxLimits> = Object.freeze({
  installTimeoutSec: 300,
  stepTimeoutSec: 300,
  devServerReadyTimeoutSec: 60,
  maxOutputBytes: 200_000,
  networkDuringRun: "none",
});

const SUPPORTED_PACKAGE_MANAGERS: ReadonlySet<SandboxPackageManager> = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
]);

const LIFECYCLE_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "prepare",
  "prepublish",
] as const;

const TYPECHECK_SCRIPT_CANDIDATES = [
  "typecheck",
  "type-check",
  "tsc",
] as const;

const DEV_SCRIPT_CANDIDATES = ["dev", "start"] as const;

const RUNNABLE_STEP_KINDS: ReadonlySet<SandboxCommandKind> = new Set([
  "typecheck",
  "lint",
  "test",
  "build",
]);

const FATAL_BLOCKER_CODES: ReadonlySet<SandboxBlockerCode> = new Set([
  "invalid_package_json",
  "no_package_json",
  "unsupported_package_manager",
]);

/**
 * High-risk shell patterns that disqualify a planned script from execution.
 * Kept stateless (no `/g` flag) for deterministic evaluation.
 */
const SUSPICIOUS_SCRIPT_PATTERN =
  /(curl|wget|nc |ncat|ssh |scp |sudo|rm\s+-rf\s+(\/|~|\$HOME)|chmod\s+[0-7]*7|\|\s*(sh|bash)|base64\s+-d|eval\s|\/dev\/tcp|powershell|Invoke-WebRequest)/i;

const NPM_DEFAULT_TEST_PLACEHOLDER = /no test specified/i;

const DOC_PATH_PATTERN =
  /(^|\/)(docs?|documentation)(\/|$)|(^|\/)(readme|changelog|license|contributing|authors|notice)(\.[^/]+)?$|\.(md|mdx|markdown|txt|rst|adoc)$/i;

const TEST_PATH_PATTERN =
  /(^|\/)(__tests__|tests?|specs?|e2e|cypress|playwright)(\/|$)|(\.|_)(test|spec)\.[^./]+$/i;

const LONG_PORT_FLAG_PATTERN =
  /(?:^|\s)--port(?:=|\s+)['"]?(\d+)['"]?(?=\s|$|[;&|])/;
const SHORT_PORT_FLAG_PATTERN =
  /(?:^|\s)-p\s+['"]?(\d+)['"]?(?=\s|$|[;&|])/;
const ENV_PORT_PATTERN =
  /(?:^|[\s;&|])PORT=['"]?(\d+)['"]?(?=\s|$|[;&|])/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeRepoPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "");
}

function toNormalizedStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const normalized = normalizeRepoPath(item.trim());
      if (normalized.length > 0) {
        result.push(normalized);
      }
    }
  }
  return result;
}

function readScriptsMap(pkg: Record<string, unknown>): Map<string, string> {
  const result = new Map<string, string>();
  const rawScripts = hasOwn(pkg, "scripts") ? pkg.scripts : undefined;
  if (!isPlainObject(rawScripts)) return result;

  for (const key of Object.keys(rawScripts)) {
    const val = rawScripts[key];
    if (typeof val === "string" && val.trim().length > 0) {
      result.set(key, val);
    }
  }
  return result;
}

function hasDependency(pkg: Record<string, unknown>, depName: string): boolean {
  for (const field of ["dependencies", "devDependencies"] as const) {
    const rawDeps = hasOwn(pkg, field) ? pkg[field] : undefined;
    if (isPlainObject(rawDeps) && hasOwn(rawDeps, depName)) {
      return true;
    }
  }
  return false;
}

function detectDeclaredUnsupportedPackageManager(
  pkg: Record<string, unknown>,
): string | null {
  const raw = hasOwn(pkg, "packageManager") ? pkg.packageManager : undefined;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const pmName = trimmed.split("@")[0]?.trim().toLowerCase() ?? "";
  if (pmName.length === 0) return null;

  if (!SUPPORTED_PACKAGE_MANAGERS.has(pmName as SandboxPackageManager)) {
    return pmName;
  }
  return null;
}

interface LockfileSelection {
  packageManager: SandboxPackageManager;
  installCommand: SandboxCommand;
  notes: string[];
}

function detectPackageManagerFromLockfiles(
  filePaths: string[],
): LockfileSelection {
  const pathSet = new Set(filePaths);
  const detectedLockfiles: Array<{
    file: string;
    pm: SandboxPackageManager;
    argv: string[];
  }> = [];

  if (pathSet.has("pnpm-lock.yaml")) {
    detectedLockfiles.push({
      file: "pnpm-lock.yaml",
      pm: "pnpm",
      argv: ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"],
    });
  }
  if (pathSet.has("yarn.lock")) {
    detectedLockfiles.push({
      file: "yarn.lock",
      pm: "yarn",
      argv: ["yarn", "install", "--frozen-lockfile", "--ignore-scripts"],
    });
  }
  if (pathSet.has("bun.lock") || pathSet.has("bun.lockb")) {
    const bunFile = pathSet.has("bun.lock") ? "bun.lock" : "bun.lockb";
    detectedLockfiles.push({
      file: bunFile,
      pm: "bun",
      argv: ["bun", "install", "--frozen-lockfile", "--ignore-scripts"],
    });
  }
  if (pathSet.has("package-lock.json")) {
    detectedLockfiles.push({
      file: "package-lock.json",
      pm: "npm",
      argv: ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
    });
  }

  const notes: string[] = [];

  if (detectedLockfiles.length === 0) {
    notes.push(
      "No lockfile detected; defaulting to npm install with --ignore-scripts (non-frozen).",
    );
    return {
      packageManager: "npm",
      installCommand: {
        kind: "install",
        command: [
          "npm",
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
        ],
        script: null,
        reason:
          "Install dependencies with npm (no lockfile found; lifecycle scripts disabled).",
      },
      notes,
    };
  }

  const chosen = detectedLockfiles[0];
  if (detectedLockfiles.length > 1) {
    const allFiles = detectedLockfiles.map((entry) => entry.file).join(", ");
    notes.push(
      `Multiple lockfiles detected (${allFiles}); selected ${chosen.pm} from ${chosen.file}.`,
    );
  }

  return {
    packageManager: chosen.pm,
    installCommand: {
      kind: "install",
      command: chosen.argv,
      script: null,
      reason: `Install dependencies using ${chosen.pm} from ${chosen.file} with lifecycle scripts disabled.`,
    },
    notes,
  };
}

function areOnlyDocsOrTestsChanged(changedPaths: string[]): boolean {
  if (changedPaths.length === 0) return false;
  return changedPaths.every(
    (filePath) =>
      DOC_PATH_PATTERN.test(filePath) || TEST_PATH_PATTERN.test(filePath),
  );
}

function parseValidPort(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return null;
  }
  return parsed;
}

function parseExpectedPort(
  scriptText: string,
  pkg: Record<string, unknown>,
): number | null {
  const longFlagMatch = LONG_PORT_FLAG_PATTERN.exec(scriptText);
  const longPort = parseValidPort(longFlagMatch?.[1]);
  if (longPort !== null) return longPort;

  const shortFlagMatch = SHORT_PORT_FLAG_PATTERN.exec(scriptText);
  const shortPort = parseValidPort(shortFlagMatch?.[1]);
  if (shortPort !== null) return shortPort;

  const envMatch = ENV_PORT_PATTERN.exec(scriptText);
  const envPort = parseValidPort(envMatch?.[1]);
  if (envPort !== null) return envPort;

  if (hasDependency(pkg, "next")) return 3000;
  if (hasDependency(pkg, "vite")) return 5173;
  return null;
}

function makeUnrunnablePlan(
  blocker: SandboxBlocker,
  notes: string[] = [],
): SandboxPlan {
  return {
    packageManager: null,
    commands: [],
    devServer: null,
    blockers: [blocker],
    runnable: false,
    limits: { ...SANDBOX_LIMITS },
    notes,
  };
}

/**
 * Produce a deterministic, side-effect-free sandbox execution plan from
 * repository metadata. Never throws.
 */
export function planSandboxRun(input: SandboxPlanInput): SandboxPlan {
  try {
    if (!isPlainObject(input)) {
      return makeUnrunnablePlan({
        code: "invalid_package_json",
        message: "Sandbox planner input must be an object.",
      });
    }

    const rawPackageJson = hasOwn(input, "packageJson")
      ? input.packageJson
      : undefined;

    if (rawPackageJson === undefined) {
      return makeUnrunnablePlan({
        code: "no_package_json",
        message: "No package.json was provided; cannot plan sandbox execution.",
      });
    }

    if (!isPlainObject(rawPackageJson)) {
      return makeUnrunnablePlan({
        code: "invalid_package_json",
        message: "package.json must be a valid JSON object.",
      });
    }

    const pkg = rawPackageJson;
    const unsupportedPm = detectDeclaredUnsupportedPackageManager(pkg);
    if (unsupportedPm !== null) {
      return makeUnrunnablePlan({
        code: "unsupported_package_manager",
        message: `Declared package manager "${unsupportedPm}" is not supported by the sandbox runner.`,
      });
    }

    const filePaths = toNormalizedStringArray(
      hasOwn(input, "filePaths") ? input.filePaths : undefined,
    );
    const changedPaths = toNormalizedStringArray(
      hasOwn(input, "changedPaths") ? input.changedPaths : undefined,
    );

    const { packageManager, installCommand, notes } =
      detectPackageManagerFromLockfiles(filePaths);

    const scripts = readScriptsMap(pkg);
    const blockers: SandboxBlocker[] = [];

    // Flag lifecycle scripts; installs run with --ignore-scripts so they are skipped.
    for (const lifecycleName of LIFECYCLE_SCRIPTS) {
      if (scripts.has(lifecycleName)) {
        blockers.push({
          code: "lifecycle_script",
          script: lifecycleName,
          message: `Package defines lifecycle script "${lifecycleName}"; install uses --ignore-scripts so it is skipped.`,
        });
      }
    }

    const commands: SandboxCommand[] = [installCommand];

    const addVerificationStep = (
      kind: Exclude<SandboxCommandKind, "install" | "dev">,
      scriptName: string,
      scriptBody: string,
      reason: string,
    ): void => {
      if (SUSPICIOUS_SCRIPT_PATTERN.test(scriptBody)) {
        blockers.push({
          code: "suspicious_script",
          script: scriptName,
          message: `Script "${scriptName}" matches a suspicious command pattern and was removed from the plan.`,
        });
        return;
      }
      commands.push({
        kind,
        command: [packageManager, "run", scriptName],
        script: scriptName,
        reason,
      });
    };

    // 1. typecheck (first matching alias in deterministic priority order)
    for (const candidate of TYPECHECK_SCRIPT_CANDIDATES) {
      const body = scripts.get(candidate);
      if (body !== undefined) {
        addVerificationStep(
          "typecheck",
          candidate,
          body,
          `Run static typecheck via package script "${candidate}".`,
        );
        break;
      }
    }

    // 2. lint
    const lintBody = scripts.get("lint");
    if (lintBody !== undefined) {
      addVerificationStep(
        "lint",
        "lint",
        lintBody,
        'Run linter via package script "lint".',
      );
    }

    // 3. test (skip npm's default "no test specified" placeholder)
    const testBody = scripts.get("test");
    if (testBody !== undefined) {
      if (NPM_DEFAULT_TEST_PLACEHOLDER.test(testBody)) {
        notes.push(
          'Skipped "test" script because it contains the default npm placeholder ("no test specified").',
        );
      } else {
        addVerificationStep(
          "test",
          "test",
          testBody,
          'Run test suite via package script "test".',
        );
      }
    }

    // 4. build (skip when changed paths only touch docs/markdown/tests)
    const buildBody = scripts.get("build");
    if (buildBody !== undefined) {
      if (areOnlyDocsOrTestsChanged(changedPaths)) {
        notes.push(
          'Skipped "build" script because changed paths only touch documentation or tests.',
        );
      } else {
        addVerificationStep(
          "build",
          "build",
          buildBody,
          'Run production build via package script "build".',
        );
      }
    }

    // Dev server plan ('dev' preferred, else 'start')
    let devServer: SandboxDevServerPlan | null = null;
    for (const candidate of DEV_SCRIPT_CANDIDATES) {
      const body = scripts.get(candidate);
      if (body !== undefined) {
        if (SUSPICIOUS_SCRIPT_PATTERN.test(body)) {
          blockers.push({
            code: "suspicious_script",
            script: candidate,
            message: `Dev server script "${candidate}" matches a suspicious command pattern and was removed from the plan.`,
          });
        } else {
          devServer = {
            command: [packageManager, "run", candidate],
            script: candidate,
            expectedPort: parseExpectedPort(body, pkg),
          };
        }
        break;
      }
    }

    const hasFatalBlocker = blockers.some((b) =>
      FATAL_BLOCKER_CODES.has(b.code),
    );
    const hasVerificationStep = commands.some((c) =>
      RUNNABLE_STEP_KINDS.has(c.kind),
    );
    const runnable = !hasFatalBlocker && hasVerificationStep;

    if (!hasVerificationStep) {
      notes.push(
        "No runnable verification scripts (typecheck, lint, test, build) remain in the plan.",
      );
    }

    return {
      packageManager,
      commands,
      devServer,
      blockers,
      runnable,
      limits: { ...SANDBOX_LIMITS },
      notes,
    };
  } catch {
    return makeUnrunnablePlan({
      code: "invalid_package_json",
      message: "Failed to inspect package.json safely.",
    });
  }
}
