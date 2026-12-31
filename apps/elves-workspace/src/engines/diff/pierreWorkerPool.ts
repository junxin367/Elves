// 用户要求（2026-12-16 纠偏第 3.3 节第 2 条）：
// 默认不开 @pierre/diffs 的 Worker 池；实测 6,809 行真实 Diff 在主线程同步 Shiki 高亮时首屏 1685.3ms（≥100ms）、
// 滚动均帧 64.69ms，触发第 3.3 节第 2 条预设条件，按规启用库自带的 Worker 池（Vite ?worker&url，同源 worker-src 'self'），
// 不自写任何自定义 Worker。

import { type WorkerPoolManager, getOrCreateWorkerPoolSingleton, terminateWorkerPoolSingleton } from "@pierre/diffs/worker";
import type { WorkerLease } from "../../workers/runtime/workerBudget";
import { workerRuntime } from "../../workers/runtime/workerRuntime";
import { ELVES_PIERRE_DIFF_THEMES } from "./pierreDiff";

// 生产产物由 vite.config.ts 将官方 @pierre/diffs/worker/worker.js 作为同构入口输出到 /app/pierre-diff-worker.js，
// 与主线程 Markdown 共享同一份 Shiki 语言与主题 chunks（零冗余、零自写 Worker、严格满足 worker-src 'self'）。
const PIERRE_DIFF_WORKER_URL = "/app/pierre-diff-worker.js";

let consumers = 0;
let current: Promise<WorkerPoolManager | undefined> | undefined;
let allocation: WorkerLease | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let prewarmScheduled = false;
let prewarmCancel: (() => void) | undefined;

function cancelScheduledPrewarm() {
  if (!prewarmCancel) {
    prewarmScheduled = false;
    return;
  }
  const cancel = prewarmCancel;
  prewarmCancel = undefined;
  prewarmScheduled = false;
  cancel();
}

function disposePool() {
  cancelScheduledPrewarm();
  clearTimeout(idle);
  current = undefined;
  terminateWorkerPoolSingleton();
  allocation?.release();
  allocation = undefined;
}

workerRuntime.registerDiffPool(disposePool, () => {
  if (!consumers && allocation) disposePool();
});

/**
 * 获取 Elves 全局共享的 @pierre/diffs 内置 Worker 池单例：
 * - 浏览器环境加载同源模块 Worker `/app/pierre-diff-worker.js`，完全满足生产 CSP `worker-src 'self'`；
 * - 固定 `preferredHighlighter: "shiki-js"` 与 `ELVES_PIERRE_DIFF_THEMES`，零 WASM、与 Markdown 共享语言与主题 chunks；
 * - 纯 Node 单测或不支持 Worker 的受限环境静默返回 `undefined`，由库自动回退主线程高亮。
 */
async function createPool(signal: AbortSignal): Promise<WorkerPoolManager | undefined> {
  if (typeof Worker !== "function") return undefined;
  const lease = await workerRuntime.reserveDiffPool();
  if (!lease || signal.aborted) {
    lease?.release();
    return undefined;
  }
  allocation = lease;
  try {
    return getOrCreateWorkerPoolSingleton({
      poolOptions: {
        workerFactory: () => new Worker(PIERRE_DIFF_WORKER_URL, { type: "module" }),
        poolSize: lease.size,
      },
      highlighterOptions: {
        theme: ELVES_PIERRE_DIFF_THEMES,
        preferredHighlighter: "shiki-js",
        lineDiffType: "word-alt",
      },
    });
  } catch {
    lease.release();
    allocation = undefined;
    return undefined;
  }
}

export function acquirePierrePool() {
  cancelScheduledPrewarm();
  clearTimeout(idle);
  consumers++;
  const ready = (current ??= createPool(workerRuntime.signal));
  let active = true;
  return {
    ready,
    release() {
      if (!active) return;
      active = false;
      // 只有最后一个视图卸载才开始 60 秒回收，切文件/主题不得中断其他视图。
      if (--consumers === 0) {
        void ready.then(pool => {
          if (!pool && current === ready) current = undefined;
        });
        if (current === ready) {
          idle = setTimeout(disposePool, 60_000);
        }
      }
    },
  };
}

/**
 * 浏览器空闲时提前温热 @pierre/diffs Worker 池以消除首次打开 Diff 的脚本与 Shiki 冷启动延迟；
 * 就绪后立即归还 lease（使 consumers 回 0），既保留 60 秒空闲温热窗口又允许 highlight 任务随时按预算回收让位。
 */
export function prewarmPierrePoolOnIdle(): void {
  // 低预算/移动端（limit <= 2、highlightCap = 1）不在仅看变更列表时预拉 Diff Worker，避免后台抢占唯一高亮槽位或无谓下载 Shiki chunk。
  if (typeof Worker !== "function" || workerRuntime.signal.aborted || workerRuntime.budget.limit <= 2) return;
  if (consumers > 0 || current || prewarmScheduled) return;
  prewarmScheduled = true;

  const run = () => {
    prewarmScheduled = false;
    prewarmCancel = undefined;
    if (workerRuntime.signal.aborted || consumers > 0 || current) return;
    const lease = acquirePierrePool();
    void lease.ready.finally(() => {
      lease.release();
    });
  };

  const idleGlobal = globalThis as {
    requestIdleCallback?: (callback: () => void, options?: { readonly timeout?: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };
  if (typeof idleGlobal.requestIdleCallback === "function") {
    const handle = idleGlobal.requestIdleCallback(run, { timeout: 600 });
    prewarmCancel = () => {
      if (typeof idleGlobal.cancelIdleCallback === "function") {
        idleGlobal.cancelIdleCallback(handle);
      }
    };
    return;
  }
  const timer = setTimeout(run, 120);
  prewarmCancel = () => clearTimeout(timer);
}

export function getPierrePoolStatus(): { readonly consumers: number; readonly hasPool: boolean; readonly prewarmPending: boolean } {
  return {
    consumers,
    hasPool: Boolean(current),
    prewarmPending: prewarmScheduled,
  };
}
