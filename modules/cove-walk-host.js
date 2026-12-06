/**
 * 云中漫步 · 宿主桥接 (2026-12-01)
 * ------------------------------------------------------------------
 * 云中漫步本体在 iframe 沙盒 (cove-sandbox/index.html) 里, 宿主这一侧只干三件事:
 *   1. 开 / 关沙盒 (桌面「旅行社」图标)
 *   2. 开的时候让宿主彻底静默 (pauseHostTimers + body.cove-walk-active), 别烧电
 *   3. 代打主 API —— 沙盒里没有主 API 配置, 这一步只能宿主做
 *      (2026-12-02: 走【主 API】, 不再走「识图 API 设置」那一栏 —— 用户原话:
 *       "应该用主API, 并不是只有识图API才能识图, 现在大部分模型都是多模态")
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

  /**
   * 【兜底】当前没有活跃聊天时, 从所有聊天里挑一个出来接着用。
   *
   * 🔴 2026-12-04 用户实测报的: 在景点单图页里跟 AI 聊天, 它【完全不认识用户】,
   *   回答前缀还是「AI」—— 显得很生分。
   * 查出来根因: coveAiChat() 拿不到角色对象 → 人设 / 长期记忆 / 正常上文全成空
   *   (buildCoveMessages 全靠这个对象), 前缀只剩 fallback 的 'AI'。
   *   拿不到有两种情况:
   *     ① 用户在沙盒里没选过「跟谁出门」→ coveChatId 是空的;
   *     ② 用户没在 330 主界面打开过任何聊天 → state.activeChatId 是空的。
   *   → 兜底挑【跟用户聊过的那个】, 这样人设/记忆/上文才接得上。
   *
   * ⚠️ 怎么判断「聊过的那个」(2026-12-05 改, 用户又反馈了一遍「AI 连我是谁都不清楚」):
   *   不能只看 chat.history.length —— 消息本体存在 Dexie 的 messages 表里
   *   (见 message-store.js), 内存里的 chat.history 常常是空的, 拿它排序会挑错人。
   *   可靠信号是 chat.lastMessageTimestamp (message-store 每次存消息都会更新它),
   *   它就是「这个角色最后一次被聊是什么时候」。所以:
   *     ① 最近聊过的 (lastMessageTimestamp 最大) —— 首选;
   *     ② 都没聊过 → 退到 history 长的;
   *     ③ 还都没有 → 退到 state.chats 里的第一个 (用户自己可以用「跟谁出门」下拉改)。
   */
  function fallbackChat() {
    try {
      var chats = (typeof state !== 'undefined' && state && state.chats) || {};
      var best = null;
      var bestAt = -1;
      var bestLen = -1;
      for (var id in chats) {
        if (!Object.prototype.hasOwnProperty.call(chats, id)) continue;
        var it = chats[id];
        if (!it || !it.name) continue;
        var at = Number(it.lastMessageTimestamp) || 0;
        var len = Array.isArray(it.history) ? it.history.length : 0;
        // 先比「最近聊过的时间」, 一样再比历史条数, 再一样就不换 (保住 state.chats 的顺序)
        if (at > bestAt || (at === bestAt && len > bestLen)) {
          bestAt = at; bestLen = len; best = it;
        }
      }
      return best;
    } catch (e) { return null; }
  }

  function coveAiChat() {
    if (coveChatId) {
      try {
        var chats = (typeof state !== 'undefined' && state && state.chats) || {};
        if (chats[coveChatId]) return chats[coveChatId];
      } catch (e) { /* noop */ }
    }
    var cur = currentChatObject();
    if (cur) return cur;
    return fallbackChat();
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
    // 用户叫什么 —— 没有昵称就退到个人资料的昵称, 再没有才是「我」
    // ⚠️ 用户 2026-12-05 实测报的: 「AI 连我是谁都不清楚」。
    //   这个名字进了 system (「你正和「XX」肩并肩走」) 和人设预设的 {{myNickname}} ——
    //   拿不到角色对象时这里是「我」, 模型就真的不知道对面是谁。
    var userNick = s.myNickname
      || ((typeof state !== 'undefined' && state && state.qzoneSettings && state.qzoneSettings.nickname) || '')
      || '我';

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

    if (memory) {
      // ⚠️ 长期记忆放【system 最前面】, 跟主聊天一个口径 (ai-response.js:4667-4672)。
      //   主聊天那边有明确注释: 塞在「## 3. 你的长期记忆」下面会被两个"长期记忆"标题夹住,
      //   LLM 注意力掉到中后段就当没看见 —— 独立一级标题放最前面才「必读」。
      system = '# ⚠️ 你的近期真实记忆 (最高优先级,必须视为亲身经历)\n'
        + String(memory).slice(0, 1200) + '\n\n---\n\n' + system;
    }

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

    // ⑤ 说话方式的三块规训 (2026-12-06)
    //
    // 【为什么这里原来一句都没有】
    //   用户实测: "在旅行社沙盒里, 那货说话又开始难听起来, 乌鸦嘴"
    //   主聊天 (ai-response.js) 在提示词末尾手动拼了 语气范例 + 口头禅监测 + Part 6 兜底,
    //   而这条链路只拿了 renderPromptText() 的模板本体 —— 那三块一个都没有。
    //   所以「外面聊得好好的, 一到街上就变回客服腔/乌鸦嘴」不是错觉, 是代码没接。
    //
    // 【为什么放最后】LLM 对最后读到的指令权重最高, 跟上面「最后一句说了算」同一个道理。
    // ⚠️ 必须排在输出要求【之后】—— 那三块是"怎么说", 比"说什么格式"更具体。
    try {
      var SSC = window.StyleSelfCheck;
      if (SSC && typeof SSC.buildSandboxStyleBlock === 'function') {
        var styleBlock = SSC.buildSandboxStyleBlock(c);
        if (styleBlock) system += styleBlock;
      }
    } catch (e) { /* 风格块失败不能影响聊天 */ }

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

  // ---------------------------------------------------------------- 主 API

  /**
   * 【2026-12-02】街景对话走【主 API】, 不再走「识图 API 设置」那一栏。
   *
   * 用户原话:「你API写错了, 应该用主API, 并不是只有识图API才能识图,
   *   现在大部分模型都是多模态, 都能识图, 只是识图API专门安排一个小模型专门看图而已,
   *   难怪聊天那么蠢」
   *
   * 口径跟主聊天 (ai-response.js) 一模一样:
   *   ① resolveApiSlotConfig('main') —— 【谷歌 Key 池轮询】在这一步就生效了:
   *      轮询开关开着 → 地址/密钥/模型被池接管 (谷歌直连 + 池里的 Key);
   *      之后真正发出去的请求走 window.fetch, 被 gemini-key-pool.js 的拦截器接管,
   *      某个 Key 挂了就自动换下一把重试 —— 街景也就跟着走轮询了。
   *   ② 角色独立 API (chat.apiOverride) 优先 —— 跟主聊天一样。
   */
  async function coveApiConfig() {
    var main = null;
    try {
      if (typeof global.resolveApiSlotConfig === 'function') {
        main = await global.resolveApiSlotConfig('main');
      }
    } catch (e) {
      console.warn('[云中漫步] 解析主 API 失败, 回落快照:', (e && e.message) || e);
    }
    if (!main) main = (typeof state !== 'undefined' && state && state.apiConfig) || {};

    var out = {
      proxyUrl: String(main.proxyUrl || '').trim(),
      apiKey: String(main.apiKey || '').trim(),
      model: String(main.model || '').trim(),
      poolForced: !!main.poolForced
    };

    // 角色独立 API —— 开了就整份盖住主 API (跟 ai-response.js 同款)
    var c = coveAiChat();
    var ov = (c && c.apiOverride) || null;
    if (ov && ov.enabled) {
      out.proxyUrl = String(ov.proxyUrl || out.proxyUrl || '').trim();
      out.apiKey = String(ov.apiKey || out.apiKey || '').trim();
      out.model = String(ov.model || out.model || '').trim();
    }

    // 是不是谷歌原生地址 —— 决定走 generateContent 还是 chat/completions
    out.isGeminiNative = !!(main && main.isGeminiNative) ||
      (typeof global.isGeminiNativeUrl === 'function'
        ? !!global.isGeminiNativeUrl(out.proxyUrl)
        : false);
    return out;
  }

  /**
   * 用主 API 发一次【带图】的多模态对话。
   *
   * 两条分支, 跟影院 (cinema-chat.js callMainApi) 一个做法:
   *   · 谷歌原生地址 → window.toGeminiRequestData 转成 contents / inline_data,
   *     请求头带 x-goog-api-key —— Key 池的 fetch 拦截器才接得上 (这才叫走轮询)。
   *   · 其它地址 → OpenAI 兼容那套 /chat/completions, content 数组里带 image_url。
   */
  async function callCoveMainApi(cfg, systemPrompt, messages, imageDataUrl, questionText) {
    if (!cfg.proxyUrl || !cfg.apiKey || !cfg.model) {
      throw new Error('主 API 没配好（地址 / API Key / 模型缺一个）');
    }
    var gs = (typeof state !== 'undefined' && state && state.globalSettings) || {};

    // 历史 → 干净的轮次 (content 只留字符串, 别把主聊天里那些结构塞进去)
    var history = (messages || []).map(function (m) {
      return {
        role: (m && m.role === 'assistant') ? 'assistant' : 'user',
        content: typeof (m && m.content) === 'string' ? m.content : String((m && m.content) || '')
      };
    });
    // 最后一条 user = 眼前这句话 + 此刻的画面
    history.push({
      role: 'user',
      content: [
        { type: 'text', text: String(questionText || '') },
        { type: 'image_url', image_url: { url: String(imageDataUrl || '') } }
      ]
    });

    if (cfg.isGeminiNative) {
      if (typeof global.toGeminiRequestData !== 'function') {
        throw new Error('宿主的主聊天模块没加载（toGeminiRequestData 缺失）');
      }
      var g = global.toGeminiRequestData(cfg.model, cfg.apiKey, systemPrompt, history);
      var gres = await fetch(g.url, g.data);
      if (!gres.ok) {
        var gerr = await gres.text().catch(function () { return ''; });
        throw new Error('主 API ' + gres.status + ' ' + String(gerr).slice(0, 200));
      }
      var gdata = await gres.json();
      var gtxt = (typeof global.getGeminiResponseText === 'function')
        ? global.getGeminiResponseText(gdata)
        : '';
      return String(gtxt || '');
    }

    // OpenAI 兼容 (含开了「主 API 代理」的情况)
    var payload = {
      model: cfg.model,
      messages: [{ role: 'system', content: systemPrompt }].concat(history),
      temperature: gs.apiTemperature || 0.8,
      top_p: gs.apiTopP !== undefined ? gs.apiTopP : 1.0,
      presence_penalty: gs.apiPresencePenalty !== undefined ? gs.apiPresencePenalty : 0.0,
      frequency_penalty: gs.apiFrequencyPenalty !== undefined ? gs.apiFrequencyPenalty : 0.0
    };
    var useProxy = typeof global.fetchViaOpenAICompatibleProxy === 'function'
      && typeof global.isMainApiProxyEnabled === 'function'
      && global.isMainApiProxyEnabled();
    var res;
    if (useProxy) {
      res = await global.fetchViaOpenAICompatibleProxy({
        baseUrl: cfg.proxyUrl,
        targetPath: '/chat/completions',
        apiKey: cfg.apiKey,
        payload: payload,
        method: 'POST'
      });
    } else {
      res = await fetch(String(cfg.proxyUrl).replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.apiKey },
        body: JSON.stringify(payload)
      });
    }
    if (!res.ok) {
      var errText = await res.text().catch(function () { return ''; });
      throw new Error('主 API ' + res.status + ' ' + String(errText).slice(0, 200));
    }
    var json = await res.json();
    return String((json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || '');
  }

  // ---------------------------------------------------------------- 代打主 API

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
      var aiChat = coveAiChat();
      var who = aiChat && aiChat.name ? String(aiChat.name) : 'AI';
      // 人设进 system、历史进真实轮次 —— 跟主聊天/影院一个口径 (见 buildCoveMessages)
      var built = await buildCoveMessages(d);
      // 主 API (含谷歌 Key 池轮询 + 角色独立 API) —— 见 coveApiConfig
      var cfg = await coveApiConfig();
      var text = await callCoveMainApi(
        cfg,
        built.system,
        built.messages,
        d && d.dataUrl,
        String((d && d.prompt) || '')
      );
      text = String(text || '').trim();
      if (!text) {
        reply({ ok: false, error: '模型没回话。', who: who });
        return;
      }
      reply({ ok: true, text: text, who: who });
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

    var isAi = m.role === 'assistant';
    var chatId = String(c.id || '');
    var payload = {
      role: isAi ? 'assistant' : 'user',
      content: String(m.content || ''),
      timestamp: Number(m.timestamp) || Date.now(),
      senderName: m.senderName || (isAi
        ? (c.name || '')
        : String((c.settings && c.settings.myNickname) || '我'))
    };

    (async function () {
      var saved = null;

      // ① 进 store（外面看得见、下次接得上茬）
      try {
        if (global.messageStore && typeof global.messageStore.addMessageToChat === 'function') {
          saved = await global.messageStore.addMessageToChat(c, payload);
        }
      } catch (e) { /* 存不下也不能影响街景 */ }

      // ② 没有 store 就落内存
      if (!saved) {
        try {
          if (!Array.isArray(c.history)) c.history = [];
          c.history.push(payload);
          saved = payload;
        } catch (e) { /* noop */ }
      }

      // ③ 🔴 关键: 光写 store 界面不会动 —— 主聊天每条消息都是
      //    addMessageToChat() 之后紧跟 appendMessage() 才画到屏幕上。
      //    2026-12-01 用户实测「旅行社里的对话没能写回主聊天」,
      //    数据其实进了库, 是这一句漏了, 退出街景看到的还是旧画面。
      if (!saved) return;
      try {
        var viewing = false;
        try {
          var screen = document.getElementById('chat-interface-screen');
          viewing = !!(screen && screen.classList.contains('active') &&
            String(state.activeChatId || '') === chatId);
        } catch (e) { viewing = false; }
        if (viewing && typeof global.appendMessage === 'function') {
          global.appendMessage(saved, c);
        }
      } catch (e) { /* noop */ }
    })();
  }

  // =========================================================================
  // 🔴 2026-12-02: 桌宠 + 悬浮球 跟着用户进云中漫步
  //
  // 跟影院 (cinema-room.js:3361) / 读书屋 (reading-room.js:452) 一模一样的做法 ——
  // 用户要求「看看影院和图书馆是怎么把宠物接入的，照样把宠物也接进去」。
  //
  // 【为什么宿主这边给不了】开沙盒时宿主是【彻底静默】的 (见 pauseHostTimers):
  //   #phone-screen / #pn-desktop-pet / #floating-ball 全 display:none, 动画全停。
  //   宿主那份桌宠和悬浮球【进不来】。
  //   → 宿主把"这只宠物长什么样"下发下去 (cove:companion), 由沙盒再画一份
  //     (沙盒那边是 modules/companion-layer.js, id 都是 cx- 前缀)。
  //
  // 【宠物的话还是宿主说的 —— 上文跟外面一模一样】
  //   沙盒只负责"演出": 点「摸摸」→ host 的 PetNest.quickCare()
  //   → petSpeak() (上文 = 宿主那条会话的真实聊天记录)
  //   → 宿主广播 pet:spoke → 这里转发进沙盒 (cove:petSay)
  //   → 沙盒冒气泡 + 聊天记录一条。
  //   ⇒ 它在街景里收到的上文跟在外面【完全一样】;
  //     而且街景里说的话本来就会写回主聊天历史 (cove:chatMessage),
  //     所以它还能听见刚刚你跟角色聊的那几句。
  //
  // 【发烫吗】不发热: 桌宠和悬浮球是画在【已经在渲染的 iframe 里面】的,
  //   不新增合成图层; 宿主静默那一段一个字没动。
  //   桌宠空闲 = 1 条 transform/opacity 动画 + 1 个 5200ms 换帧定时器;
  //   悬浮球空闲 = 0 (没有 setInterval / requestAnimationFrame)。
  // =========================================================================

  function postToFrame(msg) {
    if (!frame) return;
    try { frame.contentWindow.postMessage(msg, '*'); } catch (e) { /* noop */ }
  }

  function sendCompanion() {
    if (!frame) return;
    var pet = null;
    try {
      var pn = global.PetNest;
      if (pn && typeof pn.desktopPetInfo === 'function') pet = pn.desktopPetInfo();
    } catch (e) { pet = null; }
    postToFrame({ type: 'cove:companion', pet: pet || null });
  }

  /**
   * 外面（宿主）的宠物说了话 → 转发进街景的聊天记录
   *
   * 【为什么】云中漫步是独立 iframe, 一打开就整屏盖住宿主的聊天框。
   *   pet-speech.js 只把话写进主聊天历史 + 重绘宿主聊天框 —— 用户在街景里
   *   一个像素都看不见。消息本身已经落库 (退出街景照样看得到), 这里只同步界面。
   *
   * 【为什么不按 chatId 过滤】影院 / 读书屋绑的是某一条会话, 要过滤;
   *   云中漫步里陪你出门的角色可以随时换, 而宠物屋不属于任何一条会话 ——
   *   它是"用户养的那只", 跟谁出门都该跟着。所以这里不过滤, 一律转进去。
   */
  function handleCovePetSpoke(e) {
    if (!frame) return;
    var d = (e && e.detail) || null;
    if (!d || !String(d.text || '').trim()) return;
    postToFrame({
      type: 'cove:petSay',
      petName: d.petName || '宠物',
      text: String(d.text),
      timestamp: Number(d.timestamp) || Date.now()
    });
  }
  try { global.addEventListener('pet:spoke', handleCovePetSpoke); } catch (e) { /* noop */ }

  /** 沙盒里的桌宠点了「摸摸 / 喂食 / 陪玩 / 进小屋」→ 宿主这边真的去做 */
  async function handleCovePetAction(d) {
    var action = String((d && d.action) || '').trim();
    if (!action) return;
    var pn = global.PetNest;
    if (!pn || typeof pn.quickCare !== 'function') return;

    if (action === 'enter') {
      // 「进入小屋」是把宠物屋开到宿主那一层 → 先把街景收掉, 否则用户看不到
      closeSandbox();
      try { if (typeof global.openPetNest === 'function') global.openPetNest(); } catch (e) { /* noop */ }
      return;
    }
    if (action !== 'feed' && action !== 'comfort' && action !== 'play') return;

    var result = null;
    try {
      // ⚠️ silent: true —— 宿主那条 toast 在 iframe 底下, 用户根本看不见,
      //   结果消息回传给沙盒, 由沙盒自己的提示条显示。
      // 🔴 image: 沙盒把"眼前这一帧"一起递进来了 (2026-12-02 用户要求:
      //   「这个旅行画面能不能也发给宠物的API看呢？阅后即焚那种」)。
      //   我们只是【转手】—— 交给 PetNest.quickCare → PetSpeech.petSpeak,
      //   那张图只活在这一次模型请求里, 不写 DB、不进聊天记录。
      result = await pn.quickCare(action, { silent: true, image: (d && d.image) || null });
    } catch (e) {
      result = { ok: false, message: '照顾失败：' + ((e && e.message) || e) };
    }
    postToFrame({
      type: 'cove:petActionResult',
      action: action,
      ok: !!(result && result.ok),
      message: (result && result.message) || ''
    });
  }

  /** 沙盒里的悬浮球点了菜单 → 宿主这边真的去做 */
  function handleCoveBallAction(d) {
    var action = String((d && d.action) || '').trim();
    if (!action) return;
    var fb = global.FloatingBall;
    if (!fb || typeof fb.handleMenuAction !== 'function') return;
    // ⚠️ 悬浮球的菜单动作全都在宿主那一层做 (开弹窗/切预设/清聊天记录…),
    //   宿主被 iframe 整屏盖着 → 先把街景收掉, 用户才看得见结果。
    closeSandbox();
    try { fb.handleMenuAction(action); } catch (e) { /* noop */ }
    try { if (typeof fb.syncFromStorage === 'function') fb.syncFromStorage(); } catch (e) { /* noop */ }
  }

  /** 沙盒里的悬浮球要列 API 预设 (沙盒够不着 db.apiPresets) */
  function handleCoveApiPresets() {
    var fb = global.FloatingBall;
    if (!fb || typeof fb.listApiPresets !== 'function') return;
    Promise.resolve(fb.listApiPresets()).then(function (res) {
      postToFrame({
        type: 'cove:apiPresets',
        ok: !!(res && res.ok),
        presets: (res && res.presets) || [],
        currentId: (res && res.currentId != null) ? res.currentId : null
      });
    });
  }

  /**
   * 沙盒里就地换 API 预设 → 宿主真的去换
   *
   * ⚠️ 不退出街景: 用户把悬浮球带进来就是为了方便换预设, 为换预设把这一场踢掉本末倒置
   *   (跟影院 / 读书屋同一条规矩)。
   * ⚠️ 云中漫步这边【不用重推配置】: coveApiConfig() 每次发问都是现解析的,
   *   不像影院那样缓存 _mainApiCfg —— 换完下一次发问自然就用上了。
   */
  function handleCoveSwitchApiPreset(d) {
    var id = d && d.id;
    var fb = global.FloatingBall;
    if (!fb || typeof fb.switchApiPreset !== 'function') return;
    Promise.resolve(fb.switchApiPreset(id, { silent: true })).then(function (res) {
      postToFrame({
        type: 'cove:apiPresetSwitched',
        ok: !!(res && res.ok),
        name: (res && res.name) || ''
      });
    });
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
    frame.src = 'cove-sandbox/index.html?v=0.2.1';
    frame.setAttribute('allow', 'autoplay; encrypted-media; fullscreen; microphone');
    frame.style.cssText =
      'position:fixed;inset:0;width:100%;height:100%;border:0;z-index:2147483647;' +
      'background:#0e0b18;';
    document.body.appendChild(frame);
    frame.addEventListener('load', function () {
      sendInit();
      sendCompanion();   // 桌宠长什么样: 加载完就下发一次, 别等 cove:ready 才有
    });
  }

  // ---------------------------------------------------------------- 消息

  global.addEventListener('message', function (e) {
    if (!frame) return;
    if (e.source !== frame.contentWindow) return;
    var d = e.data || {};
    if (d.type === 'cove:ready') {
      ready = true;
      sendInit();
      sendCompanion();   // 沙盒那侧已经起来了 → 补下发一次 (load 那次可能比 init 早)
    } else if (d.type === 'cove:ask') {
      handleCoveAsk(d);
    } else if (d.type === 'cove:pickChat') {
      // 沙盒里换了「谁陪你出门」→ 记住, 重新下发人设/记忆/名字
      coveChatId = String((d && d.chatId) || '') || null;
      sendInit();
    } else if (d.type === 'cove:chatMessage') {
      handleCoveChatMessage(d);
    } else if (d.type === 'cove:petAction') {
      handleCovePetAction(d);
    } else if (d.type === 'cove:ballAction') {
      handleCoveBallAction(d);
    } else if (d.type === 'cove:needApiPresets') {
      handleCoveApiPresets();
    } else if (d.type === 'cove:switchApiPreset') {
      handleCoveSwitchApiPreset(d);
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
