/**
 * 云中漫步 · Mapillary 真 360 全景引擎 (2026-12-02)
 * ------------------------------------------------------------------
 * 把街景从 KartaView（4:3 透视照片 + 按朝向换帧）换成 Mapillary 的
 * 真 360 等距圆柱全景 —— 一个球，想往哪看往哪看，不用换图。
 *
 * 【为什么单独一个文件】
 *   cove-sandbox.js 已经 2200+ 行，原地重写会同时动到路线、收藏、
 *   识图、小人朝向一大堆耦合逻辑。这里做成一个独立引擎，父级只在
 *   几个函数开头【短路】过来；短路条件不成立（没搜到全景）就自动
 *   退回老的 KartaView 流程 —— 回退能力是整个替换过程中最重要的东西。
 *
 * 【数据流】
 *   地名 → 父级 action=geocode 拿候选点
 *        → 这里的 action=walk 拿"一趟一趟"的全景站
 *        → action=image 同源代理取 thumb_2048（2048x1024）
 *        → cove-pano.js 的 WebGL 球面渲染
 *
 * ⚠️ 图片必须走代理：直引 scontent-*.fbcdn.net 会污染 canvas，
 *    captureDataURL 直接抛 SecurityError（问 AI 的那条链路就废了）。
 *
 * ⚠️ 别用 sequence_id 串路线：全景图的该字段实测为空。后端已经按
 *    captured_at 时间聚类成 run（一趟车/一趟人走过的连续站）了，
 *    直接用 run.stations 的顺序就是路。
 */

(function () {
  'use strict';

  // ================================================================ 常量

  const IDEAL_STEP_MS = 850;     // 两站之间的最短间隔（跟"按住前进"的 430ms 定时器错开）
  const EXTEND_RADIUS = 500;     // 走到头了往后延伸时用的半径
  const EXTEND_COOLDOWN = 8000;  // 延伸失败后 8 秒内别再试（免得每步都打一次网络）
  const EXTEND_TAIL_M = 60;      // 只收离尾站 60 米以内的站
  const EXTEND_JOIN_M = 25;      // 贪心接力时，相邻两跳超过 25 米就断（说明不是同一条路）

  // ================================================================ 状态

  const R = {
    host: null,        // 父级注入进来的回调与状态引用
    active: false,     // 当前会话是不是全景模式（搜到并载入成功才为真）
    pano: null,        // cove-pano 实例（懒创建）
    canvas: null,      // #cove-pano
    stations: [],      // 当前这一趟的站（真实对象数组，会被 extendAhead 就地追加）
    seen: {},          // { stationId: true } 已经站过的
    idx: -1,           // 当前第几站
    walked: 0,         // 已走米数
    busy: false,       // 一步还在加载
    lastStepAt: 0,     // 上一步落地的时间
    lastExtendAt: 0    // 上次尝试延伸的时间
  };

  // ================================================================ 小工具

  function num(v) {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, Math.max(0, ms)));
  }

  function dist(a, b) {
    if (!a || !b) return NaN;
    const H = R.host;
    if (H && typeof H.distanceMeters === 'function') {
      return H.distanceMeters(num(a.lat), num(a.lng), num(b.lat), num(b.lng));
    }
    return NaN;
  }

  /** a → b 的罗盘方位角（0=正北, 顺时针） */
  function bearingBetween(a, b) {
    const rad = (d) => (d * Math.PI) / 180;
    const aLat = num(a.lat), aLng = num(a.lng);
    const bLat = num(b.lat), bLng = num(b.lng);
    if (aLat === null || aLng === null || bLat === null || bLng === null) return null;
    const dLng = rad(bLng - aLng);
    const y = Math.sin(dLng) * Math.cos(rad(bLat));
    const x = Math.cos(rad(aLat)) * Math.sin(rad(bLat)) -
      Math.sin(rad(aLat)) * Math.cos(rad(bLat)) * Math.cos(dLng);
    const deg = (Math.atan2(y, x) * 180) / Math.PI;
    return (deg + 360) % 360;
  }

  function loadImageEl(src) {
    return new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('图片读不出来'));
      im.src = src;
    });
  }

  // ================================================================ 代理

  /**
   * ⚠️ 不能复用父级的 api()：那个写死了 kartaview-proxy。
   *   分支规则照抄父级 proxyEndpoint()，只是换了函数名。
   */
  function proxyBase() {
    let host = '';
    try { host = String(window.location.hostname || '').toLowerCase(); } catch (e) { host = ''; }
    if (host.endsWith('.vercel.app') || host === 'vercel.app') return '/api/mapillary-proxy';
    if (host === 'localhost' || host === '127.0.0.1' || host === '') return '/api/mapillary-proxy';
    return '/.netlify/functions/mapillary-proxy';
  }

  function endpoint(action, params) {
    const url = new URL(proxyBase(), window.location.origin);
    url.searchParams.set('action', action);
    Object.keys(params || {}).forEach((k) => {
      const v = params[k];
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    });
    return url.toString();
  }

  /** 一张裸 CDN 地址 → 同源代理地址（已经代理过的原样返回） */
  function panoSrc(raw) {
    const u = String(raw || '');
    if (!u) return '';
    if (/^(data|blob):/i.test(u)) return u;
    if (u.indexOf('action=image') >= 0) return u;
    return endpoint('image', { u: u });
  }

  async function callWalk(lat, lng, radius) {
    const url = endpoint('walk', { lat: lat, lng: lng, radius: radius || 420 });
    const resp = await fetch(url, { headers: { Accept: 'application/json' } });
    let json = null;
    try { json = await resp.json(); } catch (e) { json = null; }
    if (!resp.ok || !json || !json.ok) {
      const msg = (json && (json.error || json.message)) || ('HTTP ' + resp.status);
      throw new Error(msg);
    }
    return json;
  }

  // ================================================================ 画布

  function ensureCanvas() {
    if (!R.canvas) {
      const H = R.host;
      R.canvas = (H && H.D && H.D.pano) || document.getElementById('cove-pano');
    }
    return R.canvas;
  }

  function ensurePano() {
    if (R.pano) return R.pano;
    const cv = ensureCanvas();
    if (!cv || !window.CovePano || typeof window.CovePano.create !== 'function') return null;
    R.pano = window.CovePano.create(cv, {
      onError: (msg) => {
        const H = R.host;
        if (H && H.setStreetStatus) H.setStreetStatus(msg || '全景显示出错', true);
      }
    });
    return R.pano;
  }

  function showCanvas(on) {
    const cv = ensureCanvas();
    if (!cv) return;
    if (on) {
      cv.hidden = false;
      cv.removeAttribute('hidden');
      const H = R.host;
      if (H && H.D && H.D.photo) H.D.photo.classList.remove('is-on');
      // 刚显示出来 clientWidth 才是真实的，下一帧补一次渲染
      requestAnimationFrame(() => { try { R.pano && R.pano.render(); } catch (e) { /* ignore */ } });
    } else {
      cv.hidden = true;
      cv.setAttribute('hidden', '');
    }
  }

  // ================================================================ 顶栏 / 状态栏

  function syncLabel() {
    const H = R.host;
    if (!H || !H.D || !H.D.placeLabel) return;
    const p = H.S.place;
    const name = p ? (p.brief || p.display || p.name || '') : '';
    const head = H.compassText(H.S.viewHeading);
    H.D.placeLabel.textContent = name ? name + ' · ' + head : head;
  }

  function writeStatus() {
    const H = R.host;
    if (!H) return;
    if (!R.stations.length || R.idx < 0) { H.setStreetStatus(''); return; }
    let s = '第 ' + (R.idx + 1) + ' / ' + R.stations.length + ' 站';
    if (R.walked >= 1) s += ' · 已走 ' + Math.round(R.walked) + ' 米';
    s += ' · ' + H.compassText(H.S.viewHeading);
    H.setStreetStatus(s);
  }

  // ================================================================ 站与行走

  /** 第 i 站往前走时的朝向（用前一站 → 这一站的方向；第一站就用第二站反推） */
  function forwardBearing(i) {
    const st = R.stations;
    const cur = st[i];
    if (!cur) return null;
    const prev = st[i - 1];
    if (prev) return bearingBetween(prev, cur);
    const next = st[i + 1];
    if (next) return bearingBetween(cur, next);
    return null;
  }

  function prefetch(i) {
    const st = R.stations[i];
    if (!st) return;
    const raw = st.thumb2048 || st.thumb1024;
    if (!raw) return;
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.src = panoSrc(raw);   // 顺手把服务器那层 30 分钟缓存预热掉
  }

  /**
   * 走到第 i 站。
   * faceForward=true → 朝向按"前进方向"摆正；false → 保留当前朝向（收藏恢复用）。
   */
  async function goto(i, faceForward) {
    if (!R.stations.length) return false;
    const H = R.host;
    const idx = Math.max(0, Math.min(R.stations.length - 1, i));
    const st = R.stations[idx];
    const pano = ensurePano();
    if (!pano) return false;

    const hadView = R.idx >= 0;
    // 第一次载入前必须先把 canvas 显出来，否则 clientWidth=0，render() 量不到尺寸
    if (!hadView) showCanvas(true);

    // 画质固定 2048 档（2048x1024, ~230KB）。
    // ⚠️ 别去要 thumb_original_url：实测 13000x6500 / 6.5MB，手机贴不进纹理直接黑屏。
    const chain = [st.thumb2048, st.thumb1024].filter(Boolean).map(panoSrc);
    let ok = false;
    let lastErr = null;
    for (const src of chain) {
      try {
        await pano.setSource(src);
        ok = true;
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!ok) {
      if (!hadView) showCanvas(false);
      if (lastErr) console.warn('[CovePanoStreet] 这一站没取到图', lastErr);
      return false;
    }

    // 标定：贴图中心对准这一站的拍摄朝向，之后 setHeading(x) 就是"看向罗盘 x"
    pano.setCenterHeading(num(st.heading) || 0);

    let target = num(H.S.viewHeading) || 0;
    if (faceForward) {
      const b = forwardBearing(idx);
      if (b !== null && Number.isFinite(b)) target = b;
    }
    pano.setHeading(target);
    H.S.viewHeading = H.normDeg(target);

    const prev = R.idx >= 0 ? R.stations[R.idx] : null;
    if (prev && prev !== st) {
      const d = dist(prev, st);
      if (Number.isFinite(d)) R.walked += d;
    }

    R.idx = idx;
    R.seen[String(st.id)] = true;
    R.lastStepAt = Date.now();

    H.S.current = {
      id: st.id,
      lat: num(st.lat),
      lng: num(st.lng),
      heading: num(st.heading) || 0,
      pano: true
    };
    H.S.anchor = { lat: num(st.lat), lng: num(st.lng) };

    if (H.updateSpriteDir) H.updateSpriteDir();
    syncLabel();
    writeStatus();
    prefetch(idx + 1);
    return true;
  }

  /**
   * 走到这一趟的末尾了 → 拿尾站坐标再搜一次，把接得上的下一段补进来。
   * 判据不能用 sequence_id（全景图为空），只能靠坐标 + 贪心接力。
   */
  async function extendAhead() {
    if (!R.stations.length) return false;
    const now = Date.now();
    if (now - R.lastExtendAt < EXTEND_COOLDOWN) return false;
    R.lastExtendAt = now;

    const tail = R.stations[R.stations.length - 1];
    let json = null;
    try { json = await callWalk(tail.lat, tail.lng, EXTEND_RADIUS); } catch (e) { return false; }

    const pool = [];
    (json.runs || []).forEach((run) => {
      (run.stations || []).forEach((s) => {
        if (R.seen[String(s.id)]) return;
        const d = dist(tail, s);
        if (!Number.isFinite(d) || d > EXTEND_TAIL_M) return;
        pool.push(s);
      });
    });
    if (!pool.length) return false;

    // 贪心接力：每次挑离"上一个"最近的，超过 EXTEND_JOIN_M 就停
    const added = [];
    let last = tail;
    let guard = 0;
    while (pool.length && guard++ < 200) {
      let pick = -1;
      let pickD = Infinity;
      for (let k = 0; k < pool.length; k++) {
        const d = dist(last, pool[k]);
        if (Number.isFinite(d) && d < pickD) { pickD = d; pick = k; }
      }
      if (pick < 0 || pickD > EXTEND_JOIN_M) break;
      const s = pool.splice(pick, 1)[0];
      added.push(s);
      R.seen[String(s.id)] = true;
      last = s;
    }
    if (!added.length) return false;

    for (let k = 0; k < added.length; k++) R.stations.push(added[k]);
    return true;
  }

  async function stepForward() {
    if (!R.active || !R.stations.length || R.idx < 0) return false;
    // 上一步还在加载 → 说"还有"把"按住前进"的定时器留住，不要误判到头
    if (R.busy) return true;
    R.busy = true;
    try {
      if (R.idx >= R.stations.length - 1) {
        const grew = await extendAhead();
        if (!grew) return false;
      }
      const wait = IDEAL_STEP_MS - (Date.now() - R.lastStepAt);
      if (wait > 0) await sleep(wait);

      let target = R.idx + 1;
      let tries = 0;
      while (target < R.stations.length && tries < 3) {
        if (await goto(target, true)) return true;
        target += 1;   // 这一站取不到图 → 跳过试下一站
        tries += 1;
      }
      return false;
    } finally {
      R.busy = false;
    }
  }

  // ================================================================ 转头

  /** 父级 setHeading() 短路过来的方向（转体一格一格 / 外部调用都走这里） */
  function handleHeading(deg) {
    const H = R.host;
    H.S.viewHeading = H.normDeg(deg);
    if (R.pano && R.idx >= 0) {
      R.pano.setHeading(H.S.viewHeading);
      if (H.updateSpriteDir) H.updateSpriteDir();
      syncLabel();
    }
  }

  /**
   * 拖动转头。
   * 横向：手指往右拖 = 画面跟着往右走 = 视线往左转，所以是 heading - dx。
   * 纵向：往下拖 = 抬头（画面往下走），带 clamp(-85,85) 由渲染器自己管。
   */
  function dragBy(dx, dy) {
    const H = R.host;
    if (!R.pano || R.idx < 0) return;
    const v = R.pano.getView();
    R.pano.setHeading(v.heading - dx * 0.22);
    R.pano.setPitch(v.pitch + dy * 0.22);
    const nv = R.pano.getView();
    H.S.viewHeading = H.normDeg(nv.heading);
    // 罗盘浮标: 拖动过程中实时刷度数 (父级 pointerup 之后会自己收起来)
    if (H.showCompass) H.showCompass(true);
    if (H.updateSpriteDir) H.updateSpriteDir();
    syncLabel();
    // 底部状态栏里也印着朝向, 不跟着刷会跟顶栏对不上 (用户一眼就看得出来)
    writeStatus();
  }

  function getPitch() {
    if (!R.pano) return 0;
    try { return R.pano.getView().pitch || 0; } catch (e) { return 0; }
  }

  // ================================================================ 搜索

  /** 落点离哪一站最近 */
  function nearestIndex(stations, lat, lng) {
    let best = 0;
    let bestD = Infinity;
    stations.forEach((s, i) => {
      const d = dist({ lat: lat, lng: lng }, s);
      if (Number.isFinite(d) && d < bestD) { bestD = d; best = i; }
    });
    return { idx: best, dist: bestD };
  }

  /**
   * 父级 searchPlace() 拿到 geocode 候选后短路到这里。
   * 返回 true = 全景已铺开；false = 这地方没全景，父级继续走老的 KartaView 流程。
   */
  async function search(hits, q) {
    const H = R.host;
    // 先把上一次的全景关掉：这次要是没搜到全景，得让老的 KartaView 流程能正常接管
    deactivate();
    const probes = (hits || []).slice(0, 5)
      .map((h) => ({ h: h, lat: num(h.lat), lng: num(h.lon) }))
      .filter((p) => p.lat !== null && p.lng !== null);
    if (!probes.length) return false;

    const found = await Promise.all(probes.map(async (p) => {
      try {
        const json = await callWalk(p.lat, p.lng, 420);
        return { p: p, runs: json.runs || [] };
      } catch (e) {
        return { p: p, runs: [] };
      }
    }));

    // 每条 run 打一个分：能走的站数为主，其次才看离落点近不近。
    // （只看距离会挑到 3 站的短段，而不是 60 站的长街 —— 跟父级选序列时同一个道理）
    const cands = [];
    found.forEach((f) => {
      f.runs.forEach((run) => {
        const sts = run.stations || [];
        if (sts.length < 2) return;
        const near = nearestIndex(sts, f.p.lat, f.p.lng);
        const score = sts.length - Math.min(near.dist, 2000) / 50;
        cands.push({ p: f.p, sts: sts, near: near, score: score });
      });
    });
    if (!cands.length) return false;
    cands.sort((a, b) => b.score - a.score);
    const best = cands[0];

    const hit = best.p.h;
    const shortName = H.shortPlaceName(hit.display_name, q);
    H.S.place = {
      name: shortName,
      display: shortName,
      brief: String(shortName).split(' · ')[0] || shortName,
      full: hit.display_name || q,
      country: (hit.address && hit.address.country) || '',
      lat: best.p.lat,
      lng: best.p.lng
    };
    H.S.anchor = { lat: best.p.lat, lng: best.p.lng };
    H.S.viewHeading = 0;
    H.S.current = null;
    H.S.failedVariants = {};
    H.S.photos = [];
    H.S.route = {
      seqId: null, frames: [], idx: 0, nextPage: 2, done: false,
      loading: false, cache: {}, dirs: [], walked: 0
    };

    R.stations = best.sts;
    R.seen = {};
    R.idx = -1;
    R.walked = 0;
    R.lastStepAt = 0;
    R.lastExtendAt = 0;
    R.active = true;

    H.enterStreet();
    const ok = await goto(best.near.idx, true);
    if (!ok) {
      // 图一张都取不到 → 别把用户晾在黑屏上，退回老流程
      R.active = false;
      showCanvas(false);
      return false;
    }
    if (H.setDeckStatus) H.setDeckStatus('');
    return true;
  }

  // ================================================================ 收藏

  function favoriteItem() {
    const H = R.host;
    return {
      name: H.S.place.display || H.S.place.name,
      lat: H.S.anchor.lat,
      lng: H.S.anchor.lng,
      heading: Math.round(H.S.viewHeading),
      photoId: H.S.current ? H.S.current.id : '',
      // 全景图没有 sequence_id → 只记坐标 + 站 id，回来时按坐标重新搜、按 id 对齐
      pano: true,
      ts: Date.now()
    };
  }

  async function restore(f) {
    const H = R.host;
    let json = null;
    try { json = await callWalk(f.lat, f.lng, 420); } catch (e) {
      R.active = false;
      return false;
    }
    const runs = json.runs || [];
    if (!runs.length) { R.active = false; return false; }

    const pid = String(f.photoId || '');
    let sts = null;
    let idx = 0;
    for (let k = 0; k < runs.length; k++) {
      const list = runs[k].stations || [];
      for (let j = 0; j < list.length; j++) {
        if (String(list[j].id) === pid) { sts = list; idx = j; break; }
      }
      if (sts) break;
    }
    if (!sts) {
      // 当时那一站已经不在这次的结果里了 → 退到离收藏坐标最近的一站
      for (let k = 0; k < runs.length && !sts; k++) {
        const list = runs[k].stations || [];
        if (list.length >= 2) sts = list;
      }
      if (!sts) { R.active = false; return false; }
      idx = nearestIndex(sts, f.lat, f.lng).idx;
    }

    H.S.place = {
      name: f.name, display: f.name,
      brief: String(f.name || '').split(' · ')[0] || f.name,
      country: '', lat: f.lat, lng: f.lng
    };
    H.S.anchor = { lat: f.lat, lng: f.lng };
    H.S.viewHeading = H.normDeg(f.heading || 0);
    H.S.current = null;
    H.S.failedVariants = {};
    H.S.photos = [];
    H.S.route = {
      seqId: null, frames: [], idx: 0, nextPage: 2, done: false,
      loading: false, cache: {}, dirs: [], walked: 0
    };

    R.stations = sts;
    R.seen = {};
    R.idx = -1;
    R.walked = 0;
    R.lastStepAt = 0;
    R.lastExtendAt = 0;
    R.active = true;

    H.enterStreet();
    const ok = await goto(idx, false);
    if (!ok) {
      R.active = false;
      showCanvas(false);
      return false;
    }
    H.setStreetStatus('回到「' + f.name + '」。');
    return true;
  }

  // ================================================================ 给 AI 看

  /**
   * 抓当前屏幕这一帧。
   * pano 模式没有"原图裁一裁"这回事 —— WebGL 画布就是用户眼睛看到的全部，
   * 直接 toDataURL 反而最准（不做 cover 裁剪，看到多少给多少）。
   */
  async function captureForAsk(width) {
    if (!R.pano || R.idx < 0) return '';
    await sleep(30);   // 让 resize / 上一帧渲染落定
    let url = '';
    try { url = R.pano.captureDataURL('image/jpeg', 0.86); } catch (e) { url = ''; }
    if (!url) return '';
    if (!width) return url;
    try {
      const im = await loadImageEl(url);
      if (!im.naturalWidth || im.naturalWidth <= width) return url;
      const scale = width / im.naturalWidth;
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(im.naturalWidth * scale));
      cv.height = Math.max(1, Math.round(im.naturalHeight * scale));
      cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
      return cv.toDataURL('image/jpeg', 0.86);
    } catch (e) {
      return url;
    }
  }

  // ================================================================ 场景进出

  function enter() {
    if (!R.active) return;
    showCanvas(true);
    if (R.pano && R.idx >= 0) {
      requestAnimationFrame(() => { try { R.pano.render(); } catch (e) { /* ignore */ } });
    }
    syncLabel();
    writeStatus();
  }

  function leave() {
    // 回码头页时整个 street 段都被 display:none 了，这里只是别让 WebGL 继续白跑
    showCanvas(false);
  }

  // ================================================================ 对外

  function isPanoMode() {
    return !!R.active;
  }

  /**
   * 退出全景模式（不动已加载的球面，只是把控制权还给老的 KartaView 流程）。
   * ⚠️ 必须在新一次搜索之前调用：否则上一次的全景状态还活着，
   *    renderPhoto() 会一直短路，用户换到一个没有全景的地方就只看到上一张旧画面。
   */
  function deactivate() {
    R.active = false;
    showCanvas(false);
    const H = R.host;
    if (H && H.D && H.D.photo) {
      H.D.photo.classList.remove('is-on');
      H.D.photo.removeAttribute('src');
    }
  }

  /** 已经有画面了 —— 收藏 / 识图这类"必须当前有东西"的地方才用这个 */
  function enabled() {
    return !!(R.active && R.pano && R.idx >= 0);
  }

  function init(deps) {
    R.host = deps || {};
    ensureCanvas();
  }

  window.CovePanoStreet = {
    init: init,
    isPanoMode: isPanoMode,
    deactivate: deactivate,
    enabled: enabled,
    enter: enter,
    leave: leave,
    search: search,
    stepForward: stepForward,
    handleHeading: handleHeading,
    dragBy: dragBy,
    writeStatus: writeStatus,
    syncLabel: syncLabel,
    favoriteItem: favoriteItem,
    restore: restore,
    captureForAsk: captureForAsk,
    getPitch: getPitch,
    state: R
  };
})();
