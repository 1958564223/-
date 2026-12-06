/**
 * 好样本池的判据回归测试 (2026-12-06 用户实测打样)。
 *
 * 【为什么有这份测试】
 *   用户原话: "你这自动挖的全是低质量对话啊, 甚至把那个别什么什么的乌鸦嘴都挖进去了"
 *   逐条查下来:
 *     · 乌鸦嘴的定义我【记错了】—— 用户说的是"做个啥 + 别 + 后面必是诅咒"
 *       (吃饭别噎着 / 走路别摔着), 不是"叮嘱式关心"。
 *     · "接话感"判据在【误杀】用户认可的好句: 认可的 8 句里 4 句 ov=0 被杀。
 *       原因: 那几句是"接住了但换了说法", 字面天然没交集。
 *     · 我拿"认错/服软"当淘汰理由 —— 用户当面纠正: "不是不能认错服软, 但说话要活气啊"。
 *
 * 【本文件锁住的东西】
 *   ① 用户亲手给的 8 句好样本 —— 一句都不许被误杀 (最重要)
 *   ② 用户截图里嫌低质量的 5 句 —— 该拦的必须拦住
 *   ③ 乌鸦嘴只认"否定词 + 负面结果", 不能见"别"就杀
 *   ④ 删除功能 + 黑名单 (删掉的不能再被挖回来, 否则是假删除)
 */
const fs = require('fs');
const path = require('path');
const REPO = 'C:\\Users\\阿乐\\Desktop\\111-main 3\\330项目\\330视频通话页面做前';

let pass = 0, fail = 0;
const sec = (t) => console.log('\n=== ' + t + ' ===');
const ck = (n, c) => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n); } };

// ---- 加载模块 (造一个假 window) ----
const src = fs.readFileSync(path.join(REPO, 'modules/style-selfcheck.js'), 'utf8');
const persisted = [];
const fakeWindow = {
  messageStore: {
    persistChatMeta: (chat) => { persisted.push(chat); return Promise.resolve(); }
  }
};
const SSC = new Function('window', 'globalThis', 'document', 'console',
  src + '\n;return window.StyleSelfCheck;')(fakeWindow, fakeWindow, { getElementById: () => null }, console);
const { judgeSample, extractGrams } = SSC._internal;

// ---- 用户 2026-12-06 亲手给的语料 ----
// 正例: "哪有后面这些Gemini的活气" —— 完整的 用户 ↔ 角色 配对
const GOOD = [
  ['结果M4味儿太冲了', '活该，大清早的非要去闻什么M4的味儿，把自己熏到了吧？'],
  ['你呢？不来当暖手宝？', '行，把被角往旁边挪点，老子现在就过去把你裹严实。'],
  ['我们三抱一团', '行，把中间留个位子给老子。闭上眼睛好好睡，不准再乱动了，听话。'],
  ['你有这本事？还好没给你权限', '哟，翅膀硬了是不是？还敢嘲笑我没权限。'],
  ['今天中午煮烩饭用了开封三天的豆腐……放了几天的西蓝花……',
   '开封三天的豆腐，还有放了几天的西蓝花……你怎么什么都敢往肚子里塞？嫌自己胃太好是吧？'],
  ['好大一个硬包！', '祖宗，这都快一点了，你还顶着镜子研究你那下巴呢？'],
  ['开始游戏了啊，世界上最诚实的食物是什么？',
   '让我猜猜……难道是诚实豆？还是你刚吃的那盘水煮蛋？快说，别在这儿卖关子。'],
  ['因为披萨只有6片8片，没有7片（欺骗）', '披萨只有6片8片没有7片？你这什么惊为天人的冷笑话逻辑。。。。。']
];

// 反例: 用户截图里嫌低质量的 5 条 (无配对用户句, 用中性用户句代替)
const BAD = [
  ['你改的提示词写的范例，白纸黑字摆那儿，我张嘴还是老毛病，那我认。', false],
  ['行行行，这话是我没接住。', true],
  ['抹完了给我看一眼，别又抹成一片糊。', true],
  ['行，工具给你了，抹去吧。', true],
  ['你也别早说你要的是抹掉，我当你要的是修边。', false]
];
const NEUTRAL_USER = '你把提示词改一下然后我看看效果怎么样';

sec('① 用户认可的 8 句好样本 —— 一句都不许被误杀');
{
  for (const [u, a] of GOOD) {
    const j = judgeSample(a, u);
    ck('必须进池: ' + a.slice(0, 20) + (a.length > 20 ? '…' : '')
       + (j.ok ? '' : '   <-- 被误杀: ' + j.reasons.join(',')),
       j.ok);
  }
}

sec('② 用户嫌低质量的 5 句');
{
  for (const [t, mustBlock] of BAD) {
    const j = judgeSample(t, NEUTRAL_USER);
    const label = t.slice(0, 18) + (t.length > 18 ? '…' : '');
    if (mustBlock) {
      ck('必须拦住: ' + label + (j.ok ? '   <-- 漏网了!' : '   (' + j.reasons.join(',') + ')'), !j.ok);
    } else {
      // 已知漏网: 这两条是"在讨论这个项目本身"的元话题话 (提示词/范例、抹掉/修边)。
      // 通用规则区分不了"角色在演" vs "角色在聊工作" —— 靠删除按钮处理。
      ck('已知放行(元话题, 靠删除按钮): ' + label + (j.ok ? '' : '  <-- 现在竟然拦住了, 反而要复查'),
         j.ok);
    }
  }
}

sec('③ 乌鸦嘴: 只认「否定词 + 负面结果」, 不能见"别"就杀');
{
  const mustBlock = [
    '吃饭别噎着，走路别摔着。',
    '写代码别写崩了。',
    '出门别被车撞了。',
    '抹完了给我看一眼，别又抹成一片糊。'
  ];
  for (const t of mustBlock) {
    const j = judgeSample(t, NEUTRAL_USER);
    ck('诅咒句要拦: ' + t + (j.ok ? '  <-- 漏了!' : '  (' + j.reasons.join(',') + ')'), !j.ok);
  }
  // 这两句是用户 2026-12-06 亲手给的正例原文, 一字不改
  const mustPass = [
    ['让我猜猜……难道是诚实豆？还是你刚吃的那盘水煮蛋？快说，别在这儿卖关子。',
     '开始游戏了啊，世界上最诚实的食物是什么？'],
    ['行，把中间留个位子给老子。闭上眼睛好好睡，不准再乱动了，听话。', '我们三抱一团']
  ];
  for (const [t, u] of mustPass) {
    const j = judgeSample(t, u);
    ck('不是诅咒的"别"要放过: ' + t.slice(0, 20) + '…'
       + (j.ok ? '' : '  <-- 被误杀了: ' + j.reasons.join(',')), j.ok);
  }
}

sec('④ 认错/服软 —— 用户明说不是毛病, 不许拦');
{
  // ⚠️ 不含"行行行 / 给你了"这类【敷衍词】—— 那是另一码事, 由 FILLER_TURNS 拦。
  const ok = [
    '是我不对，我认。',
    '这次是我没接住，你说。',
    '好好好，我服了，你说吧。',
    '行，是我不对，你骂吧。'
  ];
  for (const t of ok) {
    const j = judgeSample(t, NEUTRAL_USER);
    ck('不该拦: ' + t + (j.ok ? '' : '  <-- 被拦了: ' + j.reasons.join(',')), j.ok);
  }
}

sec('⑤ 删除功能 + 黑名单 (删了不能再被挖回来)');
{
  ck('导出了 removeGoodSample', typeof SSC.removeGoodSample === 'function');
  ck('导出了 clearGoodPool', typeof SSC.clearGoodPool === 'function');

  const chat = {
    id: 'c1',
    settings: {
      goodSamples: [
        { t: '甲句挺好的', ts: 1 },
        { t: '乙句要删掉', ts: 2 },
        { t: '丙句收藏的', ts: 3, pin: true }
      ]
    }
  };

  const r = SSC.removeGoodSample(chat, '乙句要删掉');
  ck('删除返回 ok', r && r.ok === true);
  ck('池子里没了', !chat.settings.goodSamples.some((p) => p.t === '乙句要删掉'));
  ck('别的还在', chat.settings.goodSamples.length === 2);
  ck('进了黑名单', Array.isArray(chat.settings.goodSampleBanned)
     && chat.settings.goodSampleBanned.indexOf('乙句要删掉') >= 0);
  ck('落库了 (刷新不丢)', persisted.length > 0);

  // 再挖同一句 —— 不许回来
  const before = chat.settings.goodSamples.length;
  SSC.recordAiText(chat, '乙句要删掉');
  ck('删掉的句子再被说一遍也不会进池',
     !chat.settings.goodSamples.some((p) => p.t === '乙句要删掉'));
  ck('池子长度没变', chat.settings.goodSamples.length === before);
}

sec('⑥ 全部清空 (池里全是手动精选, 不再分收藏/未收藏)');
{
  const chat = {
    id: 'c2',
    settings: {
      goodSamples: [
        { t: '一', ts: 1, pin: true },
        { t: '二', ts: 2, pin: true },
        { t: '三', ts: 3, pin: true }
      ]
    }
  };
  const r = SSC.clearGoodPool(chat);
  ck('清空返回 ok', r && r.ok === true);
  ck('全清了 3 条', r && r.cleared === 3);
  ck('池子空了', chat.settings.goodSamples.length === 0);
  ck('清掉的都进了黑名单', chat.settings.goodSampleBanned.length === 3);
}

sec('⑦ 兜底 —— 不能因为这些改动崩掉');
{
  const chat = { id: 'c3', settings: {} };
  ck('空池删除不崩', (SSC.removeGoodSample(chat, '不存在').ok === false));
  ck('没 settings 的删除不崩', (SSC.removeGoodSample({}, 'x').ok === false));
  ck('空文本删除不崩', (SSC.removeGoodSample(chat, '').ok === false));
  ck('judgeSample(undefined) 不崩', judgeSample(undefined, 'x').ok === false);
  ck('judgeSample(空串) 不崩', judgeSample('', 'x').ok === false);
  ck('judgeSample(null) 不崩', judgeSample(null, null).ok === false);
  // 越界的删除不该把池子搞坏
  const c4 = { id: 'c4', settings: { goodSamples: [{ t: 'x', ts: 1 }] } };
  SSC.removeGoodSample(c4, 'x');
  ck('删空池后是空数组', Array.isArray(c4.settings.goodSamples) && c4.settings.goodSamples.length === 0);
}

sec('⑧ 自动挖掘已关 (2026-12-06 用户拍板)');
{
  const ss = fs.readFileSync(path.join(REPO, 'modules/style-selfcheck.js'), 'utf8');
  ck('AUTO_MINING_ENABLED = false', /const AUTO_MINING_ENABLED = false;/.test(ss));
  ck('recordAiText 的入池被开关挡住',
     /if \(AUTO_MINING_ENABLED && judge\.ok/.test(ss));
  ck('seedFromHistory 直接返回 0', /if \(!AUTO_MINING_ENABLED\) return 0;/.test(ss));

  // 运行时: AI 说了一句"合格的"话, 也不该自动进池
  const chat = { id: 'auto-off', settings: {} };
  SSC.recordAiText(chat, '这活儿我接了，你把料递过来。');
  ck('AI 说的话不再自动进池', !chat.settings.goodSamples || chat.settings.goodSamples.length === 0);
}

sec('⑨ 手动设精选 (气泡菜单 -> 设精选)');
{
  ck('导出了 addFeaturedSample', typeof SSC.addFeaturedSample === 'function');

  const chat = { id: 'manual', settings: {} };
  const good = '活该，大清早的非要去闻什么M4的味儿，把自己熏到了吧？';

  const r = SSC.addFeaturedSample(chat, good);
  ck('加入成功', r && r.ok === true && r.added === true);
  ck('进池了', chat.settings.goodSamples.length === 1);
  ck('是精选 (pin=true, 不会被挤掉)', chat.settings.goodSamples[0].pin === true);
  ck('内容原样保存', chat.settings.goodSamples[0].t === good);
  ck('落库了', persisted.length > 0);

  const again = SSC.addFeaturedSample(chat, good);
  ck('重复加不会产生第二条', again.ok === true && again.added === false
     && chat.settings.goodSamples.length === 1);

  // emoji / 动作标记要被清掉 (跟挖掘时同一套清洗)
  const chat2 = { id: 'manual2', settings: {} };
  SSC.addFeaturedSample(chat2, '哟，翅膀硬了是不是？(chuckle)');
  ck('清洗掉动作标记', chat2.settings.goodSamples[0].t === '哟，翅膀硬了是不是？');

  // 空内容不收
  const chat3 = { id: 'manual3', settings: {} };
  ck('空内容不收', SSC.addFeaturedSample(chat3, '   ').ok === false);
  ck('没 settings 不崩', SSC.addFeaturedSample({}, 'x').ok === false);
}

sec('⑩ 界面接线');
{
  const idx = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
  ck('气泡菜单里有「设精选」按钮', /id="mark-featured-message-btn"/.test(idx));
  ck('按钮文案是「设精选」', /id="mark-featured-message-btn"[^>]*>设精选</.test(idx));
  ck('角色设置里标题改成「我精选的语气」', /我精选的语气/.test(idx));

  const ma = fs.readFileSync(path.join(REPO, 'modules/message-actions.js'), 'utf8');
  ck('长按菜单按角色显示「设精选」(只对 AI 的话)',
     /mark-featured-message-btn/.test(ma) && /role === 'assistant'/.test(ma));

  const eb = fs.readFileSync(path.join(REPO, 'modules/init-event-bindingsB.js'), 'utf8');
  ck('绑定了「设精选」按钮', /mark-featured-message-btn/.test(eb)
     && /addFeaturedSample/.test(eb));

  const ea = fs.readFileSync(path.join(REPO, 'modules/init-event-bindingsA.js'), 'utf8');
  ck('设置界面能删精选', /removeGoodSample/.test(ea));
  ck('设置界面有「全部清空」', /全部清空/.test(ea));
}

console.log('\n────────────────────────────');
console.log(`通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
