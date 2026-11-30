// ============================================================
// 情侣空间内容注入 (聊天侧)
// ============================================================
// 【为什么需要这个文件】
//   2026-11-30 用户反馈: 「角色聊天设置里明明有情侣空间内容注入, 结果 AI 完全不知道
//   自己在情侣空间里写了啥」。
//   查下来是三个原因叠在一起:
//   ① ai-response.js 里写死了只注入【日记】和【相册】两项 —— 留言板/心情/时光轴/信件/
//      清单/情侣树/定位/睡眠/记账/纪念日 这些功能, 内容从来没进过聊天提示词。
//   ② 「推进」路径(ai-response.js 的 propel 分支)和影院路径的 contextMap 里
//      coupleSpaceContext 直接写死成 ''。
//   ③ 用户如果用了【自定义提示词】, 而自定义提示词里没有 {{coupleSpaceContext}} 这个占位符
//      (默认提示词里有, 自定义的一般没有), replaceTemplateVars 替换不到 → 整段内容凭空消失。
//
// 【这个模块做什么】
//   按【这个角色真正开通了哪些情侣空间功能】, 把这些功能里已有的内容
//   (你自己写的 + 对方写的 + 对方的评论) 整理成一段文字, 交给聊天提示词。
//   「开通」的判定 = 面板里勾选了 OR 旧设置里开了定时/AI自主 OR 该功能里已经有内容
//   (已经有内容 = 你写过, 那就必须让你知道)。
//
// 【用法】
//   const ctx = window.CoupleSpaceContext.build(chat, { myNickname: '小明' });
//   if (ctx) systemPrompt += ctx;   // 或者塞进 {{coupleSpaceContext}}
// ============================================================

(function () {
  /** 全部情侣空间功能 → localStorage 键前缀 */
  const FEATURES = [
    { key: 'diary',       label: '日记',   store: 'coupleDiaries_',    settings: 'coupleDiarySettings_' },
    { key: 'album',       label: '相册',   store: 'coupleAlbum_',      settings: 'coupleAlbumSettings_' },
    { key: 'message',     label: '留言板', store: 'coupleMessages_',   settings: 'coupleMessageSettings_' },
    { key: 'mood',        label: '心情',   store: 'coupleMoods_',      settings: 'coupleMoodSettings_' },
    { key: 'timeline',    label: '时光轴', store: 'coupleTimeline_',   settings: 'coupleTimelineSettings_' },
    { key: 'letter',      label: '信件',   store: 'coupleLetters_',    settings: 'coupleLetterSettings_' },
    { key: 'checklist',   label: '清单',   store: 'coupleChecklist_',  settings: 'coupleChecklistSettings_' },
    { key: 'location',    label: '定位',   store: 'coupleLocations_',  settings: 'coupleLocSettings_' },
    { key: 'finance',     label: '记账',   store: 'coupleFinance_',    settings: 'coupleFinanceSettings_' },
    { key: 'sleep',       label: '睡眠',   store: 'coupleSleep_',      settings: 'coupleSleepSettings_' },
    { key: 'garden',      label: '情侣树', store: 'coupleGarden_',     settings: 'coupleGardenSettings_' },
    { key: 'anniversary', label: '纪念日', store: 'coupleAnniv_',      settings: 'coupleAnnivSettings_' }
  ];

  /** 面板里的 key 名和上面不完全一致的两个 */
  const PANEL_KEY_ALIAS = {
    checklist: 'checklist',
    message: 'message',
    letter: 'letter',
    location: 'location',
    finance: 'finance',
    sleep: 'sleep',
    garden: 'garden'
  };

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null || raw === undefined) return fallback;
      const parsed = JSON.parse(raw);
      return parsed === null || parsed === undefined ? fallback : parsed;
    } catch (e) {
      return fallback;
    }
  }

  function dateStr(ts) {
    try { return new Date(ts).toLocaleDateString('zh-CN'); } catch (e) { return ''; }
  }

  function clip(text, max) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  /** 取某条记录的评论文本 */
  function commentsOf(item, charName, myNickname) {
    const list = (item && item.comments) || [];
    if (!Array.isArray(list) || list.length === 0) return '';
    const lines = list.map(c => {
      const who = (c.author === 'char' || c.author === 'ai') ? charName : myNickname;
      return `  评语(${who}): ${clip(c.content, 60)}`;
    });
    return '\n' + lines.join('\n');
  }

  /** 作者显示名 */
  function authorOf(item, charName, myNickname) {
    return (item && item.author === 'char') ? charName : myNickname;
  }

  /**
   * 每个功能的格式化器
   * 返回 { text, count } —— text 为空表示没有内容
   */
  const FORMATTERS = {
    diary(items, ctx) {
      const mine = items.filter(d => d.author === 'char').slice(-3);
      const theirs = items.filter(d => d.author !== 'char').slice(-3);
      let t = `你和${ctx.myNickname}有一个共享日记本，你们都能写日记，也能给对方的日记写评语。\n`;
      if (mine.length) {
        t += `\n### 你写的日记（最近${mine.length}篇）\n`;
        mine.forEach(d => {
          const mood = d.mood ? `（心情: ${d.mood}）` : '';
          t += `- [${dateStr(d.timestamp)}]《${d.title || '无题'}》${mood}: ${clip(d.content, 100)}${commentsOf(d, ctx.charName, ctx.myNickname)}\n`;
        });
      }
      if (theirs.length) {
        t += `\n### ${ctx.myNickname}写的日记（最近${theirs.length}篇）\n`;
        theirs.forEach(d => {
          const mood = d.mood ? `（心情: ${d.mood}）` : '';
          t += `- [${dateStr(d.timestamp)}]《${d.title || '无题'}》${mood}: ${clip(d.content, 100)}${commentsOf(d, ctx.charName, ctx.myNickname)}\n`;
        });
      }
      return { text: t, count: mine.length + theirs.length };
    },

    album(items, ctx) {
      const mine = items.filter(p => p.author === 'char').slice(-3);
      const theirs = items.filter(p => p.author !== 'char').slice(-3);
      let t = `你和${ctx.myNickname}有一个共享相册，你们都能发照片配文，也能给对方的照片写评论。\n`;
      const line = (p) => {
        const type = p.type === 'local' ? '📷照片' : (p.imageData ? '🎨图片' : '📝文字');
        const tags = (p.tags && p.tags.length) ? ' #' + p.tags.join(' #') : '';
        return `- [${dateStr(p.timestamp)}] ${type}: "${clip(p.description || '(无描述)', 80)}${tags}"${commentsOf(p, ctx.charName, ctx.myNickname)}\n`;
      };
      if (mine.length) {
        t += `\n### 你发的照片（最近${mine.length}张）\n`;
        mine.forEach(p => { t += line(p); });
      }
      if (theirs.length) {
        t += `\n### ${ctx.myNickname}发的照片（最近${theirs.length}张）\n`;
        theirs.forEach(p => { t += line(p); });
      }
      return { text: t, count: mine.length + theirs.length };
    },

    message(items, ctx) {
      const mine = items.filter(m => m.author === 'char').slice(-3);
      const theirs = items.filter(m => m.author !== 'char').slice(-3);
      let t = `你们的情侣空间有一个留言板，可以互相留言、点赞、评论。\n`;
      const line = (m) => `- [${dateStr(m.createdAt || m.timestamp)}] "${clip(m.content, 100)}"（${authorOf(m, ctx.charName, ctx.myNickname)}）${commentsOf(m, ctx.charName, ctx.myNickname)}\n`;
      if (mine.length) {
        t += `\n### 你写的留言（最近${mine.length}条）\n`;
        mine.forEach(m => { t += line(m); });
      }
      if (theirs.length) {
        t += `\n### ${ctx.myNickname}写的留言（最近${theirs.length}条）\n`;
        theirs.forEach(m => { t += line(m); });
      }
      return { text: t, count: mine.length + theirs.length };
    },

    mood(items, ctx) {
      const mine = items.filter(m => m.author === 'char').slice(-3);
      const theirs = items.filter(m => m.author !== 'char').slice(-3);
      let t = `你们会互相记录心情。\n`;
      const line = (m) => `- [${dateStr(m.createdAt || m.timestamp)}] ${m.moodType || '心情'}: "${clip(m.content, 80)}"${commentsOf(m, ctx.charName, ctx.myNickname)}\n`;
      if (mine.length) {
        t += `\n### 你最近的心情（最近${mine.length}条）\n`;
        mine.forEach(m => { t += line(m); });
      }
      if (theirs.length) {
        t += `\n### ${ctx.myNickname}最近的心情（最近${theirs.length}条）\n`;
        theirs.forEach(m => { t += line(m); });
      }
      return { text: t, count: mine.length + theirs.length };
    },

    timeline(items, ctx) {
      const mine = items.filter(i => i.author === 'char').slice(-3);
      const theirs = items.filter(i => i.author !== 'char').slice(-3);
      let t = `你们的时光轴记录着一起经历过的事。\n`;
      const line = (i) => `- [${dateStr(i.createdAt || i.timestamp)}][${i.category || 'moment'}] "${clip(i.title, 40)}": ${clip(i.content, 100)}${commentsOf(i, ctx.charName, ctx.myNickname)}\n`;
      if (mine.length) {
        t += `\n### 你记录的时光（最近${mine.length}条）\n`;
        mine.forEach(i => { t += line(i); });
      }
      if (theirs.length) {
        t += `\n### ${ctx.myNickname}记录的时光（最近${theirs.length}条）\n`;
        theirs.forEach(i => { t += line(i); });
      }
      return { text: t, count: mine.length + theirs.length };
    },

    letter(items, ctx) {
      const mine = items.filter(l => l.author === 'char').slice(-2);
      const theirs = items.filter(l => l.author !== 'char').slice(-2);
      let t = `你们会互相写信（未来信/情书），信写好了可以给对方看。\n`;
      const line = (l) => `- [${dateStr(l.createdAt || l.timestamp)}] 《${clip(l.title, 40)}》: ${clip(l.content, 120)}${commentsOf(l, ctx.charName, ctx.myNickname)}\n`;
      if (mine.length) {
        t += `\n### 你写的信（最近${mine.length}封）\n`;
        mine.forEach(l => { t += line(l); });
      }
      if (theirs.length) {
        t += `\n### ${ctx.myNickname}写的信（最近${theirs.length}封）\n`;
        theirs.forEach(l => { t += line(l); });
      }
      return { text: t, count: mine.length + theirs.length };
    },

    checklist(items, ctx) {
      const pending = items.filter(i => !i.done).slice(-5);
      const done = items.filter(i => i.done).slice(-3);
      let t = `你们有一份一起完成的心愿清单。\n`;
      if (pending.length) {
        t += `\n### 待完成（${pending.length}项）\n`;
        pending.forEach(i => {
          t += `- "${clip(i.title, 50)}"（${i.category || ''}，${authorOf(i, ctx.charName, ctx.myNickname)}创建）${commentsOf(i, ctx.charName, ctx.myNickname)}\n`;
        });
      }
      if (done.length) {
        t += `\n### 最近完成\n`;
        done.forEach(i => {
          t += `- "${clip(i.title, 50)}"（完成于${dateStr(i.doneAt || i.timestamp)}）\n`;
        });
      }
      return { text: t, count: pending.length + done.length };
    },

    location(items, ctx) {
      const mine = items.filter(i => i.author === 'char').slice(-3);
      const theirs = items.filter(i => i.author !== 'char').slice(-3);
      let t = `你们会分享去过/想去的地点。\n`;
      const line = (i) => `- [${dateStr(i.createdAt || i.timestamp)}] ${clip(i.name || i.placeName || i.title, 40)}${i.address ? '（' + clip(i.address, 40) + '）' : ''}${i.note ? ': ' + clip(i.note, 60) : ''}${commentsOf(i, ctx.charName, ctx.myNickname)}\n`;
      if (mine.length) {
        t += `\n### 你分享的地点（最近${mine.length}个）\n`;
        mine.forEach(i => { t += line(i); });
      }
      if (theirs.length) {
        t += `\n### ${ctx.myNickname}分享的地点（最近${theirs.length}个）\n`;
        theirs.forEach(i => { t += line(i); });
      }
      return { text: t, count: mine.length + theirs.length };
    },

    finance(items, ctx) {
      const recent = items.slice(-5);
      if (!recent.length) return { text: '', count: 0 };
      let t = `你们会一起记账。\n\n### 最近的账目（${recent.length}笔）\n`;
      recent.forEach(i => {
        const amount = Number(i.price || i.amount || 0);
        t += `- ${clip(i.itemName || i.name || i.title || '一笔支出', 40)} ¥${amount}${i.category ? '（' + i.category + '）' : ''}${i.note ? ': ' + clip(i.note, 50) : ''}（${authorOf(i, ctx.charName, ctx.myNickname)}记）\n`;
      });
      return { text: t, count: recent.length };
    },

    sleep(items, ctx) {
      const mine = items.filter(i => i.author === 'char').slice(-2);
      const theirs = items.filter(i => i.author !== 'char').slice(-2);
      let t = `你们会记录彼此的睡眠。\n`;
      const line = (i) => {
        const mood = i.mood ? `心情${i.mood}` : '';
        const note = i.wakeNote ? `醒后: ${clip(i.wakeNote, 60)}` : '';
        const evs = Array.isArray(i.events) && i.events.length
          ? ` 梦/事件: ${i.events.slice(-2).map(e => clip(e.content, 40)).join(' / ')}` : '';
        return `- [${dateStr(i.createdAt || i.timestamp || i.sleepAt)}] ${i.status === 'sleeping' ? '在睡' : '已醒'} ${mood}${note ? ' ' + note : ''}${evs}\n`;
      };
      if (mine.length) {
        t += `\n### 你记录的睡眠（最近${mine.length}条）\n`;
        mine.forEach(i => { t += line(i); });
      }
      if (theirs.length) {
        t += `\n### ${ctx.myNickname}记录的睡眠（最近${theirs.length}条）\n`;
        theirs.forEach(i => { t += line(i); });
      }
      return { text: t, count: mine.length + theirs.length };
    },

    garden(data, ctx) {
      // ⚠️ 情侣树的数据不是数组, 是 { treeName, totalCoins, waterLogs: [...] } 这个对象
      const garden = (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
      const logs = Array.isArray(garden.waterLogs) ? garden.waterLogs : [];
      if (!logs.length) return { text: '', count: 0 };
      const mine = logs.filter(l => l.author === 'char').slice(-3);
      const theirs = logs.filter(l => l.author !== 'char').slice(-3);
      const totalCoins = Number(garden.totalCoins || 0);
      const stages = [
        { min: 0, name: '种子' }, { min: 1, name: '嫩芽' }, { min: 31, name: '小树苗' },
        { min: 101, name: '小树' }, { min: 301, name: '大树' }, { min: 601, name: '开花' }, { min: 1001, name: '结果' }
      ];
      let stageName = '种子';
      for (let i = stages.length - 1; i >= 0; i--) { if (totalCoins >= stages[i].min) { stageName = stages[i].name; break; } }

      let t = `你们一起养了一棵${garden.treeName || '情侣树'}，浇水会长大。\n`;
      t += `- 当前状态: ${stageName}，累计浇水 ${logs.length} 次\n`;
      const line = (l) => {
        const special = l.specialDate && l.specialDate.name ? '（' + clip(l.specialDate.name, 30) + '）' : '';
        return `- [${dateStr(l.createdAt || l.timestamp)}] ${authorOf(l, ctx.charName, ctx.myNickname)}浇了一次水：${clip(l.content, 60)}${special}${commentsOf(l, ctx.charName, ctx.myNickname)}\n`;
      };
      if (mine.length) {
        t += `\n### 你最近的浇水\n`;
        mine.forEach(l => { t += line(l); });
      }
      if (theirs.length) {
        t += `\n### ${ctx.myNickname}最近的浇水\n`;
        theirs.forEach(l => { t += line(l); });
      }
      return { text: t, count: logs.length };
    },

    anniversary(items, ctx) {
      if (!items.length) return { text: '', count: 0 };
      const today = new Date().toISOString().slice(0, 10);
      let t = `你们有一起记住的纪念日。\n\n### 纪念日（${items.length}个）\n`;
      items.slice(-6).forEach(a => {
        const isToday = String(a.date || '').slice(0, 10) === today;
        t += `- ${a.title || '纪念日'}: ${a.date || ''}${a.reason ? '（' + clip(a.reason, 50) + '）' : ''}${isToday ? ' ← 就是今天！' : ''}\n`;
      });
      return { text: t, count: items.length };
    }
  };

  /** 面板里这个功能是不是被勾选了 */
  function panelFeatEnabled(chat, key) {
    try {
      if (!window.BgActivityConfig || typeof window.BgActivityConfig.getBgActivityConfig !== 'function') return false;
      const cfg = window.BgActivityConfig.getBgActivityConfig(chat);
      const feats = (cfg && cfg.couple && cfg.couple.feats) || {};
      const k = PANEL_KEY_ALIAS[key] || key;
      return feats[k] === true;
    } catch (e) {
      return false;
    }
  }

  /** 旧的每功能设置里是否开了定时 / AI 自主 */
  function legacyFeatEnabled(charId, feat) {
    try {
      const s = readJson(feat.settings + charId, {});
      return !!(s && (s.autoEnabled || s.aiDecide));
    } catch (e) {
      return false;
    }
  }

  /** 这个角色有没有开通情侣空间 */
  function hasCoupleSpace(chatId) {
    try {
      if (typeof getCoupleSpaces === 'function') {
        const spaces = getCoupleSpaces() || [];
        return !!spaces.find(s => s.charId === chatId);
      }
    } catch (e) { /* ignore */ }
    try {
      const spaces = readJson('coupleSpaces', []) || [];
      return !!spaces.find(s => s.charId === chatId);
    } catch (e) {
      return false;
    }
  }

  /**
   * 构建情侣空间内容上下文
   * @param {object} chat       角色 chat 对象
   * @param {object} options    { myNickname }
   * @returns {string}          可直接拼进系统提示词的内容（空串 = 没有要注入的）
   */
  function build(chat, options) {
    const opts = options || {};
    if (!chat) return '';

    // 用户明确关掉「情侣空间内容注入」→ 尊重, 不注入
    if (chat.settings && chat.settings.enableCoupleSpaceContent === false) return '';

    const charId = chat.id;
    if (!charId) return '';
    if (!hasCoupleSpace(charId)) return '';

    const myNickname = opts.myNickname
      || (chat.settings && chat.settings.myNickname)
      || (window.state && window.state.qzoneSettings && window.state.qzoneSettings.nickname)
      || '对方';
    const charName = chat.name || chat.originalName || 'TA';

    const ctx = { myNickname, charName };
    const blocks = [];

    for (const feat of FEATURES) {
      const raw = readJson(feat.store + charId, feat.key === 'garden' ? {} : []);
      const items = Array.isArray(raw) ? raw : [];

      const hasContent = feat.key === 'garden'
        ? !!(raw && (raw.waterLogs || []).length)
        : items.length > 0;

      // 「开通」的判定: 面板勾选 OR 旧设置开了 OR 已经有内容
      const enabled = panelFeatEnabled(chat, feat.key)
        || legacyFeatEnabled(charId, feat)
        || hasContent;
      if (!enabled) continue;

      const fmt = FORMATTERS[feat.key];
      if (!fmt) continue;

      let out;
      try {
        // 情侣树的数据是对象不是数组, 别的都是数组
        const payload = (feat.key === 'garden') ? raw : items;
        out = fmt(payload, ctx);
      } catch (e) { continue; }
      if (!out || !out.count) continue;

      blocks.push(`## 情侣空间 - ${feat.label}\n${out.text.trim()}\n`);
    }

    if (!blocks.length) return '';

    return '\n# 【你们的情侣空间】\n'
      + '下面是你和' + myNickname + '在情侣空间里留下的真实记录。\n'
      + '这些是你自己写下的, 不要假装不知道 —— 聊天时可以自然地提起, 但也别句句都提。\n'
      + blocks.join('\n');
  }

  window.CoupleSpaceContext = {
    build,
    FEATURES,
    /** 给外部用: 这个角色开通了哪些功能 */
    enabledFeatures(chat) {
      if (!chat) return [];
      const charId = chat.id;
      const out = [];
      for (const feat of FEATURES) {
        const raw = readJson(feat.store + charId, feat.key === 'garden' ? {} : []);
        const items = Array.isArray(raw) ? raw : [];
        const hasContent = feat.key === 'garden'
          ? !!(raw && (raw.waterLogs || []).length)
          : items.length > 0;
        if (panelFeatEnabled(chat, feat.key) || legacyFeatEnabled(charId, feat) || hasContent) {
          out.push(feat.key);
        }
      }
      return out;
    }
  };
})();
