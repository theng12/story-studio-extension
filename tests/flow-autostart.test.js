import test from 'node:test';
import assert from 'node:assert/strict';

import { ensureFlowWorkspace, AUTOSTART_KEY, AUTOSTART_RETRY_MS, flowProjectUrl } from '../src/lib/flow-autostart.js';

const PID = '4016f7a3-efe5-49e5-b09a-106b6549bd95';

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
