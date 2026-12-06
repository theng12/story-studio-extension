// Wire v1 client supporting unified kind='all' worker tokens and legacy single-kind tokens.

function baseUrlFor(settings) {
  let url;
  try {
    url = new URL(settings?.gatewayUrl || '');
  } catch {
    throw new Error('Set a valid Gateway URL in Settings.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Gateway URL must be HTTP or HTTPS.');
  }
  if (!String(settings?.gatewayToken || '').trim()) {
    throw new Error('Set your Gateway worker token in Settings.');
  }
  return url.href.replace(/\/+$/, '');
}

async function request(settings, path, { json, body, timeoutMs = 20000, idle = false } = {}) {
  const base = baseUrlFor(settings);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${base}${path}`, {
      method: json !== undefined || body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${settings.gatewayToken}`,
        ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: json === undefined ? body : JSON.stringify(json),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status === 204 && idle) return null;
    if (!response.ok) {
      let detail = '';
      try {
        const errBody = await response.json();
        detail = errBody?.detail || errBody?.error || '';
        if (errBody?.code && detail) detail = `${errBody.code}: ${detail}`;
        else if (errBody?.code) detail = errBody.code;
      } catch {
        // Ignore non-JSON error bodies
      }
      const error = new Error(
        detail ? `Gateway request failed (${response.status}): ${detail}` : `Gateway request failed (${response.status}).`
      );
      error.status = response.status;
      throw error;
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function testGateway(settings) {
  const health = await request(settings, '/api/workers/health', { timeoutMs: 8000 });
  if (!health?.ok) throw new Error('Gateway health check returned not ok.');
  return health;
}

function telemetryIdentityFields(settings, telemetry) {
  const extVersion = telemetry?.extensionVersion || telemetry?.facts?.extensionVersion;
  const machineId = String(settings?.machineId || telemetry?.machineId || telemetry?.facts?.machineId || '').trim();
  const machineName = String(settings?.machineName || telemetry?.machineName || telemetry?.facts?.machineName || '').trim();
  return {
    ...(extVersion ? { extensionVersion: extVersion } : {}),
    ...(machineId ? { machineId } : {}),
    ...(machineName ? { machineName } : {}),
  };
}

export async function reportTelemetry(settings, telemetry, account = null) {
  return request(settings, '/api/workers/telemetry', {
    json: {
      workerId: settings.gatewayWorkerId,
      kind: settings.gatewayKind || 'all',
      ...telemetryIdentityFields(settings, telemetry),
      telemetry,
      ...(account ? { account } : {}),
    },
  });
}

export async function claimJob(settings, telemetry, account = null, quote = null, audioInventory = undefined) {
  const payload = {
    workerId: settings.gatewayWorkerId,
    kind: settings.gatewayKind || 'all',
    ...telemetryIdentityFields(settings, telemetry),
    ...(telemetry ? { telemetry } : {}),
    ...(account ? { account } : {}),
    ...(quote ? { quote } : {}),
    ...(audioInventory !== undefined ? { audioInventory } : {}),
  };
  const result = await request(settings, '/api/workers/claim', { json: payload, idle: true });
  return result || { job: null };
}

export async function reportProgress(settings, jobId, phase, message = '') {
  return request(settings, `/api/workers/jobs/${encodeURIComponent(jobId)}/progress`, {
    json: { phase, message },
  });
}

export async function reportResult(settings, jobId, buffer, mediaType, creditsAfter = null) {
  const form = new FormData();
  form.append('mediaType', mediaType);
  if (creditsAfter) form.append('creditsAfter', JSON.stringify(creditsAfter));
  const ext = mediaType.startsWith('video/') ? 'mp4' : mediaType.startsWith('audio/') ? 'mp3' : 'png';
  form.append('file', new Blob([buffer], { type: mediaType }), `output.${ext}`);
  return request(settings, `/api/workers/jobs/${encodeURIComponent(jobId)}/result`, {
    body: form,
    timeoutMs: 120000,
  });
}

export async function reportFailure(settings, jobId, error, ambiguous = true) {
  return request(settings, `/api/workers/jobs/${encodeURIComponent(jobId)}/fail`, {
    json: {
      error: String(error?.message || error || 'Worker failed').slice(0, 500),
      ambiguous: ambiguous !== false,
      ...(error?.limit ? { limit: true } : {}),
    },
  });
}
