/**
 * 视觉对拍页面确定性注入脚本构造器（供 CDP Page.addScriptToEvaluateOnNewDocument 使用）。
 *
 * 作用：
 * 1. 冻结 Date.now() 与无参 new Date() 至统一基准时刻 FROZEN_NOW_MS；
 * 2. 固定 Math.random() 与 crypto.randomUUID() 为确定性伪随机序列；
 * 3. 提供桌面宿主桥（__ELVES_CLIENT__）或代理管理器 Tauri 模拟桥（__TAURI__）；
 * 4. 提供 __PARITY_SETTLE__() 辅助函数，在截图前等待字体、图片与动画全部收敛。
 */

import { DETERMINISTIC_SEED, FROZEN_NOW_MS, buildProxyManagerFixture } from "./fixtures/parity-fixtures.mjs";

export function buildDeterministicInitScript({
  frozenNowMs = FROZEN_NOW_MS,
  seed = DETERMINISTIC_SEED,
  theme = "light",
  injectDesktopClient = false,
  injectManagerTauri = false,
  managerFixture = null,
} = {}) {
  const effectiveTheme = theme === "dark" || theme === "custom-theme-dark" ? "dark" : "light";
  const resolvedManagerFixture = injectManagerTauri ? managerFixture || buildProxyManagerFixture() : null;

  return `(() => {
    const FROZEN_NOW_MS = ${JSON.stringify(frozenNowMs)};
    const OriginalDate = Date;
    function FrozenDate(...args) {
      if (!(this instanceof FrozenDate)) {
        return new OriginalDate(FROZEN_NOW_MS).toString();
      }
      if (args.length === 0) {
        return new OriginalDate(FROZEN_NOW_MS);
      }
      return new OriginalDate(...args);
    }
    FrozenDate.prototype = OriginalDate.prototype;
    Object.setPrototypeOf(FrozenDate, OriginalDate);
    FrozenDate.now = () => FROZEN_NOW_MS;
    FrozenDate.parse = OriginalDate.parse;
    FrozenDate.UTC = OriginalDate.UTC;
    try {
      Object.defineProperty(globalThis, "Date", { value: FrozenDate, writable: true, configurable: true });
    } catch {
      globalThis.Date = FrozenDate;
    }
    if (globalThis.performance) {
      try {
        Object.defineProperty(globalThis.performance, "now", { value: () => 1000, writable: true, configurable: true });
      } catch {
        try {
          globalThis.performance.now = () => 1000;
        } catch {}
      }
    }

    let rngState = ${Number(seed) >>> 0};
    const nextRandom = () => {
      rngState = (rngState + 0x6d2b79f5) >>> 0;
      let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    Math.random = nextRandom;

    let uuidSeq = 0;
    if (globalThis.crypto) {
      try {
        Object.defineProperty(globalThis.crypto, "randomUUID", {
          configurable: true,
          value: () => {
            uuidSeq += 1;
            const hex = uuidSeq.toString(16).padStart(12, "0");
            return "00000000-0000-4000-8000-" + hex;
          },
        });
      } catch {}
    }

    try {
      Object.defineProperty(navigator, "language", { configurable: true, get: () => "zh-CN" });
      Object.defineProperty(navigator, "languages", { configurable: true, get: () => ["zh-CN", "zh"] });
    } catch {}

    try {
      if (navigator.clipboard) {
        navigator.clipboard.writeText = () => Promise.resolve();
        navigator.clipboard.readText = () => Promise.resolve("");
      }
    } catch {}

    ${
      injectDesktopClient
        ? `window.__ELVES_CLIENT__ = {
      open: () => Promise.resolve(),
      openPreview: () => Promise.resolve(),
      openExternal: () => Promise.resolve(),
      addProject: () => Promise.resolve(),
      recoverAuthentication: () => Promise.resolve(),
      getSystemTheme: () => ${JSON.stringify(effectiveTheme)},
      checkUpdate: () => Promise.resolve({ state: "idle", hasUpdate: false }),
    };`
        : ""
    }

    ${
      injectManagerTauri
        ? `(() => {
      const fixture = ${JSON.stringify(resolvedManagerFixture)};
      let currentRevision = fixture.revision || "mgr-rev-1";
      let currentSettings = JSON.parse(JSON.stringify(fixture.settingsResult.settings));
      const invoke = async (cmd, args = {}) => {
        if (cmd === "ensure_proxy_service") {
          return { status: "running", message: "本地代理运行中。" };
        }
        if (cmd !== "manager_command") {
          return { status: "ok", message: "ok" };
        }
        const sub = args?.command || "";
        const payload = args?.payload || {};
        if (sub === "load_settings") {
          return {
            ...fixture.settingsResult,
            revision: currentRevision,
            settings: JSON.parse(JSON.stringify(currentSettings)),
          };
        }
        if (sub === "settings_revision") {
          return { status: "ok", revision: currentRevision, message: "ok" };
        }
        if (sub === "save_settings") {
          if (payload?.args?.settings && typeof payload.args.settings === "object") {
            currentSettings = JSON.parse(JSON.stringify(payload.args.settings));
          }
          currentRevision = currentRevision + "-next";
          return {
            ...fixture.settingsResult,
            revision: currentRevision,
            settings: JSON.parse(JSON.stringify(currentSettings)),
            message: "配置已保存。",
          };
        }
        if (sub === "load_ccs_providers") {
          return JSON.parse(JSON.stringify(fixture.providersResult));
        }
        if (sub === "list_active_relay_models") {
          return JSON.parse(JSON.stringify(fixture.activeRelayModelsResult));
        }
        if (sub === "local_proxy_status") {
          return JSON.parse(JSON.stringify(fixture.proxyStatusResult));
        }
        if (sub === "read_local_proxy_logs") {
          return JSON.parse(JSON.stringify(fixture.proxyLogsResult));
        }
        if (sub === "read_local_proxy_log_detail") {
          const id = String(payload?.args?.id || payload?.args?.logId || "");
          const entry = fixture.logDetailsById[id] || Object.values(fixture.logDetailsById)[0] || null;
          return {
            status: "ok",
            message: "已读取请求详情。",
            path: fixture.proxyLogsResult.path,
            entry: entry ? JSON.parse(JSON.stringify(entry)) : null,
          };
        }
        if (sub === "probe_relay_protocols") {
          return {
            status: "ok",
            message: "探测完成。",
            detectedProtocols: [
              { protocol: "openai_responses", endpoint: "/v1/responses", supported: true, latencyMs: 142 },
              { protocol: "openai_chat_completions", endpoint: "/v1/chat/completions", supported: true, latencyMs: 158 },
              { protocol: "anthropic_messages", endpoint: "/v1/messages", supported: true, latencyMs: 166 },
            ],
            detectedAtMs: FROZEN_NOW_MS,
          };
        }
        return { status: "ok", message: "ok" };
      };
      window.__TAURI__ = { core: { invoke } };
      window.__TAURI_INTERNALS__ = { invoke };
    })();`
        : ""
    }

    window.__PARITY_SETTLE__ = async () => {
      try {
        if (document.fonts && document.fonts.ready) {
          await document.fonts.ready;
        }
      } catch {}
      try {
        const imgs = Array.from(document.querySelectorAll("img"));
        await Promise.all(
          imgs.map(async img => {
            if (!img.getAttribute("src") || img.hidden) return;
            if (!img.complete || img.naturalWidth === 0) {
              await new Promise(resolve => {
                const done = () => resolve();
                img.addEventListener("load", done, { once: true });
                img.addEventListener("error", done, { once: true });
                setTimeout(done, 1500);
              });
            }
            if (typeof img.decode === "function") {
              await img.decode().catch(() => {});
            }
          }),
        );
      } catch {}
      const freezeAnimations = () => {
        try {
          const list = document.getAnimations ? document.getAnimations({ subtree: true }) : [];
          for (const anim of list) {
            try {
              const timing = anim.effect?.getComputedTiming?.();
              if (timing?.iterations === Infinity) {
                anim.pause();
                anim.currentTime = 0;
              } else {
                anim.finish();
              }
            } catch {}
          }
        } catch {}
      };
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await new Promise(resolve => setTimeout(resolve, 60));
      freezeAnimations();
      await new Promise(resolve =>
        requestAnimationFrame(() => {
          freezeAnimations();
          requestAnimationFrame(() => {
            freezeAnimations();
            resolve();
          });
        }),
      );
      return true;
    };
  })();`;
}

export const PARITY_CUSTOM_THEME_PALETTES = Object.freeze({
  // 用户要求提供自定义配色主题对比，验证按钮、会话输入框与控件是否随自定义主题色联动变化：
  // 选用与默认白/黑/Elver 绿高区分度的暖米底 + 紫强调 + 琥珀按钮（浅色）与午夜蓝底 + 紫强调 + 翡翠按钮（深色）。
  "custom-theme-light": Object.freeze({
    background: "#f4efe6",
    foreground: "#241f19",
    accent: "#7c3aed",
    button: "#d97706",
    contrast: 65,
  }),
  "custom-theme-dark": Object.freeze({
    background: "#131a29",
    foreground: "#e5edf8",
    accent: "#c084fc",
    button: "#10b981",
    contrast: 72,
  }),
});

export function buildStorageSeedScript({ theme = "light", customBackgroundDataUrl = "", isManager = false, skipIndexedDb = false } = {}) {
  if (isManager) {
    const mgrTheme = theme === "dark" || theme === "custom-theme-dark" ? "dark" : "light";
    return `(${skipIndexedDb ? "" : "async "}() => {
      localStorage.clear();
      localStorage.setItem("elves-manager-theme", ${JSON.stringify(mgrTheme)});
      return true;
    })()`;
  }
  const isCustomBg = theme === "custom-bg";
  const isCustomThemeLight = theme === "custom-theme-light";
  const isCustomThemeDark = theme === "custom-theme-dark";
  const effectiveTheme = theme === "dark" || isCustomThemeDark ? "dark" : "light";
  const customPalette = isCustomThemeLight
    ? PARITY_CUSTOM_THEME_PALETTES["custom-theme-light"]
    : isCustomThemeDark
      ? PARITY_CUSTOM_THEME_PALETTES["custom-theme-dark"]
      : null;
  const appearanceRecord = {
    themeMode: effectiveTheme,
    theme: effectiveTheme,
    themePreset: "elver",
    ...(customPalette
      ? {
          customPaletteOverrides: {
            elver: {
              [effectiveTheme]: { ...customPalette },
            },
          },
          colors: {
            [effectiveTheme]: { ...customPalette },
          },
        }
      : {}),
    backgroundOpacity: 30,
    backgroundFit: "cover",
    conversationWidth: 950,
    projectThreadLimit: 10,
    liveThreadCacheLimit: 4,
    sessionTypes: {
      codex: true,
      claude: true,
      antigravity: true,
    },
    sessionInstances: {
      "codex:local": true,
      "claude:local": true,
      "antigravity:local": true,
    },
    sessionFilter: "all",
  };
  if (skipIndexedDb) {
    return `(() => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("elves-web-appearance", ${JSON.stringify(JSON.stringify(appearanceRecord))});
    localStorage.setItem("elves-has-remote-background-v1", ${JSON.stringify(isCustomBg ? "1" : "0")});
    return true;
  })()`;
  }
  return `(async () => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("elves-web-appearance", ${JSON.stringify(JSON.stringify(appearanceRecord))});
    localStorage.setItem("elves-has-remote-background-v1", ${JSON.stringify(isCustomBg ? "1" : "0")});
    const bgDataUrl = ${JSON.stringify(isCustomBg ? customBackgroundDataUrl : "")};
    await new Promise((resolve, reject) => {
      const req = indexedDB.open("elves-appearance-v1", 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("images")) {
          req.result.createObjectStore("images");
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("images", "readwrite");
        const store = tx.objectStore("images");
        if (bgDataUrl) {
          store.put({ dataUrl: bgDataUrl, name: "parity-custom-bg.png" }, "remote-session");
        } else {
          store.delete("remote-session");
        }
        tx.oncomplete = () => {
          db.close();
          resolve(true);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error || new Error("IndexedDB seed failed"));
        };
      };
      req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
    });
    return true;
  })()`;
}
