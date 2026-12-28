import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { defineConfig } from "vite";

const UI_PACKAGE_SRC = path.resolve(import.meta.dirname, "../../packages/elves-ui/src");

export default defineConfig(({ mode }) => {
  const standaloneManager = mode === "manager";
  return {
    base: standaloneManager ? "./" : "/management/",
    build: {
      outDir: standaloneManager ? "dist/manager" : "../../assets/harness/management",
      emptyOutDir: true,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: "vendor-react",
                test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
                priority: 30,
              },
              {
                name: "vendor-baseui",
                test: /[\\/]node_modules[\\/](?:@base-ui|@floating-ui)[\\/]/,
                priority: 20,
              },
            ],
          },
        },
      },
    },
    plugins: [react(), tailwindcss()],
    resolve: {
      dedupe: ["react", "react-dom"],
      alias: [
        { find: "@", replacement: path.resolve(import.meta.dirname, "./src") },
        { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.resolve(UI_PACKAGE_SRC, "styles")}/$1` },
        { find: /^@elves\/ui\/lib\/(.*)$/, replacement: `${path.resolve(UI_PACKAGE_SRC, "lib")}/$1` },
        { find: /^@elves\/ui$/, replacement: path.resolve(UI_PACKAGE_SRC, "index.ts") },
      ],
    },
    server: {
      host: "127.0.0.1",
      port: 1420,
      strictPort: true,
      fs: {
        allow: [path.resolve(import.meta.dirname, "../..")],
      },
    },
  };
});
