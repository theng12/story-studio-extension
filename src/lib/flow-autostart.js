// Keeps a live Google Flow project tab open for the worker with no manual clicks.
//
// Runs on every Gateway tick (alarm every 30 s, browser start, extension install/update/reload).
// When no Flow project tab is open it opens one (the last project this profile used, or the Flow
// home page), and on the home page it presses "New project" so a fresh project starts. It never
// opens a second tab while its own tab still exists, and it backs off between attempts, so a
// signed-out profile is flagged (attention) instead of piling up tabs.
import { FLOW_WORKSPACE_URL, normalizeRotateEveryJobs } from './config.js';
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
    const raw = got?.[AUTOSTART_KEY] || {};
    return {
      tabId: null,
      lastAttemptMs: 0,
      lastProjectId: '',
      jobsCompletedInProject: 0,
      projectJobCounts: {},
      rotatingFromProjectId: '',
      rotationStage: '',
      ...raw,
      projectJobCounts:
        raw.projectJobCounts && typeof raw.projectJobCounts === 'object'
          ? { ...raw.projectJobCounts }
          : {},
    };
  } catch {
    return {
      tabId: null,
      lastAttemptMs: 0,
      lastProjectId: '',
      jobsCompletedInProject: 0,
      projectJobCounts: {},
      rotatingFromProjectId: '',
      rotationStage: '',
    };
  }
}

export function getProjectJobCount(state, projectId) {
  if (!projectId) return 0;
  const counts = state?.projectJobCounts;
  if (counts && Object.prototype.hasOwnProperty.call(counts, projectId)) {
    return Math.max(0, Number(counts[projectId]) || 0);
  }
  if (state?.lastProjectId === projectId && Number.isFinite(Number(state?.jobsCompletedInProject))) {
    return Math.max(0, Number(state.jobsCompletedInProject));
  }
  return 0;
}

/**
 * Increments completed job count for `projectId` inside `unifiedFlowAutostart` storage.
 */
export async function recordFlowJobCompleted(projectId, storage) {
  const pid = projectIdFromUrl(projectId) || String(projectId || '').trim();
  if (!pid || !storage?.get || !storage?.set) return 0;
  const state = await readState(storage);
  const nextCount = getProjectJobCount(state, pid) + 1;
  const nextCounts = { ...state.projectJobCounts, [pid]: nextCount };
  const keys = Object.keys(nextCounts);
  if (keys.length > 20) {
    for (const key of keys.slice(0, keys.length - 20)) {
      if (key !== pid && key !== state.lastProjectId) delete nextCounts[key];
    }
  }
  await storage.set({
    [AUTOSTART_KEY]: {
      ...state,
      lastProjectId: state.lastProjectId || pid,
      jobsCompletedInProject: nextCount,
      projectJobCounts: nextCounts,
    },
  }).catch?.(() => {});
  return nextCount;
}

async function runClickNewProject(chromeApi, tabId) {
  try {
    const [{ result } = {}] = await chromeApi.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: clickNewProjectInPage,
    });
    return Boolean(result?.clicked);
  } catch {
    return false;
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
 * @returns {Promise<{action: string, reason?: string, projectId?: string}>}
 *   action: none | remembered | opened | navigated | creating_project | rotating | rotated | needs_sign_in | waiting
 */
export async function ensureFlowWorkspace({ inspected, settings = {}, chromeApi, nowMs = Date.now(), isIdle = true }) {
  const storage = chromeApi?.storage?.local;
  const tabs = chromeApi?.tabs;
  if (!storage || !tabs) return { action: 'none' };
  if (settings.autoOpenFlow === false) return { action: 'none' };
  const state = await readState(storage);
  const save = (patch) => storage.set({ [AUTOSTART_KEY]: { ...state, ...patch } }).catch?.(() => {});
  const rotateEvery = normalizeRotateEveryJobs(settings.flowProjectRotateEveryJobs);

  // Healthy: remember the project, complete any in-flight rotation, or trigger idle rotation.
  if (inspected?.account && inspected?.projectId) {
    const pid = inspected.projectId;
    const tabId = inspected.tab?.id ?? state.tabId ?? null;

    if (state.rotatingFromProjectId && pid !== state.rotatingFromProjectId) {
      const nextCounts = { ...state.projectJobCounts, [state.rotatingFromProjectId]: 0, [pid]: 0 };
      await save({
        lastProjectId: pid,
        tabId,
        jobsCompletedInProject: 0,
        projectJobCounts: nextCounts,
        rotatingFromProjectId: '',
        rotationStage: '',
        lastAttemptMs: 0,
      });
      return { action: 'rotated', projectId: pid };
    }

    if (state.rotatingFromProjectId === pid) {
      if (!isIdle) return { action: 'waiting' };
      const lastAttempt = Number(state.lastAttemptMs || 0);
      if (lastAttempt > 0 && nowMs - lastAttempt < AUTOSTART_RETRY_MS) return { action: 'waiting' };
      if (tabId != null && tabs.update) {
        await tabs.update(tabId, { url: flowProjectUrl('') });
        await save({ lastAttemptMs: nowMs, tabId, rotationStage: 'home_pending' });
        return { action: 'rotating' };
      }
      return { action: 'waiting' };
    }

    const count = getProjectJobCount(state, pid);
    if (isIdle && rotateEvery > 0 && count >= rotateEvery && tabId != null && tabs.update) {
      await tabs.update(tabId, { url: flowProjectUrl('') });
      await save({
        lastProjectId: pid,
        tabId,
        jobsCompletedInProject: count,
        projectJobCounts: { ...state.projectJobCounts, [pid]: count },
        rotatingFromProjectId: pid,
        rotationStage: 'home_pending',
        lastAttemptMs: nowMs,
      });
      return { action: 'rotating' };
    }

    if (
      state.lastProjectId !== pid ||
      state.tabId !== (inspected.tab?.id ?? null) ||
      state.jobsCompletedInProject !== count ||
      state.lastAttemptMs !== 0
    ) {
      await save({
        lastProjectId: pid,
        tabId: inspected.tab?.id ?? null,
        jobsCompletedInProject: count,
        projectJobCounts: { ...state.projectJobCounts, [pid]: count },
        lastAttemptMs: 0,
      });
    }
    return { action: 'remembered' };
  }

  const tab = inspected?.tab || null;
  const lastAttempt = Number(state.lastAttemptMs || 0);
  const homeLoadedForRotation =
    state.rotationStage === 'home_pending' &&
    Boolean(state.rotatingFromProjectId) &&
    Boolean(tab) &&
    (!tab.status || tab.status === 'complete');
  const ownLeftFlowForRotation =
    state.rotationStage === 'home_pending' &&
    Boolean(state.rotatingFromProjectId) &&
    !tab;

  if (ownLeftFlowForRotation) {
    const own = await tabStillOpen(tabs, state.tabId);
    if (own && !String(own.url || '').startsWith(FLOW_WORKSPACE_URL)) {
      await save({ lastAttemptMs: nowMs, rotationStage: 'creating_pending' });
      return { action: 'needs_sign_in', reason: 'Sign in to Google in the Flow tab' };
    }
  }

  if (!homeLoadedForRotation && lastAttempt > 0 && nowMs - lastAttempt < AUTOSTART_RETRY_MS) {
    return { action: 'waiting' };
  }

  const remembered = state.lastProjectId || projectIdFromUrl(settings.flowProjectId) || settings.flowProjectId || '';

  if (!tab) {
    // Our own tab still open but not on Flow (e.g. redirected to Google sign-in): flag it.
    const own = await tabStillOpen(tabs, state.tabId);
    if (own && !String(own.url || '').startsWith(FLOW_WORKSPACE_URL)) {
      await save({ lastAttemptMs: nowMs, ...(state.rotatingFromProjectId ? { rotationStage: 'creating_pending' } : {}) });
      return { action: 'needs_sign_in', reason: 'Sign in to Google in the Flow tab' };
    }
    const targetProject = state.rotatingFromProjectId ? '' : remembered;
    const created = await tabs.create({ url: flowProjectUrl(targetProject), active: false, pinned: true });
    await save({
      lastAttemptMs: nowMs,
      tabId: created?.id ?? null,
      ...(state.rotatingFromProjectId ? { rotationStage: 'home_pending' } : {}),
    });
    return { action: 'opened' };
  }
  if (tab.status && tab.status !== 'complete') return { action: 'waiting' };
  if (inspected?.signedIn === false) {
    await save({
      lastAttemptMs: nowMs,
      tabId: tab.id ?? state.tabId,
      ...(state.rotatingFromProjectId ? { rotationStage: 'creating_pending' } : {}),
    });
    return { action: 'needs_sign_in', reason: 'Sign in to Google Flow' };
  }
  // Signed in, on the Flow home page with no project.
  if (remembered && !state.rotatingFromProjectId) {
    await tabs.update(tab.id, { url: flowProjectUrl(remembered) });
    await save({ lastAttemptMs: nowMs, tabId: tab.id });
    return { action: 'navigated' };
  }
  const clicked = await runClickNewProject(chromeApi, tab.id);
  await save({
    lastAttemptMs: nowMs,
    tabId: tab.id,
    ...(state.rotatingFromProjectId ? { rotationStage: 'creating_pending' } : {}),
  });
  return clicked
    ? { action: 'creating_project' }
    : { action: 'needs_sign_in', reason: 'Open or create a Google Flow project' };
}
