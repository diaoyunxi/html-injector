/**
 * 审查回归用例（Node 内置 test runner）：
 *   node --test tests/regression.test.mjs
 *
 * 用 mock chrome API 模拟 MV3 Service Worker 生命周期与 popup DOM，
 * 不需要真实浏览器。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BACKGROUND = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
const POPUP = fs.readFileSync(path.join(ROOT, "popup.js"), "utf8");

const STORAGE = {
  enabled: true,
  htmlCode: "<div>hi</div>",
  injectTiming: "immediate",
  zindexBoost: true,
  domainRules: "",
};

function bootBackground(storageData = { ...STORAGE }, opts = {}) {
  const calls = [];
  const listeners = { onUpdated: [], onChanged: [], onInstalled: [], onStartup: [], onAlarm: [], onClicked: [] };
  // 模拟页面主世界：清除/撤销脚本会被真实执行，可断言哨兵确实被重置
  const fakeWindow = {
    __HTML_INJECTOR_DONE__: true,
    __HTML_INJECTOR_OBSERVER__: { disconnect() { this.disconnected = true; } },
    __HTML_INJECTOR_TIMER__: null,
    __HTML_INJECTOR_BOOSTED__: [{ style: { removeProperty(k) { this.lastRemoved = k; } } }],
  };
  const nodes = {
    __html_injector_root__: { id: "__html_injector_root__", parentNode: { removeChild(n) { n.removed = true; } } },
    __html_injector_zindex_boost__: { id: "__html_injector_zindex_boost__", parentNode: { removeChild(n) { n.removed = true; } } },
  };
  const fakeDocument = { getElementById: (id) => nodes[id] || null };
  const chrome = {
    runtime: {
      getManifest: () => ({ version: "1.0.5" }),
      lastError: undefined,
      onInstalled: { addListener: (f) => listeners.onInstalled.push(f) },
      onStartup: { addListener: (f) => listeners.onStartup.push(f) },
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) if (k in storageData) out[k] = storageData[k];
          if (opts.noCallback) return;                 // 回调永不返回
          if (opts.getError) { chrome.runtime.lastError = { message: "read failed" }; cb({}); chrome.runtime.lastError = undefined; return; }
          if (opts.asyncGet !== undefined) {           // 真实 Chrome：回调异步到达
            setTimeout(() => cb(out), opts.asyncGet);
            return;
          }
          cb(out);
        },
        set: (obj, cb) => { Object.assign(storageData, obj); if (cb) cb(); },
      },
      onChanged: { addListener: (f) => listeners.onChanged.push(f) },
    },
    tabs: {
      onUpdated: { addListener: (f) => listeners.onUpdated.push(f) },
      query: (_q, cb) => cb(opts.tabs || [{ id: 7, url: "https://example.com/page" }]),
      create: () => {},
    },
    scripting: {
      executeScript: (o) => {
        calls.push(o);
        // 无 args 的清理/撤销函数在模拟主世界里真实执行
        if (o.func && !o.args) {
          try { o.func(); } catch (e) { /* 记录到日志，不断言处检查 */ }
        }
        return Promise.resolve();
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: (f) => listeners.onAlarm.push(f) } },
    notifications: {
      create: () => {}, clear: () => {},
      onClicked: { addListener: (f) => listeners.onClicked.push(f) },
    },
  };
  const ctx = vm.createContext({
    chrome, console, setTimeout, clearTimeout,
    fetch: () => Promise.reject(new Error("network disabled in tests")),
    AbortController, URL, MutationObserver: class {},
    window: fakeWindow, document: fakeDocument,
  });
  vm.runInContext(BACKGROUND, ctx, { filename: "background.js" });
  if (opts.fireInstalled) listeners.onInstalled.forEach((f) => f());
  const flush = async (ms = 20) => new Promise((r) => setTimeout(r, ms));
  return {
    calls, listeners, fakeWindow, nodes, ctx, flush,
    tabUpdate: (tab) => listeners.onUpdated.forEach((f) =>
      f((tab && tab.id) || 7, { status: "loading" },
        tab || { id: 7, url: "https://example.com/page" })),
    changed: (changes) => listeners.onChanged.forEach((f) => f(changes, "local")),
  };
}

// executeScript 不带 args 的那次是 clearInjectionMark / revokeInjection
const cleared = (env) => env.calls.filter((c) => !c.args).length;
const injected = (env) => env.calls.filter((c) => c.args && c.args.length);
const isRevoke = (c) => !c.args && /__html_injector_root__/.test(String(c.func));

const nextTick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

test("worker 被唤醒后仍能读到持久配置（不依赖 onInstalled/onStartup）", async () => {
  const first = bootBackground({ ...STORAGE }, { fireInstalled: true });
  await nextTick();
  first.tabUpdate();
  assert.ok(first.calls.length > 0, "首次启动应注入");

  const restarted = bootBackground({ ...STORAGE }); // 浏览器不会重放安装/启动事件
  await nextTick();
  restarted.tabUpdate();
  assert.ok(restarted.calls.length > 0, "worker 重启后 cachedConfig 必须恢复，不能静默停止注入");
});

test("异步 storage 回调完成前到达的 tab 更新不会被丢弃", async () => {
  const env = bootBackground({ ...STORAGE }, { asyncGet: 40 });
  env.tabUpdate(); // 配置还没读到
  assert.equal(env.calls.length, 0, "排队中不应带着空缓存注入");
  await env.flush(80);
  assert.ok(injected(env).length > 0, "配置就绪后必须重放排队的更新");
});

test("storage 读取失败时保持 pending 并重试，恢复后仍能注入", async () => {
  let reads = 0;
  const env = bootBackground({ ...STORAGE });
  // 用自定义 get 覆盖：前两次报错，第三次成功
  const origGet = env.ctx.chrome.storage.local.get;
  env.ctx.chrome.storage.local.get = function (keys, cb) {
    reads++;
    if (reads < 3) { env.ctx.chrome.runtime.lastError = { message: "transient" }; cb({}); env.ctx.chrome.runtime.lastError = undefined; return; }
    return origGet(keys, cb);
  };
  // 重新触发 initConfig，模拟 worker 重启后的瞬时故障
  vm.runInContext("initConfig()", env.ctx);
  env.tabUpdate();
  await env.flush(400);
  assert.ok(reads >= 3, "应重试读取");
  assert.ok(injected(env).length > 0, "恢复后排队事件必须被处理");
});

test("重新开启开关时清除页面上的防重复注入标记", async () => {
  const env = bootBackground({ ...STORAGE }, { fireInstalled: true });
  await nextTick();
  env.changed({ enabled: { oldValue: false, newValue: true } });
  await env.flush();
  assert.ok(cleared(env) > 0, "__HTML_INJECTOR_DONE__ 必须先被清除");
});

test("清除标记的注入函数会把页面哨兵真的重置为 false", async () => {
  const env = bootBackground({ ...STORAGE }, { fireInstalled: true });
  await nextTick();
  env.fakeWindow.__HTML_INJECTOR_DONE__ = true;
  env.changed({ htmlCode: { oldValue: "<div>old</div>", newValue: "<div>new</div>" } });
  await env.flush();
  const clearCall = env.calls.find((c) => !c.args && !isRevoke(c));
  assert.ok(clearCall, "应请求清除标记");
  assert.equal(env.fakeWindow.__HTML_INJECTOR_DONE__, false,
    "清除函数不能是空操作，必须真的重置哨兵");
});

test("修改 zindexBoost / domainRules 时清除防重复注入标记", async () => {
  for (const [key, change] of [
    ["zindexBoost", { oldValue: false, newValue: true }],
    ["domainRules", { oldValue: "", newValue: "example.com" }],
  ]) {
    const env = bootBackground({ ...STORAGE }, { fireInstalled: true });
    await nextTick();
    env.changed({ [key]: change });
    await env.flush();
    assert.ok(cleared(env) > 0, `${key} 变化后需要能重新注入`);
  }
});

test("非法 domainRules 值不会让域名匹配抛异常，且 fail closed", async () => {
  const env = bootBackground({ ...STORAGE }, { fireInstalled: true });
  await nextTick();
  assert.doesNotThrow(() => env.changed({ domainRules: { newValue: true } }));
  await env.flush();
  assert.equal(vm.runInContext("cachedConfig.domainRules", env.ctx), null);
  assert.equal(vm.runInContext("isDomainAllowed('https://example.com/', null)", env.ctx), false,
    "损坏配置不能退化成允许所有域名");
  assert.ok(env.calls.some(isRevoke), "应撤销已排除页面上的旧注入");
});

test("配置变更时清除与重新注入严格按序执行", async () => {
  const env = bootBackground({ ...STORAGE }, { fireInstalled: true });
  await nextTick();
  env.changed({ htmlCode: { oldValue: "a", newValue: "b" } });
  await env.flush();
  const kinds = env.calls.map((c) => c.args ? "inject" : (isRevoke(c) ? "revoke" : "clear"));
  assert.equal(kinds[0], "clear", "第一次调用必须是清除标记");
  assert.equal(kinds[1], "inject", "清除完成后才能注入");
});

test("关闭总开关时撤销页面上的注入内容", async () => {
  const env = bootBackground({ ...STORAGE }, { fireInstalled: true });
  await nextTick();
  env.changed({ enabled: { oldValue: true, newValue: false } });
  await env.flush();
  assert.ok(env.calls.some(isRevoke), "关闭开关必须撤掉残留的注入内容");
  assert.equal(injected(env).length, 0, "关闭开关后不能再发起注入");
  assert.equal(env.fakeWindow.__HTML_INJECTOR_DONE__, false);
});

test("域名规则排除当前页面时撤销注入内容", async () => {
  const env = bootBackground({ ...STORAGE }, { fireInstalled: true });
  await nextTick();
  env.changed({ domainRules: { oldValue: "", newValue: "other.com" } });
  await env.flush();
  assert.ok(env.calls.some(isRevoke), "被排除的页面必须撤销旧注入");
  assert.equal(injected(env).length, 0);
  assert.equal(env.fakeWindow.__HTML_INJECTOR_DONE__, false);
});

test("配置变更应用到所有已打开的标签页", async () => {
  const env = bootBackground({ ...STORAGE }, {
    fireInstalled: true,
    tabs: [
      { id: 7, url: "https://example.com/page" },
      { id: 8, url: "https://example.org/page" },
    ],
  });
  await nextTick();
  env.changed({ htmlCode: { oldValue: "a", newValue: "b" } });
  await env.flush();
  const ids = injected(env).map((c) => c.target.tabId);
  assert.ok(ids.includes(7) && ids.includes(8), "其它已打开标签页也应刷新");
});

test("关闭 boost 时清除旧的 observer、style 与内联 z-index", async () => {
  const env = bootBackground({ ...STORAGE }, { fireInstalled: true });
  await nextTick();
  env.fakeWindow.__HTML_INJECTOR_OBSERVER__ = { disconnect() { this.disconnected = true; } };
  env.changed({ zindexBoost: { oldValue: true, newValue: false } });
  await env.flush();
  const inj = injected(env)[0];
  assert.ok(inj, "仍应重新注入用户 HTML");
  assert.equal(inj.args[1], false, "boost 参数必须是 false");
  assert.match(BACKGROUND, /cleanupPrevious\(\)/, "重新注入前必须清理旧 boost 效果");
  assert.match(BACKGROUND, /removeProperty\("z-index"\)/);
});

function bootPopup(storageData = { ...STORAGE }, opts = {}) {
  const els = new Map();
  const timers = new Map();
  let timerSeq = 0;
  const el = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id, textContent: "", value: "", checked: false, href: "", files: null,
        classList: { add() {}, remove() {} },
        addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
        handlers: {},
        fire(type, arg) { (this.handlers[type] || []).forEach((f) => f(arg)); },
      });
    }
    return els.get(id);
  };
  ["enabledToggle", "switchLabel", "htmlCode", "saveStatus", "saveBtn", "version",
   "updateNotice", "updateLink", "zindexBoost", "domainRules", "exportBtn",
   "importBtn", "importFile"].forEach(el);
  el("enabledToggle").checked = true;
  const radios = [{ value: "immediate", checked: true, addEventListener(t, f) { this.fn = f; } }];
  const document = {
    getElementById: el,
    getElementsByName: () => radios,
    createElement: () => ({ click() {}, setAttribute() {}, style: {} }),
    body: { appendChild() {}, removeChild() {} },
  };
  const chrome = {
    runtime: { getManifest: () => ({ version: "1.0.5" }), lastError: undefined },
    storage: {
      local: {
        get: (keys, cb) => {
          const out = {};
          for (const k of keys) if (k in storageData) out[k] = storageData[k];
          cb(out);
        },
        set: (obj, cb) => {
          Object.assign(storageData, obj);
          if (opts.asyncSet) setTimeout(cb, opts.asyncSet);
          else cb();
        },
      },
    },
  };
  const ctx = vm.createContext({
    chrome, document, console,
    setTimeout: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    window: { addEventListener() {} },
    fetch: () => Promise.reject(new Error("network disabled in tests")),
    AbortController, URL, Blob: class {}, FileReader: class {}, JSON, Date,
  });
  vm.runInContext(POPUP, ctx, { filename: "popup.js" });
  return {
    el, storageData, timers, ctx,
    debounceCount: () => [...timers.values()].filter((t) => t.ms === 300).length,
    fireTimer: () => {
      const entry = [...timers.entries()].find(([, t]) => t.ms === 300);
      if (entry) { timers.delete(entry[0]); entry[1].fn(); }
    },
    flush: async () => new Promise((r) => setTimeout(r, (opts.asyncSet || 0) + 20)),
  };
}

test("点击手动保存后状态显示「已保存」而非被异步回调覆盖", async () => {
  const { el, flush } = bootPopup();
  el("saveBtn").fire("click");
  assert.equal(el("saveStatus").textContent, "已保存");
  await flush();
  assert.equal(el("saveStatus").textContent, "已保存");
});

test("手动保存取消待执行的防抖保存", async () => {
  const h = bootPopup();
  h.el("htmlCode").fire("input"); // 安排防抖
  assert.equal(h.debounceCount(), 1, "应存在待执行的防抖保存");
  h.el("saveBtn").fire("click");
  assert.equal(h.debounceCount(), 0, "pending 防抖保存必须被取消");
  await h.flush();
  assert.equal(h.el("saveStatus").textContent, "已保存");
});

test("change 监听不会把 Event 对象当状态文案", async () => {
  const h = bootPopup();
  h.el("zindexBoost").fire("change", { type: "change" });
  await h.flush();
  assert.equal(h.el("saveStatus").textContent, "已自动保存");
  assert.ok(!String(h.el("saveStatus").textContent).includes("Event"));
});

test("旧的自动保存回调不能覆盖较新的手动保存状态", async () => {
  const h = bootPopup({}, { asyncSet: 30 });
  h.el("htmlCode").fire("input");
  h.fireTimer();          // 启动一个在途自动保存
  h.el("saveBtn").fire("click"); // 更新的手动保存
  await h.flush();
  assert.equal(h.el("saveStatus").textContent, "已保存");
});

// ---------------- 域名规则按主机名匹配 ----------------

test("域名规则支持带协议/路径的 URL 写法，且大小写、端口不敏感", () => {
  const env = bootBackground();
  const allowed = vm.runInContext("isDomainAllowed", env.ctx);
  const cases = [
    ["https://example.com/page", "https://example.com/"],
    ["https://example.com/page", "http://example.com/path"],
    ["https://sub.example.com/x", "*.Example.com"],
    ["https://sub.example.com/x", "https://*.example.com/"],
    ["https://example.com/p", "example.com:8443"],
    ["https://example.com/p", "https://example.com:8443/path"],
    ["https://example.com/", "EXAMPLE.COM."],
  ];
  for (const [url, rules] of cases) {
    assert.equal(allowed(url, rules), true, `规则 ${rules} 应匹配 ${url}`);
  }
});

test("规范化后的规则仍只放行匹配的主机名", () => {
  const env = bootBackground();
  const allowed = vm.runInContext("isDomainAllowed", env.ctx);
  assert.equal(allowed("https://other.com/", "https://example.com/"), false);
  assert.equal(allowed("https://example.com.evil.com/", "*.example.com/"), false);
  assert.equal(allowed("https://notexample.com/", "*.example.com"), false);
  // 原有语义：*.example.com 同时匹配裸域与任意层级子域
  assert.equal(allowed("https://example.com/", "*.example.com"), true);
  assert.equal(allowed("https://a.b.example.com/", "*.example.com"), true);
  // 精确匹配不能顺带放行子域
  assert.equal(allowed("https://sub.example.com/", "example.com"), false);
  // fail closed 与空规则保持不变
  assert.equal(allowed("https://example.com/", null), false);
  assert.equal(allowed("https://example.com/", ""), true);
  assert.equal(allowed("not a url", "example.com"), false);
});
