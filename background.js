/**
 * HTML 注入器 - 后台服务工作者
 * 
 * 核心注入逻辑：
 * 使用 chrome.scripting.executeScript 配合 world: "MAIN"
 * 将代码直接注入页面的主世界（MAIN world），绕过内容脚本隔离限制
 * 
 * 注：当前未启用 CSP 响应头移除（rules.json 为空，见 doc/06-技术说明.md）
 * 
 * 置顶显示功能：
 * - 注入 CSS 强制高 z-index（2147483647）用于常见 widget 选择器
 * - 使用 MutationObserver 动态捕获脚本创建的元素并提升 z-index
 * - 确保 live2d 等注入内容不被网站 UI 遮挡
 * 
 * 注入时机：
 * - immediate：页面开始加载时（tabs.onUpdated status=loading）
 * - dom_ready：页面加载完成时（tabs.onUpdated status=complete）
 */

// GitHub 仓库 API 地址（统一常量）。
// 注意：popup.js 中存在同名常量定义（popup 需独立发起更新检查请求，
// 避免依赖 background 上下文）。两处必须保持同步；如需修改请同步更新 popup.js。
const GITHUB_REPO = "https://api.github.com/repos/diaoyunxi/html-injector";
const RELEASES_API = GITHUB_REPO + "/releases/latest";

// 从 manifest.json 统一获取版本号
let CURRENT_VERSION = "0.0.0"; // 占位，实际在 initConfig 中赋值

// 内存配置缓存，避免每次 tabs.onUpdated 都读取 storage
const cachedConfig = {
  enabled: false,
  htmlCode: "",
  injectTiming: "immediate",
  zindexBoost: true,
  domainRules: "", // 域名规则：仅匹配的域名才注入，留空表示注入所有域名
};

// MutationObserver 定时器引用，用于清理
let observerTimerId = null;

// worker 唤醒时 storage.local.get 是异步的。在它完成之前到达的
// tabs.onUpdated 事件先排队，配置就绪后按原顺序重放，避免首屏漏注入。
let pendingTabUpdates = [];
// 读取失败/回调不返回时保持 pending 并重试，绝不带着空缓存开始工作。
let configReady = Promise.resolve();

/**
 * 比较版本号（支持语义化版本格式 x.y.z）
 * @param {string} current - 当前版本号
 * @param {string} latest - 远程版本号
 * @returns {boolean} 如果 latest 比 current 更新则返回 true
 */
function isNewerVersion(current, latest) {
  // 校验版本号格式：必须是纯数字版本号，如 "1.0.3"、"2.1"
  const versionRegex = /^\d+(\.\d+)*$/;
  if (!versionRegex.test(current) || !versionRegex.test(latest)) {
    console.warn("[HTML注入器] 版本号格式非法，current=" + current + ", latest=" + latest);
    return false;
  }

  const currentParts = current.split(".").map(Number);
  const latestParts = latest.split(".").map(Number);
  const maxLen = Math.max(currentParts.length, latestParts.length);
  for (let i = 0; i < maxLen; i++) {
    const c = currentParts[i] || 0;
    const l = latestParts[i] || 0;
    if (l > c) return true;
    if (l < c) return false;
  }
  return false;
}

/**
 * 带超时的 fetch 封装
 * @param {string} url - 请求地址
 * @param {number} [timeout=8000] - 超时时间（毫秒）
 * @returns {Promise<Response>}
 */
function fetchWithTimeout(url, timeout) {
  timeout = timeout || 8000;
  const controller = new AbortController();
  const timeoutId = setTimeout(function () {
    controller.abort();
  }, timeout);
  return fetch(url, { signal: controller.signal }).then(function (resp) {
    clearTimeout(timeoutId);
    return resp;
  }).catch(function (err) {
    clearTimeout(timeoutId);
    throw err;
  });
}

/**
 * 检查更新（使用带超时的 fetch）
 */
function checkForUpdate() {
  fetchWithTimeout(RELEASES_API, 8000)
    .then(function (resp) {
      if (!resp.ok) return null;
      return resp.json();
    })
    .then(function (data) {
      if (!data || !data.tag_name) return;
      const latestVersion = data.tag_name.replace(/^v/, "");
      if (isNewerVersion(CURRENT_VERSION, latestVersion)) {
        chrome.notifications.create({
          type: "basic",
          iconUrl: "icons/icon128.png",
          title: "HTML 注入器 - 发现新版本",
          message: "新版本 v" + latestVersion + " 已发布，请前往 GitHub 下载更新。",
          priority: 2,
        });
        chrome.storage.local.set({
          updateAvailable: true,
          latestVersion: latestVersion,
          releaseUrl: data.html_url,
        });
      }
    })
    .catch(function (err) {
      console.error("[HTML注入器] 检查更新失败:", err && err.message);
    });
}

// ============ 注入逻辑（自包含，随 executeScript 序列化到 MAIN world） ============
// chrome.scripting.executeScript({ func }) 只会序列化函数本身，不会携带
// Service Worker 里同作用域的其它函数。因此所有辅助函数必须定义在
// mainWorldInject 内部，否则注入到页面后会抛 ReferenceError。

/**
 * 主注入函数（在页面主世界中执行）
 * @param {string} code - 用户输入的 HTML 代码
 * @param {boolean} boostZindex - 是否启用置顶显示
 */
function mainWorldInject(code, boostZindex) {

  /** 移除上一次注入留下的内容、样式、内联 z-index、observer 与脚本节点。
   *  重新启用/改配置时 clearInjectionMark 只重置哨兵，若不清旧内容就会
   *  出现重复 DOM 与脚本重跑，且关闭 boost 后旧的置顶效果仍会残留。 */
  function cleanupPrevious() {
    const oldRoot = document.getElementById("__html_injector_root__");
    if (oldRoot && oldRoot.parentNode) oldRoot.parentNode.removeChild(oldRoot);
    const oldStyle = document.getElementById("__html_injector_zindex_boost__");
    if (oldStyle && oldStyle.parentNode) oldStyle.parentNode.removeChild(oldStyle);
    if (window.__HTML_INJECTOR_OBSERVER__) {
      try { window.__HTML_INJECTOR_OBSERVER__.disconnect(); } catch (e) {}
      window.__HTML_INJECTOR_OBSERVER__ = null;
    }
    if (window.__HTML_INJECTOR_TIMER__) {
      clearTimeout(window.__HTML_INJECTOR_TIMER__);
      window.__HTML_INJECTOR_TIMER__ = null;
    }
    const boosted = window.__HTML_INJECTOR_BOOSTED__ || [];
    for (let i = 0; i < boosted.length; i++) {
      try { boosted[i].style.removeProperty("z-index"); } catch (e) {}
    }
    window.__HTML_INJECTOR_BOOSTED__ = [];
  }

  /**
   * 注入置顶显示的 CSS 规则
   * @param {Element} target - 注入目标（head 或 documentElement）
   */
  function injectZindexCSS(target) {
    const boostStyle = document.createElement("style");
    boostStyle.id = "__html_injector_zindex_boost__";
    boostStyle.textContent = [
      "/* HTML 注入器 - 置顶显示 */",
      "/* Live2D / 看板娘 */",
      "#waifu, #waifu-tips, #waifu-toggle, #waifu-toggle-tips,",
      ".waifu, .waifu-tips, .waifu-toggle,",
      "div[id*='waifu' i], div[class*='waifu' i],",
      "div[id*='live2d' i], div[class*='live2d' i],",
      "canvas[id*='live2d' i], canvas[id*='waifu' i],",
      "div[id*='L2D' i], div[class*='L2D' i],",
      "/* 通用 widget 容器 */",
      "div[id*='widget' i], div[class*='widget' i],",
      "/* 看板娘工具栏 */",
      "#waifu-tool, .waifu-tool {",
      "  z-index: 2147483647 !important;",
      "}"
    ].join("\n");
    target.appendChild(boostStyle);
  }

  /**
   * 判断元素是否为 widget 类元素
   * 提升到外部作用域，避免在 MutationObserver 回调中重复定义
   * @param {Element} el - DOM 元素
   * @returns {boolean}
   */
  function isWidgetLike(el) {
    const id = (el.id || "").toLowerCase();
    const cls = (el.className || "").toString().toLowerCase();
    const keywords = ["waifu", "live2d", "l2d", "widget", "kanban"];
    for (let k = 0; k < keywords.length; k++) {
      if (id.indexOf(keywords[k]) >= 0 || cls.indexOf(keywords[k]) >= 0) {
        return true;
      }
    }
    // canvas 元素通常是 widget 的一部分
    if (el.tagName === "CANVAS") return true;
    // 包含 canvas 的固定/绝对定位 div
    if (el.tagName === "DIV") {
      const style = el.style;
      // 快速预筛：先检查内联 style，避免触发 getComputedStyle 重排
      if (style.position === "fixed" || style.position === "absolute") {
        if (el.querySelector("canvas")) return true;
      } else {
        // 内联样式未设置时才回退到 getComputedStyle
        const computed = window.getComputedStyle(el);
        if ((computed.position === "fixed" || computed.position === "absolute") &&
            el.querySelector("canvas")) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * 为元素及其子孙节点提升 z-index
   * @param {Element} node - 起始节点
   */
  function boostNodeZindex(node) {
    if (isWidgetLike(node)) {
      const boosted = window.__HTML_INJECTOR_BOOSTED__ || (window.__HTML_INJECTOR_BOOSTED__ = []);
      // 记录原值，以便关闭 boost / 重新注入时精确恢复
      if (boosted.indexOf(node) < 0) boosted.push(node);
      node.style.setProperty("z-index", "2147483647", "important");
    }
    // 使用 TreeWalker 遍历子孙节点，避免 querySelectorAll 创建中间数组
    if (node.nodeType === 1) {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT, {
        acceptNode: function (child) {
          const tag = child.tagName;
          if (tag === "DIV" || tag === "CANVAS" || tag === "IFRAME" || tag === "SPAN") {
            return NodeFilter.FILTER_ACCEPT;
          }
          return NodeFilter.FILTER_SKIP;
        }
      });
      while (walker.nextNode()) {
        const child = walker.currentNode;
        if (isWidgetLike(child)) {
          const boosted = window.__HTML_INJECTOR_BOOSTED__ || (window.__HTML_INJECTOR_BOOSTED__ = []);
          if (boosted.indexOf(child) < 0) boosted.push(child);
          child.style.setProperty("z-index", "2147483647", "important");
        }
      }
    }
  }

  /**
   * 启动 MutationObserver 监控动态创建的 widget 元素
   * @param {Element} target - 注入目标
   */
  function observeWidgets(target) {
    const zObserver = new MutationObserver(function (mutations) {
      for (let m = 0; m < mutations.length; m++) {
        const mutation = mutations[m];
        const addedNodes = mutation.addedNodes;
        for (let n = 0; n < addedNodes.length; n++) {
          const node = addedNodes[n];
          if (node.nodeType !== 1) continue;
          boostNodeZindex(node);
        }
      }
    });

    zObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });

    // 30 秒后停止观察（部分 widget 初始化较慢，延长时间以确保捕获动态创建的元素）
    const timerId = setTimeout(function () {
      zObserver.disconnect();
    }, 30000);

    // 挂到 window，重新注入/关闭 boost 时可以 disconnect 并清掉定时器
    window.__HTML_INJECTOR_OBSERVER__ = zObserver;
    window.__HTML_INJECTOR_TIMER__ = timerId;
    return timerId;
  }

  /**
   * 注入用户 HTML 代码中的脚本节点
   * script 标签必须用 createElement 重新创建才会执行
   * @param {Element} target - 注入目标
   * @param {Element} node - script 节点
   */
  function injectScriptNode(target, node) {
    const script = document.createElement("script");
    // 复制所有属性（src、type、async、defer、crossorigin 等）
    for (let i = 0; i < node.attributes.length; i++) {
      const attr = node.attributes[i];
      script.setAttribute(attr.name, attr.value);
    }
    // 如果有内联代码，设置 textContent
    if (node.textContent) {
      script.textContent = node.textContent;
    }
    target.appendChild(script);
  }

  /**
   * 注入用户的 HTML 代码到页面
   * @param {Element} target - 注入目标
   * @param {string} code - 用户输入的 HTML 代码
   */
  function injectUserHtml(target, code) {
    // 危险代码检测（仅警告，不阻止注入——因为功能本身即为任意注入）。
    // 覆盖：javascript: 伪协议、data: URI、事件处理属性（onXxx=）、
    // 以及 svg/iframe/object/embed 等可执行脚本或加载外部资源的危险标签变体。
    //
    // 防御编码绕过：先对 HTML 做轻量级规范化，再匹配危险模式。
    // 1. 将 HTML 十进制实体（&#NNN;）和十六进制实体（&#xHH;）解码为字符
    // 2. 移除属性值中嵌入的制表符/换行符（可被用于拆分 "javascript:" 等关键字）
    // 3. 使用更宽松的正则匹配，允许关键字内部出现空白字符
    const normalized = code
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, hex) {
        return String.fromCharCode(parseInt(hex, 16));
      })
      .replace(/&#(\d+);/g, function (_, dec) {
        return String.fromCharCode(parseInt(dec, 10));
      })
      .replace(/[\t\n\r]/g, "");
    const dangerous = /j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t\s*:|data\s*:/i;
    const dangerousTags = /<\s*(svg|iframe|object|embed)\b/i;
    const dangerousAttrs = /\bon\w+\s*=/i;
    if (dangerous.test(normalized) || dangerousTags.test(code) || dangerousAttrs.test(code)) {
      console.warn("[HTML注入器] 检测到潜在危险代码（含事件属性或危险标签），请确认来源可信");
    }

    // 所有注入内容（含重建的 script 节点）放进同一个容器，
    // 重新注入时整棵移除，避免页面出现重复内容。
    const root = document.createElement("div");
    root.id = "__html_injector_root__";
    (document.body || document.head || document.documentElement).appendChild(root);

    const temp = document.createElement("div");
    temp.innerHTML = code;

    while (temp.firstChild) {
      const node = temp.firstChild;
      if (node.nodeType === 1 && node.tagName === "SCRIPT") {
        injectScriptNode(root, node);
        temp.removeChild(node);
      } else {
        root.appendChild(node);
      }
    }
  }


  // 防止同一轮导航内重复注入
  if (window.__HTML_INJECTOR_DONE__) return;
  // 哨兵已被 clearInjectionMark 重置：先清掉上一轮注入内容，再重新注入
  cleanupPrevious();
  window.__HTML_INJECTOR_DONE__ = true;

  const target = document.head || document.documentElement;

  if (boostZindex) {
    injectZindexCSS(target);
    observeWidgets(target);
  }

  injectUserHtml(target, code);
}


/**
 * 清除页面中的防重复注入标记，使下次注入可生效
 * @param {number} tabId - 标签页 ID
 */
function clearInjectionMark(tabId) {
  // 返回 Promise：调用方必须等它完成后再发起重新注入，避免
  // 清除与注入两个 executeScript 乱序导致旧哨兵挡住新配置。
  return chrome.scripting.executeScript({
    target: { tabId: tabId },
    world: "MAIN",
    func: function () {
      window.__HTML_INJECTOR_DONE__ = false;
    },
  }).catch(function (err) {
    // 特殊页面（chrome:// 等）无法注入，检查已知关键词后静默忽略
    const msg = (err && err.message) || "";
    const ignorable = ["Cannot access", "Cannot inject"];
    for (let i = 0; i < ignorable.length; i++) {
      if (msg.indexOf(ignorable[i]) >= 0) return;
    }
    console.error("[HTML注入器] 清除注入标记失败:", msg);
  });
}

/** 撤销某个页面已注入的内容（域名规则将其排除、或功能被关闭时调用）。 */
function revokeInjection(tabId) {
  return chrome.scripting.executeScript({
    target: { tabId: tabId },
    world: "MAIN",
    func: function () {
      const root = document.getElementById("__html_injector_root__");
      if (root && root.parentNode) root.parentNode.removeChild(root);
      const style = document.getElementById("__html_injector_zindex_boost__");
      if (style && style.parentNode) style.parentNode.removeChild(style);
      if (window.__HTML_INJECTOR_OBSERVER__) {
        try { window.__HTML_INJECTOR_OBSERVER__.disconnect(); } catch (e) {}
        window.__HTML_INJECTOR_OBSERVER__ = null;
      }
      if (window.__HTML_INJECTOR_TIMER__) {
        clearTimeout(window.__HTML_INJECTOR_TIMER__);
        window.__HTML_INJECTOR_TIMER__ = null;
      }
      const boosted = window.__HTML_INJECTOR_BOOSTED__ || [];
      for (let i = 0; i < boosted.length; i++) {
        try { boosted[i].style.removeProperty("z-index"); } catch (e) {}
      }
      window.__HTML_INJECTOR_BOOSTED__ = [];
      window.__HTML_INJECTOR_DONE__ = false;
    },
  }).catch(function (err) {
    const msg = (err && err.message) || "";
    const ignorable = ["Cannot access", "Cannot inject"];
    for (let i = 0; i < ignorable.length; i++) {
      if (msg.indexOf(ignorable[i]) >= 0) return;
    }
    console.error("[HTML注入器] 撤销注入失败:", msg);
  });
}

/**
 * 向指定标签页注入 HTML 代码
 * 使用 chrome.scripting.executeScript 配合 world: "MAIN"
 * 在页面的主世界中执行，创建的 script 标签会正常加载和执行
 * @param {number} tabId - 标签页 ID
 * @param {string} htmlCode - 要注入的 HTML 代码
 * @param {boolean} zindexBoost - 是否启用置顶显示（高 z-index）
 */
function injectHtml(tabId, htmlCode, zindexBoost) {
  chrome.scripting.executeScript({
    target: { tabId: tabId, allFrames: false }, // 仅注入主框架，避免注入第三方 iframe
    world: "MAIN",
    func: mainWorldInject,
    args: [htmlCode, zindexBoost],
  }).catch(function (err) {
    // 特殊页面（chrome:// 等）无法注入，检查已知关键词后静默忽略
    const msg = (err && err.message) || "";
    const ignorable = ["Cannot access", "Cannot inject"];
    for (let i = 0; i < ignorable.length; i++) {
      if (msg.indexOf(ignorable[i]) >= 0) return;
    }
    console.error("[HTML注入器] 注入失败:", msg);
  });
}

/**
 * 初始化配置：从 manifest.json 读取版本号，预加载 storage 到内存缓存
 */
function initConfig() {
  // 从 manifest.json 统一获取版本号
  try {
    const manifest = chrome.runtime.getManifest();
    if (manifest && manifest.version) {
      CURRENT_VERSION = manifest.version;
    }
  } catch (e) {
    console.error("[HTML注入器] 读取 manifest 失败:", e && e.message);
  }

  const KEYS = ["enabled", "htmlCode", "injectTiming", "zindexBoost", "domainRules"];
  pendingTabUpdates = [];
  configReady = new Promise(function (resolve) {
    let attempts = 0;
    let settled = false;
    const watchdogs = new Set();
    function finish() {
      if (settled) return;
      settled = true;
      watchdogs.forEach(function (id) { clearTimeout(id); });
      watchdogs.clear();
      resolve();
    }
    function retry(reason) {
      if (settled) return;
      console.error("[HTML注入器] 初始化读取配置失败:", reason);
      attempts++;
      // 持续重试直到读成功；重试期间 pendingTabUpdates 保持非空，
      // tab 事件继续排队，不会带着空缓存开始注入。
      setTimeout(attempt, Math.min(100 * attempts, 2000));
    }
    function attempt() {
      if (settled) return;
      let watchdog = null;
      try {
        chrome.storage.local.get(KEYS, function (result) {
          if (watchdog !== null) { clearTimeout(watchdog); watchdogs.delete(watchdog); watchdog = null; }
          if (settled) return;
          if (chrome.runtime.lastError) { retry(chrome.runtime.lastError.message); return; }
          cachedConfig.enabled = result.enabled || false;
          cachedConfig.htmlCode = result.htmlCode || "";
          cachedConfig.injectTiming = result.injectTiming || "immediate";
          cachedConfig.zindexBoost = result.zindexBoost !== false;
          // 非字符串是损坏配置：用 null 表示"无效"，isDomainAllowed 会拒绝所有域名。
          // 不能归一化成空串，否则 Restricted injection 会退化成全局注入。
          cachedConfig.domainRules = typeof result.domainRules === "string" ? result.domainRules : null;
          finish();
        });
        // 回调迟迟不触发：当作瞬时故障重试，不让注入永久停用
        if (!settled) {
          watchdog = setTimeout(function () {
            watchdogs.delete(watchdog);
            watchdog = null;
            retry("storage callback timeout");
          }, 5000);
          watchdogs.add(watchdog);
        }
      } catch (e) {
        retry(e && e.message);
      }
    }
    attempt();
  }).then(function () {
    const queued = pendingTabUpdates || [];
    pendingTabUpdates = null; // 之后到达的事件直接处理
    queued.forEach(function (fn) { fn(); });
  });
}

/**
 * 域名匹配：检查页面 URL 的域名是否在规则列表中
 * 支持通配符匹配，如 *.example.com 匹配所有子域
 * @param {string} tabUrl - 标签页 URL
 * @param {string} domainRulesText - 域名规则文本（每行一条规则）
 * @returns {boolean} 规则为空时返回 true（注入所有域名）；否则仅匹配的域名返回 true
 */
function isDomainAllowed(tabUrl, domainRulesText) {
  // 非字符串视为损坏配置，fail closed，绝不退化成"允许所有域名"
  if (typeof domainRulesText !== "string") return false;
  // 规则为空时，注入所有域名
  if (!domainRulesText.trim()) return true;

  // 从 URL 中提取主机名
  // 必须是 let：原实现用 const 声明后在 try 里赋值，会抛
  // TypeError 并被下面的 catch 吞掉，导致「配置了域名规则就一律返回 false」
  let hostname = "";
  try {
    hostname = new URL(tabUrl).hostname;
  } catch (e) {
    console.warn("[HTML注入器] 无法解析 URL 主机名:", tabUrl);
    return false;
  }
  // URL.hostname 已小写且不含端口；统一去掉 FQDN 结尾点便于比较
  hostname = hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) return false;

  // 逐行解析规则，支持通配符
  const rules = domainRulesText.split("\n");
  for (let i = 0; i < rules.length; i++) {
    // 同样是 let：下面要规范化后重新赋值
    let rule = rules[i].trim();
    if (!rule) continue;

    // 规范化为纯主机名：规则允许写成 https://example.com/path 这样的
    // URL 形式（注释早已承诺"移除可能的协议前缀"，但只去掉前缀会留下
    // 路径、端口和大小写差异，而 URL.hostname 不含这些，规则会静默失效）。
    rule = rule.replace(/^https?:\/\//i, "");
    rule = rule.split(/[/?#]/, 1)[0];       // 去掉路径/查询/片段
    rule = rule.replace(/^.*@/, "");        // 去掉 userinfo
    if (!rule.startsWith("[")) {           // IPv6 字面量不处理端口
      rule = rule.replace(/:\d+$/, "");
    }
    rule = rule.toLowerCase().replace(/\.$/, "");
    if (!rule) continue;

    if (rule.indexOf("*.") === 0) {
      // 通配符规则：*.example.com 匹配 sub.example.com 和 example.com
      const baseDomain = rule.slice(2); // 去掉 *.
      if (!baseDomain) continue;       // 只剩 "*." 的畸形规则不匹配任何域名
      if (hostname === baseDomain || hostname.endsWith("." + baseDomain)) {
        return true;
      }
    } else {
      // 精确匹配
      if (hostname === rule) {
        return true;
      }
    }
  }

  return false;
}

/**
 * 监听标签页更新事件
 * 根据用户选择的注入时机，在页面加载的不同阶段注入代码
 */
function handleTabUpdate(tabId, changeInfo, tab) {
  // 只处理 http/https 页面
  if (!tab.url || (!tab.url.startsWith("http://") && !tab.url.startsWith("https://"))) {
    return;
  }

  // 直接使用内存缓存，避免每次事件都读取 storage
  const enabled = cachedConfig.enabled;
  const htmlCode = cachedConfig.htmlCode;
  const timing = cachedConfig.injectTiming;
  const boost = cachedConfig.zindexBoost;
  const domainRules = cachedConfig.domainRules;

  // 未启用或无代码则退出
  if (!enabled || !htmlCode) return;

  // 域名规则过滤：仅匹配的域名才注入
  if (!isDomainAllowed(tab.url, domainRules)) {
    return;
  }

  // 根据注入时机判断是否应该注入
  if (timing === "immediate") {
    if (changeInfo.status === "loading") {
      injectHtml(tabId, htmlCode, boost);
    }
  } else if (timing === "dom_ready") {
    if (changeInfo.status === "complete") {
      injectHtml(tabId, htmlCode, boost);
    }
  } else {
    // 非法 injectTiming 值，记录警告并使用默认值
    console.warn("[HTML注入器] 未知的 injectTiming 值: " + timing + "，使用默认值 immediate");
    cachedConfig.injectTiming = "immediate";
    if (changeInfo.status === "loading") {
      injectHtml(tabId, htmlCode, boost);
    }
  }
}

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
  const run = function () { handleTabUpdate(tabId, changeInfo, tab); };
  if (pendingTabUpdates) pendingTabUpdates.push(run);
  else run();
});

/**
 * 监听开关状态变化
 * 当用户打开开关或修改配置时，同步刷新所有已打开的可注入标签页
 */
chrome.storage.onChanged.addListener(function (changes, areaName) {
  if (areaName !== "local") return;

  // 同步更新内存缓存
  if (changes.enabled !== undefined) {
    cachedConfig.enabled = changes.enabled.newValue || false;
  }
  if (changes.htmlCode !== undefined) {
    cachedConfig.htmlCode = changes.htmlCode.newValue || "";
  }
  if (changes.injectTiming !== undefined) {
    cachedConfig.injectTiming = changes.injectTiming.newValue || "immediate";
  }
  if (changes.zindexBoost !== undefined) {
    cachedConfig.zindexBoost = changes.zindexBoost.newValue !== false;
  }
  if (changes.domainRules !== undefined) {
    // 非字符串同样 fail closed，不能归一化成"允许所有域名"
    cachedConfig.domainRules = typeof changes.domainRules.newValue === "string"
      ? changes.domainRules.newValue : null;
  }

  if (changes.enabled || changes.htmlCode || changes.zindexBoost || changes.domainRules) {
    // 页面上一旦注入过，__HTML_INJECTOR_DONE__ 会挡住后续注入。除改代码外，
    // 重新开启开关或改变置顶/域名规则也需要先清标记，否则改动不生效。
    const needClearMark = !!(changes.htmlCode || (changes.enabled && cachedConfig.enabled) ||
      changes.zindexBoost || changes.domainRules);
    // 关闭总开关时 cachedConfig.enabled 已是 false，needClearMark 为 false，
    // 但页面上的旧注入内容同样必须撤销（revokeInjection 会一并重置哨兵）。
    const turningOff = !!(changes.enabled && !cachedConfig.enabled);
    // 只查询一次所有可注入标签页：清除与重新注入针对同一批 tab 且严格串行，
    // 同时让其它已打开标签页也跟上新配置。
    chrome.tabs.query({}, function (tabs) {
      if (chrome.runtime.lastError) {
        console.error("[HTML注入器] query tabs 失败:", chrome.runtime.lastError.message);
        return;
      }
      (async function () {
        for (const tab of tabs || []) {
          if (!tab.id || !tab.url ||
              !(tab.url.startsWith("http://") || tab.url.startsWith("https://"))) continue;
          // 必须等清除完成再决定注入或撤销，避免两个 executeScript 乱序
          if (needClearMark) await clearInjectionMark(tab.id);
          const eligible = cachedConfig.enabled && cachedConfig.htmlCode &&
            isDomainAllowed(tab.url, cachedConfig.domainRules);
          if (eligible) {
            injectHtml(tab.id, cachedConfig.htmlCode, cachedConfig.zindexBoost);
          } else if (needClearMark || turningOff) {
            // 被新域名规则排除、或开关被关闭：撤掉页面上残留的旧注入内容
            await revokeInjection(tab.id);
          }
        }
      })().catch(function (e) {
        console.error("[HTML注入器] 应用配置变更失败:", e && e.message);
      });
    });
  }
});

// 通知点击事件 - 打开发布页面（校验 URL 合法性）
chrome.notifications.onClicked.addListener(function (notificationId) {
  chrome.storage.local.get(["releaseUrl"], function (result) {
    if (chrome.runtime.lastError) {
      console.error("[HTML注入器] 读取 releaseUrl 失败:", chrome.runtime.lastError.message);
      return;
    }
    if (result.releaseUrl && result.releaseUrl.startsWith("https://github.com/")) {
      chrome.tabs.create({ url: result.releaseUrl });
    }
  });
  chrome.notifications.clear(notificationId);
});

// 扩展安装/启动时初始化配置并检查更新
chrome.runtime.onInstalled.addListener(function () {
  initConfig();
  checkForUpdate();
  // 每 6 小时自动检查更新（MV3 Service Worker 会被挂起，需用 alarms 定时）
  chrome.alarms.create("html-injector-update-check", { periodInMinutes: 360 });
});
chrome.runtime.onStartup.addListener(function () {
  initConfig();
  checkForUpdate();
});

// 定时闹钟触发更新检查
chrome.alarms.onAlarm.addListener(function (alarm) {
  if (alarm.name === "html-injector-update-check") {
    checkForUpdate();
  }
});

// MV3 Service Worker 会被浏览器反复挂起并重新加载，onInstalled / onStartup
// 只在安装与浏览器启动时触发，不会在 worker 被事件唤醒时重放。若不在这里
// 重新读取 storage，cachedConfig 会保持全 false，所有注入静默停止。
initConfig();
