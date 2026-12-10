/**
 * Concurrent GitHub signal collection tests for collectIntentSignals (PAR1).
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/lib/analysis/scope/__tests__/collect-intent.test.ts
 */

import assert from "node:assert/strict";
import module from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";

interface ResolveContext {
  parentURL?: string;
}

interface ResolveResult {
  url: string;
  shortCircuit?: boolean;
  format?: string;
}

interface LoadContext {
  format?: string;
}

interface LoadResult {
  source?: string | ArrayBufferView;
  format?: string;
  shortCircuit?: boolean;
}

interface RegisteredHooks {
  deregister?: () => void;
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
}) => RegisteredHooks;

interface FakeOctokit {
  rest: {
    repos: {
      compareCommits: (params: {
        owner: string;
        repo: string;
        base: string;
        head: string;
      }) => Promise<{ data: { commits?: Array<{ commit?: { message?: string } }> } }>;
    };
    pulls: {
      listCommits: (params: {
        owner: string;
        repo: string;
        pull_number: number;
        per_page?: number;
      }) => Promise<{ data: Array<{ commit?: { message?: string } }> }>;
    };
    issues: {
      get: (params: {
        owner: string;
        repo: string;
        issue_number: number;
      }) => Promise<{
        data: {
          number: number;
          title?: string;
          body?: string | null;
          pull_request?: Record<string, unknown>;
        };
      }>;
    };
  };
}

interface CollectIntentMockBridge {
  createInstallationOctokit: (installationId: number) => FakeOctokit;
}

const MOCK_GLOBAL_KEY = "__verisCollectIntentMocks" as const;
const mockHost = globalThis as unknown as Record<
  typeof MOCK_GLOBAL_KEY,
  CollectIntentMockBridge | undefined
>;

const MOCK_SPECIFIERS: Record<string, string> = {
  "@/lib/github/app-auth": "mock://veris-collect-intent/github-app-auth",
  "@octokit/request-error": "mock://veris-collect-intent/octokit-request-error",
};

const MOCK_SOURCES: Record<string, string> = {
  "mock://veris-collect-intent/github-app-auth": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function createInstallationOctokit(installationId) {
      return bridge().createInstallationOctokit(installationId);
    }
  `,
  "mock://veris-collect-intent/octokit-request-error": `
    export class RequestError extends Error {
      constructor(message, status = 500) {
        super(message);
        this.name = "HttpError";
        this.status = status;
      }
    }
  `,
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeBaseInput(
  overrides: Partial<{
    prTitle: string;
    prDescription: string | null;
  }> = {},
) {
  return {
    owner: "acme",
    repo: "veris",
    pullNumber: 99,
    installationId: 777,
    baseSha: "base1111111111",
    headSha: "head2222222222",
    prTitle: "fix: harden login flow",
    prDescription: null,
    ...overrides,
  };
}

describe("collectIntentSignals parallel GitHub fetches", () => {
  let hooks: RegisteredHooks | undefined;
  let collectIntentSignals: typeof import("@/lib/analysis/scope/collect-intent").collectIntentSignals;
  let MockRequestError: new (message: string, status?: number) => Error;
  let currentOctokit: FakeOctokit;

  before(async () => {
    const registerHooks = (
      module as unknown as { registerHooks?: RegisterHooksFn }
    ).registerHooks;
    if (typeof registerHooks !== "function") {
      throw new Error("Node.js module.registerHooks is required for this test");
    }

    hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        const mockUrl = MOCK_SPECIFIERS[specifier];
        if (mockUrl) {
          return { url: mockUrl, format: "module", shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        const source = MOCK_SOURCES[url];
        if (source !== undefined) {
          return { format: "module", shortCircuit: true, source };
        }
        return nextLoad(url, context);
      },
    });

    const reqErrMod = (await import("@octokit/request-error")) as unknown as {
      RequestError: new (message: string, status?: number) => Error;
    };
    MockRequestError = reqErrMod.RequestError;
    const mod = await import("@/lib/analysis/scope/collect-intent");
    collectIntentSignals = mod.collectIntentSignals;
  });

  after(() => {
    hooks?.deregister?.();
    delete mockHost[MOCK_GLOBAL_KEY];
  });

  beforeEach(() => {
    currentOctokit = {
      rest: {
        repos: {
          compareCommits: async () => ({ data: { commits: [] } }),
        },
        pulls: {
          listCommits: async () => ({ data: [] }),
        },
        issues: {
          get: async ({ issue_number }) => ({
            data: {
              number: issue_number,
              title: `Issue ${issue_number}`,
              body: `Body ${issue_number}`,
            },
          }),
        },
      },
    };
    mockHost[MOCK_GLOBAL_KEY] = {
      createInstallationOctokit: () => currentOctokit,
    };
  });

  it("runs compareCommits and pulls.listCommits concurrently and preserves sequential order and dedupe", async () => {
    const compareDeferred = createDeferred<{
      data: { commits: Array<{ commit: { message: string } }> };
    }>();
    const listDeferred = createDeferred<{
      data: Array<{ commit: { message: string } }>;
    }>();

    let compareInFlight = false;
    let listInFlight = false;
    let bothInFlightAtOnce = false;

    currentOctokit.rest.repos.compareCommits = () => {
      compareInFlight = true;
      if (compareInFlight && listInFlight) bothInFlightAtOnce = true;
      return compareDeferred.promise;
    };
    currentOctokit.rest.pulls.listCommits = () => {
      listInFlight = true;
      if (compareInFlight && listInFlight) bothInFlightAtOnce = true;
      return listDeferred.promise;
    };

    const resultPromise = collectIntentSignals(makeBaseInput());
    await flushEventLoop();

    assert.equal(bothInFlightAtOnce, true);

    // Resolve listCommits BEFORE compareCommits to verify ordering does not depend on completion order
    listDeferred.resolve({
      data: [
        { commit: { message: "feat: shared commit\n\nextra body" } },
        { commit: { message: "fix: list-only first" } },
        { commit: { message: "fix: list-only first" } },
        { commit: { message: "   " } },
        { commit: { message: "chore: list-only second" } },
      ],
    });
    await flushEventLoop();

    compareDeferred.resolve({
      data: {
        commits: [
          { commit: { message: "feat: compare first\nbody line" } },
          { commit: { message: "feat: shared commit\nbody line" } },
          { commit: { message: "feat: compare first" } },
        ],
      },
    });

    const signals = await resultPromise;
    assert.deepEqual(signals.commitMessages, [
      "feat: compare first",
      "feat: shared commit",
      "feat: compare first",
      "fix: list-only first",
      "chore: list-only second",
    ]);
    assert.deepEqual(signals.linkedIssues, []);
  });

  it("fetches linked issues concurrently (capped at 5) and preserves original issue-number order", async () => {
    const requested: number[] = [];
    const issueDeferreds = new Map<
      number,
      Deferred<{ data: { number: number; title: string; body: string | null } }>
    >();

    currentOctokit.rest.issues.get = ({ issue_number }) => {
      requested.push(issue_number);
      const d = createDeferred<{
        data: { number: number; title: string; body: string | null };
      }>();
      issueDeferreds.set(issue_number, d);
      return d.promise;
    };

    const resultPromise = collectIntentSignals(
      makeBaseInput({
        prTitle: "Fixes #30, #10, #20",
        prDescription: "Also closes #40, #50, #60",
      }),
    );

    await flushEventLoop();

    // All 5 (and only 5) issue requests should be in flight simultaneously before any resolves
    assert.deepEqual(requested, [30, 10, 20, 40, 50]);
    assert.equal(issueDeferreds.size, 5);

    // Resolve in reverse order to confirm output preserves original issue-number order
    for (const num of [50, 40, 20, 10, 30]) {
      issueDeferreds.get(num)!.resolve({
        data: {
          number: num,
          title: `Title #${num}`,
          body: `Body #${num}`,
        },
      });
    }

    const signals = await resultPromise;
    assert.deepEqual(
      signals.linkedIssues.map((i) => i.number),
      [30, 10, 20, 40, 50],
    );
    assert.deepEqual(signals.linkedIssues[0], {
      number: 30,
      title: "Title #30",
      body: "Body #30",
    });
  });

  it("skips a failing compareCommits and a failing issue softly", async () => {
    currentOctokit.rest.repos.compareCommits = async () => {
      throw new MockRequestError("Not Found", 404);
    };
    currentOctokit.rest.pulls.listCommits = async () => ({
      data: [{ commit: { message: "fix: recover from missing compare (#12)" } }],
    });
    currentOctokit.rest.issues.get = async ({ issue_number }) => {
      if (issue_number === 11) {
        throw new Error("403 private issue");
      }
      return {
        data: {
          number: issue_number,
          title: `Issue #${issue_number}`,
          body: null,
        },
      };
    };

    const signals = await collectIntentSignals(
      makeBaseInput({
        prTitle: "Fixes #11",
        prDescription: "Related to #13",
      }),
    );

    assert.deepEqual(signals.commitMessages, [
      "fix: recover from missing compare (#12)",
    ]);
    assert.deepEqual(signals.linkedIssues, [
      { number: 13, title: "Issue #13", body: null },
      { number: 12, title: "Issue #12", body: null },
    ]);
  });

  it("skips linked issues that are pull requests", async () => {
    currentOctokit.rest.issues.get = async ({ issue_number }) => {
      if (issue_number === 99) {
        return {
          data: {
            number: 99,
            title: "This is actually a PR",
            body: "PR body",
            pull_request: { url: "https://api.github.com/repos/acme/veris/pulls/99" },
          },
        };
      }
      return {
        data: {
          number: issue_number,
          title: `Real issue #${issue_number}`,
          body: "Details",
        },
      };
    };

    const signals = await collectIntentSignals(
      makeBaseInput({
        prTitle: "Follow-up to #99 and fixes #100",
      }),
    );

    assert.deepEqual(signals.linkedIssues, [
      { number: 100, title: "Real issue #100", body: "Details" },
    ]);
  });
});
