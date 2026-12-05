// ========================================
// 语气范例 (few-shot) —— 每个角色一份，跟着角色走
// ========================================

/**
 * 【这是什么】
 *   用户在【角色设置 → 语气范例】里贴一段"这个角色真实说过的话",
 *   每次对话时拼到 system prompt 末尾, 当作说话方式的示范。
 *
 * 【为什么是"范例文字"而不是塞进 messages 当对话历史】
 *   塞进 messages → 模型会当成"我们之间真发生过" → 直接制造共同回忆幻觉
 *   (上一轮刚治好的病, 别又请回来)。
 *   放 system prompt 末尾 → 模型清楚那是示范, 语气能学到, 记忆不污染。
 *   所以块的最后必须有一句"这些只是说话方式, 不是真发生过的事"。
 *
 * 【怎么存】
 *   chat.settings.styleFewShot —— 跟着角色走 (IndexedDB 的 chats 表里),
 *   跟这个角色的人设、记忆、设置一样, 备份导出也带着。
 *
 * 【说话人怎么认】
 *   规则: 说话人【等于角色名】(chat.originalName / chat.name) 或属于
 *   {ai, assistant, gpt, gemini, 模型...} → 算 AI 轮; 其他一律算用户轮。
 *   → 用户直接粘 Gemini 原始记录 ("沈清越：xxx" / "阿乐：xxx") 就能用, 不用改格式。
 */

(function () {
  'use strict';

  const MAX_TURNS = 8;             // 最多用几轮 (多了稀释注意力)
  const TURNS_PER_ROUND = 2;       // 每轮实际给几组 (轮换, 防复读)
  const MAX_USER_LEN = 200;        // 单轮用户句截断
  const MAX_AI_LEN = 300;          // 单轮 AI 句截断
  const MAX_TOTAL_CHARS = 4000;    // 整块上限
  const SIM_SKIP = 0.6;            // 用户当前这句跟范例太像 → 跳过那组 (防复读)

  const AI_ALIASES = new Set([
    'ai', 'assistant', 'gpt', 'gemini', 'claude', '模型', '机器人',
    'assistantai', 'bot', 'chatgpt',
    // ⚠️ "你" 必须算 AI 轮 —— buildFewShotBlock 生成的范例就是 "用户：… / 你：…" 这种格式,
    //    解析时如果把"你"当用户轮, 范例会变成【用户说了两句、AI 一句没说】, 整段失效。
    //    风险很低: 用户在自己的记录里自称是"我"或名字, 不会自称"你"。
    '你'
  ]);

  /**
   * 解析原始文本 → [{user, ai}]
   */
  function parseFewShot(raw, chat) {
    const charNames = [chat?.originalName, chat?.name]
      .filter(Boolean)
      .map((s) => String(s).trim());

    const lines = String(raw || '').split(/\r?\n/);
    const turns = [];
    let pendingUser = '';

    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      // 只认 "谁：内容" 这一种格式
      const m = t.match(/^([^：:]{1,24})[：:]\s*(.*)$/);
      if (!m) continue;
      const who = m[1].trim();
      const content = m[2].trim();
      if (!content) continue;

      const lowerWho = who.toLowerCase();
      const isAi = charNames.includes(who) || AI_ALIASES.has(lowerWho);

      if (isAi) {
        if (pendingUser) {
          turns.push({ user: pendingUser, ai: content });
          pendingUser = '';
        } else {
          // AI 先开口 (没有对应的用户句) —— 也算, 模型学得到"主动开口"的语气
          turns.push({ user: '', ai: content });
        }
      } else {
        if (pendingUser) {
          // 上一个用户句没等到 AI 回答 → 丢掉那个孤立的用户句
          pendingUser = content;
        } else {
          pendingUser = content;
        }
      }
    }
    if (pendingUser) turns.push({ user: pendingUser, ai: '' });

    return turns.filter((t) => t.user || t.ai);
  }

  function truncate(s, max) {
    const str = String(s || '');
    return str.length > max ? str.slice(0, max) + '…' : str;
  }

  /** 两段话的相似度 (2 字滑窗的 Jaccard) */
  function similarity(a, b) {
    const grams = (t) => {
      const set = new Set();
      const runs = String(t || '').match(/[\u4e00-\u9fff]+/g) || [];
      for (const r of runs) for (let i = 0; i + 2 <= r.length; i++) set.add(r.slice(i, i + 2));
      return set;
    };
    const A = grams(a);
    const B = grams(b);
    if (!A.size || !B.size) return 0;
    let inter = 0;
    for (const g of A) if (B.has(g)) inter++;
    return inter / (A.size + B.size - inter);
  }

  /**
   * 生成要拼到 system prompt 末尾的范例块。
   * 没填 / 解析不出东西 → 返回 '' (不拼任何东西)。
   */
  function buildFewShotBlock(chat) {
    try {
      if (!chat || chat.isGroup) return '';
      const raw = chat.settings?.styleFewShot;
      if (!raw || !String(raw).trim()) return '';

      let turns = parseFewShot(raw, chat);
      if (!turns.length) return '';

      // 丢掉没有 AI 回复的孤立用户句 (学不到东西)
      turns = turns.filter((t) => t.ai);
      if (!turns.length) return '';

      if (turns.length > MAX_TURNS) {
        // 取【最后的】几轮 —— 最近的更贴近现在的语气
        turns = turns.slice(-MAX_TURNS);
      }

      // ⚠️ 【防复读】用户当前这句话跟范例的 user 句太像 → 跳过那组。
      //   否则用户问同样的问题, 模型会直接把范例里的答案背出来 —— 示范变成指标。
      let currentUser = '';
      try {
        if (window.StyleSelfCheck && typeof window.StyleSelfCheck.getPendingUserText === 'function') {
          currentUser = window.StyleSelfCheck.getPendingUserText(chat.id || chat.chatId) || '';
        }
      } catch (e) { /* 拿不到就算了, 轮换已经够防复读 */ }

      const usable = turns.filter((t) => {
        if (!currentUser || !t.user) return true;
        return similarity(currentUser, t.user) < SIM_SKIP;
      });
      const pool = usable.length ? usable : turns;

      // ⚠️ 【轮换】每轮只给 TURNS_PER_ROUND 组, 游标往前推 ——
      //   全部 8 组一直挂着, 模型会记住"该说哪几句"; 轮换掉它学到的是分布, 不是句子。
      const take = Math.min(TURNS_PER_ROUND, pool.length);
      const cursor = Number(chat.settings?.fewShotCursor || 0) % pool.length;
      const picked = [];
      for (let k = 0; k < take; k++) {
        const t = pool[(cursor + k) % pool.length];
        if (t && !picked.includes(t)) picked.push(t);
      }
      if (chat.settings) chat.settings.fewShotCursor = (cursor + take) % pool.length;

      const lines = [];
      let total = 0;
      for (const t of picked) {
        if (t.user) {
          const u = truncate(t.user, MAX_USER_LEN);
          total += u.length;
          lines.push('用户：' + u);
        }
        const a = truncate(t.ai, MAX_AI_LEN);
        total += a.length;
        lines.push('你：' + a);
        if (total > MAX_TOTAL_CHARS) break;
      }
      if (!lines.length) return '';

      return '\n\n---\n\n'
        + '【这个角色该怎么说话 · 范例】\n'
        + '下面是同一个人真实说过的话。照这个语气、这个节奏、这个长度说:\n\n'
        + lines.join('\n')
        + '\n\n(这些只是【说话方式】的范例, 不是真的发生过的事。'
        + '你自己经历过什么, 只看记忆。范例里的事别当成咱们共同经历。'
        + '这两句是给你学语气的, 别原样背。)';
    } catch (e) {
      console.warn('[语气范例] 生成失败:', e);
      return '';
    }
  }

  window.StyleFewShot = {
    parseFewShot,
    buildFewShotBlock,
    _internal: { truncate }
  };
})();
