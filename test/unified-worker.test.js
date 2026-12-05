import test from 'node:test';
import assert from 'node:assert/strict';
import { selectPreferredFlowTab, projectIdFromUrl } from '../src/lib/flow-tabs.js';
import { buildUnifiedInventory, quoteForJob, resolveOmniVideoKey } from '../src/lib/catalog.js';
import { detectOpenProviders, resolveProvider } from '../src/lib/providers.js';
import { handleGatewayTest, handleRevealToken, handleSettingsSave, runGatewayTick } from '../src/background.js';

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    async get(keys) {
      if (!keys) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, structuredClone(data[k])]));
    },
    async set(patch) {
      Object.assign(data, structuredClone(patch));
    },
    async remove(key) {
      delete data[key];
    },
  };
}

function withFakeChrome(fn) {
  const rows = new Map();
  const prevChrome = globalThis.chrome;
  const prevIdb = globalThis.indexedDB;
  const local = memoryStorage({ unifiedGatewayToken: 'ekw_test_unified' });
  const sync = memoryStorage({
    unifiedSettings: { gatewayAuto: true, gatewayUrl: 'http://127.0.0.1:8787', gatewayWorkerId: 'unified-1', gatewayKind: 'all' },
  });
  const fakeDb = {
    transaction() {
      const tx = {
        objectStore: () => ({
          put(v) { const r = {}; queueMicrotask(() => { rows.set(v.jobId, v); tx.oncomplete?.(); }); return r; },
          getAll() { const r = {}; queueMicrotask(() => { r.result = [...rows.values()]; r.onsuccess?.(); }); return r; },
          delete(k) { const r = {}; queueMicrotask(() => { rows.delete(k); tx.oncomplete?.(); }); return r; },
        }),
      };
      return tx;
    },
  };
  globalThis.indexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => { req.result = fakeDb; req.onsuccess?.(); });
      return req;
    },
  };
  globalThis.chrome = {
    storage: { local, sync },
    runtime: { getManifest: () => ({ version: '1.0.0' }) },
    tabs: { query: async () => [] },
    scripting: { executeScript: async () => [] },
  };
  return Promise.resolve().then(() => fn({ rows, local, sync })).finally(() => {
    globalThis.chrome = prevChrome;
    globalThis.indexedDB = prevIdb;
  });
}

test('selectPreferredFlowTab chooses completed /project/ tab over flow.google.com home tab', () => {
  const home = { id: 1, status: 'complete', url: 'https://flow.google.com/' };
  const project = { id: 2, status: 'complete', url: 'https://flow.google.com/project/4016f7a3-efe5-49e5-b09a-106b6549bd95' };
  assert.equal(selectPreferredFlowTab([home, project]).id, 2);
  assert.equal(projectIdFromUrl(project.url), '4016f7a3-efe5-49e5-b09a-106b6549bd95');
});

test('buildUnifiedInventory reports live image and video models once signed into a Flow project regardless of UI mode', () => {
  const inv = buildUnifiedInventory({
    signedIn: true,
    projectId: '4016f7a3-efe5-49e5-b09a-106b6549bd95',
    observedAt: '2026-12-03T15:00:00Z',
  });
  assert.equal(inv.source, 'live');
  const beluga = inv.models.find((m) => m.id === 'BELUGA' && m.modality === 'image');
  assert.ok(beluga && beluga.aspectRatios.includes('9:16'));
  assert.equal(beluga.maxReferenceImages, 16);
  const omniRef = inv.models.find((m) => m.id === 'macaron_cookie_r2v_3s' && m.modality === 'video');
  assert.ok(omniRef);
  assert.deepEqual(omniRef.durationsSec, [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.deepEqual(omniRef.aspectRatios, ['16:9', '9:16']);
  assert.deepEqual(omniRef.resolutions, ['360p', '720p']);
  assert.deepEqual(omniRef.outputCounts, [1, 2, 3, 4]);
  assert.equal(omniRef.maxReferenceImages, 4);
  const veo = inv.models.find((m) => m.id === 'veo_3_1_t2v_lite' && m.modality === 'video');
  assert.ok(veo);
  assert.deepEqual(veo.durationsSec, [8]);
  assert.deepEqual(veo.resolutions, ['720p']);
  assert.equal(buildUnifiedInventory({ signedIn: false, projectId: '4016f7a3-efe5-49e5-b09a-106b6549bd95' }), null);
});

test('resolveOmniVideoKey maps 3-15s Omni 1.2 Flash durations and preserves Veo key', () => {
  assert.equal(resolveOmniVideoKey({ modelFamily: 'omni_1_2_flash', mode: 'image', durationSec: 15 }), 'macaron_cookie_r2v_15s');
  assert.equal(resolveOmniVideoKey({ modelFamily: 'omni_1_2_flash', mode: 'text', durationSec: 3 }), 'macaron_cookie_t2v_3s');
  assert.equal(resolveOmniVideoKey({ modelFamily: 'omni_1_2_flash', mode: 'image', durationSec: 99 }), 'macaron_cookie_r2v_15s');
  assert.equal(resolveOmniVideoKey({ modelFamily: 'veo_3_1_t2v_lite', mode: 'text', durationSec: 8 }), 'veo_3_1_t2v_lite');
});

test('quoteForJob prices Flow images at 0 credits and Omni 1.2 Flash videos by duration rate and count', () => {
  const acct = { accountId: 'flow.acc1' };
  const sha = 'a'.repeat(64);
  assert.equal(quoteForJob({ payloadSha256: sha, job: { kind: 'image' } }, acct).value, 0);
  assert.equal(quoteForJob({ payloadSha256: sha, job: { kind: 'video', modelKey: 'macaron_cookie_r2v_3s', durationSec: 3, resolution: '720p' } }, acct).value, 9);
  assert.equal(quoteForJob({ payloadSha256: sha, job: { kind: 'video', modelKey: 'macaron_cookie_r2v_3s', durationSec: 15, resolution: '720p', outputCount: 2 } }, acct).value, 90);
});

test('runGatewayTick auto-delivers retained artifacts and executes image & video jobs under kind=all', async () => {
  await withFakeChrome(async ({ rows }) => {
    const projectTab = { id: 9, status: 'complete', url: 'https://flow.google.com/project/4016f7a3-efe5-49e5-b09a-106b6549bd95' };
    chrome.tabs.query = async () => [projectTab];
    chrome.scripting.executeScript = async ({ args }) => {
      const { op } = args[0];
      if (op === 'inspectState') return [{ result: { ok: true, result: { signedIn: true, accountId: 'flow.acc1', projectId: '4016f7a3-efe5-49e5-b09a-106b6549bd95', credits: { value: 500, unit: 'credits', source: 'flow.nzlxg', observedAt: '2026-12-03T15:00:00Z' } } } }];
      if (op === 'generateImage') return [{ result: { ok: true, result: { base64: 'AQID', mime: 'image/png' } } }];
      throw new Error(`Unexpected op ${op}`);
    };

    // Stage one retained result that failed transiently before, verify auto-retry clears it and new image job runs.
    rows.set('retained_1', { jobId: 'retained_1', buffer: new Uint8Array([1, 2]).buffer, mediaType: 'image/png' });
    const delivered = [];
    let claims = 0;

    await runGatewayTick({
      reportTelemetry: async (_s, telemetry) => {
        assert.equal(telemetry.inventory.source, 'live');
        assert.ok(telemetry.inventory.models.some((m) => m.id === 'BELUGA'));
        return { ok: true, control: { dispatchEnabled: true, revision: 'rev-1' } };
      },
      claimJob: async () => {
        claims++;
        if (claims === 1) return { job: { jobId: 'job_img_1', kind: 'image', prompt: 'Roman baker', modelKey: 'BELUGA', aspectRatio: '16:9' } };
        return { job: null };
      },
      reportResult: async (_s, jobId) => {
        delivered.push(jobId);
        return { ok: true };
      },
    });

    assert.deepEqual(delivered, ['retained_1', 'job_img_1']);
    assert.equal(rows.size, 0);
  });
});

test('detectOpenProviders prefers active tab and resolveProvider honors auto vs manual pick', () => {
  const tabs = [
    { active: false, url: 'https://flow.google.com/project/4016f7a3-efe5-49e5-b09a-106b6549bd95' },
    { active: true, url: 'https://chatgpt.com/' },
    { active: false, url: 'https://elevenlabs.io/app/speech-synthesis' },
  ];
  const { open, detectedByMode } = detectOpenProviders(tabs);
  assert.equal(open.has('flow'), true);
  assert.equal(open.has('openai'), true);
  assert.equal(open.has('elevenlabs_web'), true);
  assert.equal(detectedByMode.image, 'openai');
  assert.equal(detectedByMode.video, 'flow');
  assert.equal(detectedByMode.audio, 'elevenlabs_web');

  assert.equal(resolveProvider('image', 'auto', detectedByMode), 'openai');
  assert.equal(resolveProvider('image', 'flow', detectedByMode), 'flow');
  assert.equal(resolveProvider('audio', 'auto', detectedByMode), 'elevenlabs_web');
  assert.equal(resolveProvider('audio', 'fish', detectedByMode), 'fish');
});

test('gateway:testConnection tests candidate credentials without mutating saved settings, and settings:revealToken recovers saved token', async () => {
  await withFakeChrome(async ({ local, sync }) => {
    const beforeSync = await sync.get('unifiedSettings');
    const beforeLocal = await local.get('unifiedGatewayToken');

    const res = await handleGatewayTest(
      { gatewayUrl: 'http://127.0.0.1:9999', gatewayToken: 'ekw_unsaved_probe' },
      {
        testGateway: async (candidate) => {
          assert.equal(candidate.gatewayUrl, 'http://127.0.0.1:9999');
          assert.equal(candidate.gatewayToken, 'ekw_unsaved_probe');
          return { ok: true, workerId: 'probe-worker', kind: 'all' };
        },
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.matchesSaved, false);
    assert.deepEqual(await sync.get('unifiedSettings'), beforeSync);
    assert.deepEqual(await local.get('unifiedGatewayToken'), beforeLocal);

    const savedRes = await handleGatewayTest({}, {
      testGateway: async (candidate) => {
        assert.equal(candidate.gatewayUrl, 'http://127.0.0.1:8787');
        assert.equal(candidate.gatewayToken, 'ekw_test_unified');
        return { ok: true, workerId: 'unified-1', kind: 'all' };
      },
    });
    assert.equal(savedRes.ok, true);
    assert.equal(savedRes.matchesSaved, true);
    const verified = (await local.get('unifiedVerifiedConnection')).unifiedVerifiedConnection;
    assert.equal(verified.workerId, 'unified-1');

    const revealed = await handleRevealToken();
    assert.equal(revealed.ok, true);
    assert.equal(revealed.token, 'ekw_test_unified');

    await handleSettingsSave({ gatewayToken: '' });
    assert.equal((await handleRevealToken()).token, '');
    assert.equal((await local.get('unifiedVerifiedConnection')).unifiedVerifiedConnection, undefined);
  });
});

test('runGatewayTick uploads image references with mime extensions and preserves slot order', async () => {
  await withFakeChrome(async () => {
    const projectTab = { id: 9, status: 'complete', url: 'https://flow.google.com/project/4016f7a3-efe5-49e5-b09a-106b6549bd95' };
    chrome.tabs.query = async () => [projectTab];
    const uploads = [];
    let sentInputs = null;
    chrome.scripting.executeScript = async ({ args }) => {
      const { op, payload } = args[0];
      if (op === 'inspectState') {
        return [{ result: { ok: true, result: { signedIn: true, accountId: 'flow.acc1', projectId: '4016f7a3-efe5-49e5-b09a-106b6549bd95', credits: { value: 500, unit: 'credits', source: 'flow.nzlxg', observedAt: '2026-12-03T15:00:00Z' } } } }];
      }
      if (op === 'uploadImage') {
        uploads.push({ fileName: payload.fileName, mime: payload.mime });
        return [{ result: { ok: true, result: { mediaId: `media_${uploads.length}` } } }];
      }
      if (op === 'generateImage') {
        sentInputs = payload.imageInputs;
        return [{ result: { ok: true, result: { base64: 'AQID', mime: 'image/png' } } }];
      }
      throw new Error(`Unexpected op ${op}`);
    };

    const delivered = [];
    let claims = 0;
    await runGatewayTick({
      reportTelemetry: async () => ({ ok: true, control: { dispatchEnabled: true, revision: 'rev-1' } }),
      claimJob: async () => {
        claims++;
        if (claims === 1) {
          return {
            job: {
              jobId: 'job_img_refs_1',
              kind: 'image',
              prompt: 'Hero wet and muddy',
              modelKey: 'BELUGA',
              aspectRatio: '16:9',
              referenceImages: [
                { mediaType: 'image/jpeg', dataBase64: 'AAAA' },
                { mediaType: 'image/webp', dataBase64: 'BBBB' },
              ],
            },
          };
        }
        return { job: null };
      },
      reportResult: async (_s, jobId) => {
        delivered.push(jobId);
        return { ok: true };
      },
    });

    assert.deepEqual(uploads, [
      { fileName: 'ref-1.jpg', mime: 'image/jpeg' },
      { fileName: 'ref-2.webp', mime: 'image/webp' },
    ]);
    assert.deepEqual(sentInputs, ['media_1', 'media_2']);
    assert.deepEqual(delivered, ['job_img_refs_1']);
  });
});
