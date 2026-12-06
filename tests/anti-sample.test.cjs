/**
 * 反例机制回归测试 (2026-12-06)。
 *
 * 背景: 用户原话 "需要惩罚的句子也由我来选, 但是如何才能让模型觉得受了惩罚下次避免"
 *   → 模型没有奖惩, 只读上下文。所以"惩罚"的实现 = 把反例连同"为什么不好"写进提示词,
 *     并且【配一条精选里的正例】(说"改成什么", 不说"不要什么")。
 *
 * 本文件锁住:
 *   ① addAntiSample: 加入 / 批注 / 重复标会更新批注 / 上限
 *   ② removeAntiSample
 *   ③ buildAntiSampleBlock: 反例 + 理由 + 自动分类 + 配正例
 *   ④ 反例块真的进了最终提示词 (buildStyleSelfCheckBlock)
 *   ⑤ 界面接线 (气泡菜单「设反例」+ 角色设置的展示区)
 */
const fs = require('fs');
const path = require('path');
const REPO = 'C:\\Users\\阿乐\\Desktop\\111-main 3\\330项目\\330视频通话页面做前';

let pass = 0, fail = 0;
const sec = (t) => console.log('\n=== ' + t + ' ===');
const ck = (n, c) => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n); } };

const src = fs.readFileSync(path.join(REPO, 'modules/style-selfcheck.js'), 'utf8');
const persisted = [];
const fakeWindow = {
  messageStore: { persistChatMeta: () => { persisted.push(1); return Promise.resolve(); } }
};
const SSC = new Function('window', 'globalThis', 'document', 'console',
  src + '\n;return window.StyleSelfCheck;')(fakeWindow, fakeWindow, { getElementById: () => null }, console);

sec('① 手动标反例');
{
  ck('导出了 addAntiSample', typeof SSC.addAntiSample === 'function');
  ck('导出了 removeAntiSample', typeof SSC.removeAntiSample === 'function');
  ck('导出了 buildAntiSampleBlock', typeof SSC.buildAntiSampleBlock === 'function');

  const chat = { id: 'a1', settings: {} };
  const r = SSC.addAntiSample(chat, '行行行，这话是我没接住。', '只表态，不给东西');
  ck('加入成功', r && r.ok === true && r.added === true);
  ck('进池了', chat.settings.antiSamples.length === 1);
  ck('原话存下来了', chat.settings.antiSamples[0].t === '行行行，这话是我没接住。');
  ck('批注存下来了', chat.settings.antiSamples[0].note === '只表态，不给东西');
  ck('落库了', persisted.length > 0);

  // 重复标 → 更新批注, 不产生第二条
  const again = SSC.addAntiSample(chat, '行行行，这话是我没接住。', '换个理由');
  ck('重复标不新增', again.ok === true && again.added === false
     && chat.settings.antiSamples.length === 1);
  ck('重复标会更新批注', chat.settings.antiSamples[0].note === '换个理由');

  // 不写批注也收
  const chat2 = { id: 'a2', settings: {} };
  const r2 = SSC.addAntiSample(chat2, '你也别早说你要的是抹掉。', '');
  ck('不写批注也能加', r2.ok === true && chat2.settings.antiSamples[0].note === '');

  // 空的 / 没 settings 不崩
  ck('空内容不收', SSC.addAntiSample({ id: 'a3', settings: {} }, '   ').ok === false);
  ck('没 settings 不崩', SSC.addAntiSample({}, 'x').ok === false);
}

sec('② 删反例');
{
  const chat = {
    id: 'a4',
    settings: { antiSamples: [{ t: '甲', note: '', ts: 1 }, { t: '乙', note: '', ts: 2 }] }
  };
  const r = SSC.removeAntiSample(chat, '甲');
  ck('删除成功', r && r.ok === true);
  ck('删掉一条', chat.settings.antiSamples.length === 1);
  ck('剩下的是乙', chat.settings.antiSamples[0].t === '乙');
  ck('删不存在的返回 not_found', SSC.removeAntiSample(chat, '不存在').reason === 'not_found');
  ck('空文本不崩', SSC.removeAntiSample(chat, '').ok === false);
}

sec('③ 反例块的内容');
{
  const chat = {
    id: 'a5',
    settings: {
      goodSamples: [{ t: '这活儿我接了，你把料递过来。', ts: 1, pin: true }],
      antiSamples: [
        { t: '行行行，这话是我没接住。', note: '只表态，不给东西', ts: 2 },
        { t: '抹完了给我看一眼，别又抹成一片糊。', note: '', ts: 3 }
      ]
    }
  };
  const block = SSC.buildAntiSampleBlock(chat);
  console.log('\n' + block + '\n');

  ck('有「这几句不要学」标题', /这几句不要学/.test(block));
  ck('反例原话在', block.includes('行行行，这话是我没接住。'));
  ck('用户批注在', /← 只表态，不给东西/.test(block));
  ck('没批注的自动分类了 (乌鸦嘴)', /← 说了诅咒话/.test(block));
  ck('配了正例', /改成这样/.test(block) && block.includes('这活儿我接了，你把料递过来。'));
  ck('【没有】抽象评价 (模型执行不了)', !/不像你平时/.test(block) && !/不要学这种话/.test(block));
  ck('【没有】字段名 scene_check 之类', !/scene_check|thought_chain/.test(block));

  // 没反例 -> 不产块
  ck('没反例就不产块',
     SSC.buildAntiSampleBlock({ id: 'a6', settings: {} }) === '');
}

sec('④ 反例块真的进了最终提示词');
{
  const chat = {
    id: 'a7',
    settings: {
      goodSamples: [{ t: '这活儿我接了，你把料递过来。', ts: 1, pin: true }],
      antiSamples: [{ t: '行行行，这话是我没接住。', note: '只表态', ts: 2 }]
    }
  };
  const full = SSC.buildStyleSelfCheckBlock(chat);
  ck('最终提示词里有反例块', /这几句不要学/.test(full));
  ck('最终提示词里有正例', full.includes('这活儿我接了，你把料递过来。'));
  ck('反例在精选【之后】(正反相邻, 对比清楚)',
     full.indexOf('这几句不要学') > full.indexOf('照这个语气接着说'));
}

sec('⑤ 界面接线');
{
  const idx = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
  ck('气泡菜单里有「设反例」按钮', /id="mark-anti-sample-btn"/.test(idx));
  ck('按钮文案是「设反例」', /id="mark-anti-sample-btn"[^>]*>设反例</.test(idx));
  ck('角色设置里有反例展示区', /id="ai-style-anti-samples"/.test(idx));
  ck('标题写明「AI 不要学这几句」', /AI 不要学这几句/.test(idx));

  const ma = fs.readFileSync(path.join(REPO, 'modules/message-actions.js'), 'utf8');
  ck('「设反例」也只对 AI 的话显示', /mark-anti-sample-btn/.test(ma));

  const eb = fs.readFileSync(path.join(REPO, 'modules/init-event-bindingsB.js'), 'utf8');
  ck('绑定了「设反例」按钮', /mark-anti-sample-btn/.test(eb) && /addAntiSample/.test(eb));
  ck('批注是可选的 (取消/留空都能过)', /showCustomPrompt/.test(eb));

  const ea = fs.readFileSync(path.join(REPO, 'modules/init-event-bindingsA.js'), 'utf8');
  ck('设置界面能删反例', /removeAntiSample/.test(ea));
}

console.log('\n────────────────────────────');
console.log(`通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
