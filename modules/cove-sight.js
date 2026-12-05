/**
 * 云中漫步 · 景点浏览 (2026-12-04)
 * ------------------------------------------------------------------
 * 「全球景点即时视觉浏览器」的前端:
 *   搜一个地方 → 列出那附近的景点 → 点进一个 → 翻它 Commons 上的全部照片 →
 *   挑一张 → 让 AI 看看。
 *
 * 【图集策略 · 用户 2026-12-04 亲自定的】
 *   全部罗列。不按分辨率挑、不按比例挑、不做画质筛选、不做 AI 逐张审核。
 *   只挡「根本不是图片」的文件(.pdf / .ogv / .ogg —— 后端按 mime 挡)。
 *   封面用 Wikidata 的 P18 放第一张 —— 那是「这个景点长什么样」的准确性问题,
 *   不是画质偏好; 封面不参与画廊排序。
 *   用户原话:「我有眼睛看，什么都可以看看，AI也有眼睛看啊」
 *
 * 【为什么图片全走同源代理】
 *   1. 国内直连 upload/thumb.wikimedia.org 全系超时(实测 000) → 只能服务器代取。
 *   2. Commons 的缩略图没有 Cache-Control → 走自己的代理才控得住缓存。
 *   3. 「让 AI 看看」必须 base64 —— 谷歌原生分支会把外链 URL 【静默丢掉】,
 *      不报错, 图就没了(已跑真实函数证实)。所以从同源代理取字节 → canvas
 *      缩到 1280 → toDataURL → data URL。同源 → canvas 不污染 → 不抛 SecurityError。
 *
 * 【三个屏】
 *   景点列表 → 图集(分类条 + 图片网格) → 单图(放大 + 让 AI 看看)
 *
 * 【这个文件不碰 cove-walk-host.js / ai-response.js】
 *   「让 AI 看看」复用宿主已有的 cove:ask 通道(宿主那边负责人设/记忆/主 API),
 *   本模块只负责把图转成 base64 + 把话组织好。
 */

(function () {
  'use strict';

  const PAGE_SIZE = 30;        // 一批 30 张 —— 跟 Commons 单次分页上限对齐
  const AI_MAX_EDGE = 1280;    // 喂 AI 的图最长边(压完体积小很多, 看得清)

  const S = {
    query: '',
    screen: 'list',      // 'list' | 'gallery' | 'view' —— 决定"当前那张照片"是谁
    place: null,     // { name, display, country, lat, lon }
    pois: [],        // 附近的景点
    poi: null,       // 当前选中的那个
    tree: null,      // { self, subs }  Commons 分类树
    cat: '',         // 当前看的是哪个分类
    items: [],       // 当前分类已经拿到的图
    cont: '',        // 分页游标
    done: false,
    loading: false,
    viewIdx: -1,     // 单图页在看第几张
    busy: false
  };

  const D = {};
  const H = {};   // 宿主给的回调 { askHost, proxyEndpoint, postToHost, onEnter, onLeave, onStreet, status }

  // ================================================================ 小工具

  function $(id) { return document.getElementById(id); }

  function setStatus(msg, isError) {
    // 列表屏和图集屏各有一个状态行, 但同一时刻只有一个在屏幕上 ——
    // 两个都写上, 免得切屏之后状态留在另一个屏里看不见。
    [D.status, D.statusGallery].forEach((el) => {
      if (!el) return;
      el.textContent = msg || '';
      el.classList.toggle('is-error', !!isError);
    });
  }

  /** 建一个元素, 文本一律走 textContent(后端已经把 HTML 剥了, 这里不拼 HTML 字符串) */
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }

  // ================================================================ 跟后端说话

  function apiUrl(action, params) {
    const url = new URL(H.proxyEndpoint('sight'), window.location.origin);
    url.searchParams.set('action', action);
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    });
    return url.toString();
  }

  async function api(action, params) {
    let resp;
    try {
      resp = await fetch(apiUrl(action, params), { headers: { Accept: 'application/json' } });
    } catch (e) {
      throw new Error('连不上景点服务器：' + ((e && e.message) || e));
    }
    let json = null;
    try { json = await resp.json(); } catch (e) { json = null; }
    if (!resp.ok || !json || !json.ok) {
      throw new Error((json && (json.error || json.message)) || ('HTTP ' + resp.status));
    }
    return json;
  }

  /** 图片走同源代理 —— 浏览器直接 <img src> 用它, 拿字节也用它 */
  function imgProxyUrl(rawUrl) {
    return apiUrl('img', { u: rawUrl });
  }

  // ================================================================ 屏幕切换

  const SCREENS = ['list', 'gallery', 'view'];

  function show(which) {
    S.screen = which;
    SCREENS.forEach((k) => {
      const node = D[k + 'Screen'];
      if (node) node.classList.toggle('is-active', k === which);
    });
    // 换屏就把滚动位置归零, 不然回来时停在老地方
    if (which === 'gallery' && D.galleryScreen) D.galleryScreen.scrollTop = 0;
    if (which === 'list' && D.listScreen) D.listScreen.scrollTop = 0;
    try {
      document.body.classList.toggle('cove-sight-on', true);
    } catch (e) { /* ignore */ }
    if (D.askInput) {
      D.askInput.placeholder = which === 'view'
        ? '想让它看什么？（可以留空）'
        : (which === 'gallery' ? '问一句…（先点一张照片）' : '问一句…（先点一个景点）');
    }
    moveBall();
    measureFoot();
  }

  function hideAll() {
    SCREENS.forEach((k) => {
      const node = D[k + 'Screen'];
      if (node) node.classList.remove('is-active');
    });
    try {
      document.body.classList.remove('cove-sight-on');
    } catch (e) { /* ignore */ }
    restoreBall();
  }

  /**
   * 底部那条 (聊天记录 + 输入框) 有多高 → 写进 CSS 变量,
   * 三个屏的内容据此让出位置 (不然最后一行照片被压在条子底下)。
   */
  function measureFoot() {
    try {
      const foot = D.foot;
      if (!foot) return;
      const h = Math.round(foot.getBoundingClientRect().height) || 72;
      document.documentElement.style.setProperty('--cove-sight-foot-h', h + 'px');
    } catch (e) { /* ignore */ }
  }

  /**
   * 悬浮球挪到左下角 —— 它默认在左上(left:12/top:120), 正好压住第一张照片。
   * 用 inline style 改, 不用 CSS !important —— 这样用户还是能拖它。
   */
  function moveBall() {
    const b = document.getElementById('cx-ball');
    if (!b) return;
    if (b.getAttribute('data-sight-saved') === null) {
      b.setAttribute('data-sight-saved', (b.style.left || '') + '|' + (b.style.top || ''));
    }
    b.classList.add('cx-ball-small');
    b.style.left = '10px';
    b.style.top = '';
    b.style.right = 'auto';
    // 别压在底部那条 (聊天记录 + 输入框) 上 —— 高度是量出来的
    b.style.bottom = 'calc(var(--cove-sight-foot-h, 72px) + 10px)';
  }

  function restoreBall() {
    const b = document.getElementById('cx-ball');
    if (!b) return;
    b.classList.remove('cx-ball-small');
    const saved = b.getAttribute('data-sight-saved');
    if (saved !== null) {
      const parts = saved.split('|');
      b.style.left = parts[0] || '';
      b.style.top = parts[1] || '';
      b.removeAttribute('data-sight-saved');
    }
    b.style.right = '';
    b.style.bottom = '';
  }

  // ================================================================ 第一屏 · 景点列表

  async function open(query, opts) {
    const q = String(query || '').trim();
    if (!q) return false;

    S.query = q;
    S.pois = [];
    S.poi = null;
    S.tree = null;
    S.cat = '';
    S.items = [];
    S.cont = '';
    S.done = false;
    S.viewIdx = -1;

    if (opts && opts.onStreet) H.onStreet = opts.onStreet;

    show('list');
    if (H.onEnter) H.onEnter();
    setStatus('正在找「' + q + '」附近的景点……');
    if (D.list) D.list.innerHTML = '';
    if (D.sub) D.sub.textContent = '';
    if (D.title) D.title.textContent = q;

    let data;
    try {
      data = await api('discover', { q: q });
    } catch (e) {
      setStatus('没找到「' + q + '」：' + ((e && e.message) || e), true);
      if (D.list) {
        D.list.innerHTML = '';
        D.list.appendChild(el('div', 'cove-sight-empty', '这儿没搜到景点。换个名字试试 —— 比如「巴黎 凯旋门」。'));
      }
      return false;
    }

    S.place = data.place || null;
    S.pois = data.pois || [];

    if (!S.pois.length) {
      setStatus('「' + q + '」附近没有找到景点。', true);
      if (D.list) {
        D.list.innerHTML = '';
        D.list.appendChild(el('div', 'cove-sight-empty', '「' + q + '」附近暂时没找到景点。\n可以点右上角「看看周围实景」直接去街上。'));
      }
      return false;
    }

    renderList();
    setStatus('');
    return true;
  }

  function renderList() {
    if (!D.list) return;
    D.list.innerHTML = '';

    if (D.sub) {
      const place = S.place || {};
      D.sub.innerHTML = '';
      // 搜的是【具体景点】时 (后端用了地点锚点), 说「在 XX 周围」不准确 ——
      //   用户找的就是它本身, 改说「XX 附近」。
      if (place.anchor) {
        D.sub.appendChild(document.createTextNode('「' + (place.anchor.label || place.display || S.query) + '」附近找到 '));
      } else {
        D.sub.appendChild(document.createTextNode('在 '));
        const b = el('b', null, place.display || S.query);
        D.sub.appendChild(b);
        D.sub.appendChild(document.createTextNode(' 周围找到 '));
      }
      D.sub.appendChild(document.createTextNode(S.pois.length + ' 个景点 · 有名气和离你远近一起排'));
    }

    S.pois.forEach((p) => {
      const card = el('button', 'cove-sight-card');
      card.type = 'button';
      if (!p.cat) card.classList.add('has-no-cat');

      // 封面缩略图 (走同源代理)
      const src = p.cover ? (p.cover.small || p.cover.thumb) : '';
      if (src) {
        const im = el('img', 'cove-sight-thumb');
        im.loading = 'lazy';
        im.alt = p.label || '';
        im.src = imgProxyUrl(src);
        im.addEventListener('error', function () {
          const ph = el('div', 'cove-sight-thumb cove-sight-thumb-empty', '🏞');
          if (im.parentNode) im.parentNode.replaceChild(ph, im);
        });
        card.appendChild(im);
      } else {
        card.appendChild(el('div', 'cove-sight-thumb cove-sight-thumb-empty', '🏞'));
      }

      const main = el('div', 'cove-sight-card-main');
      const title = el('div', 'cove-sight-card-title');
      title.appendChild(el('span', null, p.label || p.id));
      title.appendChild(el('span', 'cove-sight-type', p.type || '景点'));
      main.appendChild(title);

      if (p.desc) main.appendChild(el('div', 'cove-sight-card-desc', p.desc));

      const meta = el('div', 'cove-sight-card-meta');
      // 离搜索点多远 —— 用户是冲着「附近」来的, 得让他一眼看出远近
      let far = '';
      if (typeof p.km === 'number' && isFinite(p.km)) {
        far = p.km < 1 ? (Math.round(p.km * 1000) + ' 米') : (p.km.toFixed(1) + ' 公里');
      }
      meta.textContent = (far ? ('离你 ' + far) : '')
        + (p.cat ? (' · 图集：' + p.cat) : ' · Commons 上还没建分类')
        + ' · 知名度 ' + p.links;
      main.appendChild(meta);

      card.appendChild(main);
      card.addEventListener('click', () => openPoi(p));
      D.list.appendChild(card);
    });
  }

  // ================================================================ 第二屏 · 图集

  async function openPoi(poi) {
    S.poi = poi;
    S.items = [];
    S.cont = '';
    S.done = false;
    S.loading = false;
    S.cat = '';

    show('gallery');
    setStatus('正在找「' + poi.label + '」的照片……');
    if (D.grid) D.grid.innerHTML = '';
    if (D.cats) D.cats.innerHTML = '';
    if (D.galleryTitle) D.galleryTitle.textContent = poi.label || '';

    if (!poi.cat) {
      setStatus('这个景点 Commons 上还没建分类, 没有图集。', true);
      return;
    }

    let tree;
    try {
      tree = await api('tree', { cat: poi.cat });
    } catch (e) {
      setStatus('取分类失败：' + ((e && e.message) || e), true);
      return;
    }
    S.tree = tree;

    // 分类条: 本体 + 全部子分类 —— Commons 的分类树原样摆出来给用户钻
    const chips = [];
    chips.push({ cat: tree.self.cat, files: tree.self.files, label: '全部（本体）' });
    (tree.subs || []).forEach((s) => chips.push({ cat: s.cat, files: s.files, label: s.cat }));

    if (D.cats) {
      D.cats.innerHTML = '';
      chips.forEach((c) => {
        const b = el('button', 'cove-sight-cat');
        b.type = 'button';
        b.setAttribute('data-cat', c.cat);
        b.appendChild(document.createTextNode(c.label));
        b.appendChild(el('b', null, c.files));
        b.addEventListener('click', () => selectCat(c.cat));
        D.cats.appendChild(b);
      });
    }

    await selectCat(tree.self.cat);
  }

  async function selectCat(cat) {
    S.cat = cat;
    S.items = [];
    S.cont = '';
    S.done = false;
    if (D.grid) D.grid.innerHTML = '';
    if (D.cats) {
      Array.prototype.forEach.call(D.cats.children, (c) => {
        c.classList.toggle('is-on', c.getAttribute('data-cat') === cat);
      });
    }
    await loadMore(true);
  }

  async function loadMore(isFirst) {
    if (S.loading || (S.done && !isFirst)) return;
    S.loading = true;
    if (isFirst) setStatus('正在取照片……');
    else setStatus('正在取更多……');

    try {
      const data = await api('gallery', {
        cat: S.cat,
        limit: PAGE_SIZE,
        cmcontinue: S.cont
      });
      const items = data.items || [];
      S.items = S.items.concat(items);
      S.cont = data.continue || '';
      S.done = !S.cont;
      renderGrid();
      if (!items.length && isFirst) setStatus('这个分类里暂时没有图片。');
      else if (S.done) setStatus('这个分类一共 ' + S.items.length + ' 张, 全在这儿了。');
      else setStatus('');
    } catch (e) {
      setStatus('取图失败：' + ((e && e.message) || e), true);
    } finally {
      S.loading = false;
    }
  }

  function renderGrid() {
    if (!D.grid) return;
    // 只加新的那批, 别整块重建(重建会把已经加载好的图片全抖一遍)
    const start = D.grid.childElementCount;
    S.items.slice(start).forEach((it, i) => {
      const idx = start + i;
      const cell = el('div', 'cove-sight-cell');
      const im = el('img');
      im.loading = 'lazy';
      im.alt = it.title || '';
      im.src = imgProxyUrl(it.small || it.thumb);
      im.addEventListener('error', function () {
        // 小图取不到就退到大图 (1280px), 还不行才占位。
        // ⚠️ Wikimedia 只认标准桶宽度, 个别文件的 250px 是不存在的 —— 这条兜底就是为它留的。
        if (im.getAttribute('data-retried')) {
          cell.classList.add('is-bad');
          cell.textContent = it.title || '图挂了';
          return;
        }
        im.setAttribute('data-retried', '1');
        im.src = imgProxyUrl(it.thumb);
      });
      cell.appendChild(im);
      cell.addEventListener('click', () => openItem(idx));
      D.grid.appendChild(cell);
    });
  }

  // ================================================================ 第三屏 · 单图

  function openItem(idx) {
    const it = S.items[idx];
    if (!it) return;
    S.viewIdx = idx;
    show('view');

    if (D.viewTitle) D.viewTitle.textContent = it.title || '';
    if (D.viewImg) {
      D.viewImg.removeAttribute('src');
      D.viewImg.src = imgProxyUrl(it.thumb);
    }
    if (D.askInput) D.askInput.value = '';
    renderMeta(it);
  }

  function renderMeta(it) {
    if (!D.viewMeta) return;
    D.viewMeta.innerHTML = '';

    const add = (k, v, cls) => {
      if (!v) return;
      const line = el('div');
      line.appendChild(el('span', 'k', k));
      const val = el('span', cls || null, v);
      line.appendChild(val);
      D.viewMeta.appendChild(line);
    };

    add('标题', it.title, 't');
    if (it.author) add('摄影', it.author);
    if (it.license) add('授权', it.license + (it.licenseUrl ? '' : ''), 'lic');
    if (it.date) add('拍摄', it.date);
    if (it.w && it.h) add('尺寸', it.w + ' × ' + it.h);
    if (it.desc) add('说明', it.desc);
    if (it.page) {
      const line = el('div');
      line.appendChild(el('span', 'k', '出处'));
      const a = document.createElement('a');
      a.href = it.page;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = 'Wikimedia Commons';
      line.appendChild(a);
      D.viewMeta.appendChild(line);
    }
  }

  function step(delta) {
    if (S.viewIdx < 0) return;
    const next = S.viewIdx + delta;
    if (next < 0 || next >= S.items.length) return;
    openItem(next);
  }

  // ================================================================ 让 AI 看看

  /**
   * 「当前那张照片」—— 三屏共用一个说法。
   *   单图页 → 用户正打开的那张
   *   图集页 → 刚看过的那张 (没有就退到当前景点的封面)
   *   列表页 → 当前景点的封面 (P18, 最准的那张)
   * ⚠️ 一定得有一张图: 宿主那边会把 image_url 塞进最后一条 user 消息,
   *   空串的话 OpenAI 兼容分支会直接 400, 谷歌原生分支则是【静默丢掉】。
   */
  function coverRef() {
    const poi = S.poi || {};
    const c = poi.cover;
    if (!c || !c.thumb) return null;
    return {
      title: poi.label || '',
      thumb: c.thumb,
      author: c.author || '',
      license: c.license || '',
      desc: c.desc || '',
      page: c.page || ''
    };
  }

  function currentRef() {
    if (S.screen === 'view' && S.items[S.viewIdx]) return S.items[S.viewIdx];
    if (S.screen === 'gallery') {
      if (S.items[S.viewIdx]) return S.items[S.viewIdx];
      return coverRef();
    }
    return coverRef();
  }

  /**
   * 供宿主调用: 桌宠在景点页「摸摸/喂食」时, 要看见用户正在看的那张照片。
   * 跟 AI 那条链路同一个办法 —— 走同源代理取字节 → canvas 缩一下 → base64。
   */
  async function currentImageDataUrl(maxEdge) {
    const ref = currentRef();
    if (!ref || !ref.thumb) return '';
    try { return await toDataUrl(ref.thumb, maxEdge || 720); }
    catch (e) { return ''; }
  }

  /**
   * 拿到 base64 data URL。
   * ⚠️ 必须是 data URL —— 谷歌原生分支对外链 URL 是【静默丢弃】,
   *    表现就是「模型压根没看到图」, 而且不报错。
   */
  async function toDataUrl(rawUrl, maxEdge) {
    const resp = await fetch(imgProxyUrl(rawUrl));
    if (!resp.ok) throw new Error('这张图的源文件取不到（HTTP ' + resp.status + '）');
    const blob = await resp.blob();
    const raw = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('图片转码失败'));
      fr.readAsDataURL(blob);
    });
    return shrink(raw, maxEdge || AI_MAX_EDGE);
  }

  /** 缩到最长边 1280 —— 体积小很多, 细节还是够 AI 看 */
  function shrink(dataUrl, maxEdge) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) { resolve(dataUrl); return; }
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const cv = document.createElement('canvas');
        cv.width = cw;
        cv.height = ch;
        const ctx = cv.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);
        try { resolve(cv.toDataURL('image/jpeg', 0.9)); }
        catch (e) { resolve(dataUrl); }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  /**
   * 提示词。
   * ⚠️ 不要写「请只依据这张照片回答」那种话 —— 那会把模型按成图片解说员,
   *    回出来全是「画面里可以看到…」, 完全没有角色的灵魂。
   *    「别写成解说词」的规矩放在最后一句, 跟街景那边一个口径。
   */
  function buildPrompt(it, question) {
    const poi = S.poi || {};
    const place = S.place || {};
    const lines = [];
    lines.push('你们正一起站在「' + (poi.label || S.query) + '」前面。下面这张照片, 就是你眼前看到的画面。');
    lines.push('');
    lines.push('【地点】' + (poi.label || S.query));
    if (place.display) lines.push('【所在】' + place.display);
    if (poi.type) lines.push('【类型】' + poi.type);
    const meta = [];
    if (it.title) meta.push('《' + it.title + '》');
    if (it.author) meta.push('摄影 ' + it.author);
    if (it.license) meta.push(it.license);
    if (meta.length) lines.push('【这张照片】' + meta.join(' · '));
    if (it.desc) lines.push('【图片说明】' + it.desc);
    lines.push('');
    lines.push('【用户问】' + question);
    lines.push('');
    lines.push('就像你们平时聊天那样回他。说你想说的, 别替他写解说词。');
    return lines.join('\n');
  }

  async function askAi() {
    const it = currentRef();
    if (!it) {
      // 没图可送就别发 —— 空 dataUrl 在 OpenAI 兼容分支会直接 400,
      // 在谷歌原生分支则是【静默丢掉】, 用户只会觉得"点了没反应"。
      if (H.pushLog) H.pushLog('error', '先点一张照片，我才有东西看。');
      return;
    }
    if (S.busy) return;
    S.busy = true;
    if (D.askBtn) D.askBtn.disabled = true;

    const question = String((D.askInput && D.askInput.value) || '').trim()
      || ('你现在看到了什么？' + ((S.poi && S.poi.label) ? '这是' + S.poi.label + '的哪儿？' : ''));

    // 点发送就把输入框清掉 —— 下次直接能打字, 不用先手动删一遍。
    //   跟街景版一个口径 (cove-sandbox.js: 发送时先取 v 再清空)。
    //   ⚠️ 上面两个 early-return (没选照片 / S.busy) 不能清 —— 那时候根本没发出去。
    if (D.askInput) D.askInput.value = '';

    // 提问 = 想看回答 → 记录自动展开一下 (跟街景一个口径)
    if (H.setLogCollapsed) H.setLogCollapsed(false);
    if (H.pushLog) H.pushLog('user', question);

    try {
      const dataUrl = await toDataUrl(it.thumb, AI_MAX_EDGE);
      const prompt = buildPrompt(it, question);
      const ans = await H.askHost(dataUrl, prompt, question, (S.poi && S.poi.label) || S.query);
      const text = String((ans && ans.text) || '');
      // 回答进【共用】的聊天记录 —— 跟宠物说的话、跟街景页的对话, 全在同一条里
      // ⚠️ 前缀要显示【角色名】(「张怀瑾：……」), 不是「AI」——
      //   宿主正常会带 who 回来; 万一没带就用当前陪走的角色名兜底, 别留空。
      const who = (ans && ans.who) || (H.aiName ? H.aiName() : '') || '';
      if (H.pushLog) H.pushLog('ai', text || '(AI 没回话)', who);
      // 写回主聊天历史 —— 跟街景/影院一个口径, 回到家聊天框里接得上这段话
      if (H.postToHost && text) {
        H.postToHost({
          type: 'cove:chatMessage',
          message: { role: 'user', content: question, timestamp: Date.now(), senderName: '我' }
        });
        H.postToHost({
          type: 'cove:chatMessage',
          message: { role: 'assistant', content: text, timestamp: Date.now(), senderName: (ans && ans.who) || '' }
        });
      }
    } catch (e) {
      if (H.pushLog) H.pushLog('error', '没问成：' + ((e && e.message) || e));
    } finally {
      S.busy = false;
      if (D.askBtn) D.askBtn.disabled = false;
    }
  }

  // ================================================================ 启动

  function cacheDom() {
    // ⚠️ 屏 (section) 和 屏里的容器 要分开拿。
    //   之前 D.list 指的是整个 #cove-sight 屏, renderList 里一句 innerHTML='' 就把
    //   顶栏/副标题/列表容器/状态行全抹了 —— 卡片直接挂到 section 底下,
    //   '#cove-sight-list .cove-sight-card' 永远选不中 (实测踩过)。
    D.listScreen = $('cove-sight');
    D.galleryScreen = $('cove-sight-gallery');
    D.viewScreen = $('cove-sight-view');

    D.list = $('cove-sight-list');
    D.gallery = $('cove-sight-gallery');
    D.view = $('cove-sight-view');
    D.title = $('cove-sight-title');
    D.sub = $('cove-sight-sub');
    D.status = $('cove-sight-status');
    D.statusGallery = $('cove-sight-gallery-status');
    D.galleryTitle = $('cove-sight-gallery-title');
    D.cats = $('cove-sight-cats');
    D.grid = $('cove-sight-grid');
    D.viewTitle = $('cove-sight-view-title');
    D.viewImg = $('cove-sight-view-img');
    D.viewMeta = $('cove-sight-view-meta');
    D.answer = $('cove-sight-answer');
    D.askInput = $('cove-sight-ask-input');
    D.askBtn = $('cove-sight-ask-btn');
    D.foot = $('cove-sight-foot');
  }

  function bind() {
    const backList = $('cove-sight-back');
    if (backList) {
      backList.addEventListener('click', () => {
        if (H.onLeave) H.onLeave();
      });
    }
    const backGallery = $('cove-sight-gallery-back');
    if (backGallery) {
      backGallery.addEventListener('click', () => {
        show('list');
        setStatus('');
      });
    }
    const backView = $('cove-sight-view-back');
    if (backView) {
      backView.addEventListener('click', () => {
        show('gallery');
      });
    }

    const streetBtn = $('cove-sight-street');
    if (streetBtn) {
      streetBtn.addEventListener('click', () => {
        if (H.onStreet) H.onStreet(S.query);
      });
    }
    const streetBtn2 = $('cove-sight-gallery-street');
    if (streetBtn2) {
      streetBtn2.addEventListener('click', () => {
        if (H.onStreet) H.onStreet(S.query);
      });
    }

    const prev = $('cove-sight-view-prev');
    if (prev) prev.addEventListener('click', () => step(-1));
    const next = $('cove-sight-view-next');
    if (next) next.addEventListener('click', () => step(1));

    if (D.askBtn) D.askBtn.addEventListener('click', askAi);
    if (D.askInput) {
      D.askInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); askAi(); }
      });
    }

    // 滚到底了自动续下一批
    if (D.gallery) {
      D.gallery.addEventListener('scroll', () => {
        if (S.loading || S.done) return;
        if (!S.cat) return;
        const rest = D.gallery.scrollHeight - D.gallery.scrollTop - D.gallery.clientHeight;
        if (rest < 600) loadMore(false);
      });
    }
  }

  function init(opts) {
    Object.assign(H, opts || {});
    cacheDom();
    bind();
  }

  window.CoveSight = {
    init: init,
    open: open,
    show: show,
    hide: hideAll,
    status: setStatus,
    state: S,
    // 宿主用: 桌宠在景点页要看见用户正在看的那张照片
    currentImageDataUrl: currentImageDataUrl,
    // 调试用
    debug: { api: api, imgProxyUrl: imgProxyUrl, toDataUrl: toDataUrl }
  };
})();
