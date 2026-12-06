// Keeps a live Google Flow project tab open for the worker with no manual clicks.
//
// Runs on every Gateway tick (alarm every 30 s, browser start, extension install/update/reload).
// When no Flow project tab is open it opens one (the last project this profile used, or the Flow
// home page), and on the home page it presses "New project" so a fresh project starts. It never
// opens a second tab while its own tab still exists, and it backs off between attempts, so a
// signed-out profile is flagged (attention) instead of piling up tabs.
import { FLOW_WORKSPACE_URL } from './config.js';
import { projectIdFromUrl } from './flow-tabs.js';

export const AUTOSTART_KEY = 'unifiedFlowAutostart';
export const AUTOSTART_RETRY_MS = 45 * 1000;

export function flowProjectUrl(projectId) {
  return projectId ? `${FLOW_WORKSPACE_URL}/project/${projectId}` : `${FLOW_WORKSPACE_URL}/`;
}

// Injected into the Flow home page (MAIN world). Finds and clicks the "New project" control.
export function clickNewProjectInPage() {
  const wanted = /^\s*(\+\s*)?new\s+project\s*$/i;
  const nodes = Array.from(document.querySelectorAll('button, a, [role="button"]'));
  const hit = nodes.find((el) => wanted.test(el.textContent || '') || wanted.test(el.getAttribute('aria-label') || ''));
  if (!hit) return { clicked: false };
  hit.click();
  return { clicked: true };
}

async function readState(storage) {
  try {
    const got = await storage.get([AUTOSTART_KEY]);
    return { tabId: null, lastAttemptMs: 0, lastProjectId: '', ...(got?.[AUTOSTART_KEY] || {}) };
  } catch {
    return { tabId: null, lastAttemptMs: 0, lastProjectId: '' };
  }
}

async function tabStillOpen(tabs, tabId) {
  if (tabId == null || !tabs?.get) return null;
  try {
    return await tabs.get(tabId);
  } catch {
    return null;
  }
}

/**
 * @returns {Promise<{action: string, reason?: string}>}
 *   action: none | remembered | opened | navigated | creating_project | needs_sign_in | waiting
 */
export async function ensureFlowWorkspace({ inspected, settings = {}, chromeApi, nowMs = Date.now() }) {
  const storage = chromeApi?.storage?.local;
  const tabs = chromeApi?.tabs;
  if (!storage || !tabs) return { action: 'none' };
  if (settings.autoOpenFlow === false) return { action: 'none' };
  const state = await readState(storage);
  const save = (patch) => storage.set({ [AUTOSTART_KEY]: { ...state, ...patch } }).catch?.(() => {});

  // Healthy: remember the project so a restart reopens the same one.
  if (inspected?.account && inspected?.projectId) {
    if (state.lastProjectId !== inspected.projectId || state.tabId !== (inspected.tab?.id ?? null)) {
      await save({ lastProjectId: inspected.projectId, tabId: inspected.tab?.id ?? null });
    }
    return { action: 'remembered' };
  }
  const lastAttempt = Number(state.lastAttemptMs || 0);
  if (lastAttempt > 0 && nowMs - lastAttempt < AUTOSTART_RETRY_MS) return { action: 'waiting' };

  const remembered = state.lastProjectId || projectIdFromUrl(settings.flowProjectId) || settings.flowProjectId || '';
  const tab = inspected?.tab || null;

  if (!tab) {
    // Our own tab still open but not on Flow (e.g. redirected to Google sign-in): flag it.
    const own = await tabStillOpen(tabs, state.tabId);
    if (own && !String(own.url || '').startsWith(FLOW_WORKSPACE_URL)) {
      await save({ lastAttemptMs: nowMs });
      return { action: 'needs_sign_in', reason: 'Sign in to Google in the Flow tab' };
    }
    const created = await tabs.create({ url: flowProjectUrl(remembered), active: false, pinned: true });
    await save({ lastAttemptMs: nowMs, tabId: created?.id ?? null });
    return { action: 'opened' };
  }
  if (tab.status && tab.status !== 'complete') return { action: 'waiting' };
  if (inspected?.signedIn === false) {
    await save({ lastAttemptMs: nowMs, tabId: tab.id ?? state.tabId });
    return { action: 'needs_sign_in', reason: 'Sign in to Google Flow' };
  }
  // Signed in, on the Flow home page with no project.
  if (remembered) {
    await tabs.update(tab.id, { url: flowProjectUrl(remembered) });
    await save({ lastAttemptMs: nowMs, tabId: tab.id });
    return { action: 'navigated' };
  }
  let clicked = false;
  try {
    const [{ result } = {}] = await chromeApi.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: clickNewProjectInPage,
    });
    clicked = Boolean(result?.clicked);
  } catch {
    clicked = false;
  }
  await save({ lastAttemptMs: nowMs, tabId: tab.id });
  return clicked
    ? { action: 'creating_project' }
    : { action: 'needs_sign_in', reason: 'Open or create a Google Flow project' };
}
