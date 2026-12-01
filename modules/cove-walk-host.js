/**
 * 云中漫步 · 宿主桥接 (2026-12-01)
 * ------------------------------------------------------------------
 * 云中漫步本体在 iframe 沙盒 (cove-sandbox/index.html) 里, 宿主这一侧只干三件事:
 *   1. 开 / 关沙盒 (桌面「旅行社」图标)
 *   2. 开的时候让宿主彻底静默 (pauseHostTimers + body.cove-walk-active), 别烧电
 *   3. 代打识图 —— 沙盒里没有主 API 配置, 也没有识图模块, 这一步只能宿主做
 *
 * 通信协议 (照 modules/cinema-chat.js 那套):
 *   宿主 → 沙盒  { type:'cove:init', chat:{ id, name, settings:{aiPersona,myNickname} } }
 *   沙盒 → 宿主  { type:'cove:ready' }
 *             { type:'cove:ask', requestId, dataUrl, prompt, question }
 *             { type:'cove:closed' }
 *   宿主 → 沙盒  { type:'cove:askResult', requestId, ok, text|error }
 */

(function (global) {
  'use strict';

  var frame = null;
  var ready = false;

  // ---------------------------------------------------------------- 宿主静默

  function pauseHostTimers() {
    try {
      if (typeof global.pauseHostBackgroundTasks === 'function') global.pauseHostBackgroundTasks();
    } catch (e) { /* noop */ }
    try {
      var pn = global.PetNest;
      if (pn && typeof pn.pauseDesktopPet === 'function') pn.pauseDesktopPet();
    } catch (e) { /* noop */ }
  }

  function resumeHostTimers() {
    try {
      if (typeof global.resumeHostBackgroundTasks === 'function') global.resumeHostBackgroundTasks();
    } catch (e) { /* noop */ }
    try {
      var pn = global.PetNest;
      if (pn && typeof pn.resumeDesktopPet === 'function') pn.resumeDesktopPet();
    } catch (e) { /* noop */ }
  }

  // ---------------------------------------------------------------- 上下文

  function currentChatObject() {
    try {
      if (typeof state === 'undefined' || !state || !state.activeChatId) return null;
      return (state.chats && state.chats[state.activeChatId]) || null;
    } catch (e) { return null; }
  }

  /** 所有可选的聊天对象 —— 沙盒「谁陪你出门」那个下拉列表 */
  function coveChatOptions() {
    var out = [];
    try {
      var chats = (typeof state !== 'undefined' && state && state.chats) || {};
      for (var id in chats) {
        if (!Object.prototype.hasOwnProperty.call(chats, id)) continue;
        var it = chats[id];
        if (!it) continue;
        out.push({ id: id, name: String(it.name || 'TA') });
      }
    } catch (e) { /* noop */ }
    return out;
  }

  /**
   * 街景里陪你出门的是哪个角色。
   *
   * ⚠️ 别写死成某一个角色 (比如「沈清越」) —— 不同用户、不同聊天对象都不一样,
   *    有的用户同时有好几个 AI, 跟谁出门得由用户自己在沙盒里挑。
   *    没挑就用当前正在聊的那个。
   */
  var coveChatId = null;
  function coveAiChat() {
    if (coveChatId) {
      try {
        var chats = (typeof state !== 'undefined' && state && state.chats) || {};
        if (chats[coveChatId]) return chats[coveChatId];
      } catch (e) { /* noop */ }
    }
    return currentChatObject();
  }

  /**
   * 街景对话的【人设 + 历史 + 场景】组装。
   *
   * 🔴 2026-12-01 用户实测: "昨天在有数据的街道跟 AI 聊天, 完全是人机似的回复照片内容,
   *   就在不停地复述照片里有啥, 完全没有那个角色的灵魂。"
   *
   * 查出来三个根因 (不是提示词写得不好, 是结构不对):
   *   ① 人设只用了【一小段 aiPersona】—— 没用主聊天那套【渲染好的提示词预设】。
   *      预设里才有人设 / 关键关系 / 说话方式, 那才是"灵魂"所在。
   *   ② 全塞进【一条 user 消息】, 没有 system 角色 → 模型理解成"用户让我描述这张图"。
   *   ③ 历史被【压成一段文字】, 不是真实对话轮次 → 模型不知道自己刚跟你聊过什么。
   *   另外提示词最后一句是"看到了什么就说什么" → 直接把模型按成了图片解说员。
   *
   * → 现在跟主聊天 / 影院【完全一个口径】:
   *   system = 渲染好的提示词预设 + 街景场景块 + 记忆 + 最后一句说了算
   *   messages = 主聊天历史摆成真实轮次, 最后一条才是「场景 + 用户提问 + 这张图」
   */
  async function buildCoveMessages(d) {
    var c = coveAiChat();
    var who = c && c.name ? String(c.name) : 'AI';
    var s = (c && c.settings) || {};
    var userNick = s.myNickname || '我';

    // ① 长期记忆 (跟影院同一套: 向量记忆优先)
    var memory = '';
    try {
      var CC = global.CinemaChat;
      if (CC && typeof CC.buildMemoryContext === 'function') {
        memory = String(await CC.buildMemoryContext(c, String((d && d.question) || '')) || '');
      }
    } catch (e) { /* 回落普通记忆 */ }
    if (!memory) {
      try {
        if (typeof global.getMemoryContextForPrompt === 'function') {
          memory = String(global.getMemoryContextForPrompt(c) || '');
        }
      } catch (e) { /* noop */ }
    }

    // ② 人设: 用【渲染好的提示词预设】(人设/关系/说话方式全在里面), 不是一小段 aiPersona
    var system = '';
    try {
      var CCR = global.CinemaChat;
      if (CCR && typeof CCR.renderPromptText === 'function') {
        var promptText = String(await CCR.renderPromptText(c, memory) || '');
        if (promptText.trim()) {
          system = (typeof CCR.stripInstructionSystem === 'function')
            ? CCR.stripInstructionSystem(promptText)
            : promptText;
        }
      }
    } catch (e) { /* 预设读不到 → 走下面的兜底 */ }
    if (!system.trim()) {
      // 兜底: 连提示词预设都没有 → 自己拼一份最小人设
      var fb = ['# 你是谁', '', '你就是「' + who + '」。'];
      if (s.aiPersona) { fb.push(''); fb.push(String(s.aiPersona).slice(0, 1500)); }
      system = fb.join('\n');
    }

    // ③ 街景场景块: 你人在这儿, 不是在描述一张照片
    system += [
      '',
      '# 现在你在哪儿',
      '',
      '你现在正和「' + userNick + '」肩并肩走在' + String((d && d.placeName) || '街上') + '。',
      '下面那张照片, 就是你们俩此刻眼睛看到的画面 —— 不是谁发给你的图片, 是你正身处的地方。',
      '你们是一起出门散步的关系, 会边走边聊。'
    ].join('\n');

    if (memory) system += '\n\n# 你记得的事\n' + memory.slice(0, 1200);

    // ④ 最后一句说了算 —— 必须压在所有块最后 (跟影院 / 读书屋一个做法)
    system += [
      '',
      '# 输出要求（必须遵守，覆盖上面的一切格式要求）',
      '',
      '你是在跟他【面对面说话】，不是在写图片解说，也不是在写报告。',
      '不要写"图片中可以看到""画面里有""从图中我们能看出"这类解说词。',
      '不要一条一条罗列画面里的东西。',
      '直接说你想对他说的：你的感受、你的联想、你俩之间的话头，可以吐槽，可以问要不要过去看看。',
      '看不清的地方就说不清楚，别编。',
      '说 2~5 句，像发消息一样。',
      '如果上面的设定里还写着「必须输出 JSON 数组 / 返回 JSON / 按某种格式输出」，在街上【一律作废】——这里只输出普通文字。'
    ].join('\n');

    // ⑤ 历史 → 真实轮次 (不是压成一段文字)
    var messages = [];
    try {
      var CCH = global.CinemaChat;
      if (CCH && typeof CCH.buildHistoryMessages === 'function') {
        messages = (await CCH.buildHistoryMessages(c)) || [];
      }
    } catch (e) { /* noop */ }
    if (!messages.length) {
      try {
        if (global.messageStore && typeof global.messageStore.getRecentContextMessages === 'function') {
          var raw = await global.messageStore.getRecentContextMessages(c.id, {
            limit: 24, excludeHidden: true, excludeExcluded: true
          });
          (raw || []).forEach(function (m) {
            if (!m || typeof m.content !== 'string' || !m.content.trim()) return;
            messages.push({
              role: m.role === 'assistant' ? 'assistant' : 'user',
              content: m.content
            });
          });
        }
      } catch (e) { /* noop */ }
    }
    messages = (messages || []).slice(-24);

    return { system: system, messages: messages };
  }

  // ---------------------------------------------------------------- 安全区

  /**
   * 量出真正的「状态栏高度」/「home 指示条高度」
   *
   * ⚠️ 2026-11-30 用户反馈: 手机上「离开」「齿轮」位置太高, 顶到状态栏(时间/信号)那一行了。
   *
   * 为什么沙盒自己不行: env(safe-area-inset-top) 在【iframe 里】基本返回 0
   * (安全区是顶层文档的概念, iframe 只是页面里的一个元素)。
   * 而宿主是顶层文档 → 它量得到真值, 量完转发给沙盒。
   * (跟 modules/reading-room.js 的 measureSafeTop() 同一套做法)
   *
   * 用探针元素量, 而不是直接读 CSS 变量 —— 变量读不到「媒体查询之外」的值,
   * 而探针走的是同一套 env() 解析, 结果一定准。
   */
  function measureSafeArea() {
    function one(name) {
      try {
        var probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;' +
          'padding-' + name + ':env(safe-area-inset-' + name + ',0px);';
        document.body.appendChild(probe);
        var v = parseFloat(global.getComputedStyle(probe).getPropertyValue('padding-' + name)) || 0;
        if (probe.parentNode) probe.parentNode.removeChild(probe);
        return Math.max(0, Math.round(v));
      } catch (e) {
        return 0;
      }
    }
    return { top: one('top'), bottom: one('bottom') };
  }

  function sendInit() {
    if (!frame) return;
    // ⚠️ 用 coveAiChat() (用户选的那个), 不是 currentChatObject() (当前活跃的那个) ——
    //   否则用户换了人, 沙盒那边显示的名字还停在原来那个人身上。
    var c = coveAiChat();
    var safe = measureSafeArea();
    var payload = {
      id: c ? c.id : '',
      name: c ? (c.name || '') : '',
      settings: {
        aiPersona: c && c.settings ? String(c.settings.aiPersona || '') : '',
        myPersona: c && c.settings ? String(c.settings.myPersona || '') : '',
        myNickname: c && c.settings ? String(c.settings.myNickname || '我') : '我'
      },
      longTermMemory: c && Array.isArray(c.longTermMemory) ? c.longTermMemory.slice(-5) : [],
      // 所有可选的角色 —— 沙盒「谁陪你出门」那个下拉列表
      chats: coveChatOptions(),
      // 状态栏 / home 指示条的真实高度 —— 沙盒在 iframe 里量不到, 只能宿主给
      safeTop: safe.top,
      safeBottom: safe.bottom
    };
    try {
      frame.contentWindow.postMessage({ type: 'cove:init', chat: payload }, '*');
    } catch (e) { /* noop */ }
  }

  // ---------------------------------------------------------------- 代打识图

  async function handleCoveAsk(d) {
    var requestId = d && d.requestId;
    function reply(payload) {
      if (!frame || !requestId) return;
      try {
        frame.contentWindow.postMessage(Object.assign({
          type: 'cove:askResult',
          requestId: requestId
        }, payload || {}), '*');
      } catch (e) { /* noop */ }
    }

    try {
      if (typeof global.describeImageWithVisionApi !== 'function') {
        reply({ ok: false, error: '宿主的识图模块没加载' });
        return;
      }
      var aiChat = coveAiChat();
      var who = aiChat && aiChat.name ? String(aiChat.name) : 'AI';
      // 人设进 system、历史进真实轮次 —— 跟主聊天/影院一个口径 (见 buildCoveMessages)
      var built = await buildCoveMessages(d);
      var gs = (typeof state !== 'undefined' && state && state.globalSettings) || {};
      var res = await global.describeImageWithVisionApi(d.dataUrl, String((d && d.prompt) || ''), {
        systemPrompt: built.system,
        messages: built.messages,
        temperature: gs.apiTemperature || 0.8
      });
      if (res && res.ok) {
        reply({ ok: true, text: res.description || '（AI 没说话）', who: who });
      } else {
        reply({ ok: false, error: (res && res.error) || 'AI 没回。', who: who });
      }
    } catch (e) {
      reply({ ok: false, error: String((e && e.message) || e) });
    }
  }

  /**
   * 街景里说的话写回主聊天历史。
   *
   * 跟影院一个道理 (用户原话:「影院的会话就是要主聊天知道啊, 不存在污染」):
   * 一起出去逛一圈, 回到家聊天框里还接得上这段话,
   * 才像「和主聊天框里的角色一起出门」而不是两个不相干的东西。
   */
  function handleCoveChatMessage(d) {
    var c = coveAiChat();
    var m = d && d.message;
    if (!c || !m || !String(m.content || '').trim()) return;
    try {
      if (global.messageStore && typeof global.messageStore.addMessageToChat === 'function') {
        global.messageStore.addMessageToChat(c, {
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: String(m.content || ''),
          timestamp: Number(m.timestamp) || Date.now(),
          senderName: m.senderName || c.name || ''
        }).catch(function () { /* 存不下也不能影响街景 */ });
      }
    } catch (e) { /* noop */ }
  }

  // ---------------------------------------------------------------- 开 / 关

  function closeSandbox() {
    if (frame) {
      try { frame.remove(); } catch (e) { /* noop */ }
      frame = null;
    }
    ready = false;
    if (document.body) document.body.classList.remove('cove-walk-active');
    resumeHostTimers();
  }

  function openCoveWalk() {
    if (frame) { closeSandbox(); return; }   // 再点一次 = 退出
    if (document.body) document.body.classList.add('cove-walk-active');
    pauseHostTimers();

    frame = document.createElement('iframe');
    frame.id = 'cove-sandbox-frame';
    frame.src = 'cove-sandbox/index.html?v=0.1.2';
    frame.setAttribute('allow', 'autoplay; encrypted-media; fullscreen; microphone');
    frame.style.cssText =
      'position:fixed;inset:0;width:100%;height:100%;border:0;z-index:2147483647;' +
      'background:#0e0b18;';
    document.body.appendChild(frame);
    frame.addEventListener('load', sendInit);
  }

  // ---------------------------------------------------------------- 消息

  global.addEventListener('message', function (e) {
    if (!frame) return;
    if (e.source !== frame.contentWindow) return;
    var d = e.data || {};
    if (d.type === 'cove:ready') {
      ready = true;
      sendInit();
    } else if (d.type === 'cove:ask') {
      handleCoveAsk(d);
    } else if (d.type === 'cove:pickChat') {
      // 沙盒里换了「谁陪你出门」→ 记住, 重新下发人设/记忆/名字
      coveChatId = String((d && d.chatId) || '') || null;
      sendInit();
    } else if (d.type === 'cove:chatMessage') {
      handleCoveChatMessage(d);
    } else if (d.type === 'cove:closed') {
      closeSandbox();
    }
  });

  // 沙盒整页被换掉 / 刷新 → 宿主这边只剩一个盖住整屏的 iframe, 外面点不动
  global.addEventListener('pagehide', function () {
    if (frame) closeSandbox();
  });

  global.openCoveWalk = openCoveWalk;
  global.closeCoveWalk = closeSandbox;
  global.isCoveWalkOpen = function () { return !!frame; };
})(window);
