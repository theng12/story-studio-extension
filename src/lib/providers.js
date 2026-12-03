// Per-mode provider registry and Chrome tab auto-detection for Story Studio Extension.

export const PROVIDERS = Object.freeze({
  image: [
    {
      id: 'flow',
      name: 'Google Flow',
      shortName: 'Flow',
      url: 'https://flow.google.com/',
      match: /flow\.google\.com/i,
      direct: true,
      models: [
        { id: 'BELUGA', label: 'Nano Banana 2.1' },
        { id: 'HARBOR_SEAL', label: 'Nano Banana 2 Lite' },
      ],
      aspects: ['16:9', '9:16'],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      shortName: 'OpenAI',
      url: 'https://chatgpt.com/',
      match: /(chatgpt\.com|chat\.openai\.com)/i,
      direct: false,
      models: [{ id: 'gpt-image-1', label: 'GPT Image 1' }],
      aspects: ['16:9', '1:1', '9:16'],
    },
    {
      id: 'aistudio',
      name: 'Google AI Studio',
      shortName: 'AI Studio',
      url: 'https://aistudio.google.com/',
      match: /aistudio\.google\.com/i,
      direct: false,
      models: [{ id: 'imagen-4', label: 'Imagen 4' }],
      aspects: ['16:9', '1:1', '9:16'],
    },
    {
      id: 'leonardo',
      name: 'Leonardo.ai',
      shortName: 'Leonardo',
      url: 'https://app.leonardo.ai/',
      match: /leonardo\.ai/i,
      direct: false,
      models: [{ id: 'phoenix', label: 'Phoenix' }],
      aspects: ['16:9', '1:1'],
    },
  ],
  video: [
    {
      id: 'flow',
      name: 'Google Flow',
      shortName: 'Flow',
      url: 'https://flow.google.com/',
      match: /flow\.google\.com/i,
      direct: true,
      models: [
        { id: 'macaron_cookie_r2v_3s', label: 'Omni 1.2 Flash · 3s (Ref)' },
        { id: 'macaron_cookie_t2v_4s', label: 'Omni 1.2 Flash · 4s (Text)' },
        { id: 'abra_r2v_10s', label: 'Omni Flash · 10s (Ref)' },
        { id: 'abra_t2v_8s', label: 'Omni Flash · 8s (Text)' },
        { id: 'veo_3_1_t2v_lite', label: 'Veo 3.1 Lite · 8s (Text)' },
      ],
      aspects: ['16:9'],
    },
  ],
  audio: [
    {
      id: 'fish',
      name: 'Fish Audio',
      shortName: 'Fish',
      url: 'https://fish.audio/',
      match: /fish\.audio/i,
      direct: true,
    },
    {
      id: 'elevenlabs_web',
      name: 'ElevenLabs',
      shortName: 'ElevenLabs',
      url: 'https://elevenlabs.io/',
      match: /elevenlabs\.io/i,
      direct: true,
    },
  ],
});

export function defaultProviderForMode(mode) {
  return PROVIDERS[mode]?.[0]?.id || 'flow';
}

export function detectOpenProviders(tabs = []) {
  const ordered = [...(tabs || [])].sort((a, b) => Number(!!b?.active) - Number(!!a?.active));
  const open = new Set();
  const detectedByMode = { image: null, video: null, audio: null };

  for (const mode of ['image', 'video', 'audio']) {
    for (const tab of ordered) {
      const url = String(tab?.url || '');
      if (!url) continue;
      for (const provider of PROVIDERS[mode]) {
        if (provider.match.test(url)) {
          open.add(provider.id);
          if (!detectedByMode[mode]) detectedByMode[mode] = provider.id;
        }
      }
    }
    if (!detectedByMode[mode]) detectedByMode[mode] = defaultProviderForMode(mode);
  }
  return { open, detectedByMode };
}

export function resolveProvider(mode, selected, detectedByMode = {}) {
  const list = PROVIDERS[mode] || [];
  if (!selected || selected === 'auto') {
    const detected = detectedByMode?.[mode];
    if (detected && list.some((p) => p.id === detected)) return detected;
    return defaultProviderForMode(mode);
  }
  return list.some((p) => p.id === selected) ? selected : defaultProviderForMode(mode);
}

export function findProvider(mode, providerId) {
  const list = PROVIDERS[mode] || [];
  return list.find((p) => p.id === providerId) || list[0] || null;
}
