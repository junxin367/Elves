// 用户要求（2026-12-16 纠偏第 3.3 节第 2 条）：
// 默认不开 @pierre/diffs 的 Worker 池；实测 6,809 行真实 Diff 在主线程同步 Shiki 高亮时首屏 1685.3ms（≥100ms）、
// 滚动均帧 64.69ms，触发第 3.3 节第 2 条预设条件，按规启用库自带的 Worker 池（Vite ?worker&url，同源 worker-src 'self'），
// 不自写任何自定义 Worker。

import { type WorkerPoolManager, getOrCreateWorkerPoolSingleton } from "@pierre/diffs/worker";
import { ELVES_PIERRE_DIFF_THEMES } from "./pierreDiff";

// 生产产物由 vite.config.ts 将官方 @pierre/diffs/worker/worker.js 作为同构入口输出到 /app/pierre-diff-worker.js，
// 与主线程 Markdown 共享同一份 Shiki 语言与主题 chunks（零冗余、零自写 Worker、严格满足 worker-src 'self'）。
const PIERRE_DIFF_WORKER_URL = "/app/pierre-diff-worker.js";

let workerPoolInitFailed = false;

/**
 * 获取 Elves 全局共享的 @pierre/diffs 内置 Worker 池单例：
 * - 浏览器环境加载同源模块 Worker `/app/pierre-diff-worker.js`，完全满足生产 CSP `worker-src 'self'`；
 * - 固定 `preferredHighlighter: "shiki-js"` 与 `ELVES_PIERRE_DIFF_THEMES`，零 WASM、与 Markdown 共享语言与主题 chunks；
 * - 纯 Node 单测或不支持 Worker 的受限环境静默返回 `undefined`，由库自动回退主线程高亮。
 */
export function getElvesPierreWorkerPool(): WorkerPoolManager | undefined {
  if (workerPoolInitFailed) return undefined;
  if (typeof window === "undefined" || typeof Worker !== "function") {
    return undefined;
  }
  try {
    return getOrCreateWorkerPoolSingleton({
      poolOptions: {
        workerFactory: () => new Worker(PIERRE_DIFF_WORKER_URL, { type: "module" }),
        poolSize: 2,
      },
      highlighterOptions: {
        theme: ELVES_PIERRE_DIFF_THEMES,
        preferredHighlighter: "shiki-js",
        lineDiffType: "word-alt",
      },
    });
  } catch {
    workerPoolInitFailed = true;
    return undefined;
  }
}
