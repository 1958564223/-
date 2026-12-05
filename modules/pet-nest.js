/* ============================================================
 * 宠物屋 · Cove 灵宠屋（前端移植版）
 * ------------------------------------------------------------
 * 纯前端实现：没有后端、没有 Python、没有 MCP。
 * 数据全部存本机 IndexedDB（独立库 PetNestDB，不碰主库 GeminiChatDB）。
 *
 * 规则移植自 https://github.com/moonlin1213/cove-pet-nest
 *   代码 MIT，© 2026 death34018-hue
 *   4 张 starter 素材（room/cat/dog/egg）同属 MIT 共享，见 assets/pet-nest/LICENSE-ASSETS.md
 *
 * 与上游的一处有意分歧（重要）：
 *   上游的「阶段推进」绑在图片服务上 —— 只有新样貌生成成功，宠物才会长大。
 *   没有生图服务时，宠物永远停在第 0 阶段。
 *   本移植把两件事拆开：
 *     · 阶段推进 = 成长值 + 相处天数达标（纯计算，照上游规则表）
 *     · 生图 = 锦上添花的「换新模样」，没有它也照样长大
 *
 * 依赖：全局 Dexie（index.html 已从 unpkg 加载）、全局 state/db。
 * 加载顺序：必须在 modules/message-store.js 之后（要包它的落库函数算粮食）。
 * ============================================================ */
(function () {
  'use strict';

  // ============================================================
  // 0. 常量
  // ============================================================

  const DB_NAME = 'PetNestDB';

  const MAX_TOKENS_PER_DAY = 20000;   // 每日计量封顶
  const GRAIN_BAND_1 = 4000;          // 前 4000 token 密集计粒
  const GRAIN_STEP_1 = 200;           // 每 200 token 一粒
  const GRAIN_STEP_2 = 800;           // 之后每 800 token 一粒
  const BASELINE_MAX = 6;             // 当天首次对话基础粮上限
  const FIRST_ADOPT_BONUS = 36;       // 首次领养奖励

  const SATIETY_MAX = 100;
  // 【2026-10-25 用户定】「饿得太慢了，至少 100 的饱腹，一天要喂两次嘛」
  //   → 满值按每小时 -8 掉 → 大约 12.5 小时见底 → 一天正好两次
  const SATIETY_DECAY_PER_HOUR = 8;
  const FEED_GROWTH = 2;
  // 【2026-10-25 用户定】「一开始喂一次一颗，升级后一次两颗什么的」
  //   → 一次喂的粮 = 阶段数 + 1（第 0 阶段吃 1 颗，第 1 阶段吃 2 颗…）
  //   → 每颗粮给半饱（FEED_SATIETY_PER_GRAIN），吃 2 颗刚好吃饱
  const FEED_SATIETY_PER_GRAIN = 50;
  const FULL_THRESHOLD = 60;          // 饱腹高于这个值再喂就是「已经吃饱了」
  // 【2026-10-25 用户定】「一直没人喂会饿死吗」→ 饿满 3 天就真没了（永久删除，不可恢复）
  const STARVE_DAYS = 3;

  /** 喂一次要吃几颗粮（长大一点食量就大一倍） */
  function feedGrainCost(pet) {
    const stage = Math.max(0, Number((pet && pet.stage) || 0));
    return stage + 1;
  }

  const KINDS = {
    cat: { label: '小猫', sprite: 'cat-sprites-light.webp' },
    dog: { label: '小狗', sprite: 'dog-sprites-light.webp' },
    egg: { label: '神秘灵宠蛋', sprite: 'egg-sprites-light.webp' },
    // 鹦鹉：暂时没有专属素材, 先顶着蛋的图集, 孵出来以后靠生图换新模样
    parrot: { label: '鹦鹉', sprite: 'egg-sprites-light.webp' },
    snow_leopard: { label: '雪豹', sprite: null },
    snake: { label: '蛇', sprite: null },
    lizard: { label: '蜥蜴', sprite: null }
  };
  const STARTER_KINDS = ['cat', 'dog', 'egg', 'parrot'];   // 能直接开始照顾的
  const HATCH_KINDS = ['egg', 'parrot'];                   // 从蛋里孵出来的
  /** 这两种是从蛋里孵出来的（灵宠蛋 / 鹦鹉） */
  function isHatchKind(kind) {
    return HATCH_KINDS.indexOf(kind) >= 0;
  }

  // ============================================================
  // 1·五、灵宠蛋孵出来的那只「幻兽」
  //   物种 + 配色 = 领养时按 seed 盲盒定死（同一只永远同一只）
  //   每天的造型 = 当天你们做了什么（听歌→音符、看剧→幕布…）+ 当天穿搭
  //   升级时      = 只加花纹，形态不动
  // ============================================================

  /** 领养时定死「它是只什么」—— 物种 + 配色，纯盲盒（纯函数，好测） */
  function beastSpeciesForSeed(seed) {
    const h = hash32(String(seed || 'beast'));
    const species = BEAST_SPECIES[h % BEAST_SPECIES.length];
    const palette = BEAST_PALETTES[(h >>> 17) % BEAST_PALETTES.length];
    return { species: species.cn, speciesEn: species.en, palette: palette.cn, paletteEn: palette.en };
  }

  /**
   * 今天它该长什么样（纯函数，好测）
   * @param {Array}  behaviors  今天发生过的行为 [{type, count}]
   * @param {string} dayKeyStr  哪一天（决定当天穿搭）
   * @param {string} seed       这只宠物的种子
   * @param {Array}  texts      当天聊过的内容（代表词）→ 从里面现挑一个小装饰
   */
  function dailyLookFor(behaviors, dayKeyStr, seed, texts, kind) {
    const list = Array.isArray(behaviors) ? behaviors : [];
    const features = [];
    for (const b of list) {
      const type = typeof b === 'string' ? b : (b && b.type);
      if (!type) continue;
      // ⚠️ BEHAVIOR_FEATURES 现在是空表（用户 2026-10-25 定的：行为一律不加装饰）
      //    → 这一段目前恒为空；留着是为了以后往表里加一条就能自动生效。
      const f = BEHAVIOR_FEATURES[type];
      if (f && !features.some(x => x.en === f.en)) features.push(f);
      if (features.length >= 3) break;
    }
    // 当天穿搭：按「天 + 种子」定，同一天同一只永远同一套
    // ⚠️【2026-10-28】先定衣服 —— 因为兜底挑道具时要按【衣服的系列】来挑（配套）。
    // ⚠️【2026-10-29】鹦鹉用【自己的衣橱】PARROT_OUTFITS ——
    //   那 72 件里有一批鸟根本穿不了(裙/连体衣/鞋/袜)，
    //   还有两件是「胸口别个小东西」→ 画出来就是一枚徽章 → 用户实测「只有徽章，没有新衣服」。
    const isParrot = kind === 'parrot';
    const outfitPool = isParrot ? PARROT_OUTFITS : BEAST_OUTFITS;
    const h = hash32(String(dayKeyStr || 'day') + (isParrot ? ':outfit-parrot:' : ':outfit:') + String(seed || ''));
    const outfit = outfitPool[h % outfitPool.length];
    // 当天聊的内容 → 现挑一个能物化的小装饰（用户要的「惊喜感」在这）
    // ⚠️【2026-10-28】记忆匹配【优先】—— 用户明确要"道具服饰在记忆里匹配"，
    //   所以先按当天的内容挑；挑不到才走下面的兜底。
    let icons = pickIconsFromText((texts || []).join(' \n'), 1, seed);
    // ⚠️ 记忆匹配挑的那件，恰好跟今天这套衣服是【同一件东西】→ 丢掉，
    //   走下面的兜底重挑（不然会拼出"一双水晶鞋、穿着水晶鞋的"）。
    if (icons.length && sameItem(outfit, icons[0])) icons = [];
    // ⚠️【2026-10-27 用户提】「换装最好是连道具和衣服一起换哈」
    // ⚠️【2026-10-28 用户提】「像奇迹暖暖那样的娃衣一堆堆，一天一个造型」
    //   → 聊不到东西的那天：兜底挑一个【跟今天这套衣服同系列】的道具，
    //     这样衣服和道具是【一整套】（暖暖的套装感），不是两件不相干的东西。
    //   → 而且兜底只从【华丽款】里挑 → 磨刀石/小砖头这种不会再出现在描述里。
    if (!icons.length) {
      const pool = DAILY_ICONS.filter(x => x.series === (outfit && outfit.series)
        && !sameItem(outfit, x) && !motifClash(outfit, x));
      const hi = hash32(String(dayKeyStr || 'day') + ':iconseries:' + String(seed || ''));
      const picked = pool.length
        ? pool[hi % pool.length]
        : (DAILY_ICONS.length
          ? DAILY_ICONS[hi % DAILY_ICONS.length]
          : (ICON_LIBRARY.length ? ICON_LIBRARY[hi % ICON_LIBRARY.length] : null));
      if (picked) icons = [picked];
    }
    return { features, icons, outfit, behaviors: list.slice(), kind: kind || '' };
  }

  /**
   * 今天这身（同步版）
   * ⚠️ 生图提示词是【同步】拼的（主聊天组装也是同步路径，不能 await）→ 这里只能用缓存
   */
  // ---- 「今天这身」的按宠物缓存 (2026-10-28) ----
  //   ⚠️ 为什么要有: 界面（名册/说明）走 todayLookForSync → cachedDayTexts()
  //     （那个缓存不一定热），生图走 buildTodayLook → todayRepresentativeTexts()（现取）
  //     → 两边可能算出【不同的道具】→ 名册写着"小碗"、图上画的是"渔夫帽"。
  //   → 生图时把算出来的那份记下来，界面优先用它 → 名册写什么，图上就是什么。
  let lookCache = { day: '', byPet: {} };

  function lookCacheDay() { return dayKey(Date.now()); }

  function rememberLookFor(pet, look) {
    try {
      const key = String((pet && pet.id) || '');
      if (!key || !look) return;
      const day = lookCacheDay();
      if (lookCache.day !== day) lookCache = { day, byPet: {} };
      lookCache.byPet[key] = look;
    } catch (e) { /* 忽略 */ }
  }

  function cachedLookFor(pet) {
    try {
      const key = String((pet && pet.id) || '');
      if (!key) return null;
      if (lookCache.day !== lookCacheDay()) return null;
      return lookCache.byPet[key] || null;
    } catch (e) { return null; }
  }

  function todayLookForSync(pet) {
    // 生图时算过的那份最准（界面和图必须是同一身）
    const cached = cachedLookFor(pet);
    if (cached) return cached;
    return dailyLookFor(
      cachedBehaviors(),
      dayKey(Date.now()),
      (pet && (pet.seed || pet.id)) || '',
      cachedDayTexts(),
      pet && pet.kind
    );
  }

  /**
   * 道具的中文说法：**带动作**，不能只有名字
   *
   * ⚠️【2026-11-26 用户反馈】「什么叫奶咖一串小音符？句子都不通顺，
   *   如果音符是道具，那应该描述道具怎么拿」
   *   → 光有名字不成句子（"一串小音符" 谁知道是顶着还是捧着）。
   *   → 每件道具配一个动作/位置短语（icon.hold），拼成「头顶飘着一串小音符」。
   *   ⚠️【别把动作写进 cn】cn 本身一个字都不动 ——
   *   sameItem() 靠它去掉量词后比对（"水晶鞋" vs "水晶鞋"），
   *   把动作写进 cn 会让"衣服和道具是同一件"的判断失效。
   */
  const DEFAULT_ICON_HOLD = '小爪里捧着';
  /**
   * 鹦鹉没有爪子 → 道具的说法改成用喙
   * ⚠️【2026-11-26】英文那边早就把 'in its paws' 换成 'in its beak' 了
   *   (生图提示词那支，见 subjectForPet)，中文这边却还写着「小爪里捧着」
   *   → 名册说爪子、图里是喙，两边对不上。
   */
  const BEAK_HOLD = {
    '小爪里捧着': '喙里叼着',
    '两只小爪捧着': '喙里叼着',
    '小爪里抱着': '喙里叼着',
    '小爪里握着': '喙里叼着',
    '小爪里攥着': '喙里叼着',
    '小爪里提着': '喙里叼着',
    '小爪里举着': '喙里举着',
    '小爪里夹着': '喙里夹着',
    '小爪里摊着': '小翅膀上摊着',
    '小爪上托着': '翅膀上托着'
  };
  function iconCn(icon, kind) {
    if (!icon) return '';
    const cn = String(icon.cn || '');
    if (!cn) return '';
    let hold = String(icon.hold || DEFAULT_ICON_HOLD);
    if (kind === 'parrot' && BEAK_HOLD[hold]) hold = BEAK_HOLD[hold];
    return hold + cn;
  }

  /**
   * 今日造型的中文说法：「头顶飘着一串小音符、穿着草莓裙的」（道具 + 衣服一起）
   * ⚠️ 72 件穿搭的中文名全都以「的」结尾（穿旗袍的 / 戴着白手套的…）
   *   → 结尾没有「的」才补一个，别拼出「的的」
   */
  function todayLookCn(lk) {
    const head = todayLookPhrase(lk);
    if (!head) return '';
    return head + '的';
  }

  /**
   * 今日造型的短语（【不带】结尾的「的」）
   * ⚠️ 为什么单独留一个：带「的」那版是给「……的奶龙」这种结构用的；
   *   排在句尾时（名册/说明）留个孤零零的「的」很奇怪 → 那儿用这版。
   */
  function todayLookPhrase(lk) {
    const head = [];
    for (const i of (lk && lk.icons) || []) {
      const c = iconCn(i, (lk && lk.kind) || '');
      if (c) head.push(c);
    }
    for (const f of (lk && lk.features) || []) head.push(f.cn);
    const outfit = (lk && lk.outfit) ? String(lk.outfit.cn || '') : '';
    // 穿搭名自带结尾的「的」（"穿着草莓裙的"）→ 现在主体在前，后面没有名词可绑了 → 去掉，
    // 不然句子中间会挂一个孤零零的「的」（"…和穿着小黄靴的，流光肩纹"）。
    const outfitPhrase = /的$/.test(outfit) ? outfit.slice(0, -1) : outfit;
    const props = head.join('、');
    // 道具和衣服之间用「，」分开 —— 衣服自己内部是「、」(一整套好几件)，
    // 混在一个顿号里会看不出哪儿是道具哪儿是衣服。
    if (props && outfitPhrase) return props + '，' + outfitPhrase;
    return props || outfitPhrase;
  }

  /**
   * 猫狗没有盲盒物种/配色（它们天生就是猫狗）→ 按种子给一个固定配色。
   * 同一只永远同一个颜色 —— 不然每天换装连「它自己」都不像同一只。
   */
  function petPaletteFor(pet) {
    const seed = String((pet && (pet.seed || pet.id)) || 'pet');
    const h = hash32(seed + ':palette');
    return BEAST_PALETTES[h % BEAST_PALETTES.length] || null;
  }

  /**
   * 从当天聊的内容里挑一个「能物化的小装饰」
   * 打分：命中【不同的同义词】越多越准（10 分/个），
   *      同一个词重复出现只补最多 5 分 —— 免得「歌」刷屏把别的都压掉。
   */
  function pickIconsFromText(text, limit, seed) {
    const s = String(text || '');
    if (!s.trim()) return [];
    const scored = [];
    for (const icon of ICON_LIBRARY) {
      let hits = 0;              // 命中了几个【具体】关键词（泛词不计）
      let freq = 0;              // 具体词一共出现了多少次
      for (const k of icon.keys) {
        // ⚠️ 泛词命中不算数（吃/饭/饿/喝/玩/睡/冷/热…）——
        //   谁的一天都有这些词，都算命中 → 全网都是同一个道具。
        if (GENERIC_ICON_KEYS.has(k)) continue;
        let idx = s.indexOf(k);
        if (idx < 0) continue;
        hits++;
        while (idx >= 0) { freq++; idx = s.indexOf(k, idx + k.length); }
      }
      // 一个具体词都没命中 → 这个意象不算数 → 交给【天+种子】兜底（每人每天不同）
      if (!hits) continue;
      scored.push({ icon, score: hits * 10 + Math.min(freq, 5) });
    }
    // ⚠️ 同分时【按种子分】—— 原来按中文名排序 → 情况一模一样时所有人拿到同一个道具。
    //   改成按 hash(种子 + 道具名) 排 → 同样命中的人拿到的道具也不同。
    const sk = String(seed || '');
    scored.sort((a, b) => {
      const d = (b.score - a.score);
      if (d) return d;
      const ha = hash32(sk + ':iconpick:' + a.icon.cn);
      const hb = hash32(sk + ':iconpick:' + b.icon.cn);
      return ha - hb;
    });
    return scored.slice(0, limit || 1).map(x => x.icon);
  }

  /**
   * 这件衣服跟这个道具是不是【同一件东西】？
   *   （同一件就重复了 —— "一双水晶鞋、穿着水晶鞋的" 太蠢）
   *   判据两条:
   *     ① 中文: 衣服名去掉动词和「的」= 物件名，道具名去掉量词 = 物件名，
   *             两个物件名相同或互相包含 → 同一件；
   *     ② 英文: 道具的英文描述是衣服英文描述的子串（或反过来）→ 同一件
   *             （接住"太空盔 / 宇航头盔"这种中文不同名、其实是同一件的情况）。
   */
  function sameItem(outfit, icon) {
    if (!outfit || !icon) return false;
    const core = outfitCore(outfit);
    const icn = iconNoun(icon);
    if (core && icn && (icn === core || icn.indexOf(core) >= 0 || core.indexOf(icn) >= 0)) return true;
    const ien = String(icon.en || '').toLowerCase();
    const oen = String(outfit.en || '').toLowerCase();
    if (ien && oen && (oen.indexOf(ien) >= 0 || ien.indexOf(oen) >= 0)) return true;
    return false;
  }

  /** 衣服名去掉动词和「的」= 物件名（"穿着草莓裙的" → "草莓裙"） */
  function outfitCore(outfit) {
    return String((outfit && outfit.cn) || '')
      .replace(/的$/, '')
      .replace(/^(提着|抱着|捧着|举着|挂着|戴着|穿着|套着|系着|围着|披着|背着|顶着|裹着|簪着|夹着|头顶|拖着|插着|别着|穿着)/, '');
  }

  /** 道具名去掉量词 = 物件名（"一双水晶鞋" → "水晶鞋"） */
  function iconNoun(icon) {
    return String((icon && icon.cn) || '')
      .replace(/^(一双|一把|一根|一枚|一颗|一块|一串|一台|一张|一朵|一面|一只|一支|一本|一顶|一条|一片|一盏|一盒)/, '');
  }

  /**
   * 衣服名和道具名里出现同一个词 → 读着别扭
   *   （"海星图案小雨衣" + "一只小海星" → 一句话里两个海星）
   * ⚠️【2026-11-26】只用在【兜底挑道具】那条路上 ——
   *   记忆匹配出来的道具是用户当天聊到的，不该因为撞词就被丢掉
   *   （用户明确要"道具服饰应该在记忆里匹配"）。
   */
  function motifClash(outfit, icon) {
    const core = outfitCore(outfit);
    const noun = iconNoun(icon).replace(/^[小大]/, '');
    if (!core || noun.length < 2) return false;
    return core.indexOf(noun) >= 0 || noun.indexOf(core) >= 0;
  }

  /** 某一天 0 点的毫秒时间戳（东八区，跟设备时区无关） */
  function dayStartTs(day) {
    const s = day || dayKey(Date.now());
    const t = Date.parse(s + 'T00:00:00+08:00');
    return isNaN(t) ? 0 : t;
  }

  /**
   * 当天的「代表词」：长期记忆里今天新增的碎片 + 今天聊过的话
   * 【用户原话】「当天向量到什么内容」「在当天的长期记忆里找代表词」
   */
  let dayTextCache = { day: '', texts: [] };

  async function todayRepresentativeTexts() {
    const day = dayKey(Date.now());
    const dayStart = dayStartTs(day);
    const out = [];
    // ① 长期记忆（向量记忆）里今天新增的碎片 —— content + tags
    try {
      const vm = window.vectorMemoryManager;
      const chats = (window.state && window.state.chats) || {};
      if (vm && typeof vm.getAllFragments === 'function') {
        for (const id of Object.keys(chats)) {
          const chat = chats[id];
          if (!chat) continue;
          const frags = vm.getAllFragments(chat) || [];
          for (const f of frags) {
            if (!f) continue;
            const at = Number(f.createdAt || f.time || 0);
            if (at && at < dayStart) continue;
            const txt = [f.content || '', (f.tags || []).join(' ')].join(' ');
            if (txt.trim()) out.push(txt);
          }
        }
      }
    } catch (e) { /* 忽略 */ }
    // ② 今天聊过的话
    try {
      const d = await openDb();
      const notes = await d.dailyNotes.where('day').equals(day).toArray();
      for (const n of notes) if (n && n.text) out.push(String(n.text));
    } catch (e) { /* 忽略 */ }
    dayTextCache = { day, texts: out };
    return out;
  }

  function cachedDayTexts() {
    const day = dayKey(Date.now());
    if (dayTextCache.day !== day) dayTextCache = { day, texts: [] };
    return dayTextCache.texts;
  }

  /** 生图时用：现收集当天的行为 + 代表词，算出今天它该长什么样 */
  async function buildTodayLook(pet) {
    const day = dayKey(Date.now());
    const behaviors = await todayBehaviors(day);
    const texts = await todayRepresentativeTexts();
    const look = dailyLookFor(behaviors, day, (pet && (pet.seed || pet.id)) || '', texts, pet && pet.kind);
    // 记下来 → 界面（名册/说明/AI 上下文）用同一份，别再出现"界面写的和画出来的不是一个"
    rememberLookFor(pet, look);
    return look;
  }

  /**
   * 幻兽的称呼：配色 + 物种（「奶咖色霸下」）
   * ⚠️ 配色说的是【毛色】，不是道具 —— 所以它只能跟着物种走。
   */
  function beastName(app) {
    const species = (app && app.beastSpecies) || (app && app.identity) || '灵兽';
    const palette = (app && app.palette) || '';
    const color = palette ? palette + '色' : '';
    return color + species;
  }

  /**
   * 今天的样子：「奶咖色霸下，头顶飘着一串小音符、穿着草莓裙」
   *
   * ⚠️【2026-11-26 用户反馈】「什么叫奶咖一串小音符？句子都不通顺」
   *   → 原来配色直接贴在第一个道具前面 → 「奶咖一串小音符、头顶小行星的霸下」，
   *     颜色和道具粘成一团读不出来。
   *   → 改成跟【生图提示词】一个顺序：
   *       主体在前（奶咖色霸下）→ 拿着什么道具（头顶飘着一串小音符）→ 穿什么衣服（穿着草莓裙）。
   */
  function beastDisplayName(app, look) {
    const name = beastName(app);
    const lookCn = todayLookPhrase(look);
    return lookCn ? name + '，' + lookCn : name;
  }

  /**
   * 英文生图提示词：物种 + 配色 → 拿着/背着/戴着什么道具 → 穿什么衣服 → 花纹 → 审美锁
   * @param keepColors true = 【有参考图】→ 别再写死配色，跟参考图保持一致
   *   ⚠️【2026-10-28 用户反馈】「九尾狐刚破壳是黑紫色，画到第三次变好看的玫红色了，后面想保持」
   *     → 以前每次都硬写盲盒配色（"with deep berry purple fur"），
   *       跟参考图里的玫红打架（而 buildEvolvePrompt 第一句又要求 "same colors"）→ 颜色反复漂。
   *     → 有参考图时改成"跟参考图同一个颜色"，颜色才稳得住。
   * ⚠️【2026-11-26 用户定】顺序照着他说的那句来：
   *   「奶咖色霸下，拿着/背着/戴着什么什么道具，穿着什么什么衣服」
   *   → 主体和配色合成一句（"a chubby round baby dragon with milky coffee brown fur"），
   *     道具用动词（holding/carrying/wearing），衣服在道具后面。
   */
  function beastPrompt(app, look, markEn, keepColors) {
    const speciesEn = (app && app.beastSpeciesEn) || 'a round cute fantasy beast';
    const paletteEn = (app && app.beastPaletteEn) || 'pastel pink';
    const lk = look || { features: [], icons: [], outfit: null };
    // 物种英文自带 "a/an/the"（不然拼出来是 "a a chubby dragon"），别再补一次冠词
    const sp = String(speciesEn).trim();
    const spWithArticle = /^(a|an|the)\s/i.test(sp) ? sp : 'a ' + sp;
    const who = spWithArticle + ' ' + (keepColors
      ? 'in exactly the same colours as the reference image'
      : 'with ' + paletteEn + ' fur');
    const bits = [who];
    for (const i of lk.icons || []) bits.push(i.en);
    for (const f of lk.features || []) bits.push(f.en);
    if (lk.outfit) bits.push(lk.outfit.en);
    if (markEn) bits.push(markEn);
    return bits.join(', ') + ', ' + ART_STYLE_LOCK;
  }
  const TRAITS = ['attachment', 'energy', 'curiosity', 'sociability', 'calm', 'sensitivity'];
  const TRAIT_LABEL = {
    attachment: '依恋', energy: '活力', curiosity: '好奇',
    sociability: '社交', calm: '沉静', sensitivity: '敏锐'
  };

  // 关系维度 → 花纹 / 性格（上游 growth.py 的 DIMENSIONS）
  const DIMENSIONS = {
    affection: { label: '亲昵', marking: '心形绒纹', trait: 'attachment', markEn: 'a soft heart-shaped tuft on the chest' },
    reading: { label: '共读', marking: '书页月纹', trait: 'calm', markEn: 'layered page-shaped markings on the flank' },
    watching: { label: '同看', marking: '流光肩纹', trait: 'curiosity', markEn: 'a shimmering streak across the shoulders' },
    listening: { label: '共听', marking: '风铃耳尖', trait: 'sensitivity', markEn: 'a delicate bell-shaped tuft beside the ear' },
    exploration: { label: '同游', marking: '森林尾尖', trait: 'energy', markEn: 'a tiny sprout-shaped marking on the tail tip' }
  };
  // ============================================================
  // 幻兽库（灵宠蛋孵出来的那只）
  // 【设计意图】用户原话：「孵出来的是个什么，想随机的、天马行空的，
  //   不是固定一个什么形象」—— 大家都在猜「会不会是穿旗袍的奶龙」。
  //   所以物种不能是固定几种，而是一个大盲盒池：
  //   龙之九子 + 东西方神话神兽/精灵 + 软萌幻想生物。
  //   【不含猫 / 狗 / 鹦鹉】—— 那三个已经有专门的（猫狗是现成素材，鹦鹉有品种库）。
  //   英文只写通用描述、不写具体作品名（奶龙 = chubby round baby dragon）。
  // ============================================================
  const BEAST_SPECIES = [
    // ---- 最初的四个（月光绒兽那一批）—— 保留在池子里，新蛋也抽得到 ----
    { cn: '月光绒兽', en: 'a round moonlit beast with soft silver-white fluffy fur', lineage: 'spirit' },
    { cn: '森林长耳兽', en: 'a round beast with long forest-green ears and soft fluffy fur', lineage: 'spirit' },
    { cn: '星尘角兽', en: 'a round beast with a tiny curved horn and soft starry fur', lineage: 'spirit' },
    { cn: '潮汐软鳞兽', en: 'a round beast with soft shimmering scales and tiny fin ears', lineage: 'spirit' },
    // ---- 龙之九子 ----
    { cn: '囚牛', en: 'a chubby round baby dragon hugging a tiny golden harp', lineage: 'dragon' },
    { cn: '睚眦', en: 'a round baby dragon with comically huge fierce eyes', lineage: 'dragon' },
    { cn: '嘲风', en: 'a little dragon-beast perched on a tiny curved rooftop', lineage: 'dragon' },
    { cn: '蒲牢', en: 'a chubby baby dragon with a little bronze bell on its neck', lineage: 'dragon' },
    { cn: '狻猊', en: 'a round lion-dragon cub with a soft curly mane', lineage: 'dragon' },
    { cn: '霸下', en: 'a stout baby turtle-dragon carrying a tiny stone tablet', lineage: 'dragon' },
    { cn: '狴犴', en: 'a small lion-like beast with a very serious expression', lineage: 'dragon' },
    { cn: '蚣蝮', en: 'a round dragon-turtle surrounded by tiny water ripples', lineage: 'dragon' },
    { cn: '螭吻', en: 'a wide-mouthed baby dragon that loves swallowing little flames', lineage: 'dragon' },
    // ---- 东方神话神兽 ----
    { cn: '麒麟', en: 'a tiny qilin with one glowing horn and soft flame-like fur', lineage: 'auspice' },
    { cn: '白泽', en: 'a round white mythical beast with a tiny book-shaped mark on its forehead', lineage: 'auspice' },
    { cn: '九尾狐', en: 'a fluffy fox spirit with nine tiny ribbon-like tails', lineage: 'auspice' },
    { cn: '穷奇', en: 'a chunky winged beast with a fierce little face', lineage: 'auspice' },
    { cn: '饕餮', en: 'a chubby beast with a huge round mouth and tiny sparkling eyes', lineage: 'auspice' },
    { cn: '烛龙', en: 'a long round dragon with one big glowing lantern eye', lineage: 'auspice' },
    { cn: '帝江', en: 'a round six-legged blob creature with a red pouch on its head', lineage: 'auspice' },
    { cn: '窈窕', en: 'a slender shy forest spirit with a gentle smile', lineage: 'auspice' },
    { cn: '鹿蜀', en: 'a little deer-like beast with horses hooves and a tiny bird tail', lineage: 'auspice' },
    { cn: '鲲', en: 'a round baby kun-fish with tiny shimmering wing fins', lineage: 'auspice' },
    { cn: '陆吾', en: 'a tiger-headed guardian beast with soft round paws', lineage: 'auspice' },
    { cn: '月兔', en: 'a round moon-rabbit spirit with silvery ears', lineage: 'auspice' },
    // ---- 西方神话精灵 ----
    { cn: '梦貘', en: 'a round dream-eater beast with soft fluffy fur and a tiny dream bubble', lineage: 'spirit' },
    { cn: '独角兽', en: 'a tiny round unicorn with a pastel spiral horn', lineage: 'spirit' },
    { cn: '狮鹫', en: 'a small gryphon with a fluffy feathered body and small wings', lineage: 'spirit' },
    { cn: '美人鱼', en: 'a round baby mermaid with a sparkly tail and a tiny seashell', lineage: 'spirit' },
    { cn: '小精灵', en: 'a tiny woodland pixie with iridescent butterfly wings', lineage: 'spirit' },
    { cn: '妖精', en: 'a round forest faerie with tiny glowing petals', lineage: 'spirit' },
    { cn: '火蜥蜴', en: 'a plump salamander with a soft glowing ember tail', lineage: 'spirit' },
    { cn: '小龙', en: 'a tiny western dragon with a rounded snout and small round wings', lineage: 'dragon' },
    { cn: '水灵', en: 'a round translucent water spirit with jelly-soft skin', lineage: 'spirit' },
    { cn: '树精', en: 'a small forest spirit with leaf-green hair', lineage: 'spirit' },
    { cn: '雪精', en: 'a puffy snow-spirit with tiny ice-crystal ears', lineage: 'spirit' },
    { cn: '独眼巨人', en: 'a friendly round cyclops with one big gentle eye', lineage: 'spirit' },
    // ---- 软萌幻想 ----
    { cn: '奶龙', en: 'a chubby round baby dragon with big friendly eyes', lineage: 'dragon' },
    { cn: '小龙猫', en: 'a round chinchilla-like fantasy creature with huge fluffy cheeks', lineage: 'spirit' },
    { cn: '棉花糖团子', en: 'a puffy marshmallow-creature with a soft cloud-like body', lineage: 'spirit' },
    { cn: '小云朵灵', en: 'a tiny cloud spirit with a fluffy misty body', lineage: 'spirit' },
    { cn: '软糖精灵', en: 'a translucent gummy sprite with sparkly jelly skin', lineage: 'spirit' },
    { cn: '小星星精', en: 'a small five-pointed star creature with a cute glowing face', lineage: 'spirit' },
    { cn: '圆耳兔', en: 'a round bunny with huge soft ears', lineage: 'spirit' },
    { cn: '小熊猫', en: 'a chubby red-panda-like fantasy creature with a fluffy striped tail', lineage: 'spirit' },
    { cn: '蘑菇精', en: 'a round mushroom-creature with a polka-dot cap', lineage: 'spirit' },
    { cn: '雪团子', en: 'a round snowball spirit with tiny ice-crystal ears', lineage: 'spirit' },
    { cn: '灯泡精', en: 'a round glass-bulb spirit with a warm glowing heart inside', lineage: 'spirit' },
    { cn: '雨滴精', en: 'a plump teardrop water spirit with tiny wings', lineage: 'spirit' },
    { cn: '团子羊', en: 'a round fluffy sheep-creature with a cloud-like wool coat', lineage: 'spirit' },
    { cn: '小鹿精', en: 'a tiny deer fawn with soft rounded antlers', lineage: 'spirit' },
    { cn: '泡泡鱼', en: 'a round pufferfish-like creature with tiny fins', lineage: 'spirit' },
    { cn: '小水母', en: 'a tiny jellyfish spirit with a glowing bell-shaped head', lineage: 'spirit' },
    { cn: '雪人精', en: 'a tiny snowman spirit with a scarf and round coal eyes', lineage: 'spirit' },
    { cn: '小熊糖', en: 'a chubby bear cub made of spun sugar', lineage: 'spirit' },
    { cn: '小飞象', en: 'a tiny round elephant spirit with big floppy ears', lineage: 'spirit' },
    { cn: '小鲸灵', en: 'a chubby baby whale spirit with a tiny spout', lineage: 'spirit' },
    { cn: '小云兔', en: 'a tiny round bunny spirit with clouds instead of fur', lineage: 'spirit' }
  ];

  // ---- 终形态（羽化）按族群分 ----
  // ⚠️【2026-10-25 用户定】「羽化不会是每个神兽最后的设定吧？不能最后都长翅膀吧？」
  //   → 终形态按【族群】分，每族有自己的终形态，不是所有神兽都变神鸟。
  //   → dragon = 龙神 / auspice = 灵瑞 / spirit = 灵幻 / 鹦鹉 = 神鸟
  const DIVINE_FORMS = {
    dragon: [
      { key: 'longwang', label: '龙君', en: 'a chubby round dragon lord', colorEn: 'glossy azure scales with soft golden horns', note: '小龙长大了，气度也跟着长' },
      { key: 'zhenlong', label: '真龙', en: 'a plump serpentine dragon beast', colorEn: 'deep teal and pearl scales with a tiny forked beard', note: '尾巴一甩就有风' },
      { key: 'yinglong', label: '应龙', en: 'a round winged dragon beast', colorEn: 'frost-white and silver scales with tiny feathered wings', note: '会飞一点点，就已经很高兴了' },
      { key: 'jiaolong', label: '蛟龙', en: 'a chubby horned dragon cub', colorEn: 'ink-blue scales shimmering with violet light', note: '还小呢，就已经会腾云了' }
    ],
    auspice: [
      { key: 'xuanwu', label: '玄武', en: 'a round turtle-spirit beast', colorEn: 'deep jade shell with soft swirling mist', note: '沉稳得像座小山' },
      { key: 'qinglong', label: '青龙', en: 'a chubby serpentine azure beast', colorEn: 'bright jade-green scales with soft luminous whiskers', note: '生气起来眉毛会抖' },
      { key: 'baihu', label: '白虎', en: 'a round white tiger spirit', colorEn: 'snow-white fur with pale silver stripes', note: '平时眯着眼睛晒太阳' },
      { key: 'luanhou', label: '鸾鸟', en: 'a round phoenix-like spirit', colorEn: 'rose-gold plumage with soft glowing feathers', note: '飞不高，但很好看' }
    ],
    spirit: [
      { key: 'lingxi', label: '灵犀', en: 'a round luminous spirit beast', colorEn: 'iridescent opal sheen with drifting sparkles', note: '身上总飘着一点点光' },
      { key: 'yuling', label: '玉灵', en: 'a chubby jade-colored spirit', colorEn: 'milky jade translucence with soft inner glow', note: '看着像一块会动的玉' },
      { key: 'xingling', label: '星灵', en: 'a round star-fairy creature', colorEn: 'twinkling star-blue fur with tiny floating motes', note: '一说话就有星星掉下来' },
      { key: 'yunjing', label: '云精', en: 'a puffy cloud spirit beast', colorEn: 'soft mist-white fur with drifting vapor', note: '摸上去像棉花' }
    ]
  };

  /** 这只宠物的族群（决定它羽化成什么样） */
  function beastLineage(pet, app) {
    if (!pet) return 'spirit';
    if (pet.kind === 'parrot') return 'bird';
    const a = app || pet.appearance || {};
    const speciesCn = a.beastSpecies || a.identity || '';
    const found = BEAST_SPECIES.find(s => s.cn === speciesCn);
    if (found && found.lineage) return found.lineage;
    // 老数据 / 找不到 → 从名字里猜（龙/神兽关键词），猜不到就归到灵幻
    if (/龙|螭|吻/.test(speciesCn)) return 'dragon';
    if (/麒麟|白泽|狐|穷奇|饕餮|烛龙|帝江|窈窕|鹿蜀|鲲|陆吾|月兔/.test(speciesCn)) return 'auspice';
    return 'spirit';
  }

  /** 终形态列表（鹦鹉走神鸟，其余按族群） */
  function divineFormsFor(lineage) {
    if (lineage === 'bird') return DIVINE_BIRDS;
    return DIVINE_FORMS[lineage] || DIVINE_FORMS.spirit;
  }


  // 「今天它经历了什么」→ 今天长出来什么（全部往可爱方向走，不做滑稽的解剖变异）
  //
  // ⚠️【2026-10-25 用户定的】形态特征**全删** —— 行为完全不体现在长相上。
  //   之前是「低频行为配形态特征」（读书→书页 / 喂食→围兜 / 听歌→音符 / 看剧→幕布 /
  //   陪玩→皮球 / 摸摸→绒毛），用户判定这些行为「都不低频」→
  //   「干脆不根据这些加装饰了」。所以这里是**空表**。
  //
  //   现在每天的长相只由三样决定：
  //     ① 物种 + 配色 —— 领养时盲盒定死，同一只永远同一只
  //     ② 当天记忆内容现挑的**一个小装饰**（ICON_LIBRARY，同义词匹配）← 惊喜感在这
  //     ③ 当天随机**一件穿搭**（BEAST_OUTFITS，按天+种子定）
  //   外加升级长出来的花纹（关系维度分 → 花纹、性格）。
  //
  //   ⚠️ 行为**仍然会被记录**（见 TRIGGER_SIGNALS / DIMENSIONS）：
  //     听歌/看剧/阅读要记关系维度分（花纹、性格），其余当「今天有动静」的触发。
  //     「记录行为」≠「根据行为改长相」，这两件事是分开的。
  //
  //   以后想再加行为类形态特征，往这张表里加一条就行（下面 dailyLookFor 会自动认）。
  const BEHAVIOR_FEATURES = {};
  // 「今天有动静」的行为 —— 只当「要不要给它换造型」的触发，不占形态特征
  const TRIGGER_SIGNALS = ['chatting', 'feeding', 'comforting', 'listening', 'watching', 'reading', 'playing'];

  // ============================================================
  // 「可物化意象库」—— 从当天聊的内容里现挑一个小装饰
  // 【用户原话】「当天向量到什么内容，挑一个能物化的小装饰加上更有惊喜」
  //   keys = 同义词（跟当天的记忆/聊天内容匹配）
  //   en   = 喂给生图模型的英文（保证画得出来）
  //   cn   = 给用户看的名字
  // 想加新意象 → 加一行就行
  // ============================================================
  const ICON_LIBRARY = [
    { cn: '一串小音符', hold: '头顶飘着', en: 'a few tiny music notes floating above its head', keys: ['歌', '音乐', '唱', '旋律', '耳机', '单曲', '歌单', '演唱会', '钢琴'] },
    { cn: '一把小伞', hold: '头顶撑着', en: 'holding up a tiny umbrella above its head', keys: ['伞', '下雨', '雨', '淋雨', '梅雨'] },
    { cn: '一杯热饮', hold: '两只小爪捧着', en: 'holding a tiny cup of warm drink in its paws', keys: ['咖啡', '奶茶', '茶', '喝', '热可可', '拿铁'] },
    { cn: '一本翻开的书', hold: '抱着', en: 'holding a tiny open book in its paws', keys: ['书', '读', '学习', '知识', '看完', '小说', '论文'] },
    { cn: '一支小铅笔', hold: '耳朵上别着', en: 'a tiny pencil tucked behind its ear', keys: ['写', '作业', '考试', '笔', '笔记', '论文', '复习'] },
    { cn: '一颗小星星', hold: '头顶飘着', en: 'a tiny glowing star floating above its head', keys: ['星', '梦想', '希望', '夜空', '星星', '闪耀'] },
    { cn: '一串小铃铛', hold: '脖子上挂着', en: 'wearing a tiny string of bells on a ribbon around its neck', keys: ['铃', '声音', '开心', '笑', '高兴', '叮'] },
    { cn: '一个小相机', hold: '脖子上挂着', en: 'wearing a tiny camera on a ribbon around its neck', keys: ['拍照', '照片', '相机', '记录', '拍'] },
    { cn: '一串小气球', hold: '尾巴上系着', en: 'a few tiny balloons tied to its tail', keys: ['生日', '庆祝', '派对', '气球', '纪念日'] },
    { cn: '一片小树叶', hold: '头顶落着', en: 'a tiny green leaf resting on its head', keys: ['树', '自然', '秋天', '叶子', '公园', '植物'] },
    { cn: '一颗小糖果', hold: '嘴里含着', en: 'holding a tiny candy in its mouth', keys: ['糖', '甜', '好吃', '零食', '蛋糕', '甜品'] },
    { cn: '一顶小帽子', hold: '头顶戴着', en: 'wearing a tiny hat on its head', keys: ['帽子', '穿搭', '衣服', '搭配', '穿'] },
    { cn: '一枚小钥匙', hold: '脖子上挂着', en: 'wearing a tiny golden key on a ribbon around its neck', keys: ['钥匙', '门', '家', '锁', '开门'] },
    { cn: '一块小手表', hold: '手腕上戴着', en: 'wearing a tiny watch on its wrist', keys: ['时间', '几点', '迟到', '闹钟', '日程', '赶时间'] },
    { cn: '一根小天线', hold: '头顶立着', en: 'a tiny antenna standing up on its head with a blinking tip', keys: ['信号', '网络', '消息', '回复', '上线', '断联'] },
    { cn: '一片小羽毛', hold: '身旁飘着', en: 'a tiny soft feather floating beside it', keys: ['羽毛', '鸟', '飞', '轻', '飘'] },
    { cn: '一个救生圈', hold: '身上套着', en: 'wearing a tiny striped swim ring around its belly', keys: ['游泳', '海', '水', '旅行', '海边', '泳池'] },
    { cn: '一块小砖头', hold: '小爪里抱着', en: 'holding a tiny brick in its paws', keys: ['盖', '房子', '装修', '建', '施工', '搬家'] },
    { cn: '一顶小皇冠', hold: '头顶戴着', en: 'wearing a tiny golden crown on its head', keys: ['赢', '第一', '厉害', '冠军', '厉害啦', '成功'] },
    { cn: '一只小碗', hold: '身前捧着', en: 'holding a tiny bowl in front of it', keys: ['吃', '饭', '饿', '喂', '饿坏'] },
    { cn: '一颗小灯泡', hold: '头顶悬着', en: 'a tiny light bulb glowing above its head', keys: ['想法', '灵感', '突然', '主意', '想到', '明白'] },
    { cn: '一株小嫩芽', hold: '头顶长着', en: 'a tiny sprout growing out of its head', keys: ['种', '成长', '开始', '发芽', '新'] },
    { cn: '一弯小月亮', hold: '头顶悬着', en: 'a tiny crescent moon resting on its head', keys: ['晚安', '睡', '夜', '梦', '困'] },
    { cn: '一只小风筝', hold: '天上牵着', en: 'holding the string of a tiny kite floating above it', keys: ['风', '放风筝', '天空', '飞', '自由'] },
    { cn: '一块小拼图', hold: '小爪里捧着', en: 'holding a tiny puzzle piece in its paws', keys: ['拼', '谜', '问题', '解决', '推理', '线索'] },
    { cn: '一张小地图', hold: '小爪里摊着', en: 'holding a tiny folded map open in its paws', keys: ['地图', '路', '旅行', '去哪', '出发', '导航'] },
    { cn: '一把小梳子', hold: '小爪里握着', en: 'holding a tiny comb in its paw', keys: ['梳', '头发', '毛', '打理'] },
    { cn: '一个救生圈小旗', hold: '小爪里举着', en: 'holding up a tiny pennant flag on a stick in its paw', keys: ['旗', '比赛', '加油', '出发'] },
    { cn: '一只小篮子', hold: '身前提着', en: 'carrying a tiny woven basket beside it', keys: ['篮子', '野餐', '装', '摘'] },
    { cn: '一块小磨刀石', hold: '小爪里握着', en: 'holding a tiny whetstone in its paw', keys: ['磨', '锋利', '刀', '准备'] },
    { cn: '一把小扇子', hold: '小爪里握着', en: 'holding a tiny fan in its paw', keys: ['扇', '凉快', '热', '空调', '风扇'] },
    { cn: '一枚小硬币', hold: '小爪里攥着', en: 'clenching a tiny shiny coin in its paw', keys: ['钱', '零花钱', '买', '价格', '省'] },
    { cn: '一颗小桃子', hold: '两只小爪捧着', en: 'holding a tiny peach in its paws', keys: ['桃', '水果', '吃', '甜'] },
    { cn: '一个小风筝线轴', hold: '小爪里握着', en: 'holding a tiny spool of string in its paw', keys: ['线', '风筝', '缝', '手工'] },
    { cn: '一朵小雪花', hold: '头顶落着', en: 'a tiny snowflake resting on its head', keys: ['雪', '冬天', '冷', '下雪', '冰'] },
    { cn: '一枚小印章', hold: '小爪里举着', en: 'holding up a tiny red stamp in its paw', keys: ['盖章', '文件', '合同', '签', '证明'] },
    { cn: '一条小围巾', hold: '脖子上围着', en: 'wearing a tiny knitted scarf around its neck', keys: ['围巾', '冷', '冬天', '保暖'] },
    { cn: '一个小背包', hold: '背上背着', en: 'carrying a tiny backpack on its back', keys: ['背包', '出门', '旅行', '装东西', '上学'] },
    { cn: '一串小灯泡', hold: '身上缠着', en: 'wearing a string of tiny warm lights around its body', keys: ['灯', '亮', '电', '装饰', '温暖'] },
    { cn: '一片小羽毛扇', hold: '小爪里握着', en: 'holding a tiny feather fan in its paw', keys: ['扇子', '优雅', '表演'] },
    { cn: '一个小铃铛球', hold: '身前摆着', en: 'a tiny bell on a toy ball placed in front of it', keys: ['玩具', '球', '玩'] },
    { cn: '一本小菜谱', hold: '小爪里捧着', en: 'holding a tiny cookbook in its paws', keys: ['菜谱', '做饭', '煮', '厨房', '烘焙'] },
    { cn: '一顶小渔夫帽', hold: '头顶戴着', en: 'wearing a tiny bucket hat on its head', keys: ['渔夫帽', '遮阳', '钓鱼'] },

    // ---- 「每日造型道具」: 2026-10-28 新增 22 件 ----
    //   ⚠️ 为什么单独一批: 兜底挑道具时只从这批里挑 → 「一块小磨刀石」「一块小砖头」
    //     「一枚小印章」这种日常杂物不会再出现在服饰描述里（用户 2026-10-28 反馈）。
    //   ⚠️ daily: true = 可以被兜底挑中; 旧的 43 件没有这个标记 → 它们只从
    //     「当天记忆里挑出来」那条路出现（用户明确要求"道具服饰应该在记忆里匹配"）。
    //   ⚠️ series = 跟衣服配套用（同一个系列的才搭，见 dailyLookFor）。
    //   ⚠️ keys 一律用【具体的词】，别用单字泛词（吃/玩/睡…）→ 那会让所有人撞同一个道具。
    { cn: '一盒马卡龙', hold: '两只小爪捧着', en: 'holding a small pastel box of macarons in its paws', keys: ['马卡龙', '甜点', '饼干'], series: 'sweet', daily: true },
    { cn: '一块小蛋糕', hold: '两只小爪捧着', en: 'holding a tiny slice of pink strawberry cake in its paws', keys: ['蛋糕', '奶油蛋糕'], series: 'sweet', daily: true },
    { cn: '一支棉花糖', hold: '小爪里举着', en: 'holding up a big fluffy pink marshmallow on a stick in its paw', keys: ['棉花糖', '糖霜'], series: 'sweet', daily: true },
    { cn: '一杯奶昔', hold: '两只小爪捧着', en: 'holding a tall strawberry milkshake with a cherry on top in its paws', keys: ['奶昔', '奶昔杯'], series: 'sweet', daily: true },

    { cn: '一把蕾丝伞', hold: '头顶撑着', en: 'holding up a frilly white lace parasol above its head', keys: ['蕾丝', '阳伞', '洋伞'], series: 'fairy', daily: true },
    { cn: '一顶珍珠冠', hold: '头顶戴着', en: 'wearing a tiny crown strung with pearls on its head', keys: ['珍珠冠', '珍珠'], series: 'fairy', daily: true },
    { cn: '一双水晶鞋', hold: '小爪里捧着', en: 'holding a pair of tiny sparkling crystal slippers in its paws', keys: ['水晶鞋', '水晶'], series: 'fairy', daily: true },
    { cn: '一颗粉钻', hold: '小爪里捧着', en: 'holding a sparkling pink diamond in its paws', keys: ['粉钻', '钻石'], series: 'fairy', daily: true },

    { cn: '一颗小行星', hold: '小爪上托着', en: 'a tiny ringed planet floating just above its paw', keys: ['小行星', '行星', '星球'], series: 'galaxy', daily: true },
    { cn: '一枚彗星尾', hold: '身旁飘着', en: 'a tiny comet with a sparkling icy tail floating beside it', keys: ['彗星', '彗尾'], series: 'galaxy', daily: true },
    { cn: '一枚流星徽章', hold: '小爪里捧着', en: 'holding a glowing shooting-star badge in its paws', keys: ['流星', '流星徽章'], series: 'galaxy', daily: true },
    { cn: '一顶太空盔', hold: '头顶戴着', en: 'wearing a round glass astronaut helmet on its head', keys: ['太空', '宇航', '太空盔'], series: 'galaxy', daily: true },

    { cn: '一把团扇', hold: '小爪里握着', en: 'holding a round silk fan painted with plum blossoms in its paw', keys: ['团扇', '绢扇'], series: 'oriental', daily: true },
    { cn: '一枚玉如意', hold: '小爪里握着', en: 'holding a pale jade ruyi scepter in its paw', keys: ['如意', '玉如意', '玉佩'], series: 'oriental', daily: true },
    { cn: '一盏宫灯', hold: '小爪里提着', en: 'dangling a tiny ornate palace lantern from a string in its paw', keys: ['宫灯', '花灯'], series: 'oriental', daily: true },
    { cn: '一支小毛笔', hold: '小爪里握着', en: 'holding a tiny calligraphy brush with a red tassel in its paw', keys: ['毛笔', '书法', '笔墨'], series: 'oriental', daily: true },

    { cn: '一只小海星', hold: '小爪里捧着', en: 'holding a plump pink starfish in its paws', keys: ['海星'], series: 'ocean', daily: true },
    { cn: '一串珠贝', hold: '小爪里捧着', en: 'holding a string of pearl-like seashells in its paws', keys: ['珠贝', '贝壳'], series: 'ocean', daily: true },
    { cn: '一只水母灯', hold: '身旁飘着', en: 'a tiny glowing jellyfish lantern floating beside it', keys: ['水母', '水母灯'], series: 'ocean', daily: true },

    { cn: '一根小魔杖', hold: '小爪里握着', en: 'holding a tiny star-tipped magic wand in its paw', keys: ['魔杖', '魔法棒'], series: 'magic', daily: true },
    { cn: '一颗许愿星', hold: '身旁飘着', en: 'a glowing wish star floating beside it', keys: ['许愿', '许愿星'], series: 'magic', daily: true },
    { cn: '一只精灵灯', hold: '小爪里提着', en: 'dangling a tiny glowing fairy lantern from a string in its paw', keys: ['精灵', '精灵灯'], series: 'magic', daily: true },

    // ---- 第二批（2026-10-28 补）: 每日造型道具 22 → 40 件 ----
    { cn: '一只甜甜圈', hold: '小爪里捧着', en: 'holding a pink frosted doughnut with rainbow sprinkles in its paws', keys: ['甜甜圈', '糖霜圈'], series: 'sweet', daily: true },
    { cn: '一块提拉米苏', hold: '小爪里捧着', en: 'holding a slice of tiramisu dusted with cocoa in its paws', keys: ['提拉米苏', '提拉米苏块'], series: 'sweet', daily: true },
    { cn: '一支甜筒', hold: '小爪里举着', en: 'holding up a melting pastel ice cream cone in its paw', keys: ['雪糕', '冰淇淋', '甜筒'], series: 'sweet', daily: true },

    { cn: '一只独角兽角', hold: '小爪里捧着', en: 'holding a tiny spiraled unicorn horn in its paws', keys: ['独角兽', '独角兽角'], series: 'fairy', daily: true },
    { cn: '一顶花冠', hold: '头顶戴着', en: 'wearing a wreath of tiny pink roses on its head', keys: ['花冠', '玫瑰冠'], series: 'fairy', daily: true },
    { cn: '一把仙女棒', hold: '小爪里握着', en: 'holding a tiny star-tipped fairy wand in its paw', keys: ['仙女棒', '仙杖'], series: 'fairy', daily: true },

    { cn: '一台小火箭', hold: '小爪里举着', en: 'holding up a tiny toy rocket ship in its paw', keys: ['飞行器', '小火箭', '火箭'], series: 'galaxy', daily: true },
    { cn: '一张星图', hold: '小爪里摊着', en: 'holding a tiny glowing star map scroll open in its paws', keys: ['星图', '星海图'], series: 'galaxy', daily: true },
    { cn: '一枚陨石', hold: '小爪里捧着', en: 'holding a smooth glowing meteorite in its paws', keys: ['陨石', '陨石块'], series: 'galaxy', daily: true },

    { cn: '一枚香囊', hold: '小爪里捧着', en: 'holding a tiny embroidered silk sachet in its paws', keys: ['香囊', '荷包', '香包'], series: 'oriental', daily: true },
    { cn: '一枚玉坠', hold: '脖子上挂着', en: 'wearing a pale jade pendant on a red cord around its neck', keys: ['吊坠', '平安扣', '玉坠'], series: 'oriental', daily: true },
    { cn: '一面小铜镜', hold: '小爪里握着', en: 'holding a tiny round bronze mirror in its paw', keys: ['铜镜', '小镜子', '镜子'], series: 'oriental', daily: true },

    { cn: '一只海螺号', hold: '小爪里举着', en: 'holding up a tiny spiral conch shell in its paw', keys: ['海螺', '螺号'], series: 'ocean', daily: true },
    { cn: '一朵小水花', hold: '身旁飘着', en: 'a tiny crown of ocean foam floating beside it', keys: ['水花', '浪花', '泡沫'], series: 'ocean', daily: true },
    { cn: '一只小螃蟹', hold: '小爪里夹着', en: 'clamping a tiny cute pink crab in its paw', keys: ['螃蟹', '小螃蟹', '蟹钳'], series: 'ocean', daily: true },

    { cn: '一顶睡帽', hold: '头顶戴着', en: 'wearing a floppy striped nightcap on its head', keys: ['睡帽', '夜帽', '尖顶睡帽'], series: 'magic', daily: true },
    { cn: '一只许愿瓶', hold: '小爪里捧着', en: 'holding a tiny glass wishing bottle with a cork in its paws', keys: ['许愿瓶', '玻璃瓶'], series: 'magic', daily: true },
    { cn: '一颗幸运珠', hold: '小爪里捧着', en: 'holding a tiny four-leaf clover charm in its paws', keys: ['幸运珠', '四叶草', '幸运草'], series: 'magic', daily: true }
  ];

  // ⚠️【2026-10-28 用户实测】「所有用户的宠物服饰描述都是拿个小碗一双白手套」
  //   真因: 关键词表里有一批【泛词】—— 吃/饭/饿/喝/玩/睡/冷/热/甜/新/家/门/水…
  //   谁的一天里都会冒出"吃了饭""今天很热""有点累" → 全都命中「一只小碗」，
  //   而原来的同分排序还按【中文名】排 → 全网第一个都是小碗。
  //   → 泛词命中【不算数】；一个意象都没命中具体词就不采用 → 改走【天+种子】兜底，
  //     每人每天都不一样。
  //   ⚠️ 别改成"关键词要两个字以上"!「听了一首歌」的"歌"、「读了一本书」的"书/读"
  //     都是单字，可那恰恰是最该命中的 → 判据是【这个词泛不泛】，不是【词长】。
  const GENERIC_ICON_KEYS = new Set([
    // 吃喝（人人每天都有 → 全体小碗/全体热饮）
    '吃', '饭', '饿', '喂', '喝',
    // 日常动作
    '玩', '穿', '衣服', '穿搭', '搭配', '睡', '困', '梦', '夜',
    // 身体 / 天气 / 口味 泛词
    '冷', '热', '甜', '亮', '新', '轻', '飘', '飞', '水',
    // 家 / 杂物 / 花钱
    '门', '家', '锁', '装', '记录', '拍', '签', '买', '省', '好吃'
  ]);

  /**
   * 「每日造型道具」池（2026-10-28）
   *   = ICON_LIBRARY 里标了 daily 的那一批（22 件华丽款）
   *   兜底挑道具时【只】从这里挑 → 日常杂物（磨刀石/砖头/印章…）不会出现在服饰描述里。
   */
  const DAILY_ICONS = ICON_LIBRARY.filter(x => x.daily);

  // 聊天里提到什么 → 也算今天经历的一部分（关键词表，想加随时加）
  const CHAT_KEYWORD_FEATURES = [
    { keys: ['歌', '音乐', '唱', '旋律', '耳机', '单曲'], feature: 'listening' },
    { keys: ['电影', '剧', '追剧', '片'], feature: 'watching' },
    { keys: ['书', '读完', '看完', '小说'], feature: 'reading' },
    { keys: ['吃', '饿', '饭', '奶茶', '零食'], feature: 'feeding' },
    { keys: ['游戏', '段位', '上分'], feature: 'playing' },
    { keys: ['困', '睡', '晚安', '熬夜'], feature: 'idle' },
    { keys: ['天气', '太阳', '下雨', '好热', '好冷'], feature: 'idle' }
  ];

  // 生图审美锁：不管抽到什么组合，都不许画出恐怖谷 / 写实动物
  const ART_STYLE_LOCK = 'chibi, round and soft, big sparkly eyes, pastel candy colors, '
    + 'cute fantasy creature, plush rounded shapes, friendly and gentle expression, '
    + 'clean simple background, full body, game art style';

  // 羽化（终形态）专属的「绚丽」词条 —— 【用户原话 2026-10-25】「羽化以后要绚丽」
  // ⚠️ 必须在 ART_STYLE_LOCK【之后】加：lock 里是「圆润可爱」，绚丽是「更华丽」，
  //   两者不冲突（华丽 ≠ 写实凶猛），但要保证 Q 版化不被冲掉。
  const DIVINE_STYLE_LOCK = 'ornate and luminous, jewel-toned accents, glowing filigree, '
    + 'radiant sparkling aura, still chibi and adorable';

  // 「穿搭」—— 用户 2026-10-28 原话：
  //   「这个服装系统到底都有些什么衣服，能不能搞点炫丽可爱的服装库，
  //     像奇迹暖暖那样的娃衣一堆堆，一天一个造型？」
  //
  //   ⚠️【为什么重做】原来只有 **20 件**，而且大半是日常款（草帽/西装/围裙/袜子/眼镜/雨衣/
  //     水壶/溜冰鞋/小旗子/白手套）→ 不炫丽不可爱；而且 200 只宠物平均每 10 只就撞同一件，
  //     最热的一件 16/200 → "白手套"这种天天见。
  //
  //   现在 **72 件**，按 6 个系列（每系 12 件）：
  //     sweet 甜品 / fairy 童话 / galaxy 星际 / oriental 国风 / ocean 海洋 / magic 魔法萌
  //
  //   ⚠️ 约定：
  //     · cn 一律以「的」结尾 —— todayLookCn 会拼成"一把小扇子、穿着xx的"，
  //       结尾没「的」它才会补一个，别拼出「的的」。
  //     · en 是给【生图模型】看的画面描述 → 要具体到颜色/材质/细节，
  //       写太笼统模型画不出来（这跟 ICON_LIBRARY 的 en 是同一个道理）。
  //     · series 用来做【衣服和道具配套】：兜底挑道具时优先挑同一个系列的（见 dailyLookFor）。
  // ⚠️【2026-10-29 用户实测】「鹦鹉只有徽章，没有新衣服」。
  //   上面那 72 件里, 鸟穿不了一批(草莓裙/小熊睡衣/绣花鞋/芭蕾舞鞋/长袜/围裙…)，
  //   还有两件是「胸口别个小东西」(薄荷糖/珍珠胸针) → 画出来就是一枚徽章。
  //   → 鹦鹉单独一套【鸟穿得上的衣服】: 领结/帽/围巾/斗篷/皇冠/花环/背带/头饰…
  //   series 沿用那 6 个系列 → 兜底挑道具时还是「衣服和道具配套」。
  const PARROT_OUTFITS = [
    { cn: '围着奶油领结、戴着小饼干帽和系着白缎带的', en: 'wearing a big fluffy cream bow tie, a puffy cookie hat and a white ribbon', series: 'sweet' },
    { cn: '套着草莓小围兜、围着奶油色小围巾和戴着小花环的', en: 'wearing a red strawberry bib, a cream scarf and a wreath of tiny flowers', series: 'sweet' },
    { cn: '戴着珍珠小皇冠、围着蕾丝领巾和肩披小斗篷的', en: 'wearing a pearl crown, a white lace ruffled collar and a tiny cape over its shoulders', series: 'sweet' },
    { cn: '背着喷气小背包、戴着小宇航头盔和围着流星小围巾的', en: 'wearing a tiny silver jetpack backpack, a small astronaut helmet and a shooting-star scarf', series: 'sweet' },
    { cn: '系着竹叶小腰封、戴着竹斗笠和围着红绸小披帛的', en: 'wearing a bamboo-pattern sash, a woven conical hat and a red silk shawl', series: 'sweet' },
    { cn: '簪着点翠小发簪、系着小腰封和披着淡青小披帛的', en: 'wearing a kingfisher-feather hairpin, a slim sash and a pale blue silk shawl', series: 'fairy' },
    { cn: '戴着贝壳发夹、围着浪花小围巾和套着救生圈的', en: 'wearing a seashell hair clip, a foamy wave scarf and a striped swim ring', series: 'fairy' },
    { cn: '戴着兔耳兜帽、围着星星小披肩和背着魔法小书包的', en: 'wearing a bunny-ear hood, a starry knitted shawl and a starry spellbook backpack', series: 'fairy' },
    { cn: '戴着巫师尖帽、系着小格纹领结和披着小斗篷的', en: 'wearing a pointed purple wizard hat, a tiny plaid bow tie and a little cape', series: 'fairy' },
    { cn: '戴着荷叶边小帽、系着奶油领结和围着薄荷小围巾的', en: 'wearing a soft hat with a ruffled brim, a cream bow tie and a mint scarf', series: 'fairy' },
    { cn: '套着小雨衣、戴着雨帽和系着白色小围巾的', en: 'wearing a tiny yellow raincoat, a rain hood and a white scarf', series: 'galaxy' },
    { cn: '系着小扣马甲、戴着小饼干帽和围着小毛线围巾的', en: 'wearing a little buttoned top, a cookie hat and a tiny knitted scarf', series: 'galaxy' },
    { cn: '围着星星小围脖、戴着星星小发箍和披着小斗篷的', en: 'wearing a soft star-printed scarf, a star headband and a little cape', series: 'galaxy' },
    { cn: '戴着珊瑚小花环、系着缎带小领结和套着奶油小围兜的', en: 'wearing a coral flower wreath, a satin bow tie and a cream bib', series: 'galaxy' },
    { cn: '围着海盐色小围巾、戴着贝壳小发夹和背着蓝小书包的', en: 'wearing a sea-salt scarf, a shell hair clip and a little blue backpack', series: 'galaxy' },
    { cn: '戴着薄荷小荷叶帽、围着白蕾丝领巾和系着粉缎带的', en: 'wearing a mint ruffled hat, a white lace collar and a pink satin ribbon', series: 'oriental' },
    { cn: '披着极光小纱、戴着星星小发箍和系着白缎带的', en: 'wearing a shimmering aurora shawl, a star headband and a white satin ribbon', series: 'oriental' },
    { cn: '戴着红缨小帽、系着竹叶小腰封和围着淡青小披帛的', en: 'wearing a red-tasseled cap, a bamboo-pattern sash and a pale blue shawl', series: 'oriental' },
    { cn: '套着草莓小围兜、系着棒棒糖丝带和戴着小饼干帽的', en: 'wearing a strawberry bib, a lollipop ribbon and a little cookie hat', series: 'oriental' },
    { cn: '围着蕾丝小领巾、背着喷气小背包和戴着小花环的', en: 'wearing a white lace ruffled collar, a tiny jetpack backpack and a flower wreath', series: 'oriental' },
    { cn: '系着奶油小领结、披着天鹅绒小斗篷和戴着小花环的', en: 'wearing a cream bow tie, a plush velvet cape and a wreath of tiny flowers', series: 'ocean' },
    { cn: '戴着竹斗笠、围着竹叶小腰封和系着小铃铛腰坠的', en: 'wearing a woven bamboo hat, a bamboo-pattern sash and a tiny bell charm', series: 'ocean' },
    { cn: '围着浪花小围巾、簪着贝壳小发簪和套着救生圈的', en: 'wearing a foamy wave scarf, a shell hairpin and a striped swim ring', series: 'ocean' },
    { cn: '戴着兔耳兜帽、系着星星小领结和披着小斗篷的', en: 'wearing a bunny-ear hood, a star bow tie and a little cape', series: 'ocean' },
    { cn: '戴着圆形小潜水镜、系着海蓝小领结和背着蓝小书包的', en: 'wearing a round teal diving mask, a sea-blue bow tie and a little blue backpack', series: 'magic' },
    { cn: '围着薄荷小围巾、戴着小饼干帽和系着粉缎带的', en: 'wearing a mint scarf, a cookie hat and a pink satin ribbon', series: 'magic' },
    { cn: '披着星星小披肩、戴着紫尖帽和系着黄缎带的', en: 'wearing a starry knitted shawl, a pointed purple hat and a yellow satin ribbon', series: 'magic' },
    { cn: '戴着奶油小皇冠、围着珊瑚色小围巾和背着星星小书包的', en: 'wearing a cream crown, a coral scarf and a starry little backpack', series: 'magic' },
  ];
  const BEAST_OUTFITS = [
    // ---- 甜品系 sweet ----
    { cn: '穿着草莓背带裙、系着奶油蝴蝶结和套着奶泡长袜的', en: 'wearing a red strawberry pinafore dress, a cream satin bow tie and long cream whipped-cream socks', series: 'sweet' },
    { cn: '穿着粉彩背带裤、围着小毛线围巾和戴着小圆帽的', en: 'wearing pastel rainbow dungarees, a tiny knitted scarf and a round wool hat', series: 'sweet' },
    { cn: '穿着奶油色背带裙、系着缎面小领结和穿着小白鞋的', en: 'wearing a cream pinafore dress over a white shirt, a satin bow tie and tiny white shoes', series: 'sweet' },
    { cn: '穿着草莓小围兜、围着棒棒糖花边小围巾和套着奶泡长袜的', en: 'wearing a red strawberry bib, a lollipop-patterned scarf and whipped-cream socks', series: 'sweet' },
    { cn: '穿着白泡泡袖小衬衫、围着格纹小围裙和系着焦糖色腰带的', en: 'wearing a white blouse with big puffed sleeves, a gingham apron and a caramel belt', series: 'sweet' },
    { cn: '穿着焦糖色小背心、套着草莓粉小棉袄和戴着小手套的', en: 'wearing a caramel knitted vest under a padded pink strawberry-print jacket, with little mittens', series: 'sweet' },
    { cn: '穿着热可可色毛衣、围着小毛线围巾和戴着小手套的', en: 'wearing a soft cocoa-brown knitted sweater, a tiny knitted scarf and little mittens', series: 'sweet' },
    { cn: '穿着草莓粉小棉袄、系着奶油蝴蝶结和套着奶泡长袜的', en: 'wearing a padded pink strawberry-print jacket, a cream bow tie and whipped-cream socks', series: 'sweet' },
    { cn: '穿着粉彩色小雨衣、套着奶泡长袜和穿着小黄靴的', en: 'wearing a pastel pink raincoat, cream socks and tiny yellow boots', series: 'sweet' },
    { cn: '穿着奶油色背带裙、围着草莓小围兜和戴着小饼干帽的', en: 'wearing a cream pinafore dress, a strawberry bib and a little cookie hat', series: 'sweet' },
    { cn: '穿着草莓泡泡袖连衣裙、套着奶泡长袜和穿着小皮鞋的', en: 'wearing a red strawberry dress with puffed sleeves, whipped-cream socks and tiny leather shoes', series: 'sweet' },
    { cn: '穿着巧克力色小背心、围着奶油色围裙和系着薄荷绿丝带的', en: 'wearing a chocolate-brown vest, a cream apron and a mint-green ribbon', series: 'sweet' },
    { cn: '穿着马卡龙色背带裙、系着棉花糖小领结和套着奶泡长袜的', en: 'wearing a pastel macaron pinafore dress, a marshmallow bow tie and whipped-cream socks', series: 'sweet' },
    { cn: '穿着热可可色开衫和白衬衫、系着奶油小领结的', en: 'wearing a cocoa-brown cardigan, a white shirt and a cream bow tie', series: 'sweet' },
    { cn: '穿着奶油色小斗篷、系着草莓小围兜和戴着小手套的', en: 'wearing a tiny cream cape, a strawberry bib and little mittens', series: 'sweet' },
    { cn: '穿着草莓背带裙、围着小毛线围巾和穿着小白鞋的', en: 'wearing a red strawberry pinafore dress, a tiny knitted scarf and tiny white shoes', series: 'sweet' },

    // ---- 童话系 fairy ----
    { cn: '穿着蕾丝长裙、戴着珍珠小皇冠和套着白色小袜子的', en: 'wearing a long white lace princess dress, a pearl crown and white socks', series: 'fairy' },
    { cn: '穿着蓬蓬纱裙、系着缎面蝴蝶结和穿着芭蕾舞鞋的', en: 'wearing a puffy layered tulle dress, a satin ribbon collar and tiny ballet shoes', series: 'fairy' },
    { cn: '穿着荷叶边睡裙、披着天鹅绒小斗篷和戴着小手套的', en: 'wearing a frilly satin nightgown, a plush velvet cape and little mittens', series: 'fairy' },
    { cn: '穿着白衬衫背带裙、系着缎面蝴蝶结和戴着小花环的', en: 'wearing a white shirt under a soft pinafore dress, a satin ribbon and a flower wreath', series: 'fairy' },
    { cn: '穿着水晶鞋、披着蕾丝小披肩和戴着小圆帽的', en: 'wearing tiny crystal slippers, a frilly lace shawl and a round hat', series: 'fairy' },
    { cn: '穿着淡粉纱裙、戴着绣花小手套和系着珍珠小腰带的', en: 'wearing a pale pink tulle dress, embroidered lace gloves and a pearl-beaded belt', series: 'fairy' },
    { cn: '穿着淡粉小纱裙、戴着星星发箍和穿着粉纱小凉鞋的', en: 'wearing a pale pink tulle dress, a star headband and tiny pink sandals', series: 'fairy' },
    { cn: '穿着薰衣草色纱裙、系着珍珠小腰带和戴着小手套的', en: 'wearing a lavender tulle dress, a pearl-beaded belt and little mittens', series: 'fairy' },
    { cn: '穿着白色小围裙、系着蕾丝领结和穿着小玛丽珍鞋的', en: 'wearing a white pinafore apron, a lace bow tie and tiny mary-jane shoes', series: 'fairy' },
    { cn: '穿着薄荷绿背带裙、戴着绣花小手套和系着缎面小领结的', en: 'wearing a mint-green pinafore dress, embroidered lace gloves and a satin bow tie', series: 'fairy' },
    { cn: '穿着泡泡袖小洋装、围着蕾丝小领巾和套着白色小袜子的', en: 'wearing a puffy-sleeved party dress, a lace ruffled collar and white socks', series: 'fairy' },
    { cn: '穿着粉白背带裙、别着珍珠小胸针和穿着小皮鞋的', en: 'wearing a pink-and-white pinafore dress, a pearl brooch and tiny leather shoes', series: 'fairy' },
    { cn: '穿着奶油色针织开衫、系着缎面蝴蝶结和围着淡粉小围巾的', en: 'wearing a cream knitted cardigan, a satin ribbon and a pale pink scarf', series: 'fairy' },
    { cn: '穿着浅紫纱裙、戴着珍珠小皇冠和系着白缎带的', en: 'wearing a light purple tulle dress, a pearl crown and a white satin ribbon', series: 'fairy' },
    { cn: '穿着白背带裙、系着蕾丝围兜和穿着小皮鞋的', en: 'wearing a white pinafore dress, a lace bib and tiny leather shoes', series: 'fairy' },
    { cn: '穿着淡紫小斗篷、戴着绣花小手套和系着缎面小腰带的', en: 'wearing a lavender cape, embroidered lace gloves and a satin belt', series: 'fairy' },

    // ---- 星际系 galaxy ----
    { cn: '穿着银河长裙、戴着宇航头盔和套着白色小袜子的', en: 'wearing a long swirling galaxy dress, a round astronaut helmet and white socks', series: 'galaxy' },
    { cn: '穿着宇宙连体衣、围着流星小围巾和戴着小手套的', en: 'wearing a starry navy space onesie, a shooting-star scarf and little mittens', series: 'galaxy' },
    { cn: '穿着宇航连体服、套着星尘小靴子和戴着小头盔的', en: 'wearing a padded astronaut flight suit, starry boots and a small helmet', series: 'galaxy' },
    { cn: '穿着流星雨亮片长裙、披着星光小斗篷和戴着小手套的', en: 'wearing a long sequin gown scattered with shooting stars, a starry cape and little mittens', series: 'galaxy' },
    { cn: '穿着星星印花卫衣、系着银河小腰带和套着条纹小袜子的', en: 'wearing a soft hoodie printed with tiny stars, a galaxy belt and striped socks', series: 'galaxy' },
    { cn: '穿着星云渐变小裙、戴着星星小发夹和穿着小皮鞋的', en: 'wearing a little dress fading from violet to blue like a nebula, a star hair clip and tiny shoes', series: 'galaxy' },
    { cn: '穿着月牙图案睡衣、披着极光小纱和戴着小手套的', en: 'wearing soft pyjamas printed with crescent moons, an aurora shawl and little mittens', series: 'galaxy' },
    { cn: '穿着星尘背带裤、戴着小宇航头盔和套着白袜子的', en: 'wearing starry dungarees, a small astronaut helmet and white socks', series: 'galaxy' },
    { cn: '穿着夜光条纹睡衣、系着星星小领结和穿着毛绒小拖鞋的', en: 'wearing soft pyjamas with glowing stripes, a star bow tie and fluffy little slippers', series: 'galaxy' },
    { cn: '穿着流星雨小雨衣、套着白色小袜子和穿着小黄靴的', en: 'wearing a tiny raincoat printed with shooting stars, white socks and small yellow boots', series: 'galaxy' },
    { cn: '穿着亮片小披肩、围着小围巾和戴着小手套的', en: 'wearing a tiny sequined shawl, a small scarf and little mittens', series: 'galaxy' },
    { cn: '穿着星轨背带裙、戴着彗尾小发夹和套着深蓝小袜子的', en: 'wearing a star-trail pinafore dress, a comet-tail hair clip and deep blue socks', series: 'galaxy' },
    { cn: '穿着太空格子连体衣、系着星星小领结和套着白袜子的', en: 'wearing a navy plaid space onesie, a star bow tie and white socks', series: 'galaxy' },
    { cn: '穿着银河小背心、围着流星围巾和套着星星小袜子的', en: 'wearing a galaxy-print vest, a shooting-star scarf and star-patterned socks', series: 'galaxy' },
    { cn: '穿着彗尾亮片长裙、披着星光小斗篷和戴着小手套的', en: 'wearing a long comet-tail sequin dress, a starry cape and little mittens', series: 'galaxy' },
    { cn: '穿着星星格纹背带裤、戴着宇航小帽和穿着小靴子的', en: 'wearing star-checked dungarees, a small space cap and tiny boots', series: 'galaxy' },

    // ---- 国风系 oriental ----
    { cn: '穿着绣花汉服、系着祥云腰封和穿着绣花小鞋的', en: 'wearing a traditional embroidered hanfu robe, an auspicious-cloud sash and tiny embroidered shoes', series: 'oriental' },
    { cn: '穿着团花旗袍、簪着点翠发簪和套着绣花小袜子的', en: 'wearing a red qipao with round floral patterns, a kingfisher hairpin and embroidered socks', series: 'oriental' },
    { cn: '穿着红色立领小褂、系着盘扣腰封和穿着绣花小鞋的', en: 'wearing a red mandarin-collar jacket, a knotted-button sash and tiny embroidered shoes', series: 'oriental' },
    { cn: '穿着小肚兜、围着红绸小披帛和簪着点翠发簪的', en: 'wearing a traditional belly band, a red silk shawl and a kingfisher-feather hairpin', series: 'oriental' },
    { cn: '穿着青色对襟小衫、系着祥云腰带和戴着红缨小帽的', en: 'wearing a teal cross-collar shirt, an auspicious-cloud belt and a red-tasseled cap', series: 'oriental' },
    { cn: '穿着盘扣小马甲、围着小肚兜和戴着小虎头帽的', en: 'wearing a little knotted-button vest, a belly band and a tiger-head hood', series: 'oriental' },
    { cn: '穿着绣花小棉袄、系着盘扣腰封和穿着虎头小鞋的', en: 'wearing a padded floral cotton jacket, a knotted-button sash and tiny tiger-head shoes', series: 'oriental' },
    { cn: '穿着明黄小圆领袍、戴着竹斗笠和系着淡青腰带的', en: 'wearing a bright yellow round-collar robe, a bamboo conical hat and a pale blue belt', series: 'oriental' },
    { cn: '穿着月白云纹小袍、围着小肚兜和簪着金簪的', en: 'wearing a moon-white cloud-pattern robe, a belly band and a golden hairpin', series: 'oriental' },
    { cn: '穿着绛红对襟小衫、系着绣花香囊腰坠和穿着绣花小鞋的', en: 'wearing a crimson cross-collar shirt, an embroidered sachet at the waist and tiny embroidered shoes', series: 'oriental' },
    { cn: '穿着藕荷色小褙子、围着小肚兜和戴着金丝小发钗的', en: 'wearing a lilac open jacket, a belly band and a thin golden hairpin', series: 'oriental' },
    { cn: '穿着米色小袍、系着墨绿腰封和戴着小虎头帽的', en: 'wearing a beige robe, a dark green sash and a tiger-head hood', series: 'oriental' },
    { cn: '穿着红色小肚兜、围着金线小围裙和戴着小虎头帽的', en: 'wearing a red belly band, a gold-embroidered apron and a tiger-head hood', series: 'oriental' },
    { cn: '穿着青色窄袖小袍、系着玉佩腰绦和穿着绣花小鞋的', en: 'wearing a teal narrow-sleeved robe, a jade waist pendant and tiny embroidered shoes', series: 'oriental' },
    { cn: '穿着粉色缠枝小袄、围着小肚兜和簪着珠花小簪的', en: 'wearing a pink blossom-embroidered jacket, a belly band and a pearl-flower hairpin', series: 'oriental' },
    { cn: '穿着玄色小圆领袍、戴着红缨小帽和系着金线腰封的', en: 'wearing a dark round-collar robe, a red-tasseled cap and a gold-thread sash', series: 'oriental' },

    // ---- 海洋系 ocean ----
    { cn: '穿着水母纱裙、围着浪花小围巾和套着白色小袜子的', en: 'wearing a translucent glowing jellyfish dress, a foamy wave scarf and white socks', series: 'ocean' },
    { cn: '穿着小鲸鱼连体泳衣、戴着海玻璃珠项链和小凉鞋的', en: 'wearing a little whale-patterned swimsuit, a sea-glass bead necklace and tiny sandals', series: 'ocean' },
    { cn: '穿着小渔夫背带裤、围着小海星小围巾和套着白袜子的', en: 'wearing little fisher dungarees, a starfish-patterned scarf and white socks', series: 'ocean' },
    { cn: '穿着海星图案小雨衣、套着白袜子和穿着小黄靴的', en: 'wearing a tiny raincoat printed with starfish, white socks and small yellow boots', series: 'ocean' },
    { cn: '穿着珊瑚色针织开衫、系着贝壳扣腰带和穿着小凉鞋的', en: 'wearing a coral-pink knitted cardigan, a shell-button belt and tiny sandals', series: 'ocean' },
    { cn: '穿着浪花条纹小裙、戴着海玻璃珠项链和小贝壳发夹的', en: 'wearing a wave-striped little dress, a sea-glass bead necklace and a shell hair clip', series: 'ocean' },
    { cn: '穿着泡泡纱小罩衫、围着海藻色小围巾和套着白袜子的', en: 'wearing a frothy tulle blouse, a seaweed-green scarf and white socks', series: 'ocean' },
    { cn: '穿着海蓝小背带裙、戴着贝壳发夹和系着珍珠小腰带的', en: 'wearing a sea-blue pinafore dress, a shell hair clip and a pearl belt', series: 'ocean' },
    { cn: '穿着海藻小斗篷、围着小海星围巾和套着蓝条纹小袜子的', en: 'wearing a seaweed-green cape, a small starfish scarf and blue-striped socks', series: 'ocean' },
    { cn: '穿着白色小围裙、系着海蓝小腰带和穿着小凉鞋的', en: 'wearing a white pinafore apron, a sea-blue belt and tiny sandals', series: 'ocean' },
    { cn: '穿着水波纹小连体衣、戴着小圆帽和套着白袜子的', en: 'wearing a soft wave-pattern onesie, a round hat and white socks', series: 'ocean' },
    { cn: '穿着珊瑚粉小罩衫、围着泡泡纱小围裙和戴着小贝壳发夹的', en: 'wearing a coral-pink blouse, a frothy tulle apron and a little shell hair clip', series: 'ocean' },
    { cn: '穿着浪花背带裙、系着海星小腰带和穿着小皮鞋的', en: 'wearing a wave-print pinafore dress, a starfish belt and tiny leather shoes', series: 'ocean' },
    { cn: '穿着浅蓝小浴袍、围着小海藻围巾和套着白袜子的', en: 'wearing a pale blue bathrobe, a seaweed scarf and white socks', series: 'ocean' },
    { cn: '穿着海星背带裤、戴着小贝壳发夹和套着蓝袜子的', en: 'wearing starfish dungarees, a little shell hair clip and blue socks', series: 'ocean' },
    { cn: '穿着珊瑚小洋装、系着海玻璃珠项链和穿着小凉鞋的', en: 'wearing a coral party dress, a sea-glass bead necklace and tiny sandals', series: 'ocean' },

    // ---- 魔法萌系 magic ----
    { cn: '穿着小熊睡衣、戴着猫耳帽和套着星星小袜子的', en: 'wearing a fuzzy teddy-bear onesie, a soft cat-ear hat and star-patterned socks', series: 'magic' },
    { cn: '穿着恐龙连体衣、系着星星小领结和穿着毛绒小拖鞋的', en: 'wearing a mint-green dinosaur onesie, a star bow tie and fluffy little slippers', series: 'magic' },
    { cn: '穿着泰迪背带裤、围着小毛线围巾和戴着小熊手套的', en: 'wearing teddy-bear dungarees, a tiny knitted scarf and little bear mittens', series: 'magic' },
    { cn: '穿着泡泡袖小裙、戴着兔耳兜帽和套着星星小袜子的', en: 'wearing a dress with enormous puffed sleeves, a bunny-ear hood and star-patterned socks', series: 'magic' },
    { cn: '穿着小魔女格纹裙、系着星星小领结和穿着小皮鞋的', en: 'wearing a purple plaid witch dress, a star bow tie and tiny leather shoes', series: 'magic' },
    { cn: '穿着云朵图案睡衣、披着星星小毯和戴着小手套的', en: 'wearing soft pyjamas printed with tiny clouds, a starry blanket and little mittens', series: 'magic' },
    { cn: '穿着水晶纱罩裙、戴着小星星发夹和套着白色小袜子的', en: 'wearing a gauzy tulle dress dotted with tiny crystal beads, a star hair clip and white socks', series: 'magic' },
    { cn: '穿着星星印花卫衣、系着星星小腰带和套着长袜子的', en: 'wearing a soft hoodie printed with tiny stars, a star belt and long socks', series: 'magic' },
    { cn: '穿着紫色小斗篷、戴着巫师尖帽和系着缎带小腰带的', en: 'wearing a little purple cape, a pointed wizard hat and a ribbon belt', series: 'magic' },
    { cn: '穿着泡泡小雨衣、套着彩虹小袜子和穿着小黄靴的', en: 'wearing a puffy translucent raincoat, rainbow socks and tiny yellow boots', series: 'magic' },
    { cn: '穿着米色小开衫、系着星星小领结和套着长袜子的', en: 'wearing a beige knitted cardigan, a star bow tie and long socks', series: 'magic' },
    { cn: '穿着小熊背带裙、戴着猫耳帽和穿着小皮鞋的', en: 'wearing a teddy-bear pinafore dress, a cat-ear hat and tiny leather shoes', series: 'magic' },
    { cn: '穿着星星格纹小裙、围着小毛线围巾和戴着小手套的', en: 'wearing a star-checked little dress, a tiny knitted scarf and little mittens', series: 'magic' },
    { cn: '穿着星尘小卫衣、系着星星小领结和穿着小绒靴的', en: 'wearing a stardust hoodie, a star bow tie and tiny plush boots', series: 'magic' },
    { cn: '穿着兔耳小睡衣、戴着猫耳帽和套着星星小袜子的', en: 'wearing bunny-ear pyjamas, a cat-ear hat and star-patterned socks', series: 'magic' },
    { cn: '穿着水晶小背心裙、披着星星小披肩和戴着小手套的', en: 'wearing a beaded tulle pinafore dress, a starry shawl and little mittens', series: 'magic' },

  ];
  const BEAST_PALETTES = [
    { cn: '粉红', en: 'bubblegum pink' },
    { cn: '奶油', en: 'warm cream' },
    { cn: '蜜橘', en: 'bright tangerine' },
    { cn: '薄荷绿', en: 'fresh mint green' },
    { cn: '湖蓝', en: 'clear lake blue' },
    { cn: '樱花粉', en: 'sakura pink' },
    { cn: '莓紫', en: 'deep berry purple' },
    { cn: '奶咖', en: 'milky coffee brown' },
    { cn: '雾灰蓝', en: 'misty grey-blue' },
    { cn: '柠檬黄', en: 'bright lemon yellow' },
    { cn: '天青', en: 'pale sky blue' },
    { cn: '玫瑰金', en: 'rose gold' },
    { cn: '抹茶绿', en: 'matcha green' },
    { cn: '淡珊瑚', en: 'soft coral' },
    { cn: '可可棕', en: 'cocoa brown' },
    { cn: '雪白', en: 'snowy white' }
  ];

  // 老版本只有 4 个固定幻兽（老数据还在库里，得继续认、继续能生图）
  const LEGACY_IDENTITY_NAMES = ['月光绒兽', '森林长耳兽', '星尘角兽', '潮汐软鳞兽'];
  const LEGACY_PALETTES = ['奶油银白', '青绿蜜金', '莓紫暖灰', '湖蓝珊瑚'];
  // 幻兽身份/配色的英文说法（生图提示词是英文的，别把中文塞进去）
  const LEGACY_IDENTITY_EN = {
    '月光绒兽': 'a moonlit silver-white fuzz beast',
    '森林长耳兽': 'a forest long-eared fuzz beast',
    '星尘角兽': 'a stardust horned fuzz beast',
    '潮汐软鳞兽': 'a tide-pool soft-scaled fuzz beast'
  };
  const LEGACY_PALETTE_EN = {
    '奶油银白': 'creamy silver-white fur',
    '青绿蜜金': 'jade-green and honey-gold fur',
    '莓紫暖灰': 'berry-purple and warm grey fur',
    '湖蓝珊瑚': 'lake-blue and coral fur'
  };

  // ============================================================
  // 鹦鹉品种库（挑的都是羽色艳丽的；非洲灰那种灰不拉几的没放进来）
  // 【colorEn 直接进生图提示词, 改的时候别把配色写错】
  // 【note 是给 AI 看的一句话性格, 会拼进 {{petNestContext}}】
  // ============================================================
  const PARROT_BREEDS = [
    {
      key: 'sun_conure', label: '金太阳鹦鹉', en: 'sun conure parrot',
      colorCn: '一身金灿灿的橙黄羽毛',
      colorEn: 'a brilliant golden-orange body with sun-yellow wing tips',
      note: '安静粘人，最爱贴着肩膀待着'
    },
    {
      key: 'jenday', label: '太阳锥尾鹦鹉', en: 'jenday conure parrot',
      colorCn: '翠绿身子、明黄头顶、橙红肚皮',
      colorEn: 'a vivid green body, bright yellow head and warm orange belly',
      note: '胆大爱闹，是家里的小喇叭'
    },
    {
      key: 'lovebird', label: '牡丹鹦鹉', en: 'peach-faced lovebird parrot',
      colorCn: '翠绿身子配一张桃红小脸',
      colorEn: 'a bright green body with a rosy peach-red face',
      note: '黏人爱照镜子，成双养最开心'
    },
    {
      key: 'budgie', label: '虎皮鹦鹉', en: 'budgerigar parakeet',
      colorCn: '嫩黄脑袋、翠绿身子、黑波纹',
      colorEn: 'a soft yellow head, bright green body and dark wavy barring',
      note: '机灵爱闹，会歪头看人'
    },
    {
      key: 'scarlet_macaw', label: '金刚鹦鹉', en: 'scarlet macaw parrot',
      colorCn: '正红羽翼、金黄胸腹、湛蓝尾羽',
      colorEn: 'vivid scarlet wings, a golden-yellow chest and deep blue tail feathers',
      note: '嗓门大，最爱学人说话'
    },
    {
      key: 'blue_macaw', label: '青金刚鹦鹉', en: 'blue-and-yellow macaw parrot',
      colorCn: '通体宝蓝、腹部金灿灿',
      colorEn: 'a deep sapphire-blue body with a brilliant golden-yellow belly',
      note: '沉稳温顺，力气却大得惊人'
    },
    {
      key: 'lorikeet', label: '吸蜜鹦鹉', en: 'rainbow lorikeet parrot',
      colorCn: '红蓝绿黄一身的彩虹色',
      colorEn: 'a rainbow of scarlet, cobalt blue, emerald green and golden yellow',
      note: '花枝招展，走起路来像在跳舞'
    },
    {
      key: 'lutino_cockatiel', label: '白化玄凤鹦鹉', en: 'lutino cockatiel parrot',
      colorCn: '奶油白的羽毛、头顶一撮柠檬黄冠羽',
      colorEn: 'creamy white plumage with a lemon-yellow crest on the head',
      note: '温柔乖巧，会歪头用脸颊蹭人'
    }
  ];

  // ============================================================
  // 神兽形态（鹦鹉长到最后一关 → 羽化）
  // ============================================================
  const DIVINE_BIRDS = [
    {
      key: 'zhuque', label: '朱雀', en: 'vermilion Zhuque phoenix',
      colorCn: '赤金羽翼拖着燃烧般的长尾',
      colorEn: 'vermilion-and-gold plumage trailing a burning crimson tail',
      note: '浴火而生，尾羽像烧红的云'
    },
    {
      key: 'qingluan', label: '青鸾', en: 'blue-green Qingluan phoenix',
      colorCn: '青翠流光的羽色与舒展的凤尾',
      colorEn: 'luminous blue-green plumage and a long sweeping phoenix tail',
      note: '梧桐引凤，一飞就是千里'
    },
    {
      key: 'xuandiao', label: '雪羽鹓鶵', en: 'snow-white Xuandiao bird',
      colorCn: '雪白无瑕的羽毛，翼尖泛着银光',
      colorEn: 'pure snow-white plumage with silver-glinting wingtips',
      note: '传说中的祥瑞鸟，见之则喜'
    },
    {
      key: 'luanfeng', label: '金辉鸾凤', en: 'golden Luan phoenix',
      colorCn: '金橙色的霞光羽毛和层叠凤冠',
      colorEn: 'golden-orange iridescent plumage with a layered crown of feathers',
      note: '五色成文，百鸟之上的那一只'
    }
  ];

  // 关系维度 → 鸟身上的花纹（中文进 AI 上下文, 英文进生图提示词）
  const PARROT_MARKS = {
    affection: { cn: '心形胸羽', en: 'a small heart-shaped plume on the breast' },
    reading: { cn: '层叠书页翼纹', en: 'layered page-shaped bars across the wing' },
    watching: { cn: '流星尾羽', en: 'a comet-shaped streak across the tail feathers' },
    listening: { cn: '风铃耳羽', en: 'a delicate bell-shaped tuft beside the cheek' },
    exploration: { cn: '嫩芽冠羽', en: 'a fresh sprout-shaped crest feather' }
  };
  const DIVINE_STAGE = 4;   // 鹦鹉长到第 4 阶段就羽化成神兽

  /** 品种由种子定：同一只永远同一品种（纯函数，好测） */
  function parrotBreedFor(seed) {
    const h = hash32(String(seed || ''));
    return PARROT_BREEDS[h % PARROT_BREEDS.length];
  }

  const STATUS_TEXT = {
    fed: '吃饱啦',
    played: '一起玩了一会儿',
    comforted: '收到了摸摸',
    full: '已经吃饱了',
    no_food: '粮食不够喂这一顿',
    pending: '宝宝的模样还在准备'
  };

  const STORAGE_KEYS = {
    desktopPetVisible: 'petNestDesktopPetVisible',
    desktopPetPos: 'petNestDesktopPetPos',
    petNestEnabled: 'petNestEnabled',
    // 🔴 2026-10-29: 选了哪套房间背景 (存 id, 图片是内置的不用存)
    roomBackground: 'petNestRoomBackground',
    // 🔴 2026-11-04: 聊天框上那只桌宠是【哪一只】(存 pet id)。
    //   用户 2026-11-04 问: "我养两只宠物, 可不可以自己选一只显示在聊天框上做桌宠,
    //   现在好像是默认第一只显示" —— 以前 currentDesktopPet() 写死 pets[0]
    //   (按 createdAt 排, 就是最早领养的那只), 养了两只也换不了。
    //   存 localStorage 而不是 pets 表: 这是【显示偏好】不是宠物数据,
    //   换设备/重装 App 丢了也只是回落到第一只, 不该为它升 db 版本。
    desktopPetId: 'petNestDesktopPetId'
  };

  // ============================================================
  // 1. 小工具
  // ============================================================

  function uuid() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID().replace(/-/g, '');
      }
    } catch (e) { /* 降级 */ }
    return 'p' + Date.now().toString(16) + Math.random().toString(16).slice(2, 10);
  }

  function hash32(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0;
    h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0;
    h ^= h >>> 16;
    return h >>> 0;
  }

  function hashUnit(str) { return hash32(str) / 0xFFFFFFFF; }

  /** 同步版 sha256 的替代：只需要稳定的伪随机，不需要密码学强度 */
  function hashUnitOf(seed, key) { return hashUnit(seed + ':' + key); }

  const _encoder = (typeof TextEncoder !== 'undefined') ? new TextEncoder() : null;
  function utf8Length(text) {
    const s = String(text == null ? '' : text);
    if (_encoder) return _encoder.encode(s).length;
    return unescape(encodeURIComponent(s)).length;
  }

  /** 固定按东八区切天，跟设备时区无关 */
  function dayKey(ts) {
    const d = new Date(Number(ts) + 8 * 3600 * 1000);
    return d.toISOString().slice(0, 10);
  }

  function dayIndex(ts) {
    return Math.floor((Number(ts) + 8 * 3600 * 1000) / 86400000);
  }

  function dayDiff(fromTs, toTs) { return dayIndex(toTs) - dayIndex(fromTs); }

  function round2(n) { return Math.round(Number(n) * 100) / 100; }

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function showToastSafe(text, type) {
    if (typeof window.showToast === 'function') {
      try { window.showToast(text, type); return; } catch (e) { /* 忽略 */ }
    }
    console.log('[宠物屋]', text);
  }

  // ============================================================
  // 2. 存储层（独立 Dexie 库）
  // ============================================================

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = (async () => {
      const d = new Dexie(DB_NAME);
      d.version(1).stores({
        pets: '&id, createdAt',          // 宠物本体
        events: '++id, createdAt, petId', // 照顾事件（谁喂的）
        stages: '&key, petId, stage',     // 成长阶段记录
        days: '&day',                     // 每日计量
        turns: '&key',                    // 每轮去重
        meta: '&key',                     // 粮仓等零散状态
        assets: '&id, petId, stage'       // 生图资产（Blob 本体，不存 base64）
      });
      // v2: 每天的行为信号（听歌/看剧/阅读/聊天…）→ 今天它长什么样
      d.version(2).stores({
        pets: '&id, createdAt',
        events: '++id, createdAt, petId',
        stages: '&key, petId, stage',
        days: '&day',
        turns: '&key',
        meta: '&key',
        assets: '&id, petId, stage',
        dailySignals: '++id, day, type, at'
      });
      // v3: 当天聊过的话（代表词）→ 从里面现挑一个能物化的小装饰
      d.version(3).stores({
        pets: '&id, createdAt',
        events: '++id, createdAt, petId',
        stages: '&key, petId, stage',
        days: '&day',
        turns: '&key',
        meta: '&key',
        assets: '&id, petId, stage',
        dailySignals: '++id, day, type, at',
        dailyNotes: '++id, day, at'
      });
      // v4: 用户指定的「初始物种形象」（垫图）
      //   ⚠️【2026-10-30 用户定】以前每天换装是拿【上一张图】当垫 → 每天在昨天那张上改，
      //     宠物长相会一天比一天偏（用户原话「越画越不像了」）。
      //   → 改成拿这张【固定的】用户图当垫 → 每次都从同一个锚点出发，不会越跑越偏。
      //   一只宠物一张（主键就是 petId）→ 换宠物不会串图。
      d.version(4).stores({
        pets: '&id, createdAt',
        events: '++id, createdAt, petId',
        stages: '&key, petId, stage',
        days: '&day',
        turns: '&key',
        meta: '&key',
        assets: '&id, petId, stage',
        dailySignals: '++id, day, type, at',
        dailyNotes: '++id, day, at',
        speciesImages: '&petId'
      });
      await d.open();
      return d;
    })();
    return dbPromise;
  }

  async function getMeta(key, fallback) {
    const d = await openDb();
    const row = await d.meta.get(key);
    return row ? row.value : fallback;
  }

  async function setMeta(key, value) {
    const d = await openDb();
    await d.meta.put({ key, value });
  }

  // ============================================================
  // 2·五、用户指定的「初始物种形象」（垫图）
  //   ⚠️【2026-10-30 用户定】
  //   「我之前宠物系统的设计是每天换装的时候，拿头一天的图去垫图画新衣服新形象，
  //    结果因为每次垫的图都有之前的衣服和形象，导致宠物的长相越画越不像了，
  //    时间久了肯定更严重，我想改成以后用用户指定的形象去垫」
  //   → 每天换装的参考图 = 用户上传的那张【固定图】，不是上一张。
  //   → 每天都在同一个锚点上重新画 → 衣服/道具天天换，长相不漂。
  // ============================================================

  /**
   * 取这只宠物的「初始物种形象」（没有就返回 null）
   * ⚠️ 拿不到一定要返回 null，不能抛 —— 旧数据/老设备可能还没升到 v4 表。
   */
  async function getSpeciesImage(petId) {
    if (!petId) return null;
    try {
      const d = await openDb();
      if (!d.speciesImages) return null;
      const row = await d.speciesImages.get(petId);
      return (row && row.blob) ? row : null;
    } catch (e) {
      return null;
    }
  }

  /** 存这张「初始物种形象」（Blob 本体，不存 base64） */
  async function setSpeciesImage(petId, blob, name) {
    if (!petId) throw new Error('不知道是哪只宠物');
    if (!blob) throw new Error('没有图片');
    const d = await openDb();
    await d.speciesImages.put({
      petId: petId,
      blob: blob,
      name: name || '',
      updatedAt: Date.now()
    });
    return true;
  }

  /** 清除 → 回到「拿上一张图当垫」的旧行为 */
  async function clearSpeciesImage(petId) {
    if (!petId) return false;
    try {
      const d = await openDb();
      if (!d.speciesImages) return false;
      await d.speciesImages.delete(petId);
      return true;
    } catch (e) {
      return false;
    }
  }

  async function getGrains() {
    const v = await getMeta('grains', 0);
    return Number(v) || 0;
  }

  async function addGrains(delta) {
    const d = await openDb();
    const current = await getGrains();
    const next = Math.max(0, current + (Number(delta) || 0));
    await setMeta('grains', next);
    return next;
  }

  // ============================================================
  // 3. 规则层（移植自上游 store.py / growth.py / ledger.py）
  // ============================================================

  /** 性格：由领养时的随机 seed 决定，之后永远不变 */
  function temperament(seed) {
    const out = {};
    for (const key of TRAITS) {
      out[key] = round2(10 + 80 * hashUnitOf(seed, key));
    }
    return out;
  }

  /** 换粮曲线：前 4000 每 200 一粒，之后每 800 一粒，每日封顶 20000 token */
  function grainsFor(total) {
    const t = Math.min(Math.max(0, total), MAX_TOKENS_PER_DAY);
    return Math.floor(Math.min(t, GRAIN_BAND_1) / GRAIN_STEP_1)
      + Math.floor(Math.max(0, t - GRAIN_BAND_1) / GRAIN_STEP_2);
  }

  /** 饱腹随时间衰减（读取时计算，不写库） */
  function currentSatiety(pet, now) {
    const settledAt = Number(pet.settledAt || pet.createdAt || now);
    const decay = Math.max(0, (now - settledAt) / 3600000) * SATIETY_DECAY_PER_HOUR;
    return round2(Math.max(0, Number(pet.satiety || 0) - decay));
  }

  /**
   * 从什么时候开始饿的？（纯计算，不写库）
   * 饱腹是线性掉的，所以「归零时刻」能直接算出来：
   *   归零时刻 = 上次结算时间 + 当时饱腹 / 每小时衰减 × 一小时
   * 没饿到就返回 null。
   */
  function hungrySinceOf(pet, now) {
    const settledAt = Number(pet.settledAt || pet.createdAt || now);
    const base = Number(pet.satiety || 0);
    if (base <= 0) return settledAt;                       // 本来就是 0
    if (!(SATIETY_DECAY_PER_HOUR > 0)) return null;
    const zeroAt = settledAt + (base / SATIETY_DECAY_PER_HOUR) * 3600000;
    return zeroAt <= now ? zeroAt : null;
  }

  /**
   * 饥饿状态（纯函数，好测）
   *   days   —— 已经饿了几天（没饿是 0）
   *   dying  —— 再饿 STARVE_DAYS 天就会消失（用户定的：饿满 3 天真没了）
   */
  function starveState(pet, now) {
    const t = Number(now || Date.now());
    const since = hungrySinceOf(pet, t);
    if (!since) return { hungry: false, since: null, days: 0, dying: false, leftMs: Infinity };
    const ms = Math.max(0, t - since);
    const days = ms / 86400000;
    const leftMs = Math.max(0, STARVE_DAYS * 86400000 - ms);
    return {
      hungry: true,
      since: since,
      days: round2(days),
      dying: leftMs <= 86400000,          // 只剩一天以内 → 要催一下
      leftMs: leftMs
    };
  }

  /** 还剩几天会消失（没饿就返回 null） */
  function starveDaysLeft(pet, now) {
    const s = starveState(pet, now);
    if (!s.hungry) return null;
    return round2(Math.max(0, STARVE_DAYS - s.days));
  }

  /**
   * 下一阶段目标：成长值 + 相处天数
   *
   * ⚠️【2026-10-25 用户定】「孵蛋 2 天，后面的成长阶段逐步拉长，不需要很快长大」
   *   → 天数从 2/7/14/21 拉长到 2/10/25/50（升到第 1/2/3/4 阶段各要相处几天）
   *   →【2026-10-25 用户定】成长值门槛同步抬高（蛋类 26/130/324/648，猫狗 130/324/648）
   *     理由：天数只管"不能速成"，成长值才是"必须真的照顾"那把锁
   *     （前提是陪玩/摸摸 4 小时才回 1 点 —— 见 interactionDelta，单位修好之后才成立）
   *     —— 认真照顾 ≈ 21.6 点/天：蛋类阶段 1/2/3/4 约 1.2 / 6.0 / 15.0 / 30.0 天到
   *     —— 躺平 ≈ 8 点/天：蛋类阶段 1/2/3/4 约 3.3 / 16.3 / 40.5 / 81 天到（阶段 2 起被成长值卡住）
   *   → 猫狗没有蛋期，从领养算起就是第 1 阶段 → 门槛对齐蛋类的第 2/3/4 档
   */
  const STAGE_RULES_HATCH = { 1: [26, 2], 2: [130, 10], 3: [324, 25], 4: [648, 50] };
  const STAGE_RULES_PLAIN = { 1: [130, 10], 2: [324, 25], 3: [648, 50] };

  function growthTarget(pet, currentStage, now) {
    const target = Number(pet.stage || 0) + 1;
    const rules = isHatchKind(pet.kind) ? STAGE_RULES_HATCH : STAGE_RULES_PLAIN;
    // 表里没有的更高阶段（理论上到不了）→ 按最后一档的成长值继续往上叠，别留旧尺度魔法数
    const lastKey = Math.max.apply(null, Object.keys(rules).map(Number));
    const step = rules[lastKey][0];
    const fallbackGrowth = currentStage && currentStage.growthAtActivation
      ? currentStage.growthAtActivation + step
      : step;
    const pair = rules[target] || [fallbackGrowth, 30];
    const requiredGrowth = pair[0];
    const requiredDays = pair[1];
    const anchor = target === 1
      ? Number(pet.createdAt || now)
      : Number(currentStage && currentStage.activatedAt ? currentStage.activatedAt : pet.createdAt || now);
    const elapsedDays = Math.max(0, dayDiff(anchor, now));
    return {
      stage: target,
      requiredGrowth,
      requiredDays,
      elapsedDays,
      ready: Number(pet.growth || 0) >= requiredGrowth && elapsedDays >= requiredDays
    };
  }

  /** 首次孵化条件：成长达到第 1 阶段门槛且年龄达标（已经孵出来的就不再是"蛋"了） */
  function canHatch(pet, now) {
    if (!isHatchKind(pet.kind)) return false;
    if (Number(pet.stage || 0) > 0) return false;
    const age = Math.max(0, dayDiff(pet.createdAt, now));
    return Number(pet.growth || 0) >= STAGE_RULES_HATCH[1][0]
      && age >= STAGE_RULES_HATCH[1][1];
  }

  /** 蛋孵化成什么样：按关系维度 + 照顾次数算出身份/配色/花纹（上游 prepare_hatch） */
  async function computeHatchBrief(pet, now) {
    const d = await openDb();
    const scores = {};
    for (const key of Object.keys(DIMENSIONS)) scores[key] = 0;

    // 关系信号按天封顶 3 分
    const signals = await getMeta('relationshipSignals', []);
    const daily = {};
    for (const item of signals) {
      if (item.at < pet.createdAt || item.at > now) continue;
      const bucket = dayKey(item.at) + '::' + item.key;
      daily[bucket] = Math.min(3, (daily[bucket] || 0) + Number(item.weight || 0));
    }
    for (const bucket of Object.keys(daily)) {
      const key = bucket.split('::')[1];
      if (key in scores) scores[key] += daily[bucket];
    }

    // 真实照顾给一点次要影响
    const events = await d.events.where('petId').equals(pet.id).toArray();
    const experience = {};
    for (const ev of events) experience[ev.action] = (experience[ev.action] || 0) + 1;
    scores.affection += Math.min(1, (experience.comfort || 0) * 0.1);
    scores.exploration += Math.min(1, (experience.play || 0) * 0.1);

    let dimension = 'random';
    let best = 0;
    for (const key of Object.keys(scores)) {
      if (scores[key] > best) { best = scores[key]; dimension = key; }
    }
    const customized = Object.keys(scores).some(k => scores[k] > 0);

    const traits = pet.traits && typeof pet.traits === 'object'
      ? Object.assign({}, pet.traits)
      : temperament(pet.seed);
    if (dimension !== 'random') {
      const traitKey = DIMENSIONS[dimension].trait;
      traits[traitKey] = round2(Math.min(100, traits[traitKey] + Math.min(20, scores[dimension] * 3)));
    }

    const seedHash = hash32(pet.seed || pet.id);

    // 鹦鹉：品种由种子哈希定（同一只永远同一品种），花纹由关系维度定
    if (pet.kind === 'parrot') {
      const breed = parrotBreedFor(pet.seed || pet.id);
      const mark = PARROT_MARKS[dimension] || PARROT_MARKS.affection;
      return {
        stage: 1,
        kind: 'parrot',
        breedKey: breed.key,
        identity: breed.label,
        palette: breed.colorCn,
        dimension,
        dimensionLabel: dimension === 'random' ? '随性' : DIMENSIONS[dimension].label,
        marking: mark.cn,
        markEn: mark.en,
        customized,
        traits,
        features: [mark.cn],
        note: breed.note
      };
    }

    // 灵宠蛋：物种 + 配色 = 领养时按 seed 盲盒定死（同一只永远同一只）
    const beast = beastSpeciesForSeed(pet.seed || pet.id);
    const marking = dimension === 'random' ? '柔和星屑纹' : DIMENSIONS[dimension].marking;

    return {
      stage: 1,
      kind: 'fantasy',
      identity: beast.species,
      palette: beast.palette,
      beastSpecies: beast.species,
      beastSpeciesEn: beast.speciesEn,
      beastPaletteEn: beast.paletteEn,
      dimension,
      dimensionLabel: dimension === 'random' ? '随性' : DIMENSIONS[dimension].label,
      marking,
      markEn: dimension === 'random'
        ? 'soft scattered stardust markings'
        : DIMENSIONS[dimension].markEn,
      customized,
      traits,
      features: [marking]
    };
  }

  // ============================================================
  // 4. 宠物操作
  // ============================================================

  function petView(pet, now) {
    const stages = {};
    const hunger = starveState(pet, now);
    return {
      id: pet.id,
      name: pet.name,
      kind: pet.kind,
      status: pet.status || 'ready',
      satiety: currentSatiety(pet, now),
      // 饿了多少天 / 还剩几天会消失（用户定的：饿满 3 天真没了）
      hungryDays: hunger.days,
      starveDaysLeft: hunger.hungry ? round2(Math.max(0, STARVE_DAYS - hunger.days)) : null,
      starving: hunger.dying,
      growth: round2(pet.growth || 0),
      stage: Number(pet.stage || 0),
      traits: pet.traits || temperament(pet.seed),
      // ⚠️【2026-10-27 修】原来 petView【没带 seed】→
      //   每日造型（穿搭/配色）是用 seed 算哈希的，界面用 id 算、提示词用 seed 算
      //   → 界面上写着「抱着小水壶」，提示词里却是另一套。必须带上 seed。
      seed: pet.seed || pet.id,
      appearance: pet.appearance || null,
      assetRef: pet.assetRef || null,
      needsRedraw: !!pet.needsRedraw,
      // 说话开关（每只宠物独立）：默认都开
      canSpeak: pet.canSpeak !== false,
      canChatInsert: pet.canChatInsert !== false,
      createdAt: pet.createdAt,
      sprite: (KINDS[pet.kind] && KINDS[pet.kind].sprite) || null
    };
  }

  async function adopt(kind, name, actor) {
    const d = await openDb();
    const now = Date.now();
    const cleanName = String(name || '').trim().slice(0, 32);
    if (!cleanName) throw new Error('得给它起个名字');
    if (!KINDS[kind]) throw new Error('没有这种宝宝');

    const existingCount = await d.pets.count();
    const id = uuid();
    const seed = uuid();
    const status = STARTER_KINDS.indexOf(kind) >= 0 ? 'ready' : 'pending';
    const pet = {
      id,
      kind,
      name: cleanName,
      seed,
      createdAt: now,
      satiety: 60,
      settledAt: now,
      growth: 0,
      stage: 0,
      status,
      assetRef: null,
      needsRedraw: false,
      appearance: null,
      traits: temperament(seed),
      lastFeed: null,
      lastPlay: null,
      lastComfort: null
    };
    await d.pets.add(pet);

    // 首次领养送粮
    if (existingCount === 0) await addGrains(FIRST_ADOPT_BONUS);

    // 阶段 0 记录（相册第一页）
    await d.stages.put({
      key: id + '::0',
      petId: id,
      stage: 0,
      title: '刚到家的样子',
      features: [],
      marking: '',
      identity: KINDS[kind] ? KINDS[kind].label : kind,
      palette: '',
      activatedAt: now,
      growthAtActivation: 0,
      appearance: null,
      isCurrent: true
    });

    return { pet: petView(pet, now), grains: await getGrains(), bonus: existingCount === 0 ? FIRST_ADOPT_BONUS : 0 };
  }

  /**
   * 陪玩 / 摸了摸能回多少成长值（纯计算，好测）
   *
   * ⚠️【2026-10-25 修】上游 store.py 的 now 是**秒**（time.time()），330 这边是**毫秒**
   *   → recovery 必须按毫秒算：原来 3600*(5-trait/50) 被当成毫秒，性格 50 时
   *      14.4 秒就回满 1 点成长值（上游是 4 小时）→ 成长门槛形同虚设
   *   → 现在：性格 50 → 4 小时回满 1 点（性格越高回得越快，最多 3.2 小时）
   */
  function interactionDelta(action, pet, now) {
    const traitKey = action === 'comfort' ? 'attachment' : 'energy';
    const trait = Number((pet && pet.traits && pet.traits[traitKey]) || 50);
    const recovery = 3600 * 1000 * (5 - trait / 50); // 毫秒
    const last = pet ? pet['last' + (action === 'comfort' ? 'Comfort' : 'Play')] : null;
    if (last == null) return 1;                     // 第一次陪玩/摸摸直接给满 1 点
    return Math.min(1, Math.max(0, (now - last) / recovery));
  }

  /**
   * 照顾。user 和 AI 走同一份数据、同一个粮仓。
   * actor: 'user' | 'assistant'
   */
  async function care(action, options) {
    const opts = options || {};
    const actor = opts.actor === 'assistant' ? 'assistant' : 'user';
    const now = Date.now();
    const d = await openDb();

    let rows;
    if (opts.scope === 'all') {
      rows = await d.pets.toArray();
    } else {
      const ids = (opts.petIds || []).filter(Boolean);
      rows = [];
      for (const pid of ids) {
        const row = await d.pets.get(pid);
        if (!row) throw new Error('找不到这只宝宝');
        rows.push(row);
      }
    }

    // 上游的排序：最饿的先照顾
    rows.sort((a, b) => {
      const sa = currentSatiety(a, now), sb = currentSatiety(b, now);
      if (sa !== sb) return sa - sb;
      const la = a.lastFeed || 0, lb = b.lastFeed || 0;
      if (la !== lb) return la - lb;
      return String(a.id).localeCompare(String(b.id));
    });

    let grains = await getGrains();
    const results = [];

    for (const row of rows) {
      let satiety = currentSatiety(row, now);
      let delta = 0;
      let status;

      if (row.status !== 'ready') {
        status = 'pending';
      } else if (action === 'feed' && satiety > FULL_THRESHOLD) {
        status = 'full';
      } else if (action === 'feed' && grains < feedGrainCost(row)) {
        // ⚠️ 粮食「有几颗但不够这一顿」也算没粮（以前固定吃 1 颗，只判 grains === 0 就够）
        status = 'no_food';
      } else {
        status = { feed: 'fed', play: 'played', comfort: 'comforted' }[action] || 'played';
        if (action === 'feed') {
          // ⚠️【2026-10-25 用户定】「一开始喂一次一颗，升级后一次两颗什么的」
          //   → 吃几颗 = 阶段数（0 阶段=1 颗，1 阶段=2 颗…），长大一点食量就大一倍
          //   → 每颗给 FEED_SATIETY_PER_GRAIN 点饱腹（一颗 = 半饱）
          const need = feedGrainCost(row);
          if (grains < need) {
            status = 'no_food';
          } else {
            satiety = Math.min(SATIETY_MAX, satiety + need * FEED_SATIETY_PER_GRAIN);
            grains -= need;
            delta = FEED_GROWTH;
          }
        } else {
          delta = interactionDelta(action, row, now);
        }
        const column = action === 'comfort' ? 'lastComfort' : action === 'play' ? 'lastPlay' : 'lastFeed';
        const update = {
          satiety: round2(satiety),
          settledAt: now,
          growth: round2(Number(row.growth || 0) + delta),
          [column]: now
        };
        await d.pets.update(row.id, update);
        await d.events.add({
          petId: row.id,
          actor,
          // AI 是谁：把当时的角色名记下来，事件流里显示「小雨喂了小花」而不是「TA喂了小花」
          actorName: (opts.actorName || '').trim(),
          action,
          createdAt: now,
          growthDelta: round2(delta)
        });
        row.growth = update.growth;
        row.satiety = update.satiety;
        // 今天的行为信号 → 今天它长什么样（喂食→围兜 / 陪玩→皮球 / 摸摸→绒毛）
        try {
          const sigKey = action === 'feed' ? 'feeding' : action === 'comfort' ? 'comforting' : 'playing';
          await reportSignal(sigKey, 1);
        } catch (e) { /* 忽略 */ }
        // 真的照顾成功了 → 让它自己说一句（用户 2026-10-25：要「每次摸摸了、陪玩了、喂了…自己说一句」）
        // 🔴 2026-12-02: 多带一个 image —— 街景里点「摸摸」时, 宿主会把眼前那一帧一起递进来,
        //   宠物就能"看见"用户在哪儿 (阅后即焚, 不落库)。没有就不传, 行为跟以前一样。
        if (status === 'fed' || status === 'played' || status === 'comforted') {
          try {
            if (window.PetSpeech && typeof window.PetSpeech.petSpeak === 'function') {
              window.PetSpeech.petSpeak(row, action === 'feed' ? 'feed' : action === 'play' ? 'play' : 'comfort', {
                image: opts.image || null
              });
            }
          } catch (e) { /* 忽略 —— 说话失败不能影响照顾 */ }
        }
      }

      results.push({ petId: row.id, petName: row.name, status, growthDelta: round2(delta) });
    }

    await setMeta('grains', Math.max(0, grains));

    // 照顾之后检查阶段推进 / 孵化（破壳、羽化会当场告诉你一声）
    for (const row of rows) {
      try {
        const adv = await checkStageProgress(row.id, now);
        if (adv) await announceStageAdvance(adv, row);
      } catch (e) { console.warn('[宠物屋] 阶段检查失败', e); }
    }

    return { results, grains: Math.max(0, grains) };
  }

  // ============================================================
  // 4·六、放弃一只宠物 / 饿死消失（2026-10-25 用户定的）
  //   · 「这个宠物不想养了可以删除吗」→ 齿轮面板里「放弃」
  //   · 「一直没人喂会饿死吗」→ 饿满 STARVE_DAYS 天就真没了（永久，不可恢复）
  // ============================================================

  /**
   * 彻底删掉一只宠物：本体 + 阶段记录 + 照顾事件 + 生图资产（连 objectURL 一起回收）
   * @param reason 'remove'（用户主动放弃）| 'starve'（饿死）
   */
  async function removePet(petId, reason) {
    const d = await openDb();
    const row = await d.pets.get(petId);
    if (!row) return { ok: false, reason: 'pet_not_found' };
    const name = row.name || '宝宝';
    const why = reason === 'starve' ? 'starve' : 'remove';

    // 生图资产：数据库里的行我们自己删（各管各的），
    // 内存里的 objectURL 让 pet-image 那边回收（它才有那个缓存）
    try { await d.assets.where('petId').equals(petId).delete(); } catch (e) { /* 忽略 */ }
    try {
      if (window.PetImage && typeof window.PetImage.releaseAssetUrls === 'function') {
        await window.PetImage.releaseAssetUrls(petId);
      } else if (window.PetImage && typeof window.PetImage.deleteAssetsByPet === 'function') {
        await window.PetImage.deleteAssetsByPet(petId);
      }
    } catch (e) { console.warn('[宠物屋] 回收生图资源失败', e); }

    await d.pets.delete(petId);
    try { await d.stages.where('petId').equals(petId).delete(); } catch (e) { /* 忽略 */ }
    try { await d.events.where('petId').equals(petId).delete(); } catch (e) { /* 忽略 */ }

    // 留一条系统事件，让用户知道这只怎么了（不能悄悄消失）
    const note = why === 'starve'
      ? name + ' 太久没吃东西，离开了……'
      : name + ' 被送走了';
    try {
      await d.events.add({
        petId: '', actor: 'system', action: why,
        createdAt: Date.now(), note: note, petName: name
      });
    } catch (e) { /* 忽略 */ }

    return { ok: true, name: name, reason: why };
  }

  /**
   * 扫一遍有没有饿够 STARVE_DAYS 天的宠物 → 直接删掉
   * 每次刷新界面都会跑一次，所以「忘了喂 → 几天后回来发现它没了」是自动发生的。
   */
  async function sweepStarvedPets(now) {
    const t = Number(now || Date.now());
    try {
      const d = await openDb();
      const rows = await d.pets.toArray();
      const gone = [];
      for (const row of rows) {
        const s = starveState(row, t);
        if (!s.hungry) continue;
        if (s.leftMs > 0) continue;            // 还没到 3 天
        const r = await removePet(row.id, 'starve');
        if (r && r.ok) gone.push(r.name);
      }
      if (gone.length) {
        showToastSafe(gone.join('、') + ' 太久没吃东西，离开了……', 'warning');
      }
      return gone;
    } catch (e) {
      console.warn('[宠物屋] 检查饿死失败', e);
      return [];
    }
  }

  /** 破壳 / 羽化 / 升阶 → 当场告诉用户一声，也记进事件流 */
  async function announceStageAdvance(adv, row) {
    if (!adv || !adv.brief) return;
    const name = (row && row.name) || '它';
    const app = adv.brief.appearance || {};
    let text = '';
    let action = 'stage';
    if (app.kind === 'divine') {
      action = 'divine';
      text = name + ' 羽化成了「' + app.identity + '」，去给它画一张新样子吧';
    } else if (app.kind === 'parrot' || app.kind === 'fantasy') {
      action = 'hatch';
      let who = app.identity;
      if (app.kind === 'fantasy') {
        // 灵宠蛋：说出它今天具体长什么样（物种 + 当天特征 + 当天穿搭）
        try {
          const db = await openDb();
          const prow = await db.pets.get(row.id);
          const behaviors = await todayBehaviors();
          const look = dailyLookFor(behaviors, dayKey(Date.now()), (prow && prow.seed) || (prow && prow.id), [],
            prow && prow.kind);
          who = beastDisplayName(app, look);
        } catch (e) { /* 用 identity 兜底 */ }
      }
      text = name + ' 破壳了！是一只「' + who + '」';
    } else {
      text = name + ' 成长到第 ' + adv.stage + ' 阶段';
    }
    try {
      const d = await openDb();
      await d.events.add({
        petId: row.id, actor: 'system', action,
        createdAt: Date.now(), note: text
      });
    } catch (e) { /* 忽略 */ }
    showToastSafe(text, 'success');
    // 破壳/升级/羽化 → 让它自己说一句（用户 2026-10-25：要「升级了…自己说一句」）
    try {
      if (window.PetSpeech && typeof window.PetSpeech.petSpeak === 'function') {
        const ev = action === 'divine' ? 'divine' : action === 'hatch' ? 'hatch' : 'stage';
        const prow = await d.pets.get(row.id);
        window.PetSpeech.petSpeak(prow || row, ev, {});
      }
    } catch (e) { /* 忽略 —— 说话失败不能影响升级 */ }
  }

  /** 阶段推进（纯计算，不依赖生图） */
  async function checkStageProgress(petId, now) {
    const d = await openDb();
    const pet = await d.pets.get(petId);
    if (!pet || pet.status !== 'ready') return null;

    const stageKey = petId + '::' + pet.stage;
    const current = await d.stages.get(stageKey);
    const target = growthTarget(pet, current, now);
    if (!target.ready) return null;

    const brief = await buildStageBrief(pet, current, target, now);
    const nextKey = petId + '::' + target.stage;
    await d.stages.put({
      key: nextKey,
      petId,
      stage: target.stage,
      title: brief.title,
      features: brief.features || [],
      marking: brief.marking || '',
      identity: brief.identity || '',
      palette: brief.palette || '',
      activatedAt: now,
      growthAtActivation: round2(pet.growth || 0),
      appearance: brief.appearance || null,
      isCurrent: true
    });
    await d.stages.update(stageKey, { isCurrent: false });
    // 羽化成神兽 = 形态整个换了 → 身上那张旧图不再对得上，标记「该换一张」
    const divineNow = !!(brief.appearance && brief.appearance.kind === 'divine');
    await d.pets.update(petId, {
      stage: target.stage,
      traits: brief.traits || pet.traits,
      needsRedraw: divineNow ? true : !!pet.needsRedraw
    });

    return { stage: target.stage, brief };
  }

  /** 列出所有宠物（宠物说话系统要遍历它们） */
  async function listPets() {
    try {
      const d = await openDb();
      const rows = await d.pets.toArray();
      return Array.isArray(rows) ? rows : [];
    } catch (e) {
      console.warn('[宠物屋] 读宠物列表失败', e);
      return [];
    }
  }

  /** 这一步该走哪条路：破壳 / 羽化 / 普通成长（纯函数, 好测） */
  function stageBriefKind(pet, target) {
    if (isHatchKind(pet.kind) && Number(pet.stage || 0) === 0) return 'hatch';
    const to = Number((target && target.stage) || 0);
    // ⚠️【2026-10-25 用户定】「羽化不会是每个神兽最后的设定吧？不能最后都长翅膀吧？」
    //   → 灵宠蛋孵出来的幻兽【也要】有终形态，只是按族群分（龙神/灵瑞/灵幻），不是都长翅膀
    if (to >= DIVINE_STAGE) return 'divine';
    return 'normal';
  }

  async function buildStageBrief(pet, current, target, now) {
    const kind = stageBriefKind(pet, target);
    if (kind === 'hatch') {
      const hatch = await computeHatchBrief(pet, now);
      await d_pets_update(pet.id, { appearance: hatch });
      return {
        title: hatch.identity,
        features: hatch.features,
        marking: hatch.marking,
        identity: hatch.identity,
        palette: hatch.palette,
        traits: hatch.traits,
        appearance: {
          kind: hatch.kind,                       // 'fantasy' | 'parrot'
          identity: hatch.identity,
          palette: hatch.palette,
          marking: hatch.marking,
          markEn: hatch.markEn || '',
          breedKey: hatch.breedKey || '',
          note: hatch.note || '',
          dimension: hatch.dimension || '',
          // 灵宠蛋的新字段：物种 + 配色（盲盒定死）；老数据没这三个字段 → 走老路径
          beastSpecies: hatch.beastSpecies || '',
          beastSpeciesEn: hatch.beastSpeciesEn || '',
          beastPaletteEn: hatch.beastPaletteEn || ''
        }
      };
    }
    // 长到最后一关 → 羽化成终形态（按族群：龙神 / 灵瑞 / 灵幻 / 神鸟）
    if (kind === 'divine') {
      return await buildDivineBrief(pet, current, target);
    }
    // 后续阶段：加一簇花纹
    const features = [];
    if (current && Array.isArray(current.features)) features.push(...current.features);
    const dimension = await pickDimension(pet, current, now);
    const theme = {
      reading: '层叠书页形', watching: '流星形', listening: '风铃形',
      affection: '心形', exploration: '叶芽形'
    }[dimension] || '柔和星屑纹';
    const surface = { snake: '软鳞', lizard: '软鳞', parrot: '羽簇' }[pet.kind] || '绒簇';
    const placement = ['额心', '背侧', '尾尖'][(target.stage - 1) % 3];
    const feature = placement + '新增第' + (Math.floor((target.stage - 1) / 3) + 1) + '簇' + theme + surface;
    features.push(feature);
    return {
      title: '第 ' + target.stage + ' 阶段',
      features,
      marking: feature,
      identity: (current && current.identity) || (KINDS[pet.kind] ? KINDS[pet.kind].label : pet.kind),
      palette: (current && current.palette) || '',
      traits: pet.traits
    };
  }

  /**
   * 羽化成终形态（最后一关）：形态整个换掉
   * ⚠️【2026-10-25 用户定】「羽化不会是每个神兽最后的设定吧？不能最后都长翅膀吧？」
   *   → 终形态按【族群】挑：dragon=龙神 / auspice=灵瑞 / spirit=灵幻 / 鹦鹉=神鸟
   *   → 血脉（breedKey / dimension）不变，还是原来那只
   */
  function divineBriefFor(pet, current) {
    const seedHash = hash32((pet.seed || pet.id) + ':divine');
    const lineage = beastLineage(pet, (current && current.appearance) || (pet && pet.appearance));
    const forms = divineFormsFor(lineage);
    const beast = forms[seedHash % forms.length];
    // 血脉（breedKey / dimension）优先取当前阶段的 appearance；
    // 没有就退回宠物自己的 appearance ——
    // 走真实升级路径时，中间阶段（2/3）的记录里 appearance 是空的
    // （buildStageBrief 的普通分支不返回 appearance），血脉只存在宠物身上
    const prev = (current && current.appearance) || (pet && pet.appearance) || {};
    const features = (current && Array.isArray(current.features)) ? current.features.slice() : [];
    features.push('羽化神兽');
    const appearance = {
      kind: 'divine',
      identity: beast.label,
      palette: beast.colorCn,
      marking: '羽化神兽',
      beastKey: beast.key,
      lineage: lineage,
      // 物种名要留着 —— 羽化后它还是「那只囚牛」，只是长成了龙君
      beastSpecies: prev.beastSpecies || prev.identity || '',
      breedKey: prev.breedKey || '',
      note: beast.note,
      dimension: prev.dimension || ''
    };
    return {
      title: '羽化 · ' + beast.label,
      features,
      marking: '羽化神兽',
      identity: beast.label,
      palette: beast.colorCn,
      traits: pet.traits,
      appearance
    };
  }

  async function buildDivineBrief(pet, current, target) {
    const brief = divineBriefFor(pet, current);
    await d_pets_update(pet.id, { appearance: brief.appearance });
    return brief;
  }

  async function d_pets_update(petId, patch) {
    const d = await openDb();
    await d.pets.update(petId, patch);
  }

  /**
   * 关系维度累计分（纯计算，不写库）
   * ⚠️ pickDimension 和「宠物说话」都要用 → 抽出来共用
   */
  async function dimensionScores(pet, current, now) {
    const at = Number(now || Date.now());
    const scores = {};
    for (const key of Object.keys(DIMENSIONS)) scores[key] = 0;
    const signals = await getMeta('relationshipSignals', []);
    const daily = {};
    for (const item of signals) {
      const from = current ? current.activatedAt : (pet && pet.createdAt);
      if (item.at < from || item.at > at) continue;
      const bucket = dayKey(item.at) + '::' + item.key;
      daily[bucket] = Math.min(3, (daily[bucket] || 0) + Number(item.weight || 0));
    }
    for (const bucket of Object.keys(daily)) {
      const key = bucket.split('::')[1];
      if (key in scores) scores[key] += daily[bucket];
    }
    return scores;
  }

  async function pickDimension(pet, current, now) {
    const scores = await dimensionScores(pet, current, now);
    let best = 0, dim = '';
    for (const key of Object.keys(scores)) {
      if (scores[key] > best) { best = scores[key]; dim = key; }
    }
    if (dim) return dim;
    const keys = Object.keys(DIMENSIONS);
    return keys[hash32((pet.id || '') + ':' + target_stage_seed(current)) % keys.length];
  }

  function target_stage_seed(current) { return current ? current.stage : 0; }

  // ============================================================
  // 5. 对话计量（攒粮）
  // ============================================================

  /**
   * 上游口径 bounded_visible_estimate_v1：
   *   contribution = min(用户可见字节/3, 输入token) + min(回复可见字节/3, 输出token)
   * 前端拿不到 provider token 时，用字节估算即可（误差不影响游戏）。
   */
  async function recordConversation(payload) {
    const p = payload || {};
    const d = await openDb();
    const now = Number(p.at || Date.now());

    const first = await d.pets.orderBy('createdAt').first();
    if (!first) return { credited: 0, reason: 'no_pet' };
    if (now < first.createdAt) return { credited: 0, reason: 'before_adopt' };

    const contribution = Math.floor((utf8Length(p.userText) + 2) / 3)
      + Math.floor((utf8Length(p.aiText) + 2) / 3);

    const key = String(p.chatId || 'default') + '::' + (p.turnId || now);
    const oldTurn = await d.turns.get(key);
    if (oldTurn && Number(oldTurn.tokens) >= contribution) {
      return { credited: 0, reason: 'duplicate' };
    }

    const day = dayKey(now);
    const dayRow = await d.days.get(day);
    const before = dayRow ? Number(dayRow.tokens || 0) : 0;
    const delta = Math.max(0, contribution - (oldTurn ? Number(oldTurn.tokens || 0) : 0));
    const after = Math.min(MAX_TOKENS_PER_DAY, before + delta);

    let baseline = 0;
    if (!dayRow) {
      const count = await d.pets.where('createdAt').belowOrEqual(now).count();
      baseline = Math.min(BASELINE_MAX, 2 + Math.ceil(Math.sqrt(count)));
    }

    const tokenGrains = grainsFor(after) - grainsFor(before);
    const credited = tokenGrains + baseline;

    await d.turns.put({ key, day, tokens: contribution });
    await d.days.put({
      day,
      tokens: after,
      baseline: (dayRow ? Number(dayRow.baseline || 0) : 0) + baseline
    });
    if (credited > 0) await addGrains(credited);

    // 今天聊过的话 → 当天的代表词（用来现挑一个能物化的小装饰）
    try {
      const text = String(p.userText || '').trim();
      if (text) {
        const db = await openDb();
        await db.dailyNotes.add({ day, at: now, text: text.slice(0, 300) });
        todayRepresentativeTexts().catch(() => { /* 忽略 */ });
      }
    } catch (e) { /* 忽略 */ }

    // 今天的行为信号：聊过天 → 触发换造型；
    // 聊到歌 / 书 / 剧 / 吃的 / 游戏 → 各自对应的特征（「听了歌长出音符」）
    try {
      await reportSignal('chatting', 1);
      const text = String(p.userText || '') + ' ' + String(p.aiText || '');
      if (text) {
        for (const rule of CHAT_KEYWORD_FEATURES) {
          for (const k of rule.keys) {
            if (text.indexOf(k) >= 0) { await reportSignal(rule.feature, 1); break; }
          }
        }
      }
    } catch (e) { /* 忽略 */ }

    return { credited, tokenGrains, baseline };
  }

  /**
   * 行为信号上报 —— 「今天你做了什么」
   *
   * 【两种用途，一个入口】
   * ① key 在 DIMENSIONS 里（affection / reading / watching / listening / exploration）
   *    → 记关系维度分（性格、花纹用）
   * ② key 在 TRIGGER_SIGNALS 里（chatting / feeding / comforting / listening /
   *    watching / reading / playing）
   *    → 记 dailySignals（今天有没有动静 → 要不要给它换造型）
   * 两边都中的（reading/watching/listening）→ 两个都记。
   *
   * ⚠️ 记信号 ≠ 长形态特征：形态特征只有 BEHAVIOR_FEATURES 里那几条才会长，
   *    听歌/看剧/陪玩/摸摸已经不配特征了（用户 2026-10-25 定的）。
   *
   * ⚠️ 以前这个函数全项目【零调用】，维度分一直是 0 —— 用户养了一天没感觉就是这个原因。
   */
  async function reportSignal(key, weight, extra) {
    const now = Date.now();
    const day = dayKey(now);
    if (key in DIMENSIONS) {
      const w = Math.max(0, Math.min(3, Number(weight) || 1));
      const list = await getMeta('relationshipSignals', []);
      list.push({ key, weight: w, at: now });
      // 只保留最近 400 条
      while (list.length > 400) list.shift();
      await setMeta('relationshipSignals', list);
    }
    // ⚠️ TRIGGER_SIGNALS 是【数组】, `key in 数组` 查的是下标不是值 → 永远 false,
    //    害得 dailySignals 一天都没被写过, 每天自动换造型压根没触发过。
    if (TRIGGER_SIGNALS.indexOf(key) >= 0) {
      try {
        const d = await openDb();
        await d.dailySignals.add({ day, type: key, weight: Number(weight) || 1, at: now, title: (extra && extra.title) || '' });
      } catch (e) { /* 忽略 */ }
      // 同步给提示词用（生图提示词是同步拼的）
      const cache = cachedBehaviors();
      const hit = cache.find(x => x.type === key);
      if (hit) hit.count = (hit.count || 1) + 1;
      else cache.push({ type: key, count: 1 });
      // 今天有动静了 → 一会儿给它换一次造型
      scheduleAutoLook();
    }
    return { ok: true };
  }

  /**
   * 当天行为缓存 —— 生图提示词是【同步】拼的（主聊天组装也是同步路径，不能 await），
   * 所以这里留一份内存缓存，由 reportSignal / todayBehaviors 更新。
   * 格式：[{ type, count }]
   */
  let todayBehaviorCache = { day: '', list: [] };

  function cachedBehaviors() {
    const day = dayKey(Date.now());
    if (todayBehaviorCache.day !== day) todayBehaviorCache = { day, list: [] };
    return todayBehaviorCache.list;
  }

  /** 今天发生过哪些行为（去重 + 计数，按第一次出现的顺序） */
  async function todayBehaviors(day) {
    const d = day || dayKey(Date.now());
    try {
      const db = await openDb();
      const rows = await db.dailySignals.where('day').equals(d).toArray();
      const out = [];
      const idx = {};
      for (const r of rows) {
        if (!r || !r.type) continue;
        if (idx[r.type] == null) { idx[r.type] = out.length; out.push({ type: r.type, count: 1 }); }
        else out[idx[r.type]].count++;
      }
      todayBehaviorCache = { day: d, list: out };
      return out;
    } catch (e) {
      if (todayBehaviorCache.day !== d) todayBehaviorCache = { day: d, list: [] };
      return todayBehaviorCache.list;
    }
  }

  /** 今天这只要长什么样（物种 + 配色 + 当天特征 + 当天穿搭） */
  async function currentLook(pet, day) {
    const d = day || dayKey(Date.now());
    const behaviors = await todayBehaviors(d);
    const row = await openDb().then(db => db.pets.get(pet.id));
    const app = (row && row.appearance) || pet.appearance || null;
    // ⚠️【2026-10-29】要带 kind —— 鹦鹉用的是自己那套衣服,
    //   不带 kind → 名册写的衣服和图上画的衣服不是同一套（老毛病）。
    const look = dailyLookFor(behaviors, d, (row && row.seed) || pet.seed || pet.id, [],
      (row && row.kind) || pet.kind);
    return { behaviors, look, appearance: app };
  }

  // ============================================================
  // 6. 给 AI 的上下文 + pet_action 执行
  // ============================================================

  function formatPetAppearance(pet) {
    const a = pet.appearance;
    const base = KINDS[pet.kind] ? KINDS[pet.kind].label : pet.kind;
    // ⚠️【2026-10-28 修】刚领养的宠物 appearance 还是 null → 以前直接 return 品种名，
    //   名册上就只剩"小猫"，【看不见今天这身】
    //   （更新日志 v4.41 写的是"名册和照顾弹窗里能看见它今天这身"）。
    //   → 没有 appearance 也把今天这身（衣服 + 道具）带上。
    const lookCn0 = todayLookPhrase(todayLookForSync(pet));
    if (!a) {
      return lookCn0 ? base + ' · ' + lookCn0 : base;
    }
    // 今天它该长什么样（衣服 + 道具）
    // ⚠️【2026-10-27 用户提】「鹦鹉没看见换装文字说明」→
    //   以前只有灵宠蛋孵出来的幻兽才有这一段，鹦鹉/猫狗走下面的通用分支 → 只有品种和花纹。
    //   现在【所有种类】都把今天这身写出来。
    const lk = todayLookForSync(pet);
    // 灵宠蛋：说出它今天具体长什么样（AI 才好描述给用户听）
    if (pet.kind === 'egg' && a.kind === 'fantasy') {
      const parts = [beastDisplayName(a, lk)];
      if (a.marking) parts.push(a.marking);
      return parts.join('，');
    }
    const parts = [];
    if (pet.kind === 'cat' || pet.kind === 'dog') {
      // 猫狗没有盲盒配色 → 按种子定一个固定的（同一只永远同一个颜色）
      const pal = petPaletteFor(pet);
      if (pal) parts.push(pal.cn + '色' + (a.identity || base));
      else if (a.identity) parts.push(a.identity);
    } else {
      if (a.identity) parts.push(a.identity);
      if (a.palette) parts.push(a.palette);
    }
    if (a.marking) parts.push(a.marking);
    // ⚠️ 这段排在句尾 → 用【不带"的"】那版（"…、围着星星小披肩"），
    //   别在句子末尾留一个孤零零的「的」。
    const lookCn = todayLookPhrase(lk);
    if (lookCn) parts.push(lookCn);
    return parts.length ? parts.join('，') : base;
  }

  /** 注入提示词的「当前小窝状态」 */
  async function buildPromptContext() {
    const d = await openDb();
    const pets = await d.pets.orderBy('createdAt').toArray();
    if (!pets.length) {
      // 2026-12-05: 原来无宠物时返回【空串】, 提示词里【当前小窝状态】整段消失。
      //   AI 就完全不知道"家里没有宠物"这件事 → 它会拿聊天里的人当宠物,
      //   发出 pet_action 指令 (实测截图: 群聊里 AI 写 pet='张玄楼（安安）',
      //   那是群里的人, 不是宠物) → 指令外露在气泡上 + 根本找不到这只宠物。
      //   现在明确告诉 AI"小窝是空的" → 它就知道该管住自己。
      //   ⚠️ 缓存会跟着刷新: 领养走 doAdopt → refreshAll → renderAll → refreshCachedContext,
      //      所以领了宠物之后这段会自动换成真正的宠物列表。
      return [
        '',
        '# 当前小窝状态',
        '你们的小窝现在是空的 —— 一只宠物都没有。',
        '- 家里没有宠物, 所以【不要】发 pet_action 指令。',
        '- 想聊点跟宠物有关的事当然可以 (比如以后想养什么), 但别假装已经在照顾谁。'
      ].join('\n');
    }
    const now = Date.now();
    const grains = await getGrains();
    const recentEvents = await d.events.orderBy('createdAt').reverse().limit(4).toArray();

    const lines = [];
    lines.push('');
    lines.push('# 当前小窝状态');
    lines.push('你和用户一起养着下面这些小生命。它们是你们共同的宠物，不只是用户的。');
    for (const row of pets) {
      const pet = petView(row, now);
      const stageInfo = isHatchKind(pet.kind) && pet.stage === 0
        ? '还是一颗蛋（孵化需要成长 ' + STAGE_RULES_HATCH[1][0] + ' + 相处 ' + STAGE_RULES_HATCH[1][1] + ' 天）'
        : (pet.stage >= DIVINE_STAGE && pet.appearance && pet.appearance.kind === 'divine'
          ? '已羽化成「' + pet.appearance.identity + '」'
          : '第 ' + pet.stage + ' 阶段');
      const hunger = pet.starving ? ' · 已经饿了 ' + Math.floor(pet.hungryDays) + ' 天，再不喂就要撑不住了'
        : pet.satiety <= 30 ? ' · 饿了'
          : pet.satiety > FULL_THRESHOLD ? ' · 吃得饱饱的' : '';
      lines.push('- ' + pet.name + '（' + (KINDS[pet.kind] ? KINDS[pet.kind].label : pet.kind) + ' · ' + stageInfo
        + ' · 饱腹 ' + Math.round(pet.satiety) + '/100 · 成长 ' + Math.round(pet.growth) + hunger + '）');
      lines.push('  模样：' + formatPetAppearance(pet));
      if (pet.appearance && pet.appearance.note) {
        lines.push('  性子：' + pet.appearance.note);
      }
      if (needsLook(pet)) {
        // 只是陈述事实，AI 可以顺口提一句，但不强制
        lines.push('  ' + ((lookHint(pet) || {}).ai || '它还没有专属模样（现在顶着的还是蛋的样子）。'));
      }
    }
    lines.push('- 粮仓剩余 ' + grains + ' 粒（喂一顿的消耗随它长大而变：越小越省，越大越费）');

    if (recentEvents.length) {
      lines.push('- 最近的照顾：');
      for (const ev of recentEvents) {
        const row = pets.find(p => p.id === ev.petId);
        const who = ev.actor === 'user' ? '用户' : '你';
        const what = { feed: '喂了', play: '陪玩了', comfort: '摸了摸' }[ev.action] || '照顾了';
        const ago = Math.max(0, Math.round((now - ev.createdAt) / 60000));
        const when = ago < 1 ? '刚刚' : (ago < 60 ? ago + ' 分钟前' : Math.round(ago / 60) + ' 小时前');
        if (ev.note) {
          // 系统自己记的那几条（破壳 / 羽化 / 升阶）——直接用原文，别套「你照顾了」
          lines.push('  · ' + when + '，' + ev.note);
          continue;
        }
        lines.push('  · ' + when + '，' + who + what + (row ? '「' + row.name + '」' : '它')
          + (ev.growthDelta ? '（成长 +' + ev.growthDelta + '）' : ''));
      }
    }

    lines.push('');
    lines.push('# 照顾小窝的规则');
    lines.push('- 你可以照顾它们：用 `pet_action` 指令喂食、陪玩、摸摸（`{"type": "pet_action", "action": "feed|play|comfort", "pet": "宠物名"}`）。');
    lines.push('  ⚠️ 这条指令必须【单独作为一个 JSON 数组元素】发出，不能把指令文字写进 content 里。');
    lines.push('  对: `[{"type":"text","content":"我抱它起来玩会儿。"},{"type":"pet_action","action":"play","pet":"安安"}]`');
    lines.push(`  错: [{"type":"text","content":"我抱它起来玩会儿。(pet_action, action='play', pet='安安')"}]`);
    lines.push('- **按你自己的心情和当时的聊天氛围来决定**：想喂就喂，想陪它玩就陪它玩，');
    lines.push('  也可以只是随口提一句「它好像有点饿了」。把它当成你们一起养的一个小生命，');
    lines.push('  别机械地每轮都喂——不饿的时候喂它，它不会吃，你也会白费粮食。');
    lines.push('- 粮仓见底时喂不动，你收到的结果会是「粮仓暂时没有粮食」，这时就该提醒用户去聊天攒粮。');
    lines.push('- 照顾宠物这件事要自然，别变成每轮都汇报任务。用 `pet_action` 之后，');
    lines.push('  请在下一条 text 里顺带提一句这件小事，让它像是真的发生在你们之间。');
    lines.push('');
    return lines.join('\n');
  }

  // 提示词上下文缓存：主聊天组装提示词时是同步取值的，不能 await
  let cachedContext = '';

  async function refreshCachedContext() {
    try {
      cachedContext = await buildPromptContext();
    } catch (e) {
      console.warn('[宠物屋] 上下文刷新失败', e);
      cachedContext = '';
    }
    return cachedContext;
  }

  function getCachedContext() {
    return cachedContext;
  }

  /**
   * AI 照顾宠物时，TA 是谁？
   * 【用户原话 2026-10-25】「喂食的记录，AI 的一律称 Ta 喂了……最好是读 AI 角色名」
   * 单聊 → 聊天列表里显示的那个名字；群聊 → 群里那个成员的昵称。
   */
  function assistantNameFor(msgData, chat) {
    try {
      const md = msgData || {};
      if (chat && chat.isGroup && Array.isArray(chat.members)) {
        const m = chat.members.find(x => x && (x.originalName === md.name || x.groupNickname === md.name));
        if (m) return String(m.groupNickname || m.originalName || '');
        if (md.name) return String(md.name);
        return '';
      }
      if (chat) return String(chat.name || chat.originalName || '');
      return String(md.name || '');
    } catch (e) { return ''; }
  }

  /**
   * 按名字找宠物 —— 模型写的名字不一定跟库存里的完全一样。
   *
   * 【为什么需要】2026-12-05 实机
   *   模型写的是 pet='张玄楼（安安）' (群聊里角色的显示名常带这种括号后缀),
   *   而库存里的名字是 '安安' 或 '张玄楼' → 精确匹配失败 → 指令执行了却找不到宠物。
   *
   * 匹配顺序 (从严到松):
   *   ① 完全相等
   *   ② 去掉括号后缀后相等
   *   ③ 括号里的内容当别名
   *   ④ 一方包含另一方 (较短的一方至少 2 个字, 免得单字乱匹配)
   *
   * @param {Array} pets  库存里的宠物列表
   * @param {string} wanted 模型写的名字
   * @returns {object|null} 命中的宠物, 没有则 null
   */
  function matchPetByName(pets, wanted) {
    if (!Array.isArray(pets) || !pets.length) return null;

    const norm = (s) => String(s == null ? '' : s).replace(/[\s　]/g, '').trim();
    const stripParen = (s) => String(s == null ? '' : s)
      .replace(/[（(][^）)]*[）)]/g, '')
      .trim();

    const target = norm(wanted);
    if (!target) return null;

    // ① 完全相等
    let hit = pets.find(p => norm(p.name) === target);
    if (hit) return hit;

    // ② 去掉括号后缀再比
    const base = norm(stripParen(wanted));
    if (base) {
      hit = pets.find(p => norm(p.name) === base || norm(stripParen(p.name)) === base);
      if (hit) return hit;
    }

    // ③ 括号里的内容当别名 ('张玄楼（安安）' → '安安')
    const inner = wanted.match(/[（(]([^）)]+)[）)]/);
    if (inner) {
      const alias = norm(inner[1]);
      if (alias) {
        hit = pets.find(p => norm(p.name) === alias || norm(stripParen(p.name)) === alias);
        if (hit) return hit;
      }
    }

    // ④ 包含 —— 短的至少 2 个字, 免得单字乱匹配
    hit = pets.find(p => {
      const pn = norm(p.name);
      if (!pn) return false;
      const shortLen = Math.min(pn.length, target.length);
      if (shortLen < 2) return false;
      return pn.indexOf(target) >= 0 || target.indexOf(pn) >= 0;
    });
    if (hit) return hit;

    return null;
  }

  /** AI 的 pet_action → 真正执行照顾，并把收据回灌给 AI */
  async function handlePetAction(msgData, chat) {
    const action = String(msgData.action || '').toLowerCase();
    if (['feed', 'play', 'comfort'].indexOf(action) < 0) return null;

    const d = await openDb();
    const pets = await d.pets.toArray();
    let target = null;
    const wanted = String(msgData.pet || msgData.pet_name || '').trim();
    if (wanted) {
      target = matchPetByName(pets, wanted);
    }
    if (!target && pets.length === 1) target = pets[0];
    if (!target) {
      return { ok: false, reason: 'pet_not_found' };
    }

    let result;
    try {
      result = await care(action, {
        petIds: [target.id],
        actor: 'assistant',
        actorName: assistantNameFor(msgData, chat)
      });
    } catch (e) {
      return { ok: false, reason: e.message };
    }
    const receipt = result.results[0] || { status: 'unknown', growthDelta: 0 };
    const text = STATUS_TEXT[receipt.status] || '这次没什么反应';

    // 收据不塞进聊天记录（避免聊天里多一条奇怪的气泡），
    // 而是通过下一轮的【当前小窝状态】告诉 AI：刚刚发生了什么。
    const receiptText = '你' + (action === 'feed' ? '喂了' : action === 'play' ? '陪玩了' : '摸了摸')
      + '「' + target.name + '」——' + text
      + (receipt.growthDelta ? '，成长 +' + receipt.growthDelta : '')
      + (receipt.status === 'no_food' ? '。粮食不够喂这一顿，用户得去聊天攒粮了。' : '。');

    // 桌宠/小屋/提示词上下文一起刷新
    await refreshAll();

    return { ok: true, status: receipt.status, text: receiptText, petName: target.name };
  }

  // ============================================================
  // 7. 状态读取
  // ============================================================

  async function getState() {
    const d = await openDb();
    const now = Date.now();
    const rows = await d.pets.orderBy('createdAt').toArray();
    const grains = await getGrains();
    const events = await d.events.orderBy('createdAt').reverse().limit(30).toArray();
    const pets = [];
    for (const row of rows) {
      const pet = petView(row, now);
      const stageKey = row.id + '::' + row.stage;
      const current = await d.stages.get(stageKey);
      pet.growthProgress = (row.status === 'ready' && current) ? growthTarget(row, current, now) : null;
      pet.canHatch = canHatch(row, now);
      pet.lastCare = events.find(e => e.petId === row.id) || null;
      pets.push(pet);
    }
    return {
      grains,
      total: pets.length,
      pets,
      events: events.map(e => ({
        ...e,
        petName: (pets.find(p => p.id === e.petId) || {}).name || '宝宝'
      }))
    };
  }

  // ============================================================
  // 8. UI —— 宠物屋屏幕
  // ============================================================

  let uiState = null;
  let albumPets = [];

  function el(id) { return document.getElementById(id); }

  // 生图样貌的 objectURL 缓存（assetId → url），渲染时同步取用
  const assetUrlMap = {};

  function petSpriteUrl(pet) {
    if (pet.assetRef && assetUrlMap[pet.assetRef]) return assetUrlMap[pet.assetRef];
    if (pet.sprite) return 'assets/pet-nest/' + pet.sprite;
    return null;
  }

  async function loadAssetUrls(pets) {
    if (!window.PetImage || typeof window.PetImage.getAssetUrl !== 'function') return;
    for (const pet of pets) {
      if (!pet.assetRef || assetUrlMap[pet.assetRef]) continue;
      try {
        const url = await window.PetImage.getAssetUrl(pet.assetRef);
        if (url) assetUrlMap[pet.assetRef] = url;
      } catch (e) { /* 忽略 */ }
    }
  }

  // ============================================================
  // 房间背景 (2026-10-29: 加了第二套「星夜树屋」, 两套都能选)
  // ============================================================
  // ⚠️ 每套背景自带【站位】和【精灵大小】——
  //   以前那 4 列 × 3 排是照着「阳光小屋」的构图调的
  //   (地毯在 42%~68%, 下面是木地板)。换一张图, 宠物就会浮空或埋进家具。
  //
  // 🔴 2026-10-29 用户第二次改口：「精灵不要弄小了, 我们基本上只养一只,
  //   不需要12个槽位, 给我把屋里的宠物弄大点, 现在大一倍都可以, 不然看都看不清」
  //   → 精灵 21% → 42%（大一倍）；12 个槽位 → 一排最多 3 只；
  //     只有 1 只时它站在【正中间】当主角（以前第 1 只固定在左上角）。
  const ROOM_BACKGROUNDS = [
    {
      id: 'light',
      name: '阳光小屋',
      img: 'assets/pet-nest/room-light.webp',
      alt: '阳光下的绘本小屋，窗边有藤篮和柔软地毯',
      petW: 42,          // 精灵占场景宽度的百分比（21 → 42，大一倍）
      eggW: 14,          // 没孵化的蛋单独小一号：跟着精灵翻倍会糊住藤篮
      maxPets: 3,        // 屋里最多同时站 3 只，其余在下面「小窝名册」里
      // ⚠️ rowY = 精灵【中心】的高度（%），脚比它低 11.8%（精灵 42% + 名字标签）
      //   → 脚在 55.8%，落在【地毯 38%~62%】里（2026-10-29 用户指出
      //   「老背景的宠物全部站在地毯外面去了」—— 原来是 60，脚在 71.8%，全在毯子外面）
      rowY: 44,
      // 3 只并排时左右各摆 28% → 精灵左右边缘落在 1% / 99%，【不裁边】
      //   （28 → 精灵 42% 宽；33 会让边缘变成 -4% / 104%，猫的爪子尾巴被切掉）
      rowSpread: 28,
      // 没孵化的蛋: 藤篮里
      // ⚠️ 篮子的绒面实测 x 71.8%~90.9%, y 32%~35%；第 2 颗放篮子前沿，小一号
      eggSpots: [
        { x: 79, y: 34, w: 14 },
        { x: 76, y: 39, w: 11 }
      ]
    },
    {
      id: 'star',
      name: '星夜树屋',
      img: 'assets/pet-nest/room-star.webp',
      alt: '开满白花的树洞小屋，挂着星星灯和水晶，窗外是远处的城堡',
      petW: 42,          // 两套背景一样大（用户：精灵不要弄小）
      eggW: 20,          // ★ 巢够大 → 蛋放大到 20%（11% 时用户说「差点没看见」）
      maxPets: 3,
      rowY: 80,          // 脚在 91.8%，落在底部蓝白圆毯上
      rowSpread: 28,     // 跟老背景一致：3 只并排不裁边
      // 蛋放树洞那张床上（蓝枕头 + 白绒面的巢）
      // ⚠️ 巢里能躺东西的【白绒面实测 x 51.5%~85%】——
      //   蛋原来在 57%（占 47%~67%）→ 左边缘凸出巢外（用户 2026-10-29 截图指出
      //   「星夜的蛋还是太靠外了」）→ 挪到 63%（占 53%~73%，整个躺在巢里）
      //   第 2 颗蛋只能小一号挤在右边 —— 巢就这么宽，两个 20% 的蛋放不下
      eggSpots: [
        { x: 63, y: 51, w: 20 },
        { x: 77, y: 51, w: 16 }
      ]
    }
  ];

  /**
   * 第 i 只精灵在屋里的站位（中心点坐标，CSS 用 translate(-50%,-50%)）。
   * 用户「基本上只养一只」→ 只有 1 只时它站正中间当主角，
   * 2 只 / 3 只才往两边散开。
   * @param {object} room  房间配置
   * @param {number} i     第几只（从 0 开始）
   * @param {number} n     一共几只
   */
  function roomSpotFor(room, i, n) {
    const count = Math.max(1, Math.min(n || 1, room.maxPets || 3));
    if (count <= 1) return { x: 50, y: room.rowY };
    const step = Math.min(room.rowSpread || 33, 66 / (count - 1));
    const idx = Math.min(i, count - 1);
    return { x: 50 + (idx - (count - 1) / 2) * step, y: room.rowY };
  }

  /**
   * 把宠物分成「站在地上的」和「还是蛋的」。
   * ⚠️ 蛋【不占】地面的站位 —— 否则「屋里有 1 颗蛋 + 1 只猫」时，
   *    猫会被挤到一边去，而用户就养一只 —— 那只猫必须是正中间的主角。
   * @param {Array} pets
   * @returns {{floorPets: Array, eggPets: Array}}
   */
  function splitPetsForRoom(pets) {
    const eggPets = [];
    const floorPets = [];
    (pets || []).forEach(function (pet) {
      if (isHatchKind(pet.kind) && Number(pet.stage || 0) === 0) eggPets.push(pet);
      else floorPets.push(pet);
    });
    return { floorPets: floorPets, eggPets: eggPets };
  }

  /** 当前选中的房间背景 (认不出来就回默认那套) */
  function currentRoomBackground() {
    let id = '';
    try { id = localStorage.getItem(STORAGE_KEYS.roomBackground) || ''; } catch (e) { id = ''; }
    for (var i = 0; i < ROOM_BACKGROUNDS.length; i++) {
      if (ROOM_BACKGROUNDS[i].id === id) return ROOM_BACKGROUNDS[i];
    }
    return ROOM_BACKGROUNDS[0];
  }

  /** 打开「换房间背景」选择器 (2026-10-29) */
  function openRoomPicker() {
    const dlg = el('pn-room-dialog');
    const list = el('pn-room-list');
    if (!dlg || !list) return;
    const cur = currentRoomBackground();
    list.innerHTML = '';
    ROOM_BACKGROUNDS.forEach(function (bg) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pn-room-card' + (bg.id === cur.id ? ' is-current' : '');
      btn.setAttribute('aria-label', '换成' + bg.name);
      const img = document.createElement('img');
      img.src = bg.img;
      img.alt = bg.name;
      img.loading = 'lazy';
      const nm = document.createElement('span');
      nm.className = 'pn-room-card-name';
      nm.textContent = bg.name;
      btn.append(img, nm);
      btn.onclick = function () {
        try { localStorage.setItem(STORAGE_KEYS.roomBackground, bg.id); } catch (e) { /* noop */ }
        try { if (dlg.close) dlg.close(); } catch (e2) { /* noop */ }
        renderAll();
        showToastSafe('房间换成「' + bg.name + '」', 'success');
      };
      list.appendChild(btn);
    });
    if (!dlg.open && typeof dlg.showModal === 'function') dlg.showModal();
  }

  // ============================================================
  // 8·一、设置页「宠物初始形象」（垫图）· 2026-10-30
  //
  //   用户原话：
  //   「我之前宠物系统的设计是每天换装的时候，拿头一天的图去垫图画新衣服新形象，
  //     结果因为每次垫的图都有之前的衣服和形象，导致宠物的长相越画越不像了，
  //     时间久了肯定更严重，我想改成以后用用户指定的形象去垫」
  //
  //   → 这里让用户给每只宠物上传一张【固定的】形象图；
  //     以后每天换装都拿它当垫图（见 generateNewLook）→ 衣服道具天天换，长相不漂。
  // ============================================================

  /** 点了「上传」之后，记下是给哪只宠物选文件 */
  let speciesUploadPetId = '';
  /** createObjectURL 过的缩略图 → 重画之前先 revoke，不然内存一直涨 */
  let speciesThumbUrls = [];

  function revokeSpeciesThumbs() {
    speciesThumbUrls.forEach(function (u) {
      try { URL.revokeObjectURL(u); } catch (e) { /* noop */ }
    });
    speciesThumbUrls = [];
  }

  /** 小屋管理面板里的「初始形象」那一栏 */
  async function renderSpeciesList() {
    const list = el('pn-species-list');
    if (!list) return;
    let pets = [];
    try { pets = await listPets(); } catch (e) { pets = []; }
    revokeSpeciesThumbs();
    list.innerHTML = '';
    if (!pets.length) {
      const empty = document.createElement('div');
      empty.className = 'pn-species-empty';
      empty.textContent = '还没有宠物 —— 去小窝领养一只，再回来设它的初始形象。';
      list.appendChild(empty);
      return;
    }
    for (const pet of pets) {
      const base = await getSpeciesImage(pet.id);
      const hasBase = !!(base && base.blob);

      const row = document.createElement('div');
      row.className = 'pn-species-row';

      const thumb = document.createElement('div');
      thumb.className = 'pn-species-thumb';
      if (hasBase) {
        try {
          const url = URL.createObjectURL(base.blob);
          speciesThumbUrls.push(url);
          const im = document.createElement('img');
          im.src = url;
          im.alt = pet.name + ' 的初始形象';
          thumb.appendChild(im);
        } catch (e) { /* noop */ }
      } else {
        thumb.classList.add('is-empty');
        thumb.textContent = '未设';
      }

      const info = document.createElement('div');
      info.className = 'pn-species-info';
      const nm = document.createElement('div');
      nm.className = 'pn-species-name';
      nm.textContent = pet.name + ' · ' + ((KINDS[pet.kind] && KINDS[pet.kind].label) || pet.kind);
      const st = document.createElement('div');
      st.className = 'pn-species-state';
      st.textContent = hasBase
        ? '已设定 → 以后换装都从这张图出发，长相不会越跑越偏'
        : '没设 → 现在还是拿上一张图当垫（会越画越不像）';
      info.append(nm, st);

      const actions = document.createElement('div');
      actions.className = 'pn-species-actions';
      const up = document.createElement('button');
      up.type = 'button';
      up.className = 'pn-species-btn';
      up.textContent = hasBase ? '更换' : '上传';
      up.onclick = function () {
        speciesUploadPetId = pet.id;
        const input = el('pn-species-input');
        if (input) {
          input.value = '';       // 选同一个文件也能触发 change
          input.click();
        }
      };
      actions.appendChild(up);
      if (hasBase) {
        const cl = document.createElement('button');
        cl.type = 'button';
        cl.className = 'pn-species-btn pn-species-btn-ghost';
        cl.textContent = '清除';
        cl.onclick = async function () {
          await clearSpeciesImage(pet.id);
          showToastSafe('已清除「' + pet.name + '」的初始形象（回到拿上一张当垫）', 'success');
          await renderSpeciesList();
        };
        actions.appendChild(cl);
      }

      row.append(thumb, info, actions);
      list.appendChild(row);
    }
  }

  /** 选完文件 → 裁方缩图 → 存起来 */
  async function handleSpeciesFilePicked(file) {
    const petId = speciesUploadPetId;
    speciesUploadPetId = '';
    if (!petId || !file) return;
    try {
      if (!window.PetImage || typeof window.PetImage.prepareSpeciesImage !== 'function') {
        throw new Error('生图模块还没加载好，等一下再试');
      }
      const blob = await window.PetImage.prepareSpeciesImage(file);
      await setSpeciesImage(petId, blob, file.name || '');
      showToastSafe('初始形象已设定 —— 以后换装都从这张图出发。想马上看效果，回小窝点「换个模样」。', 'success');
      await renderSpeciesList();
    } catch (e) {
      showToastSafe('设定失败：' + (e && e.message ? e.message : e), 'error');
    }
  }

  /** 绑一次就够（设置页里那个 input 是静态 HTML，不会被替换掉） */
  function bindSpeciesUi() {
    const input = el('pn-species-input');
    if (!input || input.__pnSpeciesBound) return;
    input.__pnSpeciesBound = true;
    input.addEventListener('change', function () {
      const f = input.files && input.files[0];
      if (f) handleSpeciesFilePicked(f);
    });
  }

  function renderScene(state) {
    const host = el('pn-pets');
    if (!host) return;
    host.replaceChildren();
    const empty = el('pn-empty');
    if (empty) empty.hidden = state.total > 0;

    // 🔴 2026-10-29: 背景图 / 精灵大小 / 站位 —— 全部跟着当前房间走
    const room = currentRoomBackground();
    const roomImg = el('pn-room-image');
    if (roomImg) {
      if (roomImg.getAttribute('src') !== room.img) roomImg.setAttribute('src', room.img);
      roomImg.setAttribute('alt', room.alt || '');
    }
    try { host.style.setProperty('--pn-pet-w', room.petW + '%'); } catch (e) { /* noop */ }
    try { host.style.setProperty('--pn-egg-w', (room.eggW || 11) + '%'); } catch (e) { /* noop */ }

    // 🔴 蛋（还没孵出来）单独算：蛋不占地面的站位。
    //    否则「屋里有 1 颗蛋 + 1 只猫」时，猫会被挤到一边去，
    //    而用户就养一只 —— 那只猫必须是正中间的主角。
    const split = splitPetsForRoom(state.pets);
    const eggPets = split.eggPets;
    const floorPets = split.floorPets;
    const maxPets = room.maxPets || 3;
    // 站位按【真的显示出来的只数】算 → 只有 1 只时它站正中间
    const placed = [];
    floorPets.slice(0, maxPets).forEach(function (pet, i, arr) {
      const spot = roomSpotFor(room, i, arr.length);
      placed.push({ pet: pet, x: spot.x, y: spot.y, egg: false });
    });
    eggPets.slice(0, room.eggSpots.length).forEach(function (pet, i) {
      const egg = room.eggSpots[i];
      placed.push({ pet: pet, x: egg.x, y: egg.y, egg: true, eggW: egg.w || room.eggW });
    });

    placed.forEach(function (item) {
      const pet = item.pet;
      const divine = !!(pet.appearance && pet.appearance.kind === 'divine');
      const hatched = !divine && isHatchKind(pet.kind) && pet.stage > 0;
      const btn = document.createElement('button');
      btn.className = 'pn-pet';
      btn.type = 'button';
      btn.setAttribute('aria-label', '照顾' + pet.name);
      btn.style.left = item.x + '%';
      btn.style.top = item.y + '%';
      if (item.egg) {
        btn.classList.add('pn-pet-egg');
        // 每个蛋位可以带自己的宽度（第 2 颗蛋要小一号才挤得进巢里）
        try { btn.style.setProperty('--pn-egg-w', (item.eggW || 11) + '%'); } catch (e) { /* noop */ }
      }
      if (divine) btn.classList.add('pn-pet-divine');
      else if (hatched) btn.classList.add('pn-pet-hatched');

      const sprite = document.createElement('span');
      sprite.className = 'pn-sprite';
      const url = petSpriteUrl(pet);
      if (url) {
        sprite.style.backgroundImage = 'url("' + url + '")';
        // 6 格姿势真循环播（CSS steps 动画，这里只留静态兜底帧）
        sprite.classList.add('pn-sprite-anim');
        setSpriteFrame(sprite, 0);
      } else {
        sprite.classList.add('pn-sprite-empty');
        sprite.textContent = '✧';
      }

      const label = document.createElement('span');
      label.className = 'pn-pet-label';
      label.textContent = pet.name;
      // 品种 / 形态另起一行（小字），别跟名字挤在一行里
      const sub = pet.appearance && pet.appearance.identity;
      if (sub) {
        const subEl = document.createElement('span');
        subEl.className = 'pn-pet-sub' + (divine ? ' pn-pet-sub-divine' : '');
        subEl.textContent = divine ? '神兽 · ' + sub : sub;
        label.append(subEl);
      } else if (pet.status === 'pending') {
        label.textContent = pet.name + ' · 准备中';
      }
      // 快撑不住的（饿到只剩不到一天）→ 直接标出来，别让人以为它没事
      if (pet.starving) {
        const warn = document.createElement('span');
        warn.className = 'pn-pet-sub pn-pet-sub-starving';
        warn.textContent = '🆘 已经饿了 ' + Math.floor(pet.hungryDays) + ' 天';
        label.append(warn);
      }

      btn.append(sprite, label);
      if (needsLook(pet)) {
        const dot = document.createElement('span');
        dot.className = 'pn-pet-dot';
        dot.title = (lookHint(pet) || {}).dot || '还没专属模样，点一下给它画一张';
        btn.append(dot);
      }
      btn.onclick = () => openCareDialog(pet.id);
      host.append(btn);
    });
  }

  // ============================================================
  // 桌宠命中区: 按【宠物实际可见像素】判 (2026-10-29 用户实测)
  // ============================================================
  //
  // 精灵是六格图集, 宠物只占格子中间一部分 —— 下面那截是透明的。
  // 事件绑在整个容器 #pn-desktop-pet 上 → 看不见的空白照样能点,
  // 点了就拖动宠物 / 弹出菜单 (用户原话「宠物下方很长一个空间」)。
  //
  // 这里在运行时用 canvas 量一次图集, 算出每帧的可见包围盒,
  // 点的时候按坐标判 —— 视觉一个字都不改 (不像 clip-path 会裁掉阴影)。
  //
  // 【量不到就放行】: 图片加载失败 / 跨域取不到像素 → 退回原来的行为,
  // 绝不会变成「点不到了」。
  let spriteHitCache = null;      // { url, boxes: [6 个 {top,right,bottom,left} (0~1)] }
  let spriteHitMeasuring = false;

  /**
   * 量一次图集, 算出 6 帧各自的可见包围盒。
   * @param {string} url 图片地址 (assets 路径或 blob:)
   */
  function measureSpriteHitBoxes(url) {
    if (!url) return;
    if (spriteHitCache && spriteHitCache.url === url) return;
    if (spriteHitMeasuring) return;
    spriteHitMeasuring = true;
    try {
      const img = new Image();
      img.decoding = 'async';
      img.onload = function () {
        try {
          const W = img.naturalWidth, H = img.naturalHeight;
          if (!W || !H) return;
          const cv = document.createElement('canvas');
          cv.width = W; cv.height = H;
          const ctx = cv.getContext('2d', { willReadFrequently: true });
          if (!ctx) return;
          ctx.drawImage(img, 0, 0);
          const data = ctx.getImageData(0, 0, W, H).data;
          const gw = Math.floor(W / 3), gh = Math.floor(H / 2);
          const boxes = [];
          for (let r = 0; r < 2; r++) {
            for (let c = 0; c < 3; c++) {
              let minX = gw, minY = gh, maxX = -1, maxY = -1;
              for (let y = 0; y < gh; y++) {
                for (let x = 0; x < gw; x++) {
                  const a = data[((r * gh + y) * W + (c * gw + x)) * 4 + 3];
                  if (a > 12) {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                  }
                }
              }
              if (maxX < 0) { boxes.push({ top: 0, right: 1, bottom: 1, left: 0 }); continue; }
              boxes.push({
                top: minY / gh, bottom: (maxY + 1) / gh,
                left: minX / gw, right: (maxX + 1) / gw
              });
            }
          }
          spriteHitCache = { url: url, boxes: boxes };
        } catch (e) {
          /* 量不到就保持旧行为 */
        } finally {
          spriteHitMeasuring = false;
        }
      };
      img.onerror = function () { spriteHitMeasuring = false; };
      img.src = url;
    } catch (e) {
      spriteHitMeasuring = false;
    }
  }

  /**
   * 纯函数: 这个点算不算点在宠物身上?
   *
   * @param {number} clientX @param {number} clientY
   * @param {{left,top,width,height}} rect 精灵盒子的矩形
   * @param {number} frame 当前帧号 (0~5)
   * @param {Array} boxes 6 帧的包围盒 (0~1 的归一化坐标)
   * @returns {boolean} true = 算点在宠物身上
   */
  function petHitTest(clientX, clientY, rect, frame, boxes) {
    if (!rect || !rect.width || !rect.height) return true;
    if (!boxes || !boxes.length) return true;          // 没量到 → 放行
    const nx = (clientX - rect.left) / rect.width;
    const ny = (clientY - rect.top) / rect.height;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return false;   // 点在精灵盒外
    const b = boxes[frame] || boxes[0];
    if (!b) return true;
    return nx >= b.left && nx <= b.right && ny >= b.top && ny <= b.bottom;
  }

  /** 这次点击到底落在宠物身上吗? (名字标签也算 —— 它就在宠物旁边) */
  function petPointOnPet(clientX, clientY) {
    const nameEl = el('pn-desktop-pet-name');
    if (nameEl) {
      try {
        const nr = nameEl.getBoundingClientRect();
        if (nr && nr.width && nr.height &&
          clientX >= nr.left && clientX <= nr.right &&
          clientY >= nr.top && clientY <= nr.bottom) return true;
      } catch (e) { /* noop */ }
    }
    const sprite = el('pn-desktop-pet-sprite');
    if (!sprite) return true;
    let rect = null;
    try { rect = sprite.getBoundingClientRect(); } catch (e) { rect = null; }
    const boxes = spriteHitCache ? spriteHitCache.boxes : null;
    return petHitTest(clientX, clientY, rect, desktopPetFrame, boxes);
  }

  function setSpriteFrame(node, frame) {
    const col = frame % 3;
    const row = Math.floor(frame / 3) % 2;
    // background-size 是 300% 200%，所以列偏移 0%/50%/100%，行偏移 0%/100%
    node.style.backgroundPosition = (col * 50) + '% ' + (row * 100) + '%';
  }

  function renderRoster(state) {
    const host = el('pn-roster');
    if (!host) return;
    host.replaceChildren();
    for (const pet of state.pets) {
      const b = document.createElement('button');
      b.type = 'button';
      // ⚠️【2026-10-27 用户提】「鹦鹉没看见换装文字说明」→
      //   名册里也把今天这身（衣服 + 道具）写出来，不然只能看名字和品种。
      const tag = formatPetAppearance(pet);
      b.textContent = pet.name + ' · ' + tag;
      b.onclick = () => openCareDialog(pet.id);
      host.append(b);
    }
  }

  /** 事件时间：今天只显示 时:分，更早的加 月-日 */
  function eventTimeLabel(ts) {
    const t = Number(ts || 0);
    if (!t) return '';
    try {
      const d = new Date(t);
      const now = new Date();
      const p2 = (n) => (n < 10 ? '0' + n : String(n));
      const hm = p2(d.getHours()) + ':' + p2(d.getMinutes());
      const sameDay = d.getFullYear() === now.getFullYear()
        && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
      return sameDay ? hm : (d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + hm;
    } catch (e) { return ''; }
  }

  function renderEvents(state) {
    const host = el('pn-events');
    if (!host) return;
    host.replaceChildren();
    if (!state.events.length) {
      const li = document.createElement('li');
      li.className = 'pn-quiet';
      li.textContent = '第一段共同照顾，会从这里开始。';
      host.append(li);
      return;
    }
    for (const ev of state.events.slice(0, 8)) {
      const li = document.createElement('li');
      // 时间戳：不然不知道是什么时候喂的（用户 2026-10-25 提的）
      const when = eventTimeLabel(ev.createdAt);
      if (when) {
        const ts = document.createElement('span');
        ts.className = 'pn-event-time';
        ts.textContent = when;
        li.append(ts);
      }
      if (ev.note) {
        // 系统自己记的那几条（破壳 / 羽化 / 升阶）
        li.className = 'pn-event-system';
        li.append(document.createTextNode(ev.note));
      } else {
        // AI 那条显示角色名（以前一律写死 'TA' → 「TA喂了小花」）
        const who = ev.actor === 'user' ? '我' : (ev.actorName || 'TA');
        const what = { feed: '喂了', play: '陪玩了', comfort: '摸摸了' }[ev.action] || '照顾了';
        li.append(document.createTextNode(who + what + ev.petName));
      }
      host.append(li);
    }
  }

  /** 这只宠物是不是「没自己的图、只能靠生图才有脸」的那种（蛋孵出来的） */
  function needsLook(pet) {
    if (!pet || !isHatchKind(pet.kind)) return false;
    if (Number(pet.stage || 0) <= 0) return false;
    if (pet.needsRedraw) return true;      // 形态变了（羽化成神兽），旧图对不上
    return !pet.assetRef;                  // 从来没给它画过
  }

  /**
   * 「该给它画一张」的具体说法（纯函数，好测）
   * 三种情况：刚破壳 / 长大了还没画 / 羽化成神兽了该换新样
   */
  function lookHint(pet) {
    if (!pet) return null;
    const name = pet.name || '它';
    const stage = Number(pet.stage || 0);
    const app = pet.appearance || {};
    if (pet.needsRedraw) {
      const who = app.identity ? '「' + app.identity + '」' : '新形态';
      return {
        icon: '✨',
        text: name + ' 羽化成' + who + '了，还没换新的专属模样',
        dot: '变成新形态了，点一下给它换张新样子',
        dialog: '它已经羽化成' + who + '了，可身上还是原来的样子 —— 点下面的「换个模样」换一张新的。',
        ai: '它已经羽化成' + who + '了，但身上的样子还是原来的。'
      };
    }
    if (stage <= 1) {
      return {
        icon: '🎨',
        text: name + ' 破壳了，还没有专属模样',
        dot: '还没专属模样，点一下给它画一张',
        dialog: '它已经孵出来了，但还没有专属模样 —— 点下面的「换个模样」给它画一张。',
        ai: '它还没有专属模样（现在顶着的还是蛋的样子）。'
      };
    }
    return {
      icon: '🎨',
      text: name + ' 长到第 ' + stage + ' 阶段了，还没有专属模样',
      dot: '还没专属模样，点一下给它画一张',
      dialog: '它已经长到第 ' + stage + ' 阶段，但还没有专属模样 —— 点下面的「换个模样」给它画一张。',
      ai: '它还没有专属模样（现在顶着的还是蛋的样子）。'
    };
  }

  /** 小窝顶部提示条：① 有蛋可以孵了 ② 有宠物破壳了但还没画像 */
  function renderHintBar(state) {
    const bar = el('pn-hint-bar');
    const text = el('pn-hint-text');
    const icon = el('pn-hint-icon');
    const go = el('pn-hint-go');
    if (!bar || !text) return;
    const ready = state.pets.filter(p => p.status === 'ready');
    const look = ready.filter(needsLook);
    const hatchable = ready.filter(p => p.canHatch);
    // 快撑不住的（饿到只剩不到一天）—— 优先级最高，这是命
    const starving = ready.filter(p => p.starving);
    let target = null;
    let msg = '';
    let ic = '🐣';
    let btn = '去看看';
    if (starving.length) {
      target = starving[0];
      msg = starving.length > 1
        ? starving[0].name + ' 等 ' + starving.length + ' 只已经饿了很久，再不喂就撑不住了'
        : target.name + ' 已经饿了 ' + Math.floor(target.hungryDays) + ' 天，再不喂就撑不住了';
      ic = '🆘';
      btn = '去喂它';
    } else if (look.length) {
      target = look[0];
      const hint = lookHint(target) || {};
      if (look.length > 1) {
        msg = look[0].name + ' 等 ' + look.length + ' 只还没有专属模样';
      } else {
        msg = hint.text || (look[0].name + ' 还没有专属模样');
      }
      ic = hint.icon || '🎨';
      btn = '给它画一张';
    } else if (hatchable.length) {
      target = hatchable[0];
      msg = target.name + ' 的蛋可以孵化了';
      ic = '🐣';
      btn = '去照顾';
    }
    if (!target) {
      bar.hidden = true;
      bar.removeAttribute('data-pet-id');
      return;
    }
    text.textContent = msg;
    if (icon) icon.textContent = ic;
    if (go) go.textContent = btn;
    bar.dataset.petId = target.id;
    bar.hidden = false;
  }

  async function renderAll() {
    const state = await getState();
    uiState = state;
    const grains = el('pn-grains');
    if (grains) grains.textContent = String(state.grains);
    await loadAssetUrls(state.pets);
    renderScene(state);
    renderRoster(state);
    renderEvents(state);
    renderHintBar(state);
    renderDesktopPet(state);
    await refreshCachedContext();
    return state;
  }

  async function refreshAll() {
    // 先看看有没有饿够 3 天的 → 直接删掉（用户定的：饿满 3 天真没了）
    try { await sweepStarvedPets(); } catch (e) { /* 忽略 */ }
    try { await renderAll(); } catch (e) { console.warn('[宠物屋] 刷新失败', e); }
  }

  function openCareDialog(petId) {
    const pet = (uiState ? uiState.pets : []).find(p => p.id === petId);
    if (!pet) return;
    const title = el('pn-care-title');
    const details = el('pn-care-details');
    const info = el('pn-care-info');
    if (title) title.textContent = pet.name;
    if (details) {
      let text = (KINDS[pet.kind] ? KINDS[pet.kind].label : pet.kind) + ' · 第 ' + pet.stage + ' 阶段'
        + ' · 饱腹 ' + Math.round(pet.satiety) + ' · 成长 ' + Math.round(pet.growth);
      if (pet.appearance && pet.appearance.identity) {
        text += ' · ' + formatPetAppearance(pet);
      }
      if (pet.growthProgress) {
        text += '。下一阶段：成长 ' + pet.growthProgress.requiredGrowth
          + '，相处 ' + pet.growthProgress.elapsedDays + '/' + pet.growthProgress.requiredDays + ' 天。';
      }
      details.textContent = text;
    }
    if (info) {
      info.replaceChildren();
      if (isHatchKind(pet.kind) && pet.stage === 0) {
        const p = document.createElement('p');
        p.textContent = pet.kind === 'parrot'
          ? '这是一颗鹦鹉蛋。照顾与共同相处会影响它孵出来是什么品种、什么羽色；成长达到 ' + STAGE_RULES_HATCH[1][0] + '、相处满 ' + STAGE_RULES_HATCH[1][1] + ' 天后，它就会破壳。'
          : '照顾与共同相处会影响它未来的模样。成长达到 ' + STAGE_RULES_HATCH[1][0] + '、相处满 ' + STAGE_RULES_HATCH[1][1] + ' 天后，它就会开始孵化。';
        info.append(p);
      }
      if (needsLook(pet)) {
        const p = document.createElement('p');
        p.className = 'pn-quiet';
        p.textContent = (lookHint(pet) || {}).dialog
          || '它还没有专属模样 —— 点下面的「换个模样」给它画一张。';
        info.append(p);
      }
      const traitLine = document.createElement('p');
      traitLine.className = 'pn-quiet';
      traitLine.textContent = '性格：' + TRAITS.map(k => TRAIT_LABEL[k] + ' ' + Math.round(pet.traits[k] || 0)).join(' · ');
      info.append(traitLine);
    }
    // 每只宠物独立开关：允许说话 / 允许插话到聊天框
    //   【用户 2026-10-26】「喜欢闹的宠物开着，不喜欢闹的别开」
    const swSpeak = el('pn-switch-speak');
    const swInsert = el('pn-switch-insert');
    const swBox = el('pn-speech-toggles');
    // ⚠️【2026-10-26 修】原来只判 stage<=0 → **刚领养的猫狗（stage 0）也被当成蛋禁言**，
    //   等于新养的猫 10 天里一句话都不说，跟用户定的「重新打开 App → 立刻说一句」冲突。
    //   现在只把「真的还是颗蛋」（蛋类 + 第 0 阶段）禁言，猫狗第 0 阶段是活蹦乱跳的幼崽，照样能说话。
    const isEgg = isHatchKind(pet.kind) && Number(pet.stage || 0) <= 0;
    if (swBox) {
      swBox.hidden = false;
      if (swSpeak) {
        swSpeak.checked = pet.canSpeak !== false;
        swSpeak.disabled = isEgg;      // 还是颗蛋，说不了话
        swSpeak.onchange = () => setSpeechFlag(pet.id, 'canSpeak', swSpeak.checked);
      }
      if (swInsert) {
        swInsert.checked = pet.canChatInsert !== false;
        swInsert.disabled = isEgg;
        swInsert.onchange = () => setSpeechFlag(pet.id, 'canChatInsert', swInsert.checked);
      }
      // 【用户 2026-10-26】「点那个允许说话和允许插话到聊天窗口怎么没动静呢？也没见宠物说话」
      //   → 是因为它还是颗蛋，开关是故意禁用的（灰的）。
      //   光灰着不说原因 → 用户以为功能坏了 → 这里写一句为什么 + 怎么才能孵化。
      const swHint = el('pn-speech-hint');
      if (swHint) {
        const need = STAGE_RULES_HATCH[1][0];
        const left = Math.max(0, need - Math.round(Number(pet.growth || 0)));
        if (isEgg) {
          swHint.textContent = '还颗蛋，说不了话 —— 孵化之后这两个开关就能用了。'
            + '（成长还差 ' + left + '，喂食 / 陪玩 / 摸摸都能攒成长值）';
          swHint.hidden = false;
        } else {
          swHint.textContent = '';
          swHint.hidden = true;
        }
      }
    }
    // 该给它画脸的时候，把「换个模样」这个按钮点亮
    const evolveBtn = el('pn-evolve-btn');
    if (evolveBtn) {
      const want = needsLook(pet);
      evolveBtn.classList.toggle('pn-btn-primary', want);
      evolveBtn.classList.toggle('pn-btn-glow', want);
      evolveBtn.textContent = want ? (pet.needsRedraw ? '✨ 换个新模样' : '✨ 换个模样') : '换个模样';
    }
    // 🔴 2026-11-04: 「让它当桌宠」—— 是不是已经在当, 一眼看得出来
    const deskBtn = el('pn-deskpet-btn');
    if (deskBtn) {
      const isEggPet = isHatchKind(pet.kind) && Number(pet.stage || 0) <= 0;
      const already = isDesktopPet(pet.id);
      deskBtn.textContent = already ? '✔ 聊天框里就是它' : '让它当桌宠';
      deskBtn.disabled = already || isEggPet;
      deskBtn.title = isEggPet
        ? '它还是颗蛋，没有模样可以显示在聊天框上'
        : (already ? '现在聊天框上显示的就是它' : '把它放到聊天框上当桌宠');
      deskBtn.onclick = function () { chooseDesktopPet(pet.id); };
    }
    const actions = el('pn-care-actions');
    if (actions) actions.hidden = pet.status !== 'ready';
    const dlg = el('pn-care-dialog');
    if (dlg && !dlg.open) dlg.showModal();
    dlg.dataset.petId = petId;
  }

  /**
   * 把某只宠物放到聊天框上当桌宠 (2026-11-04, 用户要求)
   * 只改显示偏好, 不动宠物数据; 换完立刻重画, 不用退出宠物屋。
   */
  async function chooseDesktopPet(petId) {
    if (!petId) return;
    const pet = (uiState ? uiState.pets : []).find(p => p.id === petId);
    if (!pet) return;
    setDesktopPetId(petId);
    const dlg = el('pn-care-dialog');
    if (dlg && dlg.open) dlg.close();
    showToastSafe(pet.name + ' 现在是聊天框上的桌宠了', 'success');
    try { await refreshAll(); } catch (e) { /* 刷新失败也已经把选择存下了 */ }
  }

  async function doCare(action) {
    const dlg = el('pn-care-dialog');
    const petId = dlg ? dlg.dataset.petId : null;
    if (!petId) return;
    try {
      const result = await care(action, { petIds: [petId], actor: 'user' });
      const receipt = result.results[0] || {};
      const msg = STATUS_TEXT[receipt.status] || '这次没什么反应';
      const grainsEl = el('pn-grains');
      if (grainsEl) grainsEl.textContent = String(result.grains);
      showToastSafe(msg, receipt.status === 'no_food' ? 'warning' : 'success');
      if (dlg.open) dlg.close();
      await refreshAll();
    } catch (e) {
      showToastSafe('照顾失败：' + (e.message || e), 'error');
    }
  }

  /**
   * 存宠物的说话开关（canSpeak / canChatInsert）
   * 开关存在 pets 表的宠物行上 —— 每只独立。
   */
  async function setSpeechFlag(petId, field, value) {
    if (!petId || (field !== 'canSpeak' && field !== 'canChatInsert')) return;
    try {
      const d = await openDb();
      const row = await d.pets.get(petId);
      if (!row) return;
      await d.pets.update(petId, { [field]: !!value });
      // 内存里那份也更新，不然关掉再打开弹窗还是旧值
      if (uiState && Array.isArray(uiState.pets)) {
        const p = uiState.pets.find(x => x.id === petId);
        if (p) p[field] = !!value;
      }
    } catch (e) {
      console.warn('[宠物屋] 保存说话开关失败', e);
      showToastSafe('保存失败：' + (e.message || e), 'error');
    }
  }

  // ============================================================
  // 小屋管理（齿轮按钮）：规则说明 + 放弃一只宠物
  //   【用户原话 2026-10-25】「如果这个宠物不想养了可以删除吗」
  // ============================================================

  function openManageDialog() {
    const dlg = el('pn-manage-dialog');
    if (!dlg) return;
    renderManageList();
    if (!dlg.open) dlg.showModal();
  }

  function renderManageList() {
    const rules = el('pn-manage-rules');
    if (rules) {
      rules.textContent = '喂一顿就饱（' + SATIETY_MAX + '），但饱腹每小时掉 '
        + SATIETY_DECAY_PER_HOUR + ' 点 —— 满值大概撑半天，所以一天得喂两次。'
        + '连续 ' + STARVE_DAYS + ' 天没吃上饭的宝宝会离开（不可恢复）。';
    }
    // ⚠️【2026-10-30】初始形象（垫图）那一栏也在这儿 → 开面板就重画
    try { renderSpeciesList(); } catch (e) { /* 忽略 */ }
    const host = el('pn-manage-list');
    if (!host) return;
    host.replaceChildren();
    const pets = (uiState ? uiState.pets : []);
    if (!pets.length) {
      const p = document.createElement('p');
      p.className = 'pn-quiet';
      p.textContent = '小窝里还没有宝宝。';
      host.append(p);
      return;
    }
    for (const pet of pets) {
      const row = document.createElement('div');
      row.className = 'pn-manage-row';

      const info = document.createElement('div');
      info.className = 'pn-manage-info';
      const nm = document.createElement('div');
      nm.className = 'pn-manage-name';
      nm.textContent = pet.name + '（' + (KINDS[pet.kind] ? KINDS[pet.kind].label : pet.kind) + '）';
      const note = document.createElement('div');
      note.className = 'pn-manage-note';
      note.textContent = (pet.starveDaysLeft != null)
        ? '已经饿了 ' + Math.floor(pet.hungryDays) + ' 天，再 ' + Math.ceil(pet.starveDaysLeft) + ' 天就会离开'
        : '饱腹 ' + Math.round(pet.satiety) + '/' + SATIETY_MAX;
      info.append(nm, note);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pn-btn pn-manage-danger';
      btn.textContent = '放弃';
      btn.onclick = () => doRemovePet(pet);

      row.append(info, btn);
      host.append(row);
    }
  }

  /**
   * 问一句确认（宠物屋版）
   *
   * ⚠️【2026-10-26 用户实测】「点删除宠物 / 换样貌画图，那个确定提示弹窗被压在下面看不见，
   *   要关掉上层页面才能看见」
   *   → 真凶：我们的界面用的是原生 <dialog>，showModal() 会把它送进 **top layer**，
   *     而 330 的确认框是 #custom-modal-overlay（普通 z-index 999999）——
   *     **top layer 永远盖在 z-index 之上**，所以确认框被我们的 dialog 压在下面。
   *   → 修法：问确认之前先把我们的 dialog 关掉，问完再开回去。
   *
   * 顺便：给确认框套一层宠物屋的暖色皮肤（pn-modal-skin），
   *   免得跟全应用那个灰白弹窗一个样（用户 2026-10-26 提）。
   */
  const PN_DIALOG_IDS = ['pn-care-dialog', 'pn-manage-dialog', 'pn-adopt-dialog', 'pn-album-dialog'];

  async function petConfirm(title, message, options) {
    // ① 把开着的自家 dialog 收起来（不然确认框看不见）
    const opened = [];
    for (const id of PN_DIALOG_IDS) {
      const d = document.getElementById(id);
      if (d && d.open) opened.push(d);
    }
    for (const d of opened) {
      try { d.close(); } catch (e) { /* 忽略 */ }
    }

    // ② 套皮肤 → 问 → 脱皮肤 → 把 dialog 开回去
    const overlay = document.getElementById('custom-modal-overlay');
    if (overlay) overlay.classList.add('pn-modal-skin');
    let ok = false;
    try {
      if (typeof window.showCustomConfirm === 'function') {
        ok = await window.showCustomConfirm(title, message, options);
      }
    } catch (e) {
      ok = false;
    } finally {
      if (overlay) overlay.classList.remove('pn-modal-skin');
      for (const d of opened) {
        if (!d.open && typeof d.showModal === 'function') {
          try { d.showModal(); } catch (e) { /* 忽略 */ }
        }
      }
    }
    return ok;
  }

  async function doRemovePet(pet) {
    if (!pet || !pet.id) return;
    const name = pet.name || '这只宝宝';
    let ok = false;
    if (typeof window.showCustomConfirm === 'function') {
      ok = await petConfirm(
        '放弃 ' + name,
        '「' + name + '」会从小窝里消失：它的记录、相册、生图都会一起删掉。<br><br><b>不可恢复。</b>确定吗？',
        { confirmButtonClass: 'btn-danger', confirmText: '放弃它' }
      );
    } else {
      ok = window.confirm('放弃「' + name + '」？它的记录会一起删掉，不可恢复。');
    }
    if (!ok) return;
    try {
      const r = await removePet(pet.id, 'remove');
      if (r && r.ok) {
        showToastSafe(name + ' 已经送走了', 'success');
        await refreshAll();
        renderManageList();
      }
    } catch (e) {
      showToastSafe('放弃失败：' + (e.message || e), 'error');
    }
  }

  async function doAdopt(form) {
    const kind = el('pn-adopt-kind') ? el('pn-adopt-kind').value : 'cat';
    const nameInput = el('pn-adopt-name');
    const name = nameInput ? nameInput.value : '';
    try {
      const result = await adopt(kind, name, 'user');
      if (nameInput) nameInput.value = '';
      const dlg = el('pn-adopt-dialog');
      if (dlg && dlg.open) dlg.close();
      showToastSafe(result.bonus ? ('「' + result.pet.name + '」到家了，还送你 ' + result.bonus + ' 粒粮！') : ('「' + result.pet.name + '」到家了'), 'success');
      await refreshAll();
    } catch (e) {
      showToastSafe('领养失败：' + (e.message || e), 'error');
    }
  }

  async function renderAlbum() {
    const host = el('pn-album-list');
    if (!host) return;
    host.replaceChildren();
    const d = await openDb();
    const pets = await d.pets.orderBy('createdAt').toArray();
    for (const row of pets) {
      const stages = await d.stages.where('petId').equals(row.id).sortBy('stage');
      const card = document.createElement('div');
      card.className = 'pn-album-card';
      const h = document.createElement('h3');
      h.textContent = row.name + ' · 一起长大的日子';
      card.append(h);
      if (!stages.length) {
        const p = document.createElement('p');
        p.className = 'pn-quiet';
        p.textContent = '它刚到家，故事还没开始。';
        card.append(p);
      }
      for (const st of stages) {
        const line = document.createElement('div');
        line.className = 'pn-album-row' + (st.isCurrent ? ' is-current' : '');
        const t = document.createElement('strong');
        t.textContent = '第 ' + st.stage + ' 阶段 · ' + (st.title || '');
        const d2 = document.createElement('span');
        d2.className = 'pn-quiet';
        d2.textContent = ' ' + new Date(st.activatedAt).toLocaleDateString('zh-CN');
        const f = document.createElement('p');
        f.textContent = (Array.isArray(st.features) && st.features.length)
          ? st.features.join('；')
          : (st.marking || '刚来时的样子');
        line.append(t, d2, f);
        card.append(line);
      }
      host.append(card);
    }
  }

  // 「回哪儿去」——小窝没有全局返回栈, 所以自己记下进来时所在的屏。
  // 从主屏图标进 → 回主屏; 从桌宠「进入小屋」进 → 回聊天页; 从悬浮球进 → 回原处。
  let pnReturnScreen = null;

  function currentScreenId() {
    const active = document.querySelector('.screen.active');
    if (!active || !active.id) return null;
    return active.id === 'pet-nest-screen' ? null : active.id;
  }

  function openPetNest() {
    const from = currentScreenId();
    if (from) pnReturnScreen = from;
    if (typeof window.showScreen === 'function') {
      window.showScreen('pet-nest-screen');
    }
    refreshAll();
    const dlg = el('pn-adopt-dialog');
    if (dlg && dlg.open) dlg.close();
    // 进小窝时补画：白天玩过但当时没画（页面关了 / 定时器没跑完）→ 现在换一次
    // ⚠️【2026-10-27】原来只补画最早领养的那一只 → 现在每一只都补
    try {
      refreshAllDailyLooks({ silent: true }).catch(() => { /* 忽略 */ });
    } catch (e) { /* 忽略 */ }
  }

  /** 关掉小窝，回到进来时的那一屏（默认回主屏） */
  function closePetNest() {
    const target = pnReturnScreen || 'home-screen';
    pnReturnScreen = null;
    if (typeof window.showScreen === 'function') {
      window.showScreen(target);
    }
  }

  // ============================================================
  // 9. 桌宠挂件（可拖动）
  // ============================================================

  function desktopPetEnabled() {
    try { return localStorage.getItem(STORAGE_KEYS.desktopPetVisible) !== 'false'; }
    catch (e) { return true; }
  }

  /**
   * 桌宠信息 —— 给沙盒 iframe 画一份用 (2026-11-26)
   *
   * 【为什么】宿主在影院/读书屋底下是【彻底静默】的 (2026-11-05 / 11-19 为了不发烫),
   *   宿主那份桌宠被 display:none → 沙盒里要看见同一只宠物, 只能由宿主【下发】。
   *   下发的还是同一只: 同 id / 同名字 / 同一张图 / 同样的光效 class。
   *
   * 【只发"长什么样", 不发"说什么"】
   *   宠物的话永远由宿主生成 (PetSpeech.petSpeak), 上文 = 宿主那条会话的真实聊天记录
   *   → 沙盒里摸它, 它收到的上文跟在外面【一模一样】。
   *
   * @returns {null|{id,name,spriteUrl,stage,hatched,divine}}
   */
  function desktopPetInfo() {
    try {
      if (!desktopPetEnabled()) return null;
      const pet = currentDesktopPet();
      if (!pet) return null;
      const url = petSpriteUrl(pet);
      if (!url) return null;
      // 静态资源在站点根下 (assets/pet-nest/xxx.webp), 沙盒在子目录里
      // → 相对路径在沙盒里会 404, 必须转成绝对地址。
      //    blob: / data: 本身就是绝对的, 原样带过去 (同源, 沙盒读得到)。
      let abs = url;
      try {
        const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
        if (href && !/^(blob:|data:)/i.test(url)) abs = new URL(url, href).href;
      } catch (e) { abs = url; }
      const divine = !!(pet.appearance && pet.appearance.kind === 'divine');
      const hatched = !divine && isHatchKind(pet.kind) && pet.stage > 0;
      return {
        id: pet.id,
        name: pet.name,
        spriteUrl: abs,
        stage: pet.stage,
        hatched: hatched,
        divine: divine
      };
    } catch (e) {
      return null;
    }
  }

  function saveDesktopPetPos(x, y) {
    try { localStorage.setItem(STORAGE_KEYS.desktopPetPos, JSON.stringify({ x, y })); } catch (e) { /* 忽略 */ }
  }

  function loadDesktopPetPos() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.desktopPetPos);
      if (!raw) return null;
      const v = JSON.parse(raw);
      if (typeof v.x === 'number' && typeof v.y === 'number') return v;
    } catch (e) { /* 忽略 */ }
    return null;
  }

  /**
   * 把桌宠切成「left/top 定位」。
   *
   * ⚠️ 2026-11-02 (用户实测「桌宠下面有一长条看不见的区域, 把聊天框按钮都挡住了」):
   *   桌宠默认是 CSS 的 right/bottom 定位 (右下角); 拖过之后 JS 写 left/top。
   *   两套定位【同时生效】时, 绝对定位元素 top+bottom 都指定、height 是 auto
   *   → 高度被撑满整段 (CSS2.1 §10.6.4), 容器变成一条从顶到底的透明长条:
   *     · 右边整个聊天区都被这条透明长条盖住 → 表情面板之类点不到
   *     · offsetHeight 变成几百 px → 拖动时 maxY 算出来几乎是 0 → 桌宠再也拖不下去
   *   所以切到 left/top 模式时, 必须把 right/bottom 明确清成 auto。
   *
   * @param {HTMLElement} wrap 桌宠容器
   * @param {number} left 左上角 x
   * @param {number} top 左上角 y
   */
  function useLeftTopPosition(wrap, left, top) {
    if (!wrap) return;
    wrap.style.left = Math.round(left) + 'px';
    wrap.style.top = Math.round(top) + 'px';
    wrap.style.right = 'auto';
    wrap.style.bottom = 'auto';
  }

  let desktopPetFrame = 0;
  let desktopPetTimer = null;

  /**
   * 桌宠换帧定时器 (呼吸动画的 JS 那一半; CSS 那一半是 @keyframes)
   *
   * 🔴 2026-11-05: 影院 iframe 打开时宿主要彻底静默 → 这条定时器一起停,
   *   退出影院再起来 (见 window.PetNest.pauseDesktopPet / resumeDesktopPet)。
   *   呼吸动画本身靠 CSS, 宿主把桌宠 display:none 之后它就不画了;
   *   但这个 setInterval 是 JS 的, 藏起来也照样跑, 得手动停。
   */
  function startDesktopPetTimer() {
    if (desktopPetTimer) return;
    desktopPetTimer = setInterval(() => {
      if (document.hidden) return;
      desktopPetFrame = (desktopPetFrame + 1) % 6;
      const sprite = el('pn-desktop-pet-sprite');
      if (sprite && sprite.style.backgroundImage) setSpriteFrame(sprite, desktopPetFrame);
    }, 5200);
  }

  function stopDesktopPetTimer() {
    if (!desktopPetTimer) return;
    clearInterval(desktopPetTimer);
    desktopPetTimer = null;
  }

  /**
   * 页面上现在有没有「全屏遮罩」弹着。
   * 330 的弹窗要么是 <dialog>（showModal 进 top layer，backdrop 盖全屏），
   * 要么是 #custom-modal-overlay.visible（z-index 999999）——
   * 桌宠 z-index 只有 900，压不过，只能「主动让位」把自己藏起来。
   * 纯属性/类选择器，不触发重排，可以放心高频调。
   */
  function anyDialogOpen() {
    try {
      if (document.querySelector('dialog[open]')) return true;
      if (document.querySelector('#custom-modal-overlay.visible')) return true;
      return false;
    } catch (e) { return false; }
  }

  /** 当前激活的屏的 id（330 用 .screen.active 标记） */
  function readActiveScreenId() {
    try {
      const actives = document.querySelectorAll('.screen.active');
      for (let i = 0; i < actives.length; i++) return actives[i].id;
      return '';
    } catch (e) { return ''; }
  }

  /** 当前激活的是不是聊天界面（桌宠只在这里常驻） */
  function onChatScreen() {
    try {
      const actives = document.querySelectorAll('.screen.active');
      for (let i = 0; i < actives.length; i++) {
        if (actives[i].id === 'chat-interface-screen') return true;
      }
      return false;
    } catch (e) { return false; }
  }

  /** 节点是不是「盖住整个视口」的遮罩 */
  function isFullScreenMask(node) {
    try {
      if (!node) return false;
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      return r.width >= window.innerWidth * 0.9 && r.height >= window.innerHeight * 0.9;
    } catch (e) { return false; }
  }

  /** 从命中点往上找：有没有一层盖住整个视口的遮罩 */
  function findFullScreenMask(start) {
    let node = start;
    for (let i = 0; i < 8 && node; i++) {
      if (node === document.body || node === document.documentElement) break;
      if (isFullScreenMask(node)) return node;
      node = node.parentElement;
    }
    return null;
  }

  /**
   * 命中测试：桌宠现在到底还能不能被点到？
   * 直接量「桌宠正中心那个点，命中的是不是自己」——
   * 被全屏遮罩吃掉就返回 true。小东西挡一下不算（不藏，否则桌宠会永远消失）。
   */
  function computePetHitBlocked() {
    const wrap = el('pn-desktop-pet');
    if (!wrap || wrap.hidden) return false;
    const r = wrap.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
    const hit = document.elementFromPoint(x, y);
    if (!hit) return false;
    if (hit === wrap || wrap.contains(hit)) return false;   // 命中的就是自己 → 没被挡
    return !!findFullScreenMask(hit);
  }

  let petBlockedCache = false;
  let petBlockedCheckedAt = 0;

  function petHitBlocked() {
    const now = Date.now();
    if (now - petBlockedCheckedAt < 400) return petBlockedCache;
    petBlockedCheckedAt = now;
    petBlockedCache = computePetHitBlocked();
    return petBlockedCache;
  }

  /**
   * 桌宠可见性的唯一出口：
   * 不在聊天界面 / 用户关了 / 有全屏遮罩 → 藏；
   * 否则显示，并用命中测试兜底（防止还有别的遮罩把它整个吃掉）。
   */
  function syncDesktopPetVisibility() {
    const wrap = el('pn-desktop-pet');
    if (!wrap) return;
    const shouldShow = desktopPetEnabled() && onChatScreen() && !anyDialogOpen();
    if (!shouldShow) {
      if (!wrap.hidden) wrap.hidden = true;
      return;
    }
    const wasHidden = wrap.hidden;
    wrap.hidden = false;
    if (wasHidden) {
      petBlockedCache = false; petBlockedCheckedAt = 0;  // 刚放出来，重新判定
      // ⚠️ 关键修复：刚从隐藏变成显示时【必须把 sprite 画出来】。
      //   以前只有 renderDesktopPet() 会画 sprite，而它在「当前不在聊天页」时
      //   会提前 return → 第一次进聊天页时 sprite 还是空的 → 桌宠看不见
      //   （用户实测 2026-10-25：每次新进聊天页都不显示，
      //     要去悬浮球菜单关掉再开才出现 —— 因为那条路会走 refreshAll → renderDesktopPet）
      renderDesktopPetContent(currentDesktopPet());
    }
    if (petHitBlocked()) wrap.hidden = true;
  }

  let lastVisibilitySyncAt = 0;
  let visibilitySyncTimer = null;

  function runVisibilitySync() {
    lastVisibilitySyncAt = Date.now();
    try { syncDesktopPetVisibility(); } catch (e) { /* 忽略 */ }
  }

  /** 带节流的重算：已知遮罩立刻让位，其余情况最多 100ms 一次 */
  function scheduleVisibilitySync() {
    try {
      if (anyDialogOpen()) { runVisibilitySync(); return; }
    } catch (e) { /* 忽略 */ }
    const now = Date.now();
    const wait = 100 - (now - lastVisibilitySyncAt);
    if (wait <= 0) { runVisibilitySync(); return; }
    if (visibilitySyncTimer) return;
    visibilitySyncTimer = setTimeout(() => { visibilitySyncTimer = null; runVisibilitySync(); }, wait);
  }

  // 最近一次拿到的 state —— 让「桌宠刚显示出来」的时候能补画 sprite
  let desktopPetState = null;

  /**
   * 从宠物列表里挑出「该当桌宠」的那一只 (纯函数, 方便测)
   * @param pets   按 createdAt 排好的宠物数组
   * @param wantId 用户选的那只 (空 = 没选过)
   * 规则: 选过且那只还在 → 就是它; 否则回落第一只 (= 最早领养的那只, 老行为)。
   */
  function pickDesktopPet(pets, wantId) {
    const list = Array.isArray(pets) ? pets : [];
    if (!list.length) return null;
    if (wantId) {
      const hit = list.find(p => p && p.id === wantId);
      if (hit) return hit;
    }
    return list[0];
  }

  function currentDesktopPet() {
    const st = desktopPetState;
    if (!st || !st.pets || !st.pets.length) return null;
    // 🔴 2026-11-04: 用户在宠物屋里选过哪一只, 就显示哪一只 (以前写死 pets[0])。
    const want = desktopPetId();
    const pet = pickDesktopPet(st.pets, want);
    // 选的那只不在了 (饿满 3 天被删 / 清过数据) → 把失效的记录清掉, 免得每次白查。
    if (want && (!pet || pet.id !== want)) setDesktopPetId('');
    return pet;
  }

  /** 用户选中当桌宠的那只 (空 = 没选过, 走默认的第一只) */
  function desktopPetId() {
    try { return localStorage.getItem(STORAGE_KEYS.desktopPetId) || ''; }
    catch (e) { return ''; }
  }

  function setDesktopPetId(id) {
    try {
      if (id) localStorage.setItem(STORAGE_KEYS.desktopPetId, String(id));
      else localStorage.removeItem(STORAGE_KEYS.desktopPetId);
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 这只宠物现在是不是聊天框上那只桌宠?
   * pet-speech.js 用它决定「这句话的泡泡该不该挂在桌宠身上」——
   * 不挂在这只身上还硬往桌宠身上画, 就是【张冠李戴】:
   * 用户明明把小花设成桌宠, 结果小白的台词冒在小花头上。
   */
  function isDesktopPet(petId) {
    if (!petId) return false;
    const cur = currentDesktopPet();
    return !!(cur && cur.id === petId);
  }

  /** 只画内容（sprite / 名字 / 气泡），不管可见性 */
  function renderDesktopPetContent(pet) {
    const sprite = el('pn-desktop-pet-sprite');
    const name = el('pn-desktop-pet-name');
    if (sprite) {
      sprite.classList.remove('pn-sprite-hatched', 'pn-sprite-divine');
      if (pet) {
        const url = petSpriteUrl(pet);
        if (url) {
          sprite.style.backgroundImage = 'url("' + url + '")';
          sprite.hidden = false;
          // 量一次这张图集的可见区 (命中判定要用)
          try { measureSpriteHitBoxes(url); } catch (e) { /* noop */ }
          const divine = !!(pet.appearance && pet.appearance.kind === 'divine');
          if (divine) sprite.classList.add('pn-sprite-divine');
          else if (isHatchKind(pet.kind) && pet.stage > 0) sprite.classList.add('pn-sprite-hatched');
        } else {
          sprite.hidden = true;
        }
      } else {
        sprite.hidden = true;
      }
    }
    if (name) {
      if (!pet) name.textContent = '';
      else {
        const hunger = pet.starving ? '快撑不住了'
          : pet.satiety <= 30 ? '饿了'
            : pet.satiety > FULL_THRESHOLD ? '饱饱的' : '在等你';
        name.textContent = pet.name + ' · ' + hunger;
      }
    }
    const bubble = el('pn-desktop-pet-bubble');
    // 宠物正在说话时，气泡归它用 —— 别用饥饿提示把它盖掉（两个功能共用一个气泡）
    const speaking = !!(window.PetSpeech && typeof window.PetSpeech.isBubbleActive === 'function'
      && window.PetSpeech.isBubbleActive());
    if (bubble && pet && !speaking) {
      bubble.hidden = !(pet.satiety <= 30 || pet.starving);
      if (!bubble.hidden) bubble.textContent = pet.starving ? '它快撑不住了…快喂它！' : '它好像饿了…';
    }
  }

  function renderDesktopPet(state) {
    const wrap = el('pn-desktop-pet');
    if (!wrap) return;
    desktopPetState = state || null;
    const pet = currentDesktopPet();
    // 有弹窗/遮罩的时候桌宠必须让位 —— 否则遮罩会把整块盖住，
    // 桌宠和它的菜单都点不动（用户实测：点「隐藏桌宠」「进入小屋」都没反应）
    syncDesktopPetVisibility();
    if (wrap.hidden) return;
    renderDesktopPetContent(pet);
  }

  /**
 * 桌宠菜单的按钮 id → 照顾动作（纯函数，好测）
 * ⚠️ 抽成函数不是为了好看 —— 是因为「哪个按钮对应哪个动作」如果只写在
 *    三元表达式里，就只能靠正则查源码来测（改错了也测不出来）。
 */
function careActionForButton(btnId) {
  if (btnId === 'pn-desktop-pet-feed') return 'feed';
  if (btnId === 'pn-desktop-pet-comfort') return 'comfort';
  if (btnId === 'pn-desktop-pet-play') return 'play';
  return '';
}

/**
   * 桌宠菜单里的快捷照顾（喂食 / 摸摸 / 陪玩）
   *
   * ⚠️【2026-10-26 用户提】「喂食、摸摸、陪玩还得点进宠物屋，太麻烦」
   *   → 桌宠弹出来的菜单里直接加三个按钮，不进小屋也能照顾。
   *
   * 照顾的是【桌宠正在显示的那只】= pets[0]（按领养时间最早，跟攒粮口径一致）。
   * 走的是同一份 care()，所以喂食照样扣粮食、照样有饱腹上限，
   * 宠物也照样会自己开口说一句（care() 里已经接了 petSpeak）。
   */
  /**
   * @param {string} action  feed | comfort | play
   * @param {Object} opts    { silent: true } → 不弹宿主 toast (沙盒那边自己提示)
   * @returns {Promise<{ok, status, message}>}
   *
   * ⚠️ 2026-11-26: 沙盒 (影院/读书屋) 里的桌宠要调这个动作。
   *   宿主的 toast 在 iframe 底下, 用户看不见 → 沙盒传 silent: true,
   *   由沙盒自己的提示条把结果显示出来 (消息由宿主带回)。
   */
  async function quickCare(action, opts) {
    const o = opts || {};
    const menu = el('pn-desktop-pet-menu');
    if (menu) menu.hidden = true;          // 先把菜单收起来，别挡住桌宠的反应
    let pet = currentDesktopPet();
    if (!pet) {
      // 桌宠状态还没加载过（刚进聊天页）→ 直接去库里按同样的口径取最早领养的那只
      try {
        const d = await openDb();
        const rows = await d.pets.orderBy('createdAt').toArray();
        pet = rows.length ? petView(rows[0], Date.now()) : null;
      } catch (e) { pet = null; }
    }
    if (!pet) {
      if (!o.silent) showToastSafe('小窝里还没有宝宝', 'warning');
      return { ok: false, status: 'no_pet', message: '小窝里还没有宝宝' };
    }
    try {
      const result = await care(action, { petIds: [pet.id], actor: 'user', image: o.image || null });
      const receipt = result.results[0] || {};
      const msg = STATUS_TEXT[receipt.status] || '这次没什么反应';
      if (!o.silent) showToastSafe(msg, receipt.status === 'no_food' ? 'warning' : 'success');
      await refreshAll();
      return { ok: true, status: receipt.status, message: msg };
    } catch (e) {
      const msg = '照顾失败：' + (e.message || e);
      if (!o.silent) showToastSafe(msg, 'error');
      return { ok: false, status: 'error', message: msg };
    }
  }

  function initDesktopPet() {
    const wrap = el('pn-desktop-pet');
    if (!wrap || wrap.dataset.pnInit === '1') return;
    wrap.dataset.pnInit = '1';

    const saved = loadDesktopPetPos();
    if (saved) {
      // 必须走 useLeftTopPosition: 它会把 right/bottom 清成 auto。
      // 直接写 left/top 的话, CSS 的 right/bottom 还在 → 两套定位同时生效
      // → 容器被拉成一条从顶到底的透明长条 (2026-11-02 用户实测的遮挡根因)
      useLeftTopPosition(wrap, saved.x, saved.y);
    }

    // 待机动画：呼吸 + 偶尔换姿态
    startDesktopPetTimer();

    // 拖动
    let dragging = false;
    let moved = false;
    let startX = 0, startY = 0, originX = 0, originY = 0;

    wrap.addEventListener('pointerdown', (e) => {
      // ⚠️ 菜单必须用【id】判定：它在 HTML 里只有 id、没有 class，
      // 用 class 的话这里永远判不中 → 按菜单按钮也会进拖动 + setPointerCapture，
      // 指针捕获会把后续 click 全抢到 wrap 上 → 按钮的 onclick 根本不触发（用户实测：两个按钮都点不动）
      if (e.target.closest('#pn-desktop-pet-menu')) return;
      // 🔴 2026-10-29 (用户实测「宠物下方很长一个空间, 点到都会挪动宠物或弹出弹窗」):
      //   精灵图是六格图集, 宠物只占格子中间一部分, 下面那截是透明的;
      //   事件又绑在整个容器上 → 空白照样能点。
      //   现在按【宠物实际可见像素】判: 点了空白就当没点。
      try { if (!petPointOnPet(e.clientX, e.clientY)) return; } catch (err) { /* noop */ }
      dragging = true;
      moved = false;
      startX = e.clientX; startY = e.clientY;
      const rect = wrap.getBoundingClientRect();
      originX = rect.left; originY = rect.top;
      wrap.classList.add('is-dragging');
      try {
        wrap.setPointerCapture(e.pointerId);
      } catch (err) {
        // 容器现在是 pointer-events:none, 万一浏览器不让它捕获, 退到宠物图片上
        try { const sp = el('pn-desktop-pet-sprite'); if (sp) sp.setPointerCapture(e.pointerId); }
        catch (e2) { /* 忽略 */ }
      }
    });

    wrap.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        if (!moved) {
          moved = true;
          // 🔴 2026-11-02: 真正开始拖的那一刻才切到 left/top 定位
          //   (见 useLeftTopPosition 的注释)。
          //   必须切在算 maxY 【之前】: 不切的话 offsetHeight 还是被撑大的高度,
          //   maxY = innerHeight - offsetHeight ≈ 0 → 桌宠再也拖不到下面。
          //   用 originX/originY 切 → 桌宠原地不动, 不会跳。
          useLeftTopPosition(wrap, originX, originY);
        }
      }
      const maxX = Math.max(0, window.innerWidth - wrap.offsetWidth);
      const maxY = Math.max(0, window.innerHeight - wrap.offsetHeight);
      const nx = Math.min(maxX, Math.max(0, originX + dx));
      const ny = Math.min(maxY, Math.max(0, originY + dy));
      wrap.style.left = nx + 'px';
      wrap.style.top = ny + 'px';
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      wrap.classList.remove('is-dragging');
      try { wrap.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      if (moved) {
        saveDesktopPetPos(parseInt(wrap.style.left, 10) || 0, parseInt(wrap.style.top, 10) || 0);
      }
    };
    wrap.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointercancel', endDrag);

    // 点击 → 菜单
    wrap.addEventListener('click', (e) => {
      if (moved) { moved = false; return; }
      // 菜单里的按钮用【事件委托】处理，不给按钮自己绑 onclick ——
      // 委托在 wrap 上，只要 wrap 收到 click 就一定生效（按钮的 onclick 被谁覆盖了也不怕）
      // ⚠️【2026-10-26】快捷照顾（喂食/摸摸/陪玩）要放在【菜单整体早退】之前 ——
      //    早退那行会把菜单里的所有点击都吃掉，三个新按钮就点了没反应
      const quickBtn = e.target.closest('#pn-desktop-pet-feed, #pn-desktop-pet-comfort, #pn-desktop-pet-play');
      if (quickBtn) {
        e.stopPropagation();
        quickCare(careActionForButton(quickBtn.id));
        return;
      }
      const enterBtn = e.target.closest('#pn-desktop-pet-enter');
      if (enterBtn) {
        e.stopPropagation();
        openPetNest();
        const m = el('pn-desktop-pet-menu');
        if (m) m.hidden = true;
        return;
      }
      const toggleBtn = e.target.closest('#pn-desktop-pet-toggle');
      if (toggleBtn) {
        e.stopPropagation();
        // 只做「隐藏」，不做来回切换 —— 桌宠藏了以后菜单也跟着藏了，
        // 用户没法再点一次把它点回来（只能靠悬浮球菜单的「桌宠」开关）
        try { localStorage.setItem(STORAGE_KEYS.desktopPetVisible, 'false'); } catch (err) { /* 忽略 */ }
        const m = el('pn-desktop-pet-menu');
        if (m) m.hidden = true;
        refreshAll();
        return;
      }
      // 同上：菜单用 id 判定，点菜单里的空白处不能把菜单又切回去
      if (e.target.closest('#pn-desktop-pet-menu')) return;
      // 🔴 2026-10-29: 同 pointerdown —— 点了宠物下方的空白, 不弹菜单
      try { if (!petPointOnPet(e.clientX, e.clientY)) return; } catch (err) { /* noop */ }
      const menu = el('pn-desktop-pet-menu');
      if (menu) menu.hidden = !menu.hidden;
    });

    document.addEventListener('click', (e) => {
      const menu = el('pn-desktop-pet-menu');
      if (!menu || menu.hidden) return;
      if (!e.target.closest('#pn-desktop-pet')) menu.hidden = true;
    });

    // 任何 <dialog> 开 / 关，都要立刻重算桌宠的可见性
    // （不然弹窗打开时桌宠还杵在那儿，被 backdrop 挡住点不动）
    if (typeof MutationObserver === 'function') {
      try {
        const mo = new MutationObserver(() => {
          try { scheduleVisibilitySync(); } catch (e) { /* 忽略 */ }
        });
        mo.observe(document.documentElement, {
          attributes: true, subtree: true, attributeFilter: ['open', 'class']
        });
      } catch (e) { /* 忽略 */ }
    }
  }

  // ============================================================
  // 10. 对外 API + 钩子
  // ============================================================

  async function handleAiReply(chat, aiMessage) {
    try {
      const chatId = chat && chat.id ? chat.id : (window.state && window.state.activeChatId);
      const userText = findLastUserText(chat);
      const aiText = typeof aiMessage.content === 'string' ? aiMessage.content : '';
      const result = await recordConversation({
        chatId,
        userText,
        aiText,
        turnId: aiMessage && aiMessage.timestamp ? aiMessage.timestamp : Date.now()
      });
      if (result.credited > 0) {
        console.log('[宠物屋] 攒粮 +' + result.credited);
        await refreshAll();
      }
    } catch (e) {
      console.warn('[宠物屋] 计量失败', e);
    }
  }

  function findLastUserText(chat) {
    if (!chat || !Array.isArray(chat.history)) return '';
    for (let i = chat.history.length - 1; i >= 0; i--) {
      const m = chat.history[i];
      if (m && m.role === 'user' && !m.isHidden && typeof m.content === 'string') return m.content;
    }
    return '';
  }

  function installMessageHook() {
    const store = window.messageStore;
    if (!store || typeof store.addMessageToChat !== 'function') return false;
    if (store.__petNestHooked) return true;
    const original = store.addMessageToChat.bind(store);
    store.addMessageToChat = async function (chat, message, ...rest) {
      const result = await original(chat, message, ...rest);
      try {
        if (message && message.role === 'assistant') {
          handleAiReply(chat, message);
        }
      } catch (e) { /* 忽略 */ }
      return result;
    };
    store.__petNestHooked = true;
    return true;
  }

  function patchShowScreen() {
    if (typeof window.showScreen !== 'function') return;
    // 330 的 init-event-bindingsA.js 会把 window.showScreen 【赋值两次】（835 / 922 行），
    // 后一次可能把我们的补丁整个盖掉 → 所以用「函数身上的标记」判断，而不是全局标志，
    // 补丁被覆盖后（标记没了）看门狗会重新打上。
    if (window.showScreen.__pnPatched) return;
    const original = window.showScreen;
    const patched = function (screenId) {
      const out = original.apply(this, arguments);
      try {
        // 桌宠只在聊天界面常驻，其他界面收起；有弹窗/遮罩时也要让位
        syncDesktopPetVisibility();
      } catch (e) { /* 忽略 */ }
      // ⚠️【2026-10-30】进小屋管理面板（⚙）时重画「初始形象」那一栏
      //   （领养了新宠物、刚上传完图，列表都得是最新的）
      try {
        if (screenId === 'pet-nest-screen') {
          bindSpeciesUi();
          renderSpeciesList();
        }
      } catch (e) { /* 忽略 */ }
      return out;
    };
    patched.__pnPatched = true;
    patched.__pnOriginal = original;
    window.showScreen = patched;
    window.__petNestShowScreenPatched = true;
  }

  let desktopPetWatchdog = null;

  /**
   * 桌宠看门狗（兜底，不依赖任何一方配合）：
   * ① 每 1.2 秒比对一次「当前激活的屏」，变了就重算桌宠可见性
   *    —— 330 内部怎么切屏都无所谓（window.showScreen 的补丁可能被覆盖）
   * ② 补丁被覆盖时自动重打
   */
  function startDesktopPetWatchdog() {
    if (desktopPetWatchdog) return;
    let lastScreenId = readActiveScreenId();
    desktopPetWatchdog = setInterval(() => {
      try {
        const now = readActiveScreenId();
        if (now !== lastScreenId) {
          lastScreenId = now;
          syncDesktopPetVisibility();
        }
        if (typeof window.showScreen === 'function' && !window.showScreen.__pnPatched) {
          patchShowScreen();
        }
      } catch (e) { /* 忽略 */ }
    }, 1200);
  }

  function bindUi() {
    const adoptBtn = el('pn-adopt-open');
    if (adoptBtn) {
      adoptBtn.onclick = () => {
        const dlg = el('pn-adopt-dialog');
        if (dlg && !dlg.open) dlg.showModal();
      };
    }
    const adoptForm = el('pn-adopt-form');
    if (adoptForm) {
      adoptForm.onsubmit = (e) => { e.preventDefault(); doAdopt(); };
    }
    const kindSel = el('pn-adopt-kind');
    if (kindSel) {
      kindSel.onchange = () => {
        const hint = el('pn-adopt-hint');
        if (!hint) return;
        const v = kindSel.value;
        if (v === 'cat' || v === 'dog') hint.textContent = '小猫和小狗有现成的模样，可以直接到家。';
        else if (v === 'egg') hint.textContent = '先领一颗未知的蛋；未来的模样由你们的相处共同塑造。';
        else if (v === 'parrot') hint.textContent = '鹦鹉也是从蛋里出来的：先把它领回家，孵出来会是一只艳丽的鹦鹉，再给它画一张专属模样。';
        else hint.textContent = '这一种宝宝需要图片服务或导入专属模样，准备好后才会来到小屋。';
      };
    }
    const feedAll = el('pn-feed-all');
    if (feedAll) {
      feedAll.onclick = async () => {
        try {
          const result = await care('feed', { scope: 'all', actor: 'user' });
          showToastSafe(result.results.map(r => STATUS_TEXT[r.status]).filter(Boolean).join('；') || '小窝里还没有宝宝。', 'success');
          await refreshAll();
        } catch (e) {
          showToastSafe('照顾失败：' + (e.message || e), 'error');
        }
      };
    }
    // 齿轮 → 小屋管理（规则说明 + 放弃一只宠物）
    const manageBtn = el('pn-manage-btn');
    if (manageBtn) {
      manageBtn.onclick = () => openManageDialog();
    }
    // 🎨 → 换房间背景 (2026-10-29)
    const roomBtn = el('pn-room-switch');
    if (roomBtn) {
      roomBtn.onclick = () => openRoomPicker();
    }
    document.querySelectorAll('[data-pn-action]').forEach(b => {
      b.onclick = () => doCare(b.getAttribute('data-pn-action'));
    });
    document.querySelectorAll('[data-pn-close]').forEach(b => {
      b.onclick = () => {
        const dlg = b.closest('dialog');
        if (dlg) dlg.close();
      };
    });
    const albumBtn = el('pn-album-open');
    if (albumBtn) {
      albumBtn.onclick = async () => {
        await renderAlbum();
        const dlg = el('pn-album-dialog');
        if (dlg && !dlg.open) dlg.showModal();
      };
    }

    const backBtn = el('pn-back-btn');
    if (backBtn) backBtn.onclick = closePetNest;

    // 顶部提示条 → 直接打开那只宠物的照顾弹窗
    const hintGo = el('pn-hint-go');
    if (hintGo) {
      hintGo.onclick = () => {
        const bar = el('pn-hint-bar');
        const pid = bar ? bar.getAttribute('data-pet-id') : '';
        if (pid) openCareDialog(pid);
      };
    }

    const probeBtn = el('pn-probe-btn');
    if (probeBtn) {
      probeBtn.onclick = async () => {
        if (!window.PetImage || typeof window.PetImage.probe !== 'function') {
          showToastSafe('生图模块没加载好，刷新一下页面', 'error');
          return;
        }
        probeBtn.disabled = true;
        probeBtn.textContent = '检测中…';
        try {
          const report = await window.PetImage.probe();
          const lines = (report.steps || []).slice();
          if (report.error) lines.unshift('❌ ' + report.error);
          showToastSafe(lines.join(' ｜ ') || (report.ok ? '生图通道正常' : '检测没出结果'), report.ok ? 'success' : 'error');
          console.log('[宠物屋] 生图自检:', report);
        } catch (e) {
          showToastSafe('自检失败：' + (e.message || e), 'error');
        } finally {
          probeBtn.disabled = false;
          probeBtn.textContent = '生图自检';
        }
      };
    }

    const evolveBtn = el('pn-evolve-btn');
    if (evolveBtn) {
      evolveBtn.onclick = async () => {
        const dlg = el('pn-care-dialog');
        const petId = dlg ? dlg.dataset.petId : null;
        const pet = (uiState ? uiState.pets : []).find(p => p.id === petId);
        if (!pet) return;
        if (!window.PetImage || typeof window.PetImage.generateAtlas !== 'function') {
          showToastSafe('生图模块没加载好，刷新一下页面', 'error');
          return;
        }
        const confirmed = await confirmImageCost();
        if (!confirmed) return;
        evolveBtn.disabled = true;
        const oldText = evolveBtn.textContent;
        evolveBtn.textContent = '画着呢…';
        try {
          await generateNewLook(pet);
        } catch (e) {
          showToastSafe('生成失败：' + (e.message || e), 'error');
        } finally {
          evolveBtn.disabled = false;
          evolveBtn.textContent = oldText;
        }
      };
    }
  }

  /** 生图要花钱, 先问一句 */
  async function confirmImageCost() {
    if (typeof window.showCustomConfirm === 'function') {
      // ⚠️ 用 petConfirm：不然确认框会被照顾弹窗（原生 dialog → top layer）压在下面看不见
      return await petConfirm(
        '生成新模样',
        '这会调用一次生图接口（可能产生费用）。<br><br>要给它画一张新的样子吗？',
        { confirmButtonClass: 'btn-primary', confirmText: '画吧' }
      );
    }
    return window.confirm('这会调用一次生图接口（可能产生费用），要画吗？');
  }

  function subjectForPet(pet, lookOverride, opts) {
    const app = pet.appearance || null;
    // 有参考图（蜕变）→ 颜色跟参考图走，不再写死盲盒配色（见 beastPrompt 的说明）
    const keepColors = !!(opts && opts.keepColors);
    // 今天这身：衣服 + 道具
    // ⚠️【2026-10-27 用户定】「所有宠物都要每天能换装」→ 鹦鹉、猫狗也必须有。
    // ⚠️ 生图提示词必须全英文 → 这里只取 look 里的 en（中文那套是给人看的）
    const lk = lookOverride || todayLookForSync(pet);
    const lookBits = [];
    for (const i of lk.icons || []) lookBits.push(i.en);
    for (const f of lk.features || []) lookBits.push(f.en);
    if (lk.outfit) lookBits.push(lk.outfit.en);
    const lookTail = lookBits.length ? ', ' + lookBits.join(', ') : '';

    // ⚠️【2026-10-25 用户定】「宠物的形象必须是Q版化的可爱形象哦，不能是真猛兽」
    //   → 所有分支都要带 ART_STYLE_LOCK（以前只有幻兽那支有，鹦鹉/羽化都没有，
    //     羽化那支还写着 "majestic layered tail feathers" —— 很容易画出真凤凰）
    //   → 羽化额外加 DIVINE_STYLE_LOCK（「羽化以后要绚丽」）

    // 已经羽化成终形态
    if (app && app.kind === 'divine') {
      const lineage = app.lineage || beastLineage(pet, app);
      const forms = divineFormsFor(lineage);
      const beast = forms.find(b => b.key === app.beastKey) || forms[0];
      return 'a mythical ' + beast.en + ', ' + beast.colorEn
        + ', ornate glowing accents, a soft warm halo of light around it'
        + lookTail
        + ', ' + ART_STYLE_LOCK + ', ' + DIVINE_STYLE_LOCK;
    }

    // 还没孵出来（灵宠蛋 / 鹦鹉蛋）：画成蛋
    if (isHatchKind(pet.kind) && Number(pet.stage || 0) === 0) {
      return (pet.kind === 'parrot'
        ? 'a speckled magical parrot egg resting on a nest of soft grass and small flowers'
        : 'speckled magical egg resting on a nest of soft grass and small flowers')
        + ', ' + ART_STYLE_LOCK;
    }

    // 鹦鹉：品种配色全用英文说法（colorEn 是给生图模型看的）
    if (pet.kind === 'parrot') {
      const breed = PARROT_BREEDS.find(b => b.key === (app && app.breedKey)) || PARROT_BREEDS[0];
      const mark = app && app.markEn ? ', ' + app.markEn : '';
      // ⚠️【2026-10-27 修】原来这条分支【完全不接今日造型】→ 鹦鹉永远不会换装
      const colorText = keepColors
        ? 'in exactly the same colours as the reference image'
        : 'with ' + breed.colorEn;
      // ⚠️【2026-10-29】道具表里有一批写的是 'in its paws'（爪子）——
      //   鸟没有爪子, 写爪子模型就会给鹦鹉配上两只小爪 → 画成毛球兽 → 衣服穿不上。
      //   → 鹦鹉改成「用喙拿着」(鹦鹉本来就是这么拿东西的)。
      const parrotTail = lookTail
        .replace(/in its paws/g, 'in its beak')
        .replace(/in its paw\b/g, 'in its beak')
        .replace(/above its paw\b/g, 'above its beak');
      // ⚠️【2026-11-26】顺序跟幻兽那条统一：主体+配色 → 道具 → 衣服 → 花纹
      return 'a fluffy ' + breed.en + ' ' + colorText + parrotTail + mark
        + ', ' + ART_STYLE_LOCK;
    }

    // 灵宠蛋：孵出来了 → 要画成那只幻兽。
    // （这里原来一直返回 "speckled magical egg"，孵出来的幻兽又被画回蛋，是个 bug）
    if (pet.kind === 'egg') {
      const mark = app && app.markEn ? app.markEn : '';
      if (app && app.beastSpeciesEn) {
        // 新幻兽：物种 + 配色 + 今天挑出来的小装饰 + 审美锁
        return beastPrompt(app, lk, mark, keepColors);
      }
      // 老数据（2026-10-24 之前孵出来的）：物种英文从老表找，行为特征照样生效
      const speciesEn = app && app.identity
        ? (LEGACY_IDENTITY_EN[app.identity]
          || (BEAST_SPECIES.find(s => s.cn === app.identity) || {}).en
          || 'a round cute fantasy beast')
        : 'a round cute fantasy beast';
      const paletteEn = app && app.palette
        ? (LEGACY_PALETTE_EN[app.palette]
          || (BEAST_PALETTES.find(p => p.cn === app.palette) || {}).en
          || 'pastel pink')
        : 'pastel pink';
      return beastPrompt({ beastSpeciesEn: speciesEn, beastPaletteEn: paletteEn }, lk, mark, keepColors);
    }

    // 猫狗：天生就是猫狗 → 物种 + 固定配色 + 今天这身
    // ⚠️ 原来这里拼的是【中文】look（identity/palette/marking）→ 中文直接塞进英文提示词
    const kindText = {
      cat: 'fluffy cat', dog: 'fluffy puppy'
    }[pet.kind] || 'cute fantasy pet';
    const pal = petPaletteFor(pet);
    const bits = [kindText];
    if (keepColors) bits.push('in exactly the same colours as the reference image');
    else if (pal) bits.push('with ' + pal.en + ' fur');
    for (const b of lookBits) bits.push(b);
    return bits.join(', ') + ', ' + ART_STYLE_LOCK;
  }

  /**
   * 猫狗没有生图资产，但 starter 素材本身就是一张六格图集 → 拿它当参考图，
   * 这样第一次「换装」是「在原来那只猫上加衣服」，不是「重新发明一只猫」。
   * ⚠️ 蛋/鹦鹉的 starter 是蛋的图集 → 不能当参考（会把鹦鹉画成蛋）。
   */
  async function starterSpriteBlob(pet) {
    const sprite = (KINDS[pet.kind] && KINDS[pet.kind].sprite) || null;
    if (!sprite) return null;
    if (pet.kind === 'egg' || pet.kind === 'parrot') return null;
    try {
      const res = await fetch('assets/pet-nest/' + sprite);
      if (!res.ok) return null;
      return await res.blob();
    } catch (e) { return null; }
  }

  /**
   * 给这只宠物生成（或更新）样貌，并把新样子塞给 AI 看
   * @param opts.auto   true = 每日自动换装（走【自动】名额，跟手动生图分开算）
   * @param opts.budget 这一轮最多画几张（自动换装按宠物数量算）
   */
  async function generateNewLook(pet, opts) {
    const o = opts || {};
    const d = await openDb();
    const row = await d.pets.get(pet.id);
    if (!row) throw new Error('找不到这只宝宝');

    const stageKey = pet.id + '::' + row.stage;
    const stageRow = await d.stages.get(stageKey);
    const change = (stageRow && stageRow.marking) ? stageRow.marking : '';

    let processed;
    let refBlob = null;
    // 参考图是「六格图集」还是「一张单人像」→ 提示词必须跟着换
    // （对着单人像还说「参考图里有同一个角色的六个姿势」就是在骗模型）
    let refKind = 'atlas';
    // ⚠️【2026-10-30 用户定】优先用用户指定的「初始物种形象」当垫图
    //   以前是拿【上一张图】当垫 → 每天都在昨天那张上改 → 脸一天比一天偏
    //   （用户原话「每次垫的图都有之前的衣服和形象，导致宠物的长相越画越不像了」）
    //   → 现在每天从【同一个锚点】重新画 → 衣服道具天天换，长相不漂。
    //   ⚠️ 蛋还没孵出来时不用（那时画的是蛋，拿一张动物肖像当参考会把蛋画歪）
    const canUseBaseImage = !(isHatchKind(row.kind) && Number(row.stage || 0) === 0);
    const baseImageRow = canUseBaseImage ? await getSpeciesImage(row.id) : null;
    if (baseImageRow && baseImageRow.blob) {
      refBlob = baseImageRow.blob;
      refKind = 'portrait';
    } else if (row.assetRef) {
      // 已经有样貌了 → 带参考图蜕变, 保持是同一只
      const refRow = await d.assets.get(row.assetRef);
      refBlob = refRow ? refRow.blob : null;
      if (!refBlob) throw new Error('找不到原来的样貌图，不能蜕变');
    } else {
      // 猫狗：没有生图资产，但有 starter 图集 → 拿它当参考图（保证还是那只猫）
      refBlob = await starterSpriteBlob(row);
    }

    const imgOpts = {
      quality: 'medium',
      // ⚠️【2026-10-29】鹦鹉要用【鸟的姿态】画六格 → 得知道这是哪种宠物
      kind: row.kind,
      // 自动换装和手动生图【分开算次数】→ 自动换装不会把手动「换个模样」的名额吃掉
      counter: o.auto ? 'auto' : 'manual',
      budget: o.auto ? o.budget : undefined,
      // ⚠️【2026-10-30】参考图类型 → 提示词写法不一样
      referenceKind: refKind
    };

    // ⚠️【2026-10-28】提示词要在【知道有没有参考图】之后再拼 ——
    //   有参考图 → 颜色跟参考图走（用户要保留"画到第三次那个玫红色"）；
    //   没有参考图（首次生成）→ 照旧写盲盒配色。
    const subject = subjectForPet(row, await buildTodayLook(row), { keepColors: !!refBlob });
    if (refBlob) {
      // ⚠️【2026-10-27 修】原来 change 写死成 'grow a little more mature and keep the same look'
      //   → 蜕变提示词只让模型改这一点，【当日穿搭压根没进请求】（用户实测：小水壶画不出来）
      //   → 现在 change 为空 = 「按上面写的今天这身重画」
      processed = await window.PetImage.evolveAtlas(subject, change, refBlob, imgOpts);
    } else {
      processed = await window.PetImage.generateAtlas(subject, imgOpts);
    }

    const asset = await window.PetImage.saveAsset(pet.id, row.stage, processed.blob, {
      transparent: processed.transparent,
      sourceSize: processed.sourceSize
    });
    await d.pets.update(pet.id, { assetRef: asset.id, needsRedraw: false });
    if (stageRow) await d.stages.update(stageKey, { appearance: asset.id });

    await refreshAll();

    // 换了新模样 → 让它自己说一句（用户 2026-10-25：要「换装了自己说一句」）
    try {
      if (window.PetSpeech && typeof window.PetSpeech.petSpeak === 'function') {
        const fresh = await d.pets.get(pet.id);
        window.PetSpeech.petSpeak(fresh || row, 'redraw', {});
      }
    } catch (e) { /* 忽略 —— 说话失败不能影响生图 */ }

    // 让 AI 也看见它的新样子
    try {
      const chatId = window.state && window.state.activeChatId;
      const chat = chatId && window.state.chats ? window.state.chats[chatId] : null;
      if (chat && window.PetImage.injectSnapshot) {
        const okSnap = await window.PetImage.injectSnapshot(chat, pet, asset.id);
        if (okSnap) showToastSafe('新样子画好了，也已经给 TA 看过啦', 'success');
      }
    } catch (e) {
      console.warn('[宠物屋] 快照注入失败', e);
    }

    showToastSafe('新模样画好了：' + (processed.transparent ? '透明底 ✓' : '不透明底（已本地抠图）'), 'success');
    return asset;
  }

  // ============================================================
  // 10·五、每天自动换一次造型
  //   用户定的规矩：
  //   - 每天最多自动 1 次（手动再点「换个模样」另外算）
  //   ⚠️【2026-10-29 用户定】生图次数【不限】了 —— "反正画多少自己掌握"
  //     → CFG.dailyLimit = 0 → limit = 0 → 不拦
  //     （每只宠物每天只画一次的守卫还在 → 同一只不会一天画好几张）
  //   - 画不成就跳过：不报错、不弹窗、造型不变（「大不了不换」）
  //   - 不累积：今天这套直接替换昨天那套
  //   - 用上一张当参考图蜕变 → 保证「还是同一只」
  // ============================================================

  let autoLookRunning = false;
  let autoLookTimer = null;

  /**
   * 每只宠物「今天画过了」的标记前缀
   * ⚠️【2026-10-27 用户定】「所有宠物都要每天能换装」
   *   → 原来只有一个全局标记（petNestLastAutoLookDay）→ 一天只有一只能换，
   *     而且永远是最早领养的那只。改成【一只一个】。
   */
  const AUTO_LOOK_DAY_PREFIX = 'petNestAutoLookDay::';

  async function maybeDailyRedraw(petOrId, opts) {
    if (autoLookRunning) return null;
    try {
      const d = await openDb();
      const pid = typeof petOrId === 'string' ? petOrId : (petOrId && petOrId.id);
      const row = await d.pets.get(pid);
      if (!row) return null;
      // ⚠️【2026-10-27 用户定】「所有宠物都要每天能换装」
      //   → 原来这里写死了「只给灵宠蛋，其余直接 return」→ 鹦鹉、猫狗永远不参与。
      //   → 现在【所有种类】都参与。蛋类要等孵出来（stage > 0）才有身体可画；
      //     猫狗天生就是活的，stage 0 也照画。
      if (isHatchKind(row.kind) && Number(row.stage || 0) <= 0) return null;   // 还是颗蛋
      const day = dayKey(Date.now());
      const guardKey = AUTO_LOOK_DAY_PREFIX + pid;
      if (await getMeta(guardKey, '') === day) return null;   // 这只今天已经画过了
      const behaviors = await todayBehaviors(day);
      if (!behaviors.length) return null;               // 今天还没发生什么，先不画
      if (!window.PetImage || typeof window.PetImage.generateAtlas !== 'function') return null;
      // 自动换装走【自动】名额（跟手动生图分开算）→ 不会把手动「换个模样」卡住
      const used = Number(window.PetImage.todayCount ? window.PetImage.todayCount('auto') : 0);
      const limit = Number(opts && opts.budget) || autoLookLimit();
      // ⚠️【2026-10-29】limit = 0 → 不限名额（用户自己掌握画多少）
      if (limit > 0 && used >= limit) return null;   // 今日自动换装的名额用完了
      await setMeta(guardKey, day);
      autoLookRunning = true;
      try {
        await generateNewLook(row, { auto: true, budget: limit });
        if (!(opts && opts.silent)) showToastSafe('它今天的样子换好啦', 'success');
        return true;
      } catch (e) {
        console.warn('[宠物屋] 换造型失败（忽略，不影响别的功能）', e);
        return null;
      } finally {
        autoLookRunning = false;
      }
    } catch (e) {
      console.warn('[宠物屋] 每日换造型调度失败', e);
      return null;
    }
  }

  /** 自动换装每天的名额：没单独配就按全局上限。返回 0 = 不限。 */
  function autoLookLimit() {
    const cfg = (window.PetImage && window.PetImage.CFG) || {};
    const b = Number(cfg.autoLookBudget) || 0;
    if (b > 0) return b;
    // ⚠️【2026-10-29】dailyLimit = 0 → 不限（用户自己掌握画多少）
    //   自动换装这边也一样不限 —— 但「每只宠物每天只画一次」的守卫还在，
    //   所以同一只不会一天画好几张。
    const d = Number(cfg.dailyLimit) || 0;
    return d > 0 ? d : 0;
  }

  /**
   * 今天给【每一只】宠物换一次造型（用户 2026-10-27：「所有宠物都要每天能换装」）
   * 名额 = 活着的宠物数（每只 1 张）；手动生图的名额另算，两边不互相卡。
   */
  async function refreshAllDailyLooks(opts) {
    try {
      const d = await openDb();
      const rows = await d.pets.orderBy('createdAt').toArray();
      const live = rows.filter(r => r.status === 'ready');
      if (!live.length) return 0;
      const budget = live.length;
      let done = 0;
      for (const row of live) {
        const ok = await maybeDailyRedraw(row, { silent: true, budget });
        if (ok) done++;
      }
      return done;
    } catch (e) {
      console.warn('[宠物屋] 每日换造型（全部）失败', e);
      return 0;
    }
  }

  /** 攒一会儿再画 —— 让当天互动先积累一点，一次画到位 */
  function scheduleAutoLook() {
    if (autoLookTimer) return;
    autoLookTimer = setTimeout(async () => {
      autoLookTimer = null;
      try {
        // ⚠️【2026-10-27】原来只画【最早领养的那一只】→ 现在每一只都轮到
        await refreshAllDailyLooks({ silent: true });
      } catch (e) { /* 忽略 */ }
    }, 60000);
  }

  async function init() {
    // ⚠️ 顺序很重要：桌宠的事件绑定和可见性观察器必须【先】装上。
    // 以前这里先干等 messageStore（最多 6 秒）+ showScreen（最多 3 秒），
    // 桌宠的 observer 要等 9 秒后才挂上 —— 用户几秒内点进聊天页，
    // 桌宠还停在「主屏时算出来的 hidden」状态，就出现「进去没有桌宠」。
    bindUi();
    initDesktopPet();
    startDesktopPetWatchdog();

    // ⚠️【2026-10-30】小屋管理面板里的「初始形象」那栏
    bindSpeciesUi();
    try { await renderSpeciesList(); } catch (e) { /* 忽略 */ }

    // 先把库打开、把界面画出来 —— 桌宠的图要马上有，不能等 messageStore
    try {
      await openDb();
      await refreshAll();
    } catch (e) {
      console.warn('[宠物屋] 初始化失败', e);
    }

    // showScreen 定义在 chat-list.js，由 init-event-bindingsA 挂到 window —— 稍等一下再挂钩
    for (let i = 0; i < 30 && typeof window.showScreen !== 'function'; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    patchShowScreen();
    // 等主库和 messageStore 就绪
    for (let i = 0; i < 60 && !window.messageStore; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    installMessageHook();

    // ---- 宠物说话：本地巡视（15 分钟）+ 重新打开 App 立刻说一句 ----
    //   【用户 2026-10-26】「不用服务器，PWA 活着就行」「重新打开 App 立刻让宠物说一句」
    // ⚠️ pet-speech.js 是 defer 脚本、排在 pet-nest.js 【后面】→ 它执行完 window.PetSpeech 才在。
    //    这里显式等一下，别赌加载顺序。
    for (let i = 0; i < 50 && !window.PetSpeech; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    try {
      if (window.PetSpeech && typeof window.PetSpeech.startPatrol === 'function') {
        window.PetSpeech.startPatrol();
        // 稍微等一下，等界面和 messageStore 都稳了再开口
        setTimeout(() => {
          try { window.PetSpeech.speakOnWake(); } catch (e) { /* 忽略 */ }
        }, 2500);
      }
    } catch (e) {
      console.warn('[宠物屋] 启动说话巡视失败', e);
    }
  }

  // ============================================================
  // 11. 备份 / 恢复
  // ============================================================
  // ⚠️【2026-10-26 用户提】「备份的时候是不是没带宠物信息走？换个窗就得重新养一只」
  //   → 真的没带：PetNestDB 是**独立于主库 GeminiChatDB 的另一个 IndexedDB 库**，
  //     主库的备份只扫 db.tables，扫不到它 → 换设备/清缓存 = 宠物全没了。
  //   → 所以这里自己实现导出/恢复，备份模块通过 window.PetNest.exportBackupData()
  //     / importBackupData() 两个口子把这一节带进/写回备份文件。

  /** 备份要带的表（顺序不重要，整库覆盖） */
  const BACKUP_TABLES = [
    'pets', 'stages', 'events', 'days', 'turns', 'meta',
    'dailySignals', 'dailyNotes', 'assets'
  ];

  /** 每只宠物最多带几张样貌图进备份（当前那张必带） */
  const BACKUP_ASSET_KEEP_PER_PET = 12;

  /**
   * 挑要带进备份的样貌图（纯函数，好测）
   * 规则：每只宠物「当前这张」必带 + 最新的若干张（免得一年下来几千张把备份撑爆）
   */
  function selectAssetsForBackup(assets, pets, keepPerPet) {
    const keep = Math.max(1, Number(keepPerPet) || 1);
    const rows = (Array.isArray(assets) ? assets : []).filter(r => r && r.id);
    const current = new Set();
    for (const p of (Array.isArray(pets) ? pets : [])) {
      if (p && p.assetRef) current.add(String(p.assetRef));
    }
    const byPet = new Map();
    for (const r of rows) {
      const pid = String(r.petId || '');
      if (!byPet.has(pid)) byPet.set(pid, []);
      byPet.get(pid).push(r);
    }
    const out = [];
    for (const list of byPet.values()) {
      // 新的在前
      list.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
      let taken = 0;
      for (const r of list) {
        const isCurrent = current.has(String(r.id));
        if (!isCurrent && taken >= keep) continue;
        out.push(r);
        if (!isCurrent) taken++;
      }
    }
    return out;
  }

  /** Blob → data URL（备份里存 base64；纯函数，好测） */
  async function blobToDataUrl(blob) {
    if (!blob || typeof blob.arrayBuffer !== 'function') return '';
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return 'data:' + (blob.type || 'application/octet-stream') + ';base64,' + btoa(bin);
  }

  /** data URL → Blob（纯函数，好测） */
  async function dataUrlToBlob(dataUrl) {
    const m = /^data:([^;,]*)((?:;[^,;]*)*),(.*)$/.exec(String(dataUrl || ''));
    if (!m) return null;
    const mime = m[1] || 'application/octet-stream';
    const isBase64 = /;base64/i.test(m[2] || '');
    if (isBase64) {
      const bin = atob(m[3] || '');
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: mime });
    }
    return new Blob([decodeURIComponent(m[3] || '')], { type: mime });
  }

  /** 导出整个宠物屋（备份用） */
  async function exportBackupData() {
    const d = await openDb();
    const [pets, stages, events, days, turns, meta, dailySignals, dailyNotes, assets] = await Promise.all([
      d.pets.toArray(),
      d.stages.toArray(),
      d.events.toArray(),
      d.days.toArray(),
      d.turns.toArray(),
      d.meta.toArray(),
      d.dailySignals.toArray(),
      d.dailyNotes.toArray(),
      d.assets.toArray()
    ]);
    const kept = selectAssetsForBackup(assets, pets, BACKUP_ASSET_KEEP_PER_PET);
    const outAssets = [];
    for (const row of kept) {
      const dataUrl = await blobToDataUrl(row.blob);
      if (!dataUrl) continue;
      outAssets.push({
        id: row.id,
        petId: row.petId,
        stage: row.stage,
        mime: row.mime || 'image/webp',
        size: row.size || 0,
        createdAt: row.createdAt || 0,
        transparent: !!row.transparent,
        sourceSize: row.sourceSize || null,
        dataUrl
      });
    }
    return {
      version: 1,
      exportedAt: Date.now(),
      pets,
      stages,
      events,
      days,
      turns,
      meta,
      dailySignals,
      dailyNotes,
      assets: outAssets,
      assetTotal: assets.length,
      assetKept: outAssets.length
    };
  }

  /** 恢复整个宠物屋（导入用）：整库覆盖 */
  async function importBackupData(payload) {
    const p = payload && typeof payload === 'object' ? payload : null;
    if (!p) return { ok: false, reason: 'no_data' };

    // 先把 base64 解回 Blob（放在事务外，别在 Dexie 事务里等非数据库的 promise）
    const decoded = [];
    for (const a of (Array.isArray(p.assets) ? p.assets : [])) {
      if (!a || !a.id) continue;
      const blob = await dataUrlToBlob(a.dataUrl);
      if (!blob) continue;
      decoded.push({
        id: a.id,
        petId: a.petId,
        stage: a.stage,
        blob,
        mime: a.mime || blob.type || 'image/webp',
        size: a.size || blob.size || 0,
        createdAt: a.createdAt || Date.now(),
        transparent: !!a.transparent,
        sourceSize: a.sourceSize || null
      });
    }

    const d = await openDb();
    const counts = {};
    await d.transaction('rw', d.tables, async () => {
      for (const t of BACKUP_TABLES) {
        try { await d[t].clear(); } catch (e) { /* 这张表在老版本里没有 */ }
      }
      const put = async (table, rows) => {
        if (!Array.isArray(rows) || !rows.length) { counts[table] = 0; return; }
        await d[table].bulkPut(rows);
        counts[table] = rows.length;
      };
      await put('pets', p.pets);
      await put('stages', p.stages);
      await put('events', p.events);
      await put('days', p.days);
      await put('turns', p.turns);
      await put('meta', p.meta);
      await put('dailySignals', p.dailySignals);
      await put('dailyNotes', p.dailyNotes);
      counts.assets = decoded.length;
      if (decoded.length) await d.assets.bulkPut(decoded);
    });
    return { ok: true, counts, petCount: (p.pets || []).length };
  }

  // ============================================================
  // 12. 导出
  // ============================================================

  window.PetNest = {
    open: openPetNest,
    // 🔴 2026-10-29: 房间背景 (多套可选)
    getRoomBackground: currentRoomBackground,
    roomBackgrounds: ROOM_BACKGROUNDS,
    // 备份 / 恢复（主库备份带不走独立库 PetNestDB，得走这两个口子）
    exportBackupData,
    importBackupData,
    close: closePetNest,
    getState,
    getDb: openDb,
    // ⚠️【2026-10-30】用户指定的「初始物种形象」（垫图）
    getSpeciesImage,
    setSpeciesImage,
    clearSpeciesImage,
    renderSpeciesList,
    adopt,
    care,
    recordConversation,
    reportSignal,
    buildPromptContext,
    getCachedContext,
    handlePetAction,
    refresh: refreshAll,
    renderAlbum,
    toggleDesktopPet: function (visible) {
      try {
        localStorage.setItem(STORAGE_KEYS.desktopPetVisible, visible ? 'true' : 'false');
      } catch (e) { /* 忽略 */ }
      refreshAll();
    },
    desktopPetEnabled,
    // 🔴 2026-11-26: 影院/读书屋沙盒里的桌宠要用的
    //   · desktopPetInfo() → 下发给沙盒, 让它在那边画同一只宠物
    //   · quickCare(action, {silent}) → 沙盒点「摸摸/喂食/陪玩」时宿主这边执行
    desktopPetInfo: desktopPetInfo,
    quickCare: quickCare,
    // 🔴 2026-11-05: 宿主静默 (影院 iframe 打开) 时停/起桌宠的换帧定时器。
    //   呼吸动画靠 CSS, 宿主把桌宠藏起来它就不画了;
    //   但这个 setInterval 是 JS 的, 藏起来照样跑 —— 得手动停。
    pauseDesktopPet: stopDesktopPetTimer,
    resumeDesktopPet: startDesktopPetTimer,
    // 🔴 2026-11-04: 聊天框上那只桌宠是谁 —— 用户可以在宠物屋里自己选
    desktopPetId: desktopPetId,
    isDesktopPet: isDesktopPet,
    // 所有宠物（pet-speech.js 巡视时要用）
    listPets,
    // 每天自动换一次造型（手动也可以调）
    refreshDailyLook: function (petId) {
      return maybeDailyRedraw(petId || '', { silent: false });
    },
    // 给测试用：把纯规则函数暴露出来（tests/pet-nest.test.cjs 直接验算，不用起浏览器）
    rules: {
      grainsFor,
      // 桌宠命中判定 (纯函数, 测试直接验算)
      petHitTest,
      // 🔴 2026-11-04: 「该显示哪一只当桌宠」纯函数 (测试直接验算)
      pickDesktopPet,
      temperament,
      growthTarget,
      currentSatiety,
      petView,
      hungrySinceOf,
      starveState,
      starveDaysLeft,
      removePet,
      sweepStarvedPets,
      listPets,
      dimensionScores,
      setSpeechFlag,
      openManageDialog,
      renderManageList,
      doRemovePet,
      canHatch,
      dayKey,
      dayDiff,
      setSpriteFrame,
      subjectForPet,
      formatPetAppearance,
      isHatchKind,
      needsLook,
      lookHint,
      anyDialogOpen,
      onChatScreen,
      isFullScreenMask,
      findFullScreenMask,
      computePetHitBlocked,
      syncDesktopPetVisibility,
      scheduleVisibilitySync,
      renderDesktopPet,
      renderDesktopPetContent,
      // 桌宠菜单里的快捷照顾（喂食 / 摸摸 / 陪玩）
      quickCare,
      careActionForButton,
      // 幻兽（灵宠蛋孵出来的那只）
      beastSpeciesForSeed,
      dailyLookFor,
      beastDisplayName,
      beastName,
      beastPrompt,
      iconCn,
      todayLookCn,
      todayLookPhrase,
      todayBehaviors,
      cachedBehaviors,
      pickIconsFromText,
      sameItem,
      DAILY_ICONS,
      todayRepresentativeTexts,
      buildTodayLook,
      dayStartTs,
      BEAST_SPECIES,
      BEAST_OUTFITS,
    PARROT_OUTFITS,
      BEAST_PALETTES,
      DIVINE_FORMS,
      DIVINE_STYLE_LOCK,
      beastLineage,
      divineFormsFor,
      BEHAVIOR_FEATURES,
      ICON_LIBRARY,
      CHAT_KEYWORD_FEATURES,
      TRIGGER_SIGNALS,
      ART_STYLE_LOCK,
      stageBriefKind,
      parrotBreedFor,
      divineBriefFor,
      PARROT_BREEDS,
      DIVINE_BIRDS,
      PARROT_MARKS,
      DIVINE_STAGE,
      STATUS_TEXT,
      KINDS,
      DIMENSIONS,
      MAX_TOKENS_PER_DAY,
      GRAIN_BAND_1,
      GRAIN_STEP_1,
      GRAIN_STEP_2,
      BASELINE_MAX,
      FIRST_ADOPT_BONUS,
      SATIETY_DECAY_PER_HOUR,
      FEED_SATIETY_PER_GRAIN,
      STARVE_DAYS,
      FEED_GROWTH,
      feedGrainCost,
      interactionDelta,
      petConfirm,
      selectAssetsForBackup,
      blobToDataUrl,
      dataUrlToBlob,
      STAGE_RULES_HATCH,
      STAGE_RULES_PLAIN,
      FULL_THRESHOLD
    }
  };
  window.openPetNest = openPetNest;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
