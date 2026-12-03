import { getSettings, saveSettings, FLOW_WORKSPACE_URL } from './lib/config.js';
import { buildUnifiedInventory, quoteForJob, resolveImageModelKey, resolveOmniVideoKey } from './lib/catalog.js';
import { detectOpenProviders } from './lib/providers.js';
import { selectPreferredFlowTab, projectIdFromUrl } from './lib/flow-tabs.js';
import { flowCommand } from './lib/flow-exec.js';
import { claimJob, reportFailure, reportProgress, reportResult, reportTelemetry, testGateway } from './lib/gateway-client.js';
import { deleteArtifact, listArtifacts, saveArtifact } from './lib/artifacts.js';

const ALARM_NAME = 'unifiedGatewayTick';
const STATUS_KEY = 'unifiedStatus';
const RECENT_KEY = 'unifiedRecent';

let polling = false;
let executing = false;

function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setStatus(text, level = 'info', extra = {}) {
  await chrome.storage.local.set({ [STATUS_KEY]: { text, level, ts: Date.now(), ...extra } }).catch(() => {});
}

async function addRecent(entry) {
  const cur = (await chrome.storage.local.get(RECENT_KEY).catch(() => ({})))[RECENT_KEY] || [];
  const next = [{ ...entry, ts: Date.now() }, ...cur].slice(0, 8);
  await chrome.storage.local.set({ [RECENT_KEY]: next }).catch(() => {});
}

export async function findOrOpenFlowTab() {
  const tabs = await chrome.tabs.query({ url: `${FLOW_WORKSPACE_URL}/*` });
  const preferred = selectPreferredFlowTab(tabs);
  if (preferred) return preferred;
  const created = await chrome.tabs.create({ url: `${FLOW_WORKSPACE_URL}/`, active: false });
  return created;
}

export async function runFlow(tabId, op, payload = {}, settings = null) {
  const cfg = settings || (await getSettings());
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: flowCommand,
    args: [{ op, payload: { ...payload, rpcFallback: cfg.rpcIds } }],
  });
  if (!result?.ok) throw new Error(result?.error || `Flow ${op} failed.`);
  return result.result;
}

export async function inspectFlowWorkerState(settings = null) {
  const cfg = settings || (await getSettings());
  const tabs = await chrome.tabs.query({ url: `${FLOW_WORKSPACE_URL}/*` });
  const tab = selectPreferredFlowTab(tabs);
  if (!tab) {
    return {
      tab: null,
      projectId: '',
      account: null,
      inventory: null,
      reason: 'Open Google Flow in this browser',
    };
  }
  let pageState = { signedIn: false, accountId: '', projectId: projectIdFromUrl(tab.url), credits: null };
  try {
    pageState = await runFlow(tab.id, 'inspectState', {}, cfg);
  } catch {
    // Tab may still be loading
  }
  const projectId = pageState.projectId || projectIdFromUrl(tab.url) || cfg.flowProjectId || '';
  if (!pageState.signedIn) {
    return {
      tab,
      projectId,
      account: null,
      inventory: null,
      reason: 'Sign in to Google Flow',
    };
  }
  if (!projectId) {
    return {
      tab,
      projectId: '',
      account: null,
      inventory: null,
      reason: 'Open any Google Flow project tab',
    };
  }
  const observedAt = new Date().toISOString();
  const account = {
    schema: 1,
    provider: 'flow',
    accountId: pageState.accountId || 'flow_signed_in',
    source: 'unified.worker',
    observedAt,
    connection: 'connected',
    signIn: 'signed_in',
    readiness: 'ready',
    balance: pageState.credits || null,
  };
  const inventory = buildUnifiedInventory({ signedIn: true, projectId, observedAt });
  return { tab, projectId, account, inventory, reason: '' };
}

export async function retryPendingDeliveries(settings, deps = {}) {
  const sendResult = deps.reportResult || reportResult;
  const items = await listArtifacts().catch(() => []);
  for (const item of items) {
    try {
      await sendResult(settings, item.jobId, item.buffer, item.mediaType, item.creditsAfter || null);
      await deleteArtifact(item.jobId);
      await setStatus(`Delivered retained result for ${item.jobId.slice(0, 10)}.`, 'ok');
    } catch (err) {
      await setStatus(`Retained result ${item.jobId.slice(0, 10)} waiting: ${err.message}`, 'warn');
    }
  }
}

async function fetchImageBytes(imageUrl) {
  const parsed = new URL(String(imageUrl || ''));
  const hostOk =
    parsed.hostname === 'flow-content.google' ||
    parsed.hostname.endsWith('.flow-content.google') ||
    parsed.hostname.endsWith('.googleusercontent.com');
  if (parsed.protocol !== 'https:' || !hostOk) {
    throw new Error('Flow returned an untrusted image URL.');
  }
  const res = await fetch(parsed.href, { credentials: 'omit', redirect: 'error' });
  if (!res.ok) throw new Error(`Image download failed (${res.status}).`);
  const contentType = (res.headers.get('content-type') || 'image/png').split(';')[0].trim().toLowerCase();
  const buffer = await res.arrayBuffer();
  if (!buffer.byteLength) throw new Error('Downloaded image was empty.');
  return {
    buffer,
    mediaType: ['image/png', 'image/jpeg', 'image/webp'].includes(contentType) ? contentType : 'image/png',
  };
}

async function fetchVideoBytes(tabId, projectId, mediaId, settings) {
  const { url } = await runFlow(tabId, 'getMedia', { projectId, mediaId }, settings);
  const parsed = new URL(String(url || ''));
  if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('flow-content.google') || !parsed.pathname.startsWith('/video/')) {
    throw new Error('Flow returned an untrusted video URL.');
  }
  const res = await fetch(parsed.href, { credentials: 'omit', redirect: 'error' });
  if (!res.ok) throw new Error(`Video download failed (${res.status}).`);
  const contentType = (res.headers.get('content-type') || 'video/mp4').split(';')[0].trim().toLowerCase();
  const buffer = await res.arrayBuffer();
  if (!buffer.byteLength) throw new Error('Retrieved video was empty.');
  return { buffer, mediaType: contentType.startsWith('video/') ? contentType : 'video/mp4' };
}

async function executeFlowImageJob({ tab, projectId, job, settings }) {
  const imageInputs = [];
  const refs = Array.isArray(job.referenceImages) ? job.referenceImages : [];
  for (const [idx, ref] of refs.entries()) {
    if (job.jobId) await reportProgress(settings, job.jobId, 'uploading', `Uploading reference ${idx + 1}/${refs.length}`).catch(() => {});
    const up = await runFlow(tab.id, 'uploadImage', {
      projectId,
      base64: ref.dataBase64,
      mime: ref.mediaType,
      fileName: `ref-${idx + 1}.png`,
    }, settings);
    imageInputs.push(up.mediaId);
  }
  if (job.jobId) await reportProgress(settings, job.jobId, 'generating', 'Generating image in Flow').catch(() => {});
  const out = await runFlow(tab.id, 'generateImage', {
    projectId,
    prompt: job.prompt,
    modelId: resolveImageModelKey(job.modelKey || 'BELUGA'),
    aspectRatio: job.aspectRatio || '16:9',
    count: job.count || 1,
    imageInputs,
  }, settings);
  if (out.imageUrl) return await fetchImageBytes(out.imageUrl);
  return { buffer: base64ToArrayBuffer(out.base64), mediaType: out.mime || 'image/png' };
}

async function executeFlowVideoJob({ tab, projectId, job, settings }) {
  const mediaIds = [];
  const refs = Array.isArray(job.referenceImages) ? job.referenceImages : [];
  for (const [idx, ref] of refs.entries()) {
    if (job.jobId) await reportProgress(settings, job.jobId, 'uploading', `Uploading reference ${idx + 1}/${refs.length}`).catch(() => {});
    const up = await runFlow(tab.id, 'uploadImage', {
      projectId,
      base64: ref.dataBase64,
      mime: ref.mediaType,
      fileName: `ref-${idx + 1}.png`,
    }, settings);
    mediaIds.push(up.mediaId);
  }
  const mode = job.videoMode === 'text' || (!mediaIds.length && job.videoMode !== 'image') ? 'text' : 'image';
  const durationSec = Number(job.durationSec) || (mode === 'text' ? 4 : 3);
  const rawModel = String(job.modelKey || '').trim();
  const modelKey = !rawModel || rawModel === 'omni_1_2_flash' || /^macaron_cookie_/.test(rawModel)
    ? resolveOmniVideoKey({ modelFamily: 'omni_1_2_flash', mode, durationSec })
    : rawModel;
  if (job.jobId) await reportProgress(settings, job.jobId, 'submitting', 'Submitting video generation').catch(() => {});
  const submitted = await runFlow(tab.id, 'submitVideo', {
    projectId,
    mode,
    videoSubMode: job.videoSubMode || 'ingredients',
    prompt: job.prompt,
    mediaIds,
    modelKey,
    durationSec,
    resolution: job.resolution || '720p',
    outputCount: Math.max(1, Math.min(4, Number(job.outputCount) || 1)),
    aspectRatio: job.aspectRatio || '16:9',
  }, settings);
  const deadline = Date.now() + 8 * 60 * 1000;
  for (;;) {
    const status = await runFlow(tab.id, 'checkVideo', { projectId, mediaId: submitted.mediaId }, settings);
    if (status.done) break;
    if (status.failed) throw new Error(`Flow video generation failed (status ${status.status}).`);
    if (Date.now() > deadline) throw new Error('Flow video generation timed out.');
    if (job.jobId) await reportProgress(settings, job.jobId, 'generating', 'Rendering video in Flow').catch(() => {});
    await sleep(8000);
  }
  return await fetchVideoBytes(tab.id, projectId, submitted.mediaId, settings);
}

async function executeAudioJob({ job }) {
  const provider = job.provider || 'elevenlabs_web';
  const match = provider === 'fish' ? 'https://fish.audio/*' : 'https://elevenlabs.io/*';
  const tabs = await chrome.tabs.query({ url: match });
  const tab = tabs.find((t) => t.status === 'complete') || tabs[0];
  if (!tab) throw new Error(`Open ${provider === 'fish' ? 'fish.audio' : 'elevenlabs.io'} in Chrome first.`);
  const res = await chrome.tabs.sendMessage(tab.id, {
    type: `${provider === 'fish' ? 'fish' : 'eleven'}:generate`,
    text: job.text,
    voice: job.voice,
    speed: job.speed ?? 1,
    model: job.model,
  });
  if (!res?.ok || !res.base64) throw new Error(res?.error || 'Audio generation failed.');
  return { buffer: base64ToArrayBuffer(res.base64), mediaType: res.mime || 'audio/mpeg' };
}

export async function runGatewayTick(deps = {}) {
  if (polling || executing) return;
  polling = true;
  try {
    const settings = await (deps.getSettings || getSettings)();
    if (!settings.gatewayAuto || !settings.gatewayUrl || !settings.gatewayToken) {
      await setStatus('Gateway Auto paused or not paired.', 'info');
      return;
    }
    if (!settings.gatewayWorkerId) {
      const health = await (deps.testGateway || testGateway)(settings).catch(() => null);
      if (health?.workerId) {
        await saveSettings({ gatewayWorkerId: health.workerId, gatewayKind: health.kind || 'all' });
        settings.gatewayWorkerId = health.workerId;
        settings.gatewayKind = health.kind || 'all';
      }
    }
    await retryPendingDeliveries(settings, deps);
    const inspected = await (deps.inspectFlowWorkerState || inspectFlowWorkerState)(settings);
    const observedMs = Date.now() - 50;
    const observedAt = new Date(observedMs).toISOString();
    const stateAccount = inspected.account
      ? { ...inspected.account, observedAt }
      : {
          schema: 1,
          provider: 'flow',
          accountId: 'flow_unready',
          source: 'unified.worker',
          observedAt,
          connection: inspected.tab ? 'connected' : 'disconnected',
          signIn: 'signed_out',
          readiness: 'not_ready',
        };
    const workerStateFields = {
      ...stateAccount,
      activity: 'idle',
      enabled: true,
      paused: false,
      attention: !inspected.account,
      nextEligibleAt: inspected.account ? observedAt : null,
      controlRevision: settings.controlRevision || null,
      pacing: { minSeconds: settings.humanDelayMinSec, maxSeconds: settings.humanDelayMaxSec },
    };
    const accountPayload = inspected.account ? { ...workerStateFields } : null;
    const telemetry = {
      schema: 1,
      extensionVersion: chrome.runtime.getManifest?.().version || '1.0.0',
      state: workerStateFields,
      ...(inspected.inventory ? { inventory: inspected.inventory } : {}),
    };
    const tel = await (deps.reportTelemetry || reportTelemetry)(settings, telemetry, accountPayload);
    if (tel?.control?.revision && tel.control.revision !== settings.controlRevision) {
      settings.controlRevision = tel.control.revision;
      await chrome.storage.local.set({ unifiedControlRevision: tel.control.revision }).catch(() => {});
      const bumpObservedAt = new Date(Math.max(Date.now(), observedMs + 5)).toISOString();
      telemetry.state.controlRevision = tel.control.revision;
      telemetry.state.observedAt = bumpObservedAt;
      if (telemetry.state.nextEligibleAt) telemetry.state.nextEligibleAt = bumpObservedAt;
      if (accountPayload) {
        accountPayload.controlRevision = tel.control.revision;
        accountPayload.observedAt = bumpObservedAt;
        if (accountPayload.nextEligibleAt) accountPayload.nextEligibleAt = bumpObservedAt;
      }
    }
    if (!inspected.account) {
      await setStatus(inspected.reason || 'Waiting for Flow workspace tab.', 'warn');
      return;
    }
    if (tel?.control?.dispatchEnabled === false) {
      await setStatus('Connected · Dispatch paused in Gateway.', 'info');
      return;
    }

    let claim = await (deps.claimJob || claimJob)(settings, telemetry, accountPayload);
    if (!claim?.job && claim?.quoteRequired) {
      const quote = quoteForJob(claim.quoteRequired, accountPayload);
      if (quote) {
        claim = await (deps.claimJob || claimJob)(settings, telemetry, accountPayload, quote);
      }
    }
    const job = claim?.job;
    if (!job) {
      await setStatus(`Ready · ${inspected.projectId.slice(0, 8)}`, 'ok', { projectId: inspected.projectId, credits: inspected.account.balance?.value ?? null });
      return;
    }

    executing = true;
    await setStatus(`Running ${job.kind}: ${String(job.jobId).slice(0, 10)}…`, 'running');
    try {
      let output;
      if (job.kind === 'image') output = await executeFlowImageJob({ tab: inspected.tab, projectId: inspected.projectId, job, settings });
      else if (job.kind === 'video') output = await executeFlowVideoJob({ tab: inspected.tab, projectId: inspected.projectId, job, settings });
      else if (job.kind === 'audio') output = await executeAudioJob({ job });
      else throw new Error(`Unsupported job kind ${job.kind}`);

      await saveArtifact({ jobId: job.jobId, buffer: output.buffer, mediaType: output.mediaType });
      await (deps.reportResult || reportResult)(settings, job.jobId, output.buffer, output.mediaType);
      await deleteArtifact(job.jobId);
      await addRecent({ kind: job.kind, prompt: job.prompt || job.text || job.jobId, ok: true });
      await setStatus(`Completed ${job.kind} ${String(job.jobId).slice(0, 10)}`, 'ok');
    } catch (err) {
      await (deps.reportFailure || reportFailure)(settings, job.jobId, err, true).catch(() => {});
      await setStatus(`${job.kind} failed: ${err.message}`, 'err');
    } finally {
      executing = false;
      if (!deps.claimJob) {
        setTimeout(() => void runGatewayTick(), 1500);
      }
    }
  } catch (err) {
    await setStatus(`Gateway check: ${err.message}`, 'warn');
  } finally {
    polling = false;
  }
}

async function openOrFocusProviderTab(targetUrl) {
  const url = new URL(String(targetUrl || ''));
  if (url.protocol !== 'https:') throw new Error('Provider URL must use HTTPS.');
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const hit = tabs.find((t) => typeof t.url === 'string' && t.url.startsWith(url.origin));
  if (hit) {
    await chrome.tabs.update(hit.id, { active: true });
    if (hit.windowId !== undefined) {
      await chrome.windows?.update?.(hit.windowId, { focused: true }).catch(() => {});
    }
    return { ok: true, tabId: hit.id, focused: true };
  }
  const created = await chrome.tabs.create({ url: url.href, active: true });
  return { ok: true, tabId: created.id, created: true };
}

async function handleManualGenerate(msg) {
  const settings = await getSettings();
  if (msg.type === 'manual:image') {
    if (msg.provider && msg.provider !== 'flow') {
      throw new Error('Direct browser generation runs on Google Flow. Pick Google Flow or open the provider tab.');
    }
    const tab = await findOrOpenFlowTab();
    const projectId = settings.flowProjectId || projectIdFromUrl(tab.url);
    if (!projectId) throw new Error('Open a Google Flow /project/ tab first.');
    const refs = [];
    for (const ref of msg.references || []) {
      const up = await runFlow(tab.id, 'uploadImage', { projectId, base64: ref.base64, mime: ref.mime, fileName: ref.name || 'ref.png' }, settings);
      refs.push(up.mediaId);
    }
    const out = await runFlow(tab.id, 'generateImage', {
      projectId,
      prompt: msg.prompt,
      modelId: msg.modelId || 'BELUGA',
      aspectRatio: msg.aspectRatio || '16:9',
      imageInputs: refs,
    }, settings);
    const img = out.imageUrl
      ? await fetchImageBytes(out.imageUrl)
      : { buffer: base64ToArrayBuffer(out.base64), mediaType: out.mime || 'image/png' };
    const dataUrl = `data:${img.mediaType};base64,${arrayBufferToBase64(img.buffer)}`;
    await addRecent({ kind: 'image', prompt: msg.prompt, dataUrl, ok: true });
    return { ok: true, dataUrl };
  }
  if (msg.type === 'manual:video') {
    const tab = await findOrOpenFlowTab();
    const projectId = settings.flowProjectId || projectIdFromUrl(tab.url);
    if (!projectId) throw new Error('Open a Google Flow /project/ tab first.');
    const mediaIds = [];
    for (const ref of msg.references || []) {
      const up = await runFlow(tab.id, 'uploadImage', { projectId, base64: ref.base64, mime: ref.mime, fileName: ref.name || 'ref.png' }, settings);
      mediaIds.push(up.mediaId);
    }
    const mode = mediaIds.length ? 'image' : 'text';
    const durationSec = Number(msg.durationSec) || (mode === 'text' ? 4 : 5);
    const modelFamily = msg.modelFamily || msg.modelId || 'omni_1_2_flash';
    const modelKey = modelFamily === 'omni_1_2_flash'
      ? resolveOmniVideoKey({ modelFamily, mode, durationSec })
      : (msg.modelKey || modelFamily);
    const outputCount = Math.max(1, Math.min(4, Number(msg.outputCount) || 1));
    const sub = await runFlow(tab.id, 'submitVideo', {
      projectId,
      mode,
      videoSubMode: msg.videoSubMode || 'ingredients',
      prompt: msg.prompt,
      mediaIds,
      modelKey,
      durationSec,
      resolution: msg.resolution || '720p',
      outputCount,
      aspectRatio: msg.aspectRatio || '16:9',
    }, settings);
    const targetIds = Array.isArray(sub.mediaIds) && sub.mediaIds.length ? sub.mediaIds : [sub.mediaId];
    const deadline = Date.now() + 8 * 60 * 1000;
    for (const mid of targetIds) {
      while (Date.now() < deadline) {
        const st = await runFlow(tab.id, 'checkVideo', { projectId, mediaId: mid }, settings);
        if (st.done) break;
        if (st.failed) throw new Error(`Video failed (status ${st.status}).`);
        await sleep(8000);
      }
      const video = await fetchVideoBytes(tab.id, projectId, mid, settings);
      const dataUrl = `data:${video.mediaType};base64,${arrayBufferToBase64(video.buffer)}`;
      await chrome.downloads.download({ url: dataUrl, filename: `StoryStudio/${Date.now()}-${mid.slice(0, 6)}.mp4`, saveAs: false }).catch(() => {});
    }
    await addRecent({ kind: 'video', prompt: msg.prompt, ok: true });
    return { ok: true, mediaId: sub.mediaId, mediaIds: targetIds };
  }
  if (msg.type === 'manual:audio') {
    const audio = await executeAudioJob({ job: msg });
    const dataUrl = `data:${audio.mediaType};base64,${arrayBufferToBase64(audio.buffer)}`;
    await chrome.downloads.download({ url: dataUrl, filename: `StoryStudio/${Date.now()}.mp3`, saveAs: false }).catch(() => {});
    await addRecent({ kind: 'audio', prompt: msg.text, ok: true });
    return { ok: true };
  }
  throw new Error(`Unknown action ${msg.type}`);
}

export function registerExtensionListeners() {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
  chrome.alarms?.create?.(ALARM_NAME, { periodInMinutes: 0.5 });
  chrome.alarms?.onAlarm?.addListener?.((alarm) => {
    if (alarm.name === ALARM_NAME) void runGatewayTick();
  });
  chrome.runtime?.onInstalled?.addListener?.(() => {
    chrome.alarms?.create?.(ALARM_NAME, { periodInMinutes: 0.5 });
    void runGatewayTick();
  });
  chrome.runtime?.onStartup?.addListener?.(() => {
    chrome.alarms?.create?.(ALARM_NAME, { periodInMinutes: 0.5 });
    void runGatewayTick();
  });
  chrome.tabs?.onUpdated?.addListener?.((_tabId, changeInfo, tab) => {
    if (changeInfo.status === 'complete' && tab?.url?.startsWith(FLOW_WORKSPACE_URL)) {
      void runGatewayTick();
    }
  });
  chrome.runtime?.onMessage?.addListener?.((msg, _sender, sendResponse) => {
    const reply = (p) => p.then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
    if (msg?.type === 'panel:state') {
      reply((async () => {
        const settings = await getSettings();
        const [inspected, allTabs, local, retained] = await Promise.all([
          inspectFlowWorkerState(settings),
          chrome.tabs.query({}).catch(() => []),
          chrome.storage.local.get([STATUS_KEY, RECENT_KEY]).catch(() => ({})),
          listArtifacts().catch(() => []),
        ]);
        const { open, detectedByMode } = detectOpenProviders(allTabs);
        return {
          ok: true,
          settings: { ...settings, hasToken: !!settings.gatewayToken },
          flow: {
            signedIn: !!inspected.account,
            projectId: inspected.projectId || settings.flowProjectId || '',
            credits: inspected.account?.balance?.value ?? null,
            reason: inspected.reason,
          },
          providers: { open: [...open], detected: detectedByMode },
          status: local[STATUS_KEY] || { text: 'Ready', level: 'info' },
          recent: local[RECENT_KEY] || [],
          retainedCount: retained.length,
        };
      })());
      return true;
    }
    if (msg?.type === 'provider:open') {
      reply(openOrFocusProviderTab(msg.url));
      return true;
    }
    if (msg?.type === 'settings:save') {
      reply((async () => {
        const saved = await saveSettings(msg.patch || {});
        if (saved.gatewayUrl && saved.gatewayToken) {
          const health = await testGateway(saved);
          const updated = await saveSettings({ gatewayWorkerId: health.workerId, gatewayKind: health.kind || 'all' });
          void runGatewayTick();
          return { ok: true, settings: updated, health };
        }
        return { ok: true, settings: saved };
      })());
      return true;
    }
    if (msg?.type === 'gateway:tick') {
      reply(runGatewayTick().then(() => ({ ok: true })));
      return true;
    }
    if (String(msg?.type || '').startsWith('manual:')) {
      reply(handleManualGenerate(msg));
      return true;
    }
    return false;
  });
}

if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
  registerExtensionListeners();
}
