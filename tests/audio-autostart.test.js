import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIO_AUTOSTART_KEY,
  AUDIO_WORKSPACE_URLS,
  AUTOSTART_RETRY_MS,
  ensureAudioWorkspaces,
  setAudioAutostartPreference,
} from '../src/lib/audio-autostart.js';
import { DEFAULTS, normalizeSettings } from '../src/lib/config.js';

function fakeChrome({ stored = {}, openTabs = {} } = {}) {
  const store = { ...stored };
  const tabs = { ...openTabs };
  const calls = { created: [] };
  let nextId = 200;
  return {
    calls,
    store,
    tabs,
    api: {
      storage: {
        local: {
          async get(keys) {
            const out = {};
            for (const k of keys) out[k] = store[k];
            return out;
          },
          async set(values) {
            Object.assign(store, values);
          },
        },
      },
      tabs: {
        async create(opts) {
          const tab = { id: nextId++, ...opts, status: 'loading' };
          tabs[tab.id] = tab;
          calls.created.push(opts);
          return tab;
        },
        async get(id) {
          if (!tabs[id]) throw new Error('No tab');
          return tabs[id];
        },
      },
    },
  };
}

test('audio autostart settings default to false so Flow-only profiles do not open audio tabs', async () => {
  assert.equal(DEFAULTS.autoOpenElevenLabs, false);
  assert.equal(DEFAULTS.autoOpenFish, false);
  const normalized = normalizeSettings({});
  assert.equal(normalized.autoOpenElevenLabs, false);
  assert.equal(normalized.autoOpenFish, false);

  const c = fakeChrome();
  const res = await ensureAudioWorkspaces({
    allTabs: [],
    audioAccounts: [],
    settings: normalized,
    chromeApi: c.api,
    nowMs: 1_000_000,
  });
  assert.equal(res.action, 'none');
  assert.equal(c.calls.created.length, 0);
  assert.deepEqual(res.attentionReasons, []);
});

test('opens pinned background tabs for enabled ElevenLabs and Fish providers and enforces 45s backoff', async () => {
  const c = fakeChrome();
  const r1 = await ensureAudioWorkspaces({
    allTabs: [],
    audioAccounts: [],
    settings: { autoOpenElevenLabs: true, autoOpenFish: true },
    chromeApi: c.api,
    nowMs: 1_000_000,
  });
  assert.equal(r1.action, 'opened');
  assert.deepEqual(c.calls.created, [
    { url: AUDIO_WORKSPACE_URLS.elevenlabs_web, active: false, pinned: true },
    { url: AUDIO_WORKSPACE_URLS.fish, active: false, pinned: true },
  ]);
  assert.equal(c.calls.created[0].url, 'https://elevenlabs.io/app/speech-synthesis/text-to-speech');
  assert.equal(c.calls.created[1].url, 'https://fish.audio/text-to-speech/');

  // Inside 45s backoff: even if tabs were closed, do not create duplicates.
  delete c.tabs[200];
  delete c.tabs[201];
  const r2 = await ensureAudioWorkspaces({
    allTabs: [],
    audioAccounts: [],
    settings: { autoOpenElevenLabs: true, autoOpenFish: true },
    chromeApi: c.api,
    nowMs: 1_000_000 + AUTOSTART_RETRY_MS - 1,
  });
  assert.equal(r2.action, 'waiting');
  assert.equal(c.calls.created.length, 2);

  // After 45s backoff when tabs are gone: self-heals by reopening both pinned background tabs.
  const r3 = await ensureAudioWorkspaces({
    allTabs: [],
    audioAccounts: [],
    settings: { autoOpenElevenLabs: true, autoOpenFish: true },
    chromeApi: c.api,
    nowMs: 1_000_000 + AUTOSTART_RETRY_MS + 1,
  });
  assert.equal(r3.action, 'opened');
  assert.equal(c.calls.created.length, 4);
});

test('flags sign-in instead of looping tabs when audio tab redirects to sign-in or is signed out', async () => {
  const c = fakeChrome({
    stored: {
      [AUDIO_AUTOSTART_KEY]: {
        elevenlabs_web: { tabId: 12, lastAttemptMs: 0, disabledByUser: false },
        fish: { tabId: 13, lastAttemptMs: 0, disabledByUser: false },
      },
    },
    openTabs: {
      12: { id: 12, url: 'https://accounts.google.com/o/oauth2/auth', status: 'complete' },
      13: { id: 13, url: 'https://fish.audio/auth/login', status: 'complete' },
    },
  });
  const res = await ensureAudioWorkspaces({
    allTabs: [{ id: 13, url: 'https://fish.audio/auth/login', status: 'complete' }],
    audioAccounts: [],
    settings: { autoOpenElevenLabs: true, autoOpenFish: true },
    chromeApi: c.api,
    nowMs: 2_000_000,
  });
  assert.equal(res.action, 'needs_sign_in');
  assert.equal(res.results.elevenlabs_web.action, 'needs_sign_in');
  assert.equal(res.results.fish.action, 'needs_sign_in');
  assert.equal(res.attentionReasons.length, 2);
  assert.equal(c.calls.created.length, 0);
});

test('auto-triggers when provider is actively selected or observed, unless user explicitly disabled it', async () => {
  const c = fakeChrome();
  const selectedRes = await ensureAudioWorkspaces({
    allTabs: [],
    audioAccounts: [],
    settings: { autoOpenElevenLabs: false, autoOpenFish: false, providers: { audio: 'elevenlabs_web' } },
    chromeApi: c.api,
    nowMs: 1_000_000,
  });
  assert.equal(selectedRes.results.elevenlabs_web.action, 'opened');
  assert.equal(selectedRes.results.fish.action, 'none');
  assert.deepEqual(selectedRes.autoEnabledKeys, ['autoOpenElevenLabs']);

  // Observing a signed-in Fish tab remembers its tabId and flags autoOpenFish for persistence.
  const observedRes = await ensureAudioWorkspaces({
    allTabs: [{ id: 55, url: 'https://fish.audio/text-to-speech/', status: 'complete' }],
    audioAccounts: [{ provider: 'fish', signIn: 'signed_in' }],
    settings: { autoOpenElevenLabs: false, autoOpenFish: false },
    chromeApi: c.api,
    nowMs: 1_000_000 + AUTOSTART_RETRY_MS + 1,
  });
  assert.equal(observedRes.results.fish.action, 'remembered');
  assert.ok(observedRes.autoEnabledKeys.includes('autoOpenFish'));

  // Explicit opt-out stops autostart even if selected or observed.
  await setAudioAutostartPreference('fish', false, c.api.storage.local);
  const optedOut = await ensureAudioWorkspaces({
    allTabs: [],
    audioAccounts: [],
    settings: { autoOpenFish: false, providers: { audio: 'fish' } },
    chromeApi: c.api,
    nowMs: 1_000_000 + AUTOSTART_RETRY_MS * 3,
  });
  assert.equal(optedOut.results.fish.action, 'none');
  assert.equal(c.calls.created.length, 1);
});
