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
// 直接读取 assets/harness/styles/shared-ui.css 唯一真源（该文件无外层 @layer 包裹，由 Harness 入口经
// @import ... layer(components) 分层引入；管理端直连后与 Tailwind v4 及既有未分层样式保持 100% 级联等价，
// 绝不带入 Harness 工作区布局或冲突的 :root 颜色变量）。
function loadHarnessSharedCss(): string {
  const source = fs.readFileSync(HARNESS_SHARED_UI_STYLE_PATH, "utf8");
  if (!source.trim()) {
    throw new Error("assets/harness/styles/shared-ui.css 为空，无法加载代理管理器共享组件样式。");
  }
  return source;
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
