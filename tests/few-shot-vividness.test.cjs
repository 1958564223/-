// ============================================================
// tests/few-shot-vividness.test.cjs
// 「语气范例没进提示词 / 进了也没学到接话」的回归测试
//
// 跑法: node tests/few-shot-vividness.test.cjs
//
// 【本测试守什么】
//   用户 2026-12-06 实测原话:
//     "为什么加了示例句型, DeepSeek 还是一点没学到 Gemini 那种活人感十足的嘴贱语气呢,
//      是示例没被看见吗"
//     "你不是弄了个示例句子框吗？合着模型根本没看见？"
//
//   诊断结论 (用真实语料 + 导出 settings 实证):
//     ① 用户的 chat.settings 里根本没有 styleFewShot → 范例块一直是空的
//     ② 就算填了, 解析器把 Gemini 的连发气泡拆成没有用户上文的孤立金句
//        → 提示词里一行「用户：」都没有 → 模型学不到"怎么接话"
//     ③ Part 6 第一节的正例全是通用平淡句 → 教出来的就是模板腔
//
//   本测试守:
//     A. AI 连发气泡合并成一组 (不再拆成孤立金句)
//     B. 优先保留【有用户上文】的组
//     C. 每轮给 4 组 (不是 2 组) + 每组 AI 气泡 ≤ 3 条
//     D. 直接粘导出的 JSON 也能解析
//     E. 空框 / 无格式文本仍然返回空 (别把别的东西塞进提示词)
//     F. Part 6 第一节的正例不再用旧的平淡句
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

// ------------------------------------------------------------
// 载入 style-few-shot.js (只需要它自己)
// ------------------------------------------------------------
function loadFewShot() {
  const sb = {
    console, JSON, Math, Object, Array, String, RegExp, Set, Map, Number, Date, Promise,
    setTimeout, clearTimeout, setInterval, clearInterval
  };
  sb.window = sb;
  sb.window.StyleSelfCheck = { getPendingUserText: () => '' };
  vm.createContext(sb);
  vm.runInContext(read('modules/style-few-shot.js'), sb, { filename: 'style-few-shot.js' });
  return sb;
}

// 一段"Gemini 风格"的原始记录: 一句用户话 → AI 连发 3 个气泡
const RAW_MULTI_BUBBLE = [
  '用户：今天好累啊',
  '沈清越：你这是被谁榨干了',
  '沈清越：靠, 终于完了?',
  '沈清越：现在能瘫一会儿了吧',
  '用户：我回来了',
  '沈清越：哟，还知道回来。',
  '沈清越：这大晚上的，跑哪浪去了',
  '沈清越：说, 老实交代'
].join('\n');

section('A. AI 连发气泡合并成一组 (核心修复)');
{
  const sb = loadFewShot();
  const F = sb.window.StyleFewShot;
  const chat = { id: 'c1', name: '沈清越', originalName: '沈清越', settings: { styleFewShot: RAW_MULTI_BUBBLE } };

  const turns = F.parseFewShot(RAW_MULTI_BUBBLE, chat);
  check('解析出 2 组 (不是 6 组)', turns.length === 2, 'got=' + turns.length);
  check('第 1 组有用户上文', turns[0].user === '今天好累啊', JSON.stringify(turns[0].user));
  check('第 1 组把 3 条 AI 气泡并成一条 (用换行连)', turns[0].ai.split('\n').length === 3,
    JSON.stringify(turns[0].ai));
  check('对外契约: ai 仍是字符串 (不是数组)', typeof turns[0].ai === 'string');

  const block = F.buildFewShotBlock(chat);
  const userLines = (block.match(/^用户：/gm) || []).length;
  const aiLines = (block.match(/^你：/gm) || []).length;
  check('提示词里有「用户：」行 (修复前是 0 行)', userLines >= 1, 'user=' + userLines);
  check('提示词里 AI 台词是连发的多行', aiLines >= 3, 'ai=' + aiLines);
  check('三句台词都在里面',
    block.indexOf('你这是被谁榨干了') >= 0 &&
    block.indexOf('靠, 终于完了?') >= 0 &&
    block.indexOf('现在能瘫一会儿了吧') >= 0);
  check('块尾不再写死"这两句"', block.indexOf('这两句是给你学语气的') < 0);
  check('块尾改成"这些是给你学语气的"', block.indexOf('这些是给你学语气的') >= 0);
}

section('B. 优先保留【有用户上文】的组');
{
  const sb = loadFewShot();
  const F = sb.window.StyleFewShot;
  // 前 12 组全是"AI 主动开口"(没有用户句), 最后 4 组才有用户上下文
  const lines = [];
  for (let i = 0; i < 12; i++) lines.push('沈清越：主动说的第 ' + i + ' 句');
  for (let i = 0; i < 4; i++) {
    lines.push('用户：问的第 ' + i + ' 句');
    lines.push('沈清越：答的第 ' + i + ' 句');
  }
  const raw = lines.join('\n');
  const chat = { id: 'c2', name: '沈清越', originalName: '沈清越', settings: { styleFewShot: raw } };

  const turns = F.parseFewShot(raw, chat);
  const withCtx = turns.filter(t => t.user).length;
  // ⚠️ 12 条连续的"AI 主动开口"会被合并成【1 组】(中间没有用户句) —— 这正是本次修复的效果
  check('解析出 5 组 (12 条连发合并成 1 组 + 4 组有上文)', turns.length === 5, 'got=' + turns.length);
  check('有用户上文的组是 4 个', withCtx === 4, 'got=' + withCtx);

  const block = F.buildFewShotBlock(chat);
  const userLines = (block.match(/^用户：/gm) || []).length;
  check('提示词里一定有用户上下文行', userLines >= 1, 'user=' + userLines);
  check('优先给有上文的组 (不全是"主动开口")',
    block.indexOf('答的第') >= 0, block.slice(0, 60));
}

section('C. 每轮给 4 组 + 每组 AI 气泡 ≤ 3 条');
{
  const sb = loadFewShot();
  const F = sb.window.StyleFewShot;
  // 造 12 组, 每组 AI 连发 6 条
  const lines = [];
  for (let i = 0; i < 12; i++) {
    lines.push('用户：问 ' + i);
    for (let k = 0; k < 6; k++) lines.push('沈清越：答 ' + i + '-' + k);
  }
  const raw = lines.join('\n');
  const chat = { id: 'c3', name: '沈清越', originalName: '沈清越', settings: { styleFewShot: raw } };

  const block = F.buildFewShotBlock(chat);
  const userLines = (block.match(/^用户：/gm) || []).length;
  const aiLines = (block.match(/^你：/gm) || []).length;
  check('一轮给 4 组 (4 行用户上下文)', userLines === 4, 'user=' + userLines);
  check('每组 AI 最多 3 条 → 最多 12 行台词', aiLines <= 12, 'ai=' + aiLines);
  check('确实给到了 12 行 (4 组 × 3 条)', aiLines === 12, 'ai=' + aiLines);
}

section('D. 直接粘 330 导出的 JSON 也能解析');
{
  const sb = loadFewShot();
  const F = sb.window.StyleFewShot;
  const exported = {
    type: 'ePhoneChatExport',
    chatData: {
      id: 'c4', name: '沈清越', originalName: '沈清越',
      settings: {},
      history: [
        { role: 'user', type: 'text', content: '在干嘛呢' },
        { role: 'assistant', type: 'text', senderName: '沈清越', content: '想你' },
        { role: 'assistant', type: 'text', senderName: '沈清越', content: '想得心里发慌' },
        { role: 'assistant', type: 'sticker', content: 'https://x/y.jpg', meaning: '摸摸头' },
        { role: 'system', type: 'text', content: '系统通知' }
      ]
    }
  };
  const rawJson = JSON.stringify(exported);
  const chat = { id: 'c4', name: '沈清越', originalName: '沈清越', settings: { styleFewShot: rawJson } };

  const turns = F.parseFewShot(rawJson, chat);
  check('JSON 也能解析出组', turns.length === 1, 'got=' + turns.length);
  check('用户句被认出来', turns[0] && turns[0].user === '在干嘛呢', JSON.stringify(turns[0] && turns[0].user));
  check('AI 两条合并进同一组', turns[0] && turns[0].ai.split('\n').length === 2,
    JSON.stringify(turns[0] && turns[0].ai));
  check('贴图被跳过 (不是 text)', turns[0] && turns[0].ai.indexOf('jpg') < 0);
  check('系统消息被跳过', turns[0] && turns[0].ai.indexOf('系统通知') < 0);

  const block = F.buildFewShotBlock(chat);
  check('JSON 路径能渲染出范例块', !!block && block.indexOf('范例') >= 0);
  check('JSON 路径保留用户上下文', block.indexOf('用户：在干嘛呢') >= 0);

  // 顶层数组也要支持
  const arrRaw = JSON.stringify(exported.chatData.history);
  const turns2 = F.parseFewShot(arrRaw, chat);
  check('顶层数组格式也支持', turns2.length === 1, 'got=' + turns2.length);

  // 顶层 { history: [...] }
  const hRaw = JSON.stringify({ history: exported.chatData.history });
  const turns3 = F.parseFewShot(hRaw, chat);
  check('顶层 { history: [...] } 也支持', turns3.length === 1, 'got=' + turns3.length);
}

section('E. 空框 / 无格式文本仍然返回空 (别乱塞)');
{
  const sb = loadFewShot();
  const F = sb.window.StyleFewShot;
  check('空 settings → 空串', F.buildFewShotBlock({ id: 'x', name: 'A', settings: {} }) === '');
  check('没有 settings → 空串', F.buildFewShotBlock({ id: 'x', name: 'A' }) === '');
  check('无格式的乱话 → 空串',
    F.buildFewShotBlock({ id: 'x', name: 'A', settings: { styleFewShot: '就是一段没有任何格式的普通文字' } }) === '');
  check('不存在的 JSON → 空串',
    F.buildFewShotBlock({ id: 'x', name: 'A', settings: { styleFewShot: '{不是JSON' } }) === '');
  check('群聊 → 空串', F.buildFewShotBlock({ id: 'x', isGroup: true, settings: { styleFewShot: RAW_MULTI_BUBBLE } }) === '');
}

section('F. Part 6 第一节的正例不再用旧的平淡句');
{
  const src = read('modules/settings-presets.js');
  // 只取 Part 6 那一段常量 (整个文件里别的地方有角色专属的词是正常的)
  const blockStart = src.indexOf('const HUMAN_TONE_SINGLE_BLOCK = `');
  const blockEnd = src.indexOf('`;', blockStart);
  check('找得到 HUMAN_TONE_SINGLE_BLOCK', blockStart >= 0 && blockEnd > blockStart);
  const part6 = src.slice(blockStart, blockEnd);

  const oldFlat = [
    '✓ 吃的啥呀 / 今天这顿什么菜啊',
    '✓ 走去哪儿啊 / 我也想出去溜达溜达',
    '✓ 靠 终于完了 / 现在能瘫一会儿了',
    '✓ 嗯！为啥 / 好事啊'
  ];
  // ⚠️ 必须带行尾再查 —— 新句 "✓ 嗯！为啥 / 好事啊，说来听听" 的前缀正好是旧句,
  //    不带锚点会子串误报。
  const oldGone = oldFlat.filter(t => part6.indexOf(t + '\r\n') >= 0);
  check('旧的平淡正例已全部换掉', oldGone.length === 0, oldGone.join(' | '));

  const newOnes = [
    '✓ 吃的啥呀 / 这顿是自己做的还是买的呀',
    '✓ 走去哪儿啊 / 溜达一圈回来跟我说说外面啥样',
    '✓ 靠 终于完了 / 可算完事儿了，现在能瘫一会儿了吧',
    '✓ 嗯！为啥 / 好事啊，说来听听'
  ];
  const missing = newOnes.filter(t => part6.indexOf(t) < 0);
  check('新的正例都在', missing.length === 0, missing.join(' | '));

  check('✗ 那批乌鸦嘴/八股的反例没被删',
    part6.indexOf('✗ 慢慢吃，别噎着了') >= 0 &&
    part6.indexOf('✗ 你开心就好，这说明你最近的状态确实在慢慢变好') >= 0);
  check('Part 6 章节数没变 (刻意不新加章节 — 结构化清单会被模型当格式模仿)',
    (part6.match(/^## [一二三四五六]、/gm) || []).length === 6,
    'count=' + (part6.match(/^## [一二三四五六]、/gm) || []).length);
  check('没往 Part 6 里塞角色专属的词',
    part6.indexOf('傻宝贝') < 0 && part6.indexOf('小馋猫') < 0 && part6.indexOf('崽') < 0);
}

section('G. 版本号');
{
  const idx = read('index.html');
  check('style-few-shot.js ?v= 已 bump', /style-few-shot\.js\?v=0\.0\.3/.test(idx));
  check('settings-presets.js ?v= 已 bump', /settings-presets\.js\?v=0\.0\.102/.test(idx));
  const sw = read('sw.js');
  check('CACHE_VERSION = v0.2.173.0', sw.indexOf("const CACHE_VERSION = 'v0.2.173.0';") >= 0);
  check('sw.js 里有 v0.2.173.0 的版本说明', sw.indexOf('v0.2.173.0 ──') >= 0);
}

console.log('\n========================================');
console.log('通过: ' + passed + '  失败: ' + failed);
if (failed) {
  console.log('失败项:\n  - ' + failedNames.join('\n  - '));
  process.exit(1);
}
console.log('全部通过');
