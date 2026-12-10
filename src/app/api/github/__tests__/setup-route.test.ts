import assert from "node:assert/strict";
import fs from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { User } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";

interface ResolveResult {
  url: string;
  shortCircuit?: boolean;
}

interface LoadResult {
  format: string;
  source?: string | ArrayBufferView;
  shortCircuit?: boolean;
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
    nextLoad: (
      url: string,
      context?: { format?: string },
    ) => LoadResult,
  ) => LoadResult;
}

type RegisterHooksFn = (hooks: ModuleRegisterHooks) => void;

interface MockInstallationData {
  id: number;
  account: { id: number; login: string; type: string } | null;
  suspended_at: string | null;
}

interface MockRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  default_branch: string;
  html_url: string;
}

interface MockTestState {
  sessionUser: User | null;
  githubAppConfigured: boolean;
  adminClientConfigured: boolean;
  missingConfig: string[];
  webhookSecret: string | null;
  appId: string | null;
  appOctokitCalls: number;
  getInstallationCalls: Array<{ installation_id: number }>;
  installationOctokitCalls: number[];
  adminClientCalls: number;
  dbWrites: Array<{ table: string; op: string; payload: unknown }>;
  getAppInstallation: (params: {
    installation_id: number;
  }) => Promise<{ data: MockInstallationData }>;
  getInstallation: (params: {
    installation_id: number;
  }) => Promise<{ data: MockInstallationData }>;
  listReposAccessibleToInstallation: (params: {
    per_page: number;
    page: number;
  }) => Promise<{ data: { repositories: MockRepo[] } }>;
}

const MOCK_STATE_KEY = "__verisSetupRouteTestState__";
const SRC_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

function createDefaultMockState(): MockTestState {
  return {
    sessionUser: null,
    githubAppConfigured: true,
    adminClientConfigured: true,
    missingConfig: [],
    webhookSecret: "test-webhook-secret",
    appId: "12345",
    appOctokitCalls: 0,
    getInstallationCalls: [],
    installationOctokitCalls: [],
    adminClientCalls: 0,
    dbWrites: [],
    getAppInstallation: async ({ installation_id }) => ({
      data: {
        id: installation_id,
        account: { id: 2002, login: "user-b-gh", type: "User" },
        suspended_at: null,
      },
    }),
    getInstallation: async ({ installation_id }) => ({
      data: {
        id: installation_id,
        account: { id: 2002, login: "user-b-gh", type: "User" },
        suspended_at: null,
      },
    }),
    listReposAccessibleToInstallation: async () => ({
      data: {
        repositories: [
          {
            id: 5001,
            name: "demo-repo",
            full_name: "user-b-gh/demo-repo",
            private: true,
            default_branch: "main",
            html_url: "https://github.com/user-b-gh/demo-repo",
          },
        ],
      },
    }),
  };
}

const mockState: MockTestState = createDefaultMockState();
(globalThis as Record<string, unknown>)[MOCK_STATE_KEY] = mockState;

const MOCK_SPECIFIER_URLS: Record<string, string> = {
  "@/lib/auth/session": "mock:session",
  "@/lib/github/app-auth": "mock:app-auth",
  "@/lib/supabase/admin": "mock:supabase-admin",
  "@/lib/github/config": "mock:github-config",
};

const MOCK_SOURCES: Record<string, string> = {
  "mock:session": `
const state = globalThis[${JSON.stringify(MOCK_STATE_KEY)}];
export async function getAuthUser() {
  return state.sessionUser;
}
`,
  "mock:app-auth": `
const state = globalThis[${JSON.stringify(MOCK_STATE_KEY)}];
export function createAppOctokit() {
  state.appOctokitCalls += 1;
  return {
    rest: {
      apps: {
        getInstallation: async (params) => {
          state.getInstallationCalls.push(params);
          return state.getAppInstallation(params);
        },
      },
    },
  };
}
export function createInstallationOctokit(installationId) {
  state.installationOctokitCalls.push(installationId);
  return {
    rest: {
      apps: {
        getInstallation: async (params) => state.getInstallation(params),
        listReposAccessibleToInstallation: async (params) =>
          state.listReposAccessibleToInstallation(params),
      },
    },
  };
}
export function isGitHubAppConfigured() {
  return state.githubAppConfigured;
}
`,
  "mock:supabase-admin": `
const state = globalThis[${JSON.stringify(MOCK_STATE_KEY)}];
export function isAdminClientConfigured() {
  return state.adminClientConfigured;
}
export function createAdminClient() {
  state.adminClientCalls += 1;
  return {
    from(table) {
      return {
        select() {
          const query = {
            eq() {
              return query;
            },
            neq() {
              return query;
            },
            in() {
              return query;
            },
            maybeSingle: async () => ({ data: null, error: null }),
            single: async () => ({ data: null, error: null }),
          };
          return query;
        },
        upsert(payload) {
          state.dbWrites.push({ table, op: "upsert", payload });
          const row = {
            id: table + "-row-1",
            ...payload,
            created_at: payload.updated_at ?? new Date().toISOString(),
          };
          return {
            select() {
              return {
                single: async () => ({ data: row, error: null }),
              };
            },
          };
        },
        insert(payload) {
          state.dbWrites.push({ table, op: "insert", payload });
          return Promise.resolve({ data: payload, error: null });
        },
        update(payload) {
          state.dbWrites.push({ table, op: "update", payload });
          const query = {
            eq() {
              return query;
            },
            in() {
              return Promise.resolve({ data: null, error: null });
            },
          };
          return query;
        },
      };
    },
  };
}
`,
  "mock:github-config": `
const state = globalThis[${JSON.stringify(MOCK_STATE_KEY)}];
export function isGitHubAppConfigured() {
  return state.githubAppConfigured;
}
export function getGitHubAppMissingConfig() {
  return state.missingConfig;
}
export function getGitHubWebhookSecret() {
  return state.webhookSecret;
}
export function getGitHubAppId() {
  return state.appId;
}
`,
  "mock:next-server": `
export class NextRequest extends Request {}
export class NextResponse extends Response {
  static redirect(url, init) {
    const status = typeof init === "number" ? init : (init?.status ?? 307);
    const location = typeof url === "string" ? url : url.toString();
    return new Response(null, { status, headers: { location } });
  }
  static json(body, init) {
    return Response.json(body, init);
  }
}
`,
  "mock:next-headers": `
export async function cookies() {
  return {
    getAll: () => [],
    set: () => {},
  };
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
    "module.registerHooks is required to run setup-route tests (Node.js >= 22.15).",
  );
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in MOCK_SPECIFIER_URLS) {
      return { url: MOCK_SPECIFIER_URLS[specifier], shortCircuit: true };
    }

    if (specifier === "next/server") {
      try {
        return nextResolve(specifier, context);
      } catch {
        return { url: "mock:next-server", shortCircuit: true };
      }
    }

    if (specifier === "next/headers") {
      try {
        return nextResolve(specifier, context);
      } catch {
        return { url: "mock:next-headers", shortCircuit: true };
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

function makeSupabaseUser(input: {
  id: string;
  githubId?: string;
  identities?: Array<{
    id: string;
    provider: string;
    identity_data?: Record<string, unknown>;
  }>;
  userMetadata?: Record<string, unknown>;
}): User {
  const identities =
    input.identities ??
    (input.githubId
      ? [
          {
            id: input.githubId,
            user_id: input.id,
            identity_id: `identity-${input.id}`,
            provider: "github",
            identity_data: {
              provider_id: input.githubId,
              sub: input.githubId,
            },
          },
        ]
      : []);

  return {
    id: input.id,
    aud: "authenticated",
    app_metadata: {},
    user_metadata: input.userMetadata ?? {},
    created_at: "2026-01-01T00:00:00.000Z",
    identities,
  } as unknown as User;
}

function makeRequest(url: string): NextRequest {
  return new Request(url) as unknown as NextRequest;
}

function getRedirectUrl(response: Response): URL {
  const location = response.headers.get("location");
  assert.ok(location, "expected redirect response with Location header");
  return new URL(location);
}

describe("GET /api/github/setup hardening", () => {
  let GET: (request: NextRequest) => Promise<Response>;
  let createInstallState: (userId: string) => string;
  let getVerifiedGitHubUserId: (user: User) => number | null;
  let prevAppUrl: string | undefined;
  let prevStateSecret: string | undefined;

  before(async () => {
    prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
    prevStateSecret = process.env.GITHUB_APP_STATE_SECRET;
    process.env.NEXT_PUBLIC_APP_URL = "https://veris.test";
    process.env.GITHUB_APP_STATE_SECRET = "test-install-state-secret";

    const routeMod = await import("@/app/api/github/setup/route");
    const stateMod = await import("@/lib/github/install-state");
    const identityMod = await import("@/lib/auth/github-identity");

    GET = routeMod.GET;
    createInstallState = stateMod.createInstallState;
    getVerifiedGitHubUserId = identityMod.getVerifiedGitHubUserId;
  });

  beforeEach(() => {
    Object.assign(mockState, createDefaultMockState());
  });

  after(() => {
    if (prevAppUrl === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
    }

    if (prevStateSecret === undefined) {
      delete process.env.GITHUB_APP_STATE_SECRET;
    } else {
      process.env.GITHUB_APP_STATE_SECRET = prevStateSecret;
    }

    delete (globalThis as Record<string, unknown>)[MOCK_STATE_KEY];
  });

  it("redirects unauthenticated requests to /login?next=/dashboard/repositories without installation_id", async () => {
    mockState.sessionUser = null;
    const state = createInstallState("user-a");

    const response = await GET(
      makeRequest(
        `https://veris.test/api/github/setup?installation_id=777&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/login");
    assert.equal(redirect.searchParams.get("next"), "/dashboard/repositories");
    assert.equal(redirect.toString().includes("installation_id"), false);
    assert.equal(redirect.toString().includes("777"), false);
    assert.equal(mockState.appOctokitCalls, 0);
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("redirects with install_state_invalid when state is missing", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });

    const response = await GET(
      makeRequest("https://veris.test/api/github/setup?installation_id=777"),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("error"), "install_state_invalid");
    assert.equal(mockState.appOctokitCalls, 0);
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("redirects with install_state_invalid when state belongs to user A but session is user B", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    const stateForUserA = createInstallState("user-a");

    const response = await GET(
      makeRequest(
        `https://veris.test/api/github/setup?installation_id=777&state=${encodeURIComponent(stateForUserA)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("error"), "install_state_invalid");
    assert.equal(mockState.appOctokitCalls, 0);
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("redirects with github_identity_missing when user has no github identity even if user_metadata has provider_id", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      identities: [],
      userMetadata: { provider_id: "2002", sub: "2002" },
    });
    const state = createInstallState("user-b");

    const response = await GET(
      makeRequest(
        `https://veris.test/api/github/setup?installation_id=777&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("error"), "github_identity_missing");
    assert.equal(mockState.appOctokitCalls, 0);
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("redirects with installation_not_owned and performs no DB writes when User install account.id differs from session GitHub id", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    mockState.getAppInstallation = async ({ installation_id }) => ({
      data: {
        id: installation_id,
        account: { id: 1001, login: "user-a-gh", type: "User" },
        suspended_at: null,
      },
    });
    const state = createInstallState("user-b");

    const response = await GET(
      makeRequest(
        `https://veris.test/api/github/setup?installation_id=888&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("error"), "installation_not_owned");
    assert.equal(mockState.appOctokitCalls, 1);
    assert.deepEqual(mockState.getInstallationCalls, [{ installation_id: 888 }]);
    assert.equal(mockState.installationOctokitCalls.length, 0);
    assert.equal(mockState.adminClientCalls, 0);
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("completes setup and redirects with connected=1 when User install account.id matches session GitHub id", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    const installationData: MockInstallationData = {
      id: 999,
      account: { id: 2002, login: "user-b-gh", type: "User" },
      suspended_at: null,
    };
    mockState.getAppInstallation = async () => ({ data: installationData });
    mockState.getInstallation = async () => ({ data: installationData });
    const state = createInstallState("user-b");

    const response = await GET(
      makeRequest(
        `https://veris.test/api/github/setup?installation_id=999&setup_action=install&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("connected"), "1");
    assert.ok(redirect.toString().includes("connected=1"));
    assert.equal(redirect.searchParams.get("repos"), "1");
    assert.ok(
      mockState.dbWrites.some((w) => w.table === "github_installations"),
      "expected github_installations upsert",
    );
  });

  it("redirects with org_install_requires_verification and performs no DB writes for Organization installations", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    mockState.getAppInstallation = async ({ installation_id }) => ({
      data: {
        id: installation_id,
        account: { id: 3003, login: "acme-org", type: "Organization" },
        suspended_at: null,
      },
    });
    const state = createInstallState("user-b");

    const response = await GET(
      makeRequest(
        `https://veris.test/api/github/setup?installation_id=999&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(
      redirect.searchParams.get("error"),
      "org_install_requires_verification",
    );
    assert.equal(mockState.installationOctokitCalls.length, 0);
    assert.equal(mockState.adminClientCalls, 0);
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("redirects with setup_failed and code without leaking result.error text", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    mockState.getAppInstallation = async ({ installation_id }) => ({
      data: {
        id: installation_id,
        account: { id: 2002, login: "user-b-gh", type: "User" },
        suspended_at: null,
      },
    });
    mockState.getInstallation = async () => {
      throw new Error("INTERNAL_SECRET_FAILURE_MESSAGE");
    };
    const state = createInstallState("user-b");

    const response = await GET(
      makeRequest(
        `https://veris.test/api/github/setup?installation_id=999&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("error"), "setup_failed");
    assert.equal(redirect.searchParams.get("code"), "github_api");
    assert.equal(redirect.searchParams.get("detail"), null);
    assert.equal(
      redirect.toString().includes("INTERNAL_SECRET_FAILURE_MESSAGE"),
      false,
    );
  });

  it("extracts verified GitHub user ID from identities without reading user_metadata", () => {
    assert.equal(
      getVerifiedGitHubUserId(
        makeSupabaseUser({ id: "u1", githubId: "2002" }),
      ),
      2002,
    );

    assert.equal(
      getVerifiedGitHubUserId(
        makeSupabaseUser({
          id: "u2",
          identities: [
            {
              id: "non-numeric",
              provider: "github",
              identity_data: { provider_id: "4004" },
            },
          ],
        }),
      ),
      4004,
    );

    assert.equal(
      getVerifiedGitHubUserId(
        makeSupabaseUser({
          id: "u3",
          identities: [
            {
              id: "",
              provider: "github",
              identity_data: { sub: "5005" },
            },
          ],
        }),
      ),
      5005,
    );

    assert.equal(
      getVerifiedGitHubUserId(
        makeSupabaseUser({
          id: "u4",
          identities: [{ id: "2002", provider: "google" }],
          userMetadata: { provider_id: "2002", sub: "2002" },
        }),
      ),
      null,
    );
  });
});
