import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const HARNESS_UI_DIR = path.resolve(__dirname, "../../assets/harness/ui");
const HARNESS_STYLE_PATH = path.resolve(__dirname, "../../assets/harness/style.css");
const VIRTUAL_HARNESS_CSS_ID = "virtual:harness-ui-components.css";
const RESOLVED_VIRTUAL_HARNESS_CSS_ID = "\0harness-ui-components.css";

// 用户要求代理管理器直接复用 Harness 公共组件：从 assets/harness/style.css 实时提取标记的公共组件样式块，
// 保持唯一样式真源、避免手工复制两份，同时不将 Harness 会话工作区整页布局样式引入代理管理器。
function extractHarnessSharedCss(source: string): string {
  const blocks: string[] = [];
  const pattern = /\/\*\s*@harness-shared-ui:start\s+([a-z0-9-]+)\s*\*\/([\s\S]*?)\/\*\s*@harness-shared-ui:end\s+\1\s*\*\//g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    blocks.push(match[2].trim());
  }
  const startCount = (source.match(/@harness-shared-ui:start\b/g) ?? []).length;
  const endCount = (source.match(/@harness-shared-ui:end\b/g) ?? []).length;
  if (blocks.length === 0 || blocks.length !== startCount || startCount !== endCount) {
    throw new Error(
      `assets/harness/style.css 的 @harness-shared-ui 共享样式区块标记不完整（start=${startCount}, end=${endCount}, matched=${blocks.length}）。`,
    );
  }
  return `${blocks.join("\n\n")}\n`;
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
      this.addWatchFile(HARNESS_STYLE_PATH);
      const source = fs.readFileSync(HARNESS_STYLE_PATH, "utf8");
      return extractHarnessSharedCss(source);
    },
    configureServer(server) {
      server.watcher.add(HARNESS_STYLE_PATH);
      server.watcher.on("change", (changedFile) => {
        if (path.resolve(changedFile) !== HARNESS_STYLE_PATH) return;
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
