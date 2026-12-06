// Keeps pinned background tabs open for enabled/observed audio providers (ElevenLabs & Fish Audio).
//
// Mirrors flow-autostart.js:
// - Uses the same 45 s retry backoff (AUTOSTART_RETRY_MS) between open/re-check attempts.
// - Never opens duplicate tabs while its own tab still exists.
// - Flags sign-in redirects / signed-out complete tabs with needs_sign_in (attention) instead of looping tabs.
import { AUTOSTART_RETRY_MS } from './flow-autostart.js';

export const AUDIO_AUTOSTART_KEY = 'unifiedAudioAutostart';
export { AUTOSTART_RETRY_MS };

export const AUDIO_WORKSPACE_URLS = Object.freeze({
  elevenlabs_web: 'https://elevenlabs.io/app/speech-synthesis/text-to-speech',
  fish: 'https://fish.audio/text-to-speech/',
});

export const AUDIO_AUTOSTART_SPECS = Object.freeze([
  {
    id: 'elevenlabs_web',
    label: 'ElevenLabs',
    settingKey: 'autoOpenElevenLabs',
    url: AUDIO_WORKSPACE_URLS.elevenlabs_web,
    match: /^https:\/\/([^/]+\.)?elevenlabs\.io(\/|$)/i,
  },
  {
    id: 'fish',
    label: 'Fish Audio',
    settingKey: 'autoOpenFish',
    url: AUDIO_WORKSPACE_URLS.fish,
    match: /^https:\/\/([^/]+\.)?fish\.audio(\/|$)/i,
  },
]);

export function isSignInUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    return /(^|\/)(sign-?in|log-?in|auth|oauth|sso)(\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

async function readState(storage) {
  if (!storage?.get) return {};
  try {
    const got = await storage.get([AUDIO_AUTOSTART_KEY]);
    const raw = got?.[AUDIO_AUTOSTART_KEY];
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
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
 * Record an explicit user toggle for an audio provider's autostart setting so
 * observing an already-open tab does not override an intentional opt-out.
 */
export async function setAudioAutostartPreference(providerId, enabled, storage) {
  if (!storage?.get || !storage?.set) return;
  const full = await readState(storage);
  const current = { tabId: null, lastAttemptMs: 0, disabledByUser: false, ...(full[providerId] || {}) };
  current.disabledByUser = !enabled;
  await storage.set({ [AUDIO_AUTOSTART_KEY]: { ...full, [providerId]: current } }).catch?.(() => {});
}

/**
 * Ensure pinned background tabs stay open for active/enabled audio providers.
 * @returns {Promise<{action: string, results: Record<string, {action: string, reason?: string, tabId?: number|null}>, attentionReasons: string[], autoEnabledKeys: string[]}>}
 */
export async function ensureAudioWorkspaces({
  allTabs = [],
  audioAccounts = [],
  settings = {},
  chromeApi,
  nowMs = Date.now(),
} = {}) {
  const storage = chromeApi?.storage?.local;
  const tabs = chromeApi?.tabs;
  if (!storage || !tabs?.create) {
    return { action: 'none', results: {}, attentionReasons: [], autoEnabledKeys: [] };
  }

  const fullState = await readState(storage);
  const nextState = { ...fullState };
  let stateDirty = false;

  const saveProvider = (providerId, patch) => {
    const prev = { tabId: null, lastAttemptMs: 0, disabledByUser: false, ...(nextState[providerId] || {}) };
    nextState[providerId] = { ...prev, ...patch };
    stateDirty = true;
  };

  const results = {};
  const attentionReasons = [];
  const autoEnabledKeys = [];
  const tabList = Array.isArray(allTabs) ? allTabs : [];
  const accountList = Array.isArray(audioAccounts) ? audioAccounts : [];
  const selectedAudio = settings?.providers?.audio;

  for (const spec of AUDIO_AUTOSTART_SPECS) {
    const provState = { tabId: null, lastAttemptMs: 0, disabledByUser: false, ...(fullState[spec.id] || {}) };
    const isSignedIn = accountList.some((a) => a?.provider === spec.id && a?.signIn === 'signed_in');
    const matching = tabList.filter((t) => typeof t?.url === 'string' && spec.match.test(t.url));
    const tab = matching.find((t) => t.status === 'complete') || matching[0] || null;

    const explicitlyConfigured = settings?.[spec.settingKey] === true;
    const activelySelected =
      selectedAudio === spec.id || (spec.id === 'elevenlabs_web' && selectedAudio === 'elevenlabs');
    const observed = matching.length > 0 || isSignedIn;
    const enabled = explicitlyConfigured || (!provState.disabledByUser && (activelySelected || observed));

    if (!enabled) {
      results[spec.id] = { action: 'none' };
      continue;
    }
    if (!explicitlyConfigured && (activelySelected || observed)) {
      autoEnabledKeys.push(spec.settingKey);
    }

    if (tab && isSignedIn && !isSignInUrl(tab.url)) {
      if (provState.tabId !== (tab.id ?? null)) {
        saveProvider(spec.id, { tabId: tab.id ?? null });
      }
      results[spec.id] = { action: 'remembered', tabId: tab.id ?? null };
      continue;
    }

    const lastAttempt = Number(provState.lastAttemptMs || 0);
    if (lastAttempt > 0 && nowMs - lastAttempt < AUTOSTART_RETRY_MS) {
      results[spec.id] = { action: 'waiting' };
      continue;
    }

    if (!tab) {
      const own = await tabStillOpen(tabs, provState.tabId);
      if (own) {
        const ownUrl = String(own.url || '');
        if (own.status && own.status !== 'complete' && (!ownUrl || ownUrl === 'about:blank')) {
          results[spec.id] = { action: 'waiting' };
          continue;
        }
        if (!spec.match.test(ownUrl)) {
          saveProvider(spec.id, { lastAttemptMs: nowMs });
          const reason = `Sign in to ${spec.label} in the ${spec.label} tab`;
          attentionReasons.push(reason);
          results[spec.id] = { action: 'needs_sign_in', reason };
          continue;
        }
      }
      const created = await tabs.create({ url: spec.url, active: false, pinned: true });
      saveProvider(spec.id, { lastAttemptMs: nowMs, tabId: created?.id ?? null });
      results[spec.id] = { action: 'opened', tabId: created?.id ?? null };
      continue;
    }

    if (tab.status && tab.status !== 'complete') {
      results[spec.id] = { action: 'waiting' };
      continue;
    }

    saveProvider(spec.id, { lastAttemptMs: nowMs, tabId: tab.id ?? provState.tabId });
    const reason = `Sign in to ${spec.label}`;
    attentionReasons.push(reason);
    results[spec.id] = { action: 'needs_sign_in', reason };
  }

  if (stateDirty) {
    await storage.set({ [AUDIO_AUTOSTART_KEY]: nextState }).catch?.(() => {});
  }

  const actions = Object.values(results).map((r) => r.action);
  const summaryAction = actions.includes('needs_sign_in')
    ? 'needs_sign_in'
    : actions.includes('opened')
      ? 'opened'
      : actions.includes('remembered')
        ? 'remembered'
        : actions.includes('waiting')
          ? 'waiting'
          : 'none';

  return { action: summaryAction, results, attentionReasons, autoEnabledKeys };
}
