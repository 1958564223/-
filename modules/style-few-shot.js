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
  const TURNS_PER_ROUND = 4;       // 每轮实际给几组 (轮换, 防复读)
  // ⚠️ 2026-12-06: 原来是 2, 改成 4。
  //   实测 (用户真实语料 610 行 → 443 组): 每轮只给 2 组时, 提示词里只有
  //   2-4 行「你：」, 而【没有任何一行「用户：」】—— 模型连"怎么接话"都看不到。
  //   给 4 组 = 8 组池子的一半, 一次能看到 4 段完整问答, 强度翻倍但不至于稀释。
  const MAX_USER_LEN = 200;        // 单轮用户句截断
  const MAX_AI_LEN = 300;          // 单轮 AI 句截断
  // ⚠️ 2026-12-06 新增: 一组里 AI 连发最多留几条。
  //   合并连发气泡后, 实测一组能到 8 条 (块里 26 行「你：」)。
  //   太多有两个坏处: ① 某一组把整块撑满, 其他组被截掉;
  //   ② 模型可能照着"一次回一大串" (330 自己的设置是每次 2-5 条)。
  //   2-3 条正好是 Gemini 最常见的连发形态 —— 留 3 条, 既学到连发, 又不会学成话痨。
  const MAX_AI_PER_TURN = 3;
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
   * 兜底解析: 用户直接粘了 330 导出的 JSON 记录 (没整理成 "谁：内容")。
   *
   * 【为什么必须有这条】2026-12-06 用户实测:
   *   导出的聊天记录里, content 前面【没有】"沈清越："这种前缀 ——
   *   要用这个功能, 得先手工把几百条整理成 "谁：内容" 的格式。
   *   手动干这活儿根本不可能, 于是这功能等于【从来没被用过】。
   *   → 现在把导出的 JSON 原样粘进那个框, 也能解析成范例。
   *
   * 【支持的格式】
   *   ① 顶层数组: [{role, content, type}, ...]
   *   ② { chatData: { history: [...] } }   ← 330 的完整导出就是这个形状
   *   ③ { history: [...] }
   *
   * @returns {string|null} 转换后的 "谁：内容" 文本; 不是 JSON 格式 → null (走原路径)
   */
  function parseFewShotJson(raw, chat) {
    let obj = null;
    try {
      obj = JSON.parse(String(raw || '').trim());
    } catch (e) {
      return null;
    }
    if (!obj || typeof obj !== 'object') return null;

    const arr = Array.isArray(obj) ? obj
      : Array.isArray(obj.chatData && obj.chatData.history) ? obj.chatData.history
      : Array.isArray(obj.history) ? obj.history
      : null;
    if (!arr || !arr.length) return null;

    const charNames = [chat?.originalName, chat?.name]
      .filter(Boolean)
      .map((s) => String(s).trim());

    const lines = [];
    for (const m of arr) {
      if (!m || typeof m !== 'object') continue;
      if ((m.type || 'text') !== 'text') continue;      // 只收文字 (跳过贴图/表情)
      // 一条消息里的换行会把格式拆乱 → 压成空格
      const content = String(m.content || '').replace(/\s*\n\s*/g, ' ').trim();
      if (!content) continue;

      if (m.role === 'assistant') {
        const sender = String(m.senderName || '').trim();
        const who = charNames.includes(sender) ? sender : (charNames[0] || 'AI');
        lines.push(who + '：' + content);
      } else if (m.role === 'user') {
        lines.push('用户：' + content);
      }
    }
    return lines.length ? lines.join('\n') : null;
  }

  /**
   * 解析原始文本 → [{user, ai}]
   */
  function parseFewShot(raw, chat) {
    // 兜底: 直接粘了导出的 JSON → 先转成 "谁：内容" 再往下走
    const trimmed = String(raw || '').trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const converted = parseFewShotJson(trimmed, chat);
      if (converted) raw = converted;
    }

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
          // ⚠️ 2026-12-06 修复 (用户实测"加了示例 DeepSeek 一点没学到"):
          //   AI 连着发好几条 (Gemini 习惯一句话拆成 2-3 个气泡连发) → 原来每条气泡
          //   都单独成一组, 于是提示词里全是【没有用户上文】的孤立金句, 一行「用户：」都没有。
          //   模型看那玩意儿只能学到"这人爱说怪句子", 学不到"怎么接话" ——
          //   而"接得住话"恰恰就是活人感的核心。
          //   → 现在并进上一组 (ai 用 \n 连起来), 输出时再拆成多行, 保留 Gemini 连发的样子。
          const last = turns[turns.length - 1];
          if (last && last.ai) {
            last.ai += '\n' + content;
          } else {
            // AI 先开口 (没有对应的用户句) —— 也算, 模型学得到"主动开口"的语气
            turns.push({ user: '', ai: content });
          }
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
        // ⚠️ 2026-12-06 修复: 优先留【有用户上文】的组。
        //   AI 主动开口的组 (user 为空) 只能学"句子长什么样", 学不到"怎么接话" ——
        //   而"接得住话"正是活人感的核心。所以名额优先给有上文的组,
        //   剩下的名额才给主动开口的 (那种也要留 —— 模型学得到"主动开口"的语气)。
        const withCtx = turns.filter((t) => t.user);
        const noCtx = turns.filter((t) => !t.user);
        const keep = withCtx.slice(-MAX_TURNS);
        if (keep.length < MAX_TURNS && noCtx.length) {
          keep.push(...noCtx.slice(-(MAX_TURNS - keep.length)));
        }
        // 重排回时间序 (范例是连续的对话, 顺序乱了不像真对话)
        const keepSet = new Set(keep);
        turns = turns.filter((t) => keepSet.has(t));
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
        // 一组里可能有多条 (AI 连着发好几个气泡) —— 拆成多行,
        // 保留 Gemini 那种"一次回好几条"的说话样子 (那本身就是活人感的一部分),
        // 但每组最多留 MAX_AI_PER_TURN 条 (见那个常量的说明)
        let aiCount = 0;
        for (const one of String(t.ai || '').split('\n')) {
          if (aiCount >= MAX_AI_PER_TURN) break;
          const a = truncate(String(one || '').trim(), MAX_AI_LEN);
          if (!a) continue;
          aiCount++;
          total += a.length;
          lines.push('你：' + a);
        }
        if (total > MAX_TOTAL_CHARS) break;
      }
      if (!lines.length) return '';

      return '\n\n---\n\n'
        + '【这个角色该怎么说话 · 范例】\n'
        + '下面是同一个人真实说过的话。照这个语气、这个节奏、这个长度说:\n\n'
        + lines.join('\n')
        + '\n\n(这些只是【说话方式】的范例, 不是真的发生过的事。'
        + '你自己经历过什么, 只看记忆。范例里的事别当成咱们共同经历。'
        + '这些是给你学语气的, 别原样背。)';
    } catch (e) {
      console.warn('[语气范例] 生成失败:', e);
      return '';
    }
  }

  window.StyleFewShot = {
    parseFewShot,
    buildFewShotBlock,
    _internal: { truncate, parseFewShotJson }
  };
})();
