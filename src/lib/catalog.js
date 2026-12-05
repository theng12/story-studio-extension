// Unified model & pricing metadata for Google Flow Image + Video.

export const IMAGE_MODELS = Object.freeze([
  { id: 'BELUGA', label: 'Nano Banana 2.1', aliases: ['nano-banana-2', 'nano-banana-2.1', 'BELUGA'] },
  { id: 'HARBOR_SEAL', label: 'Nano Banana 2 Lite', aliases: ['nano-banana-2-lite', 'HARBOR_SEAL'] },
]);

export const IMAGE_ASPECTS = Object.freeze(['16:9', '9:16']);

export const OMNI_DURATIONS = Object.freeze([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
export const VIDEO_ASPECTS = Object.freeze(['16:9', '9:16']);
export const VIDEO_RESOLUTIONS = Object.freeze(['360p', '720p']);
export const VIDEO_COUNTS = Object.freeze([1, 2, 3, 4]);

export const VIDEO_MODELS = Object.freeze([
  {
    id: 'macaron_cookie_r2v_3s',
    label: 'Omni 1.2 Flash (Image / Ingredients)',
    mode: 'image',
    durationsSec: [...OMNI_DURATIONS],
    aspectRatios: [...VIDEO_ASPECTS],
    resolutions: [...VIDEO_RESOLUTIONS],
    outputCounts: [...VIDEO_COUNTS],
    maxReferenceImages: 4,
  },
  {
    id: 'macaron_cookie_t2v_4s',
    label: 'Omni 1.2 Flash (Text)',
    mode: 'text',
    durationsSec: [...OMNI_DURATIONS],
    aspectRatios: [...VIDEO_ASPECTS],
    resolutions: [...VIDEO_RESOLUTIONS],
    outputCounts: [...VIDEO_COUNTS],
    maxReferenceImages: 0,
  },
  {
    id: 'abra_r2v_10s',
    label: 'Omni 1.1 Flash - 10s (Ref)',
    mode: 'image',
    durationsSec: [10],
    aspectRatios: [...VIDEO_ASPECTS],
    resolutions: [...VIDEO_RESOLUTIONS],
    outputCounts: [...VIDEO_COUNTS],
    maxReferenceImages: 4,
  },
  {
    id: 'abra_t2v_8s',
    label: 'Omni 1.1 Flash - 8s (Text)',
    mode: 'text',
    durationsSec: [8],
    aspectRatios: [...VIDEO_ASPECTS],
    resolutions: [...VIDEO_RESOLUTIONS],
    outputCounts: [...VIDEO_COUNTS],
    maxReferenceImages: 0,
  },
  {
    id: 'veo_3_1_t2v_lite',
    label: 'Veo 3.1 - Lite',
    mode: 'text',
    durationsSec: [8],
    aspectRatios: [...VIDEO_ASPECTS],
    resolutions: ['720p'],
    outputCounts: [...VIDEO_COUNTS],
    maxReferenceImages: 0,
  },
]);

export const VIDEO_CREDIT_RATE = Object.freeze({
  macaron_cookie_t2v_4s: { '360p': 1, '720p': 3 },
  macaron_cookie_r2v_3s: { '360p': 1, '720p': 3 },
  abra_t2v_8s: { '360p': 1, '720p': 3 },
  abra_r2v_10s: { '360p': 1, '720p': 3 },
  veo_3_1_t2v_lite: { '720p': 2 },
});

export function resolveImageModelKey(input) {
  const raw = String(input || '').trim();
  const lowered = raw.toLowerCase();
  const hit = IMAGE_MODELS.find(
    (m) => m.id === raw || m.label.toLowerCase() === lowered || m.aliases.some((a) => a.toLowerCase() === lowered)
  );
  return hit ? hit.id : raw;
}

export function resolveVideoModel(key) {
  const exact = String(key || '').trim();
  return VIDEO_MODELS.find((m) => m.id === exact) || null;
}

export function resolveOmniVideoKey({ modelFamily, mode, durationSec }) {
  if (modelFamily && modelFamily !== 'omni_1_2_flash') return modelFamily;
  const dur = Math.max(3, Math.min(15, Math.round(Number(durationSec) || (mode === 'text' ? 4 : 3))));
  return `macaron_cookie_${mode === 'text' ? 't2v' : 'r2v'}_${dur}s`;
}

// Report both Image and Video models with full Flow capabilities (aspect ratios, resolutions,
// output counts, 3-15s range, up to 16 image / 4 video references) once signed into a /project/<uuid> workspace.
export function buildUnifiedInventory({ signedIn, projectId, observedAt = new Date().toISOString() }) {
  if (!signedIn || !projectId) return null;
  const models = [
    ...IMAGE_MODELS.map((m) => ({
      id: m.id,
      label: m.label,
      modality: 'image',
      aspectRatios: [...IMAGE_ASPECTS],
      maxReferenceImages: 16,
    })),
    ...VIDEO_MODELS.map((m) => ({
      id: m.id,
      label: m.label,
      modality: 'video',
      mode: m.mode,
      durationsSec: [...m.durationsSec],
      aspectRatios: [...m.aspectRatios],
      resolutions: [...m.resolutions],
      outputCounts: [...m.outputCounts],
      maxReferenceImages: m.maxReferenceImages,
    })),
  ];
  return { source: 'live', observedAt, models };
}

export function buildAudioInventory(entries = {}, fetchedAt = Date.now() - 50) {
  const ts = Math.max(1, Math.trunc(Number(fetchedAt) || Date.now() - 50));
  const providers = {};
  for (const id of ['fish', 'elevenlabs_web']) {
    const entry = entries?.[id];
    if (!entry || entry.complete !== true) continue;
    const models = (Array.isArray(entry.models) ? entry.models : [])
      .map((m) => ({
        id: String(m?.id || '').trim(),
        ...(m?.label ? { label: String(m.label).trim() } : {}),
      }))
      .filter((m) => m.id);
    const voices = (Array.isArray(entry.voices) ? entry.voices : [])
      .map((v) => ({
        id: String(v?.id || '').trim(),
        ...(v?.title ? { title: String(v.title).trim() } : {}),
      }))
      .filter((v) => v.id);
    if (!models.length || !voices.length) continue;
    providers[id] = {
      source: 'live',
      complete: true,
      fetchedAt: ts,
      models,
      voices,
    };
  }
  if (!Object.keys(providers).length) return null;
  return { schema: 1, providers };
}

export function quoteForJob(quoteRequired, account) {
  const job = quoteRequired?.job;
  const sha = String(quoteRequired?.payloadSha256 || '');
  if (!job || !account?.accountId || !/^[0-9a-f]{64}$/.test(sha)) return null;
  const observedAt = new Date().toISOString();
  if (job.kind === 'image') {
    return {
      provider: 'flow',
      accountId: account.accountId,
      payloadSha256: sha,
      value: 0,
      unit: 'credits',
      source: 'flow.image.free',
      observedAt,
    };
  }
  if (job.kind === 'video') {
    const rate = VIDEO_CREDIT_RATE[job.modelKey]?.[job.resolution || '720p'] ?? 3;
    const duration = Number(job.durationSec) || 4;
    const count = Math.max(1, Math.min(4, Number(job.outputCount) || 1));
    return {
      provider: 'flow',
      accountId: account.accountId,
      payloadSha256: sha,
      value: rate * duration * count,
      unit: 'credits',
      source: 'flow.video.rate',
      observedAt,
    };
  }
  if (job.kind === 'audio') {
    const provider = String(job.provider || account.provider || '').trim();
    if (!provider || account.provider !== provider) return null;
    return {
      provider,
      accountId: account.accountId,
      payloadSha256: sha,
      value: 0,
      unit: 'credits',
      source: `audio.${provider}.free`,
      observedAt,
    };
  }
  return null;
}
