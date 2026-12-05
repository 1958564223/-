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
  const MAX_USER_LEN = 200;        // 单轮用户句截断
  const MAX_AI_LEN = 300;          // 单轮 AI 句截断
  const MAX_TOTAL_CHARS = 4000;    // 整块上限

  const AI_ALIASES = new Set([
    'ai', 'assistant', 'gpt', 'gemini', 'claude', '模型', '机器人',
    'assistantai', 'bot', 'chatgpt'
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

      const lines = [];
      let total = 0;
      for (const t of turns) {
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
        + '你自己经历过什么, 只看记忆。范例里的事别当成咱们共同经历。)';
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
