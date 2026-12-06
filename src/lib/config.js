// Unified settings for Story Studio Extension (Image + Video + TTS).

export const FLOW_WORKSPACE_URL = 'https://flow.google.com';

export const FLOW_RPC_DEFAULTS = Object.freeze({
  generateImage: 'ogiZ0b',
  uploadImage: 'maseQ',
  textToVideo: 'YhhmEf',
  imageToVideo: 'MZZa6b',
  checkVideo: 'jwpduf',
  getMedia: 'as29s',
  credits: 'nzlxg',
});

export const DEFAULTS = Object.freeze({
  gatewayAuto: true,
  gatewayUrl: 'http://127.0.0.1:8787',
  gatewayWorkerId: '',
  gatewayKind: 'all',
  flowProjectId: '',
  activeMode: 'image',
  providers: { image: 'auto', video: 'auto', audio: 'auto' },
  humanDelayMinSec: 5,
  humanDelayMaxSec: 15,
  autoOpenFlow: true,
  autoOpenElevenLabs: false,
  autoOpenFish: false,
  flowProjectRotateEveryJobs: 150,
  machineId: '',
  machineName: '',
  rpcIds: { ...FLOW_RPC_DEFAULTS },
});

const STORAGE_KEY = 'unifiedSettings';
const TOKEN_KEY = 'unifiedGatewayToken';
const REVISION_KEY = 'unifiedControlRevision';
const MACHINE_ID_KEY = 'gatewayRelayMachineId';
const MACHINE_NAME_KEY = 'gatewayRelayMachineName';

export function normalizeFlowProjectId(value) {
  const raw = String(value || '').trim();
  const match = raw.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return match ? match[1].toLowerCase() : '';
}

export function normalizeRpcIds(value) {
  const out = { ...FLOW_RPC_DEFAULTS };
  for (const key of Object.keys(FLOW_RPC_DEFAULTS)) {
    const candidate = typeof value?.[key] === 'string' ? value[key].trim() : '';
    if (candidate) out[key] = candidate.slice(0, 32);
  }
  return out;
}

export function normalizeProviders(raw = {}) {
  const pick = (mode, valid) => (valid.includes(raw?.[mode]) ? raw[mode] : 'auto');
  return {
    image: pick('image', ['auto', 'flow', 'openai', 'aistudio', 'leonardo']),
    video: pick('video', ['auto', 'flow']),
    audio: pick('audio', ['auto', 'fish', 'elevenlabs_web']),
  };
}

export function normalizeRotateEveryJobs(value) {
  if (value === undefined || value === null || value === '') {
    return DEFAULTS.flowProjectRotateEveryJobs;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULTS.flowProjectRotateEveryJobs;
  }
  return Math.max(0, Math.min(100000, Math.floor(parsed)));
}

function normalizeMachineField(value, maxLen = 128) {
  return String(value ?? '').trim().slice(0, maxLen);
}

export function normalizeSettings(raw = {}, token = '') {
  const minDelay = Math.max(0, Math.min(3600, Number(raw.humanDelayMinSec ?? DEFAULTS.humanDelayMinSec) || 0));
  const maxDelay = Math.max(minDelay, Math.min(3600, Number(raw.humanDelayMaxSec ?? DEFAULTS.humanDelayMaxSec) || 0));
  return {
    gatewayAuto: raw.gatewayAuto !== false,
    gatewayUrl: String(raw.gatewayUrl || DEFAULTS.gatewayUrl).trim().replace(/\/+$/, ''),
    gatewayWorkerId: String(raw.gatewayWorkerId || '').trim().slice(0, 120),
    gatewayKind: ['all', 'image', 'video', 'audio'].includes(raw.gatewayKind) ? raw.gatewayKind : 'all',
    gatewayToken: String(token || '').trim(),
    flowProjectId: normalizeFlowProjectId(raw.flowProjectId),
    activeMode: ['image', 'video', 'audio'].includes(raw.activeMode) ? raw.activeMode : 'image',
    providers: normalizeProviders(raw.providers),
    humanDelayMinSec: minDelay,
    humanDelayMaxSec: maxDelay,
    autoOpenFlow: raw.autoOpenFlow !== false,
    autoOpenElevenLabs: raw.autoOpenElevenLabs === true,
    autoOpenFish: raw.autoOpenFish === true,
    flowProjectRotateEveryJobs: normalizeRotateEveryJobs(raw.flowProjectRotateEveryJobs),
    machineId: normalizeMachineField(raw.machineId ?? raw.machine_id),
    machineName: normalizeMachineField(raw.machineName ?? raw.machine_name),
    rpcIds: normalizeRpcIds(raw.rpcIds),
  };
}

export async function getSettings() {
  const [syncData, localData, managedData] = await Promise.all([
    chrome.storage.sync.get(STORAGE_KEY).catch(() => ({})),
    chrome.storage.local.get([
      TOKEN_KEY,
      REVISION_KEY,
      MACHINE_ID_KEY,
      MACHINE_NAME_KEY,
      'machineId',
      'machineName',
    ]).catch(() => ({})),
    chrome.storage.managed?.get?.(null)?.catch?.(() => ({})) || Promise.resolve({}),
  ]);
  const syncRaw = syncData?.[STORAGE_KEY] || {};
  const machineId =
    syncRaw.machineId ||
    syncRaw.machine_id ||
    localData?.machineId ||
    localData?.[MACHINE_ID_KEY] ||
    managedData?.machineId ||
    managedData?.machine_id ||
    '';
  const machineName =
    syncRaw.machineName ||
    syncRaw.machine_name ||
    localData?.machineName ||
    localData?.[MACHINE_NAME_KEY] ||
    managedData?.machineName ||
    managedData?.machine_name ||
    '';
  const normalized = normalizeSettings(
    {
      ...syncRaw,
      ...(machineId ? { machineId } : {}),
      ...(machineName ? { machineName } : {}),
    },
    localData?.[TOKEN_KEY] || ''
  );
  normalized.controlRevision = localData?.[REVISION_KEY] || null;
  return normalized;
}

export async function saveSettings(patch = {}) {
  const [current, syncData] = await Promise.all([
    getSettings(),
    chrome.storage.sync.get(STORAGE_KEY).catch(() => ({})),
  ]);
  const existingSync = syncData?.[STORAGE_KEY] || {};
  const nextToken = patch.gatewayToken !== undefined ? String(patch.gatewayToken).trim() : current.gatewayToken;
  const merged = normalizeSettings({ ...current, ...patch }, nextToken);
  const { gatewayToken: _omit, ...syncPayload } = merged;
  if (patch.machineId === undefined && patch.machine_id === undefined && !existingSync.machineId && !existingSync.machine_id) {
    delete syncPayload.machineId;
  }
  if (patch.machineName === undefined && patch.machine_name === undefined && !existingSync.machineName && !existingSync.machine_name) {
    delete syncPayload.machineName;
  }
  await chrome.storage.sync.set({ [STORAGE_KEY]: syncPayload });
  if (patch.gatewayToken !== undefined) {
    await chrome.storage.local.set({ [TOKEN_KEY]: nextToken });
  }
  return merged;
}
