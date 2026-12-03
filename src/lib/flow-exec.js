// Unified Google Flow MAIN-world command (Image + Video + Account/Credits).
// Keep every dependency inside `flowCommand` because Chrome serializes the function body.

export async function flowCommand(command) {
  try {
    const SITEKEY = '6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV';
    const payload = command?.payload || {};
    const RPC_NAMES = ['generateImage', 'uploadImage', 'textToVideo', 'imageToVideo', 'checkVideo', 'getMedia', 'credits'];

    const classifyExchange = ({ rpcid, request = '', response = '' } = {}) => {
      if (typeof rpcid !== 'string' || !rpcid) return null;
      const req = String(request);
      const res = String(response);
      if (/flow-content\.google\/image|googleusercontent/.test(res)) return 'generateImage';
      if (/[A-Za-z0-9+/]{400,}={0,2}/.test(req)) return 'uploadImage';
      if ((!req.trim() || req.trim() === '[]') && (/^\s*\[/.test(res) || /"\d+"/.test(res))) return 'credits';
      return null;
    };

    const resolveRpc = () => {
      const fallback = payload.rpcFallback || {};
      const observations = Array.isArray(window.__relayRpcLog) ? window.__relayRpcLog : [];
      const discovered = {};
      for (const row of observations) {
        const name = classifyExchange(row);
        if (name && !discovered[name]) discovered[name] = row.rpcid;
      }
      const ids = {};
      for (const name of RPC_NAMES) {
        if (discovered[name]) ids[name] = discovered[name];
        else if (typeof fallback[name] === 'string' && fallback[name]) ids[name] = fallback[name];
      }
      return ids;
    };

    const RPC = resolveRpc();
    const requireRpc = (name) => {
      if (!RPC[name]) throw new Error(`Flow RPC id "${name}" is missing.`);
      return RPC[name];
    };

    const IMAGE_ASPECT = { '16:9': 3, '9:16': 2 };
    const VIDEO_ASPECT = { '16:9': 2 };
    const VIDEO_STATUS_GENERATING = 2;
    const VIDEO_STATUS_DONE = 3;

    const uuid = () =>
      crypto.randomUUID
        ? crypto.randomUUID()
        : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = (Math.random() * 16) | 0;
            return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
          });
    const upperUuid = () => uuid().toUpperCase();

    const currentProjectId = () => {
      const match = location.pathname.match(/\/project\/([0-9a-f-]{36})/i);
      return match ? match[1].toLowerCase() : '';
    };
    const projectIdFor = (value) => {
      const match = String(value || currentProjectId() || '').match(/([0-9a-f-]{36})/i);
      return match ? match[1].toLowerCase() : '';
    };

    const bufToBase64 = (buffer) => {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return btoa(binary);
    };

    const wiz = () => {
      const data = window.WIZ_global_data || {};
      if (!data.SNlM0e) throw new Error('Not signed in to Google Flow on this tab.');
      return { at: data.SNlM0e, sid: data.FdrFJe || '', bl: data.cfb2h || '' };
    };

    const mintToken = async (action) => {
      const enterprise = window.grecaptcha?.enterprise;
      if (!enterprise?.execute) throw new Error('grecaptcha not ready — reload the Flow tab.');
      return new Promise((resolve, reject) => {
        try {
          enterprise.ready(() => enterprise.execute(SITEKEY, { action }).then(resolve, reject));
        } catch (error) {
          reject(error);
        }
      });
    };

    const clientContext = (projectId, token) =>
      [null, 22, null, null, null, projectId, null, null, null, null, [token, 1]];

    const parseRpc = (text, rpcId) => {
      const rows = [];
      for (const line of String(text).replace(/^\)\]\}'/, '').split('\n')) {
        if (!line.startsWith('[')) continue;
        try { rows.push(...JSON.parse(line)); } catch { /* partial line */ }
      }
      const row = rows.find((entry) => Array.isArray(entry) && entry[0] === 'wrb.fr' && entry[1] === rpcId);
      if (!row) throw new Error(`Flow returned no ${rpcId} result.`);
      if (typeof row[2] !== 'string') {
        const code = Array.isArray(row[5]) ? row[5][0] : null;
        throw new Error(`Flow rejected ${rpcId}${code != null ? ` (error ${code})` : ''}.`);
      }
      return JSON.parse(row[2]);
    };

    const rpc = async (rpcId, args, projectId) => {
      const { at, sid, bl } = wiz();
      const query = new URLSearchParams({
        rpcids: rpcId,
        'source-path': projectId ? `/project/${projectId}` : '/',
        bl,
        'f.sid': sid,
        hl: 'en',
        _reqid: String(Math.floor(Math.random() * 900000) + 100000),
        rt: 'c',
      });
      const body = new URLSearchParams({
        'f.req': JSON.stringify([[[rpcId, JSON.stringify(args), null, 'generic']]]),
        at,
      });
      const response = await fetch(`/_/AiSandboxAngularFrontend/data/batchexecute?${query}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Same-Domain': '1', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body.toString(),
      });
      const text = await response.text();
      if (!response.ok) throw Object.assign(new Error(`Flow ${rpcId} failed (${response.status}).`), { status: response.status });
      return parseRpc(text, rpcId);
    };

    const findUrl = (value, prefix) => {
      if (typeof value === 'string') return value.startsWith(prefix) ? value : null;
      if (!Array.isArray(value)) return null;
      for (const entry of value) {
        const found = findUrl(entry, prefix);
        if (found) return found;
      }
      return null;
    };

    const uploadImage = async () => {
      const projectId = projectIdFor(payload.projectId);
      if (!projectId) throw new Error('Open a Flow /project/ tab first.');
      if (!payload.base64) throw new Error('uploadImage needs base64 image bytes.');
      const token = await mintToken('UPLOAD_IMAGE');
      const result = await rpc(requireRpc('uploadImage'), [
        clientContext(projectId, token),
        String(payload.base64),
        payload.mime || 'image/png',
        1,
        null,
        null,
        null,
        null,
        payload.fileName || 'ref.png',
        null,
        upperUuid(),
        upperUuid(),
      ], projectId);
      const mediaId = result?.[0]?.[0];
      if (typeof mediaId !== 'string' || !mediaId) throw new Error('Flow upload returned no media id.');
      return { mediaId };
    };

    const generateImage = async () => {
      const projectId = projectIdFor(payload.projectId);
      if (!projectId) throw new Error('Open a Flow /project/ tab first.');
      if (!String(payload.prompt || '').trim()) throw new Error('Empty image prompt.');
      const modelId = String(payload.modelId || 'BELUGA').trim();
      const aspect = IMAGE_ASPECT[payload.aspectRatio || '16:9'];
      if (!aspect) throw new Error(`Unsupported aspect ratio ${payload.aspectRatio} (use 16:9 or 9:16).`);
      const count = payload.count === undefined ? 1 : payload.count;
      const seed = Number.isFinite(payload.seed) ? payload.seed : Math.floor(Math.random() * 1_000_000_000);
      const imageInputs = (Array.isArray(payload.imageInputs) ? payload.imageInputs : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
        .map((id) => [id, null, null, null, 1]);
      const maxAttempts = Math.min(8, Math.max(1, Number(payload.recaptchaMaxAttempts) || 4));
      wiz();
      let result;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const token = await mintToken('IMAGE_GENERATION');
        const context = clientContext(projectId, token);
        const request = [
          null,
          [[
            null,
            null,
            imageInputs.length ? imageInputs : null,
            seed,
            aspect,
            modelId,
            count,
            context,
            [[[String(payload.prompt)]]],
            null,
            null,
            null,
            upperUuid(),
            upperUuid(),
          ]],
          1,
          context,
          [upperUuid()],
        ];
        try {
          result = await rpc(requireRpc('generateImage'), request, projectId);
          break;
        } catch (error) {
          const detail = String(error?.message || error);
          const recaptchaFailure = error?.status === 403 || /recaptcha|captcha|evaluation failed/i.test(detail);
          if (recaptchaFailure && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 1200 * attempt));
            continue;
          }
          throw error;
        }
      }
      const media = result?.[0]?.[0];
      const imageUrl = findUrl(media, 'https://flow-content.google/image/') || findUrl(media, 'https://');
      if (!imageUrl) throw new Error('Flow returned no image URL.');
      const res = await fetch(imageUrl, { credentials: 'include' });
      if (!res.ok) throw new Error(`Image download failed (${res.status}).`);
      const contentType = (res.headers.get('content-type') || 'image/png').split(';')[0].trim().toLowerCase();
      const buffer = await res.arrayBuffer();
      if (!buffer.byteLength) throw new Error('Downloaded image was empty.');
      const dims = Array.isArray(media?.[8]) ? media[8] : [];
      return {
        base64: bufToBase64(buffer),
        mime: ['image/png', 'image/jpeg', 'image/webp'].includes(contentType) ? contentType : 'image/png',
        mediaId: typeof media?.[0] === 'string' ? media[0] : undefined,
        seed,
        width: dims[0],
        height: dims[1],
      };
    };

    const submitVideo = async () => {
      const projectId = projectIdFor(payload.projectId);
      if (!projectId) throw new Error('Open a Flow /project/ tab first.');
      const mode = payload.mode === 'text' ? 'text' : 'image';
      const modelKey = String(payload.modelKey || '').trim();
      const aspect = VIDEO_ASPECT[payload.aspectRatio || '16:9'];
      if (!aspect) throw new Error(`Unsupported video aspect ratio ${payload.aspectRatio} (use 16:9).`);
      if (!String(payload.prompt || '').trim()) throw new Error('Empty video prompt.');
      const mediaIds = (Array.isArray(payload.mediaIds) && payload.mediaIds.length
        ? payload.mediaIds
        : payload.mediaId ? [payload.mediaId] : []).filter(Boolean);
      if (mode === 'image' && !mediaIds.length) throw new Error('Image-to-video requires a reference image.');
      const token = await mintToken('VIDEO_GENERATION');
      const context = clientContext(projectId, token);
      const requestIds = [null, null, null, null, upperUuid(), upperUuid()];
      const textInput = [null, null, [[[String(payload.prompt)]]]];
      const request = mode === 'text'
        ? [textInput, modelKey, aspect, null, requestIds]
        : [textInput, mediaIds.map((id) => [null, id]), modelKey, aspect, null, requestIds];
      const result = await rpc(
        mode === 'text' ? requireRpc('textToVideo') : requireRpc('imageToVideo'),
        [[request], context, [upperUuid(), 2]],
        projectId
      );
      const mediaId = result?.[2]?.[0]?.[3]?.[4] || result?.[2]?.[1]?.[0]?.[0];
      if (typeof mediaId !== 'string' || !mediaId) throw new Error('Flow video submit returned no media id.');
      return { mediaId };
    };

    const checkVideo = async () => {
      if (!payload.mediaId) throw new Error('Video status check needs a media id.');
      const result = await rpc(requireRpc('checkVideo'), [null, null, [[payload.mediaId]]], projectIdFor(payload.projectId));
      const status = result?.[2]?.[0]?.[5]?.[8]?.[0];
      if (typeof status !== 'number') throw new Error('Flow returned no video status.');
      return {
        status,
        done: status === VIDEO_STATUS_DONE,
        failed: status !== VIDEO_STATUS_GENERATING && status !== VIDEO_STATUS_DONE,
      };
    };

    const getMedia = async () => {
      if (!payload.mediaId) throw new Error('Media lookup needs a media id.');
      const result = await rpc(requireRpc('getMedia'), [payload.mediaId], projectIdFor(payload.projectId));
      const url = findUrl(result, 'https://flow-content.google/video/');
      if (!url) throw new Error('Flow returned no verified video URL.');
      return { url };
    };

    const inspectState = async () => {
      let signedIn = false;
      let accountId = '';
      try {
        wiz();
        signedIn = true;
        const data = window.WIZ_global_data || {};
        const raw = ['S06Grb', 'S09Zad', 'oPEP7c'].map((k) => data[k]).find((v) => typeof v === 'string' && v);
        const stable = String(raw || '').replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 100);
        accountId = stable ? `flow.${stable}` : 'flow_signed_in';
      } catch {
        // Signed out
      }
      let credits = null;
      if (signedIn && RPC.credits) {
        try {
          const res = await rpc(RPC.credits, [], currentProjectId());
          if (Number.isSafeInteger(res?.[0]) && res[0] >= 0) {
            credits = { value: res[0], unit: 'credits', source: 'flow.nzlxg', observedAt: new Date().toISOString() };
          }
        } catch {
          // Optional
        }
      }
      return { signedIn, accountId, projectId: currentProjectId(), credits };
    };

    const handlers = { inspectState, uploadImage, generateImage, submitVideo, checkVideo, getMedia };
    const handler = handlers[command?.op];
    if (!handler) throw new Error(`Unknown Flow operation: ${command?.op || ''}`);
    return { ok: true, result: await handler() };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}
