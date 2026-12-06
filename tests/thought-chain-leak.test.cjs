/**
 * v0.2.165.0 —— 思维链外露的两处漏洞修复
 *
 * ① 推进模式 (handlePropelAction) 漏了 thought_chain 分支
 *    -> 思维链会落库 (content=undefined), 用户看不见气泡,
 *       但下一轮喂回上下文时变成 [{"type":"thought_chain"}] 空壳残骸污染模型
 * ② parseAiResponse 解析全失败兜底会把整段原文 (含思维链) 当台词发出去
 *    -> 思维链整段外露
 */
const fs = require('fs');
const path = require('path');

const REPO = 'C:\\Users\\阿乐\\Desktop\\111-main 3\\330项目\\330视频通话页面做前';
const rd = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');

let pass = 0, fail = 0;
const sec = (t) => console.log('\n=== ' + t + ' ===');
const ck = (name, cond) => {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name); }
};

const aiResp = rd('modules/ai-response.js');

// ---------- 把 stripThoughtChainFromRawText 抽出来实测 ----------
// 截断标记: 函数体后面紧跟的这行注释块是唯一的 ("@returns" 之后紧跟下一个函数)。
// 用「从函数头逐字符扫, 花括号配对」的方式最稳, 但字符串/正则里的花括号会干扰,
// 所以这里改用: 找到函数头行 -> 一直吃到【下一个顶层 function/const/let/var/window. 声明】为止。
function extractFn(src, fnName) {
  const lines = src.split('\n');
  const startIdx = lines.findIndex(l => new RegExp('^\\s*function\\s+' + fnName + '\\s*\\(').test(l));
  if (startIdx < 0) return null;
  const collected = [];
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    // 下一个顶层声明 -> 停
    if (i > startIdx && /^\s{0,2}(function\s+\w|const\s+\w|let\s+\w|var\s+\w|window\.)/.test(line)) break;
    collected.push(line);
  }
  // 去掉尾部可能的空行
  while (collected.length && !collected[collected.length - 1].trim()) collected.pop();
  return collected.join('\n');
}

sec('① 推进模式 —— thought_chain 必须跳过');
{
  const start = aiResp.indexOf('async function handlePropelAction()');
  ck('找到 handlePropelAction', start > 0);
  const seg = aiResp.slice(start, start + 20000);
  const loopStart = seg.indexOf('for (const msgData of processedActions)');
  const loopSeg = seg.slice(loopStart, loopStart + 1200);

  const tcIdx = loopSeg.indexOf("msgData.type === 'thought_chain'");
  ck('推进模式的循环里有 thought_chain 分支', tcIdx >= 0);
  ck('该分支是 continue (不落库不显示)', tcIdx >= 0 && /continue;/.test(loopSeg.slice(tcIdx, tcIdx + 200)));
  // 分支必须在构造 aiMessage 之前
  const aiMsgIdx = loopSeg.indexOf('const aiMessage = {');
  ck('thought_chain 分支在构造 aiMessage 之前 (否则残骸已经生成了)', tcIdx >= 0 && aiMsgIdx >= 0 && tcIdx < aiMsgIdx);
}

sec('② 解析兜底 —— 剥掉思维链');
{
  const fnSrc = extractFn(aiResp, 'stripThoughtChainFromRawText');
  ck('stripThoughtChainFromRawText 存在', !!fnSrc);

  // 把四个函数拼成一个作用域一起 eval (它们互相依赖)
  const fnNames = ['stripThoughtChainFromRawText', 'matchBraceEnd', 'readOwnTypeField', 'readStringValue', 'removeSpans'];
  const fnSrcs = fnNames.map(n => extractFn(aiResp, n));
  ck('五个辅助函数都在', fnSrcs.every(Boolean));

  const sandbox = new Function(
    fnSrcs.join('\n\n') + '\nreturn { stripThoughtChainFromRawText };'
  )();

  // 用例1: 标准数组, 思维链在前, 台词在后 (但整体不是合法 JSON —— 模拟解析失败)
  const case1 = '{"type": "thought_chain", "subtext_perception": "他在试探", "emotional_reaction": "有点得意", "character_thoughts": {"阿乐": "他终于问出口了"}}, {"type": "text", "content": "你今天怎么这么早?"}';
  const r1 = sandbox.stripThoughtChainFromRawText(case1);
  ck('用例1: 剥掉了思维链', r1.removed === true);
  ck('用例1: 结果里不含 thought_chain', r1.text.indexOf('thought_chain') < 0);
  ck('用例1: 结果里不含潜台词内容', r1.text.indexOf('他在试探') < 0);
  ck('用例1: 台词还在', r1.text.indexOf('你今天怎么这么早?') >= 0);

  // 用例2: 台词里带嵌套括号/引号, 不能误伤
  const case2 = '{"type": "thought_chain", "subtext_perception": "a", "character_thoughts": {"x": "y"}}, {"type": "text", "content": "他说 {括号} 和 \\"引号\\" 还有 (括号)"}';
  const r2 = sandbox.stripThoughtChainFromRawText(case2);
  ck('用例2: 剥掉了思维链', r2.removed === true);
  ck('用例2: 台词原文完整保留', r2.text.indexOf('{括号}') >= 0 && r2.text.indexOf('\\"引号\\"') >= 0 && r2.text.indexOf('(括号)') >= 0);

  // 用例3: 思维链里有嵌套大括号 (character_thoughts 是对象)
  const case3 = '{"type": "thought_chain", "character_thoughts": {"阿乐": "想法 {带括号}", "小美": "另一个"}}, {"type": "text", "content": "台词在这"}';
  const r3 = sandbox.stripThoughtChainFromRawText(case3);
  ck('用例3: 剥掉了整个思维链 (嵌套对象没截断)', r3.removed === true);
  ck('用例3: 嵌套里的带括号内容没残留', r3.text.indexOf('带括号') < 0);
  ck('用例3: 台词还在', r3.text.indexOf('台词在这') >= 0);

  // 用例4: 原文没有思维链 -> 原样返回 (不能乱动)
  const case4 = '今天天气不错, 我们出去走走吧';
  const r4 = sandbox.stripThoughtChainFromRawText(case4);
  ck('用例4: 没思维链时原样返回', r4.removed === false && r4.text === case4);

  // 用例5: 原文里出现 thought_chain 这个词但不是思维链对象 (普通台词)
  const case5 = '我刚才想到 thought_chain 这个词了, 挺有意思的';
  const r5 = sandbox.stripThoughtChainFromRawText(case5);
  ck('用例5: 普通台词里的 thought_chain 不被误剥', r5.removed === false && r5.text === case5);

  // 用例5-b: 台词内容里带着【转义过的】类型声明 (角色在念一段 JSON 片段)
  //   转义引号说明它整个在字符串里 -> 不是真的对象 -> 【不能剥】, 整条要保留。
  const case5b = '{"type": "text", "content": "你看这个 {\\"type\\": \\"thought_chain\\"} 是什么意思?"}';
  const r5b = sandbox.stripThoughtChainFromRawText(case5b);
  ck('用例5-b: 转义引号(在字符串里)不被当成真对象 -> 整条保留',
     r5b.removed === false && r5b.text === case5b);

  // 用例5-b2: 台词内容里带着【没转义的】类型声明 (本身就是坏 JSON, 才会走到兜底)
  //   这时内层那个 {type:thought_chain} 是个真对象 -> 剥掉它, 外层台词保留。
  const case5b2 = '{"type": "text", "content": "你看这个 {"type": "thought_chain"} 啥意思"}';
  const r5b2 = sandbox.stripThoughtChainFromRawText(case5b2);
  ck('用例5-b2: 内层真对象被剥掉', r5b2.removed === true);
  ck('用例5-b2: 外层台词保留', r5b2.text.indexOf('你看这个') >= 0);
  ck('用例5-b2: 内层类型声明没了', r5b2.text.indexOf('"type": "thought_chain"') < 0);

  // 用例5-c: 类型声明不在对象第一层 (前面还有别的键) —— 也要能剥
  const case5c = '{"meta": {"x": 1}, "type": "thought_chain", "character_thoughts": {"a": "b"}}, {"type": "text", "content": "台词在这"}';
  const r5c = sandbox.stripThoughtChainFromRawText(case5c);
  ck('用例5-c: 类型声明不在第一层也能定位到整个对象', r5c.removed === true);
  ck('用例5-c: 嵌套 meta 没被误留', r5c.text.indexOf('"meta"') < 0);
  ck('用例5-c: 台词还在', r5c.text.indexOf('台词在这') >= 0);

  // 用例6: 只有思维链, 没有台词
  const case6 = '{"type": "thought_chain", "subtext_perception": "只有思维链", "emotional_reaction": "x", "character_thoughts": {"a": "b"}}';
  const r6 = sandbox.stripThoughtChainFromRawText(case6);
  ck('用例6: 只有思维链时剥成空', r6.removed === true && r6.text.trim() === '');

  // 用例7: 剥完不能留下悬空的逗号 (JSON 数组语法)
  const case7 = '[{"type": "thought_chain", "character_thoughts": {"a": "b"}}, {"type": "text", "content": "你好"}]';
  const r7 = sandbox.stripThoughtChainFromRawText(case7);
  ck('用例7: 剥完没有悬空逗号', !/,\s*\]/.test(r7.text) && !/\[\s*,/.test(r7.text));
  ck('用例7: 台词还在', r7.text.indexOf('你好') >= 0);
}

sec('③ 兜底契约 —— 永远返回一条 text (不能返回空数组)');
{
  const fbIdx = aiResp.indexOf('所有解析方案均失败');
  const fbSeg = aiResp.slice(fbIdx, fbIdx + 1200);
  ck('兜底返回 type:text', /type:\s*'text'/.test(fbSeg));
  ck('兜底不返回空数组', !/return\s*\[\s*\]/.test(fbSeg));
  ck('剥空时回落到占位符约定', /content:\s*fallbackText\s*\|\|\s*'\(AI返回了空内容\)'/.test(fbSeg));
}

sec('④ 对已有行为零回归 —— 主聊天/导演/群聊的分支没动');
{
  ck('主聊天 thought_chain 仍然 continue',
     /if \(msgData\.type === 'thought_chain'\)[\s\S]{0,300}?continue;/.test(aiResp));
  ck('导演模式 thought_chain 仍然 continue',
     /case 'thought_chain':\s*\{\s*continue;\s*\}/.test(rd('modules/message-actions.js')));
  ck('主聊天仍然是 continue 不落库 (注释还在)',
     /直接跳过，不执行任何保存操作/.test(aiResp));
}

console.log('\n────────────────────────────');
console.log(`通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
