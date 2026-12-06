// ========================================
// 口头禅监测器 + 动态风格锚 (Style Self-Check)
// ========================================

/**
 * 【为什么做这个】(2026-12-05 用户反馈)
 *   "每个模型都多多少少有八股, 固定的词汇句式经常说反复说 —— GPT 是那种,
 *    其他的各有各的, 但共同点就是不管三七二十一, 通篇高频出现的词汇句式。"
 *
 * 【为什么不能写进提示词】
 *   八股词【因模型而异】。提示词里写"别用口头禅 / 别重复"是空话 —— 模型执行不了,
 *   只会激活被禁模式 (dont think of an elephant)。只有【运行时统计这个模型刚说的话】,
 *   才知道它到底在重复什么。
 *
 * 【核心思路: 具体证据 > 抽象禁令】
 *   给具体的词 + 次数 → "『其实』你用了 6 次" 模型能执行;
 *   给抽象要求     → "不要有口头禅" 模型没法执行。
 *
 * 【三个块】(都拼在 system prompt 末尾 —— 末尾权重最高, 且每轮完整重发 = 永不稀释)
 *   ① 口头禅块  列出超频词 + 次数 (具体证据)
 *   ② 句式块    开头/结尾重复 + 长度方差 (机器人感)
 *   ③ 语气参照  动态挖出来的"它自己写得好的时候" (见下)
 *
 * 【③ 语气参照 —— 动态挖掘 + 自动刷新】
 *   用户原话: "能不能做一个动态自动挖掘然后填入刷新的机制?"
 *     原因: 固定范例放在提示词里, 模型可能把它当成"该说的内容"原样复读
 *           ("明明只是示范, 结果变成指标")。
 *   做法:
 *     · 【落库时判定】AI 每说一句话就当场打分 (接不接得住话 / 有没有八股 / 有没有叮嘱 /
 *       长度是否离谱), 合格的直接进"好样本池"。
 *     · 【回扫老历史】把历史上已经写好的回复也挖进来当种子 —— 见 seedFromHistory。
 *     · 【每轮轮换】生成提示词时从池子里取最新的 2 条, 用过的几条短期内不再用。
 *     · 【持久化】池子存在 chat.settings.goodSamples —— 刷新页面/重开 App 都不丢,
 *       约束不会断档 (每轮都会随 chat 一起写进 IndexedDB)。
 *   ⚠️ 数据源是【AI 自己写的东西】, 不是塞进 messages 数组 —— 不污染聊天上下文。
 *
 * 【数据从哪来 — 一个踩过的坑】
 *   ⚠️ 不能靠回读 chat.history 来统计: 消息本体在 IndexedDB 的 messages 表里,
 *      内存里的 chat.history 常常是空的 (之前查"角色上下文空了"那次踩过)。
 *      → 在【AI 消息落库那一刻】把文本喂进来, 自己维护窗口。
 */

(function () {
  'use strict';

  // ==================== 参数 ====================

  const WINDOW_SIZE = 20;        // 统计窗口: 最近 20 条 AI 台词
  const MIN_MESSAGES = 8;        // 少于这么多条不报 (样本不足, 统计没意义)
  const MIN_MSG_COUNT = 3;       // 一个词至少出现在这么多条消息里
  const MIN_MSG_RATIO = 0.2;     // 且至少占这么大比例
  const MAX_WORDS = 3;           // 最多列几个超频词 (多了就是噪音)
  const MAX_TEXT_LEN = 300;      // 每条只留这么多字 (统计用, 不占内存)
  const MAX_CHATS = 20;          // 内存里最多留几个会话 (LRU)
  const PREFIX_LEN = 3;          // 开头/结尾重复检测取几个字
  const MIN_PREFIX_REPEAT = 4;   // 同一个开头/结尾出现在多少条里才算重复
  const PREFIX_RATIO = 0.25;     // 且至少占这么大比例
  const LENGTH_SPREAD = 0.35;    // (最长-最短)/平均 < 这个值 = 长度雷同

  // ---- 好样本池 ----
  const GOOD_POOL_MAX = 40;        // 池子最多留几条 (回扫会一次灌进几十条, 给轮换留足空间)
  const GOOD_SAMPLE_TAKE = 2;      // 每轮取几条当语气参照
  const GOOD_SAMPLE_RECENT_SKIP = 4;// 最近用过的这几条短期内不再用
  const GOOD_PIN_MAX = 20;         // 手动收藏最多几条 (防无限收藏把库撑大)

  /**
   * 【自动挖掘 —— 2026-12-06 用户拍板关掉】
   *
   *   用户原话: "想用一种机械的办法去评判一句话说好是坏本来就难实现,
   *              不如这样, 撤掉这个自动挖掘, 改为在每句气泡上长按弹出来的
   *              那个多选, 复制, 引用的弹窗里增加一个设精选,
   *              到时候我自己看着什么写得好, 自己把那句手动加入精选"
   *
   *   → 自动挖掘关了之后, 池子里的每一条都是【用户亲手挑的】。
   *   → 判据代码 (judgeSample 等) 全部保留, 只是不执行 ——
   *     以后想开回来, 把这个开关翻成 true 就行, 不用重写。
   *
   * ⚠️ 注意: recordAiText 的【词频统计】不能关 —— 口头禅监测全靠它。
   *   关的只是"自动把 AI 说的话塞进好样本池"这一步。
   */
  const AUTO_MINING_ENABLED = false;

  const GOOD_FEATURED_MAX = 50;    // 手动精选最多几条 (用户自己挑, 给足空间)

  // ---- 反例池 (用户手动标的"这句不要学") ----
  // 2026-12-06 用户原话: "需要惩罚的句子也由我来选"
  const ANTI_MAX = 20;             // 反例最多几条 (多了污染上下文, 而且反例比正例危险)

  /** 取这个会话的反例池 */
  function getAntiSamples(chat) {
    if (!chat || !chat.settings) return [];
    const a = chat.settings.antiSamples;
    return Array.isArray(a) ? a : [];
  }

  /**
   * 【手动标反例】(2026-12-06)
   *
   *   用户原话: "需要惩罚的句子也由我来选, 但是如何才能让模型觉得受了惩罚下次避免"
   *   → 回答: 模型没有奖惩, 它只是把上下文当指令读。
   *     "惩罚"只有一种实现 —— 把不该学的东西, 连同"为什么不对/该变成什么"写进提示词。
   *     所以这里存的是 { 原句, 你的批注 }, 拼提示词时成对呈现 (反例 + 精选里的正例)。
   *
   * @param {object} chat
   * @param {string} text  要标的那句原话
   * @param {string} [note] 你的批注 (为什么不好) —— 可留空, 留空时用客观信号自动分类
   */
  function addAntiSample(chat, text, note) {
    try {
      if (!chat || !chat.settings) return { ok: false, reason: 'no_chat' };
      const t = cleanForStats(text);
      if (!t || t.length < 2) return { ok: false, reason: 'too_short' };
      const list = getAntiSamples(chat);
      const n = String(note == null ? '' : note).trim();

      const exist = list.find((a) => a && a.t === t);
      if (exist) {
        // 已经标过了 —— 顺手把批注补上
        if (n) exist.note = n;
        chat.settings.antiSamples = list;
        persistChatMeta(chat);
        return { ok: true, added: false, updated: !!n, remaining: list.length };
      }
      if (list.length >= ANTI_MAX) return { ok: false, reason: 'full', limit: ANTI_MAX };

      list.push({ t, note: n, ts: Date.now() });
      chat.settings.antiSamples = list;
      persistChatMeta(chat);
      return { ok: true, added: true, remaining: list.length };
    } catch (e) {
      console.warn('[风格自检] 加反例失败:', e);
      return { ok: false, reason: 'error' };
    }
  }

  /** 删掉一条反例 */
  function removeAntiSample(chat, text) {
    try {
      if (!chat || !chat.settings) return { ok: false, reason: 'no_chat' };
      const target = String(text == null ? '' : text);
      if (!target) return { ok: false, reason: 'no_text' };
      const list = getAntiSamples(chat);
      const idx = list.findIndex((a) => a && a.t === target);
      if (idx < 0) return { ok: false, reason: 'not_found' };
      list.splice(idx, 1);
      chat.settings.antiSamples = list;
      persistChatMeta(chat);
      return { ok: true, remaining: list.length };
    } catch (e) {
      console.warn('[风格自检] 删反例失败:', e);
      return { ok: false, reason: 'error' };
    }
  }

  /**
   * 没有批注时, 用【客观信号】给个理由。
   * ⚠️ 刻意不给抽象评价 ("不像你平时说话") —— 模型执行不了, 只报具体词。
   */
  function autoAntiReason(t) {
    if (FILLER_TURNS.some((w) => t.includes(w))) return '只表态，不给东西';
    const curse = hasCursePattern(t);
    if (curse) return '说了诅咒话';
    const stale = STALE_WORDS.filter((w) => t.includes(w));
    if (stale.length) return '八股：「' + stale[0] + '」';
    if (t.length < 8) return '太短，没内容';
    return '';   // 说不出具体理由就不说 —— 反正下面会配一条正例做对照
  }

  /**
   * 给反例块挑一条【带用户上文的正例】(2026-12-06)
   *
   * 【为什么要带上文】见 buildAntiSampleBlock 里的说明:
   *   只给一句孤立金句当"改成这样", 模型学到的就是"说一句短的独立狠话" ——
   *   正是用户实测的"必然两个气泡、全是安全话、没角色性格"。
   *
   * @param {object} chat
   * @param {object|null} good  精选池里挑到的那条 (可能没有 u)
   * @param {Set} antiTexts 已经被标成反例的句子
   * @returns {{t:string, u:string}|null}
   */
  function pickAntiPositive(chat, good, antiTexts) {
    // ① 精选里带用户上文的
    if (good && good.t && good.u) return { t: good.t, u: String(good.u).trim() };

    // ② 精选池里随便找一条带 u 的
    const pool = Array.isArray(chat.settings && chat.settings.goodSamples) ? chat.settings.goodSamples : [];
    for (const p of pool) {
      if (p && p.t && p.u && !antiTexts.has(p.t)) {
        return { t: p.t, u: String(p.u).trim() };
      }
    }

    // ③ 用户手填的「语气范例」里取第一组完整的 (那本来就是带上下文的对话)
    try {
      const FS = window.StyleFewShot;
      const raw = chat.settings && chat.settings.styleFewShot;
      if (FS && typeof FS.parseFewShot === 'function' && raw && String(raw).trim()) {
        const turns = FS.parseFewShot(String(raw), chat);
        const hit = turns.find((t) => t && t.ai && t.user);
        if (hit) return { t: String(hit.ai).split('\n')[0], u: String(hit.user).trim() };
      }
    } catch (e) { /* 拿不到就算了 */ }

    // ④ 都没有 → 退回精选的单句
    if (good && good.t) return { t: good.t, u: '' };
    return null;
  }

  /**
   * 生成「这几句不要学」块。
   *
   * 【为什么这么写】(2026-12-06)
   *   ① 反例必须【明确标注是反例】—— 直接把坏句子贴进提示词, 模型可能当成"要学的范例"
   *      (v0.2.157 的范例复读就是这么来的: 固定文本原样挂在末尾 → 模型当成"该说的内容")。
   *   ② 必须【配一条正例】—— 只说"不要什么"模型执行不了, 要说"改成什么"。
   *   ③ 反例放【精选块后面】—— 正反相邻, 对比最清楚。
   */
  function buildAntiSampleBlock(chat) {
    try {
      if (!chat || !chat.settings) return '';
      const list = getAntiSamples(chat);
      if (!list.length) return '';

      const lines = [];
      for (const a of list) {
        const t = String((a && a.t) || '').trim();
        if (!t) continue;
        const note = String((a && a.note) || '').trim() || autoAntiReason(t);
        lines.push('· 「' + t + '」' + (note ? '← ' + note : ''));
      }
      if (!lines.length) return '';

      const parts = [];
      parts.push('【这几句不要学】');
      parts.push(lines.join('\n'));

      // 配一条正例 (具体证据 —— 说"改成什么", 不说"不要什么")
      // ⚠️ 这里【不调 pickGoodSamples】—— 它会推进轮换游标, 那是精选块自己的事。
      const pool = Array.isArray(chat.settings.goodSamples) ? chat.settings.goodSamples : [];
      const antiTexts = new Set(list.map((a) => a && a.t));
      const good = pool.find((p) => p && p.t && !antiTexts.has(p.t));

      // ⚠️ 2026-12-06 用户实测发现的最后一根稻草:
      //   原来配的正例是精选池里的【一句孤立单句】, 于是提示词末尾最后一行是
      //     "改成这样: 「去你的，什么死感」"
      //   模型最后读到的指令 = "改成这样一句短的、狠的、没头没尾的金句"
      //   → 表现就是: 必然两个气泡、全是安全话、没角色性格、不像催我睡觉。
      //
      //   修法: 配对正例必须【带用户上文的完整回合】。
      //     ① 优先用精选里已经配对好的 (有 u 字段的)
      //     ② 没有的话, 从用户手填的「语气范例」里取第一组 (那本来就是完整对话)
      //     ③ 都没有 → 退回单句 (总比不给强)
      const goodPair = pickAntiPositive(chat, good, antiTexts);
      if (goodPair) {
        parts.push('改成这样：');
        if (goodPair.u) {
          parts.push('用户：' + goodPair.u);
          parts.push('你：' + goodPair.t);
        } else {
          parts.push('· 「' + goodPair.t + '」');
        }
      }

      return parts.join('\n');
    } catch (e) {
      console.warn('[风格自检] 反例块生成失败:', e);
      return '';
    }
  }

  /**
   * 裁剪好样本池 —— 收藏的永远留着, 只从【没收藏的】里从旧到新挤。
   *
   * 【为什么要有这个】(2026-12-06 用户要求)
   *   用户原话: "不如设置一个收藏, 看到喜欢的不愿意被挤掉的, 手动收藏固定,
   *             没收藏的正常挤掉"
   *
   *   原来的规则是 `while (pool.length > GOOD_POOL_MAX) pool.shift()` ——
   *   纯先进先出, 不管好坏。结果: 早期挖到的特别好的句子, 聊久了会被后来的挤出去。
   *
   *   现在:
   *     · 打了 pin 的样本【不占】GOOD_POOL_MAX 的名额, 永远保留
   *     · 没打 pin 的仍然按"满了挤最旧的"滚动
   *     · 所以 GOOD_POOL_MAX 现在的准确含义是【非收藏条数的上限】
   *
   * ⚠️ 池子必须保持 旧 → 新 的顺序 (轮换是按时间分段跨段取的, 排乱了场景分布就散)。
   *   这个函数只做删除, 不重排。
   *
   * @param {Array} pool
   * @returns {Array} 裁剪后的池子 (引用可能变化, 调用方要写回 chat.settings.goodSamples)
   */
  function trimGoodPool(pool) {
    if (!Array.isArray(pool) || !pool.length) return [];

    let unpinned = 0;
    for (const p of pool) {
      if (!(p && p.pin)) unpinned++;
    }
    if (unpinned <= GOOD_POOL_MAX) return pool;

    let budget = unpinned - GOOD_POOL_MAX;   // 要挤掉几条
    const out = [];
    for (const p of pool) {                  // 池子是 旧 → 新: 从最旧的开始挤
      if (budget > 0 && !(p && p.pin)) { budget--; continue; }
      out.push(p);
    }
    return out;
  }

  /**
   * 收藏 / 取消收藏某一条好样本 (2026-12-06)。
   *
   * 【为什么放在这个模块里, 不放界面里】
   *   改完要立刻落库 (chat.settings.goodSamples 写进 IndexedDB), 否则刷新就回到原样。
   *   落库走的就是本模块 seedFromHistory 用的同一条路 (messageStore.persistChatMeta),
   *   界面那边只管"调一下 + 重画"。
   *
   * @param {object} chat
   * @param {string} text  要切换的那条的 t
   * @returns {{ok:boolean, pinned?:boolean, reason?:string}}
   */
  function toggleGoodSamplePin(chat, text) {
    try {
      if (!chat || !chat.settings) return { ok: false, reason: 'no_chat' };
      const target = String(text == null ? '' : text);
      if (!target) return { ok: false, reason: 'no_text' };
      const pool = Array.isArray(chat.settings.goodSamples) ? chat.settings.goodSamples : [];
      const item = pool.find((p) => p && p.t === target);
      if (!item) return { ok: false, reason: 'not_found' };

      if (item.pin) {
        // 取消收藏
        delete item.pin;
        item.ts = Number(item.ts) || Date.now();
        // 刚被取消收藏的可能已经超员了 → 立刻按规则裁一次
        chat.settings.goodSamples = trimGoodPool(pool);
      } else {
        // 收藏 —— 先看收藏名额
        const pinnedCount = pool.filter((p) => p && p.pin).length;
        if (pinnedCount >= GOOD_PIN_MAX) {
          return { ok: false, reason: 'pin_full', limit: GOOD_PIN_MAX };
        }
        item.pin = true;
        chat.settings.goodSamples = pool;   // 加收藏不会超员, 不用裁
      }

      // 落库 (失败不影响本次会话, 但要让界面知道)
      persistChatMeta(chat);

      return { ok: true, pinned: !!item.pin };
    } catch (e) {
      return { ok: false, reason: e && e.message ? e.message : String(e) };
    }
  }

  /**
   * 落库 chat.settings (改完立刻写进 IndexedDB, 否则刷新就回到原样)。
   */
  function persistChatMeta(chat) {
    try {
      if (window.messageStore && typeof window.messageStore.persistChatMeta === 'function') {
        Promise.resolve(window.messageStore.persistChatMeta(chat)).catch(() => {});
      }
    } catch (e) { /* noop */ }
  }

  // ---- 删除 / 黑名单 ----
  // 2026-12-06 用户诉求: "不满意的我可以删除吗"

  const GOOD_BANNED_MAX = 500;   // 黑名单上限 (防无限膨胀, 超了丢最旧的)

  /** 取这个会话的黑名单 (被用户删掉、不许再挖回来的句子) */
  function getBanned(chat) {
    if (!chat || !chat.settings) return [];
    const b = chat.settings.goodSampleBanned;
    return Array.isArray(b) ? b : [];
  }

  /** 这句话是不是被用户删过 (删过的永远不许再进池) */
  function isBanned(chat, text) {
    const t = String(text == null ? '' : text);
    if (!t) return false;
    return getBanned(chat).indexOf(t) >= 0;
  }

  /**
   * 【手动加入精选】(2026-12-06 用户拍板)
   *
   *   用户原话: "改为在每句气泡上长按弹出来的那个多选, 复制, 引用的弹窗里
   *              增加一个设精选, 到时候我自己看着什么写得好, 自己把那句手动加入精选"
   *
   *   → 精选 = 用户亲手挑的"这句写得好, 让 AI 学这个语气"。
   *   → 全部 pin=true: 精选永远不会被挤掉 (trimGoodPool 只挤没 pin 的)。
   *   → 自动挖掘已关 (AUTO_MINING_ENABLED=false), 所以池子里不会有"混进来的"。
   *
   * @param {object} chat
   * @param {string} text  要精选的那句话
   * @param {string} [prevUser]  这句话【前面那条用户说的话】——
   *   ⚠️ 2026-12-06 用户实测发现的关键: 没有它, 精选进提示词就是
   *     一句【没有上下文的孤立金句】, 模型只能学到"说话腔调",
   *     学不到"怎么接话" —— 而"接得住话"才是活人感的核心。
   * @returns {{ok:boolean, added?:boolean, remaining?:number, reason?:string, limit?:number}}
   */
  function addFeaturedSample(chat, text, prevUser) {
    try {
      if (!chat || !chat.settings) return { ok: false, reason: 'no_chat' };
      // 用跟挖掘时同一套清洗 (去 emoji / 去 (chuckle) 动作标记), 两边一致
      const t = cleanForStats(text);
      if (!t || t.length < 2) return { ok: false, reason: 'too_short' };

      const pool = Array.isArray(chat.settings.goodSamples) ? chat.settings.goodSamples : [];
      if (pool.some((p) => p && p.t === t)) {
        return { ok: true, added: false, reason: 'already_added', remaining: pool.length };
      }
      const pinnedCount = pool.filter((p) => p && p.pin).length;
      if (pinnedCount >= GOOD_FEATURED_MAX) {
        return { ok: false, reason: 'full', limit: GOOD_FEATURED_MAX };
      }

      const u = String(prevUser == null ? '' : prevUser).trim().slice(0, 200);
      pool.push({ t, ts: Date.now(), pin: true, u });
      chat.settings.goodSamples = pool;

      persistChatMeta(chat);
      return { ok: true, added: true, remaining: pool.length };
    } catch (e) {
      console.warn('[风格自检] 加入精选失败:', e);
      return { ok: false, reason: 'error' };
    }
  }

  /**
   * 【删掉一条精选】(2026-12-06 用户诉求: "不满意的我可以删除吗")
   *
   * 【为什么配黑名单】
   *   自动挖掘已经关了, 理论上不会再自动挖回来。
   *   但黑名单保留着 —— 万一以后把 AUTO_MINING_ENABLED 翻回 true, 删掉的不会被挖回来。
   *
   * @param {object} chat
   * @param {string} text  要删的那条的 t
   * @returns {{ok:boolean, remaining?:number, reason?:string}}
   */
  function removeGoodSample(chat, text) {
    try {
      if (!chat || !chat.settings) return { ok: false, reason: 'no_chat' };
      const target = String(text == null ? '' : text);
      if (!target) return { ok: false, reason: 'no_text' };
      const pool = Array.isArray(chat.settings.goodSamples) ? chat.settings.goodSamples : [];
      const idx = pool.findIndex((p) => p && p.t === target);
      if (idx < 0) return { ok: false, reason: 'not_found' };

      pool.splice(idx, 1);
      chat.settings.goodSamples = pool;

      // 进黑名单 —— 以后不许再挖回来
      const banned = getBanned(chat);
      if (banned.indexOf(target) < 0) {
        banned.push(target);
        while (banned.length > GOOD_BANNED_MAX) banned.shift();
      }
      chat.settings.goodSampleBanned = banned;

      persistChatMeta(chat);
      return { ok: true, remaining: pool.length };
    } catch (e) {
      console.warn('[风格自检] 删除失败:', e);
      return { ok: false, reason: 'error' };
    }
  }

  /**
   * 【给存量的精选补上配对的用户句】(2026-12-06)
   *
   * 【为什么需要】精选是 2026-12-06 才改手动加入的, 之前加的那几条
   *   没有存用户句 (那时候压根没这个字段) → 进提示词还是孤立金句。
   *   → 这里按精选的时间戳, 去 messages 表里找它【前面最近的一条用户消息】补上。
   *
   * 【为什么是 async】要查 IndexedDB。调用方在主聊天链路 await 它,
   *   沙盒链路是同步函数, 那条路不补 (新设的精选本来就带 u)。
   *
   * @returns {Promise<number>} 补上了几条
   */
  async function enrichFeaturedWithUserCtx(chat) {
    try {
      if (!chat || !chat.settings) return 0;
      const pool = Array.isArray(chat.settings.goodSamples) ? chat.settings.goodSamples : [];
      if (!pool.length) return 0;
      const need = pool.filter((p) => p && p.t && !p.u && Number(p.ts) > 0);
      if (!need.length) return 0;

      const chatId = chat.id || chat.chatId;
      const db = window.db;
      if (!db || !db.messages || !chatId) return 0;

      const rows = await db.messages.where('chatId').equals(chatId).toArray();
      if (!rows || !rows.length) return 0;
      rows.sort((a, b) => (Number(a && a.timestamp) || 0) - (Number(b && b.timestamp) || 0));

      // 只收用户说的文字 (跳过系统通知 / 贴图 / 隐藏消息)
      const userTexts = rows
        .filter(m => m && !m.isHidden && m.role === 'user' && (m.type || 'text') === 'text')
        .map(m => ({ ts: Number(m.timestamp) || 0, t: String(m.content || '').trim() }))
        .filter(x => x.t);
      if (!userTexts.length) return 0;

      let n = 0;
      for (const p of need) {
        let best = null;
        for (const u of userTexts) {
          if (u.ts <= Number(p.ts)) best = u; else break;
        }
        if (best) { p.u = best.t.slice(0, 200); n++; }
      }
      if (n) {
        chat.settings.goodSamples = pool;
        persistChatMeta(chat);
      }
      return n;
    } catch (e) {
      console.warn('[风格自检] 补配对用户句失败:', e);
      return 0;
    }
  }

  /**
   * 【全部清空精选】(用户原话: "全是低质量对话啊")
   *   自动挖掘已关 -> 池子里全是用户自己选的, 所以【全清】(不再分收藏/未收藏)。
   *   清掉的都进黑名单 —— 万一以后把 AUTO_MINING_ENABLED 翻回 true, 它们不会被挖回来。
   */
  function clearGoodPool(chat) {
    try {
      if (!chat || !chat.settings) return { ok: false, reason: 'no_chat' };
      const pool = Array.isArray(chat.settings.goodSamples) ? chat.settings.goodSamples : [];
      if (!pool.length) return { ok: true, remaining: 0, cleared: 0 };

      const banned = getBanned(chat);
      for (const p of pool) {
        const t = String((p && p.t) || '');
        if (t && banned.indexOf(t) < 0) banned.push(t);
      }
      while (banned.length > GOOD_BANNED_MAX) banned.shift();

      chat.settings.goodSamples = [];
      chat.settings.goodSampleBanned = banned;

      persistChatMeta(chat);
      return { ok: true, remaining: 0, cleared: pool.length };
    } catch (e) {
      console.warn('[风格自检] 清空失败:', e);
      return { ok: false, reason: 'error' };
    }
  }

  const GOOD_LEN_MIN = 8;
  const GOOD_LEN_MAX = 80;

  // ---- 回扫老历史 ----
  const SEED_SCAN_LIMIT = 20000;   // 最多扫这么多条历史消息 (实测 1500 条判定只要 ~8ms, 阈值给得很宽)
  const SEED_BATCH = 3000;         // 每批读多少条 (批间让出主线程, 不卡界面)
  const SEED_RESCAN_GAP = 500;      // 历史新增超过这么多条才值得再全量扫一次

  /**
   * 【功能词白名单】—— 纯语法/代词/连接词, 说了不奇怪, 报了就是噪音。
   * 刻意【不放】 其实/确实/觉得/好像/似乎/而是/反而 —— 这些正是要抓的八股味。
   */
  const FUNCTION_WHITE = new Set([
    '的了', '的地', '得', '着', '过', '了吗', '着呢', '是吧', '好吧',
    '我的', '你的', '他的', '她的', '咱', '咱们', '我们', '你们', '他们', '她们',
    '自己', '大家', '别人', '这个', '那个', '这些', '那些', '这样', '那样',
    '这么', '那么', '什么', '怎么', '为什', '为什么', '哪里', '哪个', '多少',
    '有点', '有些', '一点', '一些', '一下', '一个', '一直', '一定', '已经',
    '还是', '也是', '真是', '挺', '很', '太', '更', '最', '蛮', '比较',
    '而且', '但是', '所以', '因此', '因为', '如果', '然后', '于是',
    '虽然', '不过', '就是', '不是', '而是', '并且', '以及', '或者', '也许',
    '可以', '应该', '必须', '需要', '觉得', '没有', '现在', '时候', '之后',
    '之前', '这里', '那里', '东西', '事情', '地方', '出来', '过去', '起来',
    '知道', '想', '要', '会', '能', '让', '给', '在', '有', '是',
    '就', '都', '还', '又', '才', '只', '把', '被', '跟', '对', '比'
  ]);

  /**
   * 【助手腔】—— AI 台词里出现这些, 说明这句是"客服腔", 不能拿来当风格锚的范例。
   */
  const ASSISTANT_ISMS = [
    '请问', '有什么可以帮', '有什么需要我', '很高兴为您', '希望这对你',
    '如果你需要', '如有任何', '随时告诉我', '我会一直在这里', '我会一直陪着',
    '请放心', '不用担心', '我理解你', '我理解你的', '这说明', '值得注意的是',
    '总的来说', '综上所述', '首先', '其次', '让我们', '我们一起',
    '我是你的', '作为你的', '为你好', '我建议'
  ];

  /**
   * 【八股词】—— 作为"好样本"要淘汰掉 (比口头禅监测的白名单严, 因为是当范例用的)。
   */
  const STALE_WORDS = [
    '其实', '确实', '觉得', '好像', '似乎', '而是', '反而', '毕竟', '总之',
    '总的来说', '总的来说', '首先', '其次', '不用说', '更重要的是',
    '我理解你', '这说明', '值得注意的是', '无论如何', '不管怎样',
    '一般来说', '通常来说', '怎么说呢', '你知道吗', '不好意思', '抱歉',
    '与此同时', '不仅', '更重要的是', '换句话说', '也就是说'
  ];

  /**
   * 【叮嘱词】—— 典型的"乌鸦嘴"特征: 不接话, 转头去关心身体。
   * 这类句子【绝不能】进好样本池, 否则等于让模型继续学这个毛病。
   */
  const NAGGING_WORDS = [
    '记得', '别忘', '注意', '小心', '早点睡', '早点休息', '休息', '喝水',
    '多穿', '别空', '受凉', '注意身体', '别熬', '多喝', '盖好', '别着凉',
    '少喝', '别吃', '别光', '身体要紧', '别累', '多休息', '按时吃饭'
  ];

  /**
   * 【乌鸦嘴 · 诅咒句式】(2026-12-06 用户给的定义)
   *
   *   用户原话: "乌鸦嘴的定义是吃饭别噎着, 走路别摔着,
   *              但凡说做个啥, 正常话说完。。。加个别字, 后面必是诅咒"
   *
   *   → 句式 = [做什么事] + [否定词] + [负面结果]
   *     吃饭 + 别 + 噎着 / 走路 + 别 + 摔着 / 写代码 + 别 + 写崩了
   *
   *   ⚠️ 【不能光看有没有"别"】—— 用户自己认可的好句里就有:
   *     "快说, 别在这儿卖关子。"              ← 有"别", 但不是诅咒
   *     "闭上眼睛好好睡, 不准再乱动了, 听话。"  ← 祈使, 但不是诅咒
   *   → 必须【否定词后面跟着负面结果】才算乌鸦嘴。
   *   → 用【相邻】判定(否定词后 6 字内), 不是全文包含 —— 否则"别在这儿卖关子"会被误杀。
   */
  const CURSE_TRIGGERS = ['别', '小心', '当心', '留神', '千万'];
  const CURSE_RESULTS = [
    '噎', '摔', '崩', '撞', '糊', '死', '伤', '疼', '病', '炸', '呛', '挂', '栽',
    '碎', '裂', '丢', '坏', '出事', '遭殃', '遭罪', '翻车', '搞砸', '完蛋', '漏', '霉'
  ];

  /**
   * 【敷衍 / 甩锅表态】(2026-12-06 用户截图打样)
   *   用户嫌的: "行行行, 这话是我没接住。" / "行, 工具给你了, 抹去吧。"
   *   这类句子只是【表态】, 不给任何东西 —— 当范例等于教模型敷衍。
   *   ⚠️ 刻意【不收】'算了' / '我给你' / '没意思' ——
   *     "我算了一下" 是真内容, "我给你留个位子" 恰恰是用户认可的好句。
   *   ✅ 已用用户认可的 8 句好样本回归验证: 本表【零误杀】。
   */
  const FILLER_TURNS = [
    '行行行', '行行', '好吧好吧', '行吧', '得了', '算了吧', '随你', '随便你',
    '你爱', '爱咋', '无所谓', '给你了', '拿去吧', '自己看着办', '不稀罕', '不聊了'
  ];

  // ⚠️ 【认错 / 服软不作为淘汰理由】(2026-12-06 用户当面纠正)
  //   我原本加了 CONCEDE_WORDS ('那我认' / '我认了' / '没接住' ...) 想拦"认错"。
  //   用户原话: "不是不能认错服软, 但说话要活人气啊"
  //   → 认错本身【不是】毛病, 毛病是"没活气"。拿认错当判据是抓错了重点。
  //   → 这张表整个删掉, 不再拦。

  // ==================== 内存存储 (统计用, 不落盘) ====================
  // chatId -> { texts: string[] }  (环形窗口, 只留最近 WINDOW_SIZE 条)
  const store = new Map();

  // 本轮用户说了什么 (落库时判断"接不接得住话"要用)
  // 先进先出: 只保留最近一次, 因为同一时刻只会有一个请求在跑
  let pendingTurn = { chatId: null, text: '' };

  // 正在回扫老历史的会话 (防重复触发)
  const seeding = new Set();

  function getBucket(chatId) {
    if (!chatId) return null;
    let bucket = store.get(chatId);
    if (!bucket) {
      bucket = { texts: [] };
      store.set(chatId, bucket);
      if (store.size > MAX_CHATS) {
        const oldest = store.keys().next().value;
        if (oldest !== chatId) store.delete(oldest);
      }
    }
    return bucket;
  }

  // ==================== 分词 ====================

  /** 去掉 emoji / 装饰符 / 空白, 只留能统计的东西 */
  function cleanForStats(text) {
    return String(text || '')
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
      .replace(/\([^)]*\)|（[^）]*）/g, '')   // (chuckle) (sighs) 这类动作标记
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 【首尾虚字黑名单】—— gram 不能以这些字开头/结尾。
   * 跨词边界的碎片几乎都长这样: "的天气" / "的今天" / "是这样"。
   * ⚠️ 刻意【不放】这些字, 放了就误伤好词:
   *   · "其" → "其实"(最该报的词之一)
   *   · "我/你/他" → "我觉得" / "我相信" / "我跟你" 都是高频有意义的说法
   *   · "得" → "觉得" 的"得"是词的一部分
   *   · "没/在" → "没事" / "在乎" 是正常口语
   */
  const EDGE_BAD_CHARS = new Set(
    '的了地着过是很太更最不也在把被让给对与和或但而就都也又才只从向往到为以于这那'.split('')
  );

  /** 抽 2~4 字中文滑窗 (中文八股词基本都是 2~4 字) */
  function extractGrams(text) {
    const grams = [];
    const runs = String(text || '').match(/[\u4e00-\u9fff]+/g) || [];
    for (const run of runs) {
      for (let n = 2; n <= 4; n++) {
        for (let i = 0; i + n <= run.length; i++) {
          const g = run.slice(i, i + n);
          if (FUNCTION_WHITE.has(g)) continue;
          if (EDGE_BAD_CHARS.has(g[0]) || EDGE_BAD_CHARS.has(g[g.length - 1])) continue;
          grams.push(g);
        }
      }
    }
    return grams;
  }

  /** 两段话的词面重合度 (用来判断"接不接得住话") */
  function overlapScore(userText, aiText) {
    // ⚠️ extractGrams 返回的是【数组】, 必须转成 Set —— 否则 .size 是 undefined,
    //    重合度恒为 0 → 所有长句都被误判成"没接话"。
    return overlapWithGrams(new Set(extractGrams(userText)), aiText);
  }

  /** 同上, 但用【已经切好】的用户 grams —— 几千条历史时能省掉大量重复切词 */
  function overlapWithGrams(userGrams, aiText) {
    if (!userGrams || !userGrams.size) return 0;
    let hit = 0;
    for (const g of userGrams) if (String(aiText).includes(g)) hit++;
    return hit / userGrams.size;
  }

  // ==================== 统计 ====================

  /** 词频: 总次数 + 出现在多少条消息里 */
  function analyzeWords(texts) {
    const total = new Map();
    const msgCount = new Map();
    for (const t of texts) {
      const local = new Map();
      for (const g of extractGrams(t)) local.set(g, (local.get(g) || 0) + 1);
      for (const [g, c] of local) {
        total.set(g, (total.get(g) || 0) + c);
        msgCount.set(g, (msgCount.get(g) || 0) + 1);
      }
    }
    return { total, msgCount };
  }

  /**
   * 超频词候选。
   *
   * 【难点】中文没有空格, 2~4 字滑窗会切出【跨词边界的碎片】:
   *   "今天的天气" → 今天的 / 天的天 / 的天气 / 天气 / 今天 ……
   *   "其实我跟你说" → 其实 / 其实我 / 实我 / 我跟 / 我跟你 ……
   * 碎片报出去是噪音 ("『天的天』10 次" 用户根本看不懂)。
   *
   * 【判定规则 —— 支配 (dominance), 对称判定】
   *   两个候选 A、B 有包含关系时, 谁是"完整说法":
   *     · count 多的那个是完整说法 ("其实"8次 压 "其实我"5次)
   *     · count 相同 → 更长的那个是完整说法 ("今天的天气" 压 "今天的")
   *   不是完整说法的那个 = 碎片, 丢掉。
   */
  function findOverusedWords(texts) {
    const n = texts.length;
    const { total, msgCount } = analyzeWords(texts);
    const minMsgs = Math.max(MIN_MSG_COUNT, Math.ceil(n * MIN_MSG_RATIO));

    const cands = [];
    for (const [word, count] of total) {
      const inMsgs = msgCount.get(word) || 0;
      if (inMsgs < minMsgs || count < minMsgs) continue;
      cands.push({ word, count, inMsgs });
    }

    const kept = [];
    for (const cand of cands) {
      let dominated = false;
      for (const other of cands) {
        if (other === cand) continue;
        if (!other.word.includes(cand.word) && !cand.word.includes(other.word)) continue;
        if (other.count > cand.count) { dominated = true; break; }
        if (other.count === cand.count && other.word.length > cand.word.length) { dominated = true; break; }
      }
      if (!dominated) kept.push(cand);
    }

    kept.sort((a, b) => b.count - a.count || b.word.length - a.word.length);
    return kept.slice(0, MAX_WORDS);
  }

  /** 开头/结尾重复检测 */
  function findRepeatedEdges(texts) {
    const n = texts.length;
    const threshold = Math.max(MIN_PREFIX_REPEAT, Math.ceil(n * PREFIX_RATIO));
    const prefixes = new Map();
    const suffixes = new Map();
    for (const t of texts) {
      const s = String(t || '').replace(/^[\s，。！？、~～…·、]+/, '').trim();
      if (s.length < PREFIX_LEN) continue;
      const p = s.slice(0, PREFIX_LEN);
      const q = s.slice(-PREFIX_LEN);
      prefixes.set(p, (prefixes.get(p) || 0) + 1);
      suffixes.set(q, (suffixes.get(q) || 0) + 1);
    }
    return { topPrefix: pickTop(prefixes, threshold), topSuffix: pickTop(suffixes, threshold) };
  }

  function pickTop(map, threshold) {
    let best = null;
    for (const [k, c] of map) {
      if (c < threshold) continue;
      if (!best || c > best.count) best = { text: k, count: c };
    }
    return best;
  }

  /** 长度雷同检测 (方差过小 = 机器人感) */
  function findLengthMonotony(texts) {
    const lens = texts.map((t) => String(t || '').replace(/\s+/g, '').length).filter((n) => n > 0);
    if (lens.length < MIN_MESSAGES) return null;
    const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
    if (!mean) return null;
    const min = Math.min(...lens);
    const max = Math.max(...lens);
    if ((max - min) / mean < LENGTH_SPREAD) return { min, max, mean: Math.round(mean) };
    return null;
  }

  // ==================== 好样本判定 ====================

  /**
   * 判断一句 AI 的话是不是【乌鸦嘴诅咒句式】。
   *
   * 判据: 否定词后面 6 字内出现负面结果词。
   *   "吃饭别噎着"        → 别 + 噎     ✓ 命中
   *   "别又抹成一片糊"     → 别 + 糊     ✓ 命中
   *   "别在这儿卖关子"     → 别 + (无)   ✗ 不命中 (这是好句)
   *   "不准再乱动了, 听话"  → 准不在触发词里 ✗ 不命中 (这是好句)
   *
   * @returns {string} 命中的片段(便于排查), 没命中返回 ''
   */
  function hasCursePattern(t) {
    const s = String(t || '');
    for (const trig of CURSE_TRIGGERS) {
      let from = 0;
      for (;;) {
        const i = s.indexOf(trig, from);
        if (i < 0) break;
        const after = s.slice(i + trig.length, i + trig.length + 6);
        for (const r of CURSE_RESULTS) {
          if (after.includes(r)) return trig + '…' + r;
        }
        from = i + trig.length;
      }
    }
    return '';
  }

  /**
   * 判断一句 AI 的话【够不够格】当语气参照。
   * 淘汰: 太短/太长 / 八股词 / 助手腔 / 叮嘱式关心 / 乌鸦嘴诅咒句式 / 敷衍表态。
   *
   * @param {string} aiText
   * @param {string} [userText]  已不用 (接话感判据 2026-12-06 关掉了), 留着是为了不改调用点
   * @param {Set}    [userGrams] 同上
   */
  function judgeSample(aiText, userText, userGrams) {
    const reasons = [];
    const t = cleanForStats(aiText);
    const len = t.length;
    if (len < GOOD_LEN_MIN) reasons.push('太短');
    if (len > GOOD_LEN_MAX) reasons.push('太长');

    // 无效内容 (模型偶尔吐 undefined / null) —— 绝不能当范例,
    // 否则模型会学会回一句字面量 "undefined"。
    if (/^(undefined|null|nan)$/i.test(t)) reasons.push('无效内容');

    const stale = STALE_WORDS.filter((w) => t.includes(w));
    if (stale.length) reasons.push('八股:' + stale.join(','));

    const ism = ASSISTANT_ISMS.filter((w) => t.includes(w));
    if (ism.length) reasons.push('助手腔:' + ism.join(','));

    const nag = NAGGING_WORDS.filter((w) => t.includes(w));
    if (nag.length) reasons.push('叮嘱:' + nag.join(','));

    // 乌鸦嘴诅咒句式 (2026-12-06 用户定义: 做个啥 + 别 + 后面必是诅咒)
    const curse = hasCursePattern(t);
    if (curse) reasons.push('乌鸦嘴:' + curse);

    // 敷衍 / 甩锅表态 (只表态, 不给东西)
    const filler = FILLER_TURNS.filter((w) => t.includes(w));
    if (filler.length) reasons.push('敷衍:' + filler.join(','));

    // 【接话感判据 —— 2026-12-06 整个关掉】
    //
    //   原来: len > 18 且词面重合度 < 0.06 就淘汰 (判"没接话")。
    //   实测打脸 (用户 2026-12-06 亲手给的 8 组语料):
    //     "行, 把被角往旁边挪点, 老子现在就过去把你裹严实。"    ov=0.000  <- 被杀
    //     "行, 把中间留个位子给老子。闭上眼睛好好睡..."          ov=0.000  <- 被杀
    //     "祖宗, 这都快一点了, 你还顶着镜子研究你那下巴呢?"      ov=0.000  <- 被杀
    //     "让我猜猜……难道是诚实豆?..."                         ov=0.045  <- 被杀
    //   用户认可的 8 句里【被误杀 4 句】, 而且被杀的全是用户说有"活气"的那些。
    //
    //   根因: 那几句是【接住了但换了说法】("我们三抱一团" -> "留个位子"),
    //         字面天然没有交集 —— 词面重合度测不出"接住", 反而把最活的杀掉了。
    //   收紧到"只查短句"也不行: 短的认错句("我服了")、"别在这儿卖关子"照样被误杀,
    //   而用户明说"不是不能认错服软"。
    //
    //   → 这个判据【整体关闭】。宁可放过一些, 也不能杀掉活气句。
    //   → "没接话"改由 FILLER_TURNS (敷衍词表) 兜底 —— 那批短句本来就含
    //     "行行行 / 给你了 / 自己看着办" 这类【只表态不给东西】的词。
    //   → overlapScore / overlapWithGrams 保留(还导出着), 只是不再当淘汰理由。
    //
    // ⚠️ 代价: "你也别早说你要的是抹掉, 我当你要的是修边。" 这种
    //   【纯指责、无内容】的句子现在拦不住 —— 靠界面上的删除按钮处理。

    return { ok: reasons.length === 0, reasons, text: t };
  }

  // ==================== 对外接口 ====================

  /**
   * 记下本轮用户说了什么 (在构造提示词之前调)。
   * 落库时用它判断 AI 这条回复"接不接得住话"。
   */
  function setPendingUserText(chatId, text) {
    pendingTurn = { chatId: chatId || null, text: String(text || '') };
  }

  function getPendingUserText(chatId) {
    if (!chatId || pendingTurn.chatId === chatId) return pendingTurn.text || '';
    return '';
  }

  /**
   * 记录一条 AI 说的话 (在消息落库那一刻调用)
   */
  function recordAiText(chat, text) {
    try {
      if (!chat || chat.isGroup) return;            // 只做单聊
      if (!text || !String(text).trim()) return;
      const chatId = chat.id || chat.chatId;
      const bucket = getBucket(chatId);
      if (!bucket) return;
      const cleaned = cleanForStats(text).slice(0, MAX_TEXT_LEN);
      if (!cleaned) return;
      bucket.texts.push(cleaned);
      while (bucket.texts.length > WINDOW_SIZE) bucket.texts.shift();

      // ---- 好样本判定 + 入池 (动态挖掘) ----
      // ⚠️ 2026-12-06 用户拍板: 【自动挖掘整个撤掉】。
      //   "想用一种机械的办法去评判一句话说好是坏本来就难实现" —— 对,
      //   实测也证明了这事做不成 (判据误杀用户认可的好句, 见 judgeSample 的注释)。
      //   → 池子里的每一条改成【用户亲手挑的】(气泡菜单 -> 设精选)。
      //   → 判定代码保留, 只是不执行 (AUTO_MINING_ENABLED = false)。
      // ⚠️ recordAiText 的【词频统计】必须保留 —— 口头禅监测全靠它。
      const judge = judgeSample(cleaned, getPendingUserText(chatId));
      if (AUTO_MINING_ENABLED && judge.ok && !isBanned(chat, judge.text)) {
        if (!chat.settings || typeof chat.settings !== 'object') chat.settings = {};
        const pool = Array.isArray(chat.settings.goodSamples) ? chat.settings.goodSamples : [];
        if (!pool.some((p) => p && p.t === judge.text)) {
          pool.push({ t: judge.text, ts: Date.now() });
          // 2026-12-06: 满了不再无脑 shift —— 收藏的(pin)不占名额、永不被挤。
          // 只有【没收藏的】满了才从最旧的开始挤 (见 trimGoodPool)。
          chat.settings.goodSamples = trimGoodPool(pool);
        }
      }
    } catch (e) {
      console.warn('[风格自检] 记录失败:', e);
    }
  }

  /**
   * 【回扫老历史 → 种子池】
   *
   * 【为什么必须有这一步】
   *   recordAiText 只在【新消息落库那一刻】被调 —— 它只能挖到【以后新写出来的】回复。
   *   一个已经聊了几百轮的会话, 历史里那些写得好的老回复(比如早期用 Gemini 时写的)
   *   永远进不了池子 → "动态挖掘"就退化成"从零开始攒", 用户得先白聊几十轮才见效。
   *   → 这里主动扫一遍 IndexedDB 的 messages 表, 把历史上合格的回复也挖进来当种子。
   *
   * 【踩过的坑】
   *   ① 消息本体在 IndexedDB, 内存里的 chat.history 常常是空的 → 必须读 messages 表。
   *   ② 只扫最新 N 条会把【最早】的好样本切掉 —— 那是质量最高的一段 (用户刚上手时)。
   *      → 改成【全量分批读】(SEED_SCAN_LIMIT 很大), 再按时间分段采样。
   *   ③ 每聊一轮 chat.messageCount 就变多 → 如果拿它当"要不要重扫"的依据,
   *      就会【每轮都全量重扫几千条】—— 白烧电还可能卡 UI。
   *      → 增量样本由 recordAiText 负责补, 回扫只在【首次】或【增量超过 500 条】时才做。
   *
   * ⚠️ 只【读】聊天记录, 不往 messages 里写任何东西 —— 池子落在 chat.settings.goodSamples。
   */
  async function seedFromHistory(chat) {
    // ⚠️ 2026-12-06 用户拍板: 自动挖掘整个撤掉 (见 AUTO_MINING_ENABLED 的说明)。
    //   以前的"回扫老历史 → 挖种子"整套逻辑 (找配对用户句 / 均匀采样 / 合并去重)
    //   全部不再执行 —— 池子只装用户亲手选的句子。
    if (!AUTO_MINING_ENABLED) return 0;
    if (!chat || chat.isGroup) return 0;
    const chatId = chat.id || chat.chatId;
    if (!chatId) return 0;

    if (!chat.settings || typeof chat.settings !== 'object') chat.settings = {};
    const settings = chat.settings;

    const db = window.db;
    if (!db || !db.messages) return 0;

    const total = Number(chat.messageCount || 0);
    const mark = settings.goodSamplesSeeded;
    // 扫过了 → 除非历史暴增(>=500 条新消息), 否则不再全量扫。
    //   日常新增的样本由 recordAiText 增量补, 不用回头重扫。
    if (mark && Number(mark.count || 0) > 0
        && (total - Number(mark.count || 0)) < SEED_RESCAN_GAP) {
      return 0;
    }

    const rows = [];
    try {
      // Dexie 的 minKey/maxKey 在浏览器里是全局; 拿不到就用数值兜底
      const minKey = (window.Dexie && window.Dexie.minKey != null) ? window.Dexie.minKey : -Infinity;
      const maxKey = (window.Dexie && window.Dexie.maxKey != null) ? window.Dexie.maxKey : Infinity;
      // 分批读, 批与批之间让出主线程 → 几千条也不会卡住界面
      let offset = 0;
      while (offset < SEED_SCAN_LIMIT) {
        const batch = await db.messages
          .where('[chatId+timestamp]')
          .between([chatId, minKey], [chatId, maxKey])
          .offset(offset)
          .limit(SEED_BATCH)
          .toArray();
        if (!batch || !batch.length) break;
        rows.push(...batch);
        offset += batch.length;
        if (batch.length < SEED_BATCH) break;
        // 让出主线程, 别让界面卡住
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } catch (e) {
      console.warn('[风格自检] 回扫历史失败:', e);
      return 0;
    }
    if (!rows || !rows.length) return 0;
    // rows 已经是时间【正序】(复合索引 [chatId+timestamp] 升序读出来的), 不用再 reverse

    // 配对: 每条 AI 台词, 找它前面最近的一条【用户】消息 (用来判"接不接得住话")
    let lastUser = '';
    let lastUserGrams = null;
    const found = [];
    for (const m of rows) {
      if (!m || m.isHidden) continue;
      const type = m.type || 'text';
      if (type !== 'text') continue;          // 只取文字台词 (跳过贴图/表情/宠物说话)
      const text = typeof m.content === 'string' ? m.content : '';
      if (!text || !text.trim()) continue;
      if (m.role === 'user') {
        lastUser = text;
        lastUserGrams = null;                // 换用户句了 → grams 缓存作废
        continue;
      }
      if (m.role !== 'assistant') continue;
      if (!lastUserGrams) lastUserGrams = new Set(extractGrams(lastUser));
      const judge = judgeSample(text, lastUser, lastUserGrams);
      if (judge.ok) found.push({ t: judge.text, ts: Number(m.timestamp) || 0 });
    }

    // 合并: 回扫到的 + 池子里已有的 → 去重 → 按时间【升序】(新的在末尾)
    //   ⚠️ 必须升序: 轮换是按【时间分段】跨段取的, 排乱了场景分布就散了。
    //   ⚠️ 2026-12-06: 用户删过的 (黑名单) 一律跳过 ——
    //     不然回扫一次就把用户刚删掉的又挖回来, 删除等于白删。
    const bannedSet = new Set(getBanned(chat));
    const merged = [];
    const seen = new Set();
    const all = found.concat(Array.isArray(settings.goodSamples) ? settings.goodSamples : []);
    all.sort((a, b) => (Number(a && a.ts) || 0) - (Number(b && b.ts) || 0));
    for (const p of all) {
      if (!p || !p.t || seen.has(p.t)) continue;
      if (bannedSet.has(p.t)) continue;          // 用户删掉的, 不许再挖回来
      seen.add(p.t);
      // ⚠️ 2026-12-06: pin 必须带过来。
      //   原来这里只 push({ t, ts }) —— 收藏标记被丢掉,
      //   回扫一次所有收藏就全没了 (而且合并完还会被当成普通样本挤掉)。
      const item = { t: p.t, ts: Number(p.ts) || 0 };
      if (p.pin) item.pin = true;
      merged.push(item);
    }
    // ---- 均匀采样: 覆盖整个时间轴, 保留率最高 ----
    //   ⚠️ 只取"最新的 40 条"会出事: 最近几十轮往往在聊同一件事
    //   (实测用户语料: 最后 40 条合格样本全是"盖严实/安心睡/晚安"这类睡前话),
    //   池子被单一场景占满 → 轮换出来 20 轮全是催睡, 那就成了新指标。
    //   ⚠️ 也不能只按段取"每段最新的几条": 那样会把每段最老的好样本丢掉
    //   (实测语料里"你不是高压锅/小气球"就在最前面那几条, 差点被砍掉)。
    //   做法: 等间隔取样 (整个时间轴均匀覆盖, 保留率最高)
    //        + 最早 3 条保底 (刚上手那会儿模型状态最好)
    //        + 最新 3 条保底 (最贴近现在的说话方式)。
    //
    //   2026-12-06: 收藏(pin)的【不参与采样、不占名额】——
    //   先全部保住, 剩下的名额才留给自动采样。否则收藏会被采样逻辑挤掉。
    const keep = [];
    const keepSet = new Set();
    let keepUnpinned = 0;                       // 已收的非收藏条数 (只它受 GOOD_POOL_MAX 限制)
    const pushKeep = (p) => {
      if (!p || keepSet.has(p.t)) return;
      if (!p.pin && keepUnpinned >= GOOD_POOL_MAX) return;
      keepSet.add(p.t);
      if (!p.pin) keepUnpinned++;
      keep.push(p);
    };
    for (const p of merged) if (p.pin) pushKeep(p);   // ① 收藏的先全保住

    const unpinnedMerged = merged.filter((p) => !p.pin);  // ② 采样只在非收藏里做
    const mTotal = unpinnedMerged.length;
    const RESERVE = 6;                                  // 留给"最早3 + 最新3"
    const sampleN = Math.max(1, Math.min(mTotal, GOOD_POOL_MAX) - RESERVE);
    for (let i = 0; i < sampleN; i++) {
      const idx = Math.round(i * (mTotal - 1) / Math.max(1, sampleN - 1));
      pushKeep(unpinnedMerged[idx]);
    }
    for (let i = 0; i < 3; i++) pushKeep(unpinnedMerged[i]);                    // 最早 3 条
    for (let i = Math.max(0, mTotal - 3); i < mTotal; i++) pushKeep(unpinnedMerged[i]); // 最新 3 条
    for (const p of unpinnedMerged) pushKeep(p);                                // 不够就补齐
    keep.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));

    if (!keep.length) {
      settings.goodSamplesSeeded = { at: Date.now(), count: total };
      return 0;
    }

    settings.goodSamples = keep;
    settings.goodSamplesSeeded = { at: Date.now(), count: total };

    try {
      await window.messageStore?.persistChatMeta?.(chat);
    } catch (e) {
      // 存不进去也不影响本次会话 (下一轮还会再扫)
      console.warn('[风格自检] 种子池持久化失败:', e);
    }
    return keep.length;
  }

  /** 触发一次回扫 (不等待)。同一个会话同时只跑一次。 */
  function ensureSeeded(chat) {
    if (!chat || chat.isGroup) return;
    const chatId = chat.id || chat.chatId;
    if (!chatId || seeding.has(chatId)) return;
    seeding.add(chatId);
    Promise.resolve()
      .then(() => seedFromHistory(chat))
      .catch(() => {})
      .finally(() => seeding.delete(chatId));
  }

  /**
   * 生成要拼到 system prompt 末尾的段落。
   * 返回 '' = 没数据或样本不足, 不拼任何东西 (不打扰正常对话)。
   */
  function buildStyleSelfCheckBlock(chat) {
    try {
      if (!chat || chat.isGroup) return '';
      ensureSeeded(chat);   // 顺手回扫老历史 (不等待), 下一轮就有参照物
      const chatId = chat.id || chat.chatId;
      const bucket = store.get(chatId);
      const parts = [];

      // ---- ③ 语气参照 (精选 + 配对的用户句) ----
      const picked = pickGoodSamples(chat);
      if (picked.length) {
        // ⚠️ 2026-12-06 用户实测: 精选原来是【没有上下文的孤立金句】,
        //   排在提示词最末尾还写着"照这个语气接着说" → 把用户手填的
        //   【带用户上下文的完整范例】压过去了, 于是"一点没学到"。
        //   → 现在每条精选都带上它前面那句用户说的话, 形态跟手填范例一致。
        const pool = Array.isArray(chat.settings.goodSamples) ? chat.settings.goodSamples : [];
        const rows = [];
        for (const text of picked) {
          const item = pool.find((p) => p && p.t === text);
          const u = item && item.u ? String(item.u).trim() : '';
          if (u) rows.push('用户：' + u);
          rows.push('你：' + text);
        }
        parts.push(
          '【你之前说话的样子 · 照这个语气接着说】\n' +
          rows.join('\n') +
          '\n学这个腔调, 别原样背。'
        );
      }

      // ---- ③ 反例 (用户手动标的"这句不要学") ----
      //   正反相邻: 先说"照这个语气说"(精选), 紧接着说"这几句不要学"(反例) + "改成这样"。
      const anti = buildAntiSampleBlock(chat);
      if (anti) parts.push(anti);

      const texts = bucket ? bucket.texts : [];
      if (texts.length < MIN_MESSAGES) {
        return parts.length ? '\n\n---\n\n' + parts.join('\n\n') : '';
      }

      // ---- ① 口头禅块 ----
      const words = findOverusedWords(texts);
      if (words.length) {
        const list = words.map((w) => '「' + w.word + '」' + w.count + ' 次').join('、');
        parts.push(
          '【你最近的口头禅 · 这轮换个说法】\n' +
          '你最近 ' + texts.length + ' 条回复里, ' + list + '。\n' +
          '不是不许说 —— 是别再用第 ' + (words[0].count + 1) + ' 次了, 换个说法。'
        );
      }

      // ---- ② 句式块 ----
      const edges = findRepeatedEdges(texts);
      const edgeLines = [];
      if (edges.topPrefix) edgeLines.push('有 ' + edges.topPrefix.count + ' 条都以「' + edges.topPrefix.text + '」开头');
      if (edges.topSuffix) edgeLines.push('有 ' + edges.topSuffix.count + ' 条都以「' + edges.topSuffix.text + '」结尾');
      if (edgeLines.length) {
        parts.push(
          '【你最近的句式 · 这轮别重复】\n' +
          '最近 ' + texts.length + ' 条里' + edgeLines.join(', ') + '。\n' +
          '开头和收尾都换一种。'
        );
      }

      // ---- ②b 长度雷同 ----
      const len = findLengthMonotony(texts);
      if (len) {
        parts.push(
          '【你最近的回复长度都差不多】\n' +
          '最近 ' + texts.length + ' 条都在 ' + len.min + '~' + len.max + ' 个字之间, 一听就是模板。\n' +
          '这轮长短一点, 该短就短。'
        );
      }

      if (!parts.length) return '';
      return '\n\n---\n\n' + parts.join('\n\n');
    } catch (e) {
      console.warn('[风格自检] 生成提示段落失败:', e);
      return '';
    }
  }

  /**
   * 沙盒专用: 把主聊天那几块【规训】打包成一段, 塞进影院 / 读书屋 / 旅行社的提示词。
   *
   * 【为什么必须有这个】(2026-12-06 用户实测)
   *   用户原话: "在旅行社沙盒里, 那货说话又开始难听起来, 乌鸦嘴,
   *             在影院、图书馆、旅行社这些沙盒里是不是没有给他加入内置提示词和示例?"
   *   —— 查下来是【真的有缺失】, 不是错觉:
   *     主聊天 (ai-response.js) 在 system prompt 末尾手动拼了三块:
   *       ① Part 6 活人感兜底 (buildHumanTonePromptBlock, 只对自定义预设用户)
   *       ② 语气范例 few-shot  (buildStyleFewShotBlock)
   *       ③ 口头禅监测 / 动态风格锚 (buildStyleSelfCheckBlock)
   *     而三个沙盒走的是【完全另一条路】:
   *       影院 cinema-chat.js / 读书屋 reading-room.js / 旅行社 cove-walk-host.js
   *       都是拿 CinemaChat.renderPromptText() 渲染出来的【模板本体】,
   *       再 stripInstructionSystem() 剥掉 JSON 指令系统 —— 上面这三块一个都没有。
   *
   * 【实测数据】(用脚本模拟 stripInstructionSystem 跑默认 single 模板)
   *   模板 7073 字 → 沙盒只拿到 2334 字 (砍掉 67%)。
   *   Part 6 的一/二/三/四/六条都还在, 但【语气范例】【口头禅监测】两条全无 ——
   *   而这两块恰恰是"最近几天专门做的规训", 主聊天有效、沙盒无效的落差就在这儿。
   *
   * 【为什么放这里, 不放各沙盒自己写】
   *   三家沙盒有三个入口, 各写一遍必然散架 (语气范例只在一处生效那种 bug 迟早出现)。
   *   这个函数跑在【宿主侧】(宿主才有 window.StyleFewShot / window.StyleSelfCheck /
   *   window.getHumanTonePromptBlock), 沙盒自己拿不到这些模块。
   *
   * 【顺序】跟主聊天 ai-response.js 一字不差:
   *   Part 6 (抽象规则) → 语气范例 (目标示范) → 口头禅监测 (具体指控)
   *   末尾权重最高, 所以最具体的那块放最后。
   *
   * @param {object} chat
   * @returns {string} 直接 += 到 system prompt 末尾的文本; 没东西可加时返回 ''
   */
  function buildSandboxStyleBlock(chat) {
    try {
      if (!chat || chat.isGroup) return '';
      const parts = [];

      // ---- ① Part 6 活人感兜底 ----
      // 只在【自定义预设】用户身上需要: 默认预设的模板里自带 Part 6,
      // 而沙盒拿的就是那份模板; 自定义预设是"整段顶掉", 模板里没有 Part 6。
      // (判断条件与 ai-response.js 的 buildHumanTonePromptBlock 保持一致)
      try {
        const gs = (typeof window !== 'undefined' && window.state) ? window.state.globalSettings : null;
        const customOn = !!(gs && gs.customChatPromptEnabled);
        const customText = customOn ? String(gs.customChatPromptSingle || '').trim() : '';
        if (customOn && customText) {
          const getBlock = window.getHumanTonePromptBlock;
          if (typeof getBlock === 'function') {
            const tone = getBlock();
            if (tone) parts.push(String(tone));
          }
        }
      } catch (e) { /* 读不到设置就算了, 别影响聊天 */ }

      // ---- ② 口头禅监测 + 精选 + 反例 ----
      const self = buildStyleSelfCheckBlock(chat);
      if (self) parts.push(String(self));

      // ---- ③ 语气范例 (few-shot) —— 放【最后】----
      //   ⚠️ 2026-12-06 调整顺序: 语气范例挪到整段末尾。
      //   末尾权重最高, 而语气范例是【带用户上下文的完整对话】, 最该被学。
      //   之前精选块在末尾 ("照这个语气接着说"), 把手填的范例压过去了。
      try {
        const fs = window.StyleFewShot;
        if (fs && typeof fs.buildFewShotBlock === 'function') {
          const few = fs.buildFewShotBlock(chat);
          if (few) parts.push(String(few));
        }
      } catch (e) {
        console.warn('[沙盒风格块] 语气范例生成失败:', e);
      }

      if (!parts.length) return '';
      // 每个子块自己带 "\n\n---\n\n" 前缀 (见各 buildXxxBlock 的 return),
      // 所以这里直接 join 就行, 不要自己再加分隔符 —— 会变成两条分割线。
      return parts.join('\n');
    } catch (e) {
      console.warn('[沙盒风格块] 生成失败:', e);
      return '';
    }
  }


  /**
   * 从好样本池里挑这轮要用的几条。
   *
   * 【为什么不从末尾往前取】
   *   池子按【时间段分段】存放 (见 seedFromHistory 的分段采样) —— 每一段是不同场景。
   *   末尾往前取 = 永远只取最近那一种场景, 轮换 20 轮全是同一类话 → 新的指标。
   *   改成【跨段取】: 每次取相隔 step 的两条 → 一轮里就横跨两个场景。
   *
   * 【轮换】游标每轮往前推 take 步, 最近用过的短期内跳过。
   *   挑不到就把用过的也放回来 —— 宁可重复, 也不要这一轮没有参照物。
   */
  function pickGoodSamples(chat) {
    const settings = chat && chat.settings;
    if (!settings || typeof settings !== 'object') return [];
    const pool = Array.isArray(settings.goodSamples) ? settings.goodSamples : [];
    if (!pool.length) return [];

    const used = Array.isArray(settings.goodSampleUsed) ? settings.goodSampleUsed : [];
    const usedSet = new Set(used);
    const K = pool.length;
    const take = Math.min(GOOD_SAMPLE_TAKE, K);

    const step = Math.max(1, Math.floor(K / take));
    let cursor = Number(settings.goodSampleCursor);
    if (!isFinite(cursor) || cursor < 0) cursor = 0;
    cursor %= K;

    const picks = [];
    for (let i = 0; i < take; i++) {
      let idx = (cursor + i * step) % K;
      let tries = 0;
      while (usedSet.has(pool[idx].t) && tries < K) {
        idx = (idx + 1) % K;
        tries++;
      }
      if (pool[idx] && pool[idx].t && !usedSet.has(pool[idx].t)) picks.push(pool[idx].t);
    }

    // 兜底: 全都用过了 → 宁可重复, 也不要这一轮没有参照物
    if (!picks.length) {
      for (let i = K - 1; i >= 0 && picks.length < take; i--) {
        if (pool[i] && pool[i].t && !picks.includes(pool[i].t)) picks.push(pool[i].t);
      }
    }
    if (!picks.length) return [];

    // 记下这轮用了什么 (供下一轮轮换)
    // ⚠️ 游标每次只 +1: 池子 40 条 / 每轮取 2 条 / step=20 →
    //   第 r 轮取 {r, r+20}, 20 轮正好把整个池子走完, 不重复。
    settings.goodSampleCursor = (cursor + 1) % K;
    settings.goodSampleUsed = picks.concat(used).slice(0, GOOD_SAMPLE_RECENT_SKIP + GOOD_SAMPLE_TAKE);
    return picks;
  }

  /** 清掉某个会话的统计 (切聊天 / 清空聊天时用) */
  function clearChat(chatId) {
    if (chatId) store.delete(chatId);
  }

  /** 调试用: 看当前会话的统计 */
  function debugStats(chat) {
    const chatId = chat?.id || chat?.chatId;
    const bucket = store.get(chatId);
    const texts = bucket ? bucket.texts : [];
    const pool = chat?.settings?.goodSamples;
    return {
      count: texts.length,
      words: texts.length >= MIN_MESSAGES ? findOverusedWords(texts) : [],
      edges: texts.length >= MIN_MESSAGES ? findRepeatedEdges(texts) : null,
      length: texts.length >= MIN_MESSAGES ? findLengthMonotony(texts) : null,
      goodPool: Array.isArray(pool) ? pool.map((p) => p.t) : []
    };
  }

  window.StyleSelfCheck = {
    recordAiText,
    buildStyleSelfCheckBlock,
    buildSandboxStyleBlock,
    toggleGoodSamplePin,
    addFeaturedSample,
    enrichFeaturedWithUserCtx,
    removeGoodSample,
    clearGoodPool,
    addAntiSample,
    removeAntiSample,
    buildAntiSampleBlock,
    trimGoodPool,
    setPendingUserText,
    getPendingUserText,
    seedFromHistory,
    ensureSeeded,
    clearChat,
    debugStats,
    GOOD_POOL_MAX,
    GOOD_PIN_MAX,
    _internal: { extractGrams, findOverusedWords, findRepeatedEdges, findLengthMonotony, judgeSample, overlapScore, pickGoodSamples }
  };
})();
