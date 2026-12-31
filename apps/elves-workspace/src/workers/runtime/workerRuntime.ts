import { abortError } from "../../../../../assets/harness/channels.js";
import { WorkerBudget, type WorkerLease } from "./workerBudget";

export interface ComputeTarget {
  readonly authEpoch: number;
  readonly scopeKey: string;
  readonly targetId: string;
  readonly revision: string;
}

type Kind = "document" | "image" | "highlight";
type Priority = 0 | 1 | 2 | 3;
interface Job extends ComputeTarget {
  taskId: string;
  type: Kind;
  priority: Priority;
  input: unknown;
  started: number;
  finish: (error?: unknown, result?: unknown) => void;
}

interface Lane {
  worker: Worker;
  lease: WorkerLease;
  idle?: ReturnType<typeof setTimeout>;
}

const idleMs = { document: 60_000, image: 30_000, highlight: 60_000 };

// 每个类别只允许一个在途任务。Pierre 自有队列只参与预算，不转发其内部消息。
export class WorkerRuntime {
  private serial = 0;
  authEpoch = 1;
  private queue: Job[] = [];
  private active = new Map<Kind, Job>();
  private lanes = new Map<Kind, Lane>();
  private scheduled = false;
  private generation = new AbortController();
  private resetPool?: () => void;
  private releaseUnusedPool?: () => void;
  // 仅记聚合值，严禁记录文件名、用户内容或身份字段。
  readonly metrics = { completed: 0, cancelled: 0, failed: 0, elapsedMs: 0, started: 0, reclaimed: 0 };

  readonly budget: WorkerBudget;
  private readonly create: (kind: Kind) => Worker;
  constructor(budget = new WorkerBudget(), create = (kind: Kind) => new Worker(`/app/${kind}-worker.js`, { type: "module" })) {
    this.budget = budget;
    this.create = create;
  }

  get signal() {
    return this.generation.signal;
  }

  registerDiffPool(listener: () => void, releaseIdle: () => void) {
    this.resetPool = listener;
    this.releaseUnusedPool = releaseIdle;
  }

  reserveDiffPool() {
    // 桌面端高亮配额为 2（limit=4）：Diff 池占用 1 槽，保留 1 槽供 highlight-worker 并行处理冷文件 Shiki 语法编译，互不驱逐缓存。
    if (this.budget.highlightAvailable < 1 && !this.active.has("highlight")) this.drop("highlight");
    if (!this.budget.available) this.evictIdle();
    return this.budget.acquire(1, true);
  }

  run<T>(type: Kind, target: ComputeTarget, priority: Priority, input: unknown, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError("计算已取消"));
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => job.finish(abortError("计算已取消"));
      const job: Job = {
        ...target,
        type,
        priority,
        input,
        taskId: String(++this.serial),
        started: performance.now(),
        finish: (error, result) => {
          if (settled) return;
          settled = true;
          clearTimeout(watchdog);
          signal.removeEventListener("abort", cancel);
          if (this.active.get(type) === job) {
            this.active.delete(type);
            const lane = this.lanes.get(type);
            if (error) this.drop(type);
            else if (lane) {
              lane.worker.onmessage = lane.worker.onerror = lane.worker.onmessageerror = null;
              lane.idle = setTimeout(() => this.drop(type), idleMs[type]);
            }
          } else {
            this.queue = this.queue.filter(item => item !== job);
          }
          this.metrics.elapsedMs += performance.now() - job.started;
          if (error) {
            if (error instanceof DOMException && error.name === "AbortError") this.metrics.cancelled++;
            else this.metrics.failed++;
            reject(error);
          } else {
            this.metrics.completed++;
            resolve(result as T);
          }
          this.schedule();
        },
      };
      // 新版本替换同一授权、会话、目标的旧请求；同版本不同页可以并存。
      for (const old of [...this.queue, ...this.active.values()]) {
        if (
          old.type === type &&
          old.authEpoch === target.authEpoch &&
          old.scopeKey === target.scopeKey &&
          old.targetId === target.targetId &&
          old.revision !== target.revision
        )
          old.finish(abortError("文档已更新"));
      }
      signal.addEventListener("abort", cancel, { once: true });
      // 防止脚本加载或浏览器解码无回包时永久占用预算。
      watchdog = setTimeout(() => job.finish(new Error("计算超时")), 30_000);
      this.queue.push(job);
      this.schedule();
    });
  }

  /** 仅移除尚未派发到 Worker 线程的排队任务，避免旧文档迟到分片在卸载后继续执行或反刷 LRU，同时绝不终止活跃线程。 */
  cancelQueued(type: Kind, target: ComputeTarget) {
    for (const job of [...this.queue]) {
      if (job.type === type && job.authEpoch === target.authEpoch && job.scopeKey === target.scopeKey && job.targetId === target.targetId) {
        job.finish(abortError("文档已卸载"));
      }
    }
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.queue.sort((a, b) => a.priority - b.priority);
      for (const job of [...this.queue]) {
        if (this.active.has(job.type) || (job.priority >= 2 && globalThis.document?.hidden)) continue;
        if (!this.lanes.has(job.type) && !this.budget.available) {
          this.evictIdle();
          if (!this.budget.available && this.active.size) continue;
        }
        this.queue.splice(this.queue.indexOf(job), 1);
        this.active.set(job.type, job);
        void this.start(job);
      }
    });
  }

  private async start(job: Job) {
    const { type, taskId, input } = job;
    try {
      let lane = this.lanes.get(type);
      if (!lane) {
        if (!this.budget.available || (type === "highlight" && this.budget.highlightAvailable < 1)) this.releaseUnusedPool?.();
        const lease = await this.budget.acquire(1, type === "highlight");
        if (!lease) throw new Error("计算线程预算不足");
        if (this.active.get(type) !== job) {
          lease.release();
          this.schedule();
          return;
        }
        try {
          lane = { worker: this.create(type), lease };
        } catch (error) {
          lease.release();
          throw error;
        }
        this.lanes.set(type, lane);
        this.metrics.started++;
      }
      clearTimeout(lane.idle);
      const { worker } = lane;
      worker.onerror = worker.onmessageerror = () => job.finish(new Error("计算线程不可用"));
      worker.onmessage = ({ data }) => {
        if (this.active.get(type) !== job || data?.taskId !== taskId) return;
        job.finish(data.error ? new Error("计算失败") : undefined, data.result);
      };
      worker.postMessage({ taskId, input });
    } catch (error) {
      job.finish(error);
    }
  }

  private drop(kind: Kind) {
    const lane = this.lanes.get(kind);
    if (!lane) return;
    clearTimeout(lane.idle);
    lane.worker.terminate();
    lane.lease.release();
    this.lanes.delete(kind);
    this.metrics.reclaimed++;
  }

  evictIdle() {
    for (const kind of this.lanes.keys()) if (!this.active.has(kind)) this.drop(kind);
  }

  visibilityChanged() {
    if (globalThis.document?.hidden) {
      for (const job of [...this.queue, ...this.active.values()]) if (job.priority >= 2) job.finish(abortError("页面已隐藏"));
      this.evictIdle();
    } else this.schedule();
  }

  reset() {
    this.authEpoch++;
    this.generation.abort();
    this.generation = new AbortController();
    for (const job of [...this.queue, ...this.active.values()]) job.finish(abortError("计算上下文已失效"));
    this.evictIdle();
    this.resetPool?.();
  }
}

export const workerRuntime = new WorkerRuntime();
export function installWorkerLifecycle() {
  window.addEventListener("pagehide", event => {
    if (!event.persisted) workerRuntime.reset();
  });
  document.addEventListener("visibilitychange", () => workerRuntime.visibilityChanged());
}
