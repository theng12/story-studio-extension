// Selects the active Flow workspace tab cleanly, always preferring a /project/<uuid>
// workspace over the flow.google.com/ home page so background tabs or home pages never break jobs.

export const FLOW_PROJECT_RE = /\/project\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export function projectIdFromUrl(url) {
  return String(url || '').match(FLOW_PROJECT_RE)?.[1]?.toLowerCase() || '';
}

export function selectPreferredFlowTab(tabs = []) {
  const list = Array.isArray(tabs) ? tabs : [];
  const projectComplete = list.find((t) => projectIdFromUrl(t?.url) && t?.status === 'complete');
  if (projectComplete) return projectComplete;
  const anyProject = list.find((t) => projectIdFromUrl(t?.url));
  if (anyProject) return anyProject;
  return list.find((t) => t?.status === 'complete') || list[0] || null;
}
