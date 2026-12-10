/**
 * API route tests for /api/analysis/[id]/outcomes.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/app/api/analysis/__tests__/outcomes-route.test.ts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { User } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";
import type { FindingOutcome } from "@/services/knowledge-base";
import type { ServiceResult } from "@/types/domain";

interface ResolveResult {
  url: string;
  shortCircuit?: boolean;
}

interface LoadResult {
  format: string;
  source?: string | ArrayBufferView;
  shortCircuit?: boolean;
}

interface RegisteredHooks {
  deregister?: () => void;
}

interface ModuleRegisterHooks {
  resolve?: (
    specifier: string,
    context: { parentURL?: string },
    nextResolve: (
      specifier: string,
      context?: { parentURL?: string },
    ) => ResolveResult,
  ) => ResolveResult;
  load?: (
    url: string,
    context: { format?: string },
    nextLoad: (url: string, context?: { format?: string }) => LoadResult,
  ) => LoadResult;
}

type RegisterHooksFn = (hooks: ModuleRegisterHooks) => RegisteredHooks;

interface RecordCall {
  userId: string;
  analysisId: string;
  findingId: string | null;
  outcome: FindingOutcome;
  reason?: string | null;
}

interface ListCall {
  userId: string;
  analysisId: string;
}

interface MockTestState {
  sessionUser: User | null;
  adminClientConfigured: boolean;
  recordCalls: RecordCall[];
  listCalls: ListCall[];
  recordResult: ServiceResult<{ outcomeId: string; patternIds: string[] }>;
  listResult: ServiceResult<Record<string, FindingOutcome>>;
}

const MOCK_STATE_KEY = "__verisOutcomesRouteTestState__";
const SRC_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

function createDefaultMockState(): MockTestState {
  return {
    sessionUser: null,
    adminClientConfigured: true,
    recordCalls: [],
    listCalls: [],
    recordResult: {
      ok: true,
      data: {
        outcomeId: "outcome-1",
        patternIds: ["pattern-1"],
      },
    },
    listResult: {
      ok: true,
      data: {},
    },
  };
}

const mockState: MockTestState = createDefaultMockState();
(globalThis as Record<string, unknown>)[MOCK_STATE_KEY] = mockState;

const MOCK_SPECIFIER_URLS: Record<string, string> = {
  "@/lib/auth/session": "mock:outcomes-session",
  "@/lib/supabase/admin": "mock:outcomes-supabase-admin",
  "@/services/knowledge-base": "mock:outcomes-knowledge-base",
};

const MOCK_SOURCES: Record<string, string> = {
  "mock:outcomes-session": `
const state = globalThis[${JSON.stringify(MOCK_STATE_KEY)}];
export async function getAuthUser() {
  return state.sessionUser;
}
`,
  "mock:outcomes-supabase-admin": `
const state = globalThis[${JSON.stringify(MOCK_STATE_KEY)}];
export function isAdminClientConfigured() {
  return state.adminClientConfigured;
}
`,
  "mock:outcomes-knowledge-base": `
const state = globalThis[${JSON.stringify(MOCK_STATE_KEY)}];
export async function recordFindingOutcome(input) {
  state.recordCalls.push(input);
  return state.recordResult;
}
export async function listFindingOutcomes(userId, analysisId) {
  state.listCalls.push({ userId, analysisId });
  return state.listResult;
}
`,
  "mock:outcomes-next-server": `
export class NextRequest extends Request {}
export class NextResponse extends Response {
  static json(body, init) {
    return Response.json(body, init);
  }
}
`,
};

const moduleApi = nodeModule as unknown as {
  registerHooks?: RegisterHooksFn;
  default?: { registerHooks?: RegisterHooksFn };
};
const registerHooks =
  moduleApi.registerHooks ?? moduleApi.default?.registerHooks;

if (typeof registerHooks !== "function") {
  throw new Error(
    "module.registerHooks is required to run outcomes-route tests (Node.js >= 22.15).",
  );
}

const registeredHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in MOCK_SPECIFIER_URLS) {
      return { url: MOCK_SPECIFIER_URLS[specifier], shortCircuit: true };
    }

    if (specifier === "next/server") {
      try {
        return nextResolve(specifier, context);
      } catch {
        return { url: "mock:outcomes-next-server", shortCircuit: true };
      }
    }

    if (specifier.startsWith("@/")) {
      const relativeTarget = specifier.slice(2);
      const basePath = path.join(SRC_ROOT, relativeTarget);
      const candidates = [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
        path.join(basePath, "index.tsx"),
      ];

      for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return {
            url: pathToFileURL(candidate).href,
            shortCircuit: true,
          };
        }
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url in MOCK_SOURCES) {
      return {
        format: "module",
        source: MOCK_SOURCES[url],
        shortCircuit: true,
      };
    }

    return nextLoad(url, context);
  },
});

const ANALYSIS_ID = "11111111-1111-4111-8111-111111111111";
const FINDING_ID = "22222222-2222-4222-8222-222222222222";

function makeUser(id = "user-1"): User {
  return {
    id,
    aud: "authenticated",
    app_metadata: {},
    user_metadata: {},
    created_at: "2026-01-01T00:00:00.000Z",
  } as unknown as User;
}

function makeGetRequest(): NextRequest {
  return new Request(
    `https://veris.test/api/analysis/${ANALYSIS_ID}/outcomes`,
    { method: "GET" },
  ) as unknown as NextRequest;
}

function makePostRequest(rawBody: string): NextRequest {
  return new Request(
    `https://veris.test/api/analysis/${ANALYSIS_ID}/outcomes`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rawBody,
    },
  ) as unknown as NextRequest;
}

function makeContext(id = ANALYSIS_ID) {
  return { params: Promise.resolve({ id }) };
}

describe("/api/analysis/[id]/outcomes route", () => {
  let GET: (
    request: NextRequest,
    context: { params: Promise<{ id: string }> },
  ) => Promise<Response>;
  let POST: (
    request: NextRequest,
    context: { params: Promise<{ id: string }> },
  ) => Promise<Response>;

  before(async () => {
    const routeMod = await import("@/app/api/analysis/[id]/outcomes/route");
    GET = routeMod.GET;
    POST = routeMod.POST;
  });

  beforeEach(() => {
    Object.assign(mockState, createDefaultMockState());
  });

  after(() => {
    registeredHooks?.deregister?.();
    delete (globalThis as Record<string, unknown>)[MOCK_STATE_KEY];
  });

  it("returns 401 when unauthenticated for both GET and POST", async () => {
    mockState.sessionUser = null;

    const getRes = await GET(makeGetRequest(), makeContext());
    assert.equal(getRes.status, 401);
    assert.deepEqual(await getRes.json(), { error: "Unauthorized" });
    assert.equal(mockState.listCalls.length, 0);

    const postRes = await POST(
      makePostRequest(
        JSON.stringify({ findingId: FINDING_ID, outcome: "confirmed_issue" }),
      ),
      makeContext(),
    );
    assert.equal(postRes.status, 401);
    assert.deepEqual(await postRes.json(), { error: "Unauthorized" });
    assert.equal(mockState.recordCalls.length, 0);
  });

  it("returns 503 when admin client is not configured", async () => {
    mockState.sessionUser = makeUser();
    mockState.adminClientConfigured = false;

    const getRes = await GET(makeGetRequest(), makeContext());
    assert.equal(getRes.status, 503);
    assert.equal(mockState.listCalls.length, 0);

    const postRes = await POST(
      makePostRequest(
        JSON.stringify({ findingId: FINDING_ID, outcome: "confirmed_issue" }),
      ),
      makeContext(),
    );
    assert.equal(postRes.status, 503);
    assert.equal(mockState.recordCalls.length, 0);
  });

  it("returns 400 for invalid JSON body", async () => {
    mockState.sessionUser = makeUser();

    const malformed = await POST(makePostRequest("{not-json"), makeContext());
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: "Invalid JSON body" });

    const arrayBody = await POST(makePostRequest("[]"), makeContext());
    assert.equal(arrayBody.status, 400);
    assert.deepEqual(await arrayBody.json(), { error: "Invalid JSON body" });
    assert.equal(mockState.recordCalls.length, 0);
  });

  it("returns 400 for bad outcome", async () => {
    mockState.sessionUser = makeUser();

    for (const badOutcome of ["invalid_label", "", 123, null, undefined]) {
      const res = await POST(
        makePostRequest(
          JSON.stringify({ findingId: FINDING_ID, outcome: badOutcome }),
        ),
        makeContext(),
      );
      assert.equal(res.status, 400);
    }
    assert.equal(mockState.recordCalls.length, 0);
  });

  it("returns 400 for bad findingId", async () => {
    mockState.sessionUser = makeUser();

    for (const badFindingId of [
      "not-a-uuid",
      "",
      123,
      "22222222-2222-4222-8222-22222222222z",
    ]) {
      const res = await POST(
        makePostRequest(
          JSON.stringify({
            findingId: badFindingId,
            outcome: "confirmed_issue",
          }),
        ),
        makeContext(),
      );
      assert.equal(res.status, 400);
    }

    const omittedFindingId = await POST(
      makePostRequest(JSON.stringify({ outcome: "confirmed_issue" })),
      makeContext(),
    );
    assert.equal(omittedFindingId.status, 400);
    assert.equal(mockState.recordCalls.length, 0);
  });

  it("returns 400 for overlong or non-string reason", async () => {
    mockState.sessionUser = makeUser();

    const overlong = await POST(
      makePostRequest(
        JSON.stringify({
          findingId: FINDING_ID,
          outcome: "false_positive",
          reason: "x".repeat(1001),
        }),
      ),
      makeContext(),
    );
    assert.equal(overlong.status, 400);

    const nonString = await POST(
      makePostRequest(
        JSON.stringify({
          findingId: FINDING_ID,
          outcome: "false_positive",
          reason: 42,
        }),
      ),
      makeContext(),
    );
    assert.equal(nonString.status, 400);
    assert.equal(mockState.recordCalls.length, 0);
  });

  it("returns 503 when service reports kb_unavailable", async () => {
    mockState.sessionUser = makeUser();
    mockState.recordResult = {
      ok: false,
      code: "kb_unavailable",
      error: "Knowledge base migration 009 is not applied yet",
    };

    const res = await POST(
      makePostRequest(
        JSON.stringify({ findingId: FINDING_ID, outcome: "confirmed_issue" }),
      ),
      makeContext(),
    );
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      error: "Knowledge base migration 009 is not applied yet",
      code: "kb_unavailable",
    });
  });

  it("returns 403 when service reports unauthorized and maps other error codes", async () => {
    mockState.sessionUser = makeUser();

    const cases: Array<{ code: string; status: number }> = [
      { code: "unauthorized", status: 403 },
      { code: "not_found", status: 404 },
      { code: "not_ready", status: 409 },
      { code: "invalid", status: 409 },
      { code: "db_error", status: 500 },
    ];

    for (const c of cases) {
      mockState.recordResult = {
        ok: false,
        code: c.code,
        error: `error-${c.code}`,
      };
      const res = await POST(
        makePostRequest(
          JSON.stringify({ findingId: FINDING_ID, outcome: "confirmed_issue" }),
        ),
        makeContext(),
      );
      assert.equal(res.status, c.status, `expected ${c.code} -> ${c.status}`);
      assert.deepEqual(await res.json(), {
        error: `error-${c.code}`,
        code: c.code,
      });
    }
  });

  it("returns 200 on POST success and passes the right args to recordFindingOutcome", async () => {
    mockState.sessionUser = makeUser("reviewer-42");
    mockState.recordResult = {
      ok: true,
      data: {
        outcomeId: "out-99",
        patternIds: ["pat-1", "pat-2"],
      },
    };

    const res = await POST(
      makePostRequest(
        JSON.stringify({
          findingId: FINDING_ID,
          outcome: "confirmed_issue",
          reason: "Reproduced locally",
        }),
      ),
      makeContext(ANALYSIS_ID),
    );

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      outcomeId: "out-99",
      patternIds: ["pat-1", "pat-2"],
    });
    assert.deepEqual(mockState.recordCalls, [
      {
        userId: "reviewer-42",
        analysisId: ANALYSIS_ID,
        findingId: FINDING_ID,
        outcome: "confirmed_issue",
        reason: "Reproduced locally",
      },
    ]);

    // Also allow findingId: null and omitted reason
    const nullRes = await POST(
      makePostRequest(
        JSON.stringify({
          findingId: null,
          outcome: "accepted",
        }),
      ),
      makeContext(ANALYSIS_ID),
    );
    assert.equal(nullRes.status, 200);
    assert.deepEqual(mockState.recordCalls[1], {
      userId: "reviewer-42",
      analysisId: ANALYSIS_ID,
      findingId: null,
      outcome: "accepted",
      reason: null,
    });
  });

  it("GET returns outcomes for the current user and maps errors", async () => {
    mockState.sessionUser = makeUser("reviewer-7");
    mockState.listResult = {
      ok: true,
      data: {
        [FINDING_ID]: "false_positive",
      },
    };

    const res = await GET(makeGetRequest(), makeContext(ANALYSIS_ID));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      outcomes: {
        [FINDING_ID]: "false_positive",
      },
    });
    assert.deepEqual(mockState.listCalls, [
      { userId: "reviewer-7", analysisId: ANALYSIS_ID },
    ]);

    mockState.listResult = {
      ok: false,
      code: "unauthorized",
      error: "Unauthorized",
    };
    const unauthRes = await GET(makeGetRequest(), makeContext(ANALYSIS_ID));
    assert.equal(unauthRes.status, 403);
  });
});
