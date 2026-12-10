/**
 * Fake GitHub App Octokit + GitHub App config stand-in for tenant-isolation tests.
 *
 * Serves as the module mock for both "@/lib/github/app-auth" and
 * "@/lib/github/config".
 */

/**
 * @type {{
 *   installations: Array<Record<string, any>>,
 *   repos: Record<number, Array<Record<string, any>>>,
 *   prs: Record<string, Array<Record<string, any>>>,
 *   pullsListCalls: Array<{
 *     installationId: number | null,
 *     owner: string,
 *     repo: string,
 *   }>,
 * }}
 */
export const gh = {
  installations: [],
  repos: {},
  prs: {},
  pullsListCalls: [],
};

export function resetGitHub() {
  gh.installations = [];
  gh.repos = {};
  gh.prs = {};
  gh.pullsListCalls = [];
}

/**
 * @param {Array<Record<string, any>>} arr
 * @param {number} p
 * @param {number} per
 */
function paginateSlice(arr, p = 1, per = 100) {
  return arr.slice((p - 1) * per, p * per);
}

/** @param {number | null} installationId */
function rest(installationId) {
  return {
    apps: {
      listInstallations: async () => ({ data: gh.installations }),
      getInstallation: async ({ installation_id }) => {
        const inst = gh.installations.find((x) => x.id === installation_id);
        if (!inst) {
          /** @type {Error & { status?: number }} */
          const err = new Error("Not Found");
          err.status = 404;
          throw err;
        }
        return { data: inst };
      },
      listReposAccessibleToInstallation: async ({
        page: p = 1,
        per_page = 100,
      } = {}) => ({
        data: {
          repositories: paginateSlice(
            installationId != null ? (gh.repos[installationId] ?? []) : [],
            p,
            per_page,
          ),
        },
      }),
    },
    pulls: {
      list: async ({ owner, repo, page: p = 1, per_page = 50 }) => {
        gh.pullsListCalls.push({ installationId, owner, repo });
        const repos =
          installationId != null ? (gh.repos[installationId] ?? []) : [];
        const match = repos.find((x) => x.full_name === `${owner}/${repo}`);
        if (!match) {
          /** @type {Error & { status?: number }} */
          const err = new Error("Not Found");
          err.status = 404;
          throw err;
        }
        return {
          data: paginateSlice(gh.prs[match.full_name] ?? [], p, per_page),
        };
      },
    },
  };
}

// Exports for "@/lib/github/app-auth"
export function createAppOctokit() {
  return {
    rest: rest(null),
    /**
     * @param {(args?: any) => Promise<{ data: any }>} fn
     * @param {any} [args]
     */
    paginate: async (fn, args) => (await fn(args)).data,
  };
}

/** @param {number} id */
export function createInstallationOctokit(id) {
  return { rest: rest(id) };
}

// Exports for "@/lib/github/config" (and re-exported isGitHubAppConfigured)
export const GITHUB_OAUTH_SCOPES = ["read:user", "user:email"];
export const GITHUB_APP_PERMISSIONS = {
  metadata: "read",
  contents: "read",
  pull_requests: "write",
  checks: "write",
};
export const GITHUB_APP_WEBHOOK_EVENTS = [
  "installation",
  "installation_repositories",
  "pull_request",
];

export const getGitHubAppMissingConfig = () => [];
export const isGitHubAppConfigured = () => true;
export const isGitHubWebhookConfigured = () => true;
export const getGitHubWebhookSecret = () => "tenant-isolation-webhook-secret";
export const getGitHubAppId = () => "12345";
export const getGitHubAppSlug = () => "veris-test";
export const getGitHubAppPrivateKey = () =>
  "-----BEGIN PRIVATE KEY-----\ntest-key\n-----END PRIVATE KEY-----\n";
export const getAppUrl = () => "https://veris.example";

/** @param {string} [state] */
export const getGitHubAppInstallUrl = (state) =>
  state
    ? `https://github.com/apps/veris-test/installations/new?state=${encodeURIComponent(state)}`
    : "https://github.com/apps/veris-test/installations/new";
