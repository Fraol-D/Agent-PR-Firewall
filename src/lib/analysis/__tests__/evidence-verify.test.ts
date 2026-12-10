/**
 * Unit tests for deterministic finding evidence verification.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/lib/analysis/__tests__/evidence-verify.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { verifyFindingEvidence } from "@/lib/analysis/evidence-verify";
import type { ChangedFileEvidence } from "@/lib/analysis/types";

function makeChangedFile(
  overrides: Partial<ChangedFileEvidence> & { path: string },
): ChangedFileEvidence {
  return {
    previousPath: null,
    status: "modified",
    additions: 5,
    deletions: 1,
    category: "backend",
    isBinary: false,
    excludedFromAi: false,
    excludeReason: null,
    patchExcerpt: null,
    ...overrides,
  };
}

describe("verifyFindingEvidence", () => {
  it("returns verified when all extracted tokens match case-sensitively", () => {
    const patch = [
      "@@ -10,4 +12,6 @@ export async function GET(req: Request) {",
      "  const url = new URL(req.url);",
      "- const client = await createClient();",
      "+ const admin = createAdminClient();",
      '+ const role = req.headers.get("x-admin-role");',
      "+ const rows = await admin.from('analysis_findings').select(user_id);",
      "  return Response.json(rows);",
    ].join("\n");

    const result = verifyFindingEvidence(
      {
        title: "Admin client query bypasses RLS",
        affectedFiles: ["src/app/api/x/route.ts"],
        evidence:
          "In src/app/api/x/route.ts, `createAdminClient()` reads req.headers.get(\"x-admin-role\") and queries 'analysis_findings' using user_id.",
      },
      [makeChangedFile({ path: "src/app/api/x/route.ts", patchExcerpt: patch })],
    );

    assert.equal(result.status, "verified");
    assert.equal(result.file, "src/app/api/x/route.ts");
    assert.deepEqual(result.missingTokens, []);
    assert.ok(result.matchedTokens.includes("createAdminClient()"));
    assert.ok(result.matchedTokens.includes("x-admin-role"));
    assert.ok(result.matchedTokens.includes("analysis_findings"));
    assert.ok(result.matchedTokens.includes("req.headers.get("));
    assert.ok(result.matchedTokens.includes("user_id"));
    assert.ok(result.snippet !== null);
    assert.ok(result.snippet.includes("+ const admin = createAdminClient();"));
    assert.equal(result.lines, "12-16");
    assert.match(result.reason, /matched/i);
  });

  it("returns partial when some tokens match and others do not (case-sensitive)", () => {
    const patch = [
      "@@ -1,3 +1,5 @@",
      " export function checkAuth(userId: string) {",
      "   const existing = verifySession(userId);",
      "+  const admin = createAdminClient();",
      "+  return admin;",
      " }",
    ].join("\n");

    const result = verifyFindingEvidence(
      {
        title: "Unscoped admin call",
        affectedFiles: ["src/lib/auth.ts"],
        evidence:
          "Calls `createAdminClient()` and `CreateAdminClient()` without `enforceTenantCheck`.",
      },
      [makeChangedFile({ path: "src/lib/auth.ts", patchExcerpt: patch })],
    );

    assert.equal(result.status, "partial");
    assert.equal(result.file, "src/lib/auth.ts");
    assert.deepEqual(result.matchedTokens, ["createAdminClient()"]);
    assert.deepEqual(result.missingTokens, [
      "CreateAdminClient()",
      "enforceTenantCheck",
    ]);
    assert.ok(result.snippet?.includes("+  const admin = createAdminClient();"));
    assert.equal(result.lines, "1-5");
    assert.match(result.reason, /1 of 3/);
  });

  it("returns unverified when extracted tokens are absent from the patch", () => {
    const patch = [
      "@@ -5,2 +5,3 @@",
      " export const safeValue = 1;",
      "+export const anotherValue = 2;",
    ].join("\n");

    const result = verifyFindingEvidence(
      {
        title: "Missing token check",
        affectedFiles: ["src/lib/config.ts"],
        evidence:
          "Calls `dangerouslySetInnerHTML` and `exec_shell()` with userInput.",
      },
      [makeChangedFile({ path: "src/lib/config.ts", patchExcerpt: patch })],
    );

    assert.equal(result.status, "unverified");
    assert.equal(result.file, "src/lib/config.ts");
    assert.equal(result.snippet, null);
    assert.equal(result.lines, null);
    assert.deepEqual(result.matchedTokens, []);
    assert.deepEqual(result.missingTokens, [
      "dangerouslySetInnerHTML",
      "exec_shell()",
      "userInput",
    ]);
    assert.match(result.reason, /none/i);
  });

  it("returns unverified when cited file is not part of this change", () => {
    const result = verifyFindingEvidence(
      {
        title: "Unrelated file cited",
        affectedFiles: ["src/lib/missing.ts"],
        evidence: "Uses `createAdminClient()`",
      },
      [
        makeChangedFile({
          path: "src/lib/other.ts",
          patchExcerpt: "@@ -1,1 +1,2 @@\n+const x = createAdminClient();",
        }),
      ],
    );

    assert.equal(result.status, "unverified");
    assert.equal(result.file, null);
    assert.equal(result.snippet, null);
    assert.equal(result.lines, null);
    assert.deepEqual(result.matchedTokens, []);
    assert.deepEqual(result.missingTokens, []);
    assert.equal(result.reason, "cited file is not part of this change");
  });

  it("returns unavailable when candidate file has no patchExcerpt", () => {
    const binaryResult = verifyFindingEvidence(
      {
        title: "Binary asset changed",
        affectedFiles: ["public/logo.png"],
        evidence: "Image header `PNG` updated",
      },
      [
        makeChangedFile({
          path: "public/logo.png",
          isBinary: true,
          excludedFromAi: true,
          excludeReason: "Binary or media file",
          patchExcerpt: null,
        }),
      ],
    );

    assert.equal(binaryResult.status, "unavailable");
    assert.equal(binaryResult.file, "public/logo.png");
    assert.equal(binaryResult.snippet, null);
    assert.equal(binaryResult.lines, null);
    assert.match(binaryResult.reason, /binary/i);

    const excludedResult = verifyFindingEvidence(
      {
        title: "Lockfile changed",
        affectedFiles: ["package-lock.json"],
        evidence: "Dependency `lodash` bumped",
      },
      [
        makeChangedFile({
          path: "package-lock.json",
          excludedFromAi: true,
          excludeReason: "Lockfile excluded to reduce noise/cost",
          patchExcerpt: "",
        }),
      ],
    );

    assert.equal(excludedResult.status, "unavailable");
    assert.equal(excludedResult.file, "package-lock.json");
    assert.match(excludedResult.reason, /Lockfile excluded/);
  });

  it("returns unverified when no verifiable tokens can be extracted", () => {
    const patch = "@@ -1,1 +1,2 @@\n+const x = 1;";

    const proseOnly = verifyFindingEvidence(
      {
        title: "Vague concern",
        affectedFiles: ["src/app/api/x/route.ts"],
        evidence:
          "The handler doesn't check the user's permissions in src/app/api/x/route.ts.",
      },
      [makeChangedFile({ path: "src/app/api/x/route.ts", patchExcerpt: patch })],
    );

    assert.equal(proseOnly.status, "unverified");
    assert.equal(proseOnly.file, "src/app/api/x/route.ts");
    assert.equal(proseOnly.snippet, null);
    assert.equal(proseOnly.lines, null);
    assert.deepEqual(proseOnly.matchedTokens, []);
    assert.deepEqual(proseOnly.missingTokens, []);
    assert.match(proseOnly.reason, /no verifiable/i);

    const pathOnly = verifyFindingEvidence(
      {
        title: "Path only",
        affectedFiles: ["src/lib/user_auth/route.ts"],
        evidence: "`./src/lib/user_auth/route.ts`",
      },
      [
        makeChangedFile({
          path: "src/lib/user_auth/route.ts",
          patchExcerpt: patch,
        }),
      ],
    );

    assert.equal(pathOnly.status, "unverified");
    assert.deepEqual(pathOnly.matchedTokens, []);
    assert.deepEqual(pathOnly.missingTokens, []);
  });

  it("normalizes leading ./ and / when matching paths and ignoring the file path itself", () => {
    const patch = [
      "@@ -1,2 +1,3 @@",
      " export async function GET() {",
      "+  return loadUserData();",
      " }",
    ].join("\n");

    const result = verifyFindingEvidence(
      {
        title: "Dynamic route issue",
        affectedFiles: ["./src/app/api/[id]/route.ts"],
        evidence:
          "In /src/app/api/[id]/route.ts:2, loadUserData() is called directly.",
      },
      [
        makeChangedFile({
          path: "/src/app/api/[id]/route.ts",
          patchExcerpt: patch,
        }),
      ],
    );

    assert.equal(result.status, "verified");
    assert.equal(result.file, "/src/app/api/[id]/route.ts");
    assert.deepEqual(result.matchedTokens, ["loadUserData("]);
    assert.deepEqual(result.missingTokens, []);
  });

  it("caps extracted tokens at 12", () => {
    const tokens = Array.from({ length: 15 }, (_, i) => `token_item_${i + 1}`);
    const patch = `@@ -1,1 +1,16 @@\n${tokens.map((t) => `+const ${t} = 1;`).join("\n")}`;

    const result = verifyFindingEvidence(
      {
        title: "Many tokens",
        affectedFiles: ["src/many.ts"],
        evidence: tokens.map((t) => `\`${t}\``).join(", "),
      },
      [makeChangedFile({ path: "src/many.ts", patchExcerpt: patch })],
    );

    assert.equal(result.status, "verified");
    assert.equal(result.matchedTokens.length, 12);
    assert.equal(result.missingTokens.length, 0);
  });

  it("enforces snippet caps of max 6 diff lines and max 400 chars and prefers +/- lines", () => {
    const manyLinesPatch = [
      "@@ -1,12 +1,14 @@",
      " const targetToken = 'context-first';",
      " const line2 = 2;",
      " const line3 = 3;",
      " const line4 = 4;",
      " const line5 = 5;",
      " const line6 = 6;",
      " const line7 = 7;",
      "+const targetToken = 'changed-line';",
      "+const line9 = 9;",
      " const line10 = 10;",
      " const line11 = 11;",
      " const line12 = 12;",
    ].join("\n");

    const multi = verifyFindingEvidence(
      {
        title: "Large hunk",
        affectedFiles: ["src/big.ts"],
        evidence: "Modifies `targetToken`",
      },
      [makeChangedFile({ path: "src/big.ts", patchExcerpt: manyLinesPatch })],
    );

    assert.equal(multi.status, "verified");
    assert.ok(multi.snippet !== null);
    assert.ok(multi.snippet.split("\n").length <= 6);
    assert.ok(multi.snippet.length <= 400);
    assert.ok(multi.snippet.includes("+const targetToken = 'changed-line';"));

    const longLine = `+const ${"x".repeat(250)} = findNeedleToken(${"y".repeat(250)});`;
    const longPatch = `@@ -1,1 +1,2 @@\n ${"a".repeat(120)}\n${longLine}\n ${"b".repeat(120)}`;

    const capped = verifyFindingEvidence(
      {
        title: "Long line",
        affectedFiles: ["src/long.ts"],
        evidence: "Calls `findNeedleToken`",
      },
      [makeChangedFile({ path: "src/long.ts", patchExcerpt: longPatch })],
    );

    assert.equal(capped.status, "verified");
    assert.ok(capped.snippet !== null);
    assert.ok(capped.snippet.length <= 400);
    assert.ok(capped.snippet.split("\n").length <= 6);
    assert.ok(capped.snippet.includes("findNeedleToken"));
  });

  it("derives new-file line range from nearest preceding hunk header and returns null when undeterminable", () => {
    const multiHunkPatch = [
      "@@ -1,3 +1,3 @@",
      " const first = 1;",
      "-const old = 2;",
      "+const updated = 2;",
      "@@ -40,4 +45,5 @@ function secondHunk() {",
      "  const keepA = 1;",
      "- const removedA = 2;",
      "- const removedB = 3;",
      "+ const targetCall = invokeDanger();",
      "  const keepB = 4;",
    ].join("\n");

    const fromSecondHunk = verifyFindingEvidence(
      {
        title: "Second hunk",
        affectedFiles: ["src/hunks.ts"],
        evidence: "Calls `invokeDanger()`",
      },
      [makeChangedFile({ path: "src/hunks.ts", patchExcerpt: multiHunkPatch })],
    );

    assert.equal(fromSecondHunk.status, "verified");
    // New file lines in second hunk: keepA=45, removedA(skip), removedB(skip), targetCall=46, keepB=47
    assert.equal(fromSecondHunk.lines, "45-47");
    assert.equal(fromSecondHunk.snippet?.includes("@@"), false);

    const noHeaderPatch = [
      " const a = 1;",
      "+const b = rawHelperCall();",
    ].join("\n");

    const noHeader = verifyFindingEvidence(
      {
        title: "No hunk header",
        affectedFiles: ["src/no-header.ts"],
        evidence: "Calls `rawHelperCall()`",
      },
      [makeChangedFile({ path: "src/no-header.ts", patchExcerpt: noHeaderPatch })],
    );

    assert.equal(noHeader.status, "verified");
    assert.equal(noHeader.lines, null);
    assert.ok(noHeader.snippet?.includes("+const b = rawHelperCall();"));

    const pureDeletionPatch = [
      "@@ -10,2 +10,0 @@",
      "-const droppedGuard = checkAccess();",
      "-return droppedGuard;",
    ].join("\n");

    const pureDeletion = verifyFindingEvidence(
      {
        title: "Deleted guard",
        affectedFiles: ["src/deleted.ts"],
        evidence: "Removed `droppedGuard`",
      },
      [
        makeChangedFile({
          path: "src/deleted.ts",
          patchExcerpt: pureDeletionPatch,
        }),
      ],
    );

    assert.equal(pureDeletion.status, "verified");
    assert.equal(pureDeletion.lines, null);
    assert.ok(pureDeletion.snippet?.includes("-const droppedGuard = checkAccess();"));
  });

  it("handles empty and malformed inputs without throwing", () => {
    const emptyRes = verifyFindingEvidence(
      { title: "", evidence: "", affectedFiles: [] },
      [],
    );
    assert.equal(emptyRes.status, "unverified");
    assert.equal(emptyRes.reason, "cited file is not part of this change");

    const oddRes = verifyFindingEvidence(
      {
        title: null as unknown as string,
        evidence: undefined as unknown as string,
        affectedFiles: [null as unknown as string, "   "],
      },
      null as unknown as ChangedFileEvidence[],
    );
    assert.equal(oddRes.status, "unverified");
    assert.equal(oddRes.file, null);

    const oddPatchRes = verifyFindingEvidence(
      {
        title: "Weird",
        evidence: "Calls `my_fn()`",
        affectedFiles: ["src/a.ts"],
      },
      [
        makeChangedFile({
          path: "src/a.ts",
          patchExcerpt: "   \n  ",
        }),
      ],
    );
    assert.equal(oddPatchRes.status, "unavailable");
  });
});
