// ============================================================
// tests/auto-style-visible.test.cjs
// 「自动学到的语气」能不能被用户看见 —— 回归测试
//
// 跑法: node tests/auto-style-visible.test.cjs
//
// 【本测试守什么】
//   用户 2026-12-06 原话:
//     "角色设置里的语气范例一直是最开始我提炼的内容, 不是说动态挖掘吗?
//      后面挖掘的什么我看不到吗"
//
//   查证结论（也是本测试要守住的事实）:
//     · 挖掘一直在跑: ai-response.js 两处调 recordAiText
//     · 挖到的会落库: persistChatMeta → db.chats.put(chat) → settings 一起存
//     · 每轮挑 2 条注入: pickGoodSamples + GOOD_SAMPLE_TAKE
//   真问题只有一个: 界面上从来没展示过 goodSamples。
//   → 本测试守两块:
//     A. 链路没断（别哪天把 recordAiText 的调用删了, 池子就永远长不出来）
//     B. 新加的只读展示真的接上了（HTML 容器 + 渲染函数 + 不回写 textarea）
// ============================================================

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const P = (...p) => path.join(ROOT, ...p);
const read = (rel) => fs.readFileSync(P(...rel.split('/')), 'utf8');

let passed = 0;
let failed = 0;
const failedNames = [];
function ok(name, detail) { passed++; console.log('  [PASS] ' + name + (detail ? '  ' + detail : '')); }
function fail(name, detail) { failed++; failedNames.push(name); console.log('  [FAIL] ' + name + (detail ? '  ' + detail : '')); }
function check(name, cond, detail) { if (cond) ok(name, detail); else fail(name, detail); }
function section(t) { console.log('\n== ' + t + ' =='); }

function verGE(actual, floor) {
  const a = String(actual || '').replace(/^v/, '').split('.').map(Number);
  const b = String(floor || '').replace(/^v/, '').split('.').map(Number);
  if (a.length !== b.length || a.some(n => !Number.isFinite(n))) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return true;
}
function scriptVer(fileName) {
  const idx = read('index.html');
  const base = fileName.replace(/\.js$/, '').replace('.', '\\.');
  const m = idx.match(new RegExp('modules/' + base + '\\.js\\?v=([0-9.]+)'));
  return m ? m[1] : null;
}

// ============================================================
section('A. 挖掘链路没断');
{
  const ar = read('modules/ai-response.js');
  const calls = (ar.match(/StyleSelfCheck\.recordAiText\(/g) || []).length;
  check('ai-response.js 调了 recordAiText（≥2 处：主路径 + 推进模式）', calls >= 2, 'n=' + calls);
  check('只在【AI 文本消息】上喂', /aiMessage\.type === 'text'/.test(ar));
  check('群聊不喂', /!chat\.isGroup/.test(ar));

  const ss = read('modules/style-selfcheck.js');
  check('recordAiText 里有 judgeSample 判定', /judgeSample\(cleaned/.test(ss));
  check('判定通过才入池', /if \(judge\.ok\)/.test(ss));
  check('入池写的是 chat.settings.goodSamples', /pool\.push\(\{\s*t:\s*judge\.text/.test(ss));
  check('池子上限 40', /GOOD_POOL_MAX\s*=\s*40/.test(ss));
  check('每轮取 2 条', /GOOD_SAMPLE_TAKE\s*=\s*2/.test(ss));
  check('pickGoodSamples 真在提示词里被调', /const picked = pickGoodSamples\(chat\)/.test(ss));
  check('有去重（同一句不重复入池）', /pool\.some\(\(p\) => p && p\.t === judge\.text\)/.test(ss));

  // 落库: 挖掘完紧接着存消息 → persistChatMeta → db.chats.put
  const ms = read('modules/message-store.js');
  check('persistChatMeta 会整条存 chat（settings 一起落库）',
    /async function persistChatMeta[\s\S]{0,400}?db\.chats\.put\(cleanChat\)/.test(ms));
  check('存消息时调 persistChatMeta',
    /addMessageToChat[\s\S]{0,2500}?persistChatMeta\(chat\)/.test(ms));
}

// ============================================================
section('B. 新界面接上了');
{
  const idx = read('index.html');
  check('index.html 有只读展示容器 #ai-style-auto-samples',
    idx.indexOf('id="ai-style-auto-samples"') >= 0);
  check('容器在「语气范例」输入框之后',
    idx.indexOf('id="ai-style-few-shot"') < idx.indexOf('id="ai-style-auto-samples"'));
  check('容器是只读 div（不是可编辑控件）',
    /<div id="ai-style-auto-samples"/.test(idx));

  // 2026-12-06 用户拍板改手动精选后, 这块文案整个换了:
  //   池子不再是"自动挖的", 而是"用户亲手挑的" -> 40 条上限/挤最旧 那套说法没了。
  //   现在要说清楚的是: 怎么加 (长按气泡 -> 设精选) / 怎么删 (点 ×) / 每轮取几条。
  check('界面写明怎么加精选（长按气泡 -> 设精选）',
    idx.indexOf('长按') >= 0 && idx.indexOf('设精选') >= 0);
  check('界面写明怎么删（点 ×）', idx.indexOf('×') >= 0);
  check('界面写明每轮挑 2 条', idx.indexOf('每轮挑 2 条') >= 0);
  check('界面的标题不再叫「自动学到的语气」', !idx.includes('自动学到的语气'));

  const ev = read('modules/init-event-bindingsA.js');
  check('打开设置时渲染这块', /renderAutoStyleSamples/.test(ev));
  check('读的是 goodSamples', /settings\.goodSamples/.test(ev));
  check('最新排最上面（按 ts 倒序）', /sort\(\(a, b\) => \(\(b && b\.ts\) \|\| 0\) - \(\(a && a\.ts\) \|\| 0\)\)/.test(ev));
  check('用 textContent 渲染（不拼 innerHTML，防把 AI 的话当 HTML）',
    /txt\.textContent\s*=/.test(ev) && !/innerHTML/.test(ev.split('renderAutoStyleSamples')[1] || ''));
  check('每条截断，不把长句整段铺开', /slice\(0, 60\)/.test(ev));
  check('空池子提示用户去长按气泡设精选',
    /长按任意一条 AI 说的话/.test(ev) && /设精选/.test(ev));

  // 关键: 不能回写 textarea, 否则手填的范例会被自动池盖掉
  check('没有把池子回写到 styleFewShot',
    !/styleFewShot\s*=\s*[^;]*goodSamples/.test(ev));
  check('渲染块在 textarea 赋值之后（不打断原逻辑）',
    ev.indexOf("fewShotEl.value = chat.settings.styleFewShot") < ev.indexOf('renderAutoStyleSamples'));
}

// ============================================================
section('C. 手填范例与自动池是两个独立来源');
{
  const sb = {
    console, JSON, Math, Object, Array, String, RegExp, Set, Map, Number, Date, Promise,
    setTimeout, clearTimeout, setInterval, clearInterval
  };
  sb.window = sb;
  sb.window.state = { globalSettings: {}, chats: {}, activeChatId: null };
  sb.state = sb.window.state;
  sb.document = { addEventListener: () => {}, getElementById: () => null, querySelector: () => null };
  sb.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vm.createContext(sb);
  vm.runInContext(read('modules/style-few-shot.js'), sb, { filename: 'style-few-shot.js' });
  vm.runInContext(read('modules/style-selfcheck.js'), sb, { filename: 'style-selfcheck.js' });

  const chat = {
    id: 'c-both',
    name: '张怀瑾',
    settings: {
      styleFewShot: '用户：今天好累\n你：累就早点躺下。',
      goodSamples: [{ t: '哟，还知道回来。', ts: 2 }, { t: '累就早点躺下，别硬撑。', ts: 1 }]
    }
  };

  const few = sb.window.StyleFewShot.buildFewShotBlock(chat);
  check('手填范例能渲染出来', !!few && few.indexOf('范例') >= 0, 'len=' + (few || '').length);

  const self = sb.window.StyleSelfCheck.buildStyleSelfCheckBlock(chat);
  check('自动池能渲染出来（动态挖掘那块）', !!self && self.length > 0, 'len=' + (self || '').length);
  check('自动池的台词进了提示词',
    (self || '').indexOf('哟，还知道回来') >= 0 || (self || '').indexOf('别硬撑') >= 0,
    (self || '').slice(0, 80));

  check('两块内容互不覆盖（手填的不在自动池里）',
    (few || '').indexOf('哟，还知道回来') < 0);
}

// ============================================================
section('E. 收藏（pin）：喜欢的不被挤掉');
{
  const sb = {
    console, JSON, Math, Object, Array, String, RegExp, Set, Map, Number, Date, Promise,
    setTimeout, clearTimeout, setInterval, clearInterval
  };
  sb.window = sb;
  sb.window.state = { globalSettings: {}, chats: {}, activeChatId: null };
  sb.state = sb.window.state;
  sb.document = { addEventListener: () => {}, getElementById: () => null, querySelector: () => null };
  sb.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  // 落库桩：记下有没有被调
  let persisted = 0;
  sb.window.messageStore = { persistChatMeta: () => { persisted++; return Promise.resolve(); } };
  vm.createContext(sb);
  vm.runInContext(read('modules/style-few-shot.js'), sb, { filename: 'style-few-shot.js' });
  vm.runInContext(read('modules/style-selfcheck.js'), sb, { filename: 'style-selfcheck.js' });

  const SSC = sb.window.StyleSelfCheck;
  check('toggleGoodSamplePin 已导出', typeof SSC.toggleGoodSamplePin === 'function');
  check('trimGoodPool 已导出', typeof SSC.trimGoodPool === 'function');
  check('GOOD_POOL_MAX 暴露出来 = 40', SSC.GOOD_POOL_MAX === 40, 'got=' + SSC.GOOD_POOL_MAX);
  check('GOOD_PIN_MAX 暴露出来 = 20', SSC.GOOD_PIN_MAX === 20, 'got=' + SSC.GOOD_PIN_MAX);

  // ---- 核心: 非收藏超过 40 条时, 收藏的不被挤 ----
  // ⚠️ 测试数据必须是 41 条非收藏才真的触发挤压 —— 40 条时 budget=0, 一条都不删。
  const pool = [];
  for (let i = 0; i < 41; i++) pool.push({ t: '普通样本' + i, ts: 1000 + i });
  // 在中间插一条收藏的 (ts 很早, 按旧规则早该被挤掉)
  pool.splice(5, 0, { t: '我收藏的那句', ts: 1001, pin: true });

  const trimmed = SSC.trimGoodPool(pool);
  check('裁完 = 40 非收藏 + 1 收藏 = 41 条', trimmed.length === 41, 'len=' + trimmed.length);
  check('收藏的那条活下来了',
    trimmed.some((p) => p.t === '我收藏的那句' && p.pin),
    trimmed.map(p => p.t).slice(0, 8).join(','));
  check('挤掉的是最旧的非收藏（普通样本0）',
    !trimmed.some((p) => p.t === '普通样本0'));
  check('非收藏压回 40 条',
    trimmed.filter((p) => !p.pin).length === 40,
    'got=' + trimmed.filter((p) => !p.pin).length);
  check('池子保持 旧→新 顺序',
    trimmed[trimmed.length - 1].t === '普通样本40');

  // ---- 全收藏时不该删任何东西 ----
  const allPinned = [];
  for (let i = 0; i < 45; i++) allPinned.push({ t: 'p' + i, ts: i, pin: true });
  check('超过 40 条但全是收藏 → 一条不删（收藏不占名额）',
    SSC.trimGoodPool(allPinned).length === 45,
    'len=' + SSC.trimGoodPool(allPinned).length);

  // ---- toggleGoodSamplePin ----
  const chat = {
    id: 'c-pin',
    name: '张怀瑾',
    settings: {
      goodSamples: [
        { t: '哟，还知道回来。', ts: 1 },
        { t: '累就早点躺下，别硬撑。', ts: 2 }
      ]
    }
  };
  const r1 = SSC.toggleGoodSamplePin(chat, '哟，还知道回来。');
  check('收藏成功返回 ok', !!(r1 && r1.ok), JSON.stringify(r1));
  check('返回 pinned=true', r1 && r1.pinned === true);
  check('字段落到了 pin 上', chat.settings.goodSamples[0].pin === true);
  check('收藏后触发了落库', persisted >= 1, 'persisted=' + persisted);

  const r2 = SSC.toggleGoodSamplePin(chat, '哟，还知道回来。');
  check('再点一次 = 取消收藏', !!(r2 && r2.ok) && r2.pinned === false, JSON.stringify(r2));
  check('pin 字段被清掉（不是设成 false）',
    !Object.prototype.hasOwnProperty.call(chat.settings.goodSamples[0], 'pin'));
  check('取消后仍然落库', persisted >= 2, 'persisted=' + persisted);

  check('找不到的句子安全失败',
    SSC.toggleGoodSamplePin(chat, '没这句').ok === false);
  check('空 chat 安全失败', SSC.toggleGoodSamplePin(null, 'x').ok === false);

  // ---- 收藏名额上限 20 ----
  const chatFull = { id: 'c-full', settings: { goodSamples: [] } };
  for (let i = 0; i < 20; i++) chatFull.settings.goodSamples.push({ t: 'pin' + i, ts: i, pin: true });
  chatFull.settings.goodSamples.push({ t: '再来一条', ts: 99 });
  const rFull = SSC.toggleGoodSamplePin(chatFull, '再来一条');
  check('收藏满 20 条后拒绝', rFull && rFull.ok === false && rFull.reason === 'pin_full',
    JSON.stringify(rFull));
  check('拒绝时带出上限数字', rFull && rFull.limit === 20);
  check('拒绝时没把那条标成收藏',
    !chatFull.settings.goodSamples[20].pin);
}

// ============================================================
section('F. 回扫不会把收藏弄丢（原来会丢，已修）');
{
  const ss = read('modules/style-selfcheck.js');
  // seedFromHistory 合并时必须带上 pin —— 原来 push({t, ts}) 直接丢掉了
  check('合并时保留了 pin 字段',
    /const item = \{ t: p\.t, ts: Number\(p\.ts\) \|\| 0 \};/.test(ss)
    && /if \(p\.pin\) item\.pin = true;/.test(ss));
  check('采样前先把收藏全保住',
    /for \(const p of merged\) if \(p\.pin\) pushKeep\(p\)/.test(ss));
  check('采样只在非收藏里做', /unpinnedMerged\s*=\s*merged\.filter/.test(ss));
  check('名额只算非收藏（keepUnpinned）', /keepUnpinned/.test(ss));

  // recordAiText 里不再无脑 shift
  // ⚠️ 只截 recordAiText 那段来看 —— 注释里会引用旧写法 "while (...) pool.shift()" 当反例,
  //   全文搜会被自己的注释骗到 (这个坑刚踩过)。
  const recFn = ss.slice(ss.indexOf('function recordAiText'), ss.indexOf('function seedFromHistory'));
  check('入池后走 trimGoodPool', /trimGoodPool\(pool\)/.test(recFn));
  check('入池后不再有 while shift', !/pool\.shift\(\)/.test(recFn));
}

// ============================================================
section('G. 版本');
{
  const sw = read('sw.js');
  const cv = (sw.match(/const CACHE_VERSION = '([^']+)'/) || [])[1];
  check('sw.js CACHE_VERSION ≥ v0.2.163.0', verGE(cv, 'v0.2.163.0'), 'got=' + cv);
  check('sw.js 记了收藏功能', sw.indexOf('收藏') >= 0);
  check('init-event-bindingsA.js ?v= ≥ 0.0.58', verGE(scriptVer('init-event-bindingsA.js'), '0.0.58'),
    'got=' + scriptVer('init-event-bindingsA.js'));
  check('style-selfcheck.js ?v= ≥ 0.0.6', verGE(scriptVer('style-selfcheck.js'), '0.0.6'),
    'got=' + scriptVer('style-selfcheck.js'));
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + passed + ' / 失败 ' + failed);
if (failed > 0) {
  console.log('\n失败清单:');
  failedNames.forEach(n => console.log('  - ' + n));
  process.exit(1);
}
console.log('全部通过 ✅');
