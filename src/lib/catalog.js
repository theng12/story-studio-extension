// Unified model & pricing metadata for Google Flow Image + Video.

export const IMAGE_MODELS = Object.freeze([
  { id: 'BELUGA', label: 'Nano Banana 2.1', aliases: ['nano-banana-2', 'nano-banana-2.1', 'BELUGA'] },
  { id: 'HARBOR_SEAL', label: 'Nano Banana 2 Lite', aliases: ['nano-banana-2-lite', 'HARBOR_SEAL'] },
]);

export const IMAGE_ASPECTS = Object.freeze(['16:9', '9:16']);

export const VIDEO_MODELS = Object.freeze([
  { id: 'macaron_cookie_r2v_3s', label: 'Omni 1.2 Flash - 3 seconds', mode: 'image', durationsSec: [3], aspectRatios: ['16:9'], maxReferenceImages: 1 },
  { id: 'macaron_cookie_t2v_4s', label: 'Omni 1.2 Flash - 4 seconds', mode: 'text', durationsSec: [4], aspectRatios: ['16:9'], maxReferenceImages: 0 },
  { id: 'abra_r2v_10s', label: 'Omni Flash - 10 seconds', mode: 'image', durationsSec: [10], aspectRatios: ['16:9'], maxReferenceImages: 1 },
  { id: 'abra_t2v_8s', label: 'Omni Flash - 8 seconds', mode: 'text', durationsSec: [8], aspectRatios: ['16:9'], maxReferenceImages: 0 },
  { id: 'veo_3_1_t2v_lite', label: 'Veo 3.1 - Lite', mode: 'text', durationsSec: [8], aspectRatios: ['16:9'], maxReferenceImages: 0 },
]);

export const VIDEO_CREDIT_RATE = Object.freeze({
  macaron_cookie_t2v_4s: { '360p': 1, '720p': 3 },
  macaron_cookie_r2v_3s: { '360p': 1, '720p': 3 },
  abra_t2v_8s: { '360p': 1, '720p': 3 },
  abra_r2v_10s: { '360p': 1, '720p': 3 },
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

// Report both Image and Video models as live whenever the user is signed into a Flow
// /project/<uuid> workspace (independent of which composer pill is currently open).
export function buildUnifiedInventory({ signedIn, projectId, observedAt = new Date().toISOString() }) {
  if (!signedIn || !projectId) return null;
  const models = [
    ...IMAGE_MODELS.map((m) => ({
      id: m.id,
      label: m.label,
      modality: 'image',
      aspectRatios: [...IMAGE_ASPECTS],
      maxReferenceImages: 4,
    })),
    ...VIDEO_MODELS.map((m) => ({
      id: m.id,
      label: m.label,
      modality: 'video',
      mode: m.mode,
      durationsSec: [...m.durationsSec],
      aspectRatios: [...m.aspectRatios],
      maxReferenceImages: m.maxReferenceImages,
    })),
  ];
  return { source: 'live', observedAt, models };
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
    return {
      provider: 'flow',
      accountId: account.accountId,
      payloadSha256: sha,
      value: rate * duration,
      unit: 'credits',
      source: 'flow.video.rate',
      observedAt,
    };
  }
  return null;
}
