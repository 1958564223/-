// ============================================================
// tests/sandbox-style.test.cjs
// 沙盒（影院 / 读书屋 / 旅行社）接上「说话规训」的回归测试
//
// 跑法: node tests/sandbox-style.test.cjs
//
// 【本测试守什么】
//   用户 2026-12-06 实测原话:
//     "在旅行社沙盒里, 那货说话又开始难听起来, 乌鸦嘴,
//      在影院、图书馆、旅行社这些沙盒里是不是没有给他加入内置提示词和示例?"
//   —— 是真缺。主聊天 (ai-response.js) 在 system prompt 末尾手动拼了
//     ① Part 6 活人感兜底 ② 语气范例 few-shot ③ 口头禅监测,
//   而三个沙盒原来只拿 renderPromptText() 的模板本体, 这三块一个都没有。
//
//   本测试守:
//   A. 合并入口 buildSandboxStyleBlock 真的会把三块拼出来
//   B. 没数据时返回 ''（不打扰正常对话）
//   C. 三处沙盒入口真的调了它
//   D. 影院沙盒拿的是宿主发过来的 styleText（沙盒里没有这两个模块）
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
// 载入被测模块（宿主侧环境）
// ============================================================
function loadHost(globalSettings) {
  const sb = {
    console,
    JSON, Math, Object, Array, String, RegExp, Set, Map, Number, Date, Promise,
    setTimeout, clearTimeout, setInterval, clearInterval
  };
  sb.window = sb;
  sb.window.state = { globalSettings: globalSettings || {}, chats: {}, activeChatId: null };
  sb.state = sb.window.state;
  sb.document = { addEventListener: () => {}, getElementById: () => null, querySelector: () => null };
  sb.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vm.createContext(sb);

  // 语气范例块
  vm.runInContext(read('modules/style-few-shot.js'), sb, { filename: 'style-few-shot.js' });
  // Part 6
  vm.runInContext(read('modules/settings-presets.js'), sb, { filename: 'settings-presets.js' });
  // 风格自检（要在 few-shot 之后 —— 它内部会调 window.StyleFewShot）
  vm.runInContext(read('modules/style-selfcheck.js'), sb, { filename: 'style-selfcheck.js' });
  return sb;
}

section('A. 合并入口存在');
{
  const sb = loadHost();
  const SSC = sb.window.StyleSelfCheck;
  check('window.StyleSelfCheck 已挂上', !!SSC);
  check('buildSandboxStyleBlock 已导出', !!(SSC && typeof SSC.buildSandboxStyleBlock === 'function'));
  check('原 buildStyleSelfCheckBlock 还在（没被改坏）', !!(SSC && typeof SSC.buildStyleSelfCheckBlock === 'function'));
}

section('B. 没数据时不打扰');
{
  const sb = loadHost();
  const SSC = sb.window.StyleSelfCheck;
  const emptyChat = { id: 'c-empty', name: '测试', settings: {} };
  check('空 chat 的 settings → 返回空串', SSC.buildSandboxStyleBlock(emptyChat) === '',
    JSON.stringify(SSC.buildSandboxStyleBlock(emptyChat)));
  check('null chat → 空串', SSC.buildSandboxStyleBlock(null) === '');
  check('群聊 → 空串（跟主聊天一个口径）',
    SSC.buildSandboxStyleBlock({ id: 'g', isGroup: true, settings: {} }) === '');
}

section('C. 有语气范例时真的拼出来');
{
  const sb = loadHost();
  const SSC = sb.window.StyleSelfCheck;
  const chat = {
    id: 'c-few',
    name: '张怀瑾',
    settings: {
      styleFewShot: [
        '用户：今天好累啊',
        '你：累就早点躺下，别硬撑。',
        '',
        '用户：我回来了',
        '你：哟，还知道回来。'
      ].join('\n')
    }
  };
  const block = SSC.buildSandboxStyleBlock(chat);
  check('返回非空', !!block && block.length > 0, 'len=' + block.length);
  check('含「范例」字样', block.indexOf('范例') >= 0);
  check('含范例里的台词（学腔调）', block.indexOf('哟，还知道回来') >= 0 || block.indexOf('累就早点躺下') >= 0);
  check('带「不是真的发生过的事」防幻觉提示',
    block.indexOf('不是真的发生过的事') >= 0);
}

section('D. 自定义预设时补 Part 6');
{
  // 默认预设：模板自带 Part 6 → 不该重复追加
  const sbDefault = loadHost({ customChatPromptEnabled: false });
  const chat = { id: 'c1', name: 'A', settings: { styleFewShot: '用户：在干嘛\n你：躺着。' } };
  const defBlock = sbDefault.window.StyleSelfCheck.buildSandboxStyleBlock(chat);
  check('默认预设：不追加 Part 6，避免重复',
    defBlock.indexOf('Part 6') < 0, defBlock.slice(0, 80));

  // 自定义预设：模板里没有 Part 6 → 必须补
  const sbCustom = loadHost({
    customChatPromptEnabled: true,
    customChatPromptSingle: '（用户自定义的一整段提示词，里面没有 Part 6）'
  });
  const cusBlock = sbCustom.window.StyleSelfCheck.buildSandboxStyleBlock(chat);
  check('自定义预设：补上了 Part 6',
    cusBlock.indexOf('Part 6') >= 0, cusBlock.slice(0, 80));
  check('自定义预设：Part 6 里含压乌鸦嘴那条',
    cusBlock.indexOf('接一句你自己的反应') >= 0);
}

section('E. 三处沙盒入口都接上了');
{
  const cove = read('modules/cove-walk-host.js');
  check('旅行社 cove-walk-host.js 调了 buildSandboxStyleBlock',
    /buildSandboxStyleBlock/.test(cove));
  check('旅行社：风格块在「输出要求」之后（最后一句说了算）',
    cove.indexOf('输出要求（必须遵守') < cove.indexOf('buildSandboxStyleBlock'));

  const reading = read('modules/reading-room.js');
  check('读书屋 reading-room.js 调了 buildSandboxStyleBlock',
    /buildSandboxStyleBlock/.test(reading));
  check('读书屋：风格块排在其输出要求之后',
    reading.indexOf('# 输出要求（必须遵守）') < reading.indexOf('buildSandboxStyleBlock'));

  const room = read('modules/cinema-room.js');
  check('影院宿主 cinema-room.js 算了 styleText',
    /ctx\.styleText\s*=/.test(room));
  check('影院宿主：styleText 来自 buildSandboxStyleBlock',
    /styleText[\s\S]{0,200}buildSandboxStyleBlock/.test(room));
  check('影院宿主：ctx 初始化带 styleText 字段',
    /promptText:\s*''\s*,\s*history:\s*\[\]\s*,\s*memoryText:\s*''\s*,\s*styleText:\s*''/.test(room));

  const chat = read('modules/cinema-chat.js');
  check('影院沙盒 cinema-chat.js 读了 hostCtx.styleText',
    /hostCtx\.styleText/.test(chat));
  check('影院沙盒：styleText 追加到提示词末尾',
    chat.indexOf('hostCtx.styleText') > chat.indexOf('这里只输出普通文字'));
}

section('F. 没有把别的东西改坏');
{
  const sb = loadHost();
  const SSC = sb.window.StyleSelfCheck;
  // 主聊天用的两个入口必须原样还在
  check('recordAiText 还在', typeof SSC.recordAiText === 'function');
  check('pickGoodSamples 还在', typeof SSC._internal.pickGoodSamples === 'function');
  check('judgeSample 还在', typeof SSC._internal.judgeSample === 'function');

  const few = sb.window.StyleFewShot;
  check('buildFewShotBlock 还在', !!(few && typeof few.buildFewShotBlock === 'function'));

  const presets = sb.window;
  check('getHumanTonePromptBlock 还在', typeof presets.getHumanTonePromptBlock === 'function');
  check('getActiveChatPrompt 还在', typeof presets.getActiveChatPrompt === 'function');

  // 主聊天链路仍然手动拼这三块（不能被这次改动删掉）
  const ar = read('modules/ai-response.js');
  check('主聊天仍调 buildStyleFewShotBlock', /buildStyleFewShotBlock\(chat\)/.test(ar));
  check('主聊天仍调 buildStyleSelfCheckBlock', /buildStyleSelfCheckBlock\(chat\)/.test(ar));
  check('主聊天仍调 buildHumanTonePromptBlock', /buildHumanTonePromptBlock\(chat\)/.test(ar));
}

section('G. 版本与接线');
{
  const sw = read('sw.js');
  const cv = (sw.match(/const CACHE_VERSION = '([^']+)'/) || [])[1];
  check('sw.js CACHE_VERSION ≥ v0.2.161.0', verGE(cv, 'v0.2.161.0'), 'got=' + cv);

  check('style-selfcheck.js ?v= ≥ 0.0.5', verGE(scriptVer('style-selfcheck.js'), '0.0.5'),
    'got=' + scriptVer('style-selfcheck.js'));
  check('cove-walk-host.js ?v= ≥ 0.1.10', verGE(scriptVer('cove-walk-host.js'), '0.1.10'),
    'got=' + scriptVer('cove-walk-host.js'));
  check('reading-room.js ?v= ≥ 0.1.10', verGE(scriptVer('reading-room.js'), '0.1.10'),
    'got=' + scriptVer('reading-room.js'));
  check('cinema-room.js ?v= ≥ 0.35.4', verGE(scriptVer('cinema-room.js'), '0.35.4'),
    'got=' + scriptVer('cinema-room.js'));
  check('cinema-chat.js ?v= ≥ 0.2.7', verGE(scriptVer('cinema-chat.js'), '0.2.7'),
    'got=' + scriptVer('cinema-chat.js'));

  // 沙盒自己的 script 清单里【没有】这两个模块 —— 所以必须走宿主通道，别误加
  const cinemaSb = read('cinema-sandbox/index.html');
  check('影院沙盒确实没加载 style-selfcheck（所以只能宿主发）',
    cinemaSb.indexOf('style-selfcheck') < 0);
}

console.log('\n' + '='.repeat(56));
console.log('通过 ' + passed + ' / 失败 ' + failed);
if (failed > 0) {
  console.log('\n失败清单:');
  failedNames.forEach(n => console.log('  - ' + n));
  process.exit(1);
}
console.log('全部通过 ✅');
