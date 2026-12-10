const state = {
  listInstallationsCalls: 0,
  installations: new Map(),
  installationRepos: new Map(),
};

export function resetFakeGitHub() {
  state.listInstallationsCalls = 0;
  state.installations.clear();
  state.installationRepos.clear();
}

export function setFakeInstallation(installationId, installation, repos) {
  state.installations.set(installationId, installation);
  state.installationRepos.set(installationId, repos);
}

export function getListInstallationsCallCount() {
  return state.listInstallationsCalls;
}

export function createAppOctokit() {
  const listInstallations = async () => {
    state.listInstallationsCalls += 1;
    return { data: Array.from(state.installations.values()) };
  };

  return {
    rest: {
      apps: {
        listInstallations,
      },
    },
    paginate: async (fn) => {
      if (fn === listInstallations) {
        const res = await listInstallations();
        return res.data;
      }
      return [];
    },
  };
}

export function createInstallationOctokit(installationId) {
  return {
    rest: {
      apps: {
        getInstallation: async ({ installation_id }) => {
          const installation = state.installations.get(installation_id);
          if (!installation) {
            throw new Error(`Installation ${installation_id} not found`);
          }
          return { data: installation };
        },
        listReposAccessibleToInstallation: async ({ page = 1 } = {}) => {
          if (page > 1) {
            return { data: { repositories: [] } };
          }
          const repositories = state.installationRepos.get(installationId) ?? [];
          return { data: { repositories } };
        },
      },
    },
  };
}

export function isGitHubAppConfigured() {
  return true;
}
