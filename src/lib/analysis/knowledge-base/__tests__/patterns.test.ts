/**
 * Unit tests for pure failure knowledge base pattern helpers.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/lib/analysis/knowledge-base/__tests__/patterns.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildPatternKey,
  deriveFailureGlob,
  globToRegExp,
  summarizeLikelihood,
} from "@/lib/analysis/knowledge-base";

describe("deriveFailureGlob", () => {
  it("derives directory glob for nested source files", () => {
    assert.equal(
      deriveFailureGlob("src/app/api/x/route.ts"),
      "src/app/api/x/**",
    );
    assert.equal(deriveFailureGlob("src/services/auth.ts"), "src/services/**");
  });

  it("keeps root files as exact file paths", () => {
    assert.equal(deriveFailureGlob("package.json"), "package.json");
    assert.equal(deriveFailureGlob("./Dockerfile"), "Dockerfile");
    assert.equal(deriveFailureGlob("/tsconfig.json"), "tsconfig.json");
  });

  it("uses <dir>/*.sql for sql files under a migrations folder", () => {
    assert.equal(
      deriveFailureGlob("supabase/migrations/009_knowledge_base.sql"),
      "supabase/migrations/*.sql",
    );
    assert.equal(
      deriveFailureGlob("migrations/001_initial.sql"),
      "migrations/*.sql",
    );
    assert.equal(
      deriveFailureGlob("db/Migrations/2026/002_fix.SQL"),
      "db/Migrations/2026/*.sql",
    );
  });

  it("does not apply *.sql rule to non-sql files or sql outside migrations", () => {
    assert.equal(deriveFailureGlob("supabase/migrations/README.md"), "supabase/migrations/**");
    assert.equal(deriveFailureGlob("src/queries/report.sql"), "src/queries/**");
  });

  it("normalizes backslashes and strips leading ./ and /", () => {
    assert.equal(
      deriveFailureGlob(".\\src\\app\\api\\x\\route.ts"),
      "src/app/api/x/**",
    );
    assert.equal(
      deriveFailureGlob("///./src/app/api/x/route.ts"),
      "src/app/api/x/**",
    );
  });

  it("caps output length at 500 characters", () => {
    const deepDir = Array.from({ length: 60 }, (_, i) => `segment_${i}_abcdefgh`).join("/");
    const glob = deriveFailureGlob(`${deepDir}/file.ts`);
    assert.ok(glob.length <= 500, `expected <= 500 chars, got ${glob.length}`);
    assert.ok(glob.endsWith("/**"));

    const longRoot = `${"a".repeat(600)}.json`;
    assert.equal(deriveFailureGlob(longRoot).length, 500);
  });
});

describe("buildPatternKey", () => {
  it("returns a stable 64-char sha256 hex digest", () => {
    const key1 = buildPatternKey({
      pathGlob: "src/app/api/x/**",
      fileCategory: "backend",
      findingCategory: "SECURITY",
    });
    const key2 = buildPatternKey({
      pathGlob: "src/app/api/x/**",
      fileCategory: "backend",
      findingCategory: "SECURITY",
    });
    assert.equal(key1, key2);
    assert.match(key1, /^[0-9a-f]{64}$/);
  });

  it("is case-insensitive across all inputs", () => {
    const lower = buildPatternKey({
      pathGlob: "src/app/api/x/**",
      fileCategory: "backend",
      findingCategory: "security",
    });
    const upper = buildPatternKey({
      pathGlob: "SRC/APP/API/X/**",
      fileCategory: "BACKEND",
      findingCategory: "SECURITY",
    });
    assert.equal(lower, upper);
  });

  it("produces distinct keys for different categories or globs", () => {
    const a = buildPatternKey({
      pathGlob: "src/app/api/x/**",
      fileCategory: "backend",
      findingCategory: "SECURITY",
    });
    const b = buildPatternKey({
      pathGlob: "src/app/api/x/**",
      fileCategory: "backend",
      findingCategory: "DATABASE",
    });
    assert.notEqual(a, b);
  });
});

describe("globToRegExp", () => {
  it("matches src/** against nested paths", () => {
    const re = globToRegExp("src/**");
    assert.equal(re.test("src/a/b.ts"), true);
    assert.equal(re.test("src/a.ts"), true);
    assert.equal(re.test("other/src/a/b.ts"), false);
  });

  it("matches *.ts only at a single path level", () => {
    const re = globToRegExp("*.ts");
    assert.equal(re.test("a.ts"), true);
    assert.equal(re.test("a/b.ts"), false);
  });

  it("matches **/x.sql at root and nested paths", () => {
    const re = globToRegExp("**/x.sql");
    assert.equal(re.test("x.sql"), true);
    assert.equal(re.test("db/x.sql"), true);
    assert.equal(re.test("a/b/c/x.sql"), true);
    assert.equal(re.test("db/yx.sql"), false);
  });

  it("escapes regex metacharacters like dot", () => {
    const re = globToRegExp("a.b");
    assert.equal(re.test("a.b"), true);
    assert.equal(re.test("axb"), false);
  });

  it("supports ? as a single non-slash character", () => {
    const re = globToRegExp("src/?.ts");
    assert.equal(re.test("src/a.ts"), true);
    assert.equal(re.test("src/ab.ts"), false);
    assert.equal(re.test("src//.ts"), false);
  });
});

describe("summarizeLikelihood", () => {
  it("computes Laplace-smoothed likelihood rounded to 3 decimals", () => {
    assert.equal(summarizeLikelihood(0, 0), 0.5);
    assert.equal(summarizeLikelihood(1, 0), 0.667);
    assert.equal(summarizeLikelihood(0, 1), 0.333);
    assert.equal(summarizeLikelihood(3, 1), 0.667);
  });
});
