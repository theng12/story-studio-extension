const $ = (id) => document.getElementById(id);

async function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

async function readFilesAsRefs(fileList) {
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

function renderState(res) {
  if (!res?.ok) return;
  const { settings, flow, status, recent, retainedCount } = res;
  $('gateway-auto').checked = settings.gatewayAuto !== false;
  $('status-dot').className = `dot ${status.level || 'info'}`;
  const credits = flow.credits != null ? ` · ${flow.credits} cr` : '';
  const held = retainedCount ? ` · ${retainedCount} retrying` : '';
  $('status-text').textContent = `${status.text || 'Ready'}${credits}${held}`;

  if (document.activeElement !== $('cfg-url')) $('cfg-url').value = settings.gatewayUrl || '';
  if (document.activeElement !== $('cfg-project')) $('cfg-project').value = settings.flowProjectId || '';
  if (document.activeElement !== $('cfg-min-delay')) $('cfg-min-delay').value = settings.humanDelayMinSec ?? 2;
  if (document.activeElement !== $('cfg-max-delay')) $('cfg-max-delay').value = settings.humanDelayMaxSec ?? 5;

  const list = $('recent-list');
  if (recent?.length) {
    list.textContent = `Recent: ${recent.slice(0, 3).map((r) => `[${r.kind}] ${String(r.prompt || '').slice(0, 32)}`).join(' · ')}`;
  } else {
    list.textContent = '';
  }
}

async function refresh() {
  const res = await send({ type: 'panel:state' }).catch(() => null);
  renderState(res);
}

for (const btn of document.querySelectorAll('.tab')) {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`pane-${btn.dataset.tab}`)?.classList.add('active');
  });
}

$('gateway-auto').addEventListener('change', async (e) => {
  await send({ type: 'settings:save', patch: { gatewayAuto: e.target.checked } });
  await refresh();
});

$('cfg-save').addEventListener('click', async () => {
  $('cfg-save').disabled = true;
  $('cfg-msg').textContent = 'Testing connection…';
  try {
    const patch = {
      gatewayUrl: $('cfg-url').value.trim(),
      flowProjectId: $('cfg-project').value.trim(),
      humanDelayMinSec: Number($('cfg-min-delay').value || 0),
      humanDelayMaxSec: Number($('cfg-max-delay').value || 0),
    };
    const tok = $('cfg-token').value.trim();
    if (tok) patch.gatewayToken = tok;
    const res = await send({ type: 'settings:save', patch });
    if (!res?.ok) throw new Error(res?.error || 'Could not save');
    $('cfg-token').value = '';
    $('cfg-msg').textContent = res.health ? `Connected as ${res.health.workerId} (${res.health.kind})` : 'Saved.';
    await refresh();
  } catch (err) {
    $('cfg-msg').textContent = err.message;
  } finally {
    $('cfg-save').disabled = false;
  }
});

$('cfg-tick').addEventListener('click', async () => {
  await send({ type: 'gateway:tick' });
  await refresh();
});

$('img-run').addEventListener('click', async () => {
  $('img-run').disabled = true;
  try {
    const refs = await readFilesAsRefs($('img-refs').files);
    const res = await send({
      type: 'manual:image',
      prompt: $('img-prompt').value,
      modelId: $('img-model').value,
      aspectRatio: $('img-aspect').value,
      references: refs,
    });
    if (!res?.ok) throw new Error(res?.error || 'Generation failed');
    $('img-preview').innerHTML = `<img src="${res.dataUrl}" alt="Generated image">`;
    await refresh();
  } catch (err) {
    $('img-preview').textContent = err.message;
  } finally {
    $('img-run').disabled = false;
  }
});

$('vid-run').addEventListener('click', async () => {
  $('vid-run').disabled = true;
  try {
    const refs = await readFilesAsRefs($('vid-refs').files);
    const res = await send({
      type: 'manual:video',
      prompt: $('vid-prompt').value,
      modelKey: $('vid-model').value,
      aspectRatio: $('vid-aspect').value,
      references: refs,
    });
    if (!res?.ok) throw new Error(res?.error || 'Video generation failed');
    await refresh();
  } catch (err) {
    $('status-text').textContent = err.message;
  } finally {
    $('vid-run').disabled = false;
  }
});

$('aud-run').addEventListener('click', async () => {
  $('aud-run').disabled = true;
  try {
    const res = await send({
      type: 'manual:audio',
      provider: $('aud-provider').value,
      voice: $('aud-voice').value,
      text: $('aud-text').value,
    });
    if (!res?.ok) throw new Error(res?.error || 'Audio generation failed');
    await refresh();
  } catch (err) {
    $('status-text').textContent = err.message;
  } finally {
    $('aud-run').disabled = false;
  }
});

void refresh();
setInterval(refresh, 4000);
