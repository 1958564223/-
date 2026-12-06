// ============================================================
// tests/fewshot-wins.test.cjs
// 「用户手填的语气范例」必须真的起作用 —— v0.2.173.0 回归测试
//
// 跑法: node tests/fewshot-wins.test.cjs
//
// 【本测试守什么】
//   用户 2026-12-06 实测原话 (附截图):
//     "起码红圈里的得起作用吧"
//     "你不是弄了个示例句子框吗？合着模型根本没看见？"
//
//   根因: 提示词末尾的顺序 —— 手填的语气范例(带用户上下文的完整对话)
//   排在【前面】, 而精选块(没有上下文的孤立金句) + 反例块排在【最后】,
//   末尾权重最高 → 模型学成了"说一句短的、狠的、没头没尾的金句"。
//
//   本测试守:
//     A. few-shot 排在【最后】(单聊 / 推进模式 / 三个沙盒 一致)
//     B. 精选带上配对的用户句 (渲染成对话形式)
//     C. 反例的配对正例也是【带用户上文的完整回合】
//     D. 语气范例框输入即自动保存 (不用再点保存)
//     E. 界面上看得见"现在有几组范例进了提示词"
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
function ok(n, d) { passed++; console.log('  [PASS] ' + n + (d ? '  ' + d : '')); }
function fail(n, d) { failed++; failedNames.push(n); console.log('  [FAIL] ' + n + (d ? '  ' + d : '')); }
function check(n, c, d) { if (c) ok(n, d); else fail(n, d); }
function section(t) { console.log('\n== ' + t + ' =='); }

function loadHost() {
  const sb = {
    console, JSON, Math, Object, Array, String, RegExp, Set, Map, Number, Date, Promise,
    setTimeout, clearTimeout, setInterval, clearInterval
  };
  sb.window = sb;
  sb.window.StyleSelfCheck = { getPendingUserText: () => '' };
  sb.state = sb.window.state = { globalSettings: {}, chats: {}, activeChatId: null };
  sb.document = { addEventListener: () => {}, getElementById: () => null, querySelector: () => null };
  sb.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vm.createContext(sb);
  vm.runInContext(read('modules/style-few-shot.js'), sb, { filename: 'style-few-shot.js' });
  vm.runInContext(read('modules/settings-presets.js'), sb, { filename: 'settings-presets.js' });
  vm.runInContext(read('modules/style-selfcheck.js'), sb, { filename: 'style-selfcheck.js' });
  return sb;
}

const FEWSHOT_TEXT = [
  '用户：结果M4味儿太冲了',
  '你：活该，大清早的非要去闻什么M4的味儿，把自己熏到了吧？',
  '用户：你呢？不来当暖手宝？',
  '你：行，把被角往旁边挪点，老子现在就过去把你裹严实。'
].join('\n');

section('A. few-shot 排在提示词【最后】');
{
  const ar = read('modules/ai-response.js');
  const scPos = [];
  const fsPos = [];
  let i = -1;
  while ((i = ar.indexOf('systemPrompt += buildStyleSelfCheckBlock(chat);', i + 1)) >= 0) scPos.push(i);
  i = -1;
  while ((i = ar.indexOf('systemPrompt += buildStyleFewShotBlock(chat);', i + 1)) >= 0) fsPos.push(i);
  check('单聊 + 推进模式 两处都在', scPos.length === 2 && fsPos.length === 2,
    'selfcheck=' + scPos.length + ' fewshot=' + fsPos.length);
  check('每一处 few-shot 都在 selfcheck 后面 (末尾权重最高)',
    fsPos.length === scPos.length && fsPos.every((p, k) => p > scPos[k]),
    JSON.stringify({ scPos, fsPos }));

  const ss = read('modules/style-selfcheck.js');
  const sandboxSelf = ss.indexOf('const self = buildStyleSelfCheckBlock(chat);');
  const sandboxFew = ss.indexOf('fs.buildFewShotBlock(chat)', sandboxSelf);
  check('沙盒 buildSandboxStyleBlock 也是 few-shot 在后',
    sandboxSelf > 0 && sandboxFew > sandboxSelf,
    'self=' + sandboxSelf + ' few=' + sandboxFew);
}

section('B. 精选带上配对的用户句');
{
  const sb = loadHost();
  const SSC = sb.window.StyleSelfCheck;
  check('addFeaturedSample 收第三个参数 (用户句)',
    /function addFeaturedSample\(chat, text, prevUser\)/.test(read('modules/style-selfcheck.js')));
  check('enrichFeaturedWithUserCtx 已导出',
    typeof SSC.enrichFeaturedWithUserCtx === 'function');

  const chat = {
    id: 'c1', name: '张怀瑾', originalName: '张怀瑾',
    settings: {
      styleFewShot: FEWSHOT_TEXT,
      goodSamples: [
        { t: '去你的，什么死感', ts: 1, pin: true, u: '你怎么又这样' }
      ]
    }
  };
  const block = SSC.buildStyleSelfCheckBlock(chat);
  check('精选块带上了用户句', block.indexOf('用户：你怎么又这样') >= 0, block.slice(0, 120));
  check('精选块是「用户：/你：」对话形式',
    block.indexOf('你：去你的，什么死感') >= 0);
  check('不再用「」包着孤立句', block.indexOf('「去你的，什么死感」') < 0);
}

section('C. 反例的配对正例带用户上文');
{
  const sb = loadHost();
  const SSC = sb.window.StyleSelfCheck;
  // 精选没有 u (存量精选), 但手填的语气范例里有完整对话 → 正例应该借它的
  const chat = {
    id: 'c2', name: '张怀瑾', originalName: '张怀瑾',
    settings: {
      styleFewShot: FEWSHOT_TEXT,
      goodSamples: [{ t: '去你的，什么死感', ts: 1, pin: true }],
      antiSamples: [{ t: '蒸了多久啊，鸡肉没柴吧', note: '凭空说鸡肉柴，属于乌鸦嘴' }]
    }
  };
  const block = SSC.buildStyleSelfCheckBlock(chat);
  check('反例块还在', block.indexOf('【这几句不要学】') >= 0);
  check('「改成这样」给的是带用户上文的完整回合',
    block.indexOf('用户：结果M4味儿太冲了') >= 0, block.slice(0, 260));
  check('不再拿孤立单句当"改成这样"',
    block.indexOf('· 「去你的，什么死感」') < 0);
}

section('D. 语气范例输入即自动保存');
{
  const a = read('modules/init-event-bindingsA.js');
  check('有 autoSaveBound 防重复绑定', a.indexOf('autoSaveBound') >= 0);
  check('input 时写回 chat.settings.styleFewShot',
    /ch\.settings\.styleFewShot\s*=\s*val/.test(a));
  check('落库走 messageStore.persistChatMeta',
    /messageStore\?\.persistChatMeta\?\.\(ch\)/.test(a));
  check('有 updateFewShotHint (看得见的反馈)',
    /function updateFewShotHint\(/.test(a));
}

section('E. 界面上看得见"进了多少组"');
{
  const idx = read('index.html');
  check('index.html 有 ai-style-few-shot-hint 元素', idx.indexOf('ai-style-few-shot-hint') >= 0);
  check('说明里写了"打字即自动保存"', idx.indexOf('打字即自动保存') >= 0);
  const a = read('modules/init-event-bindingsA.js');
  check('hint 里显示"会进提示词"', a.indexOf('会进提示词') >= 0);
}

section('F. 版本号');
{
  const sw = read('sw.js');
  check('CACHE_VERSION = v0.2.173.0', sw.indexOf("const CACHE_VERSION = 'v0.2.173.0';") >= 0);
  check('sw.js 有 v0.2.173.0 说明块', sw.indexOf('v0.2.173.0 ──') >= 0);
  const idx = read('index.html');
  check('style-selfcheck ?v= 0.0.12', /style-selfcheck\.js\?v=0\.0\.12/.test(idx));
  check('ai-response ?v= 0.0.77', /ai-response\.js\?v=0\.0\.77/.test(idx));
  check('init-event-bindingsA ?v= 0.0.62', /init-event-bindingsA\.js\?v=0\.0\.62/.test(idx));
  check('init-event-bindingsB ?v= 0.0.51', /init-event-bindingsB\.js\?v=0\.0\.51/.test(idx));
}

console.log('\n========================================');
console.log('通过: ' + passed + '  失败: ' + failed);
if (failed) {
  console.log('失败项:\n  - ' + failedNames.join('\n  - '));
  process.exit(1);
}
console.log('全部通过');
