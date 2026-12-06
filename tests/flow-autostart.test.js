import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ensureFlowWorkspace,
  recordFlowJobCompleted,
  getProjectJobCount,
  AUTOSTART_KEY,
  AUTOSTART_RETRY_MS,
  flowProjectUrl,
} from '../src/lib/flow-autostart.js';
import { DEFAULTS, normalizeSettings } from '../src/lib/config.js';

const PID = '4016f7a3-efe5-49e5-b09a-106b6549bd95';
const PID_2 = '9b22e010-1234-4abc-8def-112233445566';

function fakeChrome({ stored = {}, openTabs = {}, clicked = true } = {}) {
  const store = { ...stored };
  const tabs = { ...openTabs };
  const calls = { created: [], updated: [], scripts: 0 };
  let nextId = 100;
  return {
    calls,
    store,
    api: {
      storage: {
        local: {
          async get(keys) { const out = {}; for (const k of keys) out[k] = store[k]; return out; },
          async set(values) { Object.assign(store, values); },
        },
      },
      tabs: {
        async create(opts) { const tab = { id: nextId++, ...opts, status: 'loading' }; tabs[tab.id] = tab; calls.created.push(opts); return tab; },
        async update(id, opts) { calls.updated.push({ id, ...opts }); return { id, ...opts }; },
        async get(id) { if (!tabs[id]) throw new Error('No tab'); return tabs[id]; },
      },
      scripting: {
        async executeScript() { calls.scripts += 1; return [{ result: { clicked } }]; },
      },
    },
  };
}

test('opens a pinned background Flow tab when none is open, then backs off', async () => {
  const c = fakeChrome();
  const r1 = await ensureFlowWorkspace({ inspected: { tab: null, account: null }, chromeApi: c.api, nowMs: 1_000_000 });
  assert.equal(r1.action, 'opened');
  assert.deepEqual(c.calls.created[0], { url: flowProjectUrl(''), active: false, pinned: true });
  const r2 = await ensureFlowWorkspace({ inspected: { tab: null, account: null }, chromeApi: c.api, nowMs: 1_000_000 + 5_000 });
  assert.equal(r2.action, 'waiting');
  assert.equal(c.calls.created.length, 1);
});

test('reopens the last remembered project after the tab is closed', async () => {
  const c = fakeChrome();
  await ensureFlowWorkspace({
    inspected: { tab: { id: 7, status: 'complete' }, projectId: PID, account: { provider: 'flow' } },
    chromeApi: c.api,
    nowMs: 1,
  });
  assert.equal(c.store[AUTOSTART_KEY].lastProjectId, PID);
  const r = await ensureFlowWorkspace({ inspected: { tab: null, account: null }, chromeApi: c.api, nowMs: AUTOSTART_RETRY_MS + 10 });
  assert.equal(r.action, 'opened');
  assert.equal(c.calls.created[0].url, `https://flow.google.com/project/${PID}`);
});

test('presses New project on the Flow home page when signed in with no project', async () => {
  const c = fakeChrome();
  const r = await ensureFlowWorkspace({
    inspected: { tab: { id: 9, status: 'complete', url: 'https://flow.google.com/' }, projectId: '', account: null, signedIn: true },
    chromeApi: c.api,
    nowMs: 10,
  });
  assert.equal(r.action, 'creating_project');
  assert.equal(c.calls.scripts, 1);
});

test('flags sign-in instead of opening more tabs when its own tab left Flow', async () => {
  const c = fakeChrome({
    stored: { [AUTOSTART_KEY]: { tabId: 5, lastAttemptMs: 0, lastProjectId: '' } },
    openTabs: { 5: { id: 5, url: 'https://accounts.google.com/signin' } },
  });
  const r = await ensureFlowWorkspace({ inspected: { tab: null, account: null }, chromeApi: c.api, nowMs: AUTOSTART_RETRY_MS + 1 });
  assert.equal(r.action, 'needs_sign_in');
  assert.equal(c.calls.created.length, 0);
});

test('autoOpenFlow=false turns it off', async () => {
  const c = fakeChrome();
  const r = await ensureFlowWorkspace({ inspected: { tab: null }, settings: { autoOpenFlow: false }, chromeApi: c.api, nowMs: 1 });
  assert.equal(r.action, 'none');
  assert.equal(c.calls.created.length, 0);
});

test('flowProjectRotateEveryJobs defaults to 150, respects 0 disable, and tracks jobsCompletedInProject per projectId', async () => {
  assert.equal(DEFAULTS.flowProjectRotateEveryJobs, 150);
  assert.equal(normalizeSettings({}).flowProjectRotateEveryJobs, 150);
  assert.equal(normalizeSettings({ flowProjectRotateEveryJobs: 0 }).flowProjectRotateEveryJobs, 0);
  assert.equal(normalizeSettings({ flowProjectRotateEveryJobs: -10 }).flowProjectRotateEveryJobs, 0);
  assert.equal(normalizeSettings({ flowProjectRotateEveryJobs: '25' }).flowProjectRotateEveryJobs, 25);

  const c = fakeChrome();
  assert.equal(await recordFlowJobCompleted(PID, c.api.storage.local), 1);
  assert.equal(await recordFlowJobCompleted(PID, c.api.storage.local), 2);
  assert.equal(await recordFlowJobCompleted(PID_2, c.api.storage.local), 1);
  assert.equal(getProjectJobCount(c.store[AUTOSTART_KEY], PID), 2);
  assert.equal(getProjectJobCount(c.store[AUTOSTART_KEY], PID_2), 1);

  // Disabled when flowProjectRotateEveryJobs === 0
  const rDisabled = await ensureFlowWorkspace({
    inspected: { tab: { id: 7, status: 'complete' }, projectId: PID, account: { provider: 'flow' } },
    settings: { flowProjectRotateEveryJobs: 0 },
    chromeApi: c.api,
    nowMs: 1000,
    isIdle: true,
  });
  assert.equal(rDisabled.action, 'remembered');
  assert.equal(c.calls.updated.length, 0);

  // Does not rotate while busy (isIdle: false)
  const rBusy = await ensureFlowWorkspace({
    inspected: { tab: { id: 7, status: 'complete' }, projectId: PID, account: { provider: 'flow' } },
    settings: { flowProjectRotateEveryJobs: 2 },
    chromeApi: c.api,
    nowMs: 1000,
    isIdle: false,
  });
  assert.equal(rBusy.action, 'remembered');
  assert.equal(c.calls.updated.length, 0);
});

test('idle Flow project rotation navigates to home, clicks New project with backoff/sign-in guards, updates projectId, and resets counter', async () => {
  const c = fakeChrome({
    stored: {
      [AUTOSTART_KEY]: {
        tabId: 7,
        lastAttemptMs: 0,
        lastProjectId: PID,
        jobsCompletedInProject: 3,
        projectJobCounts: { [PID]: 3 },
      },
    },
    openTabs: { 7: { id: 7, status: 'complete', url: `https://flow.google.com/project/${PID}` } },
  });

  // 1. Idle worker reaches threshold -> navigates pinned Flow tab to https://flow.google.com/
  const r1 = await ensureFlowWorkspace({
    inspected: { tab: { id: 7, status: 'complete' }, projectId: PID, account: { provider: 'flow' } },
    settings: { flowProjectRotateEveryJobs: 3 },
    chromeApi: c.api,
    nowMs: 10_000,
    isIdle: true,
  });
  assert.equal(r1.action, 'rotating');
  assert.deepEqual(c.calls.updated, [{ id: 7, url: 'https://flow.google.com/' }]);
  assert.equal(c.store[AUTOSTART_KEY].rotatingFromProjectId, PID);

  // 2. Tab reaches Flow home -> triggers clickNewProjectInPage instead of returning to old project
  const r2 = await ensureFlowWorkspace({
    inspected: { tab: { id: 7, status: 'complete', url: 'https://flow.google.com/' }, projectId: '', account: null, signedIn: true },
    settings: { flowProjectRotateEveryJobs: 3 },
    chromeApi: c.api,
    nowMs: 11_000,
    isIdle: true,
  });
  assert.equal(r2.action, 'creating_project');
  assert.equal(c.calls.scripts, 1);
  assert.equal(c.calls.updated.length, 1);

  // 3. Inside AUTOSTART_RETRY_MS backoff while creation is pending -> waits
  const r3 = await ensureFlowWorkspace({
    inspected: { tab: { id: 7, status: 'complete', url: 'https://flow.google.com/' }, projectId: '', account: null, signedIn: true },
    settings: { flowProjectRotateEveryJobs: 3 },
    chromeApi: c.api,
    nowMs: 11_000 + 5_000,
    isIdle: true,
  });
  assert.equal(r3.action, 'waiting');
  assert.equal(c.calls.scripts, 1);

  // 4. After backoff elapses, if signed out on Flow home -> flags needs_sign_in
  const r4 = await ensureFlowWorkspace({
    inspected: { tab: { id: 7, status: 'complete', url: 'https://flow.google.com/' }, projectId: '', account: null, signedIn: false },
    settings: { flowProjectRotateEveryJobs: 3 },
    chromeApi: c.api,
    nowMs: 11_000 + AUTOSTART_RETRY_MS + 1,
    isIdle: true,
  });
  assert.equal(r4.action, 'needs_sign_in');

  // 5. New project opens -> updates remembered projectId and resets jobsCompletedInProject to 0
  const r5 = await ensureFlowWorkspace({
    inspected: { tab: { id: 7, status: 'complete', url: `https://flow.google.com/project/${PID_2}` }, projectId: PID_2, account: { provider: 'flow' } },
    settings: { flowProjectRotateEveryJobs: 3 },
    chromeApi: c.api,
    nowMs: 11_000 + AUTOSTART_RETRY_MS + 2_000,
    isIdle: true,
  });
  assert.equal(r5.action, 'rotated');
  assert.equal(r5.projectId, PID_2);
  assert.equal(c.store[AUTOSTART_KEY].lastProjectId, PID_2);
  assert.equal(c.store[AUTOSTART_KEY].jobsCompletedInProject, 0);
  assert.equal(c.store[AUTOSTART_KEY].rotatingFromProjectId, '');
  assert.equal(getProjectJobCount(c.store[AUTOSTART_KEY], PID), 0);
  assert.equal(getProjectJobCount(c.store[AUTOSTART_KEY], PID_2), 0);
});
