// ============================================================
// tests/pet-action-directive.test.cjs
// 宠物指令 (pet_action) 容错解析 + 外露剥离 —— 回归测试
//
// 跑法: node tests/pet-action-directive.test.cjs
//
// 【本测试守什么】
//   ① 解析: 模型把 pet_action 写成各种形态 (Python 元组 / JSON 内嵌 / 裸写法 /
//      中文动作词) 时, 都能提出来 → 宠物真的被照顾, 指令不再露在气泡上。
//   ② 括号: 宠物名里带全角括号 (pet='张玄楼（安安）') 不能把片段截断。
//   ③ 接线: index.html 挂了新模块、ai-response.js 的 parseAiResponse 是包装版、
//      tts-expression.js 落库层兜底调 strip()、pet-nest.js 名字模糊匹配、
//      提示词里补了"必须独立成条"的正例、sw.js 的 CACHE_VERSION 已 bump。
//
// 【为什么要有这个】2026-12-05 用户实机截图
//   AI 说: 行啊, 既然安安点名要我抱, 那我就勉为其难把它抱起来。
//          (pet_action, action='play', pet='张玄楼（安安）')
//   指令原样露在气泡上, 宠物也没被真的陪玩。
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
function ok(name, detail) {
  passed++;
  console.log('  [PASS] ' + name + (detail ? '  ' + detail : ''));
}
function fail(name, detail) {
  failed++;
  failedNames.push(name);
  console.log('  [FAIL] ' + name + (detail ? '  ' + detail : ''));
}
function check(name, cond, detail) {
  if (cond) ok(name, detail);
  else fail(name, detail);
}
function section(title) {
  console.log('\n== ' + title + ' ==');
}

// 版本号比较: actual >= floor ?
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

// 从 index.html 取某个模块的 ?v= 版本号
// ⚠️ fileName 传的是 'xxx.js', 拼正则时别再拼一次 .js
function scriptVer(fileName) {
  const idx = read('index.html');
  const base = fileName.replace(/\.js$/, '').replace('.', '\\.');
  const m = idx.match(new RegExp('modules/' + base + '\\.js\\?v=([0-9.]+)'));
  return m ? m[1] : null;
}

// ============================================================
// 载入被测模块 (浏览器里是 window.PetActionDirective, node 里是 module.exports)
// ============================================================
const src = read('modules/pet-action-directive.js');
const sandbox = { window: {}, console, module: { exports: {} } };
sandbox.window.window = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'pet-action-directive.js' });
const D = sandbox.window.PetActionDirective;

section('模块载入');
check('window.PetActionDirective 已挂上', !!D);
check('extract / strip 都在', typeof D.extract === 'function' && typeof D.strip === 'function');

// ============================================================
// ① 核心: 用户实机那条
// ============================================================
section('① 实机截图那条（Python 元组 + 全角括号宠物名）');

const REAL = '行啊，既然安安点名要我抱，那我就勉为其难把它抱起来。'
  + "(pet_action, action='play', pet='张玄楼（安安）') "
  + '某人要是眼红的话，自己过来排队。';

const r1 = D.extract(REAL);
check('提出一条指令', r1.actions.length === 1, 'actions=' + JSON.stringify(r1.actions));
check('action = play', r1.actions[0] && r1.actions[0].action === 'play');
check('pet = 张玄楼（安安）', r1.actions[0] && r1.actions[0].pet === '张玄楼（安安）',
  r1.actions[0] ? r1.actions[0].pet : '(无)');
check('原文里没有 pet_action 了', r1.text.indexOf('pet_action') < 0, r1.text);
check('原文没有多余的空格',
  r1.text.indexOf('。 ') < 0 && r1.text.indexOf('  ') < 0, JSON.stringify(r1.text));
check('前后两句都还在',
  r1.text.indexOf('行啊') === 0 && r1.text.indexOf('某人要是眼红') > 0);

// ============================================================
// ② 各种写法都要认出来
// ============================================================
section('② 各种写法');

const cases = [
  { name: 'Python 元组 + 双引号', text: '好。("pet_action", action="feed", pet="安安")', action: 'feed', pet: '安安' },
  { name: 'JSON 对象内嵌在台词里', text: '我来喂它。{"type": "pet_action", "action": "feed", "pet": "安安"}', action: 'feed', pet: '安安' },
  { name: '方括号元组', text: '摸摸它。[pet_action, action=comfort, pet=安安]', action: 'comfort', pet: '安安' },
  { name: '函数调用写法', text: '陪它玩。(pet_action(action="play", pet="安安"))', action: 'play', pet: '安安' },
  { name: '裸写法（无括号，吃到行尾）', text: '我摸摸它。pet_action, action=comfort, pet=安安', action: 'comfort', pet: '安安' },
  { name: '中文动作词', text: "(pet_action, action='陪玩', pet='安安')", action: 'play', pet: '安安' },
  { name: '中文动作词 摸摸', text: "(pet_action, action='摸摸', pet='安安')", action: 'comfort', pet: '安安' },
  { name: 'pet_name 字段名', text: "(pet_action, action='play', pet_name='安安')", action: 'play', pet: '安安' }
];

for (const c of cases) {
  const r = D.extract(c.text);
  const gotAction = r.actions[0] && r.actions[0].action;
  const gotPet = r.actions[0] && r.actions[0].pet;
  check(c.name + ' → action', gotAction === c.action, 'got=' + gotAction);
  check(c.name + ' → pet', gotPet === c.pet, 'got=' + gotPet);
  check(c.name + ' → 原文剥干净', r.text.indexOf('pet_action') < 0, JSON.stringify(r.text));
}

// ============================================================
// ③ 不该误伤
// ============================================================
section('③ 不该误伤');

const noDirective = D.extract('我今天下班早，想去楼下走走。');
check('普通文本原样返回', noDirective.text === '我今天下班早，想去楼下走走。');
check('普通文本不产生指令', noDirective.actions.length === 0);

const empty = D.extract('');
check('空串安全', empty.text === '' && empty.actions.length === 0);

const nullish = D.extract(null);
check('null 安全', nullish.text === '' && nullish.actions.length === 0);

// 只有指令没有别的 → 剥完是空串 (调用方据此丢掉这条, 不生成空气泡)
const onlyDirective = D.extract("(pet_action, action='play', pet='安安')");
check('整条只有指令 → 剥完空串', onlyDirective.text === '', JSON.stringify(onlyDirective.text));
check('整条只有指令 → 指令仍提出来了', onlyDirective.actions.length === 1);

// 两条指令
const two = D.extract("(pet_action, action='feed', pet='安安') 然后 (pet_action, action='play', pet='安安')");
check('两条指令都提出来', two.actions.length === 2, 'n=' + two.actions.length);
check('两条指令顺序对',
  two.actions[0] && two.actions[0].action === 'feed' && two.actions[1] && two.actions[1].action === 'play');
check('两条指令原文剥干净', two.text.indexOf('pet_action') < 0, JSON.stringify(two.text));

// 标准 JSON 消息形态 (本来就该是独立消息) —— extract 也认得
const stdJson = D.extract('{"type": "pet_action", "action": "play", "pet": "安安"}');
check('标准 JSON 形态也认得', stdJson.actions.length === 1 && stdJson.actions[0].action === 'play');

// strip(): 只剥不解析
const stripped = D.strip(REAL);
check('strip 把指令剥掉', stripped.indexOf('pet_action') < 0);
check('strip 保留其余文字', stripped.indexOf('行啊') === 0 && stripped.indexOf('某人') > 0);
check('strip 对普通文本是幂等的', D.strip('没有指令的一段话') === '没有指令的一段话');

// ============================================================
// ④ 集成: ai-response.js 的 applyEmbeddedPetActions
// ============================================================
section('④ 集成（ai-response.js 的 applyEmbeddedPetActions）');

const arSrc = read('modules/ai-response.js');

check('applyEmbeddedPetActions 存在', arSrc.indexOf('function applyEmbeddedPetActions(') >= 0);
check('parseAiResponseRaw 存在', arSrc.indexOf('function parseAiResponseRaw(') >= 0);
check('parseAiResponse 是包装版',
  /function parseAiResponse\(content\)\s*\{\s*return applyEmbeddedPetActions\(parseAiResponseRaw\(content\)\);\s*\}/.test(arSrc));

// 把 applyEmbeddedPetActions 从源码里抠出来, 在沙盒里跑真实逻辑
function extractFunction(code, name) {
  const start = code.indexOf('function ' + name + '(');
  if (start < 0) return null;
  let depth = 0;
  let started = false;
  for (let i = start; i < code.length; i++) {
    const ch = code[i];
    if (ch === '{') { depth++; started = true; continue; }
    if (ch === '}') {
      depth--;
      if (started && depth === 0) return code.slice(start, i + 1);
    }
  }
  return null;
}

const fnSrc = extractFunction(arSrc, 'applyEmbeddedPetActions');
check('能从源码里抠出 applyEmbeddedPetActions', !!fnSrc);

if (fnSrc) {
  const sb2 = { window: { PetActionDirective: D }, console, Object, Array };
  vm.createContext(sb2);
  // 用函数表达式求值, 直接拿返回值 —— 包一层括号就只是表达式, 不会挂到沙盒全局上
  const applyEmbedded = vm.runInContext('(' + fnSrc + ')', sb2, {
    filename: 'applyEmbeddedPetActions'
  });
  check('抠出来的函数能跑', typeof applyEmbedded === 'function');

  // 场景 A: 模型把指令塞进 text 的 content (实机截图)
  const msgsA = applyEmbedded([
    { type: 'text', name: '张玄楼', content: REAL }
  ]);
  check('场景A: 变成两条 (text + pet_action)', msgsA.length === 2, 'n=' + msgsA.length);
  check('场景A: 第一条是 text', msgsA[0] && msgsA[0].type === 'text');
  check('场景A: text 内容已剥干净', msgsA[0] && msgsA[0].content.indexOf('pet_action') < 0);
  check('场景A: 第二条是 pet_action', msgsA[1] && msgsA[1].type === 'pet_action');
  check('场景A: pet_action 带 action', msgsA[1] && msgsA[1].action === 'play');
  check('场景A: pet_action 带 pet', msgsA[1] && msgsA[1].pet === '张玄楼（安安）');
  check('场景A: pet_action 继承说话人 name', msgsA[1] && msgsA[1].name === '张玄楼');

  // 场景 B: 正常的独立 pet_action 消息 —— 不能被动到
  const msgsB = applyEmbedded([
    { type: 'pet_action', action: 'feed', pet: '安安' },
    { type: 'text', name: '张玄楼', content: '吃饭啦。' }
  ]);
  check('场景B: 独立的 pet_action 原样保留', msgsB.length === 2 && msgsB[0].type === 'pet_action'
    && msgsB[0].action === 'feed' && msgsB[0].pet === '安安');
  check('场景B: 普通 text 没被动过', msgsB[1] && msgsB[1].content === '吃饭啦。');

  // 场景 C: 语音消息里也塞了指令 → 同样提取 + 剥掉
  const msgsC = applyEmbedded([
    { type: 'voice_message', name: '张玄楼', content: "(pet_action, action='play', pet='安安') 抱抱～" }
  ]);
  check('场景C: 语音消息里的指令也提出来', msgsC.length === 2 && msgsC[1] && msgsC[1].type === 'pet_action');
  check('场景C: 语音正文剥干净', msgsC[0] && msgsC[0].content.indexOf('pet_action') < 0, JSON.stringify(msgsC[0] && msgsC[0].content));

  // 场景 D: 整条 text 只有指令 → text 变空串 (落库层会跳过, 不生成空气泡)
  const msgsD = applyEmbedded([
    { type: 'text', name: '张玄楼', content: "(pet_action, action='play', pet='安安')" }
  ]);
  check('场景D: 剥成空串', msgsD[0] && msgsD[0].content === '', JSON.stringify(msgsD[0] && msgsD[0].content));
  check('场景D: 动作照样提出来', msgsD.length === 2 && msgsD[1] && msgsD[1].type === 'pet_action');

  // 场景 E: 数组为空 / 非数组
  check('场景E: 空数组安全', applyEmbedded([]).length === 0);
  check('场景E: 非数组原样返回', applyEmbedded(null) === null);
}

// ============================================================
// ④b 集成: pet-nest.js 的 matchPetByName（宠物名模糊匹配）
// ============================================================
section('④b 集成（pet-nest.js 的 matchPetByName）');

const nestSrc = read('modules/pet-nest.js');
const mfnSrc = extractFunction(nestSrc, 'matchPetByName');
check('能从源码里抠出 matchPetByName', !!mfnSrc);

if (mfnSrc) {
  const sb3 = { console, Object, Array, String, Math };
  vm.createContext(sb3);
  const matchPetByName = vm.runInContext('(' + mfnSrc + ')', sb3, { filename: 'matchPetByName' });

  const pets = [
    { id: 1, name: '安安' },
    { id: 2, name: '小黑' }
  ];

  check('完全相等', (() => {
    const r = matchPetByName(pets, '小黑');
    return r && r.id === 2;
  })());
  check('群里显示名（带全角括号）→ 找到里面的名字', (() => {
    const r = matchPetByName(pets, '张玄楼（安安）');
    return r && r.id === 1;
  })());
  check('反过来：宠物名带括号，wanted 是里面的名字', (() => {
    const r = matchPetByName([{ id: 3, name: '张玄楼（安安）' }], '安安');
    return r && r.id === 3;
  })());
  check('去掉括号后缀后相等', (() => {
    const r = matchPetByName([{ id: 4, name: '张玄楼' }], '张玄楼（安安）');
    return r && r.id === 4;
  })());
  check('包含匹配', (() => {
    const r = matchPetByName(pets, '小黑了');
    return r && r.id === 2;
  })());
  check('单字不乱匹配', matchPetByName(pets, '小') === null);
  check('完全找不到 → null', matchPetByName(pets, '旺财') === null);
  check('空名字 → null', matchPetByName(pets, '') === null);
  check('空列表 → null', matchPetByName([], '安安') === null);
}

// ============================================================
// ⑤b 回归: 上一轮 (v0.2.159.0) 的剥语气声 + undefined 拦截没被本轮改坏
// ============================================================
section('⑤b 回归（normalizePlainTextContent 没被改坏）');

const ttsFull = read('modules/tts-expression.js');

function loadTts(withDirective) {
  const sb = { window: {}, console, Object, Array, String, Math, JSON, RegExp };
  sb.window.window = sb.window;
  if (withDirective) sb.window.PetActionDirective = D;
  vm.createContext(sb);
  vm.runInContext(ttsFull, sb, { filename: 'tts-expression.js' });
  return sb.window;
}

// 主路径: pet-action-directive.js 已加载
const winMain = loadTts(true);
const NPT = winMain.normalizePlainTextContent;

check('normalizePlainTextContent 已挂上', typeof NPT === 'function');
if (typeof NPT === 'function') {
  check('剥语气声 (chuckle)', NPT('(chuckle) 你终于来了！') === '你终于来了！', NPT('(chuckle) 你终于来了！'));
  check('剥停顿标记 <#0.3#>', NPT('你好<#0.3#>呀') === '你好呀', NPT('你好<#0.3#>呀'));
  check('剥 [[语音:x]] 指令', NPT('[[语音:happy]]你终于来了') === '你终于来了', NPT('[[语音:happy]]你终于来了'));
  check('拦 undefined', NPT('undefined') === '', JSON.stringify(NPT('undefined')));
  check('拦 null', NPT('null') === '');
  check('拦 NaN', NPT('NaN') === '');
  check('保留中文括号 (笑)', NPT('(笑) 你好') === '(笑) 你好', NPT('(笑) 你好'));
  check('剥完没内容 → 空串（不退回原文）', NPT('(chuckle)') === '');
  check('普通文本原样', NPT('今天天气不错') === '今天天气不错');
  // 本轮新增
  check('本轮: 顺带剥掉宠物指令残留',
    NPT("(pet_action, action='play', pet='安安') 抱抱～") === '抱抱～',
    NPT("(pet_action, action='play', pet='安安') 抱抱～"));
  check('本轮: 剥完宠物指令后空格也收拾干净',
    NPT('抱起来。(pet_action, action=\'play\', pet=\'安安\') 某人要来。') === '抱起来。某人要来。',
    NPT('抱起来。(pet_action, action=\'play\', pet=\'安安\') 某人要来。'));
}

// 兜底路径: pet-action-directive.js 没加载 → 也不能让指令外露
const winFallback = loadTts(false);
const NPTF = winFallback.normalizePlainTextContent;
check('兜底: stripPetActionFallback 已挂上', typeof winFallback.stripPetActionFallback === 'function');
if (typeof NPTF === 'function') {
  const fb = NPTF("(pet_action, action='play', pet='安安') 抱抱～");
  check('兜底: 指令不再原样外露', fb.indexOf('pet_action') < 0, JSON.stringify(fb));
  check('兜底: 正文还在', fb.indexOf('抱抱') >= 0, JSON.stringify(fb));
  check('兜底: 不影响普通文本', NPTF('今天天气不错') === '今天天气不错');
}

// ============================================================
// ⑥ 接线
// ============================================================
section('⑥ 接线');

const idx = read('index.html');
const swSrc = read('sw.js');
const ttsSrc = read('modules/tts-expression.js');
const presetSrc = read('modules/settings-presets.js');

check('index.html 挂了 pet-action-directive.js', idx.indexOf('modules/pet-action-directive.js?v=') >= 0);
check('pet-action-directive.js 排在 tts-expression.js 前面',
  idx.indexOf('modules/pet-action-directive.js?v=') > 0
  && idx.indexOf('modules/pet-action-directive.js?v=') < idx.indexOf('modules/tts-expression.js?v='));

check('tts-expression.js 落库层调 strip()',
  /window\.PetActionDirective[\s\S]{0,120}?\.strip\(/.test(ttsSrc));
check('tts-expression.js 剥的是普通文本', ttsSrc.indexOf('function normalizePlainTextContent(') >= 0);

check('pet-nest.js 有 matchPetByName', nestSrc.indexOf('function matchPetByName(') >= 0);
check('handlePetAction 用了 matchPetByName',
  /async function handlePetAction[\s\S]{0,900}?matchPetByName\(/.test(nestSrc));

check('settings-presets.js 提示词要求"单独作为一个 JSON 数组元素"',
  presetSrc.indexOf('单独作为一个 JSON 数组元素') >= 0);
check('settings-presets.js 提示词带正例', presetSrc.indexOf('"type":"pet_action"') >= 0);
check('pet-nest.js 提示词要求"单独作为一个 JSON 数组元素"',
  nestSrc.indexOf('单独作为一个 JSON 数组元素') >= 0);

// 小窝空着时必须明确告诉 AI「家里没有宠物」——
// 不然 AI 不知道有没有宠物, 就会把聊天里的人当宠物 (实测截图的根因)
check('pet-nest.js 小窝空时不再返回空串', nestSrc.indexOf('你们的小窝现在是空的') >= 0);
check('pet-nest.js 小窝空时明确禁止发 pet_action',
  /家里没有宠物[\s\S]{0,40}不要】发 pet_action/.test(nestSrc));

// sw.js 版本
const cv = (swSrc.match(/const CACHE_VERSION = '([^']+)'/) || [])[1];
check('sw.js CACHE_VERSION ≥ v0.2.160.0', verGE(cv, 'v0.2.160.0'), 'got=' + cv);

// index.html 的 ?v= 版本
check('pet-action-directive.js ?v= ≥ 0.0.1', verGE(scriptVer('pet-action-directive.js'), '0.0.1'),
  'got=' + scriptVer('pet-action-directive.js'));
check('tts-expression.js ?v= ≥ 0.0.5', verGE(scriptVer('tts-expression.js'), '0.0.5'),
  'got=' + scriptVer('tts-expression.js'));
check('ai-response.js ?v= ≥ 0.0.75', verGE(scriptVer('ai-response.js'), '0.0.75'),
  'got=' + scriptVer('ai-response.js'));
check('pet-nest.js ?v= ≥ 0.0.41', verGE(scriptVer('pet-nest.js'), '0.0.41'),
  'got=' + scriptVer('pet-nest.js'));
check('settings-presets.js ?v= ≥ 0.0.99', verGE(scriptVer('settings-presets.js'), '0.0.99'),
  'got=' + scriptVer('settings-presets.js'));

// ============================================================
console.log('\n' + '='.repeat(56));
console.log('通过 ' + passed + ' / 失败 ' + failed);
if (failed > 0) {
  console.log('\n失败清单:');
  failedNames.forEach(n => console.log('  - ' + n));
  process.exit(1);
}
console.log('全部通过 ✅');
