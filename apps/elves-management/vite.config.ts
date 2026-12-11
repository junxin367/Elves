import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const HARNESS_UI_DIR = path.resolve(__dirname, "../../assets/harness/ui");
const HARNESS_SHARED_UI_STYLE_PATH = path.resolve(
  __dirname,
  "../../assets/harness/styles/shared-ui.css",
);
const VIRTUAL_HARNESS_CSS_ID = "virtual:harness-ui-components.css";
const RESOLVED_VIRTUAL_HARNESS_CSS_ID = "\0harness-ui-components.css";

// 用户要求代理管理器直接复用 Harness 公共组件（ARCH-007 样式分层后彻底废除注释正则切片）：
// 1) assets/harness/styles/shared-ui.css 自身不含外层 @layer（Harness 主站经 @import ... layer(components) 纳入分层）；
// 2) 独立代理管理器侧显式对齐 Tailwind v4 的 `@layer theme, base, components, utilities;` 顺序，
//    并将共享组件样式包裹入 `@layer components`，确保高于 Tailwind base reset、同时位于 `@layer utilities`
//    与管理端未分层业务覆写之前，彻底消除未分层共享组件反压 Tailwind 工具类的问题。
function loadHarnessSharedCss(): string {
  const source = fs.readFileSync(HARNESS_SHARED_UI_STYLE_PATH, "utf8");
  if (!source.trim()) {
    throw new Error("assets/harness/styles/shared-ui.css 为空，无法加载代理管理器共享组件样式。");
  }
  return `@layer theme, base, components, utilities;\n@layer components {\n${source}\n}\n`;
}

function harnessSharedStylesPlugin(): Plugin {
  return {
    name: "elves-harness-shared-styles",
    enforce: "pre",
    resolveId(id) {
      if (id === VIRTUAL_HARNESS_CSS_ID) return RESOLVED_VIRTUAL_HARNESS_CSS_ID;
      return null;
    },
    load(id) {
      if (id !== RESOLVED_VIRTUAL_HARNESS_CSS_ID) return null;
      this.addWatchFile(HARNESS_SHARED_UI_STYLE_PATH);
      return loadHarnessSharedCss();
    },
    configureServer(server) {
      server.watcher.add(HARNESS_SHARED_UI_STYLE_PATH);
      server.watcher.on("change", (changedFile) => {
        if (path.resolve(changedFile) !== HARNESS_SHARED_UI_STYLE_PATH) return;
        const mod = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_HARNESS_CSS_ID);
        if (mod) {
          server.moduleGraph.invalidateModule(mod);
          server.ws.send({ type: "full-reload" });
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const standaloneManager = mode === "manager";
  return {
    base: standaloneManager ? "./" : "/management/",
    build: {
      outDir: standaloneManager ? "dist/manager" : "../../assets/harness/management",
      emptyOutDir: true,
    },
    plugins: [harnessSharedStylesPlugin(), react(), tailwindcss()],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
        "@harness-ui": HARNESS_UI_DIR,
      },
    },
    server: {
      host: "127.0.0.1",
      port: 1420,
      strictPort: true,
      fs: {
        allow: [path.resolve(__dirname, "../..")],
      },
    },
  };
});
