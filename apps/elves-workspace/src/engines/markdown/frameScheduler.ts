// 2ms 帧预算 rAF 合并调度器（供流式 Markdown 增量更新与 Shiki 增量补色共用）：
// 1. 高频流式 SSE delta 同 key 合并提交，避免单帧重复渲染；
// 2. 单帧处理耗时超过 frameBudgetMs（默认 2ms）时顺延至下一帧 rAF，守住 60fps；
// 3. 遵循 prefers-reduced-motion: reduce 时同步直出。

export const DEFAULT_FRAME_BUDGET_MS = 2;

export interface FrameBudgetSchedulerOptions {
  readonly frameBudgetMs?: number;
  readonly now?: () => number;
  readonly requestAnimationFrame?: (cb: (time: number) => void) => number;
  readonly cancelAnimationFrame?: (id: number) => void;
  readonly prefersReducedMotion?: () => boolean;
}

interface ScheduledTask {
  readonly key: string | null;
  readonly fn: () => void;
}

function defaultNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function defaultPrefersReducedMotion(): boolean {
  if (typeof globalThis.matchMedia !== "function") return false;
  try {
    return globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export class FrameBudgetScheduler {
  private readonly frameBudgetMs: number;
  private readonly now: () => number;
  private readonly raf: (cb: (time: number) => void) => number;
  private readonly cancelRaf: (id: number) => void;
  private readonly prefersReducedMotion: () => boolean;

  private readonly queue: ScheduledTask[] = [];
  private frameHandle: number | null = null;

  constructor(options: FrameBudgetSchedulerOptions = {}) {
    this.frameBudgetMs = options.frameBudgetMs ?? DEFAULT_FRAME_BUDGET_MS;
    this.now = options.now ?? defaultNow;
    this.raf =
      options.requestAnimationFrame ??
      (typeof globalThis.requestAnimationFrame === "function"
        ? cb => globalThis.requestAnimationFrame(cb)
        : cb => Number(globalThis.setTimeout(() => cb(this.now()), 0)));
    this.cancelRaf =
      options.cancelAnimationFrame ??
      (typeof globalThis.cancelAnimationFrame === "function" ? id => globalThis.cancelAnimationFrame(id) : id => globalThis.clearTimeout(id));
    this.prefersReducedMotion = options.prefersReducedMotion ?? defaultPrefersReducedMotion;
  }

  schedule(fn: () => void, dedupeKey: string | null = null): void {
    if (this.prefersReducedMotion()) {
      fn();
      return;
    }
    if (dedupeKey !== null) {
      const idx = this.queue.findIndex(item => item.key === dedupeKey);
      if (idx >= 0) {
        this.queue[idx] = { key: dedupeKey, fn };
      } else {
        this.queue.push({ key: dedupeKey, fn });
      }
    } else {
      this.queue.push({ key: null, fn });
    }
    this.ensureFrame();
  }

  flushNow(): void {
    if (this.frameHandle !== null) {
      this.cancelRaf(this.frameHandle);
      this.frameHandle = null;
    }
    while (this.queue.length > 0) {
      const task = this.queue.shift();
      task?.fn();
    }
  }

  cancel(): void {
    if (this.frameHandle !== null) {
      this.cancelRaf(this.frameHandle);
      this.frameHandle = null;
    }
    this.queue.length = 0;
  }

  isPending(): boolean {
    return this.frameHandle !== null || this.queue.length > 0;
  }

  getPendingCount(): number {
    return this.queue.length;
  }

  private ensureFrame(): void {
    if (this.frameHandle !== null) return;
    this.frameHandle = this.raf(() => {
      this.frameHandle = null;
      this.drainBudget();
    });
  }

  private drainBudget(): void {
    const start = this.now();
    let executed = 0;
    while (this.queue.length > 0) {
      if (executed > 0 && this.now() - start >= this.frameBudgetMs) {
        break;
      }
      const task = this.queue.shift();
      task?.fn();
      executed++;
    }
    if (this.queue.length > 0) {
      this.ensureFrame();
    }
  }
}
