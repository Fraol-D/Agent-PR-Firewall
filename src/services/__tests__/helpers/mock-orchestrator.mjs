let orchestratorHandler = null;

export function setOrchestratorHandler(fn) {
  orchestratorHandler = fn;
}

export async function runPullRequestAnalysis(input) {
  if (orchestratorHandler) {
    return orchestratorHandler(input);
  }
  throw new Error("orchestrator is stubbed in impact-graph persistence tests");
}
