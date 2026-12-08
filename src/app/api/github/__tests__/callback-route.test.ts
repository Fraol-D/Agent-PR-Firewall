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

interface RecordedFetchCall {
  url: string;
  init?: RequestInit;
}

interface MockTestState {
  sessionUser: User | null;
  githubAppConfigured: boolean;
  adminClientConfigured: boolean;
  missingConfig: string[];
  webhookSecret: string | null;
  appId: string | null;
  clientId: string | null;
  clientSecret: string | null;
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

const MOCK_STATE_KEY = "__verisCallbackRouteTestState__";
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
    clientId: "Iv1.testclientid",
    clientSecret: "test-client-secret",
    appOctokitCalls: 0,
    getInstallationCalls: [],
    installationOctokitCalls: [],
    adminClientCalls: 0,
    dbWrites: [],
    getAppInstallation: async ({ installation_id }) => ({
      data: {
        id: installation_id,
        account: { id: 3003, login: "acme-org", type: "Organization" },
        suspended_at: null,
      },
    }),
    getInstallation: async ({ installation_id }) => ({
      data: {
        id: installation_id,
        account: { id: 3003, login: "acme-org", type: "Organization" },
        suspended_at: null,
      },
    }),
    listReposAccessibleToInstallation: async () => ({
      data: {
        repositories: [
          {
            id: 6001,
            name: "org-repo",
            full_name: "acme-org/org-repo",
            private: true,
            default_branch: "main",
            html_url: "https://github.com/acme-org/org-repo",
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
export function getGitHubAppClientId() {
  return state.clientId;
}
export function getGitHubAppClientSecret() {
  return state.clientSecret;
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
    "module.registerHooks is required to run callback-route tests (Node.js >= 22.15).",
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
}): User {
  const identities = input.githubId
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
    : [];

  return {
    id: input.id,
    aud: "authenticated",
    app_metadata: {},
    user_metadata: {},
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function getHeader(
  headers: HeadersInit | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === lower);
    return found ? found[1] : null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return null;
}

describe("GET /api/github/callback OAuth verification", () => {
  let callbackGET: (request: NextRequest) => Promise<Response>;
  let setupGET: (request: NextRequest) => Promise<Response>;
  let createInstallState: (userId: string) => string;
  let verifyInstallState: (
    state: string | null,
  ) => { ok: true; userId: string } | { ok: false; reason: string };
  let createVerifyState: (userId: string, installationId: number) => string;
  let verifyVerifyState: (
    state: string | null,
  ) =>
    | { ok: true; userId: string; installationId: number }
    | { ok: false; reason: string };

  let prevAppUrl: string | undefined;
  let prevStateSecret: string | undefined;
  let originalFetch: typeof globalThis.fetch;
  let fetchCalls: RecordedFetchCall[] = [];
  let fetchHandler: (
    url: string,
    init?: RequestInit,
  ) => Promise<Response>;

  before(async () => {
    prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
    prevStateSecret = process.env.GITHUB_APP_STATE_SECRET;
    process.env.NEXT_PUBLIC_APP_URL = "https://veris.test";
    process.env.GITHUB_APP_STATE_SECRET = "test-install-state-secret";
    originalFetch = globalThis.fetch;

    const callbackMod = await import("@/app/api/github/callback/route");
    const setupMod = await import("@/app/api/github/setup/route");
    const stateMod = await import("@/lib/github/install-state");

    callbackGET = callbackMod.GET;
    setupGET = setupMod.GET;
    createInstallState = stateMod.createInstallState;
    verifyInstallState = stateMod.verifyInstallState;
    createVerifyState = stateMod.createVerifyState;
    verifyVerifyState = stateMod.verifyVerifyState;
  });

  beforeEach(() => {
    Object.assign(mockState, createDefaultMockState());
    fetchCalls = [];
    fetchHandler = async (url) => {
      throw new Error(`Unexpected fetch call: ${url}`);
    };
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      fetchCalls.push({ url, init });
      return fetchHandler(url, init);
    }) as typeof globalThis.fetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;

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

  it("redirects with installation_not_owned and performs no DB writes when installation is absent from /user/installations", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    const state = createVerifyState("user-b", 999);

    fetchHandler = async (url) => {
      if (url === "https://github.com/login/oauth/access_token") {
        return jsonResponse({ access_token: "ghu_ephemeral_token" });
      }
      if (url === "https://api.github.com/user") {
        return jsonResponse({ id: 2002, login: "user-b-gh" });
      }
      if (url.startsWith("https://api.github.com/user/installations")) {
        return jsonResponse({
          total_count: 2,
          installations: [{ id: 111 }, { id: 222 }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const response = await callbackGET(
      makeRequest(
        `https://veris.test/api/github/callback?code=oauth-code-1&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("error"), "installation_not_owned");
    assert.equal(mockState.installationOctokitCalls.length, 0);
    assert.equal(mockState.adminClientCalls, 0);
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("redirects with github_identity_mismatch and performs no DB writes when /user id differs from session GitHub id", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    const state = createVerifyState("user-b", 999);

    fetchHandler = async (url) => {
      if (url === "https://github.com/login/oauth/access_token") {
        return jsonResponse({ access_token: "ghu_other_user_token" });
      }
      if (url === "https://api.github.com/user") {
        return jsonResponse({ id: 1001, login: "user-a-gh" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const response = await callbackGET(
      makeRequest(
        `https://veris.test/api/github/callback?code=oauth-code-2&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(
      redirect.searchParams.get("error"),
      "github_identity_mismatch",
    );
    assert.equal(fetchCalls.length, 2);
    assert.equal(mockState.installationOctokitCalls.length, 0);
    assert.equal(mockState.adminClientCalls, 0);
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("completes setup and redirects with connected=1 when /user id and /user/installations match", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    const state = createVerifyState("user-b", 999);

    fetchHandler = async (url, init) => {
      if (url === "https://github.com/login/oauth/access_token") {
        assert.equal(init?.method, "POST");
        assert.equal(getHeader(init?.headers, "Accept"), "application/json");
        assert.ok(init?.signal instanceof AbortSignal);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        assert.equal(body.client_id, "Iv1.testclientid");
        assert.equal(body.client_secret, "test-client-secret");
        assert.equal(body.code, "oauth-code-3");
        return jsonResponse({ access_token: "ghu_valid_token" });
      }
      if (url === "https://api.github.com/user") {
        assert.equal(
          getHeader(init?.headers, "Authorization"),
          "Bearer ghu_valid_token",
        );
        assert.equal(
          getHeader(init?.headers, "X-GitHub-Api-Version"),
          "2022-11-28",
        );
        return jsonResponse({ id: 2002, login: "user-b-gh" });
      }
      if (url === "https://api.github.com/user/installations?per_page=100") {
        assert.equal(
          getHeader(init?.headers, "Authorization"),
          "Bearer ghu_valid_token",
        );
        assert.equal(
          getHeader(init?.headers, "X-GitHub-Api-Version"),
          "2022-11-28",
        );
        return jsonResponse({
          total_count: 2,
          installations: [{ id: 123 }, { id: 999 }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const response = await callbackGET(
      makeRequest(
        `https://veris.test/api/github/callback?code=oauth-code-3&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("connected"), "1");
    assert.equal(redirect.searchParams.get("repos"), "1");
    assert.ok(
      mockState.dbWrites.some((w) => w.table === "github_installations"),
      "expected github_installations upsert",
    );
    assert.equal(
      JSON.stringify(mockState.dbWrites).includes("ghu_valid_token"),
      false,
      "access token must never be stored in DB writes",
    );
  });

  it("follows /user/installations pagination until fewer than 100 items and connects when found on page 2", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    const state = createVerifyState("user-b", 5555);
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      id: 1000 + i,
    }));

    fetchHandler = async (url) => {
      if (url === "https://github.com/login/oauth/access_token") {
        return jsonResponse({ access_token: "ghu_paged_token" });
      }
      if (url === "https://api.github.com/user") {
        return jsonResponse({ id: 2002, login: "user-b-gh" });
      }
      if (url === "https://api.github.com/user/installations?per_page=100") {
        return jsonResponse({ total_count: 101, installations: firstPage });
      }
      if (
        url === "https://api.github.com/user/installations?per_page=100&page=2"
      ) {
        return jsonResponse({
          total_count: 101,
          installations: [{ id: 5555 }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const response = await callbackGET(
      makeRequest(
        `https://veris.test/api/github/callback?code=oauth-code-paged&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("connected"), "1");
    assert.equal(
      fetchCalls.filter((c) => c.url.includes("/user/installations")).length,
      2,
    );
  });

  it("keeps install-state and verify-state non-interchangeable and rejects wrong state or unauthenticated callers", async () => {
    const installState = createInstallState("user-b");
    const verifyState = createVerifyState("user-b", 999);

    assert.equal(verifyVerifyState(installState).ok, false);
    assert.equal(verifyInstallState(verifyState).ok, false);

    mockState.sessionUser = null;
    const unauthRes = await callbackGET(
      makeRequest(
        `https://veris.test/api/github/callback?code=abc&state=${encodeURIComponent(verifyState)}`,
      ),
    );
    const unauthRedirect = getRedirectUrl(unauthRes);
    assert.equal(unauthRedirect.pathname, "/login");
    assert.equal(fetchCalls.length, 0);

    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    const wrongStateRes = await callbackGET(
      makeRequest(
        `https://veris.test/api/github/callback?code=abc&state=${encodeURIComponent(installState)}`,
      ),
    );
    const wrongStateRedirect = getRedirectUrl(wrongStateRes);
    assert.equal(wrongStateRedirect.pathname, "/dashboard/repositories");
    assert.equal(
      wrongStateRedirect.searchParams.get("error"),
      "install_state_invalid",
    );
    assert.equal(fetchCalls.length, 0);
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("redirects with oauth_exchange_failed when GitHub token exchange fails", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    const state = createVerifyState("user-b", 999);

    fetchHandler = async (url) => {
      if (url === "https://github.com/login/oauth/access_token") {
        return jsonResponse({ error: "bad_verification_code" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const response = await callbackGET(
      makeRequest(
        `https://veris.test/api/github/callback?code=bad-code&state=${encodeURIComponent(state)}`,
      ),
    );

    const redirect = getRedirectUrl(response);
    assert.equal(redirect.pathname, "/dashboard/repositories");
    assert.equal(redirect.searchParams.get("error"), "oauth_exchange_failed");
    assert.equal(mockState.dbWrites.length, 0);
  });

  it("redirects Organization setup to GitHub OAuth authorize when client id/secret are configured, and falls back otherwise", async () => {
    mockState.sessionUser = makeSupabaseUser({
      id: "user-b",
      githubId: "2002",
    });
    const installState = createInstallState("user-b");

    const oauthRedirectRes = await setupGET(
      makeRequest(
        `https://veris.test/api/github/setup?installation_id=999&state=${encodeURIComponent(installState)}`,
      ),
    );
    const authorizeUrl = getRedirectUrl(oauthRedirectRes);
    assert.equal(authorizeUrl.origin, "https://github.com");
    assert.equal(authorizeUrl.pathname, "/login/oauth/authorize");
    assert.equal(authorizeUrl.searchParams.get("client_id"), "Iv1.testclientid");
    assert.equal(authorizeUrl.searchParams.get("scope"), null);
    const verifyState = authorizeUrl.searchParams.get("state");
    const verified = verifyVerifyState(verifyState);
    assert.deepEqual(verified, {
      ok: true,
      userId: "user-b",
      installationId: 999,
    });

    mockState.clientId = null;
    mockState.clientSecret = null;
    const fallbackRes = await setupGET(
      makeRequest(
        `https://veris.test/api/github/setup?installation_id=999&state=${encodeURIComponent(installState)}`,
      ),
    );
    const fallbackUrl = getRedirectUrl(fallbackRes);
    assert.equal(fallbackUrl.pathname, "/dashboard/repositories");
    assert.equal(
      fallbackUrl.searchParams.get("error"),
      "org_install_requires_verification",
    );
  });
});
