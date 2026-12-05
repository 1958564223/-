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
   * 判断一句 AI 的话【够不够格】当语气参照。
   * 淘汰: 太短/太长 / 八股词 / 助手腔 / 叮嘱式乌鸦嘴 / 完全没接住用户的话。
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

    // 接话感: 跟用户那句话有没有词面交集 —— 没有 = 没接话, 在那儿自说自话
    if (userText && len > 18) {
      const ov = userGrams ? overlapWithGrams(userGrams, t) : overlapScore(userText, t);
      if (ov < 0.06) reasons.push('没接话');
    }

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
      // 持久化到 chat.settings: 刷新页面/重开 App 都不丢, 约束不断档。
      const judge = judgeSample(cleaned, getPendingUserText(chatId));
      if (judge.ok) {
        if (!chat.settings || typeof chat.settings !== 'object') chat.settings = {};
        const pool = Array.isArray(chat.settings.goodSamples) ? chat.settings.goodSamples : [];
        if (!pool.some((p) => p && p.t === judge.text)) {
          pool.push({ t: judge.text, ts: Date.now() });
          while (pool.length > GOOD_POOL_MAX) pool.shift();
          chat.settings.goodSamples = pool;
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
    const merged = [];
    const seen = new Set();
    const all = found.concat(Array.isArray(settings.goodSamples) ? settings.goodSamples : []);
    all.sort((a, b) => (Number(a && a.ts) || 0) - (Number(b && b.ts) || 0));
    for (const p of all) {
      if (!p || !p.t || seen.has(p.t)) continue;
      seen.add(p.t);
      merged.push({ t: p.t, ts: Number(p.ts) || 0 });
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
    const keep = [];
    const keepSet = new Set();
    const pushKeep = (p) => {
      if (!p || keep.length >= GOOD_POOL_MAX) return;
      if (keepSet.has(p.t)) return;
      keepSet.add(p.t);
      keep.push(p);
    };
    const mTotal = merged.length;
    const RESERVE = 6;                                  // 留给"最早3 + 最新3"
    const sampleN = Math.max(1, Math.min(mTotal, GOOD_POOL_MAX) - RESERVE);
    for (let i = 0; i < sampleN; i++) {
      const idx = Math.round(i * (mTotal - 1) / Math.max(1, sampleN - 1));
      pushKeep(merged[idx]);
    }
    for (let i = 0; i < 3; i++) pushKeep(merged[i]);                    // 最早 3 条
    for (let i = Math.max(0, mTotal - 3); i < mTotal; i++) pushKeep(merged[i]); // 最新 3 条
    for (const p of merged) pushKeep(p);                                // 不够就补齐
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

      // ---- ③ 语气参照 (动态挖掘 + 轮换) ----
      const picked = pickGoodSamples(chat);
      if (picked.length) {
        parts.push(
          '【你之前说话的样子 · 照这个语气接着说】\n' +
          picked.map((t) => '「' + t + '」').join('\n') +
          '\n学这个腔调, 别原样背。'
        );
      }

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
    setPendingUserText,
    getPendingUserText,
    seedFromHistory,
    ensureSeeded,
    clearChat,
    debugStats,
    _internal: { extractGrams, findOverusedWords, findRepeatedEdges, findLengthMonotony, judgeSample, overlapScore, pickGoodSamples }
  };
})();
