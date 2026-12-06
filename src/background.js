import { getSettings, saveSettings, normalizeSettings, FLOW_WORKSPACE_URL } from './lib/config.js';
import { buildAudioInventory, buildUnifiedInventory, quoteForJob, resolveImageModelKey, resolveOmniVideoKey } from './lib/catalog.js';
import { detectOpenProviders, findProvider } from './lib/providers.js';
import { selectPreferredFlowTab, projectIdFromUrl } from './lib/flow-tabs.js';
import { flowCommand } from './lib/flow-exec.js';
import { claimJob, reportFailure, reportProgress, reportResult, reportTelemetry, testGateway } from './lib/gateway-client.js';
import { deleteArtifact, listArtifacts, saveArtifact } from './lib/artifacts.js';
import { ensureFlowWorkspace, recordFlowJobCompleted } from './lib/flow-autostart.js';
import { AUDIO_AUTOSTART_KEY, ensureAudioWorkspaces, setAudioAutostartPreference } from './lib/audio-autostart.js';

const ALARM_NAME = 'unifiedGatewayTick';
const STATUS_KEY = 'unifiedStatus';
const RECENT_KEY = 'unifiedRecent';
const VERIFIED_KEY = 'unifiedVerifiedConnection';
const QUOTA_CACHE_KEY = 'unifiedQuotaProbeCache';
const COOLDOWN_STATE_KEY = 'unifiedCooldownState';
const PAIRED_KEY = 'unifiedPairedVersions';
const DEFAULT_PACING = { minSeconds: 5, maxSeconds: 15 };
// Humanized pacing is always on: no configuration (Gateway, Relay or panel) can disable it.
// A zero or too-tight range is raised to this floor so back-to-back jobs never look scripted.
export const HUMAN_PACING_FLOOR = Object.freeze({ minSeconds: 3, maxSeconds: 8 });
const FLOW_ERROR_7_MIN_SEC = 20;
const FLOW_ERROR_7_MAX_SEC = 45;
export const QUOTA_PROBE_INTERVAL_MS = 12 * 3600 * 1000;

let polling = false;
let executing = false;
const quotaCacheMem = { controls: {}, probes: {} };
const cooldownStateMem = { cooldownUntilMs: 0, reason: null, controlPacing: null, loaded: false };

export function resetQuotaCacheForTests() {
  quotaCacheMem.controls = {};
  quotaCacheMem.probes = {};
}

export function resetCooldownStateForTests() {
  cooldownStateMem.cooldownUntilMs = 0;
  cooldownStateMem.reason = null;
  cooldownStateMem.controlPacing = null;
  cooldownStateMem.loaded = false;
}

export function isFlowError7(err) {
  return /ogiZ0b|error\s*7|\bcode\s*[:=]\s*7\b/i.test(String(err?.message || err || ''));
}

function applyHumanFloor(minSeconds, maxSeconds) {
  const min = Math.max(HUMAN_PACING_FLOOR.minSeconds, minSeconds);
  const max = Math.max(min, HUMAN_PACING_FLOOR.maxSeconds, maxSeconds);
  return { minSeconds: min, maxSeconds: max };
}

export function resolvePacingRange({ controlPacing = null, settings = {} } = {}) {
  if (
    controlPacing &&
    Number.isFinite(Number(controlPacing.minSeconds)) &&
    Number.isFinite(Number(controlPacing.maxSeconds))
  ) {
    const minSeconds = Math.max(0, Number(controlPacing.minSeconds));
    const maxSeconds = Math.max(minSeconds, Number(controlPacing.maxSeconds));
    return applyHumanFloor(minSeconds, maxSeconds);
  }
  const minRaw = settings?.humanDelayMinSec;
  const maxRaw = settings?.humanDelayMaxSec;
  const minSeconds = Math.max(0, Number.isFinite(Number(minRaw)) ? Number(minRaw) : DEFAULT_PACING.minSeconds);
  const maxSeconds = Math.max(
    minSeconds,
    Number.isFinite(Number(maxRaw)) ? Number(maxRaw) : DEFAULT_PACING.maxSeconds
  );
  return applyHumanFloor(minSeconds, maxSeconds);
}

export function computePostJobCooldownMs({
  controlPacing = null,
  settings = {},
  error = null,
  random = Math.random,
} = {}) {
  const raw = typeof random === 'function' ? Number(random()) : Math.random();
  const r = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
  if (error && isFlowError7(error)) {
    return Math.round((FLOW_ERROR_7_MIN_SEC + r * (FLOW_ERROR_7_MAX_SEC - FLOW_ERROR_7_MIN_SEC)) * 1000);
  }
  const { minSeconds, maxSeconds } = resolvePacingRange({ controlPacing, settings });
  return Math.round((minSeconds + r * (maxSeconds - minSeconds)) * 1000);
}

export function shouldSkipCreditProbe(quotaCtrl, cachedProbe, now = Date.now()) {
  if (!quotaCtrl || quotaCtrl.state !== 'exhausted') return false;
  const resetAtMs = quotaCtrl.resetAt != null ? Number(quotaCtrl.resetAt) * 1000 : null;
  if (resetAtMs != null && Number.isFinite(resetAtMs) && now >= resetAtMs) return false;
  const lastProbeMs = cachedProbe?.observedAtMs ? Number(cachedProbe.observedAtMs) : 0;
  const recheckMs = quotaCtrl.recheckRequestedAt != null ? Number(quotaCtrl.recheckRequestedAt) * 1000 : 0;
  if (recheckMs > lastProbeMs) return false;
  const intervalMs = Math.max(60, Number(quotaCtrl.probeIntervalSeconds || QUOTA_PROBE_INTERVAL_MS / 1000)) * 1000;
  return lastProbeMs > 0 && now - lastProbeMs < intervalMs;
}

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

function hasChromeStorageLocal() {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

async function storageLocalSet(values) {
  if (!hasChromeStorageLocal()) return;
  await chrome.storage.local.set(values).catch(() => {});
}

async function storageLocalRemove(keys) {
  if (!hasChromeStorageLocal() || !chrome.storage.local.remove) return;
  await chrome.storage.local.remove(keys).catch(() => {});
}

function extensionVersion() {
  return typeof chrome !== 'undefined' ? chrome.runtime?.getManifest?.()?.version || '1.0.0' : '1.0.0';
}

function telemetryEnvelope({ state, inventory = null, audioProviders = [], settings = null } = {}) {
  const version = extensionVersion();
  const machineId = String(settings?.machineId || '').trim();
  const machineName = String(settings?.machineName || '').trim();
  return {
    schema: 1,
    extensionVersion: version,
    ...(machineId ? { machineId } : {}),
    ...(machineName ? { machineName } : {}),
    facts: {
      extensionVersion: version,
      ...(machineId ? { machineId } : {}),
      ...(machineName ? { machineName } : {}),
    },
    state,
    ...(inventory ? { inventory } : {}),
    ...(audioProviders.length ? { audioProviders } : {}),
  };
}

export function versionLabel(extVersion, gatewayVersion) {
  return `Story Studio Extension v${extVersion}${gatewayVersion ? ` · Gateway ${gatewayVersion}` : ''}`;
}

async function refreshActionTitle(gatewayVersion = null) {
  if (typeof chrome === 'undefined' || !chrome.action?.setTitle) return;
  await chrome.action.setTitle({ title: versionLabel(extensionVersion(), gatewayVersion) }).catch?.(() => {});
}

async function recordPairedVersions(gatewayVersion) {
  await storageLocalSet({ [PAIRED_KEY]: { gatewayVersion, seenAt: Date.now() } });
  await refreshActionTitle(gatewayVersion);
}

async function queryAllTabs(deps = {}) {
  if (deps.queryTabs) return await deps.queryTabs();
  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    return await chrome.tabs.query({}).catch(() => []);
  }
  return [];
}

function sanitizeSettings(settings) {
  if (!settings) return settings;
  const { gatewayToken, ...rest } = settings;
  return { ...rest, hasToken: Boolean(gatewayToken) };
}

async function setStatus(text, level = 'info', extra = {}) {
  await storageLocalSet({ [STATUS_KEY]: { text, level, ts: Date.now(), ...extra } });
}

async function addRecent(entry) {
  if (!hasChromeStorageLocal()) return;
  const cur = (await chrome.storage.local.get(RECENT_KEY).catch(() => ({})))[RECENT_KEY] || [];
  const next = [{ ...entry, ts: Date.now() }, ...cur].slice(0, 8);
  await storageLocalSet({ [RECENT_KEY]: next });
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

export async function inspectFlowWorkerState(settings = null, options = {}) {
  const cfg = settings || (await getSettings());
  const tabs = await chrome.tabs.query({ url: `${FLOW_WORKSPACE_URL}/*` });
  const tab = selectPreferredFlowTab(tabs);
  if (!tab) {
    return {
      tab: null,
      projectId: '',
      account: null,
      inventory: null,
      signedIn: false,
      reason: 'Open Google Flow in this browser',
    };
  }
  let pageState = { signedIn: false, accountId: '', projectId: projectIdFromUrl(tab.url), credits: null };
  try {
    pageState = await runFlow(tab.id, 'inspectState', { skipCreditProbe: Boolean(options?.skipCreditProbe) }, cfg);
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
      signedIn: false,
      reason: 'Sign in to Google Flow',
    };
  }
  if (!projectId) {
    return {
      tab,
      projectId: '',
      account: null,
      inventory: null,
      signedIn: true,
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
    quotaCadence: 'daily',
    balance: pageState.credits || null,
  };
  const inventory = buildUnifiedInventory({ signedIn: true, projectId, observedAt });
  return { tab, projectId, account, inventory, signedIn: true, reason: '' };
}

export async function retryPendingDeliveries(settings, deps = {}) {
  const sendResult = deps.reportResult || reportResult;
  const listPending = deps.listArtifacts || listArtifacts;
  const removePending = deps.deleteArtifact || deleteArtifact;
  const items = await listPending().catch(() => []);
  for (const item of items) {
    try {
      await sendResult(settings, item.jobId, item.buffer, item.mediaType, item.creditsAfter || null);
      await removePending(item.jobId);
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

const MEDIA_TYPE_EXTENSIONS = Object.freeze({
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/png': 'png',
});

function referenceFileName(index, mediaType) {
  const mime = String(mediaType || '').split(';')[0].trim().toLowerCase();
  const ext = MEDIA_TYPE_EXTENSIONS[mime] || 'png';
  return `ref-${index + 1}.${ext}`;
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
      fileName: referenceFileName(idx, ref.mediaType),
    }, settings);
    if (!up?.mediaId) {
      throw new Error(`Flow reference upload ${idx + 1}/${refs.length} did not return a media id.`);
    }
    imageInputs.push(up.mediaId);
  }
  if (imageInputs.length !== refs.length) {
    throw new Error(`Expected ${refs.length} uploaded Flow reference slot(s), got ${imageInputs.length}.`);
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
      fileName: referenceFileName(idx, ref.mediaType),
    }, settings);
    if (!up?.mediaId) {
      throw new Error(`Flow video reference upload ${idx + 1}/${refs.length} did not return a media id.`);
    }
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
  if (!res?.ok || !res.base64) {
    throw Object.assign(new Error(res?.error || 'Audio generation failed.'), {
      limit: Boolean(res?.limit),
      ambiguous: res?.ambiguous === false ? false : true,
    });
  }
  return { buffer: base64ToArrayBuffer(res.base64), mediaType: res.mime || 'audio/mpeg' };
}

function extractAudioInventoryModels(providerId, raw) {
  if (!raw || typeof raw !== 'object') return [];
  if (Array.isArray(raw.models)) {
    return raw.models
      .map((m) => ({
        id: String(m?.id || m?.model_id || '').trim(),
        ...(m?.label || m?.name ? { label: String(m.label || m.name).trim() } : {}),
      }))
      .filter((m) => m.id);
  }
  if (providerId === 'elevenlabs_web') {
    const list = Array.isArray(raw.modelsPayload) ? raw.modelsPayload : raw.modelsPayload?.models;
    if (!Array.isArray(list)) return [];
    return list
      .filter((m) => m?.can_do_text_to_speech !== false)
      .map((m) => ({
        id: String(m?.model_id || m?.id || '').trim(),
        ...(m?.name || m?.label ? { label: String(m.name || m.label).trim() } : {}),
      }))
      .filter((m) => m.id);
  }
  const fishList = raw.fishModelOptions?.models;
  if (!Array.isArray(fishList)) return [];
  return fishList
    .map((m) => ({
      id: String(m?.id || '').trim(),
      ...(m?.label ? { label: String(m.label).trim() } : {}),
    }))
    .filter((m) => m.id);
}

export async function inspectAudioWorkerState(allTabs = [], deps = {}) {
  if (deps.inspectAudioWorkerState) {
    return await deps.inspectAudioWorkerState(allTabs);
  }
  const tabs = Array.isArray(allTabs) ? allTabs : [];
  const sendMessage = deps.sendMessage || (typeof chrome !== 'undefined' ? chrome.tabs?.sendMessage?.bind(chrome.tabs) : null);
  const accounts = [];
  const rawProviders = {};
  const observedAt = new Date().toISOString();

  for (const providerId of ['elevenlabs_web', 'fish']) {
    const meta = findProvider('audio', providerId);
    if (!meta) continue;
    const matching = tabs.filter((t) => typeof t?.url === 'string' && meta.match.test(t.url));
    if (!matching.length) continue;
    const tab = matching.find((t) => t.status === 'complete') || matching[0];
    if (!sendMessage || tab?.id == null) continue;
    const prefix = providerId === 'fish' ? 'fish' : 'eleven';
    const skipProbe = Boolean(deps?.skipCreditProbeByProvider?.[providerId]);
    const [accRes, invRes] = await Promise.all([
      sendMessage(tab.id, { type: `${prefix}:account`, skipCreditProbe: skipProbe }).catch(() => null),
      sendMessage(tab.id, { type: `${prefix}:inventory` }).catch(() => null),
    ]);
    if (accRes?.ok && accRes.raw?.signedIn && accRes.raw?.accountId) {
      accounts.push({
        schema: 1,
        provider: providerId,
        accountId: accRes.raw.accountId,
        source: 'unified.worker',
        observedAt,
        connection: 'connected',
        signIn: 'signed_in',
        readiness: 'ready',
        quotaCadence: accRes.raw.quotaCadence || 'monthly',
        balance: accRes.raw.balance || null,
        ...(accRes.raw.resetAt ? { resetAt: accRes.raw.resetAt } : {}),
        ...(accRes.raw.plan ? { plan: accRes.raw.plan } : {}),
      });
    }
    if (invRes?.ok && invRes.raw) {
      const models = extractAudioInventoryModels(providerId, invRes.raw);
      const voices = (Array.isArray(invRes.raw.voices) ? invRes.raw.voices : [])
        .map((v) => ({
          id: String(v?.id || v?.voice_id || '').trim(),
          ...(v?.title || v?.name ? { title: String(v.title || v.name).trim() } : {}),
        }))
        .filter((v) => v.id);
      const fishBlocked =
        providerId === 'fish' &&
        (invRes.raw.verificationRequired === true ||
          invRes.raw.voicesComplete === false ||
          invRes.raw.fishModelOptions?.complete === false);
      if (!fishBlocked && models.length && voices.length) {
        rawProviders[providerId] = { complete: true, models, voices };
      }
    }
  }

  return {
    accounts,
    audioInventory: buildAudioInventory(rawProviders, Date.now() - 50),
  };
}

function buildWorkerState({
  baseAccount,
  observedAt,
  paused = false,
  attention = false,
  nextEligibleAt = null,
  pacingCooldownUntil = null,
  controlRevision = null,
  pacing = null,
  settings,
}) {
  return {
    ...baseAccount,
    observedAt,
    activity: 'idle',
    enabled: true,
    paused,
    attention,
    nextEligibleAt,
    pacingCooldownUntil,
    controlRevision,
    pacing: pacing || resolvePacingRange({ settings }),
  };
}

export async function runGatewayTick(deps = {}) {
  if (polling || executing) return { ok: true, skipped: true };
  polling = true;
  try {
    const loadSettings = deps.getSettings || getSettings;
    const persistSettings = deps.saveSettings || saveSettings;
    const sendTelemetry = deps.reportTelemetry || reportTelemetry;
    const sendClaim = deps.claimJob || claimJob;
    const sendResult = deps.reportResult || reportResult;
    const sendFailure = deps.reportFailure || reportFailure;
    const storeArtifact = deps.saveArtifact || saveArtifact;
    const removeArtifact = deps.deleteArtifact || deleteArtifact;

    const settings = await loadSettings();
    if (!settings.gatewayUrl || !settings.gatewayToken) {
      await setStatus('Gateway not paired.', 'info');
      return { ok: true };
    }
    if (!settings.gatewayWorkerId) {
      const health = await (deps.testGateway || testGateway)(settings).catch(() => null);
      if (health?.workerId) {
        await persistSettings({ gatewayWorkerId: health.workerId, gatewayKind: health.kind || 'all' });
        settings.gatewayWorkerId = health.workerId;
        settings.gatewayKind = health.kind || 'all';
      }
    }

    if (!settings.gatewayAuto) {
      const observedMs = Date.now() - 50;
      const observedAt = new Date(observedMs).toISOString();
      const pausedTelemetry = telemetryEnvelope({
        state: {
          schema: 1,
          source: 'unified.worker',
          observedAt,
          connection: 'connected',
          signIn: 'signed_in',
          readiness: 'ready',
          activity: 'idle',
          enabled: true,
          paused: true,
          attention: false,
          controlRevision: settings.controlRevision || null,
          pacing: { minSeconds: settings.humanDelayMinSec, maxSeconds: settings.humanDelayMaxSec },
        },
        settings,
      });
      const tel = await sendTelemetry(settings, pausedTelemetry, null);
      if (tel?.control?.revision && tel.control.revision !== settings.controlRevision) {
        settings.controlRevision = tel.control.revision;
        await storageLocalSet({ unifiedControlRevision: tel.control.revision });
        pausedTelemetry.state.controlRevision = tel.control.revision;
        pausedTelemetry.state.observedAt = new Date(Math.max(Date.now(), observedMs + 5)).toISOString();
        await sendTelemetry(settings, pausedTelemetry, null).catch(() => {});
      }
      await setStatus('Gateway Auto paused.', 'info');
      return { ok: true };
    }

    await retryPendingDeliveries(settings, deps);
    const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now();
    const storedData = hasChromeStorageLocal()
      ? await chrome.storage.local.get([QUOTA_CACHE_KEY, COOLDOWN_STATE_KEY]).catch(() => ({}))
      : {};
    const storedQuota = storedData[QUOTA_CACHE_KEY];
    if (storedQuota && typeof storedQuota === 'object') {
      if (storedQuota.controls) Object.assign(quotaCacheMem.controls, storedQuota.controls);
      if (storedQuota.probes) Object.assign(quotaCacheMem.probes, storedQuota.probes);
    }
    const storedCooldown = storedData[COOLDOWN_STATE_KEY];
    if (hasChromeStorageLocal()) {
      cooldownStateMem.cooldownUntilMs = Number(storedCooldown?.cooldownUntilMs || 0);
      cooldownStateMem.reason = storedCooldown?.reason || null;
      cooldownStateMem.controlPacing = storedCooldown?.controlPacing || null;
    }
    const activePacing = resolvePacingRange({ controlPacing: cooldownStateMem.controlPacing, settings });
    const inCooldown = cooldownStateMem.cooldownUntilMs > nowMs;
    const cooldownIso = inCooldown ? new Date(cooldownStateMem.cooldownUntilMs).toISOString() : null;
    const skipCreditProbeByProvider = {};
    for (const prov of ['flow', 'elevenlabs_web', 'fish']) {
      skipCreditProbeByProvider[prov] = shouldSkipCreditProbe(
        quotaCacheMem.controls[prov],
        quotaCacheMem.probes[prov],
        nowMs,
      );
    }
    const [inspected, allTabs] = await Promise.all([
      (deps.inspectFlowWorkerState || inspectFlowWorkerState)(settings, {
        skipCreditProbe: skipCreditProbeByProvider.flow,
      }),
      queryAllTabs(deps),
    ]);
    const { open: openProviders } = (deps.detectOpenProviders || detectOpenProviders)(allTabs);
    const audioState = await inspectAudioWorkerState(allTabs, { ...deps, skipCreditProbeByProvider });
    const openAudioProviders = ['fish', 'elevenlabs_web'].filter((id) => openProviders.has(id));
    const audioAccounts = Array.isArray(audioState?.accounts) ? audioState.accounts : [];
    for (const acc of [inspected.account, ...audioAccounts]) {
      if (!acc?.provider) continue;
      if (skipCreditProbeByProvider[acc.provider]) {
        const cached = quotaCacheMem.probes[acc.provider];
        if (cached) {
          if (!acc.balance && cached.balance) acc.balance = cached.balance;
          if (!acc.resetAt && cached.resetAt) acc.resetAt = cached.resetAt;
          if (!acc.plan && cached.plan) acc.plan = cached.plan;
        }
      } else if (acc.balance || acc.plan || acc.resetAt) {
        quotaCacheMem.probes[acc.provider] = {
          observedAtMs: nowMs,
          balance: acc.balance || null,
          resetAt: acc.resetAt || null,
          plan: acc.plan || null,
        };
      }
    }
    const hasOpenAudio = openAudioProviders.length > 0 || audioAccounts.length > 0;

    // Self-heal the Flow workspace: open/reopen a project tab (or press New project) so the
    // worker becomes live with no manual clicks after a browser start or extension update.
    let autostart = { action: 'none' };
    const runAutostart = deps.ensureFlowWorkspace || (deps.inspectFlowWorkerState ? null : ensureFlowWorkspace);
    if (runAutostart) {
      try {
        autostart = await runAutostart({
          inspected,
          settings,
          chromeApi: typeof chrome !== 'undefined' ? chrome : null,
          nowMs,
          isIdle: !executing,
        });
      } catch {
        autostart = { action: 'none' };
      }
    }

    // Self-heal enabled or active audio provider tabs (ElevenLabs / Fish Audio) in pinned background tabs.
    let audioAutostart = { action: 'none', results: {}, attentionReasons: [], autoEnabledKeys: [] };
    const runAudioAutostart = deps.ensureAudioWorkspaces || ensureAudioWorkspaces;
    try {
      audioAutostart = await runAudioAutostart({
        allTabs,
        audioAccounts,
        settings,
        chromeApi: typeof chrome !== 'undefined' ? chrome : null,
        nowMs,
      });
      if (audioAutostart?.autoEnabledKeys?.length) {
        const autoPatch = {};
        for (const key of audioAutostart.autoEnabledKeys) {
          autoPatch[key] = true;
          settings[key] = true;
        }
        await persistSettings(autoPatch).catch(() => {});
      }
    } catch {
      audioAutostart = { action: 'none', results: {}, attentionReasons: [], autoEnabledKeys: [] };
    }
    const flowRotating = autostart.action === 'rotating';
    const flowAvailable = Boolean(inspected.account) && !flowRotating;
    const flowTabFact = inspected.tab ? (flowRotating || !inspected.projectId ? 'home' : 'flow') : null;

    const observedMs = Date.now() - 50;
    const observedAt = new Date(observedMs).toISOString();
    const fallbackProvider = hasOpenAudio ? openAudioProviders[0] : 'flow';
    const effectivePrimaryAccount = flowAvailable ? inspected.account : (audioAccounts[0] || null);
    const stateAccount = effectivePrimaryAccount
      ? { ...effectivePrimaryAccount, observedAt }
      : {
          schema: 1,
          provider: fallbackProvider,
          accountId: `${fallbackProvider}_unready`,
          source: 'unified.worker',
          observedAt,
          connection: inspected.tab || hasOpenAudio ? 'connected' : 'disconnected',
          signIn: flowRotating || inspected.signedIn ? 'signed_in' : 'signed_out',
          readiness: 'not_ready',
        };
    const needsAttention =
      (!effectivePrimaryAccount && !flowRotating) ||
      autostart.action === 'needs_sign_in' ||
      Boolean(audioAutostart?.attentionReasons?.length);
    const workerStateFields = buildWorkerState({
      baseAccount: {
        ...stateAccount,
        ...(flowTabFact ? { tab: flowTabFact } : {}),
        ...(flowAvailable && inspected.projectId ? { projectId: inspected.projectId } : {}),
      },
      observedAt,
      paused: false,
      attention: needsAttention,
      nextEligibleAt: effectivePrimaryAccount ? (cooldownIso || observedAt) : null,
      pacingCooldownUntil: effectivePrimaryAccount ? cooldownIso : null,
      controlRevision: settings.controlRevision || null,
      pacing: activePacing,
      settings,
    });
    const accountPayload = effectivePrimaryAccount ? { ...workerStateFields } : null;
    const telemetry = telemetryEnvelope({
      state: workerStateFields,
      inventory: flowAvailable ? (inspected.inventory || null) : null,
      audioProviders: openAudioProviders,
      settings,
    });
    const tel = await sendTelemetry(settings, telemetry, accountPayload);
    if (tel?.control?.gatewayVersion) {
      await recordPairedVersions(String(tel.control.gatewayVersion));
    }
    let persistCooldown = false;
    if (tel?.control?.pacing && Number.isFinite(Number(tel.control.pacing.minSeconds)) && Number.isFinite(Number(tel.control.pacing.maxSeconds))) {
      cooldownStateMem.controlPacing = {
        minSeconds: Number(tel.control.pacing.minSeconds),
        maxSeconds: Number(tel.control.pacing.maxSeconds),
      };
      persistCooldown = true;
    }
    if (tel?.control?.quota && effectivePrimaryAccount?.provider) {
      quotaCacheMem.controls[effectivePrimaryAccount.provider] = tel.control.quota;
      await storageLocalSet({ [QUOTA_CACHE_KEY]: { controls: quotaCacheMem.controls, probes: quotaCacheMem.probes } });
    }
    if (persistCooldown) {
      await storageLocalSet({
        [COOLDOWN_STATE_KEY]: {
          cooldownUntilMs: cooldownStateMem.cooldownUntilMs,
          reason: cooldownStateMem.reason,
          controlPacing: cooldownStateMem.controlPacing,
        },
      });
    }
    await storageLocalSet({
      [VERIFIED_KEY]: {
        gatewayUrl: settings.gatewayUrl,
        gatewayToken: settings.gatewayToken,
        workerId: settings.gatewayWorkerId || '',
        kind: settings.gatewayKind || 'all',
        verifiedAt: Date.now(),
      },
    });

    const dispatchPaused = tel?.control?.dispatchEnabled === false || tel?.control?.closeRequested === true;
    const revisionChanged = Boolean(tel?.control?.revision && tel.control.revision !== settings.controlRevision);
    if (revisionChanged) {
      settings.controlRevision = tel.control.revision;
      await storageLocalSet({ unifiedControlRevision: tel.control.revision });
    }
    if (revisionChanged || dispatchPaused) {
      const bumpObservedAt = new Date(Math.max(Date.now(), observedMs + 5)).toISOString();
      if (revisionChanged) telemetry.state.controlRevision = tel.control.revision;
      if (dispatchPaused) telemetry.state.paused = true;
      telemetry.state.observedAt = bumpObservedAt;
      if (telemetry.state.nextEligibleAt && !cooldownIso) telemetry.state.nextEligibleAt = bumpObservedAt;
      if (accountPayload) {
        if (revisionChanged) accountPayload.controlRevision = tel.control.revision;
        if (dispatchPaused) accountPayload.paused = true;
        accountPayload.observedAt = bumpObservedAt;
        if (accountPayload.nextEligibleAt && !cooldownIso) accountPayload.nextEligibleAt = bumpObservedAt;
      }
      if (dispatchPaused || (!flowAvailable && !hasOpenAudio)) {
        await sendTelemetry(settings, telemetry, accountPayload).catch(() => {});
      }
    }

    if (dispatchPaused) {
      await setStatus('Connected · Dispatch paused in Gateway.', 'info');
      return { ok: true };
    }
    if (!flowAvailable && !hasOpenAudio) {
      const audioAttention = audioAutostart?.attentionReasons?.[0] || '';
      const why = autostart.reason
        || audioAttention
        || (autostart.action === 'rotating' ? 'Rotating Google Flow project…'
          : autostart.action === 'opened' ? 'Opening Google Flow…'
            : autostart.action === 'navigated' ? 'Opening your Flow project…'
              : autostart.action === 'creating_project' ? 'Starting a new Flow project…'
                : audioAutostart?.action === 'opened' ? 'Opening audio workspace…'
                  : inspected.reason || 'Waiting for Flow workspace tab.');
      const isSignIn = autostart.action === 'needs_sign_in' || audioAutostart?.action === 'needs_sign_in';
      await setStatus(why, isSignIn ? 'err' : 'warn');
      return { ok: true, autostart: autostart.action, audioAutostart: audioAutostart?.action || 'none' };
    }
    if (inCooldown) {
      const remainSec = Math.max(1, Math.ceil((cooldownStateMem.cooldownUntilMs - nowMs) / 1000));
      await setStatus(
        cooldownStateMem.reason === 'flow_error_7'
          ? `Flow backoff (${remainSec}s)…`
          : `Pacing cooldown (${remainSec}s)…`,
        'info'
      );
      return { ok: true, coolingDown: true };
    }

    const audioInventory = audioState?.audioInventory || (hasOpenAudio ? { schema: 1, providers: {} } : undefined);
    const updatedPacing = resolvePacingRange({ controlPacing: cooldownStateMem.controlPacing, settings });
    const claimCandidates =
      !flowRotating || accountPayload
        ? [{ account: accountPayload, telemetry, audioInventory }]
        : [];
    for (const audioAcc of audioAccounts) {
      if (effectivePrimaryAccount && audioAcc.provider === effectivePrimaryAccount.provider && audioAcc.accountId === effectivePrimaryAccount.accountId) {
        continue;
      }
      const candObservedAt = new Date(Math.max(Date.now(), observedMs + 10)).toISOString();
      const candFields = buildWorkerState({
        baseAccount: audioAcc,
        observedAt: candObservedAt,
        paused: false,
        attention: false,
        nextEligibleAt: cooldownIso || candObservedAt,
        pacingCooldownUntil: cooldownIso,
        controlRevision: settings.controlRevision || null,
        pacing: updatedPacing,
        settings,
      });
      claimCandidates.push({
        account: { ...candFields },
        telemetry: telemetryEnvelope({
          state: candFields,
          audioProviders: openAudioProviders,
          settings,
        }),
        audioInventory,
      });
    }

    let job = null;
    for (const cand of claimCandidates) {
      let claim = await sendClaim(settings, cand.telemetry, cand.account, null, cand.audioInventory);
      if (!claim?.job && claim?.quoteRequired) {
        const quote = quoteForJob(claim.quoteRequired, cand.account);
        if (quote) {
          claim = await sendClaim(settings, cand.telemetry, cand.account, quote, cand.audioInventory);
        }
      }
      if (claim?.control?.pacing && Number.isFinite(Number(claim.control.pacing.minSeconds)) && Number.isFinite(Number(claim.control.pacing.maxSeconds))) {
        cooldownStateMem.controlPacing = {
          minSeconds: Number(claim.control.pacing.minSeconds),
          maxSeconds: Number(claim.control.pacing.maxSeconds),
        };
        await storageLocalSet({
          [COOLDOWN_STATE_KEY]: {
            cooldownUntilMs: cooldownStateMem.cooldownUntilMs,
            reason: cooldownStateMem.reason,
            controlPacing: cooldownStateMem.controlPacing,
          },
        });
      }
      if (claim?.control?.quota && cand?.account?.provider) {
        quotaCacheMem.controls[cand.account.provider] = claim.control.quota;
        await storageLocalSet({ [QUOTA_CACHE_KEY]: { controls: quotaCacheMem.controls, probes: quotaCacheMem.probes } });
      }
      if (claim?.job) {
        job = claim.job;
        break;
      }
    }

    if (!job) {
      const audioAttention = audioAutostart?.attentionReasons?.[0] || '';
      if (inspected.account) {
        const statusText = audioAttention
          ? `Ready · ${inspected.projectId.slice(0, 8)} · ${audioAttention}`
          : `Ready · ${inspected.projectId.slice(0, 8)}`;
        await setStatus(statusText, audioAttention ? 'warn' : 'ok', {
          projectId: inspected.projectId,
          credits: inspected.account.balance?.value ?? null,
        });
      } else if (audioAccounts.length) {
        await setStatus(`Ready · Audio (${audioAccounts.map((a) => a.provider).join(', ')})`, audioAttention ? 'warn' : 'ok');
      } else {
        await setStatus(
          audioAttention || `Audio tab open (${openAudioProviders.join(', ')}) · Waiting for sign-in`,
          audioAutostart?.action === 'needs_sign_in' ? 'err' : 'warn'
        );
      }
      return { ok: true };
    }

    executing = true;
    await setStatus(`Running ${job.kind}: ${String(job.jobId).slice(0, 10)}…`, 'running');
    let jobError = null;
    try {
      let output;
      if (job.kind === 'image') {
        if (!inspected.tab || !inspected.projectId) throw new Error('Open a signed-in Google Flow /project/ tab first.');
        output = await executeFlowImageJob({ tab: inspected.tab, projectId: inspected.projectId, job, settings });
      } else if (job.kind === 'video') {
        if (!inspected.tab || !inspected.projectId) throw new Error('Open a signed-in Google Flow /project/ tab first.');
        output = await executeFlowVideoJob({ tab: inspected.tab, projectId: inspected.projectId, job, settings });
      } else if (job.kind === 'audio') {
        output = await (deps.executeAudioJob || executeAudioJob)({ job });
      } else {
        throw new Error(`Unsupported job kind ${job.kind}`);
      }

      await storeArtifact({ jobId: job.jobId, buffer: output.buffer, mediaType: output.mediaType });
      await sendResult(settings, job.jobId, output.buffer, output.mediaType);
      await removeArtifact(job.jobId);
      if (job.kind === 'image' || job.kind === 'video') {
        const incrementFlowCount = deps.recordFlowJobCompleted || recordFlowJobCompleted;
        await incrementFlowCount(
          inspected.projectId,
          typeof chrome !== 'undefined' ? chrome.storage?.local : null
        ).catch(() => {});
      }
      await addRecent({ kind: job.kind, prompt: job.prompt || job.text || job.jobId, ok: true });
      await setStatus(`Completed ${job.kind} ${String(job.jobId).slice(0, 10)}`, 'ok');
      return { ok: true, jobId: job.jobId, kind: job.kind };
    } catch (err) {
      jobError = err;
      const ambiguous = err?.ambiguous === false || isFlowError7(err) ? false : true;
      await sendFailure(settings, job.jobId, err, ambiguous).catch(() => {});
      await setStatus(`${job.kind} failed: ${err.message}`, 'err');
      return { ok: false, error: err.message || String(err), jobId: job.jobId };
    } finally {
      executing = false;
      const finishedMs = typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now();
      const delayMs = computePostJobCooldownMs({
        controlPacing: cooldownStateMem.controlPacing,
        settings,
        error: jobError,
      });
      if (delayMs > 0) {
        cooldownStateMem.cooldownUntilMs = finishedMs + delayMs;
        cooldownStateMem.reason = jobError && isFlowError7(jobError) ? 'flow_error_7' : 'pacing';
        await storageLocalSet({
          [COOLDOWN_STATE_KEY]: {
            cooldownUntilMs: cooldownStateMem.cooldownUntilMs,
            reason: cooldownStateMem.reason,
            controlPacing: cooldownStateMem.controlPacing,
          },
        });
      } else {
        cooldownStateMem.cooldownUntilMs = 0;
        cooldownStateMem.reason = null;
      }
      if (!deps.claimJob) {
        const scheduleMs = Math.max(delayMs, 500);
        setTimeout(() => void runGatewayTick(), scheduleMs);
      }
    }
  } catch (err) {
    await setStatus(`Gateway check: ${err.message}`, 'warn');
    return { ok: false, error: err.message || String(err) };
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

export async function handleSettingsSave(patch = {}, deps = {}) {
  const loadSettings = deps.getSettings || getSettings;
  const persistSettings = deps.saveSettings || saveSettings;
  const checkGateway = deps.testGateway || testGateway;
  const triggerTick = deps.runGatewayTick || runGatewayTick;
  const safePatch = patch && typeof patch === 'object' ? { ...patch } : {};

  const current = await loadSettings();
  const clearingToken = safePatch.gatewayToken !== undefined && !String(safePatch.gatewayToken).trim();
  const clearingUrl = safePatch.gatewayUrl !== undefined && !String(safePatch.gatewayUrl).trim();
  const touchesConnection = safePatch.gatewayUrl !== undefined || safePatch.gatewayToken !== undefined;

  const nextToken = safePatch.gatewayToken !== undefined ? String(safePatch.gatewayToken).trim() : current.gatewayToken;
  const candidate = normalizeSettings({ ...current, ...safePatch }, nextToken);

  if (touchesConnection && !clearingToken && !clearingUrl && candidate.gatewayUrl && candidate.gatewayToken) {
    const health = await checkGateway(candidate);
    const updated = await persistSettings({
      ...safePatch,
      gatewayWorkerId: health.workerId,
      gatewayKind: health.kind || 'all',
    });
    await storageLocalSet({
      [VERIFIED_KEY]: {
        gatewayUrl: updated.gatewayUrl,
        gatewayToken: nextToken,
        workerId: health.workerId,
        kind: health.kind || 'all',
        verifiedAt: Date.now(),
      },
    });
    void triggerTick();
    return { ok: true, settings: sanitizeSettings(updated), health };
  }

  if (clearingToken || clearingUrl) {
    if (clearingToken) {
      safePatch.gatewayWorkerId = '';
      safePatch.gatewayKind = 'all';
      await storageLocalRemove('unifiedControlRevision');
    }
    await storageLocalRemove(VERIFIED_KEY);
  }
  const storage = typeof chrome !== 'undefined' ? chrome.storage?.local : null;
  const markPref = deps.setAudioAutostartPreference || setAudioAutostartPreference;
  if (safePatch.autoOpenElevenLabs !== undefined) {
    await markPref('elevenlabs_web', Boolean(safePatch.autoOpenElevenLabs), storage);
  }
  if (safePatch.autoOpenFish !== undefined) {
    await markPref('fish', Boolean(safePatch.autoOpenFish), storage);
  }
  const selectedAudio = safePatch.providers?.audio;
  if (selectedAudio === 'elevenlabs_web' && safePatch.autoOpenElevenLabs === undefined && !current.autoOpenElevenLabs) {
    const storedAudio = await storage?.get?.([AUDIO_AUTOSTART_KEY]).catch(() => ({}));
    if (!storedAudio?.[AUDIO_AUTOSTART_KEY]?.elevenlabs_web?.disabledByUser) {
      safePatch.autoOpenElevenLabs = true;
    }
  }
  if (selectedAudio === 'fish' && safePatch.autoOpenFish === undefined && !current.autoOpenFish) {
    const storedAudio = await storage?.get?.([AUDIO_AUTOSTART_KEY]).catch(() => ({}));
    if (!storedAudio?.[AUDIO_AUTOSTART_KEY]?.fish?.disabledByUser) {
      safePatch.autoOpenFish = true;
    }
  }

  const saved = await persistSettings(safePatch);
  const enabledAudioAutostart = safePatch.autoOpenElevenLabs === true || safePatch.autoOpenFish === true;
  if (clearingToken) {
    await setStatus('Gateway not paired.', 'info');
  } else if ((safePatch.gatewayAuto !== undefined || enabledAudioAutostart) && saved.gatewayUrl && saved.gatewayToken) {
    void triggerTick();
  }
  return { ok: true, settings: sanitizeSettings(saved) };
}

export async function handleGatewayTest(payload = {}, deps = {}) {
  const loadSettings = deps.getSettings || getSettings;
  const checkGateway = deps.testGateway || testGateway;
  const current = await loadSettings();
  const rawUrl = payload?.gatewayUrl !== undefined ? String(payload.gatewayUrl).trim() : current.gatewayUrl;
  const rawToken = payload?.gatewayToken !== undefined && String(payload.gatewayToken).trim()
    ? String(payload.gatewayToken).trim()
    : current.gatewayToken;
  const candidate = normalizeSettings({ ...current, gatewayUrl: rawUrl }, rawToken);
  const health = await checkGateway(candidate);
  const matchesSaved =
    candidate.gatewayUrl === current.gatewayUrl &&
    candidate.gatewayToken === current.gatewayToken &&
    Boolean(current.gatewayToken);
  if (matchesSaved) {
    await storageLocalSet({
      [VERIFIED_KEY]: {
        gatewayUrl: candidate.gatewayUrl,
        gatewayToken: candidate.gatewayToken,
        workerId: health.workerId,
        kind: health.kind || 'all',
        verifiedAt: Date.now(),
      },
    });
  }
  return { ok: true, health, matchesSaved };
}

export async function handleRevealToken(deps = {}) {
  const loadSettings = deps.getSettings || getSettings;
  const current = await loadSettings();
  return { ok: true, token: current.gatewayToken || '' };
}

export function registerExtensionListeners() {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
  void refreshActionTitle(null);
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
    const url = String(tab?.url || '');
    const flowProjectChanged = Boolean(changeInfo.url && url.startsWith(`${FLOW_WORKSPACE_URL}/project/`));
    if (
      (changeInfo.status === 'complete' || flowProjectChanged) &&
      (url.startsWith(FLOW_WORKSPACE_URL) || url.startsWith('https://fish.audio') || url.startsWith('https://elevenlabs.io'))
    ) {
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
          queryAllTabs(),
          hasChromeStorageLocal() ? chrome.storage.local.get([STATUS_KEY, RECENT_KEY, VERIFIED_KEY, PAIRED_KEY]).catch(() => ({})) : Promise.resolve({}),
          listArtifacts().catch(() => []),
        ]);
        const { open, detectedByMode } = detectOpenProviders(allTabs);
        const verifiedRec = local[VERIFIED_KEY];
        const connectionVerified = Boolean(
          settings.gatewayToken &&
          verifiedRec &&
          verifiedRec.gatewayUrl === settings.gatewayUrl &&
          verifiedRec.gatewayToken === settings.gatewayToken
        );
        return {
          ok: true,
          settings: { ...sanitizeSettings(settings), connectionVerified, verifiedAt: connectionVerified ? verifiedRec.verifiedAt : null },
          flow: {
            signedIn: !!inspected.account,
            projectId: inspected.projectId || settings.flowProjectId || '',
            credits: inspected.account?.balance?.value ?? null,
            reason: inspected.reason,
          },
          providers: { open: [...open], detected: detectedByMode },
          status: local[STATUS_KEY] || { text: 'Ready', level: 'info' },
          versions: {
            extension: extensionVersion(),
            gateway: local[PAIRED_KEY]?.gatewayVersion || null,
            label: versionLabel(extensionVersion(), local[PAIRED_KEY]?.gatewayVersion || null),
          },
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
      reply(handleSettingsSave(msg.patch || {}));
      return true;
    }
    if (msg?.type === 'settings:revealToken') {
      reply(handleRevealToken());
      return true;
    }
    if (msg?.type === 'gateway:testConnection') {
      reply(handleGatewayTest(msg));
      return true;
    }
    if (msg?.type === 'gateway:tick') {
      reply(runGatewayTick().then((res) => (res && res.ok === false ? res : { ok: true, ...(res || {}) })));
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
