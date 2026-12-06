import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computePostJobCooldownMs,
  handleSettingsSave,
  isFlowError7,
  resetCooldownStateForTests,
  runGatewayTick,
} from '../src/background.js';
import { buildAudioInventory, quoteForJob } from '../src/lib/catalog.js';
import { getSettings, saveSettings, normalizeSettings } from '../src/lib/config.js';
import { claimJob, reportTelemetry } from '../src/lib/gateway-client.js';
import { AUDIO_AUTOSTART_KEY, AUDIO_WORKSPACE_URLS } from '../src/lib/audio-autostart.js';
import { AUTOSTART_KEY } from '../src/lib/flow-autostart.js';

function createChromeMock({ sync = {}, local = {}, tabs = [], onSendMessage = null } = {}) {
  const syncStore = { ...sync };
  const localStore = { ...local };
  const tabList = [...tabs];

  return {
    syncStore,
    localStore,
    chrome: {
      runtime: {
        getManifest: () => ({ version: '1.2.0' }),
      },
      storage: {
        sync: {
          async get(key) {
            if (typeof key === 'string') return { [key]: syncStore[key] };
            return { ...syncStore };
          },
          async set(values) {
            Object.assign(syncStore, values);
          },
        },
        local: {
          async get(keys) {
            if (typeof keys === 'string') return { [keys]: localStore[keys] };
            if (Array.isArray(keys)) {
              const out = {};
              for (const k of keys) out[k] = localStore[k];
              return out;
            }
            return { ...localStore };
          },
          async set(values) {
            Object.assign(localStore, values);
          },
          async remove(keys) {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete localStore[k];
            }
          },
        },
      },
      tabs: {
        async query(filter = {}) {
          if (!filter?.url) return tabList;
          const prefix = String(filter.url).replace(/\*.*$/, '');
          return tabList.filter((t) => String(t.url || '').startsWith(prefix));
        },
        async sendMessage(tabId, msg) {
          if (onSendMessage) return await onSendMessage(tabId, msg);
          return null;
        },
      },
    },
  };
}

test('runGatewayTick sends paused=true heartbeat and echoes new controlRevision when gatewayAuto is false', async () => {
  const mock = createChromeMock({
    sync: {
      unifiedSettings: {
        gatewayAuto: false,
        gatewayUrl: 'http://127.0.0.1:8787',
        gatewayWorkerId: 'story-studio-1',
        gatewayKind: 'all',
      },
    },
    local: {
      unifiedGatewayToken: 'ekw_test_token',
      unifiedControlRevision: 'rev-1',
    },
  });
  globalThis.chrome = mock.chrome;

  const telemetryCalls = [];
  let claimCalls = 0;

  const res = await runGatewayTick({
    reportTelemetry: async (_settings, telemetry, account) => {
      telemetryCalls.push({ telemetry: structuredClone(telemetry), account });
      return { ok: true, control: { dispatchEnabled: false, revision: 'rev-2' } };
    },
    claimJob: async () => {
      claimCalls += 1;
      return { job: null };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(claimCalls, 0);
  assert.equal(telemetryCalls.length, 2);
  assert.equal(telemetryCalls[0].account, null);
  assert.equal(telemetryCalls[0].telemetry.state.paused, true);
  assert.equal(telemetryCalls[0].telemetry.state.connection, 'connected');
  assert.equal(telemetryCalls[0].telemetry.state.controlRevision, 'rev-1');
  assert.equal(telemetryCalls[1].telemetry.state.paused, true);
  assert.equal(telemetryCalls[1].telemetry.state.controlRevision, 'rev-2');
  assert.equal(mock.localStore.unifiedControlRevision, 'rev-2');
});

test('runGatewayTick sets paused=true and echoes controlRevision when Gateway returns dispatchEnabled=false', async () => {
  const mock = createChromeMock({
    sync: {
      unifiedSettings: {
        gatewayAuto: true,
        gatewayUrl: 'http://127.0.0.1:8787',
        gatewayWorkerId: 'story-studio-1',
        gatewayKind: 'all',
      },
    },
    local: {
      unifiedGatewayToken: 'ekw_test_token',
    },
  });
  globalThis.chrome = mock.chrome;

  const telemetryCalls = [];
  let claimCalls = 0;

  const res = await runGatewayTick({
    listArtifacts: async () => [],
    inspectFlowWorkerState: async () => ({
      tab: { id: 1, url: 'https://flow.google.com/project/11111111-1111-1111-1111-111111111111' },
      projectId: '11111111-1111-1111-1111-111111111111',
      account: {
        schema: 1,
        provider: 'flow',
        accountId: 'flow.user',
        source: 'unified.worker',
        observedAt: new Date().toISOString(),
        connection: 'connected',
        signIn: 'signed_in',
        readiness: 'ready',
        balance: null,
      },
      inventory: null,
      reason: '',
    }),
    reportTelemetry: async (_settings, telemetry, account) => {
      telemetryCalls.push({ telemetry: structuredClone(telemetry), account: structuredClone(account) });
      return { ok: true, control: { dispatchEnabled: false, revision: 'rev-paused-9' } };
    },
    claimJob: async () => {
      claimCalls += 1;
      return { job: null };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(claimCalls, 0);
  assert.equal(telemetryCalls.length, 2);
  assert.equal(telemetryCalls[0].telemetry.state.paused, false);
  assert.equal(telemetryCalls[1].telemetry.state.paused, true);
  assert.equal(telemetryCalls[1].telemetry.state.controlRevision, 'rev-paused-9');
  assert.equal(telemetryCalls[1].account.paused, true);
  assert.equal(telemetryCalls[1].account.controlRevision, 'rev-paused-9');
  assert.equal(mock.localStore.unifiedControlRevision, 'rev-paused-9');
});

test('runGatewayTick claims and executes audio job without an open Flow tab', async () => {
  const mock = createChromeMock({
    sync: {
      unifiedSettings: {
        gatewayAuto: true,
        gatewayUrl: 'http://127.0.0.1:8787',
        gatewayWorkerId: 'story-studio-1',
        gatewayKind: 'all',
      },
    },
    local: {
      unifiedGatewayToken: 'ekw_test_token',
      unifiedControlRevision: 'rev-audio',
    },
    tabs: [
      { id: 42, url: 'https://elevenlabs.io/app/speech-synthesis', status: 'complete', active: true },
    ],
    onSendMessage: async (_tabId, msg) => {
      if (msg.type === 'eleven:account') {
        return { ok: true, raw: { accountId: 'elevenlabs_web.user_1', signedIn: true } };
      }
      if (msg.type === 'eleven:inventory') {
        return {
          ok: true,
          raw: {
            voices: [{ id: 'voice_1', title: 'Aria' }],
            modelsPayload: [{ model_id: 'eleven_multilingual_v2', name: 'Multilingual v2', can_do_text_to_speech: true }],
          },
        };
      }
      return null;
    },
  });
  globalThis.chrome = mock.chrome;

  const claimCalls = [];
  const uploaded = [];
  const sha = 'a'.repeat(64);
  const audioPayload = {
    jobId: 'job_audio_123',
    kind: 'audio',
    provider: 'elevenlabs_web',
    model: 'eleven_multilingual_v2',
    voice: 'voice_1',
    text: 'Hello world',
  };

  const res = await runGatewayTick({
    listArtifacts: async () => [],
    saveArtifact: async () => {},
    deleteArtifact: async () => {},
    inspectFlowWorkerState: async () => ({
      tab: null,
      projectId: '',
      account: null,
      inventory: null,
      reason: 'Open Google Flow in this browser',
    }),
    reportTelemetry: async () => ({
      ok: true,
      control: { dispatchEnabled: true, revision: 'rev-audio' },
    }),
    claimJob: async (_settings, telemetry, account, quote, audioInventory) => {
      claimCalls.push({ telemetry, account, quote, audioInventory });
      if (!quote) {
        return { job: null, quoteRequired: { job: audioPayload, payloadSha256: sha } };
      }
      return { job: audioPayload };
    },
    executeAudioJob: async ({ job }) => {
      assert.equal(job.jobId, 'job_audio_123');
      return { buffer: new Uint8Array([1, 2, 3, 4]).buffer, mediaType: 'audio/mpeg' };
    },
    reportResult: async (_settings, jobId, buffer, mediaType) => {
      uploaded.push({ jobId, byteLength: buffer.byteLength, mediaType });
      return { ok: true };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.kind, 'audio');
  assert.equal(res.jobId, 'job_audio_123');
  assert.equal(claimCalls.length, 2);
  assert.equal(claimCalls[0].account.provider, 'elevenlabs_web');
  assert.equal(claimCalls[0].audioInventory.schema, 1);
  assert.equal(claimCalls[0].audioInventory.providers.elevenlabs_web.complete, true);
  assert.equal(claimCalls[1].quote.provider, 'elevenlabs_web');
  assert.equal(claimCalls[1].quote.payloadSha256, sha);
  assert.equal(claimCalls[1].quote.value, 0);
  assert.deepEqual(uploaded, [{ jobId: 'job_audio_123', byteLength: 4, mediaType: 'audio/mpeg' }]);
});

test('runGatewayTick does not abort before claimJob when audio tab is open without Flow tab', async () => {
  const mock = createChromeMock({
    sync: {
      unifiedSettings: {
        gatewayAuto: true,
        gatewayUrl: 'http://127.0.0.1:8787',
        gatewayWorkerId: 'story-studio-1',
        gatewayKind: 'all',
      },
    },
    local: {
      unifiedGatewayToken: 'ekw_test_token',
    },
    tabs: [{ id: 7, url: 'https://fish.audio/', status: 'complete', active: true }],
  });
  globalThis.chrome = mock.chrome;

  let claimCount = 0;
  let seenTelemetry = null;

  const res = await runGatewayTick({
    listArtifacts: async () => [],
    inspectFlowWorkerState: async () => ({
      tab: null,
      projectId: '',
      account: null,
      inventory: null,
      reason: 'Open Google Flow in this browser',
    }),
    reportTelemetry: async (_settings, telemetry) => {
      seenTelemetry = telemetry;
      return { ok: true, control: { dispatchEnabled: true } };
    },
    claimJob: async () => {
      claimCount += 1;
      return { job: null };
    },
  });

  assert.equal(res.ok, true);
  assert.deepEqual(seenTelemetry.audioProviders, ['fish']);
  assert.equal(claimCount, 1);
});

test('handleSettingsSave validates candidate with testGateway before persisting and saves directly when clearing token', async () => {
  const mock = createChromeMock({
    sync: {
      unifiedSettings: {
        gatewayAuto: true,
        gatewayUrl: 'http://127.0.0.1:8787',
        gatewayWorkerId: 'worker-good',
        gatewayKind: 'all',
      },
    },
    local: {
      unifiedGatewayToken: 'ekw_good',
      unifiedControlRevision: 'rev-keep',
    },
  });
  globalThis.chrome = mock.chrome;

  await assert.rejects(
    () =>
      handleSettingsSave(
        { gatewayUrl: 'http://127.0.0.1:9999', gatewayToken: 'ekw_bad' },
        {
          testGateway: async (candidate) => {
            assert.equal(candidate.gatewayUrl, 'http://127.0.0.1:9999');
            assert.equal(candidate.gatewayToken, 'ekw_bad');
            throw new Error('Gateway request failed (401)');
          },
          runGatewayTick: async () => {},
        }
      ),
    /Gateway request failed \(401\)/
  );

  const afterFailed = await getSettings();
  assert.equal(afterFailed.gatewayUrl, 'http://127.0.0.1:8787');
  assert.equal(afterFailed.gatewayToken, 'ekw_good');
  assert.equal(afterFailed.gatewayWorkerId, 'worker-good');

  const okSave = await handleSettingsSave(
    { gatewayUrl: 'http://127.0.0.1:8788', gatewayToken: 'ekw_new' },
    {
      testGateway: async () => ({ ok: true, workerId: 'worker-new', kind: 'all' }),
      runGatewayTick: async () => {},
    }
  );
  assert.equal(okSave.ok, true);
  assert.equal(okSave.settings.hasToken, true);
  assert.equal(okSave.settings.gatewayWorkerId, 'worker-new');

  const afterOk = await getSettings();
  assert.equal(afterOk.gatewayUrl, 'http://127.0.0.1:8788');
  assert.equal(afterOk.gatewayToken, 'ekw_new');
  assert.equal(afterOk.gatewayWorkerId, 'worker-new');

  let testCalledOnClear = false;
  const cleared = await handleSettingsSave(
    { gatewayToken: '' },
    {
      testGateway: async () => {
        testCalledOnClear = true;
        return { ok: true };
      },
      runGatewayTick: async () => {},
    }
  );
  assert.equal(testCalledOnClear, false);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.settings.hasToken, false);

  const afterClear = await getSettings();
  assert.equal(afterClear.gatewayToken, '');
  assert.equal(afterClear.gatewayWorkerId, '');
  assert.equal(afterClear.controlRevision, null);
});

test('runGatewayTick returns { ok: false, error } when Gateway check fails', async () => {
  const mock = createChromeMock({
    sync: {
      unifiedSettings: {
        gatewayAuto: true,
        gatewayUrl: 'http://127.0.0.1:8787',
        gatewayWorkerId: 'story-studio-1',
        gatewayKind: 'all',
      },
    },
    local: {
      unifiedGatewayToken: 'ekw_test_token',
    },
  });
  globalThis.chrome = mock.chrome;

  const res = await runGatewayTick({
    listArtifacts: async () => [],
    inspectFlowWorkerState: async () => ({ tab: null, projectId: '', account: null, inventory: null, reason: '' }),
    reportTelemetry: async () => {
      throw new Error('Gateway request failed (503).');
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error, /503/);
  assert.equal(mock.localStore.unifiedStatus.level, 'warn');
});

test('catalog helpers build schema-1 audio inventory and quote audio jobs', () => {
  const inv = buildAudioInventory(
    {
      elevenlabs_web: {
        complete: true,
        models: [{ id: 'eleven_multilingual_v2', label: 'Multilingual v2' }],
        voices: [{ id: 'voice_1', title: 'Aria' }],
      },
      fish: {
        complete: false,
        models: [{ id: 's2.1-pro' }],
        voices: [{ id: 'v1' }],
      },
    },
    1700000000000
  );
  assert.equal(inv.schema, 1);
  assert.ok(inv.providers.elevenlabs_web);
  assert.equal(inv.providers.fish, undefined);

  const sha = 'b'.repeat(64);
  const quote = quoteForJob(
    { job: { kind: 'audio', provider: 'elevenlabs_web' }, payloadSha256: sha },
    { provider: 'elevenlabs_web', accountId: 'elevenlabs_web.u1' }
  );
  assert.equal(quote.provider, 'elevenlabs_web');
  assert.equal(quote.accountId, 'elevenlabs_web.u1');
  assert.equal(quote.payloadSha256, sha);
  assert.equal(quote.value, 0);
  assert.equal(quote.source, 'audio.elevenlabs_web.free');

  const mismatched = quoteForJob(
    { job: { kind: 'audio', provider: 'fish' }, payloadSha256: sha },
    { provider: 'elevenlabs_web', accountId: 'elevenlabs_web.u1' }
  );
  assert.equal(mismatched, null);
});

test('humanized pacing cannot be disabled: zero ranges clamp to the 3-8s floor and defaults are 5-15s', async () => {
  const { resolvePacingRange, HUMAN_PACING_FLOOR } = await import('../src/background.js');
  const { DEFAULTS } = await import('../src/lib/config.js');
  assert.deepEqual(HUMAN_PACING_FLOOR, { minSeconds: 3, maxSeconds: 8 });
  assert.deepEqual(resolvePacingRange({ controlPacing: { minSeconds: 0, maxSeconds: 0 }, settings: {} }), { minSeconds: 3, maxSeconds: 8 });
  assert.deepEqual(resolvePacingRange({ controlPacing: null, settings: { humanDelayMinSec: 0, humanDelayMaxSec: 0 } }), { minSeconds: 3, maxSeconds: 8 });
  assert.deepEqual(resolvePacingRange({ controlPacing: { minSeconds: 5, maxSeconds: 15 }, settings: {} }), { minSeconds: 5, maxSeconds: 15 });
  assert.equal(DEFAULTS.humanDelayMinSec, 5);
  assert.equal(DEFAULTS.humanDelayMaxSec, 15);
  assert.equal(computePostJobCooldownMs({ controlPacing: { minSeconds: 0, maxSeconds: 0 }, settings: {}, random: () => 0 }), 3000);
});

test('pacing uses control.pacing, falls back to settings, and applies 20-45s backoff on ogiZ0b error 7', () => {
  assert.equal(isFlowError7(new Error('Flow rejected: ogiZ0b (error 7)')), true);
  assert.equal(isFlowError7(new Error('network timeout')), false);

  assert.equal(
    computePostJobCooldownMs({
      controlPacing: { minSeconds: 5, maxSeconds: 15 },
      settings: { humanDelayMinSec: 2, humanDelayMaxSec: 4 },
      random: () => 0.5,
    }),
    10000
  );
  assert.equal(
    computePostJobCooldownMs({
      controlPacing: null,
      settings: { humanDelayMinSec: 2, humanDelayMaxSec: 6 },
      random: () => 0.5,
    }),
    5500
  );
  assert.equal(
    computePostJobCooldownMs({
      controlPacing: { minSeconds: 5, maxSeconds: 15 },
      settings: { humanDelayMinSec: 2, humanDelayMaxSec: 4 },
      error: new Error('ogiZ0b: error 7 rate limit'),
      random: () => 0,
    }),
    20000
  );
  assert.equal(
    computePostJobCooldownMs({
      controlPacing: { minSeconds: 5, maxSeconds: 15 },
      settings: { humanDelayMinSec: 2, humanDelayMaxSec: 4 },
      error: new Error('code: 7'),
      random: () => 1,
    }),
    45000
  );
});

test('runGatewayTick enforces post-job pacing & error 7 cooldown in telemetry and skips claimJob', async () => {
  resetCooldownStateForTests();
  try {
    let now = 1_700_000_000_000;
    const mock = createChromeMock({
      sync: {
        unifiedSettings: {
          gatewayAuto: true,
          gatewayUrl: 'http://127.0.0.1:8787',
          gatewayWorkerId: 'story-studio-1',
          gatewayKind: 'all',
          humanDelayMinSec: 2,
          humanDelayMaxSec: 5,
        },
      },
      local: {
        unifiedGatewayToken: 'ekw_test_token',
      },
    });
    globalThis.chrome = mock.chrome;

    let claims = 0;
    const telemetrySeen = [];
    const baseDeps = {
      nowMs: () => now,
      listArtifacts: async () => [],
      saveArtifact: async () => {},
      deleteArtifact: async () => {},
      detectOpenProviders: () => ({ open: new Set(['elevenlabs_web']) }),
      inspectFlowWorkerState: async () => ({ tab: null, projectId: '', account: null, inventory: null, reason: '' }),
      inspectAudioWorkerState: async () => ({
        accounts: [{
          schema: 1,
          provider: 'elevenlabs_web',
          accountId: 'elevenlabs_web.u1',
          source: 'audio.elevenlabs_web',
          observedAt: new Date(now - 50).toISOString(),
          connection: 'connected',
          signIn: 'signed_in',
          readiness: 'ready',
        }],
        audioInventory: { schema: 1, providers: { elevenlabs_web: { complete: true, models: [], voices: [] } } },
      }),
      reportTelemetry: async (_s, tel) => {
        telemetrySeen.push(tel);
        return { control: { dispatchEnabled: true, pacing: { minSeconds: 8, maxSeconds: 8 } } };
      },
      claimJob: async () => {
        claims += 1;
        return { job: { jobId: `job-${claims}`, kind: 'audio', provider: 'elevenlabs_web', text: 'hi' } };
      },
      executeAudioJob: async () => {
        throw Object.assign(new Error('Flow rejected: ogiZ0b (error 7)'), { ambiguous: false });
      },
      reportFailure: async () => {},
    };

    const first = await runGatewayTick(baseDeps);
    assert.equal(first.ok, false);
    assert.equal(claims, 1);

    // 10s later, still within 20-45s error-7 backoff -> sends telemetry with pacingCooldownUntil & skips claimJob.
    now += 10_000;
    const second = await runGatewayTick(baseDeps);
    assert.equal(second.ok, true);
    assert.equal(second.coolingDown, true);
    assert.equal(claims, 1);
    const secondState = telemetrySeen[telemetrySeen.length - 1].state;
    assert.ok(Date.parse(secondState.pacingCooldownUntil) > now);
    assert.equal(secondState.nextEligibleAt, secondState.pacingCooldownUntil);

    // 50s later, cooldown expired -> allowed to claim again.
    now += 50_000;
    const third = await runGatewayTick({
      ...baseDeps,
      executeAudioJob: async () => ({ buffer: new ArrayBuffer(4), mediaType: 'audio/mpeg' }),
      reportResult: async () => {},
    });
    assert.equal(third.ok, true);
    assert.equal(claims, 2);
  } finally {
    resetCooldownStateForTests();
  }
});

test('telemetry includes extensionVersion in facts and top-level payload on paused and active heartbeats', async () => {
  const mock = createChromeMock({
    sync: {
      unifiedSettings: {
        gatewayAuto: false,
        gatewayUrl: 'http://127.0.0.1:8787',
        gatewayWorkerId: 'story-studio-1',
        gatewayKind: 'all',
      },
    },
    local: { unifiedGatewayToken: 'ekw_test_token' },
  });
  globalThis.chrome = mock.chrome;

  const pausedPayloads = [];
  await runGatewayTick({
    reportTelemetry: async (_s, telemetry) => {
      pausedPayloads.push(structuredClone(telemetry));
      return { ok: true, control: { dispatchEnabled: false } };
    },
  });
  assert.equal(pausedPayloads.length, 1);
  assert.equal(pausedPayloads[0].extensionVersion, '1.2.0');
  assert.equal(pausedPayloads[0].facts.extensionVersion, '1.2.0');

  mock.syncStore.unifiedSettings.gatewayAuto = true;
  const activePayloads = [];
  await runGatewayTick({
    listArtifacts: async () => [],
    inspectFlowWorkerState: async () => ({ tab: null, projectId: '', account: null, inventory: null, reason: '' }),
    reportTelemetry: async (_s, telemetry) => {
      activePayloads.push(structuredClone(telemetry));
      return { ok: true, control: { dispatchEnabled: true } };
    },
    claimJob: async () => ({ job: null }),
  });
  assert.equal(activePayloads.length, 1);
  assert.equal(activePayloads[0].extensionVersion, '1.2.0');
  assert.equal(activePayloads[0].facts.extensionVersion, '1.2.0');

  const prevFetch = globalThis.fetch;
  let postedBody = null;
  globalThis.fetch = async (_url, init) => {
    postedBody = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  try {
    await reportTelemetry(
      { gatewayUrl: 'http://127.0.0.1:8787', gatewayToken: 'ekw_test_token', gatewayWorkerId: 'story-studio-1', gatewayKind: 'all' },
      activePayloads[0],
      null
    );
    assert.equal(postedBody.extensionVersion, '1.2.0');
    assert.equal(postedBody.telemetry.extensionVersion, '1.2.0');
    assert.equal(postedBody.telemetry.facts.extensionVersion, '1.2.0');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('runGatewayTick propagates audio sign-in redirect attention even when Flow is ready and auto-enables selected audio provider', async () => {
  const mock = createChromeMock({
    sync: {
      unifiedSettings: {
        gatewayAuto: true,
        gatewayUrl: 'http://127.0.0.1:8787',
        gatewayWorkerId: 'story-studio-1',
        gatewayKind: 'all',
        autoOpenElevenLabs: true,
      },
    },
    local: {
      unifiedGatewayToken: 'ekw_test_token',
      [AUDIO_AUTOSTART_KEY]: {
        elevenlabs_web: { tabId: 88, lastAttemptMs: 0, disabledByUser: false },
      },
    },
  });
  const openTabs = {
    88: { id: 88, url: 'https://accounts.google.com/signin', status: 'complete' },
  };
  const createdTabs = [];
  mock.chrome.tabs.get = async (id) => {
    if (!openTabs[id]) throw new Error('No tab');
    return openTabs[id];
  };
  mock.chrome.tabs.create = async (opts) => {
    const tab = { id: 99, ...opts, status: 'loading' };
    createdTabs.push(opts);
    return tab;
  };
  globalThis.chrome = mock.chrome;

  const telemetrySeen = [];
  await runGatewayTick({
    nowMs: 5_000_000,
    listArtifacts: async () => [],
    inspectFlowWorkerState: async () => ({
      tab: { id: 1, url: 'https://flow.google.com/project/11111111-1111-1111-1111-111111111111' },
      projectId: '11111111-1111-1111-1111-111111111111',
      account: {
        schema: 1,
        provider: 'flow',
        accountId: 'flow.user',
        source: 'unified.worker',
        observedAt: new Date(5_000_000 - 50).toISOString(),
        connection: 'connected',
        signIn: 'signed_in',
        readiness: 'ready',
        balance: null,
      },
      inventory: null,
      reason: '',
    }),
    reportTelemetry: async (_s, tel) => {
      telemetrySeen.push(structuredClone(tel));
      return { ok: true, control: { dispatchEnabled: true } };
    },
    claimJob: async () => ({ job: null }),
  });

  assert.equal(createdTabs.length, 0);
  assert.equal(telemetrySeen[0].state.attention, true);

  // Selecting fish in settings auto-enables autoOpenFish unless user explicitly turned it off.
  const savedFish = await handleSettingsSave({ providers: { audio: 'fish' } }, { runGatewayTick: async () => {} });
  assert.equal(savedFish.settings.autoOpenFish, true);
  assert.equal(AUDIO_WORKSPACE_URLS.fish, 'https://fish.audio/text-to-speech/');

  const disabledFish = await handleSettingsSave({ autoOpenFish: false }, { runGatewayTick: async () => {} });
  assert.equal(disabledFish.settings.autoOpenFish, false);
  const reselectedFish = await handleSettingsSave({ providers: { audio: 'fish' } }, { runGatewayTick: async () => {} });
  assert.equal(reselectedFish.settings.autoOpenFish, false);
});

test('machineId and machineName normalize from config or local/managed seed and forward in telemetry and claimJob when non-empty', async () => {
  assert.equal(normalizeSettings({}).machineId, '');
  assert.equal(normalizeSettings({}).machineName, '');
  assert.deepEqual(
    {
      id: normalizeSettings({ machineId: '  mac-studio-1  ' }).machineId,
      name: normalizeSettings({ machineName: '  Studio Mac  ' }).machineName,
    },
    { id: 'mac-studio-1', name: 'Studio Mac' }
  );

  // Reads Relay local seed (gatewayRelayMachineId / gatewayRelayMachineName) and managed seed without copying into sync
  const mock = createChromeMock({
    sync: {
      unifiedSettings: {
        gatewayAuto: true,
        gatewayUrl: 'http://127.0.0.1:8787',
        gatewayWorkerId: 'story-studio-1',
        gatewayKind: 'all',
      },
    },
    local: {
      unifiedGatewayToken: 'ekw_test_token',
      gatewayRelayMachineId: 'relay-mac-1',
      gatewayRelayMachineName: 'Render Mac 1',
    },
  });
  mock.chrome.storage.managed = {
    async get() {
      return { machineId: 'managed-mac', machineName: 'Managed Mac' };
    },
  };
  globalThis.chrome = mock.chrome;

  const seeded = await getSettings();
  assert.equal(seeded.machineId, 'relay-mac-1');
  assert.equal(seeded.machineName, 'Render Mac 1');

  // Unrelated saveSettings preserves local seed without pinning stale sync values
  await saveSettings({ gatewayAuto: true });
  assert.equal(mock.syncStore.unifiedSettings.machineId, undefined);

  // Falls back to managed storage when local and sync are empty
  delete mock.localStore.gatewayRelayMachineId;
  delete mock.localStore.gatewayRelayMachineName;
  const fromManaged = await getSettings();
  assert.equal(fromManaged.machineId, 'managed-mac');
  assert.equal(fromManaged.machineName, 'Managed Mac');

  // Restore local seed for runGatewayTick telemetry + claimJob test
  mock.localStore.gatewayRelayMachineId = 'mac-id-99';
  mock.localStore.gatewayRelayMachineName = 'Mac Mini 99';

  const tickTelemetry = [];
  const tickClaims = [];
  await runGatewayTick({
    listArtifacts: async () => [],
    inspectFlowWorkerState: async () => ({ tab: null, projectId: '', account: null, inventory: null, reason: '' }),
    detectOpenProviders: () => ({ open: new Set(['fish']) }),
    inspectAudioWorkerState: async () => ({
      accounts: [{
        schema: 1,
        provider: 'fish',
        accountId: 'fish.u1',
        source: 'unified.worker',
        observedAt: new Date().toISOString(),
        connection: 'connected',
        signIn: 'signed_in',
        readiness: 'ready',
      }],
      audioInventory: { schema: 1, providers: {} },
    }),
    reportTelemetry: async (_s, tel) => {
      tickTelemetry.push(structuredClone(tel));
      return { ok: true, control: { dispatchEnabled: true } };
    },
    claimJob: async (s, tel) => {
      tickClaims.push({ settings: s, telemetry: structuredClone(tel) });
      return { job: null };
    },
  });

  assert.equal(tickTelemetry[0].machineId, 'mac-id-99');
  assert.equal(tickTelemetry[0].machineName, 'Mac Mini 99');
  assert.equal(tickTelemetry[0].facts.machineId, 'mac-id-99');
  assert.equal(tickTelemetry[0].facts.machineName, 'Mac Mini 99');
  assert.equal(tickClaims[0].telemetry.facts.machineId, 'mac-id-99');
  assert.equal(tickClaims[0].telemetry.facts.machineName, 'Mac Mini 99');

  const prevFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, job: null }) };
  };
  try {
    await reportTelemetry(
      { gatewayUrl: 'http://127.0.0.1:8787', gatewayToken: 'ekw_t', gatewayWorkerId: 'w1', machineId: 'mac-id-99', machineName: 'Mac Mini 99' },
      tickTelemetry[0],
      null
    );
    await claimJob(
      { gatewayUrl: 'http://127.0.0.1:8787', gatewayToken: 'ekw_t', gatewayWorkerId: 'w1', machineId: 'mac-id-99', machineName: 'Mac Mini 99' },
      tickTelemetry[0],
      null
    );
    assert.equal(sent[0].body.machineId, 'mac-id-99');
    assert.equal(sent[0].body.machineName, 'Mac Mini 99');
    assert.equal(sent[0].body.telemetry.facts.machineId, 'mac-id-99');
    assert.equal(sent[1].body.machineId, 'mac-id-99');
    assert.equal(sent[1].body.machineName, 'Mac Mini 99');
    assert.equal(sent[1].body.telemetry.facts.machineName, 'Mac Mini 99');

    // Empty machineId/machineName are omitted
    await reportTelemetry(
      { gatewayUrl: 'http://127.0.0.1:8787', gatewayToken: 'ekw_t', gatewayWorkerId: 'w1' },
      { schema: 1, facts: { extensionVersion: '1.2.0' } },
      null
    );
    assert.equal('machineId' in sent[2].body, false);
    assert.equal('machineName' in sent[2].body, false);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('runGatewayTick increments jobsCompletedInProject on successful Flow job and rotates Flow tab when idle', async () => {
  resetCooldownStateForTests();
  try {
    const oldPid = '11111111-1111-1111-1111-111111111111';
    const newPid = '22222222-2222-2222-2222-222222222222';
    let currentUrl = `https://flow.google.com/project/${oldPid}`;
    let tabStatus = 'complete';
    let now = 2_000_000_000;
    const mock = createChromeMock({
      sync: {
        unifiedSettings: {
          gatewayAuto: true,
          gatewayUrl: 'http://127.0.0.1:8787',
          gatewayWorkerId: 'story-studio-1',
          gatewayKind: 'all',
          flowProjectRotateEveryJobs: 1,
        },
      },
      local: {
        unifiedGatewayToken: 'ekw_test_token',
      },
    });
    const updatedUrls = [];
    let clickedNewProject = 0;
    mock.chrome.tabs.query = async ({ url } = {}) => {
      if (url && !String(url).includes('flow.google.com')) return [];
      return [{ id: 15, status: tabStatus, url: currentUrl }];
    };
    mock.chrome.tabs.get = async (id) => {
      if (id !== 15) throw new Error('No tab');
      return { id: 15, status: tabStatus, url: currentUrl };
    };
    mock.chrome.tabs.update = async (_id, opts) => {
      updatedUrls.push(opts.url);
      currentUrl = opts.url;
      return { id: 15, status: tabStatus, url: currentUrl };
    };
    mock.chrome.scripting = {
      async executeScript({ args, func }) {
        if (!args && typeof func === 'function') {
          clickedNewProject += 1;
          currentUrl = `https://flow.google.com/project/${newPid}`;
          return [{ result: { clicked: true } }];
        }
        const [{ op }] = args;
        if (op === 'inspectState') {
          const match = currentUrl.match(/\/project\/([0-9a-f-]+)/i);
          return [{
            result: {
              ok: true,
              result: {
                signedIn: true,
                accountId: 'flow.rot1',
                projectId: match ? match[1] : '',
                credits: { value: 100, unit: 'credits', source: 'flow.nzlxg', observedAt: new Date(now).toISOString() },
              },
            },
          }];
        }
        if (op === 'generateImage') {
          return [{ result: { ok: true, result: { base64: 'AQID', mime: 'image/png' } } }];
        }
        throw new Error(`Unexpected op ${op}`);
      },
    };
    globalThis.chrome = mock.chrome;

    let claims = 0;
    const deps = {
      nowMs: () => now,
      listArtifacts: async () => [],
      saveArtifact: async () => {},
      deleteArtifact: async () => {},
      reportTelemetry: async () => ({ ok: true, control: { dispatchEnabled: true, pacing: { minSeconds: 3, maxSeconds: 3 } } }),
      claimJob: async () => {
        claims += 1;
        if (claims === 1) {
          return { job: { jobId: 'job_flow_rot_1', kind: 'image', prompt: 'Rotate me', modelKey: 'BELUGA', aspectRatio: '16:9' } };
        }
        return { job: null };
      },
      reportResult: async () => ({ ok: true }),
    };

    // Job 1 succeeds in oldPid -> increments jobsCompletedInProject to 1
    const rJob = await runGatewayTick(deps);
    assert.equal(rJob.ok, true);
    assert.equal(rJob.kind, 'image');
    assert.equal(mock.localStore[AUTOSTART_KEY].jobsCompletedInProject, 1);

    // Advance past cooldown -> idle tick triggers rotation to Flow home and skips claimJob
    now += 60_000;
    const rRot = await runGatewayTick(deps);
    assert.equal(rRot.ok, true);
    assert.equal(rRot.autostart, 'rotating');
    assert.equal(claims, 1);
    assert.deepEqual(updatedUrls, ['https://flow.google.com/']);

    // Next tick on Flow home -> clicks New project, which opens newPid
    const rCreate = await runGatewayTick(deps);
    assert.equal(rCreate.ok, true);
    assert.equal(rCreate.autostart, 'creating_project');
    assert.equal(clickedNewProject, 1);

    // Next tick on newPid -> completes rotation, updates remembered projectId, resets counter to 0
    const rDone = await runGatewayTick(deps);
    assert.equal(rDone.ok, true);
    assert.equal(claims, 2);
    assert.equal(mock.localStore[AUTOSTART_KEY].lastProjectId, newPid);
    assert.equal(mock.localStore[AUTOSTART_KEY].jobsCompletedInProject, 0);
  } finally {
    resetCooldownStateForTests();
  }
});

test('runGatewayTick reports Flow error 7 rejection with ambiguous: false and triggers flow_error_7 cooldown', async () => {
  resetCooldownStateForTests();
  try {
    let now = 1_700_000_000_000;
    const pid = '11111111-1111-4111-8111-111111111111';
    const mock = createChromeMock({
      sync: {
        unifiedSettings: {
          gatewayAuto: true,
          gatewayUrl: 'http://127.0.0.1:8787',
          gatewayWorkerId: 'story-studio-err7',
          gatewayKind: 'all',
        },
      },
      local: {
        unifiedGatewayToken: 'ekw_test_token',
      },
    });
    mock.chrome.tabs = {
      query: async () => [{ id: 88, url: `https://flow.google.com/project/${pid}`, status: 'complete' }],
      create: async () => ({ id: 88 }),
      update: async () => ({}),
    };
    mock.chrome.scripting = {
      executeScript: async ({ args }) => {
        const op = args?.[0]?.op;
        if (op === 'inspectState') {
          return [{
            result: {
              ok: true,
              result: {
                signedIn: true,
                accountId: 'flow.err7',
                projectId: pid,
                credits: { value: 10, unit: 'credits', source: 'flow.nzlxg', observedAt: new Date(now).toISOString() },
              },
            },
          }];
        }
        if (op === 'generateImage') {
          return [{ result: { ok: false, error: 'Flow rejected ogiZ0b (error 7).' } }];
        }
        throw new Error(`Unexpected op ${op}`);
      },
    };
    globalThis.chrome = mock.chrome;

    const failures = [];
    const telemetrySeen = [];
    let claims = 0;
    const deps = {
      nowMs: () => now,
      listArtifacts: async () => [],
      saveArtifact: async () => {},
      deleteArtifact: async () => {},
      reportTelemetry: async (_s, tel) => {
        telemetrySeen.push(tel);
        return { ok: true, control: { dispatchEnabled: true, pacing: { minSeconds: 5, maxSeconds: 15 } } };
      },
      claimJob: async () => {
        claims += 1;
        return { job: { jobId: `job_err7_${claims}`, kind: 'image', prompt: 'fail me', modelKey: 'BELUGA', aspectRatio: '16:9' } };
      },
      reportFailure: async (_s, jobId, err, ambiguous) => {
        failures.push({ jobId, message: err?.message, ambiguous });
        return { ok: true };
      },
    };

    const first = await runGatewayTick(deps);
    assert.equal(first.ok, false);
    assert.equal(claims, 1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].ambiguous, false);
    assert.match(failures[0].message, /error 7/);

    // Next tick 10s later should still be in 20-45s flow_error_7 cooldown.
    now += 10_000;
    const second = await runGatewayTick(deps);
    assert.equal(second.ok, true);
    assert.equal(second.coolingDown, true);
    assert.equal(claims, 1);
    const secondState = telemetrySeen[telemetrySeen.length - 1].state;
    const remainSec = (Date.parse(secondState.pacingCooldownUntil) - now) / 1000;
    assert.ok(remainSec >= 10 && remainSec <= 35, `expected flow_error_7 cooldown window, got ${remainSec}s`);
  } finally {
    resetCooldownStateForTests();
  }
});
