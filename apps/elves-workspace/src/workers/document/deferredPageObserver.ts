// 阶段 3.7（空载热点 #3）：WorkerDocument DeferredPage 共享单一 IntersectionObserver 与每帧 1 页 rAF 节流队列，
// 消除 40 KiB+ Markdown 首开创建 30～90 个观察器及多页同帧并发挂载 24+ 块引发的 59ms 主线程长任务。

interface SharedDeferredPageObserverSlot {
  observer: IntersectionObserver;
  ctor: typeof IntersectionObserver;
  callbacks: WeakMap<Element, () => void>;
  observedCount: number;
}

const sharedDeferredObservers = new Map<string, SharedDeferredPageObserverSlot>();
const pendingDeferredPageQueue: Array<{ cancelled: boolean; readonly start: number; readonly run: () => void }> = [];
let deferredPageDrainRaf: number | null = null;

function flushDeferredPageQueue(): void {
  while (pendingDeferredPageQueue.length > 0) {
    const task = pendingDeferredPageQueue.shift()!;
    if (task.cancelled) continue;
    task.run();
    break;
  }
  if (pendingDeferredPageQueue.length > 0 && deferredPageDrainRaf === null && typeof requestAnimationFrame === "function") {
    deferredPageDrainRaf = requestAnimationFrame(() => {
      deferredPageDrainRaf = null;
      flushDeferredPageQueue();
    });
  }
}

function enqueueDeferredPageLoad(start: number, run: () => void): { cancelled: boolean } {
  const entry = { cancelled: false, start, run };
  if (typeof requestAnimationFrame !== "function") {
    run();
    return entry;
  }
  // 按 start 升序插入，保证视口上方近页优先于远页加载
  let insertAt = pendingDeferredPageQueue.length;
  for (let i = 0; i < pendingDeferredPageQueue.length; i += 1) {
    if (start < pendingDeferredPageQueue[i]!.start) {
      insertAt = i;
      break;
    }
  }
  pendingDeferredPageQueue.splice(insertAt, 0, entry);
  if (deferredPageDrainRaf === null) {
    deferredPageDrainRaf = requestAnimationFrame(() => {
      deferredPageDrainRaf = null;
      flushDeferredPageQueue();
    });
  }
  return entry;
}

export function observeSharedDeferredPageEndpoints(nodes: readonly Element[], margin: string, start: number, onVisible: () => void): () => void {
  const Ctor = typeof IntersectionObserver === "function" ? IntersectionObserver : null;
  if (!Ctor || nodes.length === 0) {
    onVisible();
    return () => {};
  }
  let slot = sharedDeferredObservers.get(margin);
  if (!slot || slot.ctor !== Ctor) {
    slot?.observer.disconnect();
    const callbacks = new WeakMap<Element, () => void>();
    const nextSlot: SharedDeferredPageObserverSlot = {
      ctor: Ctor,
      callbacks,
      observedCount: 0,
      observer: new Ctor(
        entries => {
          for (let i = 0; i < entries.length; i += 1) {
            const entry = entries[i]!;
            if (!entry.isIntersecting) continue;
            const cb = callbacks.get(entry.target);
            if (cb) cb();
          }
        },
        { rootMargin: margin },
      ),
    };
    sharedDeferredObservers.set(margin, nextSlot);
    slot = nextSlot;
  }
  const activeSlot = slot;
  let fired = false;
  let queuedTask: { cancelled: boolean } | null = null;
  const unobserveAll = () => {
    for (const node of nodes) {
      if (activeSlot.callbacks.delete(node)) {
        activeSlot.observer.unobserve(node);
        activeSlot.observedCount = Math.max(0, activeSlot.observedCount - 1);
      }
    }
    if (activeSlot.observedCount === 0 && sharedDeferredObservers.get(margin) === activeSlot) {
      activeSlot.observer.disconnect();
      sharedDeferredObservers.delete(margin);
    }
  };
  const trigger = () => {
    if (fired) return;
    fired = true;
    unobserveAll();
    queuedTask = enqueueDeferredPageLoad(start, onVisible);
  };
  for (const node of nodes) {
    activeSlot.callbacks.set(node, trigger);
    activeSlot.observedCount += 1;
    activeSlot.observer.observe(node);
  }
  return () => {
    fired = true;
    if (queuedTask) queuedTask.cancelled = true;
    unobserveAll();
  };
}
