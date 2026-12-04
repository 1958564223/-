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
const WIKI_API = 'https://zh.wikipedia.org/w/api.php';
const WIKI_API_EN = 'https://en.wikipedia.org/w/api.php';

// 【地点锚点】当不了"景点锚点"的类型 —— 城市 / 国家 / 大洲级 (2026-12-05)。
// ⚠️ Q 编号都是实测核对过的, 别凭印象加:
//   实测 Q3624078=主權國家/sovereign state、Q6256=国家/country、Q515=城市/city、
//        Q486972=人類聚居地/human settlement、Q174844=巨型都市、Q250811=副省级市、
//        Q748149=地级市、Q1065118=市辖区、Q1289426=县、Q3024240=历史上的国家、
//        Q35657=美国州份、Q1549591=大城市
const ANCHOR_BLOCK_TYPES = [
  'Q3624078', 'Q6256', 'Q515', 'Q486972', 'Q174844', 'Q250811',
  'Q748149', 'Q1549591', 'Q1065118', 'Q1289426', 'Q3024240', 'Q35657'
];

// 景点类型白名单 —— 只用来【排序加权】和【显示类型名】, 不再用来过滤 (2026-12-04)。
// 排除与否看 NON_SIGHT_TYPES (黑名单) + 有没有 Commons 分类。
// ⚠️ Q 编号是实测核对过的, 别凭印象加：Q1445=泰米尔纳德邦、Q532=村, 都不是景点。
const CLASSES = [
  'Q570116', 'Q33506', 'Q44539', 'Q5393308', 'Q845945', 'Q23413', 'Q839954',
  'Q4989906', 'Q22698', 'Q16970', 'Q2977', 'Q44613', 'Q160742', 'Q12518',
  'Q12280', 'Q34038', 'Q16560', 'Q1107656', 'Q9259', 'Q57821', 'Q4363262',
  'Q175582', 'Q381885', 'Q12223988', 'Q54831', 'Q483110', 'Q7362268',
  'Q867143', 'Q143912', 'Q860861', 'Q483453', 'Q8502', 'Q23397', 'Q35509',
  'Q46169', 'Q174782', 'Q811979', 'Q24398318', 'Q8072', 'Q179700',
  // 2026-12-04 补 (都是实测查出来漏掉的景点类型):
  'Q162875',    // 陵墓   —— 秦始皇陵 / 兵马俑
  'Q199451',    // 塔     —— 大雁塔 / 小雁塔
  'Q32815',     // 清真寺 —— 西安大清真寺
  'Q9306132',   // 城墙   —— 西安城墙
  'Q178743',    // 碑     —— 西安碑林
  'Q10300916',  // 文物保护单位 —— 中国文物普遍用这个
];

// 明确【不是景点】的类型 —— 限类型后混进来的: 城市本身、朝代、地铁、机场、行政区、历史事件。
// 规则: 一个条目的【所有】类型都在这个黑名单里才排除 —— 这样「半坡遗址」(城市+考古遗址)还能留下。
const NON_SIGHT_TYPES = [
  'Q174844',    // 巨型都市
  'Q250811',    // 副省级市
  'Q748149',    // 地级市
  'Q1549591',   // 大城市
  'Q515',       // 城市
  'Q486972',    // 人类聚居地
  'Q1065118',   // 市辖区
  'Q1070990',   // 县级市
  'Q1289426',   // 县
  'Q3024240',   // 历史上的国家
  'Q11514315',  // 历史时代
  'Q50068795',  // 历史上的中华国家
  'Q511866',    // 哗变
  'Q12890393',  // 大事件
  'Q5503',      // 地铁
  'Q644371',    // 国际机场
  'Q1248784',   // 机场
  'Q55488',     // 火车站
  'Q928830',    // 汽车站
  'Q16917',     // 公交站
  'Q16898314'   // 地铁站
];

const TYPE_ZH = {
  Q570116: '景点', Q33506: '博物馆', Q44539: '寺庙', Q5393308: '佛寺',
  Q845945: '神社', Q23413: '城堡', Q839954: '考古遗址', Q4989906: '纪念建筑',
  Q22698: '公园', Q16970: '教堂', Q2977: '主教座堂', Q44613: '僧院',
  Q160742: '隐修院', Q12518: '塔', Q12280: '桥', Q34038: '瀑布',
  Q16560: '宫殿', Q1107656: '园林', Q9259: '世界遗产', Q57821: '防御工事',
  Q4363262: '金字塔', Q175582: '金字塔群', Q381885: '陵墓',
  Q12223988: '狮身人面像', Q54831: '圆形剧场', Q483110: '体育场',
  Q7362268: '古罗马圆形剧场', Q867143: '罗马神庙', Q143912: '凯旋门',
  Q860861: '雕塑', Q483453: '喷泉', Q8502: '山', Q23397: '湖泊',
  Q35509: '洞穴', Q46169: '国家公园', Q174782: '广场',
  Q811979: '建筑', Q24398318: '宗教建筑', Q8072: '火山', Q179700: '塑像',
  Q162875: '陵墓', Q199451: '塔', Q32815: '清真寺', Q9306132: '城墙',
  Q178743: '碑', Q10300916: '文物'
};

// 「明显不是景点」的那些（车站/酒店/学校…）——上一轮实测用的同一份
// 2026-12-04 补充: 限类型之后混进来的「历史文章 / 朝代 / 行政区 / 事故」这类
// (实测例子: "History of Xi'an"、"Han Dynasty"、"Weiyang District"、"Xi'an Incident")
const BAD = /railway station|metro station|bus station|hotel|hostel|hospital|school|university|institute|academy|company|bank|restaurant|\bbar\b|cafe|coffee|cinema|airport|dormitory|office building|apartment|residential|neighbourhood|neighborhood|subdistrict|district of|street in|road in|bridge in|former municipality|history of|dynasty|empire|republic of|kingdom of|incident|mutiny|metro|district|county|prefecture|province|township|silk road|station|post office|gakuin|theater|theatre|food street|residence of/i;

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
// 三条队列 (2026-12-04 为了把 discover 从 22 秒压到 15 秒):
//   api   —— wikidata.org 的 Action API (wbgetentities / SPARQL)
//   media —— commons.wikimedia.org 的 imageinfo (取封面缩略图 + 授权)
//   img   —— 缩略图 CDN (thumb.wikimedia.org) 的图片字节转发
// api / media / img 打的是【三个不同域名】, 所以可以同时跑, 不用排队互等。
// ⚠️ img 必须自己一条队列: 它一次要转发一整屏 (30+ 张) 图, 跟 Commons 的
//    metadata 查询挤一条队列的话, 图集会拖到十几秒才出 (实测 pending:30)。

const queues = { api: [], media: [], img: [], wiki: [] };
const state = { apiLast: 0, mediaLast: 0, imgLast: 0, wikiLast: 0, mediaActive: 0, imgActive: 0, apiActive: 0, wikiActive: 0 };
const API_GAP_MS = 600;
// API 队列并发 2: Wikimedia 的上限是「未认证 <5 次/秒」, 两个 600ms 的槽位
// 合起来约 3.3 次/秒, 在线内。串行 4 批要 10 秒, 并发 2 一半就够。
const API_MAX_CONCURRENT = 2;
const MEDIA_GAP_MS = 600;
const MEDIA_MAX_CONCURRENT = 1;
const IMG_GAP_MS = 300;
const IMG_MAX_CONCURRENT = 2;
// wiki 队列 —— 维基百科的检索 (找地点锚点用), 跟 wikidata 不是同一个域名, 单独一条
const WIKI_GAP_MS = 600;
const WIKI_MAX_CONCURRENT = 2;

function enqueue(kind, fn) {
  return new Promise((resolve, reject) => {
    queues[kind].push({ fn, resolve, reject });
    drain(kind);
  });
}

function drain(kind) {
  if (kind === 'api') {
    if (state.apiActive >= API_MAX_CONCURRENT) return;
    const job = queues.api.shift();
    if (!job) return;
    state.apiActive++;
    const wait = Math.max(0, API_GAP_MS - (Date.now() - state.apiLast));
    setTimeout(async () => {
      state.apiLast = Date.now();
      try { job.resolve(await job.fn()); }
      catch (e) { job.reject(e); }
      finally { state.apiActive--; drain('api'); }
    }, wait);
    return;
  }
  if (kind === 'media') {
    if (state.mediaActive >= MEDIA_MAX_CONCURRENT) return;
    const job = queues.media.shift();
    if (!job) return;
    state.mediaActive++;
    // ⚠️ 这里原来错用了 state.apiLast —— 媒体队列要跟自己的上一次比, 不然两队互相拖慢
    const wait = Math.max(0, MEDIA_GAP_MS - (Date.now() - state.mediaLast));
    setTimeout(async () => {
      state.mediaLast = Date.now();
      try { job.resolve(await job.fn()); }
      catch (e) { job.reject(e); }
      finally { state.mediaActive--; drain('media'); }
    }, wait);
    return;
  }
  if (kind === 'img') {
    if (state.imgActive >= IMG_MAX_CONCURRENT) return;
    const job = queues.img.shift();
    if (!job) return;
    state.imgActive++;
    const wait = Math.max(0, IMG_GAP_MS - (Date.now() - state.imgLast));
    setTimeout(async () => {
      state.imgLast = Date.now();
      try { job.resolve(await job.fn()); }
      catch (e) { job.reject(e); }
      finally { state.imgActive--; drain('img'); }
    }, wait);
    return;
  }
  if (kind === 'wiki') {
    if (state.wikiActive >= WIKI_MAX_CONCURRENT) return;
    const job = queues.wiki.shift();
    if (!job) return;
    state.wikiActive++;
    const wait = Math.max(0, WIKI_GAP_MS - (Date.now() - state.wikiLast));
    setTimeout(async () => {
      state.wikiLast = Date.now();
      try { job.resolve(await job.fn()); }
      catch (e) { job.reject(e); }
      finally { state.wikiActive--; drain('wiki'); }
    }, wait);
    return;
  }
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
// Commons 的 imageinfo 走媒体队列 —— 跟 api 队列不同域名, 可以同时打
const mediaGet = (url) => enqueue('media', () => getJson(url, { timeout: API_TIMEOUT_MS }));
// 维基百科的检索走 wiki 队列 —— 又一个域名, 也能同时打
const wikiGet = (url) => enqueue('wiki', () => getJson(url, { timeout: API_TIMEOUT_MS }));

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

// ---------------------------------------------------------------- 地点锚点
// ⚠️ 这一整段是为了修一个真缺陷 (2026-12-05 实测撞到的, 用户还没报):
//   用户搜【一个具体景点名】时, 出来的却是【同名的地方】。
//   根因: Photon / Nominatim 是【城市级】地理编码, 对景点名只能按字符串相似度排, 排不出知名度。
//   实测:
//     · 搜「清水寺」→ Photon 第 1 条是日本福冈县 Miyama 的清水寺, 京都的 Kiyomizu-dera 排第 4
//       → 景点列表整个变成福冈筑后市的公园 (真跑出来的就是「筑後広域公園」)。
//     · 搜「埃菲尔铁塔」→ Photon 第 1 条在内蒙古, 巴黎那座连前 3 都进不去。
//   修法: 用【维基百科的条目】反查 Wikidata 实体, 取它自己的坐标当搜索中心。
//     维基条目是按知名度排的, 实测:
//       · 搜「兵马俑」→ 第 1 条就是「秦始皇兵马俑」→ Q47672 (有坐标 + 有 Commons 分类)
//       · 搜「清水寺」→ 第 1 条就是「清水寺」→ Q221716 (京都那个)
//     ⚠️ 不能用 wbsearchentities: 最多只给 10 条, 搜中文「兵马俑」全是
//        「学术文章 / 纪念币 / 细菌」这类噪声, 真正的秦始皇兵马俑根本不在里面 (实测)。

/** 名字归一化: 去空格、去消歧义后缀 (「清水寺 (夷隅市)」→「清水寺」) */
function normName(s) {
  return String(s || '')
    .replace(/\s*\([^)]*\)\s*/g, '')
    .replace(/[\s　]/g, '')
    .toLowerCase();
}

/** 从 wbgetentities 的实体里取坐标 (P625) */
function entityCoord(e) {
  const claims = (e && e.claims) || {};
  for (const s of claims.P625 || []) {
    const v = s && s.mainsnak && s.mainsnak.datavalue && s.mainsnak.datavalue.value;
    if (v && typeof v.latitude === 'number' && typeof v.longitude === 'number') {
      return { lat: v.latitude, lon: v.longitude };
    }
  }
  return null;
}

/** 取一个属性的所有实体值 (Q 编号) */
function entityClaimIds(e, prop) {
  const claims = (e && e.claims) || {};
  const out = [];
  for (const s of claims[prop] || []) {
    const v = s && s.mainsnak && s.mainsnak.datavalue && s.mainsnak.datavalue.value;
    if (v && v.id && out.indexOf(v.id) < 0) out.push(v.id);
  }
  return out;
}

/** 取一个属性的所有字符串值 (比如 P373 的分类名) */
function entityClaimStrings(e, prop) {
  const claims = (e && e.claims) || {};
  const out = [];
  for (const s of claims[prop] || []) {
    const v = s && s.mainsnak && s.mainsnak.datavalue && s.mainsnak.datavalue.value;
    if (typeof v === 'string' && v && out.indexOf(v) < 0) out.push(v);
  }
  return out;
}

/**
 * 维基百科检索 → 候选 Wikidata 实体 (带条目标题)。
 * 用 generator=search + prop=pageprops, 一次拿到排序好的结果和 pageprops.wikibase_item。
 */
async function wikiCandidates(q) {
  const out = [];
  const seen = {};
  for (const api of [WIKI_API, WIKI_API_EN]) {
    try {
      const url = api + '?action=query&format=json&formatversion=2&generator=search'
        + '&gsrsearch=' + encodeURIComponent(q) + '&gsrlimit=6&prop=pageprops';
      const j = await wikiGet(url);
      const pages = (j.query && j.query.pages) || [];
      for (const p of pages) {
        const qid = p && p.pageprops && p.pageprops.wikibase_item;
        if (!qid || seen[qid]) continue;
        seen[qid] = 1;
        out.push({ qid: String(qid), title: String(p.title || '') });
      }
    } catch (e) { /* 退下一家 */ }
  }
  return out;
}

/**
 * 解析出「用户搜的那个景点」—— 返回它的坐标。
 *
 * 【当锚点的条件】(宁可不纠, 也不能把城市搜索搞坏):
 *   ① 有坐标 (P625) + 有 Commons 分类 (P373)
 *      —— 有分类 = 网上有这一地的照片, 这才是景点浏览真正要的判据;
 *   ② 类型不能是城市/国家/大洲级 (P30 存在 = 国家级; P31 命中 ANCHOR_BLOCK_TYPES = 城市级)
 *      —— 那种情况继续用 Photon 的中心点, 行为跟现在一模一样;
 *   ③ 名字要跟用户搜的对得上 (完全一样 或 互相包含)。
 */
async function resolveAnchor(q) {
  const cands = await wikiCandidates(q);
  if (!cands.length) return null;

  let ents = {};
  try {
    const e = await apiGet(WD_API + '?action=wbgetentities&ids=' + cands.map((c) => c.qid).join('|')
      + '&props=labels|claims&languages=zh|en|ja&format=json');
    ents = e.entities || {};
  } catch (err) { return null; }

  const nq = normName(q);

  // 【两轮匹配】
  //   第一轮只认【完全一样】的; 这一轮里没有合格的, 第二轮才放宽到【互相包含】。
  //   为什么不能一轮搞定 (实测):
  //     · 搜「故宫」→ 候选里有「沈阳故宫」「明故宫」「國立故宮博物院」「故宫博物院」,
  //       全是"包含"关系, 坐标分别在沈阳/南京/台湾 —— 一轮混着比会挑错。
  //       完全一样的那个 (Q80290, 北京) 才是用户要找的。
  //     · 搜「日本」→ 候选里有「日語」(ja 标签是「日本語」, 里面含「日本」两个字)
  //       → 所以【日文标签只认完全一样】, 不做包含匹配。
  for (const strict of [true, false]) {
    let best = null;
    let bestScore = 0;

    for (const c of cands) {
      const e = ents[c.qid] || {};
      // ① 有坐标 + 有 Commons 分类
      const coord = entityCoord(e);
      if (!coord) continue;
      const cats = entityClaimStrings(e, 'P373');
      if (!cats.length) continue;
      // ② 不能是国家级 (P30 = 所在大洲) 也不能是城市级
      if (entityClaimIds(e, 'P30').length) continue;
      const types = entityClaimIds(e, 'P31');
      if (types.some((t) => ANCHOR_BLOCK_TYPES.indexOf(t) >= 0)) continue;
      // ②-b 必须真的是【一个地方】—— 有 P131 (位于某个行政实体)。
      //   实测: 政党 (日本維新會)、语言 (日語)、电视台 (日本電視台)、广播协会、
      //   战争 (中国抗日战争) 【全都没有 P131】, 但它们都有坐标、也都有 Commons 分类,
      //   光靠"有坐标+有分类"会把它们放进来 (实测搜「日本」就被「日本語」带偏过)。
      //   真正的景点 (清水寺 / 兵马俑 / 故宫 / 埃菲尔铁塔 / 神泉苑) 都有 P131。
      if (!entityClaimIds(e, 'P131').length) continue;
      // ③ 名字要对得上
      const labs = e.labels || {};
      const looseNames = [normName(c.title), labs.zh ? normName(labs.zh.value) : '', labs.en ? normName(labs.en.value) : '']
        .filter(Boolean);
      const jaName = labs.ja ? normName(labs.ja.value) : '';
      let score = 0;
      if (strict) {
        if (looseNames.some((n) => n === nq)) score = 200;
        else if (jaName && jaName === nq) score = 200;
      } else {
        if (looseNames.some((n) => n.indexOf(nq) >= 0 || nq.indexOf(n) >= 0)) score = 80;
        else if (jaName && jaName === nq) score = 200;
      }
      if (!score) continue;
      score += Math.min(cats.length, 3) * 5;
      if (score > bestScore) {
        bestScore = score;
        const label = (labs.zh && labs.zh.value) || (labs.ja && labs.ja.value) || (labs.en && labs.en.value) || c.title;
        best = { id: c.qid, lat: coord.lat, lon: coord.lon, label: label, cat: cats[0], score: score };
      }
    }
    if (best) return best;
  }
  return null;
}

// ---------------------------------------------------------------- 动态发现

function sparql(lat, lon, radius) {
  // ⚠️ SELECT 里【必须】显式列出 ?cat ?type ?img —— WDQS 只返回 SELECT 里写了的变量,
  //    OPTIONAL 里的变量不写出来就永远拿不到 (踩过一次: 景点列表直接变成 0 条)。
  //
  // 2026-12-04 第二次改: 【不再用 P31 类型白名单过滤】—— 用户原话「不是必须寺院博物馆,
  // 景点都可以有」。原来的白名单把西安的兵马俑 (P31=陵墓 Q162875)、大雁塔 (P31=塔 Q199451)、
  // 西安城墙 (P31=城墙 Q9306132) 全漏了, 因为这些类型不在那 40 个编号里。
  // 现在改成: 【有 Commons 分类 (P373) 就算景点】 —— 有分类 = 网上有这一地的照片,
  // 这才是"景点浏览"真正要的判据。类型只用来【排序加权】和【显示】, 不再用来排除。
  // ORDER BY DESC(?links) 让重要的排前面 (不限类型后一个城市能出几千条, 必须排序),
  // LIMIT 800 行 —— 不能再靠"取前 N 个"截断, 那会随机砍掉重要景点。
  return `SELECT ?item ?coord ?links ?cat ?type ?img WHERE {
  SERVICE wikibase:around {
    ?item wdt:P625 ?coord .
    bd:serviceParam wikibase:center "Point(${lon} ${lat})"^^geo:wktLiteral .
    bd:serviceParam wikibase:radius "${radius}" .
  }
  ?item wikibase:sitelinks ?links .
  ?item wdt:P373 ?cat .
  OPTIONAL { ?item wdt:P31 ?type }
  OPTIONAL { ?item wdt:P18 ?img }
}
ORDER BY DESC(?links)
LIMIT 1200`;
}

// P18 在 SPARQL 里是 URI: http://www.wikidata.org/entity/Special:Redirect/file/<文件名>
// 取最后一段并解码, 变回 Commons 的文件名 (后面要拼 'File:' + 名字去查 imageinfo)
function p18FileName(uri) {
  const s = String(uri || '');
  const i = s.lastIndexOf('/');
  if (i < 0) return '';
  try { return decodeURIComponent(s.slice(i + 1)); } catch (e) { return s.slice(i + 1); }
}

// 两个点之间的距离 (km) —— 列表里显示"离你多远", 用户才知道哪个值得点
function distanceKm(lat1, lon1, lat2, lon2) {
  if (![lat1, lon1, lat2, lon2].every((n) => Number.isFinite(n))) return null;
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function parseCoord(v) {
  const m = v && String(v).match(/Point\(([-\d.]+) ([-\d.]+)\)/);
  return m ? { lon: Number(m[1]), lat: Number(m[2]) } : null;
}

async function discover(q) {
  // 开了 SIGHT_DEBUG=1 就打分段耗时 (排查「搜个地名要等多久」用)
  const DBG = !!process.env.SIGHT_DEBUG;
  const T0 = Date.now();
  const mark = (label) => { if (DBG) console.error('[sight] ' + label + ' +' + (Date.now() - T0) + 'ms'); };
  const hitsP = geocode(q);
  // 锚点解析跟地理编码【同时】跑 —— 两边互不依赖, 并行不额外加时间
  const anchorP = resolveAnchor(q);
  const hits = await hitsP;
  const anchor = await anchorP;
  mark('geocode+锚点');
  if (!hits.length && !anchor) return { ok: false, error: 'geocode-failed', q: q };

  let hit = hits[0] || null;
  if (anchor) {
    if (!hit) {
      // 地理编码没结果, 只有锚点 → 直接拿锚点当中心
      hit = { lat: anchor.lat, lon: anchor.lon, display_name: anchor.label, country: '', source: 'wikidata-anchor' };
    } else {
      // ⚠️ 只有当锚点跟地理编码【差了 20km 以上】才纠正中心点 ——
      //   差得远 = 地理编码找的是【同名的地方】(实测「清水寺」→ 福冈那个, 差 500km);
      //   差得近 = 说的就是同一个地方, 保持现在的中心点, 已验证过的结果一个都不动。
      const gap = distanceKm(hit.lat, hit.lon, anchor.lat, anchor.lon);
      if (gap !== null && gap > 20) {
        hit = {
          lat: anchor.lat, lon: anchor.lon,
          display_name: anchor.label,
          country: hit.country || '',
          source: 'wikidata-anchor'
        };
      }
    }
  }
  if (!hit) return { ok: false, error: 'geocode-failed', q: q };
  // 半径 35km (2026-12-04): 20km 漏掉了西安的兵马俑/秦陵/华清池 ——
  // 它们在临潼, 离西安市中心直线约 29km, 20km 半径【根本查不到】, 用户实测报的。
  // Photon / Nominatim 对中文地名的 type 判断都不可靠 (实测「京都」被判成 house/railway),
  // 所以没法按「城市给大半径、小地方给小半径」自适应, 固定 35km 最省事也最不会漏。
  const radius = 35;

  let rows = [];
  try {
    const url = WDQS + '?format=json&query=' + encodeURIComponent(sparql(hit.lat, hit.lon, radius));
    const j = await apiGet(url);
    rows = (j.results && j.results.bindings) || [];
  } catch (e) {
    return { ok: false, error: 'sparql-failed', message: String(e && e.message || e), q: q };
  }
  mark('sparql (' + rows.length + ' 行)');

  const byId = new Map();
  for (const b of rows) {
    const id = String(b.item.value).split('/').pop();
    const coord = parseCoord(b.coord.value);
    const links = Number(b.links.value) || 0;
    // ?type / ?img 都是 OPTIONAL —— 可能没有, 别直接 .value (会抛)
    const type = b.type ? String(b.type.value).split('/').pop() : '';
    const cat = b.cat ? String(b.cat.value).replace(/^Category:/, '') : '';
    const img = b.img ? String(b.img.value) : '';
    if (!byId.has(id)) byId.set(id, { id, coord, links, types: [], cat, img });
    const it = byId.get(id);
    it.links = Math.max(it.links, links);
    if (!it.cat && cat) it.cat = cat;
    if (!it.img && img) it.img = img;
    if (type && !it.types.includes(type)) it.types.push(type);
  }

  // 2026-12-04 第三次改 (不限类型之后):
  //   ① 排除明显不是景点的: 所有 P31 都在 NON_SIGHT_TYPES 里 (城市/朝代/地铁/机场/行政区/事件)
  //   ② 排序 = 「类型命中景点白名单」→ 加权 1000, 再按知名度 + 距离加权
  //      为什么不能只按知名度: 神泉苑 links=9 (维基条目少) 按知名度排第 454 位, 按距离排第 159 位,
  //      单独用哪个都出不来 —— 加上距离权重才两边都能进前列。
  //      为什么不能只按距离: 西安的兵马俑在 33km 外, 按距离排第 407 位 (差点被砍掉)。
  //      权重: 1 公里的距离 ≈ 2 个知名度单位 (实测同时装下神泉苑和兵马俑)。
  //   ③ 取前 200 去补标签, 最终输出前 200 条 (原来 24)
  const isNonSight = (x) => x.types.length > 0 && x.types.every((t) => NON_SIGHT_TYPES.includes(t));
  const isSight = (x) => x.types.some((t) => CLASSES.includes(t));
  const kmOf = (x) => (x.coord ? distanceKm(hit.lat, hit.lon, x.coord.lat, x.coord.lon) : 999);
  const scoreOf = (x) => (isSight(x) ? 1000 : 0) + x.links + (40 - kmOf(x)) * 2;

  const candidates = [...byId.values()].filter((x) => x.cat && !isNonSight(x));
  const ranked = candidates.sort((a, b) => scoreOf(b) - scoreOf(a)).slice(0, 140);

  // 两条并行:
  //   ① Wikidata 标签 (api 队列)           —— 3 批
  //   ② Commons 封面 imageinfo (media 队列) —— 4 批
  // ② 不依赖 ① (P18 的文件名 SPARQL 里就拿到了), 两条同时打。
  // 串行的时候整个 discover 要 22 秒, 并行压到 13 秒左右。
  const entitiesP = (async () => {
    const entities = {};
    for (let i = 0; i < ranked.length; i += 50) {
      const chunk = ranked.slice(i, i + 50).map((x) => x.id);
      try {
        const e = await apiGet(WD_API + '?action=wbgetentities&ids=' + chunk.join('|')
          + '&props=labels|descriptions&languages=en|zh|ja&format=json');
        Object.assign(entities, e.entities || {});
      } catch (err) { /* 少了就少了 */ }
    }
    return entities;
  })();

  const fileMetaP = (async () => {
    const fileMeta = {};
    const titles = [];
    const seenTitle = new Set();
    for (const x of ranked) {
      const fn = p18FileName(x.img);
      if (!fn) continue;
      const t = 'File:' + fn;
      if (seenTitle.has(t)) continue;
      seenTitle.add(t);
      titles.push(t);
    }
    for (let i = 0; i < titles.length; i += 40) {
      const chunk = titles.slice(i, i + 40);
      try {
        const j = await mediaGet(CM_API + '?action=query&format=json&formatversion=2&titles='
          + encodeURIComponent(chunk.join('|'))
          + '&prop=imageinfo&iiprop=url|size|extmetadata|categories|mime&iiurlwidth=1280');
        ((j.query && j.query.pages) || []).forEach((p) => {
          if (p && p.title) fileMeta[p.title] = (p.imageinfo && p.imageinfo[0]) || null;
        });
      } catch (e) { /* 查不到就不给封面 */ }
    }
    return fileMeta;
  })();

  const entities = await entitiesP;
  mark('labels (' + ranked.length + ' 个)');
  const fileMeta = await fileMetaP;
  mark('封面 imageinfo');
  mark('全部完成');

  const items = ranked.map((x, idx) => {
    const ent = entities[x.id] || {};
    const labs = ent.labels || {};
    // 中文优先; 没有中文就用日文原名 (「神泉苑」这种, 认得出来), 最后才英文
    const lab = labs.zh || labs.ja || labs.en;
    const label = (lab && lab.value) || x.id;
    const dsc = ent.descriptions && (ent.descriptions.zh || ent.descriptions.en);
    const desc = (dsc && dsc.value) || '';
    // 一个条目可能有多个 P31 (如「半坡遗址」= 城市 + 考古遗址),
    // 优先取【景点类】那个来显示, 否则会显示成"城市"
    const typeId = x.types.find((t) => CLASSES.includes(t) && TYPE_ZH[t])
      || x.types.find((t) => TYPE_ZH[t]) || x.types[0] || '';
    return {
      rank: idx + 1,
      id: x.id,
      label: label,
      desc: desc,
      type: TYPE_ZH[typeId] || '景点',
      links: x.links,
      lat: x.coord && x.coord.lat,
      lon: x.coord && x.coord.lon,
      km: x.coord ? distanceKm(hit.lat, hit.lon, x.coord.lat, x.coord.lon) : null,
      image: p18FileName(x.img),
      commons: x.cat || ''
    };
  }).filter((x) => x.label && x.label !== x.id && !BAD.test(x.label + ' ' + x.desc));

  // Commons 封面已经在上面跟标签查询并行拉完了 (fileMeta)
  const out = items.slice(0, 140);

  const pois = out.map((x) => {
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
      km: x.km,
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
      // 找到了锚点就用锚点的名字 (搜「故宫」时显示「故宫」, 而不是英文的
      // "Forbidden City · Beijing · China")
      name: anchor ? anchor.label : (String(hit.display_name || q).split(' · ')[0] || q),
      display: hit.display_name || q,
      country: hit.country || '',
      lat: hit.lat,
      lon: hit.lon,
      // 中心点到底是哪儿来的 —— 'wikidata-anchor' = 被锚点纠正过, 其余是地理编码
      source: hit.source || 'photon',
      // 有锚点就告诉前端一声 —— 「在 X 周围」改成「X 附近」更贴切
      anchor: anchor ? { id: anchor.id, label: anchor.label } : null
    },
    radiusKm: radius,
    count: pois.length,
    pois: pois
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
    res = await enqueue('img', () => fetchWithRetry(rawUrl, {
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
