import assert from "node:assert/strict";
import module from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";
import type { User } from "@supabase/supabase-js";

interface ResolveContext {
  conditions: string[];
  importAttributes: Record<string, string>;
  parentURL?: string;
}

interface ResolveResult {
  format?: string | null;
  shortCircuit?: boolean;
  url: string;
}

interface LoadContext {
  conditions: string[];
  format?: string | null;
  importAttributes: Record<string, string>;
}

interface LoadResult {
  format: string;
  shortCircuit?: boolean;
  source?: string | ArrayBuffer | ArrayBufferView;
}

type RegisterHooksFn = (hooks: {
  resolve?: (
    specifier: string,
    context: ResolveContext,
    nextResolve: (specifier: string, context?: ResolveContext) => ResolveResult,
  ) => ResolveResult;
  load?: (
    url: string,
    context: LoadContext,
    nextLoad: (url: string, context?: LoadContext) => LoadResult,
  ) => LoadResult;
}) => { deregister?: () => void } | void;

interface UpsertCall {
  table: string;
  payload: Record<string, unknown>;
  options?: { onConflict?: string };
}

type MockAdminClientFactory = () => {
  from: (table: string) => {
    upsert: (
      payload: Record<string, unknown>,
      options?: { onConflict?: string },
    ) => Promise<{ error: { message: string } | null }>;
  };
};

const MOCK_ADMIN_URL = "file:///__veris_mock__/supabase-admin.mjs";
const MOCK_FACTORY_KEY = "__verisSyncUserAdminClientFactory" as const;

const globalStore = globalThis as typeof globalThis & {
  [MOCK_FACTORY_KEY]?: MockAdminClientFactory;
};

describe("syncUserFromAuth", () => {
  let syncUserFromAuth: typeof import("../sync-user").syncUserFromAuth;
  let hooksHandle: { deregister?: () => void } | void;
  let adminClientCalls = 0;
  let upsertCalls: UpsertCall[] = [];

  before(async () => {
    const moduleWithHooks = module as unknown as {
      registerHooks: RegisterHooksFn;
    };

    hooksHandle = moduleWithHooks.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "@/lib/supabase/admin") {
          return {
            shortCircuit: true,
            url: MOCK_ADMIN_URL,
          };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === MOCK_ADMIN_URL) {
          return {
            format: "module",
            shortCircuit: true,
            source: `
              export function createAdminClient() {
                const factory = globalThis[${JSON.stringify(MOCK_FACTORY_KEY)}];
                if (!factory) {
                  throw new Error("Mock admin client factory is not set");
                }
                return factory();
              }
            `,
          };
        }
        return nextLoad(url, context);
      },
    });

    const syncUserUrl = new URL("../sync-user.ts", import.meta.url).href;
    const mod = (await import(syncUserUrl)) as typeof import("../sync-user");
    syncUserFromAuth = mod.syncUserFromAuth;
  });

  beforeEach(() => {
    adminClientCalls = 0;
    upsertCalls = [];

    globalStore[MOCK_FACTORY_KEY] = () => {
      adminClientCalls += 1;
      return {
        from(table: string) {
          return {
            async upsert(
              payload: Record<string, unknown>,
              options?: { onConflict?: string },
            ) {
              upsertCalls.push({ table, payload, options });
              return { error: null };
            },
          };
        },
      };
    };
  });

  after(() => {
    delete globalStore[MOCK_FACTORY_KEY];
    hooksHandle?.deregister?.();
  });

  it("upserts github_user_id from the github identity id via admin client", async () => {
    const user: User = {
      id: "11111111-1111-1111-1111-111111111111",
      app_metadata: { provider: "github" },
      user_metadata: {
        provider_id: "999999",
        sub: "888888",
        user_name: "spoofed-metadata-user",
        full_name: "The Octocat",
        avatar_url: "https://avatars.example.com/u/424242",
      },
      aud: "authenticated",
      created_at: "2026-01-01T00:00:00.000Z",
      email: "octocat@example.com",
      identities: [
        {
          id: "424242",
          user_id: "11111111-1111-1111-1111-111111111111",
          identity_id: "ident-github-1",
          provider: "github",
          identity_data: {
            provider_id: "424242",
            user_name: "octocat",
          },
        },
      ],
    };

    await syncUserFromAuth(user);

    assert.equal(adminClientCalls, 1);
    assert.equal(upsertCalls.length, 1);
    assert.equal(upsertCalls[0].table, "users");
    assert.equal(upsertCalls[0].payload.id, user.id);
    assert.equal(upsertCalls[0].payload.github_user_id, 424242);
    assert.equal(upsertCalls[0].payload.username, "octocat");
    assert.equal(upsertCalls[0].payload.display_name, "The Octocat");
    assert.equal(
      upsertCalls[0].payload.avatar_url,
      "https://avatars.example.com/u/424242",
    );
    assert.equal(upsertCalls[0].payload.email, "octocat@example.com");
    assert.deepEqual(upsertCalls[0].options, { onConflict: "id" });
  });

  it("falls back to github identity_data.provider_id when identity.id is empty", async () => {
    const user: User = {
      id: "33333333-3333-3333-3333-333333333333",
      app_metadata: { provider: "github" },
      user_metadata: {
        user_name: "fallback-meta-name",
      },
      aud: "authenticated",
      created_at: "2026-01-01T00:00:00.000Z",
      email: "hubot@example.com",
      identities: [
        {
          id: "",
          user_id: "33333333-3333-3333-3333-333333333333",
          identity_id: "ident-github-2",
          provider: "github",
          identity_data: {
            provider_id: "777888",
            preferred_username: "hubot-gh",
          },
        },
      ],
    };

    await syncUserFromAuth(user);

    assert.equal(adminClientCalls, 1);
    assert.equal(upsertCalls.length, 1);
    assert.equal(upsertCalls[0].payload.github_user_id, 777888);
    assert.equal(upsertCalls[0].payload.username, "hubot-gh");
  });

  it("does not write and warns when no github identity exists", async () => {
    const user: User = {
      id: "22222222-2222-2222-2222-222222222222",
      app_metadata: { provider: "email" },
      user_metadata: {
        provider_id: "999999",
        sub: "888888",
        user_name: "spoofed-user",
      },
      aud: "authenticated",
      created_at: "2026-01-01T00:00:00.000Z",
      email: "non-github@example.com",
      identities: [
        {
          id: "email-ident-1",
          user_id: "22222222-2222-2222-2222-222222222222",
          identity_id: "ident-email-1",
          provider: "email",
          identity_data: {
            email: "non-github@example.com",
          },
        },
      ],
    };

    const warnCalls: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };

    try {
      await syncUserFromAuth(user);
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(adminClientCalls, 0);
    assert.equal(upsertCalls.length, 0);
    assert.equal(warnCalls.length, 1);
  });
});
