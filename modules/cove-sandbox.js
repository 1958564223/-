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
  // 【能不能连着走】的两个判据 (实测出来的, 不是拍的)
  const SI_GAP_MAX = 3;          // sequenceIndex 差 <= 3 才算接得上 (真实数据偶尔缺 1~2 帧)
  const STEP_MAX_M = 150;        // 相邻两帧真实距离 <= 150 米才走一步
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
    photos: [],              // 落点附近的种子照片 (用来建方向表)
    // 【路线】2026-12-01: 以前只在半径内按朝向挑一张, 能看的画面就 1~2 张。
    //   真实数据里一条序列 (sequence) 就是一次连续行车拍摄: 东京那条 3507 帧 / 62 公里,
    //   巴黎 982 帧 / 18.7 公里。改成【沿序列走】才谈得上"旅游"。
    route: {
      seqId: null,           // 当前所在序列
      frames: [],            // 当前序列已加载的帧
      idx: 0,                // 当前是第几帧
      nextPage: 2,           // 下一��要拉的页 (每页 100 帧)
      done: false,           // 序列是不是已经到头
      loading: false,        // 正在拉下一页
      cache: {},             // seqId -> { frames, nextPage, done, loading }
      dirs: [],              // 方向表: [{ seqId, heading, dist, photo }]
      walked: 0              // 已经走了多少米
    },
    current: null,           // 当前显示的那张
    failedVariants: {},      // { photoId: { url: true } } 已经挂掉的档位
    prefetchTimer: null,     // 停稳后预取高清原图的定时器
    prefetched: null,        // { photoId, dataUrl } 预取好的高清原图
    prefetchJob: null,       // { photoId, promise } 正在拉的那张 (发问时可以等它)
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
    logCollapsed: false,     // 聊天记录是不是收起来了 (用户要求能折叠, 别一直挡着画面)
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

  /**
   * 同源代理的通用拼法 (2026-12-04)。
   * 别的模块 (景点浏览) 走【同一套 hostname 规则】挑自己的那条路:
   *   Vercel  → /api/<name>-proxy
   *   Netlify → /.netlify/functions/<name>-proxy
   * 本地 (localhost / 127.0.0.1) 走 Vercel 那条 —— 本地没起 Netlify dev。
   */
  function proxyEndpointFor(name) {
    let vercel = false;
    try {
      const host = String(window.location.hostname || '').toLowerCase();
      vercel = host.endsWith('.vercel.app') || host === 'vercel.app' ||
               host === 'localhost' || host === '127.0.0.1';
    } catch (e) { /* ignore */ }
    return (vercel ? '/api/' : '/.netlify/functions/') + name + '-proxy';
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
    else if (S.screen === 'sight' && window.CoveSight && window.CoveSight.status) {
      window.CoveSight.status(msg, isError);
    } else setStreetStatus(msg, isError);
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

  /**
   * 给 AI 识图用的图片档位 —— 清晰度优先。
   *
   * ⚠️ 坑 (2026-12-01 实测): 2016/2017 年的老序列, API 返回的
   *    imageLthUrl / imageProcUrl / imageThUrl 三个字段【全是 HTTP 500】,
   *    但自己按 filepath + storage 拼出来的地址【全部 200】。
   *    原来把坏的字段排在第一个, 代理每张图都要先试一次 500 才找到能用的,
   *    而且最后拿到的是 lth (中清), AI 看到的细节不够。
   *    → 自己拼的地址排前面, proc 档 (原图级, 实测 658KB) 优先。
   */
  function imageVariants(photo) {
    if (!photo) return [];
    const out = [];
    const add = (u) => { if (u && out.indexOf(u) === -1) out.push(u); };
    add(constructImageUrl(photo, 'proc'));
    add(constructImageUrl(photo, 'lth'));
    add(photo.imageProcUrl);
    add(photo.imageLthUrl);
    add(constructImageUrl(photo, 'th'));
    add(photo.imageThUrl);
    const fu = photo.fileurlProc || photo.fileurl || '';
    if (fu) ['proc', 'lth', 'th', 'full'].forEach((p) => add(fu.replace('{{sizeprefix}}', p)));
    return out;
  }

  /** 屏幕显示用的档位 —— 体积小加载快 (lth 约 100-170KB, th 约 6KB) */
  function thumbVariants(photo) {
    if (!photo) return [];
    const out = [];
    const add = (u) => { if (u && out.indexOf(u) === -1) out.push(u); };
    add(constructImageUrl(photo, 'lth'));
    add(constructImageUrl(photo, 'th'));
    add(photo.imageLthUrl);
    add(photo.imageThUrl);
    const fu = photo.fileurlProc || photo.fileurl || '';
    if (fu) ['lth', 'th'].forEach((p) => add(fu.replace('{{sizeprefix}}', p)));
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

  // ⚠️ 2026-12-02: 画框不再按固定比例缩放了 —— 改成【铺满整屏 + 背景图 cover 裁两侧】。
  //   原因(用户): 「本来我背景图画的时候，标题在最上面的，现在挪中间了」
  //   背景图 1024x1792 (0.571) 比手机屏幕 (~0.46) 宽, 按原比例只能铺到 693 高,
  //   剩下的 151px 只能靠一条天空/草地补 —— 补在顶上就把标题压到中间, 补在底下就多一条绿边。
  //   铺满 + 裁两侧是唯一"标题在最上面、又没边"的做法。尺寸完全交给 CSS (inset: 0)。
  //   ⚠️ 竖向是 1:1 的 (cover 按高度缩放), 所以所有百分比坐标的【y 不用改, x 要按裁切换算】。
  function layoutDeck() {
    const frame = D.deckFrame;
    if (!frame) return;
    // 尺寸由 CSS 的 inset:0 决定; 这里只兜底防止某些 WebView 的 100% 解析异常
    if (!frame.clientWidth || !frame.clientHeight) {
      frame.style.width = '100%';
      frame.style.height = '100%';
    }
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
  /* 【已删】旧的 pickPhoto(heading): 在半径内按拍摄朝向挑一张。
     这就是"只能看到 1~2 张画面"的根源 —— 一条序列几千帧, 它只取了其中一张。
     现在由 buildDirections() + loadRoute() 接管。 */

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
    // 全景模式: 画面画在 canvas 上, <img> 保持空白 (否则会把球面盖住)
    if (window.CovePanoStreet && window.CovePanoStreet.isPanoMode()) {
      window.CovePanoStreet.syncLabel();
      return;
    }
    const img = D.photo;
    if (!img) return;
    const photo = S.current;
    if (!photo) {
      img.classList.remove('is-on');
      img.removeAttribute('src');
      return;
    }
    // 显示用小一号的档位 (lth 约 100-170KB), proc 那种原图留给 AI 识图用
    const variants = thumbVariants(photo).filter((u) => !variantFailed(photo, u));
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
  // 码头页: 两个人站在岸边等出发
  // ⚠️ 2026-12-02 换背景 (deck-river.png) 时改过: 旧图底部是木栈道, 两个人站中间 (43%/56%) 正好;
  //   新图底部正中是【河面】, 草只长在左下 / 右下两块岸上 —— 站原来的位置就是站在水里。
  //   现在挪到左边那块草岸。x 值按"背景图 cover 裁掉两侧 9.56%"换算过:
  //   图上 x%=15 / 24.5% → 屏幕上 (x-9.56)/0.8088 = 6.7% / 18.5%。y 不用换 (竖向 1:1)。
  const DECK_LAYOUT = {
    you: { xPct: 6.7, feetPct: 0.965, height: 0.105 },
    ai: { xPct: 18.5, feetPct: 0.958, height: 0.10 }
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

  // ================================================================ 街景 · 搜索与路线
  //
  // 【为什么改成"沿序列走"】(2026-12-01)
  //   原来只在落点半径 200 米内, 按拍摄朝向挑一张照片 —— 所以永远只能看到 1~2 张画面,
  //   用户反馈「东京就两张图」「凯旋门也只有一张图, 这没办法旅游」。
  //   实际数据里: 一条序列 (sequenceId) = 一次连续行车拍摄, 东京有一条 3507 帧 / 62 公里,
  //   巴黎 982 帧 / 18.7 公里, 北京 1440 帧 / 32 公里。半径内那十几张只是这条路上的一小口。
  //   → 现在: 半径内的照片用来建【方向表】(每个方向一条路), 走的时候沿序列一帧一帧往前。

  /**
   * 在某个点周围找街景照片。
   * KartaView 的 radius 上限 200 米, 所以中心点没数据时往东南西北各挪 ~150 米再查,
   * 免得「故宫正门没拍到」这种落点偏差把整段路堵死。
   */
  async function fetchNearby(lat, lng) {
    const spots = [
      { lat: lat, lng: lng },
      { lat: lat + 0.0014, lng: lng },
      { lat: lat - 0.0014, lng: lng },
      { lat: lat, lng: lng + 0.0019 },
      { lat: lat, lng: lng - 0.0019 }
    ];
    const out = [];
    const seen = {};
    for (const sp of spots) {
      try {
        const res = await api('photos', { lat: sp.lat, lng: sp.lng, radius: RADIUS });
        (res.data || []).forEach((p) => {
          const k = String(p.id);
          if (!seen[k]) { seen[k] = true; out.push(p); }
        });
      } catch (e) { /* 单个点查不到不算失败 */ }
      if (out.length >= 10) break;
    }
    return out;
  }

  /** 照片在它所属序列里的序号 (接口给的是字符串) */
  function siOf(photo) {
    const v = num(photo && photo.sequenceIndex);
    return v === null ? null : Math.round(v);
  }

  /** 把落点附近的种子照片按序列分组 —— 一条序列 = 一个方向 = 一条能走的路 */
  function buildDirections(seeds, lat, lng) {
    const groups = {};
    (seeds || []).forEach((p) => {
      const sid = p.sequenceId;
      const plat = num(p.lat);
      const plng = num(p.lng);
      if (!sid || plat === null || plng === null) return;
      // ⚠️ 有些序列【整条都没有图】(实测巴黎的 14858 / 47868: 400 帧的 filepath 全是空的,
      //   图片 URL 字段也全空 —— 这批照片在 KartaView 上根本调不出画面)。
      //   拐进这种街 = 画面一片空白 + AI 永远拿不到图, 直接剔掉。
      if (!hasAnyImage(p)) return;
      const d = distanceMeters(lat, lng, plat, plng);
      const h = num(p.heading);
      const g = groups[sid];
      // 同一条序列取离落点最近的那一帧当代表
      if (!g || d < g.dist) {
        groups[sid] = {
          seqId: sid, heading: h === null ? null : h, dist: d,
          photo: p, si: siOf(p)
        };
      }
    });
    return Object.keys(groups).map((k) => groups[k]).sort((a, b) => a.dist - b.dist);
  }

  /** 某条序列的本地缓存 (帧表 + 已拉过的页) */
  function routeEntry(seqId) {
    const r = S.route;
    let entry = r.cache[seqId];
    if (!entry) {
      entry = r.cache[seqId] = {
        frames: [],        // 已合并的全部帧 (按 sequenceIndex 排好序)
        pages: {},        // page 号 → 那一页的帧
        pageOf: {},       // 帧 id → 这一帧是从第几页来的 (乱序序列里靠它精确回跳)
        loading: {},      // page 号 → 正在拉的 promise
        nextPage: 1,
        done: false
      };
    }
    return entry;
  }

  /**
   * 拉一页序列帧。
   * ⚠️⚠️ KartaView 的分页【顺序是乱的】—— 实测巴黎序列 8782 的第 1 页给的是
   *    0,1,...,18,50,19,51,20,52 这种交织顺序, 一页 100 帧横跨 si 0~1151。
   *    所以每一页拉回来都必须【按 sequenceIndex 重排】再用,
   *    否则相邻数组元素会隔 2 公里 → 出现"往前走 2164 米"这种鬼话。
   */
  async function pullPage(seqId, page) {
    const entry = routeEntry(seqId);
    if (!page || page < 1) return [];
    if (entry.pages[page]) return entry.pages[page];
    if (entry.loading[page]) return entry.loading[page];

    const job = (async () => {
      let data = [];
      try {
        const res = await api('sequence', { id: seqId, page: page });
        data = (res.data || []).slice();
      } catch (e) { data = []; }
      data.sort((a, b) => {
        const x = siOf(a), y = siOf(b);
        return (x === null ? 0 : x) - (y === null ? 0 : y);
      });
      entry.pages[page] = data;
      // 记下每一帧是从哪一页来的 —— 乱序序列里 sequenceIndex 算不出页码,
      // 收藏要精确回到同一张, 只能记住"它在哪一页"
      data.forEach((f) => { entry.pageOf[String(f.id)] = page; });
      if (data.length < 100) entry.done = true;      // 不足一整页 = 这条序列到头了
      entry.nextPage = Math.max(entry.nextPage || 1, page + 1);

      // 合并进总表: 按 sequenceIndex 排序 + 按 id 去重
      const seen = {};
      const all = entry.frames.concat(data);
      all.sort((a, b) => {
        const x = siOf(a), y = siOf(b);
        return (x === null ? 0 : x) - (y === null ? 0 : y);
      });
      entry.frames = all.filter((f) => {
        const k = String(f.id);
        if (seen[k]) return false;
        seen[k] = true;
        return true;
      });
      if (S.route.seqId === seqId) {
        S.route.frames = entry.frames;
        S.route.nextPage = entry.nextPage;
        S.route.done = entry.done;
      }
      return data;
    })();

    entry.loading[page] = job;
    try { return await job; } finally { delete entry.loading[page]; }
  }

  /** 相邻两帧能不能连着走 (序号接得上 + 距离不离谱) */
  function canStep(a, b) {
    if (!a || !b) return false;
    const sa = siOf(a), sb = siOf(b);
    if (sa === null || sb === null) return false;
    if (Math.abs(sb - sa) > SI_GAP_MAX) return false;
    const d = distanceMeters(num(a.lat), num(a.lng), num(b.lat), num(b.lng));
    return d > 0 && d <= STEP_MAX_M;
  }

  /**
   * 把已加载的帧切成【连续段】。
   * 有些序列中间整段缺失 (实测 si 99 直接跳到 600, 差 1 公里多), 那些地方走不通。
   */
  function routeRuns(entry) {
    const frames = entry.frames || [];
    const runs = [];
    let cur = [];
    for (let i = 0; i < frames.length; i++) {
      if (!cur.length) { cur.push(i); continue; }
      if (canStep(frames[cur[cur.length - 1]], frames[i])) cur.push(i);
      else { runs.push(cur); cur = [i]; }
    }
    if (cur.length) runs.push(cur);
    return runs;
  }

  /** 挑一段能走的: 离参照点最近、且帧数够 (调不出画面的帧不算数) */
  function pickRun(entry, refLat, refLng, minLen) {
    const need = minLen || 6;
    let best = null;
    routeRuns(entry).forEach((run) => {
      if (run.length < need) return;
      let near = -1, nearD = Infinity;
      run.forEach((i) => {
        const f = entry.frames[i];
        if (!hasAnyImage(f)) return;      // 没画面的帧不能当落脚点
        const d = distanceMeters(refLat, refLng, num(f.lat), num(f.lng));
        if (d < nearD) { nearD = d; near = i; }
      });
      if (near < 0) return;
      if (!best || nearD < best.dist) {
        best = { run: run, near: near, dist: nearD, len: run.length };
      }
    });
    return best;
  }

  /**
   * 切到某条序列并定位到参照点附近。
   * 关键: 种子帧可能在第 1694 帧 (首页只有 0~99 帧) —— 靠 sequenceIndex
   * 直接算出它在哪一页, 【一跳到位】, 不用从头翻页。
   */
  async function loadRoute(seqId, ref) {
    const r = S.route;
    const entry = routeEntry(seqId);
    r.seqId = seqId;
    const seed = ref || {};
    const si = (seed.si !== undefined && seed.si !== null) ? seed.si : siOf(seed.photo);
    const refLat = (seed.lat !== undefined && seed.lat !== null) ? seed.lat : num(seed.photo && seed.photo.lat);
    const refLng = (seed.lng !== undefined && seed.lng !== null) ? seed.lng : num(seed.photo && seed.photo.lng);
    const startPage = (si !== null && si !== undefined) ? Math.floor(si / 100) + 1 : 1;

    await pullPage(seqId, startPage);
    let best = pickRun(entry, refLat, refLng, 6);
    // 干净序列第一页就够; 乱序序列要多拉几页才拼得出连续段
    if (!best) {
      await pullPage(seqId, startPage + 1);
      best = pickRun(entry, refLat, refLng, 6);
    }
    if (!best) {
      await Promise.all([
        pullPage(seqId, startPage + 2),
        pullPage(seqId, Math.max(1, startPage - 1))
      ]);
      best = pickRun(entry, refLat, refLng, 6);
    }
    r.frames = entry.frames;
    r.nextPage = entry.nextPage;
    r.done = entry.done;
    if (!best) { setStreetStatus('这条路取不到能走的照片。', true); return false; }
    r.idx = best.near;
    applyCurrentFrame(true);
    return true;
  }

  /**
   * 把当前帧设成画面, 并把小人的位置/朝向同步过去。
   * syncHeading: true = 视线跟着这条路走 (走路时); false = 保留用户拖出来的视线 (转头时)。
   */
  function applyCurrentFrame(syncHeading) {
    const r = S.route;
    const f = r.frames[r.idx];
    if (!f) return;
    S.current = f;
    const lat = num(f.lat), lng = num(f.lng);
    if (lat !== null && lng !== null) S.anchor = { lat: lat, lng: lng };
    const h = num(f.heading);
    if (syncHeading && h !== null) S.viewHeading = h;
    renderPhoto();
    updateSpriteDir();
    // ⚠️ 换帧了 → 之前预取的那张已经对不上号, 必须扔掉。
    //   不扔的话, 发问时会拿旧图去比对 → 对不上 → 白等一趟网络 (实测就是这么问失败的)。
    if (S.prefetched && String(S.prefetched.photoId) !== String(f.id)) S.prefetched = null;
    schedulePrefetch();
  }

  /**
   * 停稳 1.5 秒后, 把当前这一帧的【高清原图】先抓回来备着。
   * 为什么要: AI 识图用的是 proc 档 (实测 480~650KB), 得让代理现去 CDN 拉,
   *   走网慢的话要等十几秒, 聊天框那边干等着很难受。
   * 走路时画面每 430ms 就换一张 → 定时器一直被重置 → 不会触发;
   * 一停下来问话, 图已经在手上了, 发问几乎不用等。
   */
  function schedulePrefetch() {
    if (S.prefetchTimer) clearTimeout(S.prefetchTimer);
    S.prefetchTimer = setTimeout(() => {
      S.prefetchTimer = null;
      const photo = S.current;
      if (!photo || S.busy) return;
      const pid = String(photo.id);
      if (S.prefetched && String(S.prefetched.photoId) === pid) return;
      if (S.prefetchJob && S.prefetchJob.photoId === pid) return;   // 已经在拉了, 别重复
      const cands = imageVariants(photo).filter((u) => !variantFailed(photo, u));
      if (!cands.length) return;
      const job = (async () => {
        try {
          const res = await api('image', { candidates: JSON.stringify(cands) });
          // 抓的时候用户可能已经走远了 → 这张就不用了
          if (res && res.dataUrl && S.current && String(S.current.id) === pid) {
            S.prefetched = { photoId: pid, dataUrl: res.dataUrl };
            return res.dataUrl;
          }
        } catch (e) { /* 预取失败无所谓, 发问时再抓一次 */ }
        return null;
      })();
      S.prefetchJob = { photoId: pid, promise: job };
    }, 1500);
  }

  function updateRouteStatus() {
    if (window.CovePanoStreet && window.CovePanoStreet.isPanoMode()) {
      window.CovePanoStreet.writeStatus();
      return;
    }
    const r = S.route;
    const total = r.frames.length;
    const head = compassText(S.viewHeading);
    const dirCount = r.dirs.length;
    let s = '这条街有 ' + total + ' 帧照片 · ' + head;
    if (dirCount > 1) s += ' · 这儿 ' + dirCount + ' 条路可以转';
    if (r.walked >= 1) s += ' · 已走 ' + Math.round(r.walked) + ' 米';
    setStreetStatus(s);
  }

  /**
   * 搜地点 (2026-12-04 改成两条路)。
   *
   * ① 景点浏览 (新): 搜到景点直接进景点页 → 翻它的全部照片 → 让 AI 看看。
   * ② 街景 (旧): 景点页右上角「看看周围实景」才走它 —— 街景退成备用入口。
   *
   * 景点浏览失败不报错, 直接退回街景 —— 景点那套依赖 Wikimedia, 国内偶尔抽风,
   * 不该因为它把整个「出发」按钮搞死。
   */
  async function searchPlace(rawText) {
    const q = String(rawText || '').trim();
    if (!q) { setDeckStatus('先写一个地名，比如「巴黎 凯旋门」。', true); return; }
    if (S.busy) return;
    S.busy = true;
    setDeckStatus('正在找「' + q + '」……');
    try {
      if (window.CoveSight) {
        try {
          const opened = await window.CoveSight.open(q, { onStreet: streetFromSight });
          if (opened) { setDeckStatus(''); return; }
        } catch (e) {
          console.warn('[CoveWalk] 景点浏览失败, 退回街景', e);
        }
      }
      await startStreet(q);
    } catch (e) {
      setDeckStatus('找地点失败：' + ((e && e.message) || e), true);
    } finally {
      S.busy = false;
    }
  }

  /** 景点页右上角「看看周围实景」→ 回到街景流程 */
  async function streetFromSight(q) {
    if (S.busy) return;
    S.busy = true;
    try {
      await startStreet(q);
    } finally {
      S.busy = false;
    }
  }

  /** 街景流程 (原来的 searchPlace 主体) */
  async function startStreet(q) {
    const res = await api('geocode', { q: q });
    const hits = res.results || [];
    if (!hits.length) { toast('没找到「' + q + '」，换个说法试试。', true); return; }

    // 【先试 Mapillary 真 360】成功就整条走新引擎（球面转头 + 沿站走）；
    // 这个地点没有全景 → 返回 false, 继续下面的老 KartaView 流程。
    if (window.CovePanoStreet && await window.CovePanoStreet.search(hits, q)) return;

    // ⚠️ 地理编码只回一条的时候, 落点稍微偏一点就变成「这地方没图」。
    //   后端现在给 6 个候选, 挨个试, 哪个点有数据就用哪个。
    const probes = hits.slice(0, 5)
      .map((h) => ({ h: h, lat: num(h.lat), lng: num(h.lon) }))
      .filter((x) => x.lat !== null && x.lng !== null);
    if (!probes.length) { toast('这个地点没有坐标。', true); return; }

    const found = await Promise.all(probes.map(async (p) => {
      try {
        const r = await api('photos', { lat: p.lat, lng: p.lng, radius: RADIUS });
        return { p: p, photos: r.data || [] };
      } catch (e) { return { p: p, photos: [] }; }
    }));
    let best = found.filter((f) => f.photos.length).sort((a, b) => b.photos.length - a.photos.length)[0];

    // 所有候选中心点都没数据 → 对第一个候选做偏移扫描
    if (!best) {
      // ⚠️ probes 的元素是 { h, lat, lng } —— 这里以前写成 probes[0].p.lat,
      //    p 根本不存在, 于是"这地方没街景"会变成一句 TypeError 糊在用户脸上。
      const extra = await fetchNearby(probes[0].lat, probes[0].lng);
      if (extra.length) best = { p: probes[0], photos: extra };
    }
    if (!best) {
      const tried = probes.slice(0, 3)
        .map((p) => String(p.h.display_name || '').split(' · ').slice(0, 2).join(' · '));
      toast('「' + q + '」这附近没有街景照片。'
        + (tried.length ? '（试过：' + tried.join(' / ') + '）' : '')
        + '换个更具体的名字试试 —— 比如带个景点名。', true);
      return;
    }

    const hit = best.p.h;
    const lat = best.p.lat;
    const lng = best.p.lng;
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
    S.photos = best.photos;
    S.route = {
      seqId: null, frames: [], idx: 0, nextPage: 2, done: false,
      loading: false, cache: {}, dirs: [], walked: 0
    };
    showCard(false);
    enterStreet();

    const dirs = buildDirections(S.photos, lat, lng);
    S.route.dirs = dirs;
    if (!dirs.length) {
      setStreetStatus(S.photos.length
        ? '这附近的照片都调不出画面，换个地方试试。'
        : '这里没有可走的路线。换个地方试试。', true);
      return;
    }
    setStreetStatus('正在把这条街的路铺开……');
    // ⚠️ 序列的分页顺序是乱的, 有的序列光第一页拼不出连续段。
    //   所以把最近几条候选的种子页【并行】拉回来, 挑一条真能走的。
    //   实测: 东京站 10 条候选全部一步到位; 巴黎凯旋门 17 条里 8 条一步到位。
    const cands = dirs.slice(0, 6);
    await Promise.all(cands.map((d) => {
      const page = (d.si !== null && d.si !== undefined) ? Math.floor(d.si / 100) + 1 : 1;
      return pullPage(d.seqId, page);
    }));
    let chosen = null;
    cands.forEach((d) => {
      const run = pickRun(routeEntry(d.seqId), lat, lng, 6);
      if (!run) return;
      // 优先选【能走得长】的那条, 其次才看离落点近不近。
      // (只按距离挑的话, 会挑到 78 帧的短序列, 而不是 100 帧的长街)
      const score = run.len - Math.min(run.dist, 2000) / 50;
      if (!chosen || score > chosen.score) chosen = { d: d, run: run, score: score };
    });
    if (!chosen) {
      // 一条都接不起来 → 给最近的两条再各补两页 (乱序序列常常补完就通了)
      for (const d of cands.slice(0, 2)) {
        const page = (d.si !== null && d.si !== undefined) ? Math.floor(d.si / 100) + 1 : 1;
        await pullPage(d.seqId, page + 1);
        await pullPage(d.seqId, page + 2);
        const run = pickRun(routeEntry(d.seqId), lat, lng, 6);
        if (run && (!chosen || run.dist < chosen.run.dist)) chosen = { d: d, run: run };
      }
    }
    if (!chosen) {
      setStreetStatus('这附近拍的照片接不成一条路，换个地方试试。', true);
      return;
    }
    await loadRoute(chosen.d.seqId, {
      si: chosen.d.si, lat: num(chosen.d.photo.lat), lng: num(chosen.d.photo.lng)
    });
    updateRouteStatus();
  }

  /** 旧的"只拉半径内照片"流程 —— 保留给收藏恢复 / 兜底刷新用 */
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
      const dirs = buildDirections(S.photos, S.anchor.lat, S.anchor.lng);
      S.route.dirs = dirs;
      if (!dirs.length) return;
      if (!S.route.seqId || !S.route.frames.length) {
        await loadRoute(dirs[0].seqId, {
          si: dirs[0].si, lat: num(dirs[0].photo.lat), lng: num(dirs[0].photo.lng)
        });
        if (firstLoad) setStreetStatus('这一带有 ' + S.photos.length + ' 张街景照片。');
      }
    } catch (e) {
      setStreetStatus('取街景失败：' + ((e && e.message) || e), true);
    }
  }

  /**
   * 转头: 优先在【当前这条街】里找朝向对得上的帧 (近一点, 画面衔接自然),
   * 找不到再换到【别的街】—— 相当于你转过身, 看到的是对面那条路。
   */
  function setHeading(deg) {
    if (window.CovePanoStreet && window.CovePanoStreet.isPanoMode()) {
      window.CovePanoStreet.handleHeading(deg);
      return;
    }
    S.viewHeading = normDeg(deg);
    const r = S.route;

    // ① 当前街道里, 找 120 米内朝向最接近的帧
    if (r.frames.length && S.anchor) {
      let best = -1, bestScore = Infinity;
      r.frames.forEach((f, i) => {
        const h = num(f.heading);
        if (h === null) return;
        if (!hasAnyImage(f)) return;      // 调不出画面的帧不能转过去
        const d = distanceMeters(S.anchor.lat, S.anchor.lng, num(f.lat), num(f.lng));
        if (d > 120) return;
        const score = angleDiff(h, S.viewHeading) + d * 0.35;
        if (score < bestScore) { bestScore = score; best = i; }
      });
      if (best >= 0 && Math.abs(angleDiff(num(r.frames[best].heading), S.viewHeading)) < 40) {
        r.idx = best;
        applyCurrentFrame(false);
        return;
      }
    }

    // ② 换到别的街 (方向最接近、离得最近的那条)
    const dirs = r.dirs;
    if (dirs.length) {
      const cur = dirs.find((d) => d.seqId === r.seqId);
      let best = null;
      dirs.forEach((d) => {
        if (d.seqId === r.seqId) return;
        if (cur && d.heading !== null && cur.heading !== null
          && angleDiff(d.heading, cur.heading) < 25) return;   // 迟滞: 别一点点角度就跳
        const diff = d.heading === null ? 180 : angleDiff(d.heading, S.viewHeading);
        const score = diff + d.dist * 0.2;
        if (!best || score < best.score) best = { d: d, score: score, diff: diff };
      });
      if (best && best.diff <= 60) {
        loadRoute(best.d.seqId, {
          si: best.d.si, lat: num(best.d.photo.lat), lng: num(best.d.photo.lng)
        });
        setStreetStatus('转向 ' + compassText(S.viewHeading)
          + ' · 那边那条街离你 ' + Math.round(best.d.dist) + ' 米');
        return;
      }
    }

    renderPhoto();
    updateSpriteDir();
    setStreetStatus('这个方向没有拍到。左右拖一拖看看别的方向。', true);
  }

  function turn(delta) { setHeading(S.viewHeading + delta); }

  /**
   * 从当前帧往后找下一帧: 要接得上, 还得【调得出画面】——
   * 有些序列里混着没有图片地址的帧 (filepath 是空的), 停在那儿就是一片空白。
   */
  function findNextFrame(frames, idx) {
    for (let i = idx + 1; i < frames.length; i++) {
      if (!canStep(frames[i - 1], frames[i])) break;
      if (!hasAnyImage(frames[i])) continue;
      return i;
    }
    return -1;
  }

  /**
   * 往前走一步 = 沿当前序列前进一帧 (实测帧距中位 14~22 米)。
   * 走到一段的末尾 → 看看能不能接上附近另一条街; 都不能 → 才算真的到头了。
   */
  async function stepForward() {
    if (window.CovePanoStreet && window.CovePanoStreet.isPanoMode()) {
      return window.CovePanoStreet.stepForward();
    }
    const r = S.route;
    if (!r.seqId || !r.frames.length) { setStreetStatus('先搜个地方。', true); return false; }
    const entry = routeEntry(r.seqId);

    const cur = r.frames[r.idx];
    let nextIdx = findNextFrame(r.frames, r.idx);
    // 当前这张自己就没画面 → 往前挪到第一张调得出来的
    if (nextIdx < 0 && !hasAnyImage(cur)) {
      for (let i = r.idx + 1; i < r.frames.length; i++) {
        if (!canStep(r.frames[i - 1], r.frames[i])) break;
        if (hasAnyImage(r.frames[i])) { nextIdx = i; break; }
      }
    }

    // ① 下一帧接得上 → 走
    if (nextIdx >= 0) {
      const nxt = r.frames[nextIdx];
      const d = distanceMeters(num(cur.lat), num(cur.lng), num(nxt.lat), num(nxt.lng));
      r.idx = nextIdx;
      r.walked += d;
      applyCurrentFrame(true);
      setStreetStatus('往前走 ' + Math.round(d) + ' 米 · ' + compassText(S.viewHeading)
        + ' · 这条街还有 ' + (r.frames.length - r.idx) + ' 帧');
      // 快到末尾时后台预取下一页, 免得玩家走到头突然卡住
      if (r.idx >= r.frames.length - 10 && !entry.done) pullPage(r.seqId, entry.nextPage);
      return true;
    }

    // ② 接不上 → 先把后面的页拉下来看看能不能补上 (乱序序列常常补几页就接上了)
    if (!entry.done && entry.nextPage) {
      const p = entry.nextPage;
      await pullPage(r.seqId, p);
      await pullPage(r.seqId, p + 1);
      const e2 = routeEntry(r.seqId);
      r.frames = e2.frames;
      r.nextPage = e2.nextPage;
      const i2 = findNextFrame(r.frames, r.idx);
      if (i2 >= 0) {
        const c2 = r.frames[r.idx];
        const n2 = r.frames[i2];
        const d = distanceMeters(num(c2.lat), num(c2.lng), num(n2.lat), num(n2.lng));
        r.idx = i2;
        r.walked += d;
        applyCurrentFrame(true);
        setStreetStatus('往前走 ' + Math.round(d) + ' 米 · ' + compassText(S.viewHeading)
          + ' · 这条街还有 ' + (r.frames.length - r.idx) + ' 帧');
        return true;
      }
    }

    // ③ 还是接不上 → 换到相邻的街
    const next = findNextRoute();
    if (next) {
      const ok = await loadRoute(next.seqId, next.ref);
      if (ok) {
        setStreetStatus('接上旁边那条街 · ' + compassText(S.viewHeading));
        return true;
      }
    }
    return false;
  }

  /** 找一条能接上的街: 离当前末端最近、方向别差太远 */
  function findNextRoute() {
    const r = S.route;
    const tail = r.frames[r.frames.length - 1];
    if (!tail) return null;
    const tailLat = num(tail.lat), tailLng = num(tail.lng);
    const tailHead = num(tail.heading);
    if (tailLat === null || tailLng === null) return null;
    let best = null;
    (r.dirs || []).forEach((d) => {
      if (d.seqId === r.seqId) return;
      if (tailHead !== null && d.heading !== null && angleDiff(d.heading, tailHead) > 90) return;
      const dist = distanceMeters(tailLat, tailLng, num(d.photo.lat), num(d.photo.lng));
      if (!best || dist < best.dist) {
        best = {
          seqId: d.seqId, dist: dist,
          ref: { si: d.si, lat: num(d.photo.lat), lng: num(d.photo.lng) }
        };
      }
    });
    return best;
  }

  /* 【旧实现已删】以前只在半径内按朝向挑一张照片 —— 所以永远只能看到 1~2 张画面。
     现在改成沿序列走, 见上面的 stepForward()。 */

  /** 按住前进: 连着走。走不动了就停。 */
  function startHoldWalk() {
    if (S.walking) return;
    S.walking = true;
    if (D.forward) D.forward.classList.add('is-walking');
    setSpriteWalking(true);
    let busy = false;
    const tick = async () => {
      if (!S.walking) return;
      if (busy) return;              // 上一步还在拉网络, 别叠着来
      busy = true;
      let ok = false;
      try { ok = await stepForward(); } catch (e) { ok = false; }
      busy = false;
      if (!ok && S.walking) {
        stopHoldWalk();
        setStreetStatus('前面没路了，转转头看看别处。', true);
        return;
      }
      // ⚠️ 以前这里每一步都 loadPhotos(false) 重新拉一遍半径内的照片 ——
      //   现在走路是沿序列一帧一帧往前, 后面由 pullPage 预取,
      //   每步再发一次网络请求只会把步进卡得一顿一顿的。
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

  /**
   * 抓一帧给沙盒里那只桌宠看 (2026-12-02)
   *
   * 用户原话: 「这个旅行画面能不能也发给宠物的API看呢？阅后即焚那种」
   *
   * 全景和老的 KartaView 两条路都要照顾到:
   *   · 全景 → canvas 上就是用户眼睛看到的全部, 直接抓
   *   · KartaView → 【不能】直接把 <img> 画进 canvas (那是 CDN 的跨域图, 会污染
   *     画布, toDataURL 抛 SecurityError)。得走 api('image') 让代理把字节取回来,
   *     再按 cover 的裁切框裁一帧 —— 跟发问那条链路同一个办法。
   *
   * 抓不到就返回空串: 宠物照样说话, 只是看不见 —— 看图是加分项, 不是前提。
   */
  async function captureViewForPet(width) {
    const w = width || 720;
    // 景点页 (2026-12-04): 宠物也得看得见你在看什么。
    //   不然在景点页点「摸摸」, 它只能凭空说话 —— 用户原话:
    //   「我问的是它说话能进旅行社聊天框吗，还能摸摸喂食陪玩吗」。
    //   抓不到就退回街景那套 (下面), 再抓不到就是空串 —— 宠物照样说话, 只是看不见。
    if (S.screen === 'sight' && window.CoveSight && typeof window.CoveSight.currentImageDataUrl === 'function') {
      try {
        const du = await window.CoveSight.currentImageDataUrl(w);
        if (du) return du;
      } catch (e) { /* 抓不到就退下一条路 */ }
    }
    try {
      if (window.CovePanoStreet && window.CovePanoStreet.enabled()) {
        return await window.CovePanoStreet.captureForAsk(w);
      }
    } catch (e) { return ''; }

    if (!S.current) return '';
    const candidates = imageVariants(S.current).filter((u) => !variantFailed(S.current, u));
    if (!candidates.length) return '';
    try {
      const res = await api('image', { candidates: JSON.stringify(candidates) });
      let url = (res && res.dataUrl) || '';
      if (!url) return '';
      const rect = currentCropRect();
      if (rect) {
        try { url = await cropToFrame(url, rect, w); } catch (e) { /* 裁不了就用整张 */ }
      }
      return url;
    } catch (e) {
      return '';
    }
  }

  function buildAskPrompt(frozen, question, recentLog) {
    const lines = [];
    lines.push('你们正一起在街上走着。下面这张照片，就是你俩此刻眼睛看到的画面。');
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
    // ⚠️ 这里【不要】再写"请只依据这张照片回答: 看到了什么就说什么…控制在 6 句以内"。
    //   2026-12-01 用户实测: 那句话直接把模型按成了图片解说员 —— 回出来全是
    //   "画面里可以看到…""地上有…", 完全没有角色的灵魂 (用户原话: 完全是人机似的)。
    //   "别写成解说词"的规矩现在放在【系统提示】的最后一句 (宿主那边) —— 那边才是它该待的地方。
    lines.push('就像你们平时聊天那样回他。说你想说的，别替他写解说词。');
    return lines.join('\n');
  }

  async function ask(question) {
    const q = String(question || '').trim();
    if (!q) return;
    if (!S.current) { setStreetStatus('还没有画面，先搜个地方。', true); return; }
    if (S.busy) return;
    S.busy = true;

    // 提问 = 想看回答 → 记录自动展开一下 (收着的时候也得看得见)
    setLogCollapsed(false);
    pushLog('user', q);

    const panoMode = !!(window.CovePanoStreet && window.CovePanoStreet.isPanoMode());
    const frozen = {
      photoId: S.current.id,
      heading: S.viewHeading,
      pitch: panoMode ? window.CovePanoStreet.getPitch() : 0,
      lat: num(S.current.lat) ?? (S.anchor ? S.anchor.lat : 0),
      lng: num(S.current.lng) ?? (S.anchor ? S.anchor.lng : 0),
      placeName: S.place ? (S.place.display || S.place.name) : '未知地点'
    };
    // 全景模式没有"原图 + cover 裁切"这回事 —— canvas 上就是用户眼睛看到的全部
    const rect = panoMode ? null : currentCropRect();

    setStreetStatus('正在把眼前这张画面交给 AI……');
    let dataUrl = null;
    try {
      // 只喂【当前这张照片】自己的档位 —— 邻居照片的构图不一样, 喂错就成了「看错图」
      const candidates = panoMode
        ? []
        : imageVariants(S.current).filter((u) => !variantFailed(S.current, u));

      // 停稳之后已经预取过 → 直接用, 不用再等一趟网络
      const pid = String(S.current.id);
      if (panoMode) {
        // 直接从 WebGL 画布抓当前视角 (跟用户眼睛里的一模一样, 不会多也不会少)
        try { dataUrl = await window.CovePanoStreet.captureForAsk(1280); } catch (e) { dataUrl = ''; }
        if (!dataUrl) throw new Error('这一帧画面没抓到，拖一下再看');
      } else if (S.prefetched && String(S.prefetched.photoId) === pid) {
        dataUrl = S.prefetched.dataUrl;
        S.prefetched = null;
      } else if (S.prefetchJob && S.prefetchJob.photoId === pid) {
        // 预取还在路上 → 等它, 别再发一遍一样的请求
        try { dataUrl = await S.prefetchJob.promise; } catch (e) { dataUrl = null; }
        S.prefetchJob = null;
      }
      if (!panoMode && !dataUrl) {
        if (!candidates.length) throw new Error('这张照片的源图暂时取不到');
        // 现抓。KartaView 的图 CDN 时不时 500/超时 → 失败再来一次
        for (let attempt = 0; attempt < 2 && !dataUrl; attempt++) {
          try {
            const imgRes = await api('image', { candidates: JSON.stringify(candidates) });
            if (imgRes && imgRes.dataUrl) dataUrl = imgRes.dataUrl;
          } catch (e) {
            if (attempt === 0) await new Promise((r) => setTimeout(r, 1200));
          }
        }
        if (!dataUrl) throw new Error('这张照片的源图暂时取不到');
      }
      if (rect) {
        try {
          dataUrl = await cropToFrame(dataUrl, rect, 1280);
        } catch (e) {
          // 裁剪失败就用原图, 至少还能问
          console.warn('[CoveWalk] 裁剪失败, 用整张原图', e);
        }
      }

      const prompt = buildAskPrompt(frozen, q, S.log.slice(0, -1));
      const ans = await askHost(dataUrl, prompt, q, frozen.placeName);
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

  /** 请宿主代打主 API（沙盒里没有主 API 的配置） */
  function askHost(dataUrl, prompt, question, placeName) {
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
        question: String(question || ''),
        placeName: String(placeName || '')
      });
    });
  }

  /**
   * 聊天记录区有几份: 街景页一份 + 景点三屏共用一份 (body 层, 见 cove-sight-foot)。
   * 2026-12-04: 宠物说的话 (cove:petSay) 在景点屏也要看得见 → 两份都得同步。
   */
  function logWraps() {
    return Array.prototype.slice.call(document.querySelectorAll('.cove-ask-log-wrap'));
  }

  function logBoxes() {
    return Array.prototype.slice.call(document.querySelectorAll('.cove-ask-log'));
  }

  function pushLog(role, text, who) {
    S.log.push({ role: role, text: String(text || ''), who: who || '' });
    // 收着的时候来了新消息 → 窄条上的条数闪一下, 提示"有新的, 点开看"
    if (S.logCollapsed) {
      logWraps().forEach((w) => w.classList.add('has-new'));
    }
    renderLog();
  }

  /**
   * 宠物说的话 → 聊天记录里的一条 + 桌宠头顶冒个气泡 (2026-12-02)
   *
   * 【为什么】云中漫步是独立 iframe 页面, 开着的时候宿主聊天框整屏被盖住。
   *   pet-speech.js 只把话写进主聊天历史 + 重绘宿主聊天框 —— 用户在街景里
   *   一个像素都看不见 (跟影院 / 读书屋是同一个问题, 用户当时原话:
   *   「外面宠物说的话没办法刷新进图书馆的聊天框里」)。
   *   话本身已经落库了, 这里只负责【界面同步】。
   */
  function appendPetMsg(d) {
    const name = String((d && d.petName) || '').trim() || '宠物';
    const text = String((d && d.text) || '').trim();
    if (!text) return;
    pushLog('pet', text, name);
    // 沙盒里这只桌宠头顶也冒一句 (用户要"看得见它在说话")
    if (window.CompanionLayer && typeof window.CompanionLayer.say === 'function') {
      window.CompanionLayer.say(name, text);
    }
    // 聊天记录收起来时用提示条兜一下, 不然这句话等于白说
    if (S.logCollapsed && window.CompanionLayer && typeof window.CompanionLayer.toast === 'function') {
      window.CompanionLayer.toast('🐾 ' + name + '：' + text);
    }
  }

  /**
   * 聊天记录收起 / 展开。
   *
   * 2026-12-02 用户实测: "聊天记录直接覆盖在画面上越来越多, 无法收缩折叠, 就会遮挡主屏幕"
   * → 收起时整条记录藏起来, 只留上面那条窄条 (画面全露出来)。
   *
   * 2026-12-02 再改: 用户说「收起来都有点挡视线, 做成图书馆那种, 收起来聊天框在最下面」
   * → 收起时把窄条挪到屏幕最底边, 问话输入框一起让开 (读书屋 #rr-chat.collapsed
   *   也是 body + 输入框全藏, 只剩一条 header 贴底)。前进按钮留着, 靠右站。
   */
  function setLogCollapsed(collapsed) {
    S.logCollapsed = !!collapsed;
    logWraps().forEach((wrap) => {
      wrap.classList.toggle('is-collapsed', S.logCollapsed);
      if (!S.logCollapsed) wrap.classList.remove('has-new');
      const btn = wrap.querySelector('.cove-ask-log-bar');
      if (btn) btn.setAttribute('aria-expanded', S.logCollapsed ? 'false' : 'true');
    });
    syncLogCollapsedLayout();
  }

  /**
   * 把"收起"这个状态落到布局上 —— 窄条贴底 / 输入框让开 / 桌宠跟着挪。
   * ⚠️ 一条消息都没有时窄条本身是隐藏的 (is-empty), 这时候不能把输入框也藏了,
   *   否则下面整块空掉, 用户连问都问不了。
   */
  function syncLogCollapsedLayout() {
    const on = !!S.logCollapsed && S.log.length > 0;
    const box = D.street ? D.street.querySelector('.cove-bottom') : null;
    if (box) box.classList.toggle('is-log-collapsed', on);
    layoutPetBottom();
  }

  function renderLog() {
    const boxes = logBoxes();
    if (!boxes.length) return;
    const list = S.log.slice(-30);
    boxes.forEach((box) => {
      box.innerHTML = '';
      list.forEach((m) => {
        const el = document.createElement('div');
        el.className = 'cove-ask-msg'
          + (m.role === 'user' ? ' is-user'
            : m.role === 'error' ? ' is-error'
              : m.role === 'pet' ? ' is-pet' : '');
        // 回答是谁说的 —— 换了角色陪出门, 得让人知道这句是他说的
        // (宠物说的话单独一种气泡, 也要标出是哪个小家伙)
        const prefix = m.role === 'pet'
          ? ('🐾 ' + (m.who || '宠物') + '：')
          : ((m.role === 'ai' && m.who) ? (m.who + '：') : '');
        el.textContent = prefix + m.text;
        box.appendChild(el);
      });
      box.scrollTop = box.scrollHeight;
    });

    // 窄条上的条数 + 空态 (一条消息都没有时整条窄条也不占地方)
    logWraps().forEach((wrap) => {
      wrap.classList.toggle('is-empty', list.length === 0);
      const count = wrap.querySelector('.cove-ask-log-count');
      if (count) count.textContent = list.length ? String(list.length) : '';
    });
    // 有条数了才能收起成一条; 多聊几句这一坨会长高 → 桌宠跟着挪
    syncLogCollapsedLayout();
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
    // 全景收藏结构不一样 (全景图没有 sequence_id, 只能靠坐标 + 站 id 回来)
    const item = (window.CovePanoStreet && window.CovePanoStreet.enabled())
      ? window.CovePanoStreet.favoriteItem()
      : {
        name: S.place.display || S.place.name,
        lat: S.anchor.lat,
        lng: S.anchor.lng,
        heading: Math.round(S.viewHeading),
        photoId: S.current.id,
        // 存上序列 id + 帧序号 + 它来自第几页 —— 回来的时候能直接回到【同一条街】的同一张
        seqId: S.route.seqId,
        seqIndex: num(S.current.sequenceIndex),
        seqPage: (routeEntry(S.route.seqId).pageOf || {})[String(S.current.id)] || null,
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
    // 全景收藏: 新引擎自己会先探网再改 S；失败返 false → 让下面的老流程接住
    if (f.pano && window.CovePanoStreet && await window.CovePanoStreet.restore(f)) return;
    // 老收藏(非全景) → 得先把全景模式关掉, 否则 renderPhoto() 会一直短路
    if (!f.pano && window.CovePanoStreet) window.CovePanoStreet.deactivate();
    S.place = { name: f.name, display: f.name, brief: String(f.name || '').split(' · ')[0] || f.name, country: '', lat: f.lat, lng: f.lng };
    S.anchor = { lat: f.lat, lng: f.lng };
    S.viewHeading = normDeg(f.heading || 0);
    S.current = null;
    S.failedVariants = {};
    S.route = {
      seqId: null, frames: [], idx: 0, nextPage: 2, done: false,
      loading: false, cache: {}, dirs: [], walked: 0
    };
    enterStreet();
    setStreetStatus('回到「' + f.name + '」。');
    await loadPhotos(true);
    // 收藏时记了序列 id + 帧序号 + 它来自第几页 → 一跳回到【同一条街】的同一张
    if (f.seqId) {
      const si = num(f.seqIndex);
      // ⚠️ 乱序序列里 sequenceIndex 算不出页码 (第 12 页可能装着第 1162 帧也可能装着第 1409 帧),
      //   所以优先用收藏时记下的"来自第几页"; 老收藏没记这个, 才退回按序号算。
      let page = num(f.seqPage);
      if (page === null) page = (si !== null) ? Math.floor(si / 100) + 1 : 1;
      await pullPage(f.seqId, page);
      await loadRoute(f.seqId, { si: si, lat: f.lat, lng: f.lng });
      let i = S.route.frames.findIndex((x) => String(x.id) === String(f.photoId));
      if (i < 0) {
        // 这一页没有 → 前后各补一页再找 (乱序序列有可能分在隔壁页)
        await pullPage(f.seqId, page + 1);
        await pullPage(f.seqId, Math.max(1, page - 1));
        S.route.frames = routeEntry(f.seqId).frames;
        i = S.route.frames.findIndex((x) => String(x.id) === String(f.photoId));
      }
      if (i >= 0 && !hasAnyImage(S.route.frames[i])) i = -1;   // 那一帧调不出画面
      if (i < 0) {
        // 退到同一个位置附近、最近的一张调得出画面的帧
        const near = pickRun(routeEntry(f.seqId), f.lat, f.lng, 1);
        if (near) { S.route.idx = near.near; applyCurrentFrame(true); }
      } else {
        S.route.idx = i;
        applyCurrentFrame(true);
      }
    }
    updateRouteStatus();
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

  /**
   * 进景点浏览 (2026-12-04)。
   * 三个屏 (列表 / 图集 / 单图) 归 cove-sight.js 自己管, 这里只负责
   * 把码头和街景收起来, 免得两个场景叠着。
   */
  function enterSight(screen) {
    S.screen = 'sight';
    D.deck.classList.remove('is-active');
    D.street.classList.remove('is-active');
    if (window.CoveSight) window.CoveSight.show(screen || 'list');
    layoutPetBottom();
  }

  function enterStreet() {
    S.screen = 'street';
    D.deck.classList.remove('is-active');
    D.street.classList.add('is-active');
    if (window.CoveSight) window.CoveSight.hide();
    layoutSprites();
    if (window.CovePanoStreet) window.CovePanoStreet.enter();
    syncLogCollapsedLayout();
  }

  function enterDeck() {
    stopHoldWalk();
    S.screen = 'deck';
    D.street.classList.remove('is-active');
    D.deck.classList.add('is-active');
    if (window.CoveSight) window.CoveSight.hide();
    layoutDeck();
    layoutSprites();   // 把两个小人搬回码头画框里
    if (window.CovePanoStreet) window.CovePanoStreet.leave();
    layoutPetBottom();
  }

  /**
   * 把沙盒里那只桌宠抬到底部控件【上面】(2026-12-02)
   *
   * 【为什么】companion-layer.css 里桌宠默认 bottom:92px —— 影院 / 读书屋底部
   *   只有一条聊天输入, 92px 刚好。可云中漫步的街景页底部是【一整套】:
   *   聊天记录 + 问话输入 + 按住前进 + 状态栏。实测桌宠会压住「按住前进」的
   *   上半截和输入条。
   *
   * 【怎么不碰共用样式】读书屋也是这个做法 —— 它算完把值写进
   *   CSS 变量 --cx-pet-bottom (reading-sandbox.js), 共用样式一个字节都不用改。
   *   码头页量不到 (street 段是 display:none) → 去掉变量, 回到默认 92px。
   */
  function layoutPetBottom() {
    try {
      const root = document.documentElement;
      const bottom = document.querySelector('.cove-bottom');
      let h = 0;
      if (S.screen === 'street' && bottom) {
        h = bottom.getBoundingClientRect().height;
      } else if (S.screen === 'sight') {
        // 景点屏底栏 (聊天记录条 + 输入框) 也要给桌宠让位。
        // 这里顺手把高度量出来写进 --cove-sight-foot-h ——
        // 三个屏的内容靠这个变量让出位置, 聊天记录一展开就得重新量。
        const foot = document.getElementById('cove-sight-foot');
        if (foot) {
          const fh = foot.getBoundingClientRect().height;
          if (fh > 0) {
            root.style.setProperty('--cove-sight-foot-h', Math.round(fh) + 'px');
            h = fh;
          }
        }
      }
      if (h > 0) root.style.setProperty('--cx-pet-bottom', Math.round(h + 12) + 'px');
      else root.style.removeProperty('--cx-pet-bottom');
    } catch (e) { /* ignore */ }
  }

  // ================================================================ 宿主通信

  /**
   * 「谁陪你出门」下拉。
   * 不同用户、不同聊天对象都不一样 —— 有的用户同时有好几个 AI,
   * 跟谁出门得他自己挑, 不能替他写死一个。
   */
  function renderWhoSelect() {
    // 2026-12-04: 码头页那个 + 景点三屏共用底栏那个 —— 两个都要渲染, 换人时两边同步
    const sels = [D.whoSelect, D.whoSelectSight].filter(Boolean);
    if (!sels.length) return;
    const list = S.chatOptions || [];
    const curId = S.hostChat ? S.hostChat.id : '';
    sels.forEach((sel) => {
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
      list.forEach((c) => {
        const o = document.createElement('option');
        o.value = c.id;
        // 前面加「AI ·」—— 免得看成是在挑"你自己"(画面里的糖糖/房主就是用户本人)
        o.textContent = 'AI · ' + (c.name || 'TA');
        if (c.id === curId) o.selected = true;
        sel.appendChild(o);
      });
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
    } else if (d.type === 'cove:companion') {
      // 宿主把"这只宠物长什么样"下发下来了 → 沙盒自己画一份
      // (宿主那份被 display:none 了, 一个像素都进不来)
      if (window.CompanionLayer && typeof window.CompanionLayer.setPet === 'function') {
        window.CompanionLayer.setPet(d.pet || null);
      }
    } else if (d.type === 'cove:petSay') {
      appendPetMsg(d);
    } else if (d.type === 'cove:petActionResult') {
      // 宿主那边照顾完了 → 提示条在沙盒里显示 (宿主那条 toast 在 iframe 底下, 看不见)
      if (window.CompanionLayer && typeof window.CompanionLayer.toast === 'function') {
        window.CompanionLayer.toast(d.message || '');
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
    D.whoSelectSight = $('cove-sight-who-select');
    D.go = $('cove-go');
    D.cloud = $('cove-cloud');
    D.deckGear = $('cove-deck-gear');
    D.balloon = $('cove-balloon');
    D.balloonLabel = $('cove-balloon') ? $('cove-balloon').querySelector('.cove-hotspot-label') : null;
    D.boat = $('cove-boat');
    D.photo = $('cove-photo');
    D.photoWrap = $('cove-photo-wrap');
    D.pano = $('cove-pano');
    D.sprite = $('cove-sprite');
    D.spriteImg = $('cove-sprite-img');
    D.spriteAi = $('cove-sprite-ai');
    D.spriteAiImg = $('cove-sprite-ai-img');
    D.placeLabel = $('cove-place-label');
    D.compass = $('cove-compass');
    D.askLog = $('cove-ask-log');
    D.askLogWrap = $('cove-ask-log-wrap');
    D.askLogToggle = $('cove-ask-log-toggle');
    D.askLogCount = $('cove-ask-log-count');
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
    // ⚠️ 码头页那个 + 景点三屏共用底栏那个 —— 同一个逻辑, 换完两边都同步
    const onPickWho = (srcSel) => {
      const id = srcSel.value;
      if (!id) return;
      const picked = (S.chatOptions || []).filter((c) => c.id === id)[0];
      S.aiName = picked ? String(picked.name || '') : '';
      S.aiChatId = id;              // 立刻换, 不等宿主回话
      loadPack('ai');               // 陪走的小人跟着换 (每个角色各一套)
      renderPackList('ai');
      // 两个下拉框显示同一个值 (用户在景点页换的, 回码头页也得是同一个)
      [D.whoSelect, D.whoSelectSight].forEach((s) => {
        if (s && s !== srcSel) { try { s.value = id; } catch (e) { /* ignore */ } }
      });
      postToHost({ type: 'cove:pickChat', chatId: id });
      setDeckStatus('「' + S.aiName + '」跟你出门了。');
    };
    [D.whoSelect, D.whoSelectSight].forEach((sel) => {
      if (sel) sel.addEventListener('change', () => onPickWho(sel));
    });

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

    // 聊天记录: 点窄条收起 / 展开 (别一直铺在画面上挡着)
    //   2026-12-04: 窄条有两块 —— 街景页一份 + 景点三屏共用一份 (body 层)。
    //   两块共用同一个折叠状态, 所以统一用 class 选, 不按 id 绑。
    document.querySelectorAll('.cove-ask-log-bar').forEach((btn) => {
      btn.addEventListener('click', () => setLogCollapsed(!S.logCollapsed));
    });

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
    let lastY = 0;
    let moved = 0;
    const wrap = D.photoWrap;
    wrap.addEventListener('pointerdown', (e) => {
      dragging = true;
      moved = 0;
      lastX = e.clientX;
      lastY = e.clientY;
      try { wrap.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      showCompass(true);
    });
    wrap.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      moved += Math.abs(dx) + Math.abs(dy);
      // 【全景】球面转头: 横向转罗盘 + 纵向抬头低头, 手感交给引擎 (跟拖动方向是反向的)
      if (window.CovePanoStreet && window.CovePanoStreet.isPanoMode()) {
        window.CovePanoStreet.dragBy(dx, dy);
        return;
      }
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
      // ① 先换一档同图
      const variants = thumbVariants(S.current).filter((u) => !variantFailed(S.current, u));
      if (variants.length) {
        D.photo.setAttribute('src', variants[0]);
        return;
      }
      // ② 这张彻底没图 → 沿当前这条路往后跳一帧 (序列里前后帧是同一段路, 画面衔接得上)
      if (altTries < 6) {
        altTries += 1;
        const r = S.route;
        if (r.frames.length && r.idx < r.frames.length - 1) {
          r.idx += 1;
          applyCurrentFrame(true);
          return;
        }
        const alt = pickAlternatePhoto();
        if (alt) {
          S.current = alt;
          const av = thumbVariants(alt).filter((u) => !variantFailed(alt, u));
          if (av.length) { D.photo.setAttribute('src', av[0]); updateSpriteDir(); return; }
        }
      }
      setStreetStatus('这张照片的源图暂时取不到，往前走一步试试。', true);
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
    // 桌宠 + 悬浮球: 宿主为了省电把它们整套 display:none 了, 这里在 iframe 里再画一份。
    // 跟影院 / 读书屋共用 modules/companion-layer.js —— 宠物大脑始终在宿主,
    // 这一层只负责"演出"(显示/换帧/拖动/冒泡/菜单)。
    if (window.CompanionLayer && typeof window.CompanionLayer.init === 'function') {
      window.CompanionLayer.init({
        ns: 'cove',
        onPetAction: function (action) {
          // 🔴 2026-12-02 用户要求: 摸摸 / 喂食 / 陪玩 时, 顺手把【眼前这一帧】
          //   也交给宠物的 API 看一眼 —— 阅后即焚: 只跟着这一条消息走一趟,
          //   不落库、不进聊天记录 (落地在 pet-speech.js callModel 的注释里)。
          if (action === 'feed' || action === 'comfort' || action === 'play') {
            captureViewForPet(720).then((img) => {
              postToHost({ type: 'cove:petAction', action: action, image: img || '' });
            }).catch(() => {
              postToHost({ type: 'cove:petAction', action: action });
            });
            return;
          }
          postToHost({ type: 'cove:petAction', action: action });
        },
        onBallAction: function (action) { postToHost({ type: 'cove:ballAction', action: action }); }
      });
    }
    // 景点浏览 (2026-12-04 第二阶段): 景点列表 / 图集 / 单图 + 让 AI 看看。
    //   同源代理走 proxyEndpointFor('sight') —— 跟街景那条一样的 hostname 规则,
    //   Vercel → /api/sight-proxy, Netlify → /.netlify/functions/sight-proxy。
    if (window.CoveSight) {
      window.CoveSight.init({
        askHost: askHost,
        proxyEndpoint: proxyEndpointFor,
        postToHost: postToHost,
        // 聊天记录是【共用】的 —— 景点屏里 AI 的回答、宠物说的话,
        // 都写进同一份 S.log, 街景页那条窄条和景点屏那条一起显示。
        pushLog: pushLog,
        setLogCollapsed: setLogCollapsed,
        // 当前陪走角色的名字 —— 宿主答话没带 who 时用它兜底,
        // 否则前缀会空掉 (用户要的是「张怀瑾：……」而不是「AI」)
        aiName: function () { return String(S.aiName || ''); },
        onEnter: function () { enterSight('list'); },
        onLeave: function () { enterDeck(); }
      });
    }
    // Mapillary 全景引擎: 把父级的状态和回调注进去, 之后各处再短路过去
    if (window.CovePanoStreet) {
      window.CovePanoStreet.init({
        S: S, D: D,
        setStreetStatus: setStreetStatus,
        setDeckStatus: setDeckStatus,
        showCard: showCard,
        enterStreet: enterStreet,
        enterDeck: enterDeck,
        normDeg: normDeg,
        compassText: compassText,
        distanceMeters: distanceMeters,
        showCompass: showCompass,
        shortPlaceName: shortPlaceName,
        updateSpriteDir: updateSpriteDir
      });
    }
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

    window.addEventListener('resize', () => { layoutDeck(); layoutSprites(); layoutPetBottom(); });
    window.addEventListener('orientationchange', () => { layoutDeck(); layoutSprites(); layoutPetBottom(); });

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
    sights: () => (window.CoveSight ? window.CoveSight.state : null),
    favorites: () => S.favorites.slice()
  };
})();
