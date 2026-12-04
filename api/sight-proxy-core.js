/**
 * 330 旅行社 · 景点图片服务 —— 公共核心
 * ------------------------------------------------------------------
 * Vercel (api/sight-proxy.js) 与 Netlify (netlify/functions/sight-proxy.js)
 * 共用这一份实现，两个薄壳只负责把请求搬进来、把结果搬出去。
 *
 * 为什么必须有这个函数（都是实测出来的，不是拍的）：
 *   1. 国内直连 upload.wikimedia.org / commons.wikimedia.org / www.wikidata.org
 *      全部超时（实测 000，15 秒无响应）→ 图片和元数据都得由服务器代取。
 *   2. Commons 的缩略图没有 Cache-Control 头，浏览器会自己启发式缓存，
 *      应用删不掉 → 走自己的代理，自己写 Cache-Control，缓存时长才归自己管。
 *   3. 喂给 AI 的那张图必须是 base64（谷歌原生分支只认 data URL，
 *      传外链会被静默丢掉）→ 由页面从同源代理取字节再转 base64。
 *
 * 路由（GET）：
 *   ?action=discover&q=京都              → 地理编码 + 周边景点发现
 *   ?action=tree&cat=Kiyomizu-dera       → 该景点的 Commons 分类树（一层子分类 + 各自分类文件数）
 *   ?action=gallery&cat=…&cmcontinue=…    → 某个分类下的图片，一批 30 张，带授权
 *   ?action=img&u=<图片地址>              → 转发图片字节（白名单域名）
 *
 * 【不建库】所有东西都是即时取的，缓存只在函数实例内存里活几十分钟，
 *           冷启动就没了。不落盘、不建永久图库。
 */

const UA = 'MCode-CoveWalk/1.0 (330 travel-agency; https://github.com/frerkn/xiaosurou)';
const WIKI_UA = 'MCode-CoveWalk/1.0 (330 travel-agency; https://github.com/frerkn/xiaosurou)';

const PHOTON = 'https://photon.komoot.io/api/';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const WDQS = 'https://query.wikidata.org/sparql';
const WD_API = 'https://www.wikidata.org/w/api.php';
const CM_API = 'https://commons.wikimedia.org/w/api.php';

// 景点类型白名单（跟上一轮实测跑通的那份一致）
const CLASSES = [
  'Q570116', 'Q33506', 'Q44539', 'Q5393308', 'Q845945', 'Q23413', 'Q839954',
  'Q4989906', 'Q22698', 'Q16970', 'Q2977', 'Q44613', 'Q160742', 'Q12518',
  'Q12280', 'Q34038', 'Q16560', 'Q1107656', 'Q9259', 'Q57821', 'Q4363262',
  'Q175582', 'Q381885', 'Q12223988', 'Q54831', 'Q483110', 'Q7362268',
  'Q867143', 'Q143912', 'Q860861', 'Q483453', 'Q8502', 'Q23397', 'Q35509',
  'Q46169', 'Q174782'
];

const TYPE_ZH = {
  Q570116: '景点', Q33506: '博物馆', Q44539: '寺庙', Q5393308: '佛寺',
  Q845945: '神社', Q23413: '城堡', Q839954: '考古遗址', Q4989906: '纪念碑',
  Q22698: '公园', Q16970: '教堂', Q2977: '主教座堂', Q44613: '修道院',
  Q160742: '修院', Q12518: '塔', Q12280: '桥', Q34038: '瀑布',
  Q16560: '宫殿', Q1107656: '花园', Q9259: '世界遗产', Q57821: '喷泉',
  Q4363262: '金字塔', Q175582: '金字塔群', Q381885: '陵墓',
  Q12223988: '狮身人面像', Q54831: '圆形剧场', Q483110: '罗马圆形剧场',
  Q7362268: '古罗马圆形剧场', Q867143: '罗马神庙', Q143912: '凯旋门',
  Q860861: '雕塑', Q483453: '喷泉', Q8502: '山峰', Q23397: '湖泊',
  Q35509: '洞穴', Q46169: '国家公园', Q174782: '广场'
};

// 「明显不是景点」的那些（车站/酒店/学校…）——上一轮实测用的同一份
const BAD = /railway station|metro station|bus station|hotel|hostel|hospital|school|university|institute|academy|company|bank|restaurant|\bbar\b|cafe|coffee|cinema|airport|dormitory|office building|apartment|residential|neighbourhood|neighborhood|subdistrict|district of|street in|road in|bridge in|former municipality/i;

// P373 里那种分类名看着不靠谱的（画作/模型/平面图…留给孩子看，先不挡）
// 这里只挡「根本不是照片」的情况由前端/类型判断处理

// 图片转发白名单 —— 只允许这几个域名，别让这个函数变成开放代理
const ALLOWED_IMAGE_HOSTS = [
  /^upload\.wikimedia\.org$/i,
  /^thumb\.wikimedia\.org$/i,
  /^api\.europeana\.eu$/i,
  /^live\.staticflickr\.com$/i,
  /^farm[0-9]*\.staticflickr\.com$/i
];

const IMG_TIMEOUT_MS = 20000;
const IMG_MAX_BYTES = 8 * 1024 * 1024;
const API_TIMEOUT_MS = 20000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

/**
 * Commons 的 extmetadata 里 Artist / ImageDescription 是【HTML 片段】:
 *   '<a href="//commons.wikimedia.org/wiki/User:X" title="User:X">X</a>'
 * 直接塞进前端就是一堆标签, 前端还得再解一遍 —— 在这儿一次剥干净。
 */
function stripHtml(v) {
  return String(v == null ? '' : v)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 缩略图宽度推导 —— 这里踩过两个坑 (2026-12-04 实测)。
 *
 * 坑一: Wikimedia 只认「标准桶」那几种宽度: 120 / 250 / 500 / 1280 / 1920 (部分文件还有 960)。
 *   随手推一个 320px 过去 → 【HTTP 400】, 图片根本不存在。
 *   实测: 320px / 400px / 640px / 800px / 1024px 全部 400, 只有 120/250/500/1280/1920 能取。
 *
 * 坑二: 宽度标记不一定前面是 "/" —— 多页文件 (.djvu) 的 URL 长这样:
 *   .../L%27Anfiteatro...djvu/page1-1280px-L%27Anfiteatro...djvu.jpg
 *   宽度标记前面是 "-"(page1-), 不是 "/" → 只认 "/NNNpx-" 的写法会漏掉这一整类。
 *
 * 所以: 取【最后一节里紧挨文件名的那个宽度标记】, 按它的实际值判断要不要换,
 *       换成 250 (标准桶里最小的够看的一档, 一张 20~40KB, 手机列表不卡)。
 *       现在这个桶本来就比 250 小 → 原样返回 (别去要一个不存在的更大缩略图)。
 */
function smallerThumb(url, toWidth) {
  const raw = String(url || '');
  const qi = raw.indexOf('?');
  const p = qi >= 0 ? raw.slice(0, qi) : raw;
  const q = qi >= 0 ? raw.slice(qi) : '';
  // 宽度标记 = 路径最后一节里、紧挨文件名的那个 "NNNpx-" (前面可能是 "/" 也可能是 "-")
  const m = p.match(/(^|\/|-)(\d+)px-(?=[^/]*$)/);
  if (!m) return raw;
  const cur = Number(m[2]);
  if (!cur || cur <= toWidth) return raw;
  const start = m.index + m[1].length;   // 数字开始的位置 (m[1] = 前面的 "/" 或 "-")
  return p.slice(0, start) + toWidth + 'px-' + p.slice(start + m[2].length) + q;
}

function jsonResult(statusCode, payload, extraHeaders) {
  return {
    statusCode,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(extraHeaders || {}) },
    body: JSON.stringify(payload)
  };
}

// ---------------------------------------------------------------- 限速
// Wikimedia 的规矩：Action API 未认证并发 1、<5 次/秒；媒体接口并发 ≤2。
// 这里做成两条队列：API 慢一点（1.1 秒一次），媒体快一点（250ms 一次、最多 2 个并行）。

const queues = { api: [], media: [] };
const state = { apiLast: 0, mediaActive: 0 };
const API_GAP_MS = 1100;
const MEDIA_GAP_MS = 250;
const MEDIA_MAX_CONCURRENT = 2;

function enqueue(kind, fn) {
  return new Promise((resolve, reject) => {
    queues[kind].push({ fn, resolve, reject });
    drain(kind);
  });
}

function drain(kind) {
  if (kind === 'api') {
    if (state.apiBusy) return;
    const job = queues.api.shift();
    if (!job) return;
    state.apiBusy = true;
    const wait = Math.max(0, API_GAP_MS - (Date.now() - state.apiLast));
    setTimeout(async () => {
      state.apiLast = Date.now();
      try { job.resolve(await job.fn()); }
      catch (e) { job.reject(e); }
      finally { state.apiBusy = false; drain('api'); }
    }, wait);
    return;
  }
  if (state.mediaActive >= MEDIA_MAX_CONCURRENT) return;
  const job = queues.media.shift();
  if (!job) return;
  state.mediaActive++;
  const wait = Math.max(0, MEDIA_GAP_MS - (Date.now() - state.apiLast));
  setTimeout(async () => {
    try { job.resolve(await job.fn()); }
    catch (e) { job.reject(e); }
    finally { state.mediaActive--; drain('media'); }
  }, wait);
}

// ---------------------------------------------------------------- 取数

async function fetchWithRetry(url, opts, tries) {
  const n = typeof tries === 'number' ? tries : 3;
  let lastErr = null;
  for (let i = 0; i < n; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeout || API_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        headers: Object.assign({ 'User-Agent': UA, Accept: 'application/json' }, opts.headers || {}),
        signal: ctrl.signal
      });
      if (res.status === 429 || res.status === 503) {
        const ra = Number(res.headers.get('retry-after') || 0);
        const wait = ra > 0 ? ra * 1000 : 3000 * (i + 1);
        lastErr = new Error('HTTP ' + res.status);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error('HTTP ' + res.status + ' ' + String(t).slice(0, 160));
      }
      return res;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('fetch failed');
}

async function getJson(url, opts) {
  const res = await fetchWithRetry(url, opts || {});
  const text = await res.text();
  try { return JSON.parse(text); }
  catch (e) { throw new Error('返回不是 JSON: ' + text.slice(0, 120)); }
}

const apiGet = (url) => enqueue('api', () => getJson(url, { timeout: API_TIMEOUT_MS }));

// ---------------------------------------------------------------- 缓存（只活在本实例内存里）

const cache = new Map();
const CACHE_TTL = {
  discover: 6 * 60 * 60 * 1000,   // 6 小时
  tree: 24 * 60 * 60 * 1000,      // 1 天
  gallery: 24 * 60 * 60 * 1000,
  img: 60 * 60 * 1000              // 图片 1 小时
};
const CACHE_MAX = 60;

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.ttl || 60000)) return hit.value;
  if (hit) cache.delete(key);
  return null;
}
function cacheSet(key, value, ttl) {
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), value, ttl: ttl || 60000 });
}

// ---------------------------------------------------------------- 地理编码

async function geocode(q) {
  // Photon 免 key、对城市名好用；查不到再退 Nominatim
  try {
    const p = await apiGet(PHOTON + '?q=' + encodeURIComponent(q) + '&limit=6&lang=en');
    const feats = (p && p.features) || [];
    const hits = feats.map((f) => ({
      lat: f.geometry.coordinates[1],
      lon: f.geometry.coordinates[0],
      display_name: [f.properties.name, f.properties.city, f.properties.state, f.properties.country]
        .filter(Boolean).join(' · '),
      country: f.properties.country || '',
      source: 'photon'
    })).filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon));
    if (hits.length) return hits;
  } catch (e) { /* 退下一家 */ }

  try {
    const u = NOMINATIM + '?format=json&limit=6&addressdetails=1&accept-language=zh,en&q=' + encodeURIComponent(q);
    const res = await fetchWithRetry(u, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      timeout: API_TIMEOUT_MS
    });
    const arr = JSON.parse(await res.text());
    const hits = (arr || []).map((x) => ({
      lat: Number(x.lat),
      lon: Number(x.lon),
      display_name: x.display_name || q,
      country: (x.address && x.address.country) || '',
      source: 'nominatim'
    })).filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon));
    if (hits.length) return hits;
  } catch (e) { /* 没有 */ }

  return [];
}

// ---------------------------------------------------------------- 动态发现

function sparql(lat, lon, radius) {
  return `SELECT ?item ?coord ?links ?type WHERE {
  SERVICE wikibase:around {
    ?item wdt:P625 ?coord .
    bd:serviceParam wikibase:center "Point(${lon} ${lat})"^^geo:wktLiteral .
    bd:serviceParam wikibase:radius "${radius}" .
  }
  ?item wdt:P31 ?type .
  VALUES ?type { ${CLASSES.map((c) => 'wd:' + c).join(' ')} }
  ?item wikibase:sitelinks ?links .
}
LIMIT 800`;
}

function parseCoord(v) {
  const m = v && String(v).match(/Point\(([-\d.]+) ([-\d.]+)\)/);
  return m ? { lon: Number(m[1]), lat: Number(m[2]) } : null;
}

async function discover(q) {
  const hits = await geocode(q);
  if (!hits.length) return { ok: false, error: 'geocode-failed', q: q };

  const hit = hits[0];
  // 半径：城市给 20km，小地方（用户点名某个景点）给 30km
  const radius = 20;

  let rows = [];
  try {
    const url = WDQS + '?format=json&query=' + encodeURIComponent(sparql(hit.lat, hit.lon, radius));
    const j = await apiGet(url);
    rows = (j.results && j.results.bindings) || [];
  } catch (e) {
    return { ok: false, error: 'sparql-failed', message: String(e && e.message || e), q: q };
  }

  const byId = new Map();
  for (const b of rows) {
    const id = String(b.item.value).split('/').pop();
    const coord = parseCoord(b.coord.value);
    const links = Number(b.links.value) || 0;
    const type = String(b.type.value).split('/').pop();
    if (!byId.has(id)) byId.set(id, { id, coord, links, type });
    else byId.get(id).links = Math.max(byId.get(id).links, links);
  }
  const ranked = [...byId.values()].sort((a, b) => b.links - a.links).slice(0, 40);

  // 批量补标签 / 简介 / P18 / P373
  const entities = {};
  for (let i = 0; i < ranked.length; i += 40) {
    const chunk = ranked.slice(i, i + 40).map((x) => x.id);
    try {
      const e = await apiGet(WD_API + '?action=wbgetentities&ids=' + chunk.join('|')
        + '&props=labels|descriptions|claims&languages=en|zh&format=json');
      Object.assign(entities, e.entities || {});
    } catch (err) { /* 少了就少了 */ }
  }

  const items = ranked.map((x, idx) => {
    const ent = entities[x.id] || {};
    const lab = ent.labels && (ent.labels.zh || ent.labels.en);
    const label = (lab && lab.value) || x.id;
    const dsc = ent.descriptions && (ent.descriptions.zh || ent.descriptions.en);
    const desc = (dsc && dsc.value) || '';
    const claim = (p) => {
      const c = ent.claims && ent.claims[p];
      return c && c[0] && c[0].mainsnak && c[0].mainsnak.datavalue && c[0].mainsnak.datavalue.value;
    };
    const p31 = ((ent.claims && ent.claims.P31) || [])
      .map((c) => c.mainsnak.datavalue && c.mainsnak.datavalue.value.id).filter(Boolean);
    const typeId = p31.find((t) => TYPE_ZH[t]) || x.type;
    return {
      rank: idx + 1,
      id: x.id,
      label: label,
      desc: desc,
      type: TYPE_ZH[typeId] || '景点',
      links: x.links,
      lat: x.coord && x.coord.lat,
      lon: x.coord && x.coord.lon,
      image: claim('P18') || '',
      commons: claim('P373') || ''
    };
  }).filter((x) => x.label && x.label !== x.id && !BAD.test(x.label + ' ' + x.desc));

  // 批量查 Commons：P18 的缩略图 + 授权 + 所在分类
  const withImage = items.filter((x) => x.image);
  const fileMeta = {};
  for (let i = 0; i < withImage.length; i += 40) {
    const chunk = withImage.slice(i, i + 40);
    const titles = chunk.map((x) => 'File:' + x.image).join('|');
    try {
      const j = await apiGet(CM_API + '?action=query&format=json&formatversion=2&titles='
        + encodeURIComponent(titles)
        + '&prop=imageinfo&iiprop=url|size|extmetadata|categories|mime&iiurlwidth=1280');
      ((j.query && j.query.pages) || []).forEach((p) => {
        if (p && p.title) fileMeta[p.title] = (p.imageinfo && p.imageinfo[0]) || null;
      });
    } catch (e) { /* 查不到就不给封面 */ }
  }

  const out = items.slice(0, 24).map((x) => {
    const ii = fileMeta['File:' + x.image] || null;
    const meta = (ii && ii.extmetadata) || {};
    // P373 没有的话，退到 P18 那张文件所在的分类（Commons 的分类树就是这么长出来的）
    let cat = x.commons;
    if (!cat && ii && Array.isArray(ii.categories)) {
      const cand = ii.categories
        .map((c) => String(c.title || '').replace(/^Category:/, ''))
        .filter((c) => c && !/^(CC-|Files |Photographs by |Media |Category:|All |Quality |Featured |PD-|Self-|Uploaded|Own work)/i.test(c));
      if (cand.length) cat = cand[0];
    }
    return {
      rank: x.rank,
      id: x.id,
      label: x.label,
      desc: x.desc,
      type: x.type,
      links: x.links,
      lat: x.lat,
      lon: x.lon,
      cat: cat || '',
      cover: ii ? {
        thumb: ii.thumburl || ii.url || '',
        small: smallerThumb(ii.thumburl || ii.url || '', 250),
        full: ii.url || '',
        page: ii.descriptionurl || '',
        license: stripHtml((meta.LicenseShortName && meta.LicenseShortName.value) || ''),
        licenseUrl: stripHtml((meta.LicenseUrl && meta.LicenseUrl.value) || ''),
        author: stripHtml((meta.Artist && meta.Artist.value) || ''),
        desc: stripHtml((meta.ImageDescription && meta.ImageDescription.value) || ''),
        w: ii.width || 0,
        h: ii.height || 0
      } : null
    };
  });

  return {
    ok: true,
    q: q,
    place: {
      name: String(hit.display_name || q).split(' · ')[0] || q,
      display: hit.display_name || q,
      country: hit.country || '',
      lat: hit.lat,
      lon: hit.lon
    },
    radiusKm: radius,
    count: out.length,
    pois: out
  };
}

// ---------------------------------------------------------------- 分类树

async function tree(cat) {
  const title = 'Category:' + cat;
  // 一次请求拿：入口分类的文件数 + 它的子分类
  const j = await apiGet(CM_API + '?action=query&format=json&formatversion=2'
    + '&prop=categoryinfo&titles=' + encodeURIComponent(title)
    + '&list=categorymembers&cmtitle=' + encodeURIComponent(title) + '&cmtype=subcat&cmlimit=200');

  const pages = (j.query && j.query.pages) || [];
  const self = pages[0] || {};
  const info = self.categoryinfo || {};
  const subs = (j.query && j.query.categorymembers) || [];

  // 各子分类的文件数（categoryinfo 一次能查 50 个标题，批量查）
  const subNames = subs.map((s) => String(s.title || '').replace(/^Category:/, '')).filter(Boolean);
  const counts = {};
  for (let i = 0; i < subNames.length; i += 40) {
    const chunk = subNames.slice(i, i + 40);
    try {
      const cj = await apiGet(CM_API + '?action=query&format=json&formatversion=2&prop=categoryinfo&titles='
        + encodeURIComponent(chunk.map((n) => 'Category:' + n).join('|')));
      ((cj.query && cj.query.pages) || []).forEach((p) => {
        if (p && p.title) counts[String(p.title).replace(/^Category:/, '')] = (p.categoryinfo && p.categoryinfo.files) || 0;
      });
    } catch (e) { /* 查不到就当 0 */ }
  }

  return {
    ok: true,
    cat: cat,
    self: { cat: cat, files: info.files || 0, pages: info.pages || 0 },
    subs: subNames.map((n) => ({ cat: n, files: counts[n] || 0 })).sort((a, b) => b.files - a.files)
  };
}

// ---------------------------------------------------------------- 取图

function extVal(meta, key) {
  const m = meta && meta[key];
  return (m && m.value) || '';
}

async function gallery(cat, cmcontinue, limit) {
  const n = Math.max(1, Math.min(60, Number(limit) || 30));
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    generator: 'categorymembers',
    gcmtitle: 'Category:' + cat,
    gcmtype: 'file',
    gcmlimit: String(n),
    prop: 'imageinfo',
    iiprop: 'url|size|extmetadata|mime',
    // 主图取 1280px：点开放大、以及喂给 AI 的都是它。
    // 列表里的小图由它推（见 small 字段），这样一次 API 请求就能同时给两种尺寸。
    iiurlwidth: '1280'
  });
  if (cmcontinue) params.set('gcmcontinue', cmcontinue);

  const j = await apiGet(CM_API + '?' + params.toString());
  const pages = (j.query && j.query.pages) || [];
  const items = [];
  for (const p of pages) {
    const ii = (p && p.imageinfo && p.imageinfo[0]) || null;
    if (!ii) continue;
    const mime = String(ii.mime || '');
    // 只挡「根本不是图片」的：Commons 里会混进 .pdf / .ogv / .ogg
    if (!/^image\//i.test(mime)) continue;
    const meta = ii.extmetadata || {};
    const big = ii.thumburl || ii.url || '';
    // 列表小图：Commons 的缩略图路径是 /<宽度>px-<文件名>，换宽度即可。
    // 原图比 320 还小的时候没有 /NNNpx-，那就直接用大图（图本来就小）。
    const small = smallerThumb(big, 250);
    items.push({
      title: String(p.title || '').replace(/^File:/, ''),
      page: ii.descriptionurl || '',
      thumb: big,
      small: small === big ? big : small,
      full: ii.url || '',
      license: stripHtml(extVal(meta, 'LicenseShortName')),
      licenseUrl: stripHtml(extVal(meta, 'LicenseUrl')),
      author: stripHtml(extVal(meta, 'Artist')),
      desc: stripHtml(extVal(meta, 'ImageDescription')),
      date: stripHtml(extVal(meta, 'DateTimeOriginal')),
      w: ii.width || 0,
      h: ii.height || 0,
      bytes: ii.size || 0,
      mime: mime
    });
  }
  return {
    ok: true,
    cat: cat,
    items: items,
    continue: (j.continue && j.continue.gcmcontinue) || ''
  };
}

// ---------------------------------------------------------------- 图片转发

function isAllowedImageUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return ALLOWED_IMAGE_HOSTS.some((re) => re.test(u.hostname));
  } catch (e) { return false; }
}

async function proxyImage(rawUrl) {
  if (!isAllowedImageUrl(rawUrl)) {
    return { statusCode: 400, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: 'host-not-allowed' }) };
  }
  const key = 'img:' + rawUrl;
  const hit = cacheGet(key);
  if (hit) {
    return {
      statusCode: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': hit.mime,
        'Content-Length': String(hit.bytes),
        // 缓存时长归我们自己定 —— Commons 缩略图不给 Cache-Control，
        // 走浏览器自己的话就是「删不掉」。
        'Cache-Control': 'private, max-age=3600'
      },
      body: hit.buf
    };
  }

  let res;
  try {
    res = await enqueue('media', () => fetchWithRetry(rawUrl, {
      headers: { 'User-Agent': WIKI_UA, Accept: 'image/*' },
      timeout: IMG_TIMEOUT_MS
    }));
  } catch (e) {
    return { statusCode: 502, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: 'upstream-failed', message: String((e && e.message) || e).slice(0, 160) }) };
  }

  const type = (res.headers.get('content-type') || '').split(';')[0] || 'image/jpeg';
  if (!/^image\//i.test(type)) {
    return { statusCode: 415, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: 'not-image', type: type }) };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > IMG_MAX_BYTES) {
    return { statusCode: 502, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: 'bad-size', bytes: buf.length }) };
  }
  cacheSet(key, { mime: type, bytes: buf.length, buf: buf }, CACHE_TTL.img);
  return {
    statusCode: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': type,
      'Content-Length': String(buf.length),
      'Cache-Control': 'private, max-age=3600'
    },
    body: buf
  };
}

// ---------------------------------------------------------------- 入口

/**
 * @param {{ method?: string, query?: Record<string, any> }} input
 * @returns {Promise<{ statusCode: number, headers: Record<string,string>, body: any }>}
 */
async function handleSightProxy(input) {
  const method = String((input && input.method) || 'GET').toUpperCase();
  const q = (input && input.query) || {};

  if (method === 'OPTIONS') {
    return { statusCode: 204, headers: { ...CORS_HEADERS }, body: '' };
  }
  if (method !== 'GET' && method !== 'POST') {
    return jsonResult(405, { ok: false, error: 'method-not-allowed' });
  }

  const action = String(q.action || 'discover');

  try {
    if (action === 'img') {
      const u = String(q.u || '');
      if (!u) return jsonResult(400, { ok: false, error: 'missing-u' });
      return await proxyImage(u);
    }

    if (action === 'discover') {
      const query = String(q.q || '').trim();
      if (!query) return jsonResult(400, { ok: false, error: 'missing-q' });
      const key = 'disc:' + query;
      const hit = cacheGet(key);
      if (hit) return jsonResult(200, hit);
      const data = await discover(query);
      if (data && data.ok) cacheSet(key, data, CACHE_TTL.discover);
      return jsonResult(data && data.ok ? 200 : 502, data);
    }

    if (action === 'tree') {
      const cat = String(q.cat || '').trim().replace(/^Category:/, '');
      if (!cat) return jsonResult(400, { ok: false, error: 'missing-cat' });
      const key = 'tree:' + cat;
      const hit = cacheGet(key);
      if (hit) return jsonResult(200, hit);
      const data = await tree(cat);
      cacheSet(key, data, CACHE_TTL.tree);
      return jsonResult(200, data);
    }

    if (action === 'gallery') {
      const cat = String(q.cat || '').trim().replace(/^Category:/, '');
      if (!cat) return jsonResult(400, { ok: false, error: 'missing-cat' });
      const cmcontinue = String(q.cmcontinue || '');
      const limit = Number(q.limit) || 30;
      const key = 'gal:' + cat + ':' + cmcontinue + ':' + limit;
      const hit = cacheGet(key);
      if (hit) return jsonResult(200, hit);
      const data = await gallery(cat, cmcontinue, limit);
      cacheSet(key, data, CACHE_TTL.gallery);
      return jsonResult(200, data);
    }

    return jsonResult(400, { ok: false, error: 'unknown-action', action });
  } catch (error) {
    return jsonResult(500, {
      ok: false,
      error: 'sight-proxy-error',
      message: String((error && error.message) || error).slice(0, 200)
    });
  }
}

module.exports = { handleSightProxy };
