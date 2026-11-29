// ============================================================
// tests/qzone-glass.test.cjs
// 朋友圈的「说说 / 动态 / 相册」三扇门 —— 玻璃化回归测试 (2026-11-29)
//
// 【背景】
//   朋友圈本体 (css/wallpaper-surfaces.css) 早就是「壁纸糊底 + 深色玻璃卡」的样子,
//   但从它点进去的三扇门还是白底毛坯:
//     · 说说 / 动态 → #create-post-modal  (白底黑字)
//     · 相册       → #album-screen       (浅灰 #f0f2f5) + #album-photos-screen
//   同一个页面两种画风, 点一下就出戏。
//   本轮新增 css/qzone-glass.css 统一这三处。
//
// 【这个测试干两件事】
//   ① 静态: 样式确实引进了 / 没污染全站其它弹窗 / 相册页挂上了壁纸
//   ② 真机: 本机 Edge 无头跑真实页面, 走真实点击路径点「说说」「动态」「相册」,
//      断言它们不再是白底、标题跟着入口变、相册页铺了壁纸
//
// 跑法: node tests/qzone-glass.test.cjs
// ============================================================

const fs = require('fs');
const path = require('path');
const http = require('http');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8917;

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

let passed = 0;
let failed = 0;
function ok(name, detail) {
  passed++;
  console.log('  [PASS] ' + name + (detail ? '  ' + detail : ''));
}
function fail(name, detail) {
  failed++;
  console.log('  [FAIL] ' + name + (detail ? '  ' + detail : ''));
}
function check(name, cond, detail) {
  if (cond) ok(name, detail); else fail(name, detail);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};

// ------------------------------------------------------------
// CDN 代理
// ------------------------------------------------------------
const CDN_HOSTS = [
  'cdnjs.cloudflare.com',
  'unpkg.com',
  'cdn.jsdelivr.net',
  'phoebeboo.github.io',
  'files.catbox.moe',
];
const cdnCache = new Map();

function fetchCdn(url) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { resolve(null); return; }
    if (CDN_HOSTS.indexOf(u.hostname) < 0) { resolve(null); return; }
    if (cdnCache.has(url)) { resolve(cdnCache.get(url)); return; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    fetch(url, { signal: ctrl.signal, redirect: 'follow' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status))))
      .then((text) => { cdnCache.set(url, text); resolve(text); })
      .catch((e) => {
        console.log('  [CDN] 取不到 ' + url + ' (' + (e && e.message) + ') —— 用空脚本顶上');
        cdnCache.set(url, '');
        resolve('');
      })
      .finally(() => clearTimeout(timer));
  });
}

function rewriteCdnScripts(html) {
  return html.replace(
    /(<script\b[^>]*\ssrc=")(https?:\/\/[^"]+)(")/gi,
    (m, a, url, c) => a + '/__cdn?u=' + encodeURIComponent(url) + c
  );
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let p = decodeURIComponent(req.url.split('?')[0]);

      if (p === '/__cdn') {
        const q = decodeURIComponent((req.url.split('?')[1] || '').split('&').find((s) => s.startsWith('u=')) || '').slice(2);
        fetchCdn(q).then((text) => {
          if (text === null) { res.writeHead(403); res.end('blocked'); return; }
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
          res.end(text);
        });
        return;
      }

      if (p === '/') p = '/index.html';
      const file = path.join(ROOT, p);
      if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }

      if (p === '/index.html') {
        fs.readFile(file, (err, buf) => {
          if (err) { res.writeHead(404); res.end('not found'); return; }
          res.writeHead(200, { 'Content-Type': MIME['.html'] });
          res.end(rewriteCdnScripts(buf.toString('utf8')));
        });
        return;
      }

      fs.readFile(file, (err, buf) => {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
        res.end(buf);
      });
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

/** 剥掉注释 (补丁说明里常写 ".modal-content" 这种字样, 不能当成真规则) */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// ------------------------------------------------------------
// ① 静态检查
// ------------------------------------------------------------
function staticCheck() {
  console.log('\n== 静态: 样式引进 + 没污染全站 ==');

  const cssPath = path.join(ROOT, 'css', 'qzone-glass.css');
  check('css/qzone-glass.css 存在', fs.existsSync(cssPath));
  if (!fs.existsSync(cssPath)) return;
  const css = fs.readFileSync(cssPath, 'utf8');
  const cssNoComment = stripComments(css);

  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const presets = fs.readFileSync(path.join(ROOT, 'modules', 'settings-presets.js'), 'utf8');

  check('index.html 引入了 css/qzone-glass.css (带 ?v=)',
    /href="css\/qzone-glass\.css\?v=[0-9.]+"/.test(html));

  check('sw.js 预缓存里有 ./css/qzone-glass.css (断网时才不会退回白底)',
    sw.includes("'./css/qzone-glass.css'"));

  // ⚠️ 最关键的一条: 不许出现【裸的】全局 .modal / .modal-content 规则 ——
  //    全站几十个弹窗都吃这套, 一改就全变深色。
  const globalModalRules = cssNoComment.match(/^\s*\.(modal|modal-content|modal-header|modal-body|modal-footer)\s*\{/gm);
  check('没有裸的全局 .modal* 规则 (只允许用 #create-post-modal 限定范围)',
    !globalModalRules,
    globalModalRules ? globalModalRules.join(' / ') : '');

  // 三扇门都要有玻璃规则
  check('#create-post-modal 有玻璃弹窗底色',
    /#create-post-modal\s+\.modal-content\s*\{[^}]*background-color:\s*rgba\(/.test(cssNoComment));
  check('#album-screen / #album-photos-screen 有兜底深色底 (不是 #f0f2f5)',
    /#album-screen,\s*#album-photos-screen\s*\{[^}]*background-color:\s*#0d1020/.test(cssNoComment));
  check('相册两页有壁纸糊底层 (::before)',
    /#album-screen::before,\s*#album-photos-screen::before\s*\{/.test(cssNoComment));

  // features-2.css 的 .modal-footer 是 var(--mail-surface) !important (白条),
  // 这里必须显式盖掉, 否则底栏还是白的。
  check('显式盖掉了 features-2.css 给 .modal-footer 的白底 (--mail-surface)',
    /#create-post-modal\s+\.modal-footer\s*\{[^}]*background-color:\s*transparent\s*!important/.test(cssNoComment));

  // 相册两页是独立 screen, 壁纸不在它们身上 → applyGlobalWallpaper 要多挂两个
  const applyFn = presets.slice(presets.indexOf('function applyGlobalWallpaper'),
    presets.indexOf('function applyGlobalWallpaper') + 2000);
  check('applyGlobalWallpaper() 给 #album-screen 挂了壁纸',
    /getElementById\('album-screen'\)/.test(applyFn));
  check('applyGlobalWallpaper() 给 #album-photos-screen 挂了壁纸',
    /getElementById\('album-photos-screen'\)/.test(applyFn));

  // 标题跟着入口走
  check('弹窗标题元素有 id (create-post-modal-title)',
    /id="create-post-modal-title"/.test(html));
  const bindings = fs.readFileSync(path.join(ROOT, 'modules', 'init-event-bindingsB.js'), 'utf8');
  check('「说说」入口把标题改成「发个说说」',
    /create-post-modal-title[\s\S]{0,120}发个说说/.test(bindings));
  check('「动态」入口把标题改成「发个动态」',
    /create-post-modal-title[\s\S]{0,120}发个动态/.test(bindings));
}

// ------------------------------------------------------------
// ② 真机检查
// ------------------------------------------------------------
function svgImg(text, c1, c2) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs><rect width="240" height="240" fill="url(#g)"/><text x="120" y="150" font-size="96" font-family="sans-serif" fill="#fff" text-anchor="middle">${text}</text></svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');
}

async function browserCheck() {
  console.log('\n== 真机: 真实页面 + 真实点击路径 ==');

  let exe = null;
  for (const p of EDGE_CANDIDATES) { if (fs.existsSync(p)) { exe = p; break; } }
  if (!exe) {
    console.log('  [SKIP] 没找到 Edge / Chrome, 跳过浏览器部分');
    return;
  }
  console.log('  浏览器: ' + exe);

  const server = await startServer();
  const browser = await puppeteer.launch({
    executablePath: exe,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });

  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));

  try {
    await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(
      () => !!(window.db && window.state && window.state.globalSettings && window.applyGlobalWallpaper),
      { timeout: 60000 }
    );
    await new Promise((r) => setTimeout(r, 3500));

    const wp = `http://127.0.0.1:${PORT}/assets/cinema-room-bg.jpg`;
    const AV = svgImg('我', '#fbc2eb', '#a6c1ee');
    const P1 = svgImg('山', '#89f7fe', '#66a6ff');

    await page.evaluate(async (wp, av, p1) => {
      window.state.globalSettings.wallpaper = wp;
      try { await window.db.globalSettings.put(window.state.globalSettings); } catch (e) {}
      window.applyGlobalWallpaper();
      window.state.qzoneSettings = Object.assign({}, window.state.qzoneSettings, { nickname: '我', avatar: av, banner: '' });
      // 塞一条动态, 朋友圈列表才有卡片可以量 (不然列表是空的)
      try {
        await window.db.qzonePosts.clear();
        await window.db.qzonePosts.add({
          authorId: 'user', type: 'shuoshuo', content: '傍晚的风从窗缝里挤进来。',
          timestamp: Date.now(), likes: [], comments: []
        });
      } catch (e) {}
      await window.db.qzoneAlbums.clear();
      await window.db.qzonePhotos.clear();
      const a1 = await window.db.qzoneAlbums.add({ name: '江边的傍晚', coverUrl: p1, photoCount: 1, createdAt: Date.now() });
      await window.db.qzonePhotos.add({ albumId: a1, url: p1, createdAt: Date.now() });
    }, wp, AV, P1);

    // 去朋友圈 (走真实点击路径)
    await page.evaluate(() => {
      try { window.showScreen('chat-list-screen'); } catch (e) {}
      const nav = document.querySelector('#chat-list-bottom-nav .nav-item[data-view="qzone-screen"]');
      if (nav) nav.click();
    });
    await new Promise((r) => setTimeout(r, 2200));

    // ---- 朋友圈本体没被改坏 ----
    const qz = await page.evaluate(() => {
      const c = getComputedStyle(document.getElementById('qzone-screen'));
      const card = document.querySelector('.qzone-post-container');
      const cc = card ? getComputedStyle(card) : null;
      return { screenBg: c.backgroundColor, cardBg: cc ? cc.backgroundColor : null };
    });
    check('朋友圈本体仍然是玻璃卡 (没被这次改动弄坏)',
      !!qz.cardBg && qz.cardBg.indexOf('rgba') === 0 && qz.cardBg !== 'rgba(0, 0, 0, 0)',
      JSON.stringify(qz));

    // ---- 说说 ----
    await page.evaluate(() => document.getElementById('create-shuoshuo-btn').click());
    await new Promise((r) => setTimeout(r, 900));

    const shuoshuo = await page.evaluate(() => {
      const modal = document.getElementById('create-post-modal');
      const content = modal.querySelector('.modal-content');
      const header = modal.querySelector('.modal-header');
      const footer = modal.querySelector('.modal-footer');
      const ta = modal.querySelector('textarea');
      const cc = getComputedStyle(content);
      const fc = getComputedStyle(footer);
      const tc = getComputedStyle(ta);
      return {
        visible: modal.classList.contains('visible'),
        title: (header ? header.textContent : '').trim(),
        contentBg: cc.backgroundColor,
        headerColor: header ? getComputedStyle(header).color : null,
        footerBg: fc.backgroundColor,
        textareaBg: tc.backgroundColor,
        textareaColor: tc.color
      };
    });

    check('点「说说」弹窗真的打开了', shuoshuo.visible);
    check('说说弹窗标题是「发个说说」(不是笼统的「发布动态」)',
      shuoshuo.title === '发个说说', 'title=' + shuoshuo.title);
    check('说说弹窗底色是深色玻璃, 不是白色',
      shuoshuo.contentBg !== 'rgb(255, 255, 255)' && shuoshuo.contentBg.indexOf('rgba') === 0,
      'bg=' + shuoshuo.contentBg);
    // footer 要的是【透明】(让弹窗的深色透上来), 不是白条也不是别的底色
    check('说说弹窗底栏不是白条 (features-2 的 --mail-surface 已盖掉)',
      shuoshuo.footerBg === 'rgba(0, 0, 0, 0)' || shuoshuo.footerBg.indexOf('rgba(16, 19, 32') === 0,
      'footer=' + shuoshuo.footerBg);
    check('说说弹窗里的输入框是深色底浅色字',
      shuoshuo.textareaBg.indexOf('rgba') === 0 && shuoshuo.textareaBg !== 'rgb(255, 255, 255)',
      'ta=' + shuoshuo.textareaBg + ' / color=' + shuoshuo.textareaColor);

    await page.evaluate(() => document.getElementById('create-post-modal').classList.remove('visible'));
    await new Promise((r) => setTimeout(r, 400));

    // ---- 动态 ----
    await page.evaluate(() => document.getElementById('create-post-btn').click());
    await new Promise((r) => setTimeout(r, 900));
    const dongtai = await page.evaluate(() => {
      const modal = document.getElementById('create-post-modal');
      const content = modal.querySelector('.modal-content');
      const header = modal.querySelector('.modal-header');
      return {
        title: (header ? header.textContent : '').trim(),
        contentBg: getComputedStyle(content).backgroundColor
      };
    });
    check('动态弹窗标题是「发个动态」', dongtai.title === '发个动态', 'title=' + dongtai.title);
    check('动态弹窗底色是深色玻璃',
      dongtai.contentBg.indexOf('rgba') === 0 && dongtai.contentBg !== 'rgb(255, 255, 255)',
      'bg=' + dongtai.contentBg);

    await page.evaluate(() => document.getElementById('create-post-modal').classList.remove('visible'));
    await new Promise((r) => setTimeout(r, 400));

    // ---- 相册 ----
    await page.evaluate(() => document.getElementById('open-album-btn').click());
    await new Promise((r) => setTimeout(r, 1600));

    const album = await page.evaluate(() => {
      const screen = document.getElementById('album-screen');
      const sc = getComputedStyle(screen);
      const item = document.querySelector('#album-grid-page .album-item');
      const ic = item ? getComputedStyle(item) : null;
      const name = document.querySelector('#album-grid-page .album-name');
      const header = screen.querySelector('.header');
      return {
        active: screen.classList.contains('active'),
        bg: sc.backgroundColor,
        inlineBgImage: (screen.style.backgroundImage || '').slice(0, 60),
        itemBg: ic ? ic.backgroundColor : null,
        itemRadius: ic ? ic.borderRadius : null,
        nameColor: name ? getComputedStyle(name).color : null,
        headerBg: header ? getComputedStyle(header).backgroundColor : null
      };
    });

    check('点「相册」真的进了相册页', album.active);
    check('相册页不再是浅灰毛坯 (#f0f2f5)', album.bg !== 'rgb(240, 242, 245)', 'bg=' + album.bg);
    check('相册页铺上了用户的主屏壁纸 (inline background-image)',
      album.inlineBgImage.indexOf('url(') === 0, 'inline=' + album.inlineBgImage);
    check('相册卡是玻璃底 + 大圆角',
      album.itemBg && album.itemBg.indexOf('rgba') === 0 && parseFloat(album.itemRadius) >= 12,
      album.itemBg + ' r=' + album.itemRadius);
    check('相册名字是浅色 (深底上看得清)',
      album.nameColor === 'rgb(255, 255, 255)', 'color=' + album.nameColor);
    check('相册页顶栏是玻璃条',
      album.headerBg && album.headerBg.indexOf('rgba') === 0, 'header=' + album.headerBg);

    // ---- 相册详情页 ----
    await page.evaluate(() => {
      const it = document.querySelector('#album-grid-page .album-item');
      if (it) it.click();
    });
    await new Promise((r) => setTimeout(r, 1400));
    const photos = await page.evaluate(() => {
      const screen = document.getElementById('album-photos-screen');
      const sc = getComputedStyle(screen);
      const title = document.getElementById('album-photos-title');
      return {
        active: screen.classList.contains('active'),
        bg: sc.backgroundColor,
        inlineBgImage: (screen.style.backgroundImage || '').slice(0, 60),
        title: title ? title.textContent : null
      };
    });
    check('相册详情页也铺上了壁纸', photos.inlineBgImage.indexOf('url(') === 0, 'inline=' + photos.inlineBgImage);
    check('相册详情页标题是相册名', photos.title === '江边的傍晚', 'title=' + photos.title);

    // ---- 没上传壁纸时也不能变白 ----
    await page.evaluate(async () => {
      window.state.globalSettings.wallpaper = '';
      try { await window.db.globalSettings.put(window.state.globalSettings); } catch (e) {}
      window.applyGlobalWallpaper();
    });
    await new Promise((r) => setTimeout(r, 600));
    const noWp = await page.evaluate(() => {
      const screen = document.getElementById('album-screen');
      return {
        bg: getComputedStyle(screen).backgroundColor,
        inlineBgImage: (screen.style.backgroundImage || '').slice(0, 40)
      };
    });
    check('没上传壁纸时, 相册页是兜底深色 (不是白底)',
      noWp.bg === 'rgb(13, 16, 32)', 'bg=' + noWp.bg);

    // ---- 页面没报错 ----
    const realErrors = pageErrors.filter((e) =>
      !/favicon|ERR_|net::|Failed to load resource/i.test(e));
    check('页面没有未捕获的 JS 异常', realErrors.length === 0,
      realErrors.slice(0, 3).join(' | '));

  } finally {
    await browser.close();
    server.close();
  }
}

// ------------------------------------------------------------
(async function main() {
  console.log('============================================================');
  console.log(' 朋友圈「说说 / 动态 / 相册」玻璃化 —— 回归测试');
  console.log('============================================================');
  staticCheck();
  await browserCheck();
  console.log('\n============================================================');
  console.log(' 结果: ' + passed + ' 通过 / ' + failed + ' 失败');
  console.log('============================================================');
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => {
  console.error('\n测试崩溃:', e);
  process.exit(1);
});
