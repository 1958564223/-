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
 *   这跟 settings-presets.js 的 Part 6 用的是同一套原则。
 *
 * 【数据从哪来 — 一个踩过的坑】
 *   ⚠️ 不能靠回读 chat.history 来统计: 消息本体在 IndexedDB 的 messages 表里,
 *      内存里的 chat.history 常常是空的 (之前查"角色上下文空了"那次踩过)。
 *      → 在【AI 消息落库那一刻】把文本喂进来, 自己维护一个环形窗口。
 *
 * 【三个块】
 *   ① 口头禅块  列出超频词 + 次数 (具体证据)
 *   ② 句式块    开头/结尾重复 + 长度方差 (机器人感)
 *   ③ 风格锚    拿 AI 自己上一轮"干净"的台词当语气参照 (防漂移)
 *
 * 【范围】
 *   只对【单聊】生效 (群聊是多角色混说, 词频统计没意义)。
 *   数据只存在内存 (Map), 不写进 chat 对象 —— 免得污染备份导出。
 */

(function () {
  'use strict';

  // ==================== 参数 ====================

  const WINDOW_SIZE = 20;        // 统计窗口: 最近 20 条 AI 台词
  const ANCHOR_POOL = 5;         // 风格锚候选池: 最近 5 条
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

  /**
   * 【功能词白名单】—— 纯语法/代词/连接词, 说了不奇怪, 报了就是噪音。
   * 刻意【不放】 其实/确实/觉得/好像/似乎/而是/反而 —— 这些正是要抓的八股味。
   */
  const FUNCTION_WHITE = new Set([
    // 助词 / 语气
    '的了', '的地', '得', '着', '过', '了吗', '着呢', '是吧', '好吧', '好吧',
    // 代词
    '我的', '你的', '他的', '她的', '咱', '咱们', '我们', '你们', '他们', '她们',
    '自己', '大家', '别人', '这个', '那个', '这些', '那些', '这样', '那样',
    '这么', '那么', '什么', '怎么', '为什', '为什么', '哪里', '哪个', '多少',
    // 副词 / 程度
    '有点', '有些', '一点', '一些', '一下', '一个', '一直', '一定', '已经',
    '还是', '也是', '真是', '挺', '很', '太', '更', '最', '蛮', '比较',
    // 连词 (中文里躲不开, 报了没意义)
    '而且', '但是', '但是', '所以', '因此', '因为', '如果', '然后', '于是',
    '虽然', '不过', '就是', '不是', '而是', '并且', '以及', '或者', '也许',
    // 动词/形容词骨架
    '可以', '应该', '必须', '需要', '觉得', '没有', '现在', '时候', '之后',
    '之前', '这里', '那里', '东西', '事情', '地方', '出来', '过去', '起来',
    '知道', '觉得', '想', '要', '会', '能', '让', '给', '在', '有', '是',
    '就', '都', '还', '又', '才', '只', '把', '被', '让', '跟', '对', '比'
  ]);

  /**
   * 【助手腔】—— AI 台词里出现这些, 说明这句是"客服腔", 不能拿来当风格锚的范例。
   */
  const ASSISTANT_ISMS = [
    '请问', '有什么可以帮', '有什么需要我', '很高兴为您', '希望这对你',
    '如果你需要', '如有任何', '随时告诉我', '我会一直在这里', '我会一直陪着',
    '请放心', '不用担心', '我理解你', '我理解你的', '这说明', '值得注意的是',
    '总的来说', '综上所述', '首先', '其次', '最后', '让我们', '我们一起',
    '我是你的', '作为你的', '为你好', '我建议'
  ];

  // ==================== 内存存储 ====================
  // chatId -> { texts: string[] }  (环形窗口, 只留最近 WINDOW_SIZE 条)
  const store = new Map();

  function getBucket(chatId) {
    if (!chatId) return null;
    let bucket = store.get(chatId);
    if (!bucket) {
      bucket = { texts: [] };
      store.set(chatId, bucket);
      // LRU: 超过上限就删最早建的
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
   *   验算:
   *     "今天"(10)  被 "今天的天气"(10, 更长) 支配 → 丢
   *     "其实我"(5) 被 "其实"(8, 次数高) 支配 → 丢
   *     "实我"(5)   被 "其实"(8) 支配 → 丢
   *     "我跟"(5)   被 "我跟你"(5, 更长) 支配 → 丢
   *     "其实"(8)   谁都支配不了它 → 留下 ✓
   *     "我跟你"(5) "我跟你讲"只3次, 支配不了 → 留下 ✓
   */
  function findOverusedWords(texts) {
    const n = texts.length;
    const { total, msgCount } = analyzeWords(texts);
    const minMsgs = Math.max(MIN_MSG_COUNT, Math.ceil(n * MIN_MSG_RATIO));

    // 先过门槛
    const cands = [];
    for (const [word, count] of total) {
      const inMsgs = msgCount.get(word) || 0;
      if (inMsgs < minMsgs || count < minMsgs) continue;
      cands.push({ word, count, inMsgs });
    }

    // 支配判定: A 与 B 有包含关系时, count 多的(或次数相同但更长的)那个是完整说法,
    //   另一个是碎片。逐个候选问一遍"有没有人能支配我"。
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
    const topPrefix = pickTop(prefixes, threshold);
    const topSuffix = pickTop(suffixes, threshold);
    return { topPrefix, topSuffix };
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
    if ((max - min) / mean < LENGTH_SPREAD) {
      return { min, max, mean: Math.round(mean) };
    }
    return null;
  }

  // ==================== 风格锚 ====================

  /**
   * 从最近几条 AI 台词里挑一条"干净"的当语气参照。
   * 干净 = 不含被点名的超频词 + 不含助手腔。
   * (如果拿一条八股句子当范例, 等于把八股固定下来 —— 必须避开。)
   */
  function pickAnchor(texts, bannedWords) {
    const pool = texts.slice(-ANCHOR_POOL);
    for (let i = pool.length - 1; i >= 0; i--) {
      const t = String(pool[i] || '').trim();
      if (!t || t.length < 2) continue;
      if (bannedWords.some((w) => t.includes(w))) continue;
      if (ASSISTANT_ISMS.some((ism) => t.includes(ism))) continue;
      return t.length > 120 ? t.slice(0, 120) + '…' : t;
    }
    return '';
  }

  // ==================== 对外接口 ====================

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
    } catch (e) {
      console.warn('[风格自检] 记录失败:', e);
    }
  }

  /**
   * 生成要拼到 system prompt 末尾的段落。
   * 返回 '' = 没数据或样本不足, 不拼任何东西 (不打扰正常对话)。
   */
  function buildStyleSelfCheckBlock(chat) {
    try {
      if (!chat || chat.isGroup) return '';
      const chatId = chat.id || chat.chatId;
      const bucket = store.get(chatId);
      if (!bucket || !bucket.texts.length) return '';

      const texts = bucket.texts;
      const parts = [];

      // ③ 风格锚 (先给"该是什么样")
      const banned = (texts.length >= MIN_MESSAGES ? findOverusedWords(texts) : []).map((w) => w.word);
      const anchor = pickAnchor(texts, banned);
      if (anchor) {
        parts.push(
          '【你上一轮说话的样子 · 接着这个语域和长度说】\n' +
          '「' + anchor + '」\n' +
          '照这个感觉说, 不要照抄这句。'
        );
      }

      if (texts.length < MIN_MESSAGES) {
        return parts.length ? '\n\n---\n\n' + parts.join('\n\n') : '';
      }

      // ① 口头禅块
      const words = findOverusedWords(texts);
      if (words.length) {
        const list = words.map((w) => '「' + w.word + '」' + w.count + ' 次').join('、');
        parts.push(
          '【你最近的口头禅 · 这轮换个说法】\n' +
          '你最近 ' + texts.length + ' 条回复里, ' + list + '。\n' +
          '不是不许说 —— 是别再用第 ' + (words[0].count + 1) + ' 次了, 换个说法。'
        );
      }

      // ② 句式块
      const edges = findRepeatedEdges(texts);
      const edgeLines = [];
      if (edges.topPrefix) {
        edgeLines.push('有 ' + edges.topPrefix.count + ' 条都以「' + edges.topPrefix.text + '」开头');
      }
      if (edges.topSuffix) {
        edgeLines.push('有 ' + edges.topSuffix.count + ' 条都以「' + edges.topSuffix.text + '」结尾');
      }
      if (edgeLines.length) {
        parts.push(
          '【你最近的句式 · 这轮别重复】\n' +
          '最近 ' + texts.length + ' 条里' + edgeLines.join(', ') + '。\n' +
          '开头和收尾都换一种。'
        );
      }

      // ②b 长度雷同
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

  /** 清掉某个会话的统计 (切聊天 / 清空聊天时用) */
  function clearChat(chatId) {
    if (chatId) store.delete(chatId);
  }

  /** 调试用: 看当前会话的统计 */
  function debugStats(chat) {
    const chatId = chat?.id || chat?.chatId;
    const bucket = store.get(chatId);
    if (!bucket) return { count: 0, words: [], edges: null, length: null };
    const texts = bucket.texts;
    return {
      count: texts.length,
      words: texts.length >= MIN_MESSAGES ? findOverusedWords(texts) : [],
      edges: texts.length >= MIN_MESSAGES ? findRepeatedEdges(texts) : null,
      length: texts.length >= MIN_MESSAGES ? findLengthMonotony(texts) : null
    };
  }

  window.StyleSelfCheck = {
    recordAiText,
    buildStyleSelfCheckBlock,
    clearChat,
    debugStats,
    _internal: { extractGrams, findOverusedWords, findRepeatedEdges, findLengthMonotony, pickAnchor }
  };
})();
