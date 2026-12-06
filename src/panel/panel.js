import { PROVIDERS, findProvider, resolveProvider } from '../lib/providers.js';

const $ = (id) => document.getElementById(id);

const PROVIDER_ICONS = {
  auto: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>`,
  flow: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none"><path d="M4 15c2.5-5.5 6.5-8 10-8 2.5 0 4 1.4 4 3.4 0 2.3-2 3.8-4.5 3.8-1.7 0-2.8-.7-3.4-1.8-.9 1.9-2.8 3.6-6.1 2.6Z" fill="#5CA4FF"/><circle cx="17.5" cy="6.5" r="2.2" fill="#34D399"/></svg>`,
  openai: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#E5E7EB" stroke-width="1.7"><path d="M12 3.5a4.2 4.2 0 0 1 3.7 2.2 4.2 4.2 0 0 1 4.1 6.1 4.2 4.2 0 0 1-1.6 5.6 4.2 4.2 0 0 1-6.2 2.9 4.2 4.2 0 0 1-5.8-2.4 4.2 4.2 0 0 1-1.8-5.7A4.2 4.2 0 0 1 8.3 5.7 4.2 4.2 0 0 1 12 3.5Z"/><circle cx="12" cy="12" r="2.3"/></svg>`,
  aistudio: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none"><path d="M12 2.5c.8 5 4.5 8.7 9.5 9.5-5 .8-8.7 4.5-9.5 9.5-.8-5-4.5-8.7-9.5-9.5 5-.8 8.7-4.5 9.5-9.5Z" fill="#8AB4F8"/></svg>`,
  leonardo: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none"><path d="M12 3.5c4.7 0 8.5 3.4 8.5 7.6 0 2.6-1.8 4.2-4.2 4.2h-1.6c-.9 0-1.5.6-1.5 1.4 0 .6.3 1.1.3 1.7 0 1.2-1 2.1-2.5 2.1-4.3 0-7.5-3.6-7.5-8.2C3.5 7.2 7.2 3.5 12 3.5Z" stroke="#C084FC" stroke-width="1.8"/><circle cx="8.5" cy="10.5" r="1.2" fill="#F472B6"/><circle cx="12" cy="8.2" r="1.2" fill="#FBBF24"/><circle cx="15.5" cy="10.5" r="1.2" fill="#60A5FA"/></svg>`,
  fish: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none"><path d="M3 12c3.5-4.2 8-5.5 12.5-3.2L20 6v12l-4.5-2.8C11 17.5 6.5 16.2 3 12Z" fill="#38BDF8" opacity="0.9"/><circle cx="7.5" cy="11.2" r="1.1" fill="#0B1220"/></svg>`,
  elevenlabs_web: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none"><rect x="7" y="4.5" width="3.5" height="15" rx="1.2" fill="#F3F4F6"/><rect x="13.5" y="4.5" width="3.5" height="15" rx="1.2" fill="#F3F4F6"/></svg>`,
};

const state = {
  activeMode: 'image',
  selectedProviders: { image: 'auto', video: 'auto', audio: 'auto' },
  openSet: new Set(),
  detected: { image: 'flow', video: 'flow', audio: 'fish' },
  attachedRefs: [],
  aspectRatio: '16:9',
  videoSubMode: 'ingredients',
  videoResolution: '720p',
  videoDuration: 5,
  videoCount: 1,
  lastBannerText: '',
  hasToken: false,
  tokenFromStorage: false,
};

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

async function ensureGatewayHostPermission(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || isLoopbackHost(parsed.hostname)) {
    return;
  }
  if (typeof chrome === 'undefined' || !chrome.permissions?.request) {
    return;
  }
  const granted = await chrome.permissions.request({ origins: [`${parsed.origin}/*`] });
  if (!granted) {
    throw new Error(`Host permission for ${parsed.origin} was declined.`);
  }
}

async function send(msg) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return null;
  }
  return chrome.runtime.sendMessage(msg);
}

async function filesToRefs(fileList) {
  const files = Array.from(fileList || []).slice(0, 4);
  const refs = [];
  for (const file of files) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    refs.push({ name: file.name, mime: file.type || 'image/png', base64: btoa(bin) });
  }
  return refs;
}

function showNote(el, text, tone = '') {
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'inline-note';
    return;
  }
  el.hidden = false;
  el.textContent = text;
  el.className = `inline-note${tone ? ` ${tone}` : ''}`;
}

function resolvedCurrentProvider() {
  const mode = state.activeMode;
  const pick = state.selectedProviders[mode] || 'auto';
  const resolvedId = resolveProvider(mode, pick, state.detected);
  return {
    pick,
    resolvedId,
    provider: findProvider(mode, resolvedId),
  };
}

function maxRefsForCurrentMode(provider) {
  if (state.activeMode === 'video') {
    const sub = provider?.subModes?.find((s) => s.id === state.videoSubMode) || provider?.subModes?.[0];
    return sub?.maxRefs ?? 4;
  }
  return provider?.maxRefs ?? 4;
}

function updateRefHeader() {
  const { provider } = resolvedCurrentProvider();
  const max = maxRefsForCurrentMode(provider);
  if (state.attachedRefs.length > max) state.attachedRefs = state.attachedRefs.slice(0, max);
  const count = state.attachedRefs.length;
  if (state.activeMode === 'video') {
    const label = state.videoSubMode === 'frames' ? 'Frames' : 'Ingredients';
    $('visual-ref-label').textContent = `${label} (${count} / ${max})`;
  } else {
    $('visual-ref-label').textContent = `Reference images (${count} / ${max})`;
  }
  $('visual-attach-btn').disabled = count >= max;
}

function renderRefChips() {
  updateRefHeader();
  const host = $('visual-ref-chips');
  host.replaceChildren();
  state.attachedRefs.forEach((ref, idx) => {
    const chip = document.createElement('span');
    chip.className = 'ref-chip';
    const name = document.createElement('span');
    name.textContent = ref.name.length > 18 ? `${ref.name.slice(0, 15)}…` : ref.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = 'Remove';
    remove.addEventListener('click', () => {
      state.attachedRefs.splice(idx, 1);
      renderRefChips();
    });
    chip.append(name, remove);
    host.append(chip);
  });
}

function renderPills(el, items, activeValue, onSelect) {
  el.replaceChildren();
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const active = item.id === activeValue;
    btn.className = `pill-btn${active ? ' active' : ''}`;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(active));
    btn.textContent = item.label;
    btn.addEventListener('click', () => onSelect(item.id));
    el.append(btn);
  }
}

function renderProviders() {
  const mode = state.activeMode;
  const list = PROVIDERS[mode] || [];
  const { pick, resolvedId, provider } = resolvedCurrentProvider();
  const strip = $('provider-strip');
  strip.replaceChildren();

  const makeChip = ({ id, label, iconKey, isActive, isOpen, autoLabel }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `provider-pill${isActive ? ' active' : ''}`;
    btn.innerHTML = `<span class="provider-icon">${PROVIDER_ICONS[iconKey] || ''}</span><span>${label}</span>`;
    if (autoLabel) {
      const sub = document.createElement('span');
      sub.className = 'provider-badge';
      sub.textContent = `· ${autoLabel}`;
      btn.append(sub);
    } else if (isOpen) {
      const dot = document.createElement('span');
      dot.className = 'live-dot';
      dot.title = 'Tab open';
      btn.append(dot);
    }
    btn.addEventListener('click', async () => {
      state.selectedProviders[mode] = id;
      renderWorkspace();
      await send({ type: 'settings:save', patch: { providers: state.selectedProviders } });
    });
    return btn;
  };

  const detectedProvider = findProvider(mode, state.detected[mode]);
  strip.append(
    makeChip({
      id: 'auto',
      label: 'Auto',
      iconKey: 'auto',
      isActive: pick === 'auto',
      autoLabel: detectedProvider?.shortName || 'Flow',
    })
  );

  for (const item of list) {
    strip.append(
      makeChip({
        id: item.id,
        label: item.shortName,
        iconKey: item.id,
        isActive: pick === item.id,
        isOpen: state.openSet.has(item.id),
      })
    );
  }

  const openBtn = $('provider-open-btn');
  if (provider && !state.openSet.has(resolvedId)) {
    openBtn.hidden = false;
    openBtn.textContent = `Open ${provider.shortName} ↗`;
    openBtn.onclick = () => void send({ type: 'provider:open', url: provider.url });
  } else if (provider && state.openSet.has(resolvedId)) {
    openBtn.hidden = false;
    openBtn.textContent = `Switch to ${provider.shortName} ↗`;
    openBtn.onclick = () => void send({ type: 'provider:open', url: provider.url });
  } else {
    openBtn.hidden = true;
  }
}

function renderWorkspace() {
  const mode = state.activeMode;
  for (const btn of document.querySelectorAll('.mode-btn')) {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }

  renderProviders();

  const { provider } = resolvedCurrentProvider();
  const isAudio = mode === 'audio';
  const isNonDirectImage = mode === 'image' && Boolean(provider && provider.direct === false);
  $('fields-visual').hidden = isAudio || isNonDirectImage;
  $('fields-audio').hidden = !isAudio;
  if (isNonDirectImage) $('result-area').hidden = true;

  const isVideo = mode === 'video';
  $('video-controls').hidden = !isVideo;

  if (!isAudio && !isNonDirectImage && provider) {
    $('visual-prompt-label').textContent = isVideo ? 'Motion prompt' : 'Prompt';
    $('visual-prompt').placeholder = isVideo
      ? 'Describe camera motion and action…'
      : 'Describe the scene or character turnaround…';

    const modelSelect = $('visual-model');
    const prevModel = modelSelect.value;
    modelSelect.replaceChildren();
    for (const m of provider.models || []) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      modelSelect.append(opt);
    }
    if ([...modelSelect.options].some((o) => o.value === prevModel)) {
      modelSelect.value = prevModel;
    }

    const activeModel = (provider.models || []).find((m) => m.id === modelSelect.value) || provider.models?.[0];
    const aspects = activeModel?.aspects || provider.aspects || ['16:9', '9:16'];
    if (!aspects.includes(state.aspectRatio)) state.aspectRatio = aspects[0];
    renderPills(
      $('visual-aspect-pills'),
      aspects.map((a) => ({ id: a, label: a })),
      state.aspectRatio,
      (picked) => {
        state.aspectRatio = picked;
        renderWorkspace();
      }
    );

    if (isVideo) {
      const subs = provider.subModes || [{ id: 'ingredients', label: 'Ingredients' }, { id: 'frames', label: 'Frames' }];
      if (!subs.some((s) => s.id === state.videoSubMode)) state.videoSubMode = subs[0].id;
      renderPills($('vid-submode-pills'), subs, state.videoSubMode, (picked) => {
        state.videoSubMode = picked;
        renderWorkspace();
      });

      const resolutions = activeModel?.resolutions || ['360p', '720p'];
      if (!resolutions.includes(state.videoResolution)) state.videoResolution = resolutions[resolutions.length - 1];
      renderPills(
        $('vid-res-pills'),
        resolutions.map((r) => ({ id: r, label: r })),
        state.videoResolution,
        (picked) => {
          state.videoResolution = picked;
          renderWorkspace();
        }
      );

      const minDur = activeModel?.durationMin ?? 3;
      const maxDur = activeModel?.durationMax ?? 15;
      if (state.videoDuration < minDur || state.videoDuration > maxDur) {
        state.videoDuration = activeModel?.durationDefault ?? minDur;
      }
      const slider = $('vid-len-slider');
      slider.min = String(minDur);
      slider.max = String(maxDur);
      slider.value = String(state.videoDuration);
      slider.disabled = minDur === maxDur;
      $('vid-len-val').textContent = `${state.videoDuration}s`;

      const counts = activeModel?.counts || [1, 2, 3, 4];
      if (!counts.includes(state.videoCount)) state.videoCount = counts[0];
      renderPills(
        $('vid-count-pills'),
        counts.map((c) => ({ id: String(c), label: `x${c}` })),
        String(state.videoCount),
        (picked) => {
          state.videoCount = Number(picked);
          renderWorkspace();
        }
      );
    }
    renderRefChips();
  }

  const runBtn = $('run-btn');
  if (mode === 'image') runBtn.textContent = provider?.direct ? 'Generate Image' : `Open ${provider?.shortName || 'Provider'} ↗`;
  else if (mode === 'video') runBtn.textContent = 'Generate Video';
  else runBtn.textContent = 'Generate Audio';

  if (mode === 'image' && provider && !provider.direct) {
    showNote($('provider-note'), `${provider.name} runs inside its web tab; switch to Google Flow for direct gateway/panel generation.`);
  } else {
    showNote($('provider-note'), '');
  }
}

function renderState(res) {
  if (!res?.ok) return;
  const { settings, flow, providers, status, recent, retainedCount, versions } = res;
  if (versions && $('version-tag')) {
    $('version-tag').textContent = `v${versions.extension}${versions.gateway ? ` · GW ${versions.gateway}` : ''}`;
    $('version-tag').title = versions.label || '';
  }
  $('gateway-auto').checked = settings.gatewayAuto !== false;
  const dotLevel = status?.level === 'error' ? 'err' : (status?.level || 'info');
  $('status-dot').className = `dot ${dotLevel}`;
  const credits = flow.credits != null ? ` · ${flow.credits.toLocaleString()} cr` : '';
  const held = retainedCount ? ` · ${retainedCount} retrying` : '';
  const statusLineText = `${status?.text || 'Ready'}${credits}${held}`;
  $('status-text').textContent = statusLineText;
  $('status-text').title = statusLineText;

  const banner = $('status-banner');
  const isWarningOrError = status?.level === 'err' || status?.level === 'error' || status?.level === 'warn';
  if (banner) {
    if (isWarningOrError && status?.text) {
      const tone = status.level === 'warn' ? 'warn' : 'err';
      banner.hidden = false;
      banner.className = `status-banner ${tone}`;
      $('status-banner-title').textContent = tone === 'warn' ? 'Warning' : 'Error';
      $('status-banner-text').textContent = status.text;
      if (state.lastBannerText !== status.text) {
        banner.open = true;
        state.lastBannerText = status.text;
      }
    } else {
      banner.hidden = true;
      state.lastBannerText = '';
    }
  }

  const hasToken = Boolean(settings.hasToken);
  const verified = Boolean(settings.connectionVerified);
  state.hasToken = hasToken;
  const tokenBadge = $('cfg-token-badge');
  const workerBadge = $('cfg-worker-badge');
  const disconnectBtn = $('cfg-disconnect');
  if (tokenBadge) {
    tokenBadge.textContent = !hasToken
      ? 'Not paired'
      : verified
        ? 'Connected'
        : 'Token saved · not verified';
    tokenBadge.className = `status-badge ${!hasToken ? 'muted' : verified ? 'ok' : 'warn'}`;
  }
  if (workerBadge) {
    if (settings.gatewayWorkerId) {
      workerBadge.hidden = false;
      workerBadge.textContent = `${settings.gatewayWorkerId} · ${settings.gatewayKind || 'all'}`;
    } else if (hasToken) {
      workerBadge.hidden = false;
      workerBadge.textContent = `Pending check · ${settings.gatewayKind || 'all'}`;
    } else {
      workerBadge.hidden = true;
      workerBadge.textContent = '';
    }
  }
  if (disconnectBtn) {
    disconnectBtn.hidden = !hasToken && !settings.gatewayWorkerId;
  }
  $('cfg-token').placeholder = hasToken
    ? 'Token saved (paste new token to replace)'
    : 'Paste unified worker token (optional if seeded)';

  if (settings.activeMode && ['image', 'video', 'audio'].includes(settings.activeMode)) {
    state.activeMode = settings.activeMode;
  }
  if (settings.providers) {
    state.selectedProviders = { ...state.selectedProviders, ...settings.providers };
  }
  if (providers?.open) state.openSet = new Set(providers.open);
  if (providers?.detected) state.detected = { ...state.detected, ...providers.detected };

  if (document.activeElement !== $('cfg-url')) $('cfg-url').value = settings.gatewayUrl || '';
  if (document.activeElement !== $('cfg-project')) $('cfg-project').value = settings.flowProjectId || '';
  if (document.activeElement !== $('cfg-min-delay')) $('cfg-min-delay').value = settings.humanDelayMinSec ?? 5;
  if (document.activeElement !== $('cfg-max-delay')) $('cfg-max-delay').value = settings.humanDelayMaxSec ?? 15;
  if ($('cfg-rotate-jobs') && document.activeElement !== $('cfg-rotate-jobs')) {
    $('cfg-rotate-jobs').value = settings.flowProjectRotateEveryJobs ?? 150;
  }
  if ($('cfg-auto-elevenlabs')) $('cfg-auto-elevenlabs').checked = Boolean(settings.autoOpenElevenLabs);
  if ($('cfg-auto-fish')) $('cfg-auto-fish').checked = Boolean(settings.autoOpenFish);

  const tray = $('recent-tray');
  const list = $('recent-list');
  if (recent?.length) {
    tray.hidden = false;
    $('recent-count').textContent = String(recent.length);
    list.replaceChildren();
    for (const entry of recent.slice(0, 4)) {
      const li = document.createElement('li');
      const tag = document.createElement('span');
      tag.className = 'recent-tag';
      tag.textContent = entry.kind || 'job';
      const txt = document.createElement('span');
      txt.className = 'recent-prompt';
      txt.textContent = String(entry.prompt || '');
      li.append(tag, txt);
      list.append(li);
    }
  } else {
    tray.hidden = true;
  }

  renderWorkspace();
}

async function refresh() {
  const res = await send({ type: 'panel:state' }).catch(() => null);
  if (res?.ok) renderState(res);
  else renderWorkspace();
}

for (const btn of document.querySelectorAll('.mode-btn')) {
  btn.addEventListener('click', async () => {
    state.activeMode = btn.dataset.mode;
    $('result-area').hidden = true;
    renderWorkspace();
    await send({ type: 'settings:save', patch: { activeMode: state.activeMode } });
  });
}

$('btn-settings').addEventListener('click', () => {
  $('view-studio').hidden = true;
  $('view-settings').hidden = false;
});

$('btn-back').addEventListener('click', () => {
  $('view-settings').hidden = true;
  $('view-studio').hidden = false;
});

$('gateway-auto').addEventListener('change', async (e) => {
  await send({ type: 'settings:save', patch: { gatewayAuto: e.target.checked } });
  await refresh();
});

for (const [id, key] of [
  ['cfg-auto-elevenlabs', 'autoOpenElevenLabs'],
  ['cfg-auto-fish', 'autoOpenFish'],
]) {
  $(id)?.addEventListener('change', async (e) => {
    await send({ type: 'settings:save', patch: { [key]: e.target.checked } });
    await refresh();
  });
}

$('visual-model').addEventListener('change', () => renderWorkspace());
$('vid-len-slider').addEventListener('input', (e) => {
  state.videoDuration = Number(e.target.value);
  $('vid-len-val').textContent = `${state.videoDuration}s`;
});

$('visual-attach-btn').addEventListener('click', () => $('visual-refs').click());
$('visual-refs').addEventListener('change', async (e) => {
  const { provider } = resolvedCurrentProvider();
  const max = maxRefsForCurrentMode(provider);
  const added = await filesToRefs(e.target.files);
  state.attachedRefs = [...state.attachedRefs, ...added].slice(0, max);
  e.target.value = '';
  renderRefChips();
});

$('run-btn').addEventListener('click', async () => {
  const mode = state.activeMode;
  const { resolvedId, provider } = resolvedCurrentProvider();
  if (mode === 'image' && provider && !provider.direct) {
    await send({ type: 'provider:open', url: provider.url });
    return;
  }

  const btn = $('run-btn');
  const resultArea = $('result-area');
  btn.disabled = true;
  resultArea.hidden = true;
  showNote($('provider-note'), `Running ${mode} via ${provider?.name || resolvedId}…`);

  try {
    if (mode === 'image') {
      const res = await send({
        type: 'manual:image',
        provider: resolvedId,
        prompt: $('visual-prompt').value,
        modelId: $('visual-model').value,
        aspectRatio: state.aspectRatio,
        references: state.attachedRefs,
      });
      if (!res?.ok) throw new Error(res?.error || 'Image generation failed');
      resultArea.hidden = false;
      resultArea.innerHTML = `<img src="${res.dataUrl}" alt="Generated image">`;
      showNote($('provider-note'), 'Image ready.', 'ok');
    } else if (mode === 'video') {
      const res = await send({
        type: 'manual:video',
        provider: resolvedId,
        prompt: $('visual-prompt').value,
        modelFamily: $('visual-model').value,
        videoSubMode: state.videoSubMode,
        aspectRatio: state.aspectRatio,
        resolution: state.videoResolution,
        durationSec: state.videoDuration,
        outputCount: state.videoCount,
        references: state.attachedRefs,
      });
      if (!res?.ok) throw new Error(res?.error || 'Video generation failed');
      const count = res.mediaIds?.length || state.videoCount;
      showNote($('provider-note'), `Video (${count}x) downloaded to StoryStudio folder.`, 'ok');
    } else {
      const res = await send({
        type: 'manual:audio',
        provider: resolvedId,
        voice: $('audio-voice').value,
        text: $('audio-text').value,
      });
      if (!res?.ok) throw new Error(res?.error || 'Audio downloaded to StoryStudio folder.');
      showNote($('provider-note'), 'Audio downloaded to StoryStudio folder.', 'ok');
    }
    await refresh();
  } catch (err) {
    showNote($('provider-note'), err.message, 'err');
  } finally {
    btn.disabled = false;
  }
});

async function resolveTokenForAction() {
  const typed = $('cfg-token').value.trim();
  if (typed) return { token: typed, fromStorage: false };
  if (!state.hasToken) return { token: '', fromStorage: false };
  const res = await send({ type: 'settings:revealToken' });
  return { token: String(res?.token || '').trim(), fromStorage: true };
}

function resetTokenInputVisibility() {
  const input = $('cfg-token');
  const toggle = $('cfg-token-toggle');
  if (input) input.type = 'password';
  if (toggle) toggle.textContent = 'Show';
  if (state.tokenFromStorage && input) input.value = '';
  state.tokenFromStorage = false;
}

$('cfg-token-toggle').addEventListener('click', async () => {
  const input = $('cfg-token');
  const toggle = $('cfg-token-toggle');
  if (input.type === 'text') {
    resetTokenInputVisibility();
    return;
  }
  try {
    const { token, fromStorage } = await resolveTokenForAction();
    if (!token) {
      showNote($('cfg-msg'), 'No worker token saved yet.', 'err');
      return;
    }
    if (fromStorage) {
      input.value = token;
      state.tokenFromStorage = true;
    }
    input.type = 'text';
    toggle.textContent = 'Hide';
  } catch (err) {
    showNote($('cfg-msg'), err.message, 'err');
  }
});

$('cfg-token-copy').addEventListener('click', async () => {
  try {
    const { token } = await resolveTokenForAction();
    if (!token) {
      showNote($('cfg-msg'), 'No worker token saved yet.', 'err');
      return;
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(token);
      showNote($('cfg-msg'), 'Worker token copied.', 'ok');
    } else {
      const input = $('cfg-token');
      const prevType = input.type;
      const prevVal = input.value;
      input.value = token;
      input.type = 'text';
      input.select();
      document.execCommand?.('copy');
      input.type = prevType;
      input.value = prevVal;
      showNote($('cfg-msg'), 'Worker token copied.', 'ok');
    }
  } catch (err) {
    showNote($('cfg-msg'), err.message, 'err');
  }
});

$('cfg-test').addEventListener('click', async () => {
  $('cfg-test').disabled = true;
  showNote($('cfg-msg'), 'Testing connection…');
  try {
    const gatewayUrl = $('cfg-url').value.trim();
    await ensureGatewayHostPermission(gatewayUrl);
    const typedToken = state.tokenFromStorage ? '' : $('cfg-token').value.trim();
    const res = await send({
      type: 'gateway:testConnection',
      gatewayUrl,
      ...(typedToken ? { gatewayToken: typedToken } : {}),
    });
    if (!res?.ok) throw new Error(res?.error || 'Connection test failed.');
    const label = res.health
      ? `Connected as ${res.health.workerId} (${res.health.kind})`
      : 'Connected.';
    showNote($('cfg-msg'), res.matchesSaved === false ? `${label} — unsaved changes` : label, 'ok');
    await refresh();
  } catch (err) {
    showNote($('cfg-msg'), err.message, 'err');
  } finally {
    $('cfg-test').disabled = false;
  }
});

$('cfg-save').addEventListener('click', async () => {
  $('cfg-save').disabled = true;
  showNote($('cfg-msg'), 'Testing connection…');
  try {
    const gatewayUrl = $('cfg-url').value.trim();
    await ensureGatewayHostPermission(gatewayUrl);
    const rotateRaw = $('cfg-rotate-jobs')?.value;
    const patch = {
      gatewayUrl,
      flowProjectId: $('cfg-project').value.trim(),
      humanDelayMinSec: Number($('cfg-min-delay').value || 0),
      humanDelayMaxSec: Number($('cfg-max-delay').value || 0),
      ...($('cfg-rotate-jobs') ? { flowProjectRotateEveryJobs: rotateRaw === '' ? 150 : Number(rotateRaw) } : {}),
      ...($('cfg-auto-elevenlabs') ? { autoOpenElevenLabs: $('cfg-auto-elevenlabs').checked } : {}),
      ...($('cfg-auto-fish') ? { autoOpenFish: $('cfg-auto-fish').checked } : {}),
    };
    const tok = state.tokenFromStorage ? '' : $('cfg-token').value.trim();
    if (tok) patch.gatewayToken = tok;
    const res = await send({ type: 'settings:save', patch });
    if (!res?.ok) throw new Error(res?.error || 'Could not save');
    state.tokenFromStorage = false;
    $('cfg-token').value = '';
    $('cfg-token').type = 'password';
    $('cfg-token-toggle').textContent = 'Show';
    showNote($('cfg-msg'), res.health ? `Connected as ${res.health.workerId} (${res.health.kind})` : 'Saved.', 'ok');
    await refresh();
  } catch (err) {
    showNote($('cfg-msg'), err.message, 'err');
  } finally {
    $('cfg-save').disabled = false;
  }
});

$('cfg-disconnect').addEventListener('click', async () => {
  $('cfg-disconnect').disabled = true;
  showNote($('cfg-msg'), 'Disconnecting…');
  try {
    const res = await send({
      type: 'settings:save',
      patch: { gatewayToken: '', gatewayWorkerId: '', gatewayKind: 'all' },
    });
    if (!res?.ok) throw new Error(res?.error || 'Could not disconnect');
    state.tokenFromStorage = false;
    $('cfg-token').value = '';
    $('cfg-token').type = 'password';
    $('cfg-token-toggle').textContent = 'Show';
    showNote($('cfg-msg'), 'Disconnected.', 'ok');
    await refresh();
  } catch (err) {
    showNote($('cfg-msg'), err.message, 'err');
  } finally {
    $('cfg-disconnect').disabled = false;
  }
});

$('cfg-tick').addEventListener('click', async () => {
  $('cfg-tick').disabled = true;
  showNote($('cfg-msg'), 'Syncing…');
  try {
    const res = await send({ type: 'gateway:tick' });
    if (res && res.ok === false) {
      showNote($('cfg-msg'), res.error || 'Sync failed.', 'err');
    } else {
      showNote($('cfg-msg'), 'Synced.', 'ok');
    }
    await refresh();
  } catch (err) {
    showNote($('cfg-msg'), err.message, 'err');
  } finally {
    $('cfg-tick').disabled = false;
  }
});

void refresh();
setInterval(refresh, 4000);
