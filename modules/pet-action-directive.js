// ============================================================
// modules/pet-action-directive.js
// 宠物指令 (pet_action) 的【容错解析】+【外露剥离】
//
// 【为什么需要这个模块】2026-12-05 用户实机截图
//   宠物屋明明开着, AI 却把「照顾宠物」写成:
//     行啊, 既然安安点名要我抱, 那我就勉为其难把它抱起来。
//     (pet_action, action='play', pet='张玄楼（安安）')
//   —— 指令原样露在气泡上, 宠物也没被真的陪玩。
//
// 【根因】
//   提示词要求的是【JSON 对象】:
//     {"type": "pet_action", "action": "play", "pet": "安安"}
//   而模型把它当成了【Python 元组】塞进 text 的 content 里。
//   parseAiResponse 只认 JSON → 这条消息被当成普通文本 →
//   ① 不执行 (没人去调 handlePetAction)
//   ② 原样落库 → 指令外露在气泡上。
//
// 【本模块干什么】
//   extract(text): 把文本里的 pet_action 指令【提出来】, 同时把原文剥干净。
//                  提出来的 action 会被上层变成真正的 {type:'pet_action'} 消息去执行。
//   strip(text):   只剥不解析 —— 落库层兜底, 保证任何漏网形态都不会露给用户。
//
// 【为什么不用正则一把梭】
//   宠物名里可能带括号: pet='张玄楼（安安）' —— 正则遇到这个括号就断了。
//   所以这里用【括号配对扫描】:
//   认得全角/半角括号, 并且【跳过引号里的内容】(引号里的括号不算)。
//
// 【误伤控制】
//   只有文本里真的出现 "pet_action" 这个词才会进解析。
//   自然语言里几乎不会出现这个词, 所以误伤概率极低。
// ============================================================

(function () {
  'use strict';

  const OPEN_CHARS = '([{（【';
  const CLOSE_CHARS = ')]}）】';

  const VALID_ACTIONS = ['feed', 'play', 'comfort'];

  // 模型有时写中文动作词 → 归一到标准 action
  const ACTION_ALIASES = {
    feed: 'feed', '喂食': 'feed', '喂': 'feed', '喂饭': 'feed', '喂粮': 'feed', '投喂': 'feed',
    play: 'play', '陪玩': 'play', '玩': 'play', '玩耍': 'play', '逗': 'play', '陪': 'play', '互动': 'play',
    comfort: 'comfort', '摸': 'comfort', '摸摸': 'comfort', '抚摸': 'comfort', '安慰': 'comfort', '抱': 'comfort', '揉': 'comfort'
  };

  /**
   * 从 start 往前找紧邻的【开括号】(找不到就返回 -1 = 裸写法)。
   *
   * 反向扫描时用栈跳过已经配对好的括号:
   *   遇到闭括号 → 压栈
   *   遇到开括号 → 栈里有东西说明它是前面某个闭括号的配对, 跳过; 栈空 → 这就是我们要的 open。
   * 这样 "他把 pet_action) 这事忘了 (" 这种也不会认错。
   */
  function findOpenBracket(text, start) {
    const stack = [];
    for (let i = start - 1; i >= 0 && start - i <= 24; i--) {
      const ch = text.charAt(i);
      if (CLOSE_CHARS.indexOf(ch) >= 0) { stack.push(ch); continue; }
      if (OPEN_CHARS.indexOf(ch) >= 0) {
        if (stack.length > 0) { stack.pop(); continue; }
        return i;
      }
    }
    return -1;
  }

  /**
   * 从 open 开始做括号配对, 找配对的结束括号。
   * 引号里的内容整段跳过 → 引号里的括号 (含全角) 不参与配对。
   */
  function findCloseBracket(text, open) {
    let depth = 0;
    let quote = '';
    for (let i = open; i < text.length; i++) {
      const ch = text.charAt(i);
      if (quote) {
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (OPEN_CHARS.indexOf(ch) >= 0) { depth++; continue; }
      if (CLOSE_CHARS.indexOf(ch) >= 0) {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  /**
   * 找出文本里所有 pet_action 指令片段。
   * @returns {Array<{start:number,end:number,text:string}>} end 是开区间
   */
  function findDirectiveSpans(text) {
    const spans = [];
    const re = /pet_action/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      const keywordAt = m.index;
      const open = findOpenBracket(text, keywordAt);

      if (open < 0) {
        // 裸写法: pet_action, action=play, pet=xxx → 吃到行尾
        let lineEnd = text.indexOf('\n', keywordAt);
        if (lineEnd < 0) lineEnd = text.length;
        spans.push({ start: keywordAt, end: lineEnd, text: text.slice(keywordAt, lineEnd) });
        re.lastIndex = lineEnd;
        continue;
      }

      const close = findCloseBracket(text, open);
      if (close < 0) {
        // 有开括号没配对 → 退化成裸写法
        let lineEnd = text.indexOf('\n', keywordAt);
        if (lineEnd < 0) lineEnd = text.length;
        spans.push({ start: keywordAt, end: lineEnd, text: text.slice(keywordAt, lineEnd) });
        re.lastIndex = lineEnd;
        continue;
      }

      spans.push({ start: open, end: close + 1, text: text.slice(open, close + 1) });
      re.lastIndex = close + 1;
    }
    return spans;
  }

  /**
   * 从指令片段里抠出 action 和 pet。
   * @returns {{action: string|null, pet: string}}
   */
  function parseFields(fragment) {
    let action = null;

    const actionRe = /["']?action["']?\s*[:=]\s*["']?([A-Za-z_一-龥]+)["']?/i;
    const actionMatch = actionRe.exec(fragment);
    if (actionMatch) {
      const raw = actionMatch[1];
      const lower = raw.toLowerCase();
      if (VALID_ACTIONS.indexOf(lower) >= 0) {
        action = lower;
      } else if (ACTION_ALIASES[raw]) {
        action = ACTION_ALIASES[raw];
      } else if (ACTION_ALIASES[lower]) {
        action = ACTION_ALIASES[lower];
      }
    }

    let pet = '';
    const petRe = /["']?(?:pet_name|petname|pet)["']?\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|([^,)\]}\s]+))/i;
    const petMatch = petRe.exec(fragment);
    if (petMatch) {
      pet = String(petMatch[1] || petMatch[2] || petMatch[3] || '').trim();
    }

    return { action: action, pet: pet };
  }

  /**
   * 剥完指令片段后的文本收拾: 去掉多余空格 / 标点前后空格。
   */
  function tidyText(text) {
    return String(text == null ? '' : text)
      .replace(/[ \t　]+/g, ' ')
      .replace(/([，。！？、；：…）】」』”’])\s+/g, '$1')
      .replace(/\s+([，。！？、；：])/g, '$1')
      .replace(/[ \t　]+$/gm, '')
      .trim();
  }

  /**
   * 从一段文本里把 pet_action 指令提出来, 并把原文剥干净。
   *
   * @param {string} text
   * @returns {{actions: Array<{action:string,pet:string}>, text:string}}
   *          actions 是认得出的动作 (action 一定是 feed/play/comfort);
   *          text 是剥掉指令片段之后的干净文本 (可能为空串)。
   */
  function extract(text) {
    const raw = String(text == null ? '' : text);
    if (!raw) return { actions: [], text: '' };
    if (raw.toLowerCase().indexOf('pet_action') < 0) {
      return { actions: [], text: raw };
    }

    const spans = findDirectiveSpans(raw);
    if (!spans.length) return { actions: [], text: raw };

    const actions = [];
    let out = raw;

    // 从后往前剥 —— 前面的偏移才不会影响后面的位置
    for (let i = spans.length - 1; i >= 0; i--) {
      const sp = spans[i];
      const fields = parseFields(sp.text);
      if (fields.action) {
        actions.unshift({ action: fields.action, pet: fields.pet });
      } else {
        // 认不出 action → 不执行, 但照样剥掉 (指令文字不该露给用户)
        console.warn('[宠物指令] 认不出 action, 已剥除但未执行:', sp.text);
      }
      out = out.slice(0, sp.start) + out.slice(sp.end);
    }

    return { actions: actions, text: tidyText(out) };
  }

  /**
   * 只剥不解析 —— 落库层兜底。
   * 任何没被上层认出来的宠物指令形态, 到这里都会被从气泡里摘掉。
   */
  function strip(text) {
    return extract(text).text;
  }

  const api = {
    extract: extract,
    strip: strip,
    findDirectiveSpans: findDirectiveSpans,
    parseFields: parseFields,
    VALID_ACTIONS: VALID_ACTIONS
  };

  if (typeof window !== 'undefined') {
    window.PetActionDirective = api;
  }

  // 供 node 测试用 (tests/pet-action-directive.test.cjs)
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
