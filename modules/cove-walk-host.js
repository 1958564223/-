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

  /** 把主聊天里跟"人味"有关的东西拼起来 —— AI 说话的口吻跟外面一致 */
  async function buildCovePrompt(d) {
    var c = coveAiChat();
    var parts = [];
    var who = c && c.name ? String(c.name) : 'AI';

    // 先把身份钉死 —— 换成人设/记忆之后, 模型得知道"你现在是谁"
    parts.push('【你是谁】' + who + '。你现在正陪着用户在街上散步，回答要像你自己的说话方式。');

    var persona = c && c.settings && c.settings.aiPersona ? String(c.settings.aiPersona) : '';
    if (persona) parts.push(persona.slice(0, 1500));

    // 长期记忆 (跟影院同一套: 向量记忆优先)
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
    if (memory) parts.push('【你记得的事】\n' + memory.slice(0, 1200));

    // 外面聊天框的历史 —— 跟影院同一套过滤
    // ⚠️ 别只取最后 6 条: 用户原话「要有那种我是和主聊天框里的角色一起出去旅游的感觉,
    //   他的人设记忆性格都必须完整, 和主聊天的时候一样」。
    //   message-store 本来就能给到 maxMemory(默认 30) 条, 之前这里自己 slice(-6) 砍掉了。
    try {
      var CC2 = global.CinemaChat;
      if (CC2 && typeof CC2.buildHistoryMessages === 'function') {
        var h = await CC2.buildHistoryMessages(c);
        var tail = (h || []).slice(-24).filter(function (m) { return String(m.content || '').trim(); });
        if (tail.length) {
          parts.push('【你们在聊天框里聊过的】\n' + tail.map(function (m) {
            return (m.role === 'assistant' ? '你: ' : '用户: ') + String(m.content || '').slice(0, 160);
          }).join('\n'));
        }
      }
    } catch (e) { /* noop */ }

    parts.push(String((d && d.prompt) || ''));
    return parts.join('\n\n');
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
      var prompt = await buildCovePrompt(d);
      var res = await global.describeImageWithVisionApi(d.dataUrl, prompt);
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
    frame.src = 'cove-sandbox/index.html?v=0.1.0';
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
