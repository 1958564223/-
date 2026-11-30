/**
 * 云中漫步 · KartaView 街景代理 —— 公共核心
 * ------------------------------------------------------------------
 * Vercel (api/kartaview-proxy.js) 与 Netlify (netlify/functions/kartaview-proxy.js)
 * 共用这一份实现，两个薄壳只负责把请求搬进来、把结果搬出去。
 *
 * 为什么必须有这个函数：
 *   1. api.kartaview.org 完全不返回 CORS 头，浏览器前端无法直连；
 *   2. cdn.kartaview.org 的图片同样没有 CORS，而 Gemini 分支只收 data URL，
 *      所以图片必须由服务端抓回来转成 base64；
 *   3. KartaView 的图片 CDN 约有 1/3 概率返回 500（azure download error，
 *      源存储不可达），所以这里按候选顺序逐级降级重试。
 *
 * 路由（GET）：
 *   ?action=geocode&q=巴黎            → Nominatim 地理编码
 *   ?action=photos&lat=&lng=&radius=  → 某点附近的街景照片
 *   ?action=sequence&id=               → 某条拍摄序列的全部帧
 *   ?action=image&candidates=[...]     → 按顺序试抓图片，返回 base64 data URL
 */

const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org/search';
const KARTAVIEW_BASE = 'https://api.kartaview.org';
const UA = 'MCode-CoveWalk/1.0 (330 cloud-walk)';

// 只允许代理这两个域，避免这个函数被当成任意 URL 抓取器
const ALLOWED_IMAGE_HOSTS = [
  /^cdn\.kartaview\.org$/i,
  /^storage\d*\.openstreetcam\.org$/i
];

const IMAGE_TIMEOUT_MS = 20000;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20000;

const geocodeCache = new Map();
const GEOCODE_TTL_MS = 10 * 60 * 1000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function jsonResult(statusCode, payload) {
  return {
    statusCode,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    },
    body: JSON.stringify(payload)
  };
}

function isAllowedImageUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return ALLOWED_IMAGE_HOSTS.some((re) => re.test(u.hostname));
  } catch (e) {
    return false;
  }
}

async function fetchUpstreamJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: ctrl.signal
    });
    const text = await resp.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      parsed = null;
    }
    return { status: resp.status, ok: resp.ok, parsed, text };
  } finally {
    clearTimeout(timer);
  }
}

/** 按候选顺序抓图，返回第一个成功的结果 */
async function fetchFirstImage(candidates) {
  const attempts = [];
  for (const raw of candidates) {
    if (!raw) continue;
    if (!isAllowedImageUrl(raw)) {
      attempts.push({ url: String(raw).slice(0, 120), error: 'host-not-allowed' });
      continue;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), IMAGE_TIMEOUT_MS);
    try {
      const resp = await fetch(raw, {
        headers: { 'User-Agent': UA, Accept: 'image/*' },
        signal: ctrl.signal
      });
      if (!resp.ok) {
        attempts.push({ url: String(raw).slice(0, 120), error: `http-${resp.status}` });
        continue;
      }
      const type = (resp.headers.get('content-type') || '').toLowerCase();
      if (!type.startsWith('image/')) {
        attempts.push({ url: String(raw).slice(0, 120), error: `not-image(${type})` });
        continue;
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      if (!buf.length || buf.length > MAX_IMAGE_BYTES) {
        attempts.push({ url: String(raw).slice(0, 120), error: `bad-size(${buf.length})` });
        continue;
      }
      const mime = type.split(';')[0] || 'image/jpeg';
      return {
        ok: true,
        mime,
        bytes: buf.length,
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        attempts
      };
    } catch (e) {
      attempts.push({
        url: String(raw).slice(0, 120),
        error: e && e.name === 'AbortError'
          ? 'timeout'
          : String((e && e.message) || e).slice(0, 80)
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: 'all-candidates-failed', attempts };
}

function parseCandidates(raw) {
  if (!raw) return [];
  const trimmed = String(raw).trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
    } catch (e) {
      return [];
    }
  }
  return trimmed.split('|').map((s) => s.trim()).filter(Boolean);
}

/**
 * @param {{ method?: string, query?: Record<string, any> }} input
 * @returns {Promise<{ statusCode: number, headers: Record<string,string>, body: string }>}
 */
async function handleKartaviewProxy(input) {
  const method = String((input && input.method) || 'GET').toUpperCase();
  const q = (input && input.query) || {};

  if (method === 'OPTIONS') {
    return { statusCode: 204, headers: { ...CORS_HEADERS }, body: '' };
  }
  if (method !== 'GET' && method !== 'POST') {
    return jsonResult(405, { ok: false, error: 'method-not-allowed' });
  }

  const action = String(q.action || 'photos');

  try {
    // ---------- 地理编码 ----------
    if (action === 'geocode') {
      const text = String(q.q || '').trim();
      if (!text) return jsonResult(400, { ok: false, error: 'missing-q' });

      const cached = geocodeCache.get(text);
      if (cached && Date.now() - cached.at < GEOCODE_TTL_MS) {
        return jsonResult(200, { ok: true, cached: true, results: cached.results });
      }

      const url =
        `${NOMINATIM_BASE}?format=json&limit=1&addressdetails=1&accept-language=zh,en&q=` +
        encodeURIComponent(text);
      const r = await fetchUpstreamJson(url);
      if (!r.ok) {
        return jsonResult(502, { ok: false, error: 'geocode-upstream-failed', status: r.status });
      }
      const results = Array.isArray(r.parsed) ? r.parsed : [];
      geocodeCache.set(text, { at: Date.now(), results });
      return jsonResult(200, { ok: true, results });
    }

    // ---------- 附近照片 ----------
    if (action === 'photos') {
      const lat = Number(q.lat);
      const lng = Number(q.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return jsonResult(400, { ok: false, error: 'missing-coord' });
      }
      // KartaView 实测 radius 上限约 200 米，超过会返回空
      const radius = Math.max(1, Math.min(200, Number(q.radius) || 200));
      const url = `${KARTAVIEW_BASE}/2.0/photo/?lat=${lat}&lng=${lng}&radius=${radius}`;
      const r = await fetchUpstreamJson(url);
      if (!r.ok) {
        return jsonResult(502, { ok: false, error: 'photos-upstream-failed', status: r.status });
      }
      const data = (r.parsed && r.parsed.result && r.parsed.result.data) || [];
      return jsonResult(200, { ok: true, count: data.length, data });
    }

    // ---------- 拍摄序列 ----------
    if (action === 'sequence') {
      const id = String(q.id || '').trim();
      if (!id) return jsonResult(400, { ok: false, error: 'missing-id' });
      const url = `${KARTAVIEW_BASE}/2.0/photo/?sequenceId=${encodeURIComponent(id)}`;
      const r = await fetchUpstreamJson(url);
      if (!r.ok) {
        return jsonResult(502, { ok: false, error: 'sequence-upstream-failed', status: r.status });
      }
      const data = (r.parsed && r.parsed.result && r.parsed.result.data) || [];
      return jsonResult(200, { ok: true, count: data.length, data });
    }

    // ---------- 抓图转 base64 ----------
    if (action === 'image') {
      let candidates = parseCandidates(q.candidates);
      if (!candidates.length && q.url) candidates = [String(q.url)];
      if (!candidates.length) {
        return jsonResult(400, { ok: false, error: 'missing-candidates' });
      }
      const result = await fetchFirstImage(candidates);
      if (!result.ok) {
        return jsonResult(502, { ok: false, error: result.error, attempts: result.attempts });
      }
      return jsonResult(200, {
        ok: true,
        mime: result.mime,
        bytes: result.bytes,
        dataUrl: result.dataUrl,
        attempts: result.attempts
      });
    }

    return jsonResult(400, { ok: false, error: 'unknown-action', action });
  } catch (error) {
    return jsonResult(500, {
      ok: false,
      error: 'proxy-error',
      message: error && error.message ? String(error.message) : 'unknown'
    });
  }
}

module.exports = { handleKartaviewProxy };
