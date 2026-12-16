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

function bootBackground(storageData = { ...STORAGE }, fireInstalled = false) {
  const calls = [];
  const listeners = { onUpdated: [], onChanged: [], onInstalled: [], onStartup: [], onAlarm: [], onClicked: [] };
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
          cb(out);
        },
        set: (obj, cb) => { Object.assign(storageData, obj); if (cb) cb(); },
      },
      onChanged: { addListener: (f) => listeners.onChanged.push(f) },
    },
    tabs: {
      onUpdated: { addListener: (f) => listeners.onUpdated.push(f) },
      query: (_q, cb) => cb([{ id: 7, url: "https://example.com/page" }]),
      create: () => {},
    },
    scripting: { executeScript: (opts) => { calls.push(opts); return Promise.resolve(); } },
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
  });
  vm.runInContext(BACKGROUND, ctx, { filename: "background.js" });
  if (fireInstalled) listeners.onInstalled.forEach((f) => f());
  return {
    calls, listeners,
    tabUpdate: () => listeners.onUpdated.forEach((f) =>
      f(7, { status: "loading" }, { id: 7, url: "https://example.com/page" })),
    changed: (changes) => listeners.onChanged.forEach((f) => f(changes, "local")),
  };
}

// executeScript 不带 args 的那次是 clearInjectionMark
const cleared = (env) => env.calls.filter((c) => !c.args).length;

test("worker 被唤醒后仍能读到持久配置（不依赖 onInstalled/onStartup）", () => {
  const first = bootBackground({ ...STORAGE }, true);
  first.tabUpdate();
  assert.ok(first.calls.length > 0, "首次启动应注入");

  const restarted = bootBackground({ ...STORAGE }); // 浏览器不会重放安装/启动事件
  restarted.tabUpdate();
  assert.ok(restarted.calls.length > 0, "worker 重启后 cachedConfig 必须恢复，不能静默停止注入");
});

test("重新开启开关时清除页面上的防重复注入标记", () => {
  const env = bootBackground({ ...STORAGE }, true);
  env.changed({ enabled: { oldValue: false, newValue: true } });
  assert.ok(cleared(env) > 0, "__HTML_INJECTOR_DONE__ 必须先被清除");
});

test("修改 zindexBoost / domainRules 时清除防重复注入标记", () => {
  for (const [key, change] of [
    ["zindexBoost", { oldValue: false, newValue: true }],
    ["domainRules", { oldValue: "", newValue: "example.com" }],
  ]) {
    const env = bootBackground({ ...STORAGE }, true);
    env.changed({ [key]: change });
    assert.ok(cleared(env) > 0, `${key} 变化后需要能重新注入`);
  }
});

test("非法 domainRules 值不会让域名匹配抛异常", () => {
  const env = bootBackground({ ...STORAGE }, true);
  assert.doesNotThrow(() => env.changed({ domainRules: { newValue: true } }));
});

function bootPopup(storageData = { ...STORAGE }) {
  const els = new Map();
  const el = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id, textContent: "", value: "", checked: false, href: "", files: null,
        classList: { add() {}, remove() {} },
        addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
        handlers: {},
        fire(type) { (this.handlers[type] || []).forEach((f) => f()); },
      });
    }
    return els.get(id);
  };
  ["enabledToggle", "switchLabel", "htmlCode", "saveStatus", "saveBtn", "version",
   "updateNotice", "updateLink", "zindexBoost", "domainRules", "exportBtn",
   "importBtn", "importFile"].forEach(el);
  el("enabledToggle").checked = true;
  const radios = [{ value: "immediate", checked: true, addEventListener() {} }];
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
        set: (obj, cb) => { Object.assign(storageData, obj); cb(); },
      },
    },
  };
  const ctx = vm.createContext({
    chrome, document, console, setTimeout, clearTimeout,
    window: { addEventListener() {} },
    fetch: () => Promise.reject(new Error("network disabled in tests")),
    AbortController, URL, Blob: class {}, FileReader: class {}, JSON, Date,
  });
  vm.runInContext(POPUP, ctx, { filename: "popup.js" });
  return { el, storageData };
}

test("点击手动保存后状态显示「已保存」而非被异步回调覆盖", () => {
  const { el } = bootPopup();
  el("saveBtn").fire("click");
  assert.equal(el("saveStatus").textContent, "已保存");
});
