/**
 * 云中漫步 · Cove Walk 沙盒本体 (2026-12-01)
 * ------------------------------------------------------------------
 * 输入地名 → 打开街景 → 拖动转头 → 按住前进 → 发问时冻结当前视角让 AI 看得见
 * 眼前画面 → 收藏街角。
 *
 * 数据源: api.kartaview.org（免 key / 免注册 / 免绑卡），全部走同源代理
 *   Netlify → /.netlify/functions/kartaview-proxy
 *   Vercel  → /api/kartaview-proxy
 *
 * 【关键设计 · 为什么 AI 看到的就是用户看到的】
 *   街景图是 4:3 的实拍照，手机竖屏用 object-fit: cover 会裁掉左右两边。
 *   如果把整张原图喂给 AI，它看到的东西比用户多得多 —— 这正是教程第 9 页
 *   点名的「看错图」故障。所以这里发问前先按 cover 的裁切算算出归一化裁切框，
 *   自己 canvas 裁好再交给宿主去打识图，AI 拿到的像素跟用户眼睛里的一模一样。
 *
 * 【关于"转头"】
 *   KartaView 的照片不是 360 全景（实测 3264x2448, 4:3 透视），每张照片有
 *   自己的拍摄朝向 heading。所以"转头"= 换到那个方向上的一张照片，
 *   跟教程里 Google 自带的街道箭头是同一个思路。
 */

(function () {
  'use strict';

  // ================================================================ 常量

  const NETLIFY_PROXY = '/.netlify/functions/kartaview-proxy';
  const VERCEL_PROXY = '/api/kartaview-proxy';

  const RADIUS = 200;            // KartaView radius 上限约 200 米
  const FAV_KEY = 'coveWalkFavoritesV1';
  const FORWARD_THRESHOLD = 65;  // 教程 forwardLink 的同向阈值（度）
  const WALK_FRAME_MS = 180;     // 走路帧间隔（room-mcp-kit 的规范值）
  const WALK_SCALE = 1.09;       // 走路帧比 idle 矮, 放大补齐头顶（脚不动）
  const HOLD_STEP_MS = 430;      // 按住前进: 每一步的间隔
  // 小人站在【屏幕底部】那一片路面上 —— 不是按视口某个百分比, 是按"镜头正前方的地面"。
  // (之前放在 56% 高度, 结果有些照片镜头是仰着的, 人就飘在天上了。)

  // ================================================================ 状态

  const S = {
    screen: 'deck',          // 'deck' | 'street'
    cardOpen: true,
    place: null,             // { name, display, country, lat, lng }
    anchor: null,            // { lat, lng } 当前站的位置
    viewHeading: 0,          // 当前朝向（度, 正北 0, 顺时针）
    photos: [],              // 锚点附近照片
    current: null,           // 当前显示的那张
    failedVariants: {},      // { photoId: { url: true } } 已经挂掉的档位
    busy: false,
    walking: false,
    holdTimer: null,
    voiceOn: false,
    recog: null,
    packs: { you: null, ai: null },   // 两个角色位各自的小人包
    spriteDir: 'up',
    spriteWalking: false,
    spriteTimer: null,
    spriteFrame: 0,
    favorites: [],
    log: [],                 // { role: 'user'|'ai'|'error', text }
    hostChat: null,          // 宿主下发的角色上下文 (当前选中的那个)
    chatOptions: [],         // 宿主下发的所有可选角色 [{id, name}]
    aiName: '',              // 当前陪你出门的角色名字 (显示用)
    aiChatId: '',            // 当前陪你出门的角色 id (小人包按这个角色分)
    assign: null,            // 「指方向」界面的临时数据
    pendingAsk: null
  };

  const D = {};   // DOM 缓存

  // ================================================================ 小工具

  function $(id) { return document.getElementById(id); }

  function num(v) {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  }

  function normDeg(d) {
    let x = Number(d) % 360;
    if (x < 0) x += 360;
    return x;
  }

  /** 两个方位角之间的最小夹角, 落在 0–180 */
  function angleDiff(a, b) {
    const d = Math.abs(normDeg(a) - normDeg(b));
    return d > 180 ? 360 - d : d;
  }

  /** 带符号夹角 (-180..180), 正 = 顺时针 (往右) */
  function angleDelta(a, b) {
    let x = normDeg(a) - normDeg(b);
    if (x > 180) x -= 360;
    if (x < -180) x += 360;
    return x;
  }

  function compassText(h) {
    const names = ['正北', '东北', '正东', '东南', '正南', '西南', '正西', '西北'];
    const idx = Math.round(normDeg(h) / 45) % 8;
    return names[idx] + ' ' + Math.round(normDeg(h)) + '°';
  }

  function distanceMeters(lat1, lng1, lat2, lng2) {
    if ([lat1, lng1, lat2, lng2].some((v) => !Number.isFinite(v))) return NaN;
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  /**
   * Nominatim 的 display_name 又长又重复 ("凯旋门, 星形隧道, 鲁勒市郊街区, 第八区;第八區,
   * 巴黎, 法兰西岛大区;…") —— 截成三段, 中英重复的只留一段。
   */
  function shortPlaceName(displayName, fallback) {
    const raw = String(displayName || '');
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    const uniq = [];
    parts.forEach((p) => {
      // "第八区;第八區" 这种中英并排的, 只留前一段
      const head = p.split(';')[0].trim();
      if (head && uniq.indexOf(head) === -1) uniq.push(head);
    });
    if (!uniq.length) return fallback || raw;
    return uniq.slice(0, 3).join(' · ');
  }

  function proxyEndpoint() {
    try {
      const host = String(window.location.hostname || '').toLowerCase();
      if (host.endsWith('.vercel.app') || host === 'vercel.app') return VERCEL_PROXY;
      if (host === 'localhost' || host === '127.0.0.1') return VERCEL_PROXY;
    } catch (e) { /* ignore */ }
    return NETLIFY_PROXY;
  }

  async function api(action, params) {
    const url = new URL(proxyEndpoint(), window.location.origin);
    url.searchParams.set('action', action);
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    });
    let resp;
    try {
      resp = await fetch(url.toString(), { headers: { Accept: 'application/json' } });
    } catch (e) {
      // file:// 直接双击打开时, 相对路径的代理地址根本发不出去,
      // 浏览器只丢一句 "Failed to fetch" —— 换成能看懂的提示
      if (window.location.protocol === 'file:') {
        throw new Error('你现在是直接双击打开的文件（file://），街景要走本地服务器。'
          + '请改用 http://127.0.0.1:8080 打开，或部署后用网址访问。');
      }
      throw new Error('连不上街景服务器：' + ((e && e.message) || e));
    }
    let json = null;
    try { json = await resp.json(); } catch (e) { json = null; }
    if (!resp.ok || !json || !json.ok) {
      const msg = (json && (json.error || json.message)) || ('HTTP ' + resp.status);
      throw new Error(msg);
    }
    return json;
  }

  function setDeckStatus(msg, isError) {
    const el = D.deckStatus;
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('is-on', !!msg);
    el.classList.toggle('is-error', !!isError);
  }

  function setStreetStatus(msg, isError) {
    const el = D.streetStatus;
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('is-error', !!isError);
  }

  function toast(msg, isError) {
    if (S.screen === 'deck') setDeckStatus(msg, isError);
    else setStreetStatus(msg, isError);
  }

  /**
   * 设置面板里的状态行。
   * 面板是 body 层的 fixed 浮层 (z-index 20), 会盖住码头/街道的状态栏 (z-index 6) ——
   * 而上传小人包多半是在码头页点的, 提示只写街道状态栏的话用户根本看不见,
   * 就会觉得"传了但没反应"。所以上传相关的提示要写在这儿。
   */
  function setPackStatus(msg, isError) {
    const el = D.packStatus;
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('is-on', !!msg);
    el.classList.toggle('is-error', !!isError);
  }

  // ================================================================ 图片工具

  /** 用 filepath + storage 自己拼出图片 URL（记录里没给 imageLthUrl 时用） */
  function constructImageUrl(photo, sizePrefix) {
    if (!photo) return '';
    const fp = photo.filepath || '';
    if (!fp || !photo.storage) return '';
    const raw = 'https://storage' + photo.storage + '.openstreetcam.org/files/photo/' +
      fp.replace('{{sizeprefix}}', sizePrefix);
    try { return 'https://cdn.kartaview.org/pr:sharp/' + btoa(raw); } catch (e) { return ''; }
  }

  function hasAnyImage(photo) {
    if (!photo) return false;
    if (photo.imageLthUrl || photo.imageProcUrl || photo.imageThUrl || photo.fileurl) return true;
    return !!constructImageUrl(photo, 'lth');
  }

  /** 同一张照片的所有档位（从小到大），第一档是给 AI 用的 lth */
  function imageVariants(photo) {
    if (!photo) return [];
    const out = [];
    const add = (u) => { if (u && out.indexOf(u) === -1) out.push(u); };
    add(photo.imageLthUrl);
    add(constructImageUrl(photo, 'lth'));
    add(photo.imageProcUrl);
    add(constructImageUrl(photo, 'proc'));
    add(photo.imageThUrl);
    add(constructImageUrl(photo, 'th'));
    const fu = photo.fileurlProc || photo.fileurl || '';
    if (fu) ['lth', 'th', 'proc', 'full'].forEach((p) => add(fu.replace('{{sizeprefix}}', p)));
    return out;
  }

  function variantFailed(photo, url) {
    if (!photo) return false;
    const set = S.failedVariants[String(photo.id)];
    return !!(set && set[url]);
  }

  function markVariantFailed(photo, url) {
    if (!photo) return;
    const key = String(photo.id);
    S.failedVariants[key] = S.failedVariants[key] || {};
    S.failedVariants[key][url] = true;
  }

  // ================================================================ 码头页

  const DECK_W = 941;
  const DECK_H = 1672;

  function layoutDeck() {
    const frame = D.deckFrame;
    if (!frame) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const scale = Math.min(vw / DECK_W, vh / DECK_H);
    const w = Math.round(DECK_W * scale);
    const h = Math.round(DECK_H * scale);
    frame.style.width = w + 'px';
    frame.style.height = h + 'px';
  }

  function showCard(open) {
    S.cardOpen = !!open;
    if (D.card) D.card.classList.toggle('is-hidden', !S.cardOpen);
    if (D.deckHint) D.deckHint.classList.toggle('is-hidden', !S.cardOpen);
    if (S.cardOpen) {
      setTimeout(() => { try { D.placeInput && D.placeInput.focus(); } catch (e) { /* ignore */ } }, 60);
    }
  }

  // ================================================================ 语音

  function speechSupported() {
    return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  function setVoice(on) {
    if (on && !speechSupported()) {
      toast('这个浏览器不支持语音输入', true);
      return;
    }
    S.voiceOn = !!on;
    if (D.balloon) D.balloon.classList.toggle('is-on', S.voiceOn);
    if (D.balloonLabel) D.balloonLabel.textContent = S.voiceOn ? '语音：开' : '语音';
    if (!S.voiceOn) stopRecognition();
    else toast('语音已打开，点输入框就能说话');
  }

  function stopRecognition() {
    if (S.recog) {
      try { S.recog.stop(); } catch (e) { /* ignore */ }
      S.recog = null;
    }
  }

  function startRecognition(targetInput) {
    if (!S.voiceOn || !speechSupported() || !targetInput) return;
    stopRecognition();
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    try {
      const r = new SR();
      r.lang = 'zh-CN';
      r.continuous = false;
      r.interimResults = true;
      r.onresult = (e) => {
        let text = '';
        for (let i = 0; i < e.results.length; i++) {
          text += e.results[i][0].transcript || '';
        }
        targetInput.value = text;
      };
      r.onerror = (e) => {
        const code = e && e.error;
        if (code && code !== 'aborted' && code !== 'no-speech') {
          toast('语音没听清：' + code, true);
        }
      };
      r.onend = () => { S.recog = null; };
      S.recog = r;
      r.start();
    } catch (e) {
      toast('语音打不开：' + ((e && e.message) || e), true);
    }
  }

  // ================================================================ 街景 · 选图

  /** 选出当前朝向下最合适的一张照片 */
  function pickPhoto(heading) {
    if (!S.anchor) return null;
    const pool = S.photos.map((p) => {
      const h = num(p.heading);
      const lat = num(p.lat);
      const lng = num(p.lng);
      if (h === null || lat === null || lng === null) return null;
      const d = distanceMeters(S.anchor.lat, S.anchor.lng, lat, lng);
      return { photo: p, heading: normDeg(h), lat, lng, dist: d, diff: angleDiff(h, heading) };
    }).filter(Boolean).filter((x) => x.dist <= 95);

    if (!pool.length) return null;
    const usable = pool.filter((x) => hasAnyImage(x.photo) && !variantFailed(x.photo, imageVariants(x.photo)[0]));
    const finalPool = usable.length ? usable : pool;
    finalPool.sort((a, b) => (a.diff - b.diff) || (a.dist - b.dist));
    return finalPool[0].photo;
  }

  /** 同一张挂掉时的替补：同朝向 → 最近的 */
  function pickAlternatePhoto() {
    if (!S.anchor) return null;
    const alts = S.photos.filter((p) => p.id !== (S.current && S.current.id) && hasAnyImage(p));
    if (!alts.length) return null;
    alts.sort((a, b) => {
      const ha = num(a.heading) || 0;
      const hb = num(b.heading) || 0;
      const da = angleDiff(ha, S.viewHeading);
      const db = angleDiff(hb, S.viewHeading);
      const dsta = distanceMeters(S.anchor.lat, S.anchor.lng, num(a.lat), num(a.lng));
      const dstb = distanceMeters(S.anchor.lat, S.anchor.lng, num(b.lat), num(b.lng));
      return (da - db) || (dsta - dstb);
    });
    return alts[0];
  }

  // ================================================================ 街景 · 渲染

  function renderPhoto() {
    const img = D.photo;
    if (!img) return;
    const photo = S.current;
    if (!photo) {
      img.classList.remove('is-on');
      img.removeAttribute('src');
      return;
    }
    const variants = imageVariants(photo).filter((u) => !variantFailed(photo, u));
    const src = variants[0] || '';
    if (src && img.getAttribute('src') !== src) img.setAttribute('src', src);
    img.classList.add('is-on');

    if (D.placeLabel) {
      // 顶栏只放最短的那个地名, 免得被截成 "…"
      const name = S.place ? (S.place.brief || S.place.display || S.place.name) : '';
      const head = compassText(S.viewHeading);
      D.placeLabel.textContent = name ? name + ' · ' + head : head;
    }
  }

  // ================================================================ 小人（两个角色位）

  // 街景里: 你在中间, AI 走在你左后方半步 (小一点 + 脚略高 = 离得远一点)
  const STREET_LAYOUT = {
    you: { xPct: 50, feetPct: 0.86, height: 0.20 },
    ai: { xPct: 30, feetPct: 0.845, height: 0.183 }
  };
  // 码头页: 两个人站在木栈道上等出发
  const DECK_LAYOUT = {
    you: { xPct: 43, feetPct: 0.925, height: 0.105 },
    ai: { xPct: 56, feetPct: 0.915, height: 0.10 }
  };

  function renderSprite(slot) {
    const img = slot === 'ai' ? D.spriteAiImg : D.spriteImg;
    const pack = S.packs[slot];
    if (!img || !pack) return;
    const dir = S.spriteDir;
    const walking = S.spriteWalking;
    let frames = walking ? ((pack.walk && pack.walk[dir]) || []) : [];
    let bob = false;
    if (!frames.length) {
      const idleUrl = pack.idle && pack.idle[dir];
      if (!idleUrl) return;
      // 没有走路帧 → 拿站立图做轻微上下起伏。
      // (用户只画 4 张也能走起来, 不用逼人画 12 张)
      frames = [idleUrl];
      bob = walking;
    }
    const idx = walking && !bob ? (S.spriteFrame % frames.length) : 0;
    const url = frames[idx];
    if (!url) return;
    if (img.getAttribute('src') !== url) img.setAttribute('src', url);
    img.classList.toggle('is-bob', bob);
    if (!bob) {
      img.style.transform = walking ? 'scale(' + WALK_SCALE + ')' : 'scale(1)';
    } else {
      // 起伏动画自己控制 transform, 行内 transform 得让位
      img.style.transform = '';
    }
  }

  function renderAllSprites() {
    renderSprite('you');
    renderSprite('ai');
  }

  /** 把两个小人摆到当前场景该在的位置（街景用视口, 码头用画框） */
  let spriteLayoutRetry = 0;
  function layoutSprites() {
    const inDeck = S.screen === 'deck';
    const layout = inDeck ? DECK_LAYOUT : STREET_LAYOUT;
    const host = inDeck ? D.deckFrame : D.photoWrap;
    if (!host) return;

    const baseW = inDeck ? (D.deckFrame ? D.deckFrame.clientWidth : window.innerWidth) : window.innerWidth;
    const baseH = inDeck ? (D.deckFrame ? D.deckFrame.clientHeight : window.innerHeight) : window.innerHeight;

    // 场景还没显示出来（display:none）时量不到尺寸, clientHeight 是 0,
    // 直接用 0 算会把小人生成成 0x0（码头页曾经整个看不见）。下一帧再试。
    if (baseH <= 0) {
      if (spriteLayoutRetry < 5) {
        spriteLayoutRetry++;
        requestAnimationFrame(() => layoutSprites());
      }
      return;
    }
    spriteLayoutRetry = 0;

    ['you', 'ai'].forEach(function (slot) {
      const box = slot === 'ai' ? D.spriteAi : D.sprite;
      if (!box) return;
      if (box.parentNode !== host) host.appendChild(box);
      const cfg = layout[slot];
      const h = Math.round(baseH * cfg.height);
      const w = Math.round(h * (192 / 304));
      box.style.width = w + 'px';
      box.style.height = h + 'px';
      box.style.left = cfg.xPct + '%';
      // 脚落在 feetPct 那条线上（画布底部到脚还有 8px, 算回去）
      const feetY = baseH * cfg.feetPct;
      box.style.bottom = Math.round(baseH - feetY - (8 / 304) * h) + 'px';
      box.style.transform = 'translateX(-50%)';
    });
  }

  function setSpriteWalking(on) {
    if (S.spriteWalking === !!on) return;
    S.spriteWalking = !!on;
    if (on) {
      S.spriteFrame = 0;
      if (S.spriteTimer) clearInterval(S.spriteTimer);
      S.spriteTimer = setInterval(() => {
        S.spriteFrame = (S.spriteFrame + 1) % 3;
        renderAllSprites();
      }, WALK_FRAME_MS);
    } else {
      if (S.spriteTimer) { clearInterval(S.spriteTimer); S.spriteTimer = null; }
      S.spriteFrame = 0;
    }
    renderAllSprites();
  }

  /**
   * 小人朝向: 相对当前这张照片自己的拍摄朝向。
   *   同向   → 'up'   (背对镜头, 往画面深处走, 跟街景里的 Pegman 一个意思)
   *   偏右   → 'right'
   *   反向   → 'down' (面对镜头)
   *   偏左   → 'left'
   */
  function updateSpriteDir() {
    const photoHeading = S.current ? num(S.current.heading) : null;
    if (photoHeading === null) return;
    const rel = angleDelta(S.viewHeading, photoHeading);
    let dir;
    if (rel >= -45 && rel <= 45) dir = 'up';
    else if (rel > 45 && rel <= 135) dir = 'right';
    else if (rel > 135 || rel <= -135) dir = 'down';
    else dir = 'left';
    if (dir !== S.spriteDir) {
      S.spriteDir = dir;
      renderAllSprites();
    }
  }

  // ================================================================ 街景 · 动作

  async function searchPlace(rawText) {
    const q = String(rawText || '').trim();
    if (!q) { setDeckStatus('先写一个地名，比如「巴黎 凯旋门」。', true); return; }
    if (S.busy) return;
    S.busy = true;
    setDeckStatus('正在找「' + q + '」……');
    try {
      const res = await api('geocode', { q: q });
      const hit = (res.results && res.results[0]) || null;
      if (!hit) { setDeckStatus('没找到「' + q + '」，换个说法试试。', true); return; }
      const lat = num(hit.lat);
      const lng = num(hit.lon);
      if (lat === null || lng === null) { setDeckStatus('这个地点没有坐标。', true); return; }
      const shortName = shortPlaceName(hit.display_name, q);
      S.place = {
        name: shortName,
        display: shortName,
        brief: String(shortName).split(' · ')[0] || shortName,
        full: hit.display_name || q,
        country: (hit.address && hit.address.country) || '',
        lat: lat,
        lng: lng
      };
      S.anchor = { lat: lat, lng: lng };
      S.viewHeading = 0;
      S.current = null;
      S.failedVariants = {};
      showCard(false);
      enterStreet();
      setStreetStatus('到了：' + S.place.display);
      await loadPhotos(true);
    } catch (e) {
      setDeckStatus('找地点失败：' + ((e && e.message) || e), true);
    } finally {
      S.busy = false;
    }
  }

  async function loadPhotos(firstLoad) {
    if (!S.anchor) return;
    try {
      const res = await api('photos', {
        lat: S.anchor.lat,
        lng: S.anchor.lng,
        radius: RADIUS
      });
      S.photos = res.data || [];
      if (!S.photos.length) {
        if (firstLoad) setStreetStatus('这里没有街景照片。换个地方，或者往旁边挪一点。', true);
        return;
      }
      if (S.current && !S.photos.some((p) => p.id === S.current.id)) S.current = null;
      if (!S.current) {
        // 第一眼: 挑一个【有图】的方向
        const ranked = S.photos
          .filter(hasAnyImage)
          .map((p) => ({ p, diff: angleDiff(num(p.heading) || 0, S.viewHeading) }))
          .sort((a, b) => a.diff - b.diff);
        if (ranked.length) S.viewHeading = num(ranked[0].p.heading) || 0;
        S.current = pickPhoto(S.viewHeading);
      } else {
        S.current = pickPhoto(S.viewHeading) || S.current;
      }
      renderPhoto();
      updateSpriteDir();
      // ⚠️ 走路时 loadPhotos 也会被调 —— 这时候【不要】改状态栏,
      //   否则"往前走 X 米"刚显示就被"这一带有 N 张"顶掉了。
      if (firstLoad) setStreetStatus('这一带有 ' + S.photos.length + ' 张街景照片。');
    } catch (e) {
      setStreetStatus('取街景失败：' + ((e && e.message) || e), true);
    }
  }

  function setHeading(deg) {
    S.viewHeading = normDeg(deg);
    const next = pickPhoto(S.viewHeading);
    if (next) S.current = next;
    renderPhoto();
    updateSpriteDir();
  }

  function turn(delta) { setHeading(S.viewHeading + delta); }

  /** 往前走一步: 取【前方】最近的一张（不是最远的那张, 否则一步就跨半条街） */
  function stepForward() {
    if (!S.anchor) { setStreetStatus('先搜一个地方。', true); return false; }

    const pool = S.photos.map((p) => {
      const h = num(p.heading);
      const lat = num(p.lat);
      const lng = num(p.lng);
      if (h === null || lat === null || lng === null) return null;
      if (!hasAnyImage(p)) return null;
      return {
        p: p, h: h, lat: lat, lng: lng,
        dist: distanceMeters(S.anchor.lat, S.anchor.lng, lat, lng),
        diff: angleDiff(h, S.viewHeading)
      };
    }).filter(Boolean).filter((x) => x.dist >= 4);

    if (!pool.length) return false;

    let pick = pool.filter((x) => x.diff <= FORWARD_THRESHOLD);
    if (!pick.length) pick = pool;
    if (!pick.length) return false;
    pick.sort((a, b) => (a.dist - b.dist) || (a.diff - b.diff));

    const target = pick[0];
    S.anchor = { lat: target.lat, lng: target.lng };
    S.current = target.p;
    renderPhoto();
    updateSpriteDir();
    setStreetStatus('往前走 ' + Math.round(target.dist) + ' 米，' + compassText(S.viewHeading) + '。');
    return true;
  }

  /** 按住前进: 连着走。走不动了就停。 */
  function startHoldWalk() {
    if (S.walking) return;
    S.walking = true;
    if (D.forward) D.forward.classList.add('is-walking');
    setSpriteWalking(true);
    const tick = () => {
      if (!S.walking) return;
      const ok = stepForward();
      if (!ok) {
        stopHoldWalk();
        setStreetStatus('前面没路了，转转头看看别处。', true);
        return;
      }
      // 顺手把这一带的新照片拉进来, 连着走才不断粮
      loadPhotos(false);
    };
    tick();
    S.holdTimer = setInterval(tick, HOLD_STEP_MS);
  }

  function stopHoldWalk() {
    S.walking = false;
    if (S.holdTimer) { clearInterval(S.holdTimer); S.holdTimer = null; }
    if (D.forward) D.forward.classList.remove('is-walking');
    setSpriteWalking(false);
  }

  // ================================================================ 问一句

  /** 按 object-fit: cover 算出【归一化】裁切框, AI 拿到的就只剩用户看到的那些像素 */
  function currentCropRect() {
    const img = D.photo;
    const wrap = D.photoWrap;
    if (!img || !wrap) return null;
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh) return null;
    const cw = wrap.clientWidth;
    const ch = wrap.clientHeight;
    if (!cw || !ch) return null;
    const scale = Math.max(cw / nw, ch / nh);
    const dispW = nw * scale;
    const dispH = nh * scale;
    const offX = (cw - dispW) / 2;
    const offY = (ch - dispH) / 2;
    let sx = Math.max(0, -offX / scale);
    let sy = Math.max(0, -offY / scale);
    const sw = Math.min(nw - sx, cw / scale);
    const sh = Math.min(nh - sy, ch / scale);
    if (!(sw > 0) || !(sh > 0)) return null;
    return { x: sx / nw, y: sy / nh, w: sw / nw, h: sh / nh };
  }

  function loadImageEl(src) {
    return new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('图片读不出来'));
      im.src = src;
    });
  }

  /** 把抓回来的整图按裁切框裁成用户看到的那一帧 */
  async function cropToFrame(dataUrl, rect, maxW) {
    const im = await loadImageEl(dataUrl);
    const iw = im.naturalWidth;
    const ih = im.naturalHeight;
    const sx = Math.round(rect.x * iw);
    const sy = Math.round(rect.y * ih);
    const sw = Math.max(1, Math.min(iw - sx, Math.round(rect.w * iw)));
    const sh = Math.max(1, Math.min(ih - sy, Math.round(rect.h * ih)));
    const scale = Math.min(1, (maxW || 1280) / sw);
    const cw = Math.max(1, Math.round(sw * scale));
    const chh = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = chh;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(im, sx, sy, sw, sh, 0, 0, cw, chh);
    return canvas.toDataURL('image/jpeg', 0.86);
  }

  function buildAskPrompt(frozen, question, recentLog) {
    const lines = [];
    lines.push('你正陪着用户在街上散步。下面这张照片，就是用户此刻眼睛看到的那一帧（实拍，不是示意图）。');
    lines.push('');
    lines.push('【地点】' + frozen.placeName);
    lines.push('【经纬度】' + frozen.lat.toFixed(5) + ', ' + frozen.lng.toFixed(5));
    lines.push('【镜头朝向】' + compassText(frozen.heading) + '（' + Math.round(frozen.heading) + '°）');
    if (recentLog && recentLog.length) {
      lines.push('【刚才聊过】');
      recentLog.slice(-4).forEach((m) => {
        lines.push((m.role === 'user' ? '用户: ' : '你: ') + String(m.text || '').slice(0, 120));
      });
    }
    lines.push('【用户问】' + question);
    lines.push('');
    lines.push('请只依据这张照片回答：看到了什么就说什么，看不清或照片里没拍到的部分，' +
      '直接说「这张照片里看不到」，不要猜测、不要编造。');
    lines.push('用中文回答，控制在 6 句以内。');
    return lines.join('\n');
  }

  async function ask(question) {
    const q = String(question || '').trim();
    if (!q) return;
    if (!S.current) { setStreetStatus('还没有画面，先搜个地方。', true); return; }
    if (S.busy) return;
    S.busy = true;

    pushLog('user', q);

    const frozen = {
      photoId: S.current.id,
      heading: S.viewHeading,
      pitch: 0,
      lat: num(S.current.lat) ?? (S.anchor ? S.anchor.lat : 0),
      lng: num(S.current.lng) ?? (S.anchor ? S.anchor.lng : 0),
      placeName: S.place ? (S.place.display || S.place.name) : '未知地点'
    };
    const rect = currentCropRect();

    setStreetStatus('正在把眼前这张画面交给 AI……');
    try {
      // 只喂【当前这张照片】自己的档位 —— 邻居照片的构图不一样, 喂错就成了「看错图」
      const candidates = imageVariants(S.current).filter((u) => !variantFailed(S.current, u));
      if (!candidates.length) throw new Error('这张照片的源图暂时取不到');
      const imgRes = await api('image', { candidates: JSON.stringify(candidates) });
      if (!imgRes || !imgRes.dataUrl) throw new Error('这张照片的源图暂时取不到');

      let dataUrl = imgRes.dataUrl;
      if (rect) {
        try {
          dataUrl = await cropToFrame(imgRes.dataUrl, rect, 1280);
        } catch (e) {
          // 裁剪失败就用原图, 至少还能问
          console.warn('[CoveWalk] 裁剪失败, 用整张原图', e);
        }
      }

      const prompt = buildAskPrompt(frozen, q, S.log.slice(0, -1));
      const ans = await askHost(dataUrl, prompt, q);
      const text = ans.text;
      const who = ans.who || S.aiName;
      pushLog('ai', text, who);
      setStreetStatus('');

      // 写回主聊天历史 —— 跟影院一个道理 (用户原话:「影院的会话就是要主聊天知道啊」)。
      // 跟主聊天框里的角色一起出门逛了一圈, 回到家聊天框里得接得上这段话,
      // 否则"一起出门"就变成两个互不相干的东西。
      postToHost({
        type: 'cove:chatMessage',
        message: { role: 'user', content: q, timestamp: Date.now(), senderName: '我' }
      });
      postToHost({
        type: 'cove:chatMessage',
        message: { role: 'assistant', content: text, timestamp: Date.now(), senderName: who }
      });
    } catch (e) {
      const msg = (e && e.message) || String(e);
      pushLog('error', '没问成：' + msg);
      setStreetStatus('没问成：' + msg, true);
    } finally {
      S.busy = false;
      renderLog();
    }
  }

  /** 请宿主代打识图（沙盒里没有主 API 的配置, 也没有识图模块） */
  function askHost(dataUrl, prompt, question) {
    return new Promise((resolve, reject) => {
      const requestId = 'ask-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
      const timer = setTimeout(() => {
        if (S.pendingAsk && S.pendingAsk.requestId === requestId) {
          S.pendingAsk = null;
          reject(new Error('宿主那边没回话（超时）'));
        }
      }, 120000);
      S.pendingAsk = {
        requestId: requestId,
        resolve: (v) => { clearTimeout(timer); S.pendingAsk = null; resolve(v); },
        reject: (e) => { clearTimeout(timer); S.pendingAsk = null; reject(e); }
      };
      postToHost({
        type: 'cove:ask',
        requestId: requestId,
        dataUrl: dataUrl,
        prompt: prompt,
        question: String(question || '')
      });
    });
  }

  function pushLog(role, text, who) {
    S.log.push({ role: role, text: String(text || ''), who: who || '' });
    renderLog();
  }

  function renderLog() {
    const box = D.askLog;
    if (!box) return;
    box.innerHTML = '';
    S.log.slice(-30).forEach((m) => {
      const el = document.createElement('div');
      el.className = 'cove-ask-msg' + (m.role === 'user' ? ' is-user' : m.role === 'error' ? ' is-error' : '');
      // 回答是谁说的 —— 换了角色陪出门, 得让人知道这句是他说的
      const prefix = (m.role === 'ai' && m.who) ? (m.who + '：') : '';
      el.textContent = prefix + m.text;
      box.appendChild(el);
    });
    box.scrollTop = box.scrollHeight;
  }

  // ================================================================ 收藏

  function loadFavorites() {
    try {
      const raw = localStorage.getItem(FAV_KEY);
      S.favorites = raw ? JSON.parse(raw) : [];
    } catch (e) { S.favorites = []; }
    if (!Array.isArray(S.favorites)) S.favorites = [];
  }

  function saveFavorites() {
    try { localStorage.setItem(FAV_KEY, JSON.stringify(S.favorites)); } catch (e) { /* ignore */ }
  }

  function toggleFavorite() {
    if (!S.current || !S.place) { setStreetStatus('先找到地方再收藏。', true); return; }
    const item = {
      name: S.place.display || S.place.name,
      lat: S.anchor.lat,
      lng: S.anchor.lng,
      heading: Math.round(S.viewHeading),
      photoId: S.current.id,
      ts: Date.now()
    };
    const idx = S.favorites.findIndex((f) => f.photoId === item.photoId);
    if (idx >= 0) {
      S.favorites.splice(idx, 1);
      setStreetStatus('已取消收藏。');
    } else {
      S.favorites.unshift(item);
      setStreetStatus('收藏了这个街角。');
    }
    saveFavorites();
    renderFavs();
  }

  function renderFavs() {
    const box = D.favList;
    if (!box) return;
    box.innerHTML = '';
    if (!S.favorites.length) {
      const empty = document.createElement('div');
      empty.className = 'cove-fav-empty';
      empty.textContent = '还没有收藏的街角。走到喜欢的地方，点一下星星。';
      box.appendChild(empty);
      return;
    }
    S.favorites.forEach((f, i) => {
      const item = document.createElement('div');
      item.className = 'cove-fav-item';
      const name = document.createElement('button');
      name.className = 'cove-fav-name';
      name.type = 'button';
      name.textContent = f.name + ' · ' + compassText(f.heading);
      name.addEventListener('click', () => restoreFavorite(f));
      const del = document.createElement('button');
      del.className = 'cove-fav-del';
      del.type = 'button';
      del.textContent = '×';
      del.addEventListener('click', () => {
        S.favorites.splice(i, 1);
        saveFavorites();
        renderFavs();
      });
      item.appendChild(name);
      item.appendChild(del);
      box.appendChild(item);
    });
  }

  async function restoreFavorite(f) {
    closePanel('cove-favs');
    S.place = { name: f.name, display: f.name, brief: String(f.name || '').split(' · ')[0] || f.name, country: '', lat: f.lat, lng: f.lng };
    S.anchor = { lat: f.lat, lng: f.lng };
    S.viewHeading = normDeg(f.heading || 0);
    S.current = null;
    S.failedVariants = {};
    enterStreet();
    setStreetStatus('回到「' + f.name + '」。');
    await loadPhotos(true);
  }

  // ================================================================ 面板

  function openPanel(id) {
    const el = $(id);
    if (el) el.hidden = false;
  }

  function closePanel(id) {
    const el = $(id);
    if (el) el.hidden = true;
  }

  // ================================================================ 小人包

  /**
   * 载入某个角色位的小人包。
   * @param {'you'|'ai'} role
   * @param {string} id  人人包 id (不传就用这个角色位当前绑定的)
   */
  async function loadPack(role, id) {
    const store = window.CoveSpriteStore;
    if (!store) return;
    const r = role === 'ai' ? 'ai' : 'you';
    // AI 那个角色位是【按角色分】的 —— 陪沈清越用沈清越的图, 陪屌哥用屌哥的图
    const packId = id || store.getRolePackId(r, r === 'ai' ? S.aiChatId : '');
    try {
      const pack = await store.loadPack(packId);
      S.packs[r] = pack;
      if (pack._urls && pack._urls.length) {
        // 下次换包的时候把旧的 objectURL 收掉
        const old = S._oldUrls && S._oldUrls[r];
        if (old) old.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } });
        S._oldUrls = S._oldUrls || {};
        S._oldUrls[r] = pack._urls;
      }
      renderAllSprites();
      renderPackList(r);
    } catch (e) {
      setStreetStatus('小人包没打开：' + ((e && e.message) || e), true);
    }
  }

  async function renderPackList(role) {
    const r = role === 'ai' ? 'ai' : 'you';
    const box = r === 'ai' ? D.packListAi : D.packListYou;
    if (!box) return;
    const store = window.CoveSpriteStore;
    if (!store) return;
    const packs = await store.listPacks();
    const chatId = r === 'ai' ? S.aiChatId : '';
    const activeId = store.getRolePackId(r, chatId);
    box.innerHTML = '';
    // 两个栏各显示各的包 —— 「你」的栏里不该冒出 AI 角色的包 (反之亦然)。
    // 老包没有 role 字段 (这个功能还没上线过), 两边都显示, 免得藏起来找不到。
    const mine = packs.filter((p) => !p.role || p.role === r);
    // AI 那栏的标题跟着当前陪走的人走
    if (r === 'ai') {
      if (D.packTitleAi) {
        D.packTitleAi.textContent = 'AI 陪走' + (S.aiName ? ' · ' + S.aiName : '');
      }
      if (D.packUploadLabelAi) {
        D.packUploadLabelAi.textContent = S.aiName
          ? '上传「' + S.aiName + '」的小人包'
          : '上传「AI」的小人包';
      }
    }

    const add = (id, name, builtin, owner) => {
      const item = document.createElement('div');
      item.className = 'cove-pack-item' + (id === activeId ? ' is-active' : '');
      const nm = document.createElement('div');
      nm.className = 'cove-pack-name';
      // 属于某个 AI 角色的包, 名字前面标一下是谁的
      // (包名本身已经带了角色名的话就别再前缀一遍, 否则「沈清越 的沈清越 的小人包」)
      let who = '';
      if (owner && owner.name && String(name).indexOf(owner.name) < 0) {
        who = owner.name + ' 的';
      }
      nm.textContent = who + name + (builtin ? '（内置）' : '');
      nm.title = nm.textContent;
      item.appendChild(nm);

      if (id !== activeId) {
        const use = document.createElement('button');
        use.className = 'cove-pack-btn';
        use.type = 'button';
        use.textContent = '用这个';
        use.addEventListener('click', () => {
          store.setRolePackId(r, id, chatId);
          loadPack(r, id);
        });
        item.appendChild(use);
      }
      if (!builtin) {
        const del = document.createElement('button');
        del.className = 'cove-pack-btn is-danger';
        del.type = 'button';
        del.textContent = '删';
        del.addEventListener('click', async () => {
          await store.deletePack(id);
          // 删掉的包如果正绑着这个角色位, 退回内置
          if (store.getRolePackId(r, chatId) === id) {
            const fallback = r === 'ai' ? store.BUILTIN_AI : store.BUILTIN_YOU;
            store.setRolePackId(r, fallback, chatId);
            await loadPack(r, fallback);
          } else {
            renderPackList(r);
          }
        });
        item.appendChild(del);
      }
      box.appendChild(item);
    };

    add(r === 'ai' ? store.BUILTIN_AI : store.BUILTIN_YOU,
      r === 'ai' ? '内置 AI 小人' : '内置小人（糖糖）', true, null);
    mine.forEach((p) => add(p.id, p.name, false, p.owner));
  }

  // ---- 指方向界面 ----------------------------------------------------------
  // 用户原话: 「自己要画12张图, 然后每个图还要按要求改名字, 再打个包, 上传?」
  // 所以这里做的是: 文件名认不出来的时候, 让他在界面上点一下方向,
  // 不用回去改文件名。四个方向各 1 张就够, 走路帧程序自己补。

  const ASSIGN_DIRS = ['down', 'up', 'left', 'right'];
  const ASSIGN_LABEL = { down: '正面', up: '背面', left: '朝左', right: '朝右' };

  /** AI 角色位的包属于「当前陪走的那位」 */
  function packOwner(r) {
    if (r !== 'ai' || !S.aiChatId) return null;
    return { kind: 'chat', id: S.aiChatId, name: S.aiName || '' };
  }

  function packBaseName(r) {
    if (r === 'ai' && S.aiName) return S.aiName + ' 的小人包';
    return r === 'ai' ? 'AI 小人包' : '我的人包';
  }

  function releaseAssignUrls() {
    const a = S.assign;
    if (!a) return;
    (a.candidates || []).forEach((c) => { try { URL.revokeObjectURL(c.url); } catch (e) { /* ignore */ } });
    S.assign = null;
  }

  function openAssign(role, label, candidates, slots, walk) {
    releaseAssignUrls();
    S.assign = {
      role: role,
      label: label,
      candidates: (candidates || []).map((f) => ({
        file: f,
        name: f.name || '图片',
        url: URL.createObjectURL(f)
      })),
      slots: slots || {},
      walk: walk || {}
    };
    renderAssign();
    openPanel('cove-assign');
  }

  function renderAssign() {
    const a = S.assign;
    if (!a) return;
    const box = D.assignList;
    if (!box) return;
    box.innerHTML = '';

    a.candidates.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'cove-assign-row';

      const thumb = document.createElement('img');
      thumb.className = 'cove-assign-thumb';
      thumb.src = c.url;
      thumb.alt = '';
      row.appendChild(thumb);

      const btns = document.createElement('div');
      btns.className = 'cove-assign-btns';
      ASSIGN_DIRS.forEach((d) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'cove-assign-btn';
        b.textContent = ASSIGN_LABEL[d];
        let on = false;
        // 只高亮「这张图当前被指到的那个方向」, 不是这一行全部按钮
        if (a.slots[d] === c.file) on = true;
        if (on) b.classList.add('is-on');
        b.addEventListener('click', () => {
          // 一张图只能占一个方向; 再点别的方向就是「挪走」
          ASSIGN_DIRS.forEach((dd) => { if (a.slots[dd] === c.file) a.slots[dd] = null; });
          a.slots[d] = c.file;
          renderAssign();
        });
        btns.appendChild(b);
      });
      row.appendChild(btns);
      box.appendChild(row);
    });

    const missing = ASSIGN_DIRS.filter((d) => !a.slots[d]);
    if (D.assignHint) {
      D.assignHint.textContent = missing.length
        ? '还差：' + missing.map((d) => ASSIGN_LABEL[d]).join('、')
        : '四个方向都齐了，点「装上」。';
      D.assignHint.classList.toggle('is-error', missing.length > 0);
    }
    if (D.assignOk) D.assignOk.disabled = missing.length > 0;
  }

  async function finishAssign() {
    const a = S.assign;
    if (!a) return;
    const store = window.CoveSpriteStore;
    if (!store) return;
    const r = a.role;

    // 把方向编码进包路径 (idle/<dir>/n.png), 复用 store 现有的认方向逻辑
    const entries = [];
    let i = 0;
    ASSIGN_DIRS.forEach((d) => {
      const f = a.slots[d];
      if (!f) return;
      i++;
      entries.push({ path: 'idle/' + d + '/' + i + '.png', blob: f });
    });
    Object.keys(a.walk || {}).forEach((d) => {
      (a.walk[d] || []).forEach((f, idx) => {
        const fr = store.detectFrame(f.webkitRelativePath || f.path || f.name);
        entries.push({ path: 'walk/' + d + '/' + (fr !== null && fr !== undefined ? fr : (idx + 1)) + '.png', blob: f });
      });
    });

    try {
      const existing = await store.listPacks();
      let name = a.label;
      let n = 1;
      while (existing.some((p) => p.name === name)) { n++; name = a.label + ' ' + n; }
      const saved = await store.savePack(name, entries, packOwner(r), r);
      store.setRolePackId(r, saved.id, r === 'ai' ? S.aiChatId : '');
      closePanel('cove-assign');
      releaseAssignUrls();
      await loadPack(r, saved.id);
      const msg = (r === 'ai' ? 'AI' : '你') + '的小人包换好了。';
      setPackStatus(msg, false); toast(msg, false);
    } catch (e) {
      const msg = '存不下：' + ((e && e.message) || e);
      setPackStatus(msg, true); toast(msg, true);
    }
  }

  /** 把一批文件收成人人包并存起来 */
  async function installPack(role, files, label) {
    const store = window.CoveSpriteStore;
    if (!store) return;
    const r = role === 'ai' ? 'ai' : 'you';
    const who = r === 'ai' ? 'AI' : '你';
    const arr = Array.prototype.slice.call(files || []);
    if (!arr.length) { setPackStatus('没读到文件。', true); toast('没读到文件。', true); return; }

    const classified = store.classify(arr);
    // AI 那套的包名跟着陪走的人走 —— 「沈清越 的小人包」
    const base = r === 'ai' ? packBaseName('ai') : (label || '我的人包');

    // 四个方向的站立图齐了吗?
    const missing = DIRS_ALL.filter((d) => !classified.idle[d]);
    if (missing.length) {
      // 认不全 → 别让用户回去改文件名, 弹「指方向」界面点一下就行
      const slots = {};
      DIRS_ALL.forEach((d) => { slots[d] = classified.idle[d] || null; });
      openAssign(r, base, arr, slots, classified.walk);
      setPackStatus('有几张没认出来，在下面点一下方向就行。');
      return;
    }

    // 全认出来了 → 直接装
    const all = [];
    DIRS_ALL.forEach((d) => {
      if (classified.idle[d]) all.push(classified.idle[d]);
      (classified.walk[d] || []).forEach((f) => all.push(f));
    });
    if (!all.length) {
      const msg = '一个都没认出来。';
      setPackStatus(msg, true); toast(msg, true);
      return;
    }
    const v = store.validate(classified);
    if (!v.ok) {
      const msg = '这个包还缺点东西：' + v.problems.join('、');
      setPackStatus(msg, true); toast(msg, true);
      return;
    }
    try {
      // 同名的包自动编号 —— 否则传三次就有三个「我的人包」, 用户分不清哪个是哪个
      const existing = await store.listPacks();
      let name = base;
      let n = 1;
      while (existing.some((p) => p.name === name)) { n++; name = base + ' ' + n; }
      const saved = await store.savePack(name, all, packOwner(r), r);
      store.setRolePackId(r, saved.id, r === 'ai' ? S.aiChatId : '');
      await loadPack(r, saved.id);
      // 走路帧缺失不拦着传 —— 缺失时程序用站立图做起伏, 照样能走
      const msg = who + '的小人包换好了。' +
        (v.warnings.length ? '（没画走路帧，走起来用上下起伏代替）' : '');
      setPackStatus(msg, false); toast(msg, false);
    } catch (e) {
      const msg = '存不下：' + ((e && e.message) || e);
      setPackStatus(msg, true); toast(msg, true);
    }
  }

  const DIRS_ALL = ['down', 'left', 'up', 'right'];

  async function handleFiles(role, fileList) {
    const arr = Array.prototype.slice.call(fileList || []);
    const zip = arr.find((f) => /\.zip$/i.test(f.name || ''));
    if (!zip) { await installPack(role, arr, role === 'ai' ? 'AI 小人包' : '我的人包'); return; }
    if (typeof window.JSZip === 'undefined') {
      setStreetStatus('ZIP 解压库没加载出来，换成选文件夹也行。', true);
      return;
    }
    try {
      const zipObj = await window.JSZip.loadAsync(zip);
      const files = [];
      const names = Object.keys(zipObj.files);
      for (const n of names) {
        const entry = zipObj.files[n];
        if (entry.dir) continue;
        if (!/\.(png|jpe?g|webp)$/i.test(n)) continue;
        const blob = await entry.async('blob');
        // 保住 zip 里的目录结构, 方向词就靠它认
        Object.defineProperty(blob, 'webkitRelativePath', { value: n });
        files.push(blob);
      }
      if (!files.length) { setPackStatus('这个 zip 里没有图片。', true); toast('这个 zip 里没有图片。', true); return; }
      await installPack(role, files, zip.name.replace(/\.zip$/i, ''));
    } catch (e) {
      setStreetStatus('zip 读不出来：' + ((e && e.message) || e), true);
    }
  }

  // ================================================================ 场景切换

  function enterStreet() {
    S.screen = 'street';
    D.deck.classList.remove('is-active');
    D.street.classList.add('is-active');
    layoutSprites();
  }

  function enterDeck() {
    stopHoldWalk();
    S.screen = 'deck';
    D.street.classList.remove('is-active');
    D.deck.classList.add('is-active');
    layoutDeck();
    layoutSprites();   // 把两个小人搬回码头画框里
  }

  // ================================================================ 宿主通信

  /**
   * 「谁陪你出门」下拉。
   * 不同用户、不同聊天对象都不一样 —— 有的用户同时有好几个 AI,
   * 跟谁出门得他自己挑, 不能替他写死一个。
   */
  function renderWhoSelect() {
    const sel = D.whoSelect;
    if (!sel) return;
    const list = S.chatOptions || [];
    sel.innerHTML = '';
    if (!list.length) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = '（没有可选的角色）';
      sel.appendChild(o);
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    const curId = S.hostChat ? S.hostChat.id : '';
    list.forEach((c) => {
      const o = document.createElement('option');
      o.value = c.id;
      // 前面加「AI ·」—— 免得看成是在挑"你自己"(画面里的糖糖/房主就是用户本人)
      o.textContent = 'AI · ' + (c.name || 'TA');
      if (c.id === curId) o.selected = true;
      sel.appendChild(o);
    });
  }

  function postToHost(msg) {
    try {
      if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*');
    } catch (e) { /* ignore */ }
  }

  /**
   * 用宿主传来的真实安全区覆盖 CSS 变量。
   * ⚠️ iframe 里 env(safe-area-inset-top) 基本返回 0 (安全区是顶层文档的概念),
   *   宿主是顶层文档 → 它量得到真值 → 由它转发给我们。
   *   覆盖后顶栏/右上角按钮(离开、齿轮)会整体让开状态栏(时间/信号)那一行。
   */
  function applySafeArea(top, bottom) {
    try {
      const root = document.documentElement;
      if (typeof top === 'number' && top > 0) root.style.setProperty('--cove-safe-top', top + 'px');
      if (typeof bottom === 'number' && bottom > 0) root.style.setProperty('--cove-safe-bottom', bottom + 'px');
    } catch (e) { /* ignore */ }
  }

  window.addEventListener('message', (e) => {
    const d = e.data || {};
    if (d.type === 'cove:init') {
      S.hostChat = d.chat || null;
      S.chatOptions = Array.isArray(d.chats) ? d.chats
        : (d.chat && Array.isArray(d.chat.chats) ? d.chat.chats : []);
      S.aiName = (S.hostChat && S.hostChat.name) ? String(S.hostChat.name) : '';
      const newChatId = (S.hostChat && S.hostChat.id) ? String(S.hostChat.id) : '';
      const changed = newChatId !== S.aiChatId;
      S.aiChatId = newChatId;
      applySafeArea(d.safeTop, d.safeBottom);
      renderWhoSelect();
      // 换了人 → 陪走的小人也换成那个角色自己的那套
      if (changed) loadPack('ai');
    } else if (d.type === 'cove:askResult') {
      if (S.pendingAsk && S.pendingAsk.requestId === d.requestId) {
        if (d.ok) S.pendingAsk.resolve({ text: String(d.text || ''), who: String(d.who || '') });
        else S.pendingAsk.reject(new Error(d.error || 'AI 没回。'));
      }
    } else if (d.type === 'cove:closed') {
      // 宿主说要收掉了
    }
  });

  // ================================================================ 绑定

  function cacheDom() {
    D.deck = $('cove-deck');
    D.street = $('cove-street');
    D.deckFrame = $('cove-deck-frame');
    D.deckStatus = $('cove-deck-status');
    D.deckHint = $('cove-deck-hint');
    D.card = $('cove-card');
    D.placeInput = $('cove-place-input');
    D.whoSelect = $('cove-who-select');
    D.go = $('cove-go');
    D.cloud = $('cove-cloud');
    D.deckGear = $('cove-deck-gear');
    D.balloon = $('cove-balloon');
    D.balloonLabel = $('cove-balloon') ? $('cove-balloon').querySelector('.cove-hotspot-label') : null;
    D.boat = $('cove-boat');
    D.photo = $('cove-photo');
    D.photoWrap = $('cove-photo-wrap');
    D.sprite = $('cove-sprite');
    D.spriteImg = $('cove-sprite-img');
    D.spriteAi = $('cove-sprite-ai');
    D.spriteAiImg = $('cove-sprite-ai-img');
    D.placeLabel = $('cove-place-label');
    D.compass = $('cove-compass');
    D.askLog = $('cove-ask-log');
    D.askInput = $('cove-ask-input');
    D.askSend = $('cove-ask-send');
    D.forward = $('cove-forward');
    D.streetStatus = $('cove-street-status');
    D.back = $('cove-back');
    D.gear = $('cove-gear');
    D.fav = $('cove-fav');
    D.favList = $('cove-fav-list');
    D.packListYou = $('cove-pack-list-you');
    D.packStatus = $('cove-pack-status');
    D.packListAi = $('cove-pack-list-ai');
    D.packTitleAi = $('cove-pack-title-ai');
    D.packUploadLabelAi = $('cove-pack-upload-label-ai');
    D.packFileYou = $('cove-pack-file-you');
    D.packFileAi = $('cove-pack-file-ai');
    D.packDirYou = $('cove-pack-dir-you');
    D.packDirAi = $('cove-pack-dir-ai');
    D.packPickDirYou = $('cove-pack-pick-dir-you');
    D.packPickDirAi = $('cove-pack-pick-dir-ai');
    D.assignList = $('cove-assign-list');
    D.assignHint = $('cove-assign-hint');
    D.assignOk = $('cove-assign-ok');
    D.exit = $('cove-exit');
  }

  function bindDeck() {
    D.go.addEventListener('click', () => {
      const v = D.placeInput.value;
      D.placeInput.value = '';
      searchPlace(v);
    });
    D.placeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const v = D.placeInput.value; D.placeInput.value = ''; searchPlace(v); }
    });
    D.placeInput.addEventListener('focus', () => startRecognition(D.placeInput));

    // 点卡片外 → 收起卡片看风景
    D.deck.addEventListener('click', (e) => {
      if (!S.cardOpen) return;
      if (e.target.closest('#cove-card')) return;
      if (e.target.closest('.cove-hotspot')) return;
      showCard(false);
    });

    // 小船: 重新展开卡片
    D.boat.addEventListener('click', (e) => {
      e.stopPropagation();
      showCard(true);
    });

    // 热气球: 语音开关
    D.balloon.addEventListener('click', (e) => {
      e.stopPropagation();
      setVoice(!S.voiceOn);
    });

    // 云朵: 收藏入口
    D.cloud.addEventListener('click', (e) => {
      e.stopPropagation();
      loadFavorites();
      renderFavs();
      openPanel('cove-favs');
    });

    // 码头页的设置入口 (上传小人包) —— 街景页的齿轮在顶栏,
    // 但从码头页不一定进得去街景页, 所以码头页也得有一个。
    if (D.deckGear) {
      D.deckGear.addEventListener('click', (e) => {
        e.stopPropagation();
        renderPackList('you');
        renderPackList('ai');
        openPanel('cove-settings');
      });
    }

    // 「谁陪你出门」: 换了人 → 告诉宿主, 宿主换人设/记忆/名字
    if (D.whoSelect) {
      D.whoSelect.addEventListener('change', () => {
        const id = D.whoSelect.value;
        if (!id) return;
        const picked = (S.chatOptions || []).filter((c) => c.id === id)[0];
        S.aiName = picked ? String(picked.name || '') : '';
        S.aiChatId = id;              // 立刻换, 不等宿主回话
        loadPack('ai');               // 陪走的小人跟着换 (每个角色各一套)
        renderPackList('ai');
        postToHost({ type: 'cove:pickChat', chatId: id });
        setDeckStatus('「' + S.aiName + '」跟你出门了。');
      });
    }

    // 离开沙盒 —— 宿主那边会把 iframe 收掉
    if (D.exit) {
      D.exit.addEventListener('click', (e) => {
        e.stopPropagation();
        postToHost({ type: 'cove:closed' });
      });
    }
  }

  function bindStreet() {
    D.back.addEventListener('click', () => enterDeck());
    D.gear.addEventListener('click', () => {
      renderPackList('you');
      renderPackList('ai');
      openPanel('cove-settings');
    });
    if (D.fav) D.fav.addEventListener('click', toggleFavorite);

    D.askSend.addEventListener('click', () => {
      const v = D.askInput.value;
      D.askInput.value = '';
      ask(v);
    });
    D.askInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const v = D.askInput.value; D.askInput.value = ''; ask(v); }
    });
    D.askInput.addEventListener('focus', () => startRecognition(D.askInput));

    // 按住前进
    const fwd = D.forward;
    const down = (e) => { e.preventDefault(); startHoldWalk(); };
    const up = () => stopHoldWalk();
    fwd.addEventListener('pointerdown', down);
    fwd.addEventListener('pointerup', up);
    fwd.addEventListener('pointercancel', up);
    fwd.addEventListener('pointerleave', up);
    fwd.addEventListener('contextmenu', (e) => e.preventDefault());

    // 拖动转头
    let dragging = false;
    let lastX = 0;
    let moved = 0;
    const wrap = D.photoWrap;
    wrap.addEventListener('pointerdown', (e) => {
      dragging = true;
      moved = 0;
      lastX = e.clientX;
      try { wrap.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      showCompass(true);
    });
    wrap.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      lastX = e.clientX;
      moved += Math.abs(dx);
      // 往右拖 = 视线往右转
      setHeading(S.viewHeading + dx * 0.32);
    });
    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      try { wrap.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      showCompass(false);
    };
    wrap.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointercancel', endDrag);
    wrap.addEventListener('pointerleave', endDrag);

    // 面板关闭
    document.querySelectorAll('[data-close]').forEach((b) => {
      b.addEventListener('click', () => closePanel(b.getAttribute('data-close')));
    });
    ['cove-settings', 'cove-favs', 'cove-assign'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('click', (e) => {
        if (e.target === el) { closePanel(id); if (id === 'cove-assign') releaseAssignUrls(); }
      });
    });

    // 「指方向」面板: 点「装上」才真的存
    if (D.assignOk) {
      D.assignOk.addEventListener('click', () => { finishAssign(); });
    }

    // 上传小人包 (两个角色位各一套)
    [['you', D.packFileYou, D.packDirYou, D.packPickDirYou],
     ['ai', D.packFileAi, D.packDirAi, D.packPickDirAi]].forEach(function (cfg) {
      const role = cfg[0];
      const fileEl = cfg[1];
      const dirEl = cfg[2];
      const pickEl = cfg[3];
      if (fileEl) {
        fileEl.addEventListener('change', (e) => { handleFiles(role, e.target.files); e.target.value = ''; });
      }
      if (pickEl && dirEl) {
        pickEl.addEventListener('click', () => dirEl.click());
        dirEl.addEventListener('change', (e) => { handleFiles(role, e.target.files); e.target.value = ''; });
      }
    });

    // 街景图挂了 → 换下一档, 全挂了换一张同朝向的
    let altTries = 0;
    D.photo.addEventListener('error', () => {
      const cur = D.photo.getAttribute('src');
      if (S.current) markVariantFailed(S.current, cur);
      const variants = imageVariants(S.current).filter((u) => !variantFailed(S.current, u));
      if (variants.length) {
        D.photo.setAttribute('src', variants[0]);
        return;
      }
      if (altTries < 4) {
        altTries += 1;
        const alt = pickAlternatePhoto();
        if (alt) {
          S.current = alt;
          const av = imageVariants(alt).filter((u) => !variantFailed(alt, u));
          if (av.length) { D.photo.setAttribute('src', av[0]); updateSpriteDir(); return; }
        }
      }
      setStreetStatus('这张照片的源图暂时取不到，换个方向看看。', true);
    });
    D.photo.addEventListener('load', () => { altTries = 0; D.photo.classList.add('is-on'); });
  }

  function showCompass(on) {
    if (!D.compass) return;
    D.compass.textContent = compassText(S.viewHeading);
    D.compass.classList.toggle('is-on', !!on);
    if (!on) {
      clearTimeout(showCompass._t);
      showCompass._t = setTimeout(() => { D.compass.classList.remove('is-on'); }, 1200);
    }
  }

  // ================================================================ 启动

  function boot() {
    cacheDom();
    loadFavorites();
    bindDeck();
    bindStreet();
    // 必须先让码头页显示出来, 不然量不到画框尺寸（display:none 时 clientHeight = 0）
    D.deck.classList.add('is-active');
    layoutDeck();
    layoutSprites();

    const store = window.CoveSpriteStore;
    if (store) {
      loadPack('you', store.getRolePackId('you'));
      // AI 那套按当前陪走的角色来取 (没选就先用内置, cove:init 到了会再取一次)
      loadPack('ai');
    }

    window.addEventListener('resize', () => { layoutDeck(); layoutSprites(); });
    window.addEventListener('orientationchange', () => { layoutDeck(); layoutSprites(); });

    // 退出: 告诉宿主把 iframe 收掉 (影院踩过「只剩 iframe 盖住整屏」的坑)
    window.addEventListener('pagehide', () => postToHost({ type: 'cove:closed' }));

    postToHost({ type: 'cove:ready' });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 调试用
  window.coveWalk = {
    state: S,
    search: searchPlace,
    walk: stepForward,
    ask: ask,
    turn: turn,
    favorites: () => S.favorites.slice()
  };
})();
