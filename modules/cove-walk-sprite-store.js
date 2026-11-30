/**
 * 云中漫步 · 小人素材包存储 (2026-12-01)
 * ------------------------------------------------------------------
 * 街景页里那个走路小人 = 三帧 PNG 帧动画 (纯 <img> 换 src, 零 WebGL)。
 *
 * 包结构约定 (默认内置的那套就长这样):
 *     idle/down.png  idle/left.png  idle/up.png  idle/right.png
 *     walk/down-1.png walk/down-2.png walk/down-3.png
 *     walk/left-1.png ...  walk/up-1.png ...  walk/right-1.png ...
 *
 * 方向词宽松识别 (用户上传的包不一定按规矩命名):
 *     down  → down / front / 前 / 正面 / 朝前
 *     up    → up / back / 后 / 背面 / 朝后
 *     left  → left / 左
 *     right → right / 右
 * 帧序: 文件名里能抠出数字就用数字, 抠不出就按文件名字典序。
 * 实在认不出来的会在界面上列出来让用户改名, 不做拖拽指派。
 *
 * 存储: 独立 IndexedDB (CoveWalkDB), 不碰宿主的 GeminiChatDB ——
 *   沙盒跟宿主同源, 但让两边去抢同一个 Dexie 库的老版本号,
 *   是这个项目已经踩过的坑 (cinema-sandbox: 自建库要声明到最新版本号)。
 *   自己开一个库, 版本永远只有自己说了算。
 */

(function (global) {
  'use strict';

  var DB_NAME = 'CoveWalkDB';
  var DB_VERSION = 1;
  var STORE = 'spritePacks';
  var LS_ROLE = 'coveWalkRolePackV1';

  // 两个角色位:
  //   you —— 你（房主 糖糖 那套）
  //   ai  —— AI（沈清越 那套, 教程第 7 章「AI 陪走」）
  var ROLES = ['you', 'ai'];
  var ROLE_LABEL = { you: '你', ai: 'AI' };

  var BUILTIN_YOU = 'builtin-you';
  var BUILTIN_AI = 'builtin-ai';
  var BUILTIN_ROOT = {
    'builtin-you': '../assets/cove-walk/sprite/',
    'builtin-ai': '../assets/cove-walk/ai-sprite/'
  };
  var BUILTIN_NAME = {
    'builtin-you': '内置小人',
    'builtin-ai': '内置 AI 小人'
  };
  var DIRS = ['down', 'left', 'up', 'right'];

  // ---------------------------------------------------------------- IndexedDB

  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!global.indexedDB) { reject(new Error('这个浏览器不支持 IndexedDB')); return; }
      var req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(STORE)) {
          var os = db.createObjectStore(STORE, { keyPath: 'id' });
          os.createIndex('addedAt', 'addedAt');
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('打不开本地库')); };
    });
    return dbPromise;
  }

  function tx(mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, mode);
        var os = t.objectStore(STORE);
        var out;
        try { out = fn(os); } catch (e) { reject(e); return; }
        t.oncomplete = function () { resolve(out && out.result !== undefined ? out.result : out); };
        t.onerror = function () { reject(t.error || new Error('本地库写入失败')); };
        t.onabort = function () { reject(t.error || new Error('本地库写入被中断')); };
      });
    });
  }

  // ---------------------------------------------------------------- 方向识别

  var DIR_PATTERNS = [
    { dir: 'down', re: /(down|front|正面|朝前|前面|前视)/i },
    { dir: 'up', re: /(up|back|背面|朝后|后面|后视)/i },
    { dir: 'left', re: /(left|左)/i },
    { dir: 'right', re: /(right|右)/i }
  ];

  function norm(s) { return String(s || '').toLowerCase(); }

  /** 从一段路径里认方向。文件名优先, 认不出再往目录名里找。 */
  function detectDir(filePath) {
    var name = String(filePath || '').split(/[\\/]/).pop() || '';
    var dirs = String(filePath || '').split(/[\\/]/).slice(0, -1);
    var i;
    for (i = 0; i < DIR_PATTERNS.length; i++) {
      if (DIR_PATTERNS[i].re.test(name)) return DIR_PATTERNS[i].dir;
    }
    for (i = 0; i < dirs.length; i++) {
      for (var j = 0; j < DIR_PATTERNS.length; j++) {
        if (DIR_PATTERNS[j].re.test(dirs[i])) return DIR_PATTERNS[j].dir;
      }
    }
    return null;
  }

  /** idle 还是 walk: 目录名里有 idle/walk 就用它, 否则文件名里有 walk 字样算 walk。 */
  function detectKind(filePath) {
    var p = norm(filePath);
    if (/(^|[\\/_-])idle([\\/_-]|$)/.test(p)) return 'idle';
    if (/(^|[\\/_-])walk([\\/_-]|$)/.test(p)) return 'walk';
    var name = p.split(/[\\/]/).pop() || '';
    if (/walk/.test(name)) return 'walk';
    if (/idle|stand|静止|站立/.test(name)) return 'idle';
    // 平铺选文件时目录结构没了 (只剩文件名) —— 兜底推断:
    //   带帧号的当走路帧, 不带的当站立帧。
    if (detectFrame(filePath) !== null) return 'walk';
    return 'idle';
  }

  /** 帧号: 文件名里最后一串数字; 抠不到返回 null (后面按字典序兜)。 */
  function detectFrame(filePath) {
    var name = String(filePath || '').split(/[\\/]/).pop() || '';
    var m = name.match(/(\d+)(?!.*\d)/);
    return m ? parseInt(m[1], 10) : null;
  }

  function isImage(file) {
    if (!file) return false;
    if (file.type && /^image\//i.test(file.type)) return true;
    return /\.(png|jpe?g|webp|gif)$/i.test(file.name || '');
  }

  /**
   * 把一批文件分类成人人包结构。
   * @returns {{idle:Object, walk:Object, unknown:Array}}
   */
  function classify(files) {
    var out = { idle: {}, walk: {}, unknown: [] };
    var list = Array.prototype.slice.call(files || []);
    var pending = {};

    list.forEach(function (f) {
      if (!isImage(f)) return;
      var path = f.webkitRelativePath || f.path || f.name;
      var dir = detectDir(path);
      var kind = detectKind(path);
      if (!dir || !kind) {
        out.unknown.push({ name: f.name, path: path });
        return;
      }
      var frame = detectFrame(path);
      if (kind === 'idle') {
        out.idle[dir] = f;
        return;
      }
      // walk: 按帧号 (或到达顺序) 归到方向下
      var bucket = (out.walk[dir] = out.walk[dir] || []);
      bucket.push({ file: f, frame: frame, name: f.name });
    });

    Object.keys(out.walk).forEach(function (dir) {
      var bucket = out.walk[dir];
      var allHaveNum = bucket.every(function (b) { return b.frame !== null; });
      if (allHaveNum) {
        bucket.sort(function (a, b) { return a.frame - b.frame; });
      } else {
        bucket.sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
      }
      out.walk[dir] = bucket.map(function (b) { return b.file; });
    });

    return out;
  }

  /** 一个人人包够不够用: 4 个方向都有 idle + walk, walk 至少 2 帧。 */
  /**
   * 包完整性检查。
   *   problems  = 缺了就传不了 (四个方向至少各要 1 张站立图, 不然转头到那个方向没图)
   *   warnings  = 缺了照样能传能显示, 只是走起来不会摆腿 (用户可以先传 4 张试试)
   */
  function validate(pack) {
    var problems = [];
    var warnings = [];
    DIRS.forEach(function (d) {
      if (!pack.idle || !pack.idle[d]) problems.push('缺 idle/' + d);
      var w = pack.walk && pack.walk[d];
      if (!w || !w.length) warnings.push('缺 walk/' + d);
      else if (w.length < 2) warnings.push('walk/' + d + ' 只有 1 帧');
    });
    return { ok: problems.length === 0, problems: problems, warnings: warnings };
  }

  // ---------------------------------------------------------------- 包读写

  function builtinPack(id) {
    var root = BUILTIN_ROOT[id || BUILTIN_YOU];
    if (!root) return null;
    var idle = {};
    var walk = {};
    DIRS.forEach(function (d) {
      idle[d] = root + 'idle/' + d + '.png';
      walk[d] = [
        root + 'walk/' + d + '-1.png',
        root + 'walk/' + d + '-2.png',
        root + 'walk/' + d + '-3.png'
      ];
    });
    return { id: id, name: BUILTIN_NAME[id], builtin: true, idle: idle, walk: walk };
  }

  function packFromRecord(rec) {
    var idle = {};
    var walk = {};
    var files = rec.files || [];
    files.forEach(function (f) {
      var path = String(f.path || '');
      var dir = detectDir(path);
      var kind = detectKind(path);
      if (!dir || !kind) return;
      if (kind === 'idle') {
        idle[dir] = f.blob;
      } else {
        walk[dir] = walk[dir] || [];
        walk[dir].push({ blob: f.blob, frame: detectFrame(path), name: path });
      }
    });
    Object.keys(walk).forEach(function (dir) {
      var b = walk[dir];
      if (b.every(function (x) { return x.frame !== null; })) {
        b.sort(function (a, c) { return a.frame - c.frame; });
      } else {
        b.sort(function (a, c) { return String(a.name).localeCompare(String(c.name)); });
      }
      walk[dir] = b.map(function (x) { return x.blob; });
    });
    return { id: rec.id, name: rec.name, builtin: false, idle: idle, walk: walk, addedAt: rec.addedAt };
  }

  function listPacks() {
    return tx('readonly', function (os) { return os.getAll(); })
      .then(function (all) {
        return (all || []).map(function (rec) {
          return {
            id: rec.id, name: rec.name, addedAt: rec.addedAt, builtin: false,
            owner: rec.owner || null, role: rec.role || ''
          };
        }).sort(function (a, b) { return (b.addedAt || 0) - (a.addedAt || 0); });
      })
      .catch(function () { return []; });
  }

  /**
   * 保存一个人人包。
   *
   * files 里可以是两种东西:
   *   1) 原始 File —— 方向靠文件名/目录名认 (老流程)
   *   2) { path, blob } —— path 由调用方拼好, 目录名里带方向词
   *      (界面里点一下指方向的新流程走这条, 拼成 idle/<dir>/<n>.png)
   *
   * owner: 这套小人包属于谁。{ kind:'chat', id, name } = 某个 AI 角色的专属小人包;
   *        null = 通用 (你自己那套)。
   * role:  'you' | 'ai' —— 这个包是给哪个角色位画的 (两个栏各显示各的, 不能混)。
   *
   * @param {string} name
   * @param {Array<File|{path:string, blob:Blob}>} files 已经分类好的 idle/walk 原始文件
   * @param {Object|null} owner
   * @param {string} [role]
   * @returns {Promise<{id:string, name:string}>}
   */
  function savePack(name, files, owner, role) {
    var id = 'pack-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    var entries = [];
    var list = Array.prototype.slice.call(files || []);
    for (var i = 0; i < list.length; i++) {
      var f = list[i];
      var blob = (f && f.blob) ? f.blob : f;
      var path;
      if (f && f.path && f.blob) {
        path = String(f.path);
      } else {
        path = String((f && (f.webkitRelativePath || f.path)) || (f && f.name) || '');
      }
      entries.push({ path: path, blob: blob });
    }
    var rec = {
      id: id, name: name || ('小人包 ' + new Date().toLocaleString()),
      addedAt: Date.now(), files: entries,
      owner: owner && owner.id ? owner : null,
      role: role || 'you'
    };
    return tx('readwrite', function (os) { os.put(rec); }).then(function () {
      return { id: id, name: rec.name };
    });
  }

  function deletePack(id) {
    if (BUILTIN_ROOT[id]) return Promise.resolve(false);
    // 把指向它的绑定也清掉 —— 不然角色位会指着一个已经删掉的包
    try {
      var raw = localStorage.getItem(LS_ROLE);
      var map = raw ? JSON.parse(raw) : null;
      if (map && typeof map === 'object') {
        if (map.you === id) map.you = null;
        if (map.ai === id) map.ai = null;
        if (map.aiByChat && typeof map.aiByChat === 'object') {
          Object.keys(map.aiByChat).forEach(function (k) {
            if (map.aiByChat[k] === id) delete map.aiByChat[k];
          });
        }
        localStorage.setItem(LS_ROLE, JSON.stringify(map));
      }
    } catch (e) { /* ignore */ }
    return tx('readwrite', function (os) { os.delete(id); }).then(function () { return true; });
  }

  /**
   * 取一个人人包 (含 Blob → objectURL), 返回的 URL 可以直接塞进 <img>。
   */
  function loadPack(id) {
    if (!id || BUILTIN_ROOT[id]) return Promise.resolve(builtinPack(id || BUILTIN_YOU));
    return tx('readonly', function (os) { return os.get(id); })
      .then(function (rec) {
        if (!rec) throw new Error('这个小人包不在了');
        var pack = packFromRecord(rec);
        var urls = [];
        Object.keys(pack.idle).forEach(function (d) {
          if (pack.idle[d] instanceof Blob) {
            var u = URL.createObjectURL(pack.idle[d]);
            urls.push(u);
            pack.idle[d] = u;
          }
        });
        Object.keys(pack.walk).forEach(function (d) {
          pack.walk[d] = (pack.walk[d] || []).map(function (b) {
            if (b instanceof Blob) {
              var u = URL.createObjectURL(b);
              urls.push(u);
              return u;
            }
            return b;
          });
        });
        pack._urls = urls;
        return pack;
      });
  }

  // ---- 角色位 ↔ 人人包 ----
  //
  // 两个角色位:
  //   you —— 你自己 (糖糖), 全局一个就够
  //   ai  —— 陪走的那位。⚠️ 现在是【按角色分】的: 不同用户有不同的 AI 角色形象,
  //          陪谁出门就用谁自己的小人包, 换个人陪就换一张脸。
  //          localStorage 里长这样:
  //            { "you":"pack-a", "ai":"pack-b", "aiByChat": { "chat-1":"pack-c" } }
  //          aiByChat[chatId] = 那个角色专属的小人包; 没有专属的 → 回落到 ai → 再回落到内置。

  function roleKey(role) { return ROLES.indexOf(role) >= 0 ? role : 'you'; }

  function readRoleMap() {
    try {
      var raw = localStorage.getItem(LS_ROLE);
      var map = raw ? JSON.parse(raw) : null;
      if (!map || typeof map !== 'object') map = {};
      if (!map.aiByChat || typeof map.aiByChat !== 'object') map.aiByChat = {};
      return map;
    } catch (e) { return { you: null, ai: null, aiByChat: {} }; }
  }

  /** 某个角色位当前用的是哪个人人包 */
  function getRolePackId(role, chatId) {
    var map = readRoleMap();
    if (roleKey(role) === 'ai') {
      if (chatId && map.aiByChat && map.aiByChat[chatId]) return map.aiByChat[chatId];
      return map.ai || BUILTIN_AI;
    }
    return map.you || BUILTIN_YOU;
  }

  /**
   * 绑定一个人人包。
   * @param {string} role 'you' | 'ai'
   * @param {string} id
   * @param {string} [chatId] AI 角色位专用 —— 绑给这个角色, 别的角色不受影响
   */
  function setRolePackId(role, id, chatId) {
    var r = roleKey(role);
    try {
      var map = readRoleMap();
      if (r === 'ai' && chatId) {
        map.aiByChat[chatId] = id;
      } else {
        map[r] = id;
      }
      localStorage.setItem(LS_ROLE, JSON.stringify(map));
    } catch (e) { /* ignore */ }
  }

  global.CoveSpriteStore = {
    BUILTIN_YOU: BUILTIN_YOU,
    BUILTIN_AI: BUILTIN_AI,
    BUILTIN_IDS: [BUILTIN_YOU, BUILTIN_AI],
    ROLES: ROLES,
    ROLE_LABEL: ROLE_LABEL,
    DIRS: DIRS,
    builtinPack: builtinPack,
    classify: classify,
    validate: validate,
    listPacks: listPacks,
    savePack: savePack,
    deletePack: deletePack,
    loadPack: loadPack,
    getRolePackId: getRolePackId,
    setRolePackId: setRolePackId,
    detectDir: detectDir,
    detectKind: detectKind,
    detectFrame: detectFrame
  };
})(window);
