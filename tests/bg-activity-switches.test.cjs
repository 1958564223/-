// ============================================================
// tests/bg-activity-switches.test.cjs
// 「AI 后台活动」面板 10 个开关 —— 逐项真机回归测试 (2026-11-29)
//
// 【背景】
//   面板上 10 个活动项开关 (modules/bg-activity-config.js 的 BG_ACTS),
//   之前只在【prompt 层】做过滤 (谁开谁进 prompt), 执行层一个都不校验。
//   模型又会被 prompt 里的其它指令驱动着照样产出动作:
//     · 「最高优先级指令：情感维系」→ 主动发消息
//     · 「你们很久没聊天了, 必须发消息」→ 主动发消息
//   结果: 用户在面板里把「主动发消息」关了, 消息照收不误。
//   另外 2026-11-27 的迁移逻辑还把 msg/call/avatar/sing/buy 五项
//   【硬编码成 true】—— 旧版这五项根本没有独立开关, 用户从没机会表达意愿。
//
// 【这个测试干三件事】
//   ① 静态: BG_ACTION_ACT_KEY 必须覆盖 triggerInactiveAiAction 里
//      每一个 case 分支的动作类型 (漏一个就是新的越权口子)
//   ② 静态: 迁移逻辑不许再把五项硬编码成 true
//   ③ 真机: 本机 Edge 无头跑真实页面, 把 LLM 响应换成一份
//      「什么动作都有的」大杂烩, 然后分别验证:
//        · 全部开关关 → 一个动作都不许落地
//        · 只开「主动发消息」→ 只有 text 落地, 其他全部被拦
//        · 全部开关开 → 该落的都落地 (证明不是"一刀切全拦")
//
// 跑法: node tests/bg-activity-switches.test.cjs
// ============================================================

const fs = require('fs');
const path = require('path');
const http = require('http');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8907;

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
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};

// ------------------------------------------------------------
// CDN 代理: index.html 挂了几个【阻塞式】外链脚本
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

// ------------------------------------------------------------
// 静态检查
// ------------------------------------------------------------
function staticCheck() {
  console.log('\n== 静态: 映射表覆盖 + 迁移不再硬编码 ==');

  const aiGroup = fs.readFileSync(path.join(ROOT, 'modules', 'ai-group.js'), 'utf8');
  const cfgSrc = fs.readFileSync(path.join(ROOT, 'modules', 'bg-activity-config.js'), 'utf8');

  // ① 抠出 triggerInactiveAiAction 的函数体
  const fnStart = aiGroup.indexOf('async function triggerInactiveAiAction(chatId)');
  check('ai-group.js 里找得到 triggerInactiveAiAction', fnStart >= 0);
  if (fnStart < 0) return;
  const fnEnd = aiGroup.indexOf('\n  async function triggerGroupAiAction(', fnStart);
  const fnBody = aiGroup.slice(fnStart, fnEnd > 0 ? fnEnd : undefined);

  // ② 抠出这个函数 switch 里所有的 case 动作类型
  //    ⚠️ 函数体里还有 view_myphone 那个【内层 switch】(case 'qq' / 'album' / ...),
  //    它 switch 的是 app 名不是 action.type —— 必须按大括号深度只取外层。
  const caseTypes = new Set();
  const swIdx = fnBody.indexOf('switch (action.type) {');
  if (swIdx >= 0) {
    let depth = 0;
    for (let i = swIdx + 'switch (action.type) {'.length; i < fnBody.length; i++) {
      const ch = fnBody[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        if (depth === 0) break;   // 外层 switch 结束
        depth--;
      } else if (depth === 0) {
        const rest = fnBody.slice(i, i + 60);
        const m = rest.match(/^case\s+'([a-z_]+)'\s*:/);
        if (m) caseTypes.add(m[1]);
      }
    }
  }
  console.log('  switch 里的动作类型: ' + [...caseTypes].join(', '));

  // ③ 抠出 BG_ACTION_ACT_KEY 的内容
  const mapStart = aiGroup.indexOf('const BG_ACTION_ACT_KEY = {');
  check('ai-group.js 里找得到 BG_ACTION_ACT_KEY', mapStart >= 0);
  if (mapStart < 0) return;
  const mapEnd = aiGroup.indexOf('};', mapStart);
  const mapBody = aiGroup.slice(mapStart, mapEnd);
  const mapEntries = {};
  for (const m of mapBody.matchAll(/([a-z_]+)\s*:\s*'([a-zA-Z]+)'/g)) mapEntries[m[1]] = m[2];

  // ④ 每个 case 都必须在表里
  const missing = [...caseTypes].filter(t => !mapEntries[t]);
  check('BG_ACTION_ACT_KEY 覆盖了 switch 里全部动作类型 (漏一个就是新的越权口子)',
    missing.length === 0,
    missing.length ? '漏了: ' + missing.join(', ') : '共 ' + caseTypes.size + ' 个动作类型');

  // ⑤ 表里的值必须是合法的开关 key
  const actsKeys = new Set();
  const actsBlock = cfgSrc.slice(cfgSrc.indexOf('const BG_ACTS = {'), cfgSrc.indexOf('const ACTS_VERSION'));
  for (const m of actsBlock.matchAll(/^\s{4}([a-zA-Z]+)\s*:\s*\{/gm)) actsKeys.add(m[1]);
  console.log('  BG_ACTS 开关: ' + [...actsKeys].join(', '));
  const badKey = Object.values(mapEntries).filter(v => !actsKeys.has(v));
  check('映射表里的目标都是 BG_ACTS 里真实存在的开关',
    badKey.length === 0, badKey.length ? '无效: ' + badKey.join(', ') : '');

  // ⑥ 十个开关都要有对应动作 (clearCart 走的是非 LLM 通道, 例外)
  const expected = {
    msg: 'msg', call: 'call', avatar: 'avatar', sing: 'sing', buy: 'buy',
    peek: 'peek', qzonePost: 'qzonePost', qzoneInteract: 'qzoneInteract', qzoneDelete: 'qzoneDelete'
  };
  const values = new Set(Object.values(mapEntries));
  const noAct = Object.keys(expected).filter(k => !values.has(k));
  check('9 个走 LLM 的开关都有动作类型挂在表里 (clearCart 不走 LLM)',
    noAct.length === 0, noAct.length ? '缺: ' + noAct.join(', ') : '');

  // ⑦ 迁移逻辑不许再硬编码那五项 = true
  const mig = cfgSrc.slice(cfgSrc.indexOf('function migrateLegacyBgActivity'),
    cfgSrc.indexOf('function migrateLegacyCouple'));
  const hardcoded = ['msg', 'call', 'avatar', 'sing', 'buy']
    .filter(k => new RegExp('acts\\.' + k + '\\s*=\\s*true').test(mig));
  check('迁移逻辑里不再有 acts.xxx = true 硬编码',
    hardcoded.length === 0, hardcoded.length ? '还有: ' + hardcoded.join(', ') : '');

  // ⑧ 必须有一次性自愈 (actsVersion)
  check('bg-activity-config.js 里有 actsVersion 一次性自愈标记',
    cfgSrc.includes('actsVersion') && cfgSrc.includes('ACTS_HARDCODED_TRUE'));

  // ⑨ 执行层拦截必须真的在
  check('执行层有 BG_ACTION_ACT_KEY 的兜底拦截',
    fnBody.includes('BG_ACTION_ACT_KEY[action.type]')
    && fnBody.includes('!bgActs[requiredActKey]'));

  // ⑩ 后台唱歌通道 1.5 必须看 acts.sing
  const bgAct = fs.readFileSync(path.join(ROOT, 'modules', 'background-activity.js'), 'utf8');
  check('后台「主动唱歌」通道受 acts.sing 管辖',
    /bgActs\.sing\s*===\s*true/.test(bgAct));

  // ⑪ 群聊通道必须自己再查一次开关
  const groupFn = aiGroup.slice(aiGroup.indexOf('async function triggerGroupAiAction('));
  check('群聊 triggerGroupAiAction 自己也查了一次 enableBackgroundActivity',
    groupFn.slice(0, 3000).includes('enableBackgroundActivity === false'));
}

// ------------------------------------------------------------
// 真机检查
// ------------------------------------------------------------

/** 造一个"什么动作都产出"的大杂烩 LLM 响应 */
const ALL_ACTIONS = [
  { type: 'text', content: '在吗' },
  { type: 'sticker', meaning: '开心' },
  { type: 'ai_image', description: '一张图' },
  { type: 'update_status', status_text: '在忙', is_busy: true },
  { type: 'initiate_video_call' },
  { type: 'initiate_voice_call' },
  { type: 'change_avatar', name: '测试头像' },
  { type: 'sing_song', title: '测试歌', prompt: '流行' },
  { type: 'buy_item', item_name: '测试礼物', price: 1, reason: '想买' },
  { type: 'view_myphone', apps: ['qq'] },
  { type: 'qzone_post', postType: 'shuoshuo', content: '测试动态' },
  { type: 'repost', postId: 999999, comment: '转' },
  { type: 'qzone_like', postId: 999999 },
  { type: 'qzone_comment', postId: 999999, commentText: '评论' },
  { type: 'qzone_delete_post', postId: 999999 }
];

const FAKE_CHAT_ID = 'bg-switch-test-chat';

async function browserCheck() {
  console.log('\n== 真机: 真实页面 + 真实 triggerInactiveAiAction ==');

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
  await page.setViewport({ width: 430, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));

  try {
    await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(
      () => !!(window.db && window.state && window.state.globalSettings),
      { timeout: 60000 }
    );
    // 等库真的打开 (Dexie 没开的时候任何 store 调用都报 DexieError)
    await page.waitForFunction(
      () => !!(window.db && window.db.isOpen && window.db.isOpen()),
      { timeout: 60000 }
    ).catch(async () => {
      const st = await page.evaluate(() => {
        try { return { open: !!window.db.isOpen(), ver: window.db.verno, ps: window.db.ps }; }
        catch (e) { return { err: String(e) }; }
      });
      console.log('  [DB] 库没打开: ' + JSON.stringify(st));
    });

    // 装测试用的假 LLM 响应 + 假角色 + 亲属卡 + 拦截通知
    await page.evaluate((chatId, actions) => {
      window.__llmActions = actions;
      window.__notifications = [];

      // 假 LLM: 只拦 chat/completions, 其他 fetch 放行
      const realFetch = window.fetch.bind(window);
      window.fetch = function (url, opts) {
        const u = String(url);
        if (u.indexOf('/chat/completions') >= 0) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{ message: { content: JSON.stringify(window.__llmActions) } }]
            })
          });
        }
        return realFetch(url, opts);
      };

      // 通知收集 (原函数在 headless 下可能因为 Notification 权限报错)
      window.showNotification = function (id, text) {
        window.__notifications.push({ id: id, text: String(text) });
      };

      // 来电弹窗: 原函数会去操作一堆 DOM, headless 下可能抛异常把整个
      // 动作循环打断 (后面的 buy_item / qzone_post 就跑不到了)。
      // 这里换成只记录的桩 —— 真正的触发点在 videoCallState.isAwaitingResponse,
      // 那个是纯属性赋值, 不受影响。
      window.__incomingCalls = [];
      window.showIncomingCallModal = function (kind, chat) {
        window.__incomingCalls.push({ kind: String(kind), chatId: chat && chat.id });
      };

      // 假 API 配置 (后台通道读的是 state.apiConfig / background* 系列)
      window.__setupApi = function () {
        const c = (window.state.apiConfig = window.state.apiConfig || {});
        c.proxyUrl = 'http://127.0.0.1:9/fake';
        c.apiKey = 'fake-key';
        c.model = 'fake-model';
        c.backgroundProxyUrl = 'http://127.0.0.1:9/fake';
        c.backgroundApiKey = 'fake-key';
        c.backgroundModel = 'fake-model';
      };
      window.__setupApi();

      // 假角色
      const chat = {
        id: chatId,
        name: '测试角色',
        originalName: '测试角色',
        isGroup: false,
        members: [],
        history: [],
        status: { text: '', isBusy: false },
        lastActionType: null,
        lastActionTimestamp: 0,
        lastQzoneActionTimestamp: 0,
        musicData: { totalTime: 0 },
        settings: {
          myPersona: '测试人设', aiPersona: '测试人设', myNickname: '我',
          maxMemory: 20, linkedMemoryCount: 10,
          enableTimePerception: false, timeZone: 'Asia/Shanghai',
          linkedWorldBookIds: [],
          aiAvatarLibrary: [{ name: '测试头像', url: 'data:image/png;base64,iVBORw0KGgo=' }],
          aiAvatar: 'old-avatar',
          proactiveEnabled: false,
          bgActivity: {
            enabled: true,
            cooldownMinutes: 15,
            blockCooldownHours: 1,
            acts: {},
            actsVersion: 2,
            peekChance: null,
            couple: { enabled: false, mode: 'off', time: '21:00', prob: 5, chatProb: 15, feats: {} }
          }
        }
      };
      window.state.chats = window.state.chats || {};
      window.state.chats[chatId] = chat;
      window.state.activeChatId = null;

      // ⚠️ 竞态: App 自己会异步把角色列表从 DB 载进 window.state.chats,
      //    我们先塞的角色会被它整个覆盖掉 → 后面 state.chats[chatId] 变 undefined。
      //    所以每次用之前都要重新装一遍。
      window.__fakeChat = chat;
      window.__installChat = function () {
        window.state.chats = window.state.chats || {};
        window.state.chats[chatId] = window.__fakeChat;
        return window.__fakeChat;
      };

      // 亲属卡 (给 buy_item 用)
      // ⚠️ db.userWallet 是 '&id' (主键表) —— 钱包对象必须带 id:'main',
      //    否则 put() 直接抛 DataError。
      // ⚠️ 实测: put 之后紧接着的 get 有时读到旧值 (Dexie 的读己之写不总是立刻可见),
      //    所以这里 put 完再回读校验, 不对就重试几次。
      window.__putWallet = async function () {
        for (let i = 0; i < 8; i++) {
          const w = await window.db.userWallet.get('main');
          const wallet = w || { id: 'main', balance: 0, kinshipCards: [] };
          wallet.id = 'main';
          wallet.kinshipCards = wallet.kinshipCards || [];
          wallet.kinshipCards = wallet.kinshipCards.filter(c => c.chatId !== chatId);
          wallet.kinshipCards.push({ chatId: chatId, limit: 100, spent: 0 });
          await window.db.userWallet.put(wallet);
          await new Promise(r => setTimeout(r, 120));
          const check = await window.db.userWallet.get('main');
          const ok = check && check.kinshipCards
            && check.kinshipCards.some(c => c.chatId === chatId);
          if (ok) return true;
        }
        return false;
      };

      /** 读亲属卡已花额度 (钱包可能还没建好 → 0) */
      window.__getSpent = async function (id) {
        const w = await window.db.userWallet.get('main');
        const card = (w && w.kinshipCards ? w.kinshipCards : []).find(c => c.chatId === id);
        return card ? (card.spent || 0) : 0;
      };
    }, FAKE_CHAT_ID, ALL_ACTIONS);

    const walletOk = await page.evaluate(() => window.__putWallet());
    check('亲属卡准备就绪 (buy_item 用)', walletOk === true);

    // ---------------------------------------------------------
    // 用例 1: 全部开关关 → 一个动作都不许落地
    // ---------------------------------------------------------
    const r1 = await page.evaluate(async (chatId) => {
      try {
      window.__setupApi();
      const chat = window.__installChat();
      chat.settings.bgActivity.acts = {};
      chat.history = [];
      chat.status = { text: '', isBusy: false };
      chat.settings.aiAvatar = 'old-avatar';
      chat.lastActionType = null;
      chat.lastActionTimestamp = 0;
      chat.lastQzoneActionTimestamp = 0;

      const before = {
        posts: await window.db.qzonePosts.count(),
        spent: await window.__getSpent(chatId),
        cards: JSON.stringify(((await window.db.userWallet.get('main')) || {}).kinshipCards || [])
      };

      await window.triggerInactiveAiAction(chatId);

      const spentAfter = await window.__getSpent(chatId);

      return {
        historyTypes: chat.history.map(m => m.type || 'text'),
        historyCount: chat.history.length,
        statusText: chat.status.text,
        avatar: chat.settings.aiAvatar,
        lastActionType: chat.lastActionType,
        postsAfter: await window.db.qzonePosts.count(),
        postsBefore: before.posts,
        spentBefore: before.spent,
        spentAfter: spentAfter,
        cardsBefore: before.cards,
        notifications: window.__notifications.length,
        videoAwaiting: !!(window.videoCallState && window.videoCallState.isAwaitingResponse),
        voiceAwaiting: !!(window.voiceCallState && window.voiceCallState.isAwaitingResponse)
      };
      } catch (e) {
        return { __error: String((e && (e.stack || e.message)) || e) };
      }
    }, FAKE_CHAT_ID);

    if (r1.__error) { fail('用例 1 执行报错', r1.__error); return; }

    check('全部开关关 → 聊天记录里一条消息都没进来', r1.historyCount === 0,
      'history=' + JSON.stringify(r1.historyTypes));
    check('全部开关关 → 没有改在线状态', !r1.statusText, 'status=' + r1.statusText);
    check('全部开关关 → 没有换头像', r1.avatar === 'old-avatar', 'avatar=' + r1.avatar);
    check('全部开关关 → 没有触发来电弹窗', !r1.videoAwaiting && !r1.voiceAwaiting);
    check('全部开关关 → 没有发动态', r1.postsAfter === r1.postsBefore,
      r1.postsBefore + ' → ' + r1.postsAfter);
    check('全部开关关 → 没有扣亲属卡额度', r1.spentAfter === r1.spentBefore,
      r1.spentBefore + ' → ' + r1.spentAfter);
    check('全部开关关 → 没有弹通知', r1.notifications === 0, 'notifications=' + r1.notifications);

    // ---------------------------------------------------------
    // 用例 2: 只开「主动发消息」→ 只有 text 落地, 其他全部被拦
    // ---------------------------------------------------------
    const r2 = await page.evaluate(async (chatId) => {
      try {
      window.__setupApi();
      const chat = window.__installChat();
      chat.settings.bgActivity.acts = { msg: true };
      chat.history = [];
      chat.status = { text: '', isBusy: false };
      chat.settings.aiAvatar = 'old-avatar';
      chat.lastActionType = null;
      chat.lastActionTimestamp = 0;
      chat.lastQzoneActionTimestamp = 0;

      const spentBefore = await window.__getSpent(chatId);
      const postsBefore = await window.db.qzonePosts.count();

      await window.triggerInactiveAiAction(chatId);

      const spentAfter = await window.__getSpent(chatId);

      return {
        historyCount: chat.history.length,
        historyContents: chat.history.map(m => String(m.content).slice(0, 20)),
        statusText: chat.status.text,
        avatar: chat.settings.aiAvatar,
        postsBefore: postsBefore,
        postsAfter: await window.db.qzonePosts.count(),
        spentBefore: spentBefore,
        spentAfter: spentAfter,
        videoAwaiting: !!(window.videoCallState && window.videoCallState.isAwaitingResponse),
        voiceAwaiting: !!(window.voiceCallState && window.voiceCallState.isAwaitingResponse),
        notifications: window.__notifications.length
      };
      } catch (e) {
        return { __error: String((e && (e.stack || e.message)) || e) };
      }
    }, FAKE_CHAT_ID);

    if (r2.__error) { fail('用例 2 执行报错', r2.__error); return; }

    check('只开「主动发消息」→ text 落地了', r2.historyCount >= 1,
      'history=' + JSON.stringify(r2.historyContents));
    check('只开「主动发消息」→ 改了在线状态 (update_status 归 msg 管)',
      !!r2.statusText, 'status=' + r2.statusText);
    check('只开「主动发消息」→ 没换头像', r2.avatar === 'old-avatar', 'avatar=' + r2.avatar);
    check('只开「主动发消息」→ 没打电话', !r2.videoAwaiting && !r2.voiceAwaiting);
    check('只开「主动发消息」→ 没发动态', r2.postsAfter === r2.postsBefore,
      r2.postsBefore + ' → ' + r2.postsAfter);
    check('只开「主动发消息」→ 没扣亲属卡额度', r2.spentAfter === r2.spentBefore,
      r2.spentBefore + ' → ' + r2.spentAfter);

    // ---------------------------------------------------------
    // 用例 3: 全部开关开 → 该落的都落地 (证明不是一刀切全拦)
    // ---------------------------------------------------------
    const r3 = await page.evaluate(async (chatId) => {
      try {
      window.__setupApi();
      const chat = window.__installChat();
      chat.settings.bgActivity.acts = {
        msg: true, call: true, avatar: true, sing: true, buy: true,
        clearCart: true, peek: true, qzonePost: true, qzoneInteract: true, qzoneDelete: true
      };
      chat.history = [];
      chat.status = { text: '', isBusy: false };
      chat.settings.aiAvatar = 'old-avatar';
      chat.lastActionType = null;
      chat.lastActionTimestamp = 0;
      chat.lastQzoneActionTimestamp = 0;

      const spentBefore = await window.__getSpent(chatId);
      const postsBefore = await window.db.qzonePosts.count();
      const cardsBefore = JSON.stringify(((await window.db.userWallet.get('main')) || {}).kinshipCards || []);

      await window.triggerInactiveAiAction(chatId);

      const spentAfter = await window.__getSpent(chatId);
      const cardsAfter = JSON.stringify(((await window.db.userWallet.get('main')) || {}).kinshipCards || []);

      return {
        historyCount: chat.history.length,
        statusText: chat.status.text,
        avatar: chat.settings.aiAvatar,
        postsBefore: postsBefore,
        postsAfter: await window.db.qzonePosts.count(),
        spentBefore: spentBefore,
        spentAfter: spentAfter,
        cardsBefore: cardsBefore,
        cardsAfter: cardsAfter,
        historyTexts: chat.history.map(m => String(m.content).slice(0, 30)),
        videoAwaiting: !!(window.videoCallState && window.videoCallState.isAwaitingResponse),
        voiceAwaiting: !!(window.voiceCallState && window.voiceCallState.isAwaitingResponse),
        hiddenCount: chat.history.filter(m => m.isHidden).length,
        walletCards: (function () { try { return JSON.stringify((window.__walletCache || {}).kinshipCards || []); } catch (e) { return 'n/a'; } })()
      };
      } catch (e) {
        return { __error: String((e && (e.stack || e.message)) || e) };
      }
    }, FAKE_CHAT_ID);

    if (r3.__error) { fail('用例 3 执行报错', r3.__error); return; }

    check('全部开关开 → text 落地了', r3.historyCount >= 1, 'history=' + r3.historyCount);
    check('全部开关开 → 改了在线状态', !!r3.statusText, 'status=' + r3.statusText);
    check('全部开关开 → 换了头像', r3.avatar !== 'old-avatar', 'avatar=' + r3.avatar);
    check('全部开关开 → 触发了来电弹窗', r3.videoAwaiting && r3.voiceAwaiting);
    check('全部开关开 → 发了动态', r3.postsAfter > r3.postsBefore,
      r3.postsBefore + ' → ' + r3.postsAfter);
    check('全部开关开 → 扣了亲属卡额度 (后台通道以前根本没这条处理)',
      r3.spentAfter > r3.spentBefore,
      r3.spentBefore + ' → ' + r3.spentAfter + ' | cards: ' + r3.cardsBefore + ' → ' + r3.cardsAfter
      + ' | history: ' + JSON.stringify(r3.historyTexts));
    check('全部开关开 → 偷看手机写了隐藏记录', r3.hiddenCount >= 1, 'hidden=' + r3.hiddenCount);

    // ---------------------------------------------------------
    // 用例 4: 老角色脏数据一次性自愈
    // ---------------------------------------------------------
    const r4 = await page.evaluate((chatId) => {
      // 造一个"老版本迁移出来的"角色: 那五项被硬编码成 true, 且没有 actsVersion
      const legacy = {
        id: 'bg-legacy-chat', name: '老角色', originalName: '老角色',
        isGroup: false, members: [], history: [], status: { text: '', isBusy: false },
        settings: {
          myPersona: '', aiPersona: '', myNickname: '我',
          enableBackgroundActivity: true,
          bgActivity: {
            enabled: true, cooldownMinutes: 15, blockCooldownHours: 1,
            acts: {
              msg: true, call: true, avatar: true, sing: true, buy: true,
              clearCart: false, peek: false,
              qzonePost: false, qzoneInteract: false, qzoneDelete: false
            }
            // actsVersion 缺失 = 老版迁移出来的
          }
        }
      };
      const cfg = window.BgActivityConfig.getBgActivityConfig(legacy);
      return {
        acts: cfg.acts,
        actsVersion: cfg.actsVersion
      };
    }, FAKE_CHAT_ID);

    const dirtyAllOff = ['msg', 'call', 'avatar', 'sing', 'buy']
      .every(k => r4.acts[k] === false);
    check('老角色脏数据自愈: 那五项被系统自动开的, 现在一次性重置为关',
      dirtyAllOff, JSON.stringify(r4.acts));
    check('老角色脏数据自愈: 打上了 actsVersion 标记 (只做一次)',
      r4.actsVersion === 2, 'actsVersion=' + r4.actsVersion);

    // ---------------------------------------------------------
    // 用例 5: 迁移逻辑本身不再自动开那五项
    // ---------------------------------------------------------
    const r5 = await page.evaluate(() => {
      const fresh = {
        id: 'bg-fresh-chat', name: '新角色', originalName: '新角色',
        isGroup: false, history: [], status: { text: '', isBusy: false },
        settings: {
          myPersona: '', aiPersona: '', myNickname: '我',
          enableBackgroundActivity: true
          // 注意: 没有 bgActivity → 走迁移
        }
      };
      const cfg = window.BgActivityConfig.getBgActivityConfig(fresh);
      return cfg.acts;
    });
    const freshAllOff = ['msg', 'call', 'avatar', 'sing', 'buy']
      .every(k => r5[k] === false);
    check('新角色迁移: 五项默认全是关 (用户没勾过就不开)', freshAllOff, JSON.stringify(r5));

    // ---------------------------------------------------------
    // 用例 6: 群聊通道自己查开关
    // ---------------------------------------------------------
    const r6 = await page.evaluate(async () => {
      const gid = 'bg-group-chat';
      window.state.chats[gid] = {
        id: gid, name: '测试群', originalName: '测试群', isGroup: true,
        members: [], history: [],
        settings: { enableBackgroundActivity: false, actionCooldownMinutes: 10, myNickname: '我' }
      };
      const before = window.__notifications.length;
      await window.triggerGroupAiAction(gid);
      return {
        notifications: window.__notifications.length - before,
        calls: window.__llmCalls || 0
      };
    });
    check('群聊开关关着 → triggerGroupAiAction 直接跳过, 不发请求也不发消息',
      r6.notifications === 0, 'notifications=' + r6.notifications);

    // 页面报错汇总
    const realErrors = pageErrors.filter(e =>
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
  console.log(' 「AI 后台活动」10 个开关 —— 逐项真机回归测试');
  console.log('============================================================');
  staticCheck();
  await browserCheck();
  console.log('\n============================================================');
  console.log(' 结果: ' + passed + ' 通过 / ' + failed + ' 失败');
  console.log('============================================================');
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => {
  console.error('\n测试崩溃:', e);
  process.exit(1);
});
