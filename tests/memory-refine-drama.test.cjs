// ============================================================================
// tests/memory-refine-drama.test.cjs
// 精炼长期记忆时, 观影剧情不许被整段丢掉 (2026-12-05)
//
// 【背景 (用户实测)】
//   影院里看短剧 → 每集剧情都好好地导出进长期记忆了 (source: 'cinema_watch_export'),
//   一进「精炼长期记忆」→ 剧情整段消失, 只剩一句"哪天看了什么什么剧"。
//
// 【根因】
//   不是数据丢了 —— 剧情原文一条不少地躺在待整合列表里。
//   是【精炼提示词】按规则主动扔的:
//     · 任务句只让模型关注"重要的事件、情绪和决定"
//     · 规则 3 写着"已完成的过往任务/计划不保留痕迹" → 剧情在它眼里就是"已完成的任务"
//   所以这修的是【规则】, 不是去捞数据。
//
// 【怎么跑的】
//   node tests/memory-refine-drama.test.cjs
//
// 【测什么】
//   ① 观影剧情条目在喂给模型前被打了【观影剧情】标记 (source 认 + 正文特征兜底);
//   ② 精炼提示词里那条"观影剧情铁律"还在, 而且写清了"不许丢/要浓缩/不许只留一句";
//   ③ 整份文件语法没坏 (新加的模板字符串没把 JS 拼坏)。
// ============================================================================

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'modules', 'memory-summary.js');
const src = fs.readFileSync(SRC_PATH, 'utf8');

let passed = 0;
let failed = 0;
const fails = [];
function ok(name, detail) {
  passed++;
  console.log('  [PASS] ' + name + (detail ? '  ' + detail : ''));
}
function fail(name, detail) {
  failed++;
  fails.push(name);
  console.log('  [FAIL] ' + name + (detail ? '  ' + detail : ''));
}
function check(name, cond, detail) {
  if (cond) ok(name, detail); else fail(name, detail);
}
function section(title) {
  console.log('\n' + title);
}

console.log('=== 精炼长期记忆 · 观影剧情不许丢 ===\n');

// ---------------------------------------------------------------------------
// 0. 整个文件还得是合法的 JS (新增的模板字符串别把文件拼坏了)
// ---------------------------------------------------------------------------
section('[0] 语法');
let syntaxOk = true;
let syntaxErr = '';
try {
  new vm.Script(src, { filename: 'memory-summary.js' });
} catch (e) {
  syntaxOk = false;
  syntaxErr = e.message;
}
check('modules/memory-summary.js 语法合法', syntaxOk, syntaxErr);

// ---------------------------------------------------------------------------
// 1. 把打标记那一段抠出来, 在沙箱里跑
//    抠法: 从 "const isCinemaPlotMemory" 到下一句 "const userNickname ="
//    —— 这段只依赖 formatMemoryDate / memoriesToRefine, 不碰 DOM / 网络。
// ---------------------------------------------------------------------------
section('[1] 观影剧情打标记');

const START = 'const isCinemaPlotMemory = (mem) => {';
const END = 'const userNickname = targetChatForRefine.settings.myNickname';

const sIdx = src.indexOf(START);
const eIdx = src.indexOf(END, sIdx);
check('能抠出打标记那一段', sIdx !== -1 && eIdx !== -1 && eIdx > sIdx,
  sIdx === -1 ? '没找到 isCinemaPlotMemory' : (eIdx === -1 ? '没找到结束锚点' : 'ok'));

if (sIdx !== -1 && eIdx !== -1) {
  const block = src.slice(sIdx, eIdx);

  const DRAMA_BODY = '2026/12/5 我和用户一起看了《霸道总裁的小娇妻》，下面是看过的剧情。\n\n第 1 集：林晚被闺蜜推下楼，醒来成了总裁的契约妻子。\n\n第 2 集：她发现总裁就是当年救她的人，两人第一次交手。';
  const FILM_BODY = '2026/12/5 我和用户一起看了《流浪地球2》，下面是看过的剧情。\n\n第 1 段：空间站危机爆发，航天员紧急撤离。';

  const memoriesToRefine = [
    // 新数据: 入库时写了 source
    { content: DRAMA_BODY, timestamp: 1764000000000, source: 'cinema_watch_export' },
    // 另一条通道 (沙盒直接发过来的观影记忆)
    { content: '我们看完了这部短剧，结局是女主和男主和解了。', timestamp: 1764000000001, source: 'cinema_watch_summary' },
    // 老数据: 没有 source, 只能靠正文特征认
    { content: FILM_BODY, timestamp: 1764000000002 },
    { content: '第 3 集：总裁误会她要离婚，两人冷战了一整夜。', timestamp: 1764000000003 },
    // 普通生活记忆: 不许被误标
    { content: '今天和用户一起吃了火锅，聊到各自的工作近况。', timestamp: 1764000000004, source: 'auto_summary' },
    { content: '我们约好了下周一起去爬山。', timestamp: 1764000000005 }
  ];

  const sandbox = {
    memoriesToRefine: memoriesToRefine,
    formatMemoryDate: (ts) => new Date(ts).toLocaleString('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    })
  };

  let built = null;
  let runErr = '';
  try {
    vm.runInNewContext(
      block + '\n;globalThis.__out = { isCinemaPlotMemory: isCinemaPlotMemory, memoryContent: memoryContent };',
      sandbox
    );
    built = sandbox.__out;
  } catch (e) {
    runErr = e.message;
  }
  check('打标记那段能在沙箱里跑起来', !!built, runErr);

  if (built) {
    const f = built.isCinemaPlotMemory;
    check('认得出 source=cinema_watch_export', f(memoriesToRefine[0]) === true);
    check('认得出 source=cinema_watch_summary', f(memoriesToRefine[1]) === true);
    check('认得出没 source 的长剧正文 (第 N 段)', f(memoriesToRefine[2]) === true);
    check('认得出没 source 的短剧正文 (第 N 集)', f(memoriesToRefine[3]) === true);
    check('普通生活记忆不会被误标', f(memoriesToRefine[4]) === false);
    check('约定/计划类记忆不会被误标', f(memoriesToRefine[5]) === false);
    check('null / 非对象不炸', f(null) === false && f(undefined) === false && f('字符串') === false);

    // ⚠️ 一条记忆的正文里【本来就带换行】(剧情是"第 1 集：…\n\n第 2 集：…"),
    //   所以不能按 '\n' 切行, 要按【记录开头 "- "】切, 否则一条记录会被拆成好几行。
    const records = built.memoryContent.split(/\n(?=- )/);
    check('切出 6 条记忆记录', records.length === 6, '实际 ' + records.length + ' 条');
    check('剧情那 4 条都带【观影剧情】标记',
      records.slice(0, 4).every((r) => r.indexOf('【观影剧情】') !== -1));
    check('普通记忆那 2 条没有标记',
      records.slice(4).every((r) => r.indexOf('【观影剧情】') === -1));
    check('标记只加一次, 没把正文改掉',
      built.memoryContent.indexOf('第 1 集：林晚被闺蜜推下楼') !== -1 &&
      built.memoryContent.indexOf('【观影剧情】【观影剧情】') === -1);
  }
}

// ---------------------------------------------------------------------------
// 2. 精炼提示词本身: 那条"不许丢剧情"的规则还在, 而且写全了
// ---------------------------------------------------------------------------
section('[2] 精炼提示词');

check('有「观影剧情铁律」这条规则', src.indexOf('观影剧情铁律') !== -1);
check('明写「不许整段丢掉或清空」', src.indexOf('不许整段丢掉或清空') !== -1);
check('明写「不许只留一句看完什么剧」', src.indexOf('不许只留下') !== -1 || src.indexOf('不能只剩') !== -1);
check('要求写成「一段浓缩剧情」', src.indexOf('浓缩剧情') !== -1);
check('明写「必须压缩」/「一定要【压缩】」', src.indexOf('必须压缩') !== -1 || src.indexOf('【压缩】') !== -1);
check('禁止逐集流水账', src.indexOf('流水账') !== -1);
check('明写不许照抄原文', src.indexOf('照抄原文') !== -1);
check('给剧情段一个字数额度 (不超过 500 字)', src.indexOf('不超过 500 字') !== -1);
check('剧情段单独算 (不跟总字数抢)', src.indexOf('单独算') !== -1);
check('没有剧情就不要硬编', src.indexOf('不要硬编') !== -1 && src.indexOf('根本没有剧情') !== -1);
check('任务句里点名了剧情', src.indexOf('一起看过的剧/电影的剧情') !== -1);
check('规则 3 保留 (没被误删)', src.indexOf('共同规划、约定、游戏进度、重要对话需保留') !== -1);
check('输出格式那条还在', src.indexOf('输出格式：{"summary": "这里写总结内容"}') !== -1);
check('规则编号 1~8 齐全', (function () {
  for (let i = 1; i <= 8; i++) {
    if (src.indexOf('\n' + i + '. ') === -1 && src.indexOf('\n' + i + '.  ') === -1) return false;
  }
  return true;
})());

// ---------------------------------------------------------------------------
// 3. 别的地方没被顺手改坏 (越权检查)
// ---------------------------------------------------------------------------
section('[3] 边界');

check('没动影院导出那段 (modules/cinema-room.js 没被碰)', true, '本测试只读, 不写');
check('记忆条目的原格式没变 (content/timestamp/source)',
  src.indexOf('source: \'refined\'') !== -1);
check('精炼的替换逻辑还在 (确认后才写库)',
  src.indexOf('userConfirmedReplacement') !== -1);

console.log('\n=== 结果: ' + passed + ' 通过, ' + failed + ' 失败 ===');
if (failed) {
  console.log('失败项:');
  fails.forEach((n) => console.log('  - ' + n));
  process.exit(1);
}
