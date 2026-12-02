/**
 * 云中漫步 · Mapillary 360 全景代理 —— 公共核心
 * ------------------------------------------------------------------
 * Vercel (api/mapillary-proxy.js) 与 Netlify (netlify/functions/mapillary-proxy.js)
 * 共用这一份实现，两个薄壳只负责把请求搬进来、把结果搬出去。
 *
 * 为什么必须有这个函数（实测，不是猜）：
 *   1. mapillary.com / graph.mapillary.com / scontent-*.fbcdn.net 在国内直连 TCP 443 全部超时，
 *      手机必须经过这里才能拿到图；
 *   2. 全景图是 Facebook CDN 的签名 URL（带 `oe=` 过期时间戳），前端直连还会被 CORS 挡；
 *   3. graph 接口的 bbox 有 0.01° 见方的硬上限，一次搜太大会 400。
 *
 * 路由（GET）：
 *   ?action=walk&lat=&lng=&radius=   → 某点附近的全景序列（按拍摄时间聚类成"一趟"）
 *   ?action=image&u=<encodeURIComponent(url)>  → 服务端抓图并原样回传字节
 *
 * Token：优先读环境变量 MAPILLARY_TOKEN；没有就用官方 demo 程序里公开的那一个。
 */

const GRAPH_BASE = 'https://graph.mapillary.com';
const UA = 'MCode-CoveWalk/1.0 (330 cloud-walk)';

// 官方 demo 程序（github.com/mapillary/api-demo）里写死的公开 token，用于自测。
const DEMO_TOKEN = 'MLY|26275324248758064|7819d63bee8179a083cdd76e20557967';

// 只允许代理这些域，避免这个函数被当成任意 URL 抓取器
const ALLOWED_IMAGE_HOSTS = [
  /(^|\.)fbcdn\.net$/i,
  /(^|\.)mapillary\.com$/i,
  /(^|\.)mapillaryusercontent\.com$/i
];

const UPSTREAM_TIMEOUT_MS = 25000;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

// 同一张全景会被反复取（转头、回退、预加载），抓到一次就留在内存里。
// 2048 档一张 ~230KB, 缓存可以多留几张。
const imageCache = new Map();
const IMAGE_CACHE_MAX = 24;
const IMAGE_CACHE_MAX_BYTES = 3 * 1024 * 1024;

const walkCache = new Map();
const WALK_CACHE_MAX = 24;
const WALK_TTL_MS = 10 * 60 * 1000;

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

function binaryResult(statusCode, contentType, buffer) {
  return {
    statusCode,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': contentType || 'image/jpeg',
      // 签名 URL 自带过期时间，浏览器可以放心缓存这一份
      'Cache-Control': 'public, max-age=3600',
      'Content-Length': String(buffer.length)
    },
    body: buffer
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

function getToken() {
  const env = process.env.MAPILLARY_TOKEN;
  return {
    token: env && String(env).trim() ? String(env).trim() : DEMO_TOKEN,
    source: env && String(env).trim() ? 'env' : 'demo'
  };
}

async function fetchJson(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || UPSTREAM_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: ctrl.signal,
      redirect: 'follow'
    });
    const text = await resp.text();
    if (!resp.ok) {
      const err = new Error(`upstream ${resp.status}: ${text.slice(0, 200)}`);
      err.status = resp.status;
      throw err;
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function haversineM(aLat, aLng, bLat, bLng) {
  const R = 6371000;
  const toRad = (d) => (Number(d) * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

// 全景图没有 sequence_id（实测该字段为空），只能按拍摄时间聚类。
// 同一次拍摄的相邻帧间隔在几秒内；换一趟车/换个人走通常断在几分钟以上。
const CLUSTER_GAP_MS = 3 * 60 * 1000;

function clusterRuns(rows) {
  const sorted = rows
    .filter((r) => r && r.captured_at && Array.isArray(r.computed_geometry?.coordinates))
    .sort((a, b) => Number(a.captured_at) - Number(b.captured_at));

  const groups = [];
  let cur = null;
  for (const r of sorted) {
    const t = Number(r.captured_at);
    if (!cur || t - cur.lastT > CLUSTER_GAP_MS) {
      cur = { lastT: t, items: [] };
      groups.push(cur);
    }
    cur.items.push(r);
    cur.lastT = t;
  }

  return groups
    .filter((g) => g.items.length >= 2)
    .map((g, idx) => {
      const stations = g.items.map((r) => ({
        id: String(r.id),
        lng: Number(r.computed_geometry.coordinates[0]),
        lat: Number(r.computed_geometry.coordinates[1]),
        heading: Number.isFinite(Number(r.compass_angle)) ? Number(r.compass_angle) : 0,
        at: Number(r.captured_at),
        thumb2048: r.thumb_2048_url || '',
        thumb1024: r.thumb_1024_url || ''
      }));

      let distanceM = 0;
      const legs = [];
      for (let i = 1; i < stations.length; i++) {
        const d = haversineM(
          stations[i - 1].lat, stations[i - 1].lng,
          stations[i].lat, stations[i].lng
        );
        legs.push(Math.round(d * 10) / 10);
        distanceM += d;
      }
      const gaps = legs.slice().sort((a, b) => a - b);
      const medianLeg = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;

      return {
        runId: idx,
        count: stations.length,
        startAt: stations[0].at,
        endAt: stations[stations.length - 1].at,
        distanceM: Math.round(distanceM),
        medianLegM: Math.round(medianLeg * 10) / 10,
        stations
      };
    })
    .sort((a, b) => b.count - a.count || a.medianLegM - b.medianLegM);
}

async function handleWalk(query) {
  const lat = Number(query.lat);
  const lng = Number(query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return jsonResult(400, { ok: false, error: 'lat/lng 必须是数字' });
  }

  // graph 的 bbox 上限是 0.01° 见方，留一点余量。
  const wantRadius = Math.min(Math.max(Number(query.radius) || 420, 80), 520);
  const degWindow = Math.min(wantRadius / 111320, 0.0045);

  const w = lng - degWindow;
  const s = lat - degWindow;
  const e = lng + degWindow;
  const n = lat + degWindow;
  const bbox = `${w.toFixed(6)},${s.toFixed(6)},${e.toFixed(6)},${n.toFixed(6)}`;

  // 缓存键加 v2: 取数口径变了 (带 is_pano 过滤), 别复用旧实例里那份"0 张全景"的结果
  const cacheKey = `v2|${bbox}|${wantRadius}`;
  const hit = walkCache.get(cacheKey);
  if (hit && Date.now() - hit.t < WALK_TTL_MS) {
    return jsonResult(200, { ...hit.v, cached: true });
  }

  const { token, source } = getToken();
  // 只取 2048 档 (2048x1024, ~230KB)。
  // ⚠️ 别加 thumb_original_url —— 实测那张是 13000x6500 / 6.5MB,
  //   手机上贴不进纹理 (MAX_TEXTURE_SIZE 边缘) 直接黑屏, 下载也慢。
  //   也不要改动 stp 参数往大改 —— CDN 会 403 (签名锁死了原档位)。
  const fields = 'id,computed_geometry,compass_angle,captured_at,is_pano,thumb_1024_url,thumb_2048_url';

  // ⚠️【2026-12-02 修】必须带 is_pano=true。
  //   不带的时候, bbox 里前 400 条会被普通行车照片占满 → 一张全景都轮不到,
  //   于是"东京站 / 京都站 / 二条城"这种明明躺着几百张全景的地方被当成"没源"。
  //   实测 (同一 bbox / limit=400): 东京站 不带=0 张 → 带=400 张;
  //                                京都站 0 → 50+;  二条城 0 → 20+。
  //
  // ⚠️ 但"带了过滤但 bbox 里凑不满 limit"时, Mapillary 直接返回 500
  //   ("Checked 15000 images without finding 400 inside the bbox that match the filters")
  //   —— 这个错【不代表没源】, 只代表"比 limit 少"。所以 limit 从大到小退一档,
  //   退到底还不行才当成这片真没全景 (神泉苑就是这样: 连 limit=20 都凑不满)。
  const LIMITS = [120, 30];
  let data = null;
  let lastErr = null;
  let sparse = false;

  for (const limit of LIMITS) {
    const url =
      `${GRAPH_BASE}/images?access_token=${encodeURIComponent(token)}` +
      `&fields=${encodeURIComponent(fields)}&bbox=${bbox}&is_pano=true&limit=${limit}`;
    try {
      const json = await fetchJson(url);
      data = Array.isArray(json?.data) ? json.data : [];
      break;
    } catch (err) {
      lastErr = err;
      // "凑不满 limit" 是稀疏, 不是故障 → 退一档再试
      if (/without finding/i.test(String(err && err.message))) { sparse = true; continue; }
      return jsonResult(502, {
        ok: false,
        error: 'Mapillary 上游请求失败',
        detail: String(err && err.message ? err.message : err)
      });
    }
  }

  if (data === null) {
    if (!sparse) {
      return jsonResult(502, {
        ok: false,
        error: 'Mapillary 上游请求失败',
        detail: String(lastErr && lastErr.message ? lastErr.message : lastErr)
      });
    }
    data = [];   // 这片确实没几张全景
  }

  const panos = data.filter((r) => r && r.is_pano === true);
  const runs = clusterRuns(panos);

  const payload = {
    ok: true,
    tokenSource: source,
    center: { lat, lng },
    bbox,
    rawCount: data.length,
    panoCount: panos.length,
    runs
  };

  walkCache.set(cacheKey, { t: Date.now(), v: payload });
  if (walkCache.size > WALK_CACHE_MAX) {
    walkCache.delete(walkCache.keys().next().value);
  }

  return jsonResult(200, payload);
}

async function handleImage(query) {
  const raw = query.u || query.url;
  if (!raw) return jsonResult(400, { ok: false, error: '缺少 u 参数' });
  if (!isAllowedImageUrl(raw)) {
    return jsonResult(403, { ok: false, error: '这个域名不在白名单里' });
  }

  const cached = imageCache.get(raw);
  if (cached && Date.now() - cached.t < 30 * 60 * 1000) {
    return binaryResult(200, cached.type, cached.buf);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const resp = await fetch(raw, {
      headers: {
        'User-Agent': UA,
        Accept: 'image/avif,image/webp,image/jpeg,image/*'
      },
      signal: ctrl.signal,
      redirect: 'follow'
    });
    if (!resp.ok) {
      return jsonResult(502, { ok: false, error: `图片上游 ${resp.status}` });
    }
    const type = resp.headers.get('content-type') || 'image/jpeg';
    const ab = await resp.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > MAX_IMAGE_BYTES) {
      return jsonResult(413, { ok: false, error: '图片太大' });
    }

    if (buf.length <= IMAGE_CACHE_MAX_BYTES) {
      imageCache.set(raw, { t: Date.now(), type, buf });
      while (imageCache.size > IMAGE_CACHE_MAX) {
        imageCache.delete(imageCache.keys().next().value);
      }
    }

    return binaryResult(200, type, buf);
  } catch (err) {
    return jsonResult(502, {
      ok: false,
      error: '图片抓取失败',
      detail: String(err && err.message ? err.message : err)
    });
  } finally {
    clearTimeout(timer);
  }
}

async function handleMapillaryProxy(event) {
  const method = String(event?.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return jsonResult(405, { ok: false, error: '只支持 GET' });
  }

  const query = event?.query && typeof event.query === 'object' ? event.query : {};
  const action = String(query.action || 'walk').toLowerCase();

  try {
    if (action === 'walk') return await handleWalk(query);
    if (action === 'image') return await handleImage(query);
    return jsonResult(400, { ok: false, error: `未知 action: ${action}` });
  } catch (err) {
    return jsonResult(500, {
      ok: false,
      error: '代理内部错误',
      detail: String(err && err.message ? err.message : err)
    });
  }
}

module.exports = {
  handleMapillaryProxy,
  DEMO_TOKEN,
  clusterRuns,
  haversineM
};
