export interface WorkerLease {
  readonly size: number;
  release(): void;
}

// 与工作区手机断点一致；平板横屏和 Android 容器仍采用移动预算。
function mobileDevice() {
  return typeof window !== "undefined" && (window.innerWidth <= 760 || /Android|iPhone|iPad/i.test(navigator.userAgent));
}

// 每个锁只代表一个计算线程，不在窗口间传输会话、文件或授权。无 Web Locks 时仅执行本页限制。
function trySlot(locks: LockManager, index: number): Promise<(() => void) | null> {
  return new Promise((resolve, reject) => {
    void locks
      .request(`elves-compute-${index}`, { ifAvailable: true }, lock => {
        if (!lock) return resolve(null);
        return new Promise<void>(release => resolve(release));
      })
      .catch(reject);
  });
}

export class WorkerBudget {
  private used = 0;
  private highlights = 0;
  readonly limit: number;
  private readonly locks?: LockManager;
  constructor(mobile = mobileDevice(), locks = globalThis.navigator?.locks) {
    this.locks = locks;
    // 各类按需申请，不将分类上限相加；移动设备给交互保留更多 CPU 和内存。
    this.limit = mobile ? 2 : 4;
  }

  get available() {
    return this.limit - this.used;
  }

  get highlightAvailable() {
    return Math.max(0, Math.min(this.available, Math.floor(this.limit / 2) - this.highlights));
  }

  async acquire(requested = 1, highlight = false): Promise<WorkerLease | null> {
    const count = Math.min(requested, this.available, highlight ? this.limit / 2 - this.highlights : this.limit);
    if (count < 1) return null;
    this.used += count;
    if (highlight) this.highlights += count;
    const releases: (() => void)[] = [];
    try {
      if (this.locks) {
        for (let i = 0; i < this.limit && releases.length < count; i++) {
          const release = await trySlot(this.locks, i);
          if (release) releases.push(release);
        }
      }
    } catch {
      for (const release of releases) release();
      this.used -= count;
      if (highlight) this.highlights -= count;
      return null;
    }
    const size = this.locks ? releases.length : count;
    this.used -= count - size;
    if (highlight) this.highlights -= count - size;
    if (!size) return null;
    let active = true;
    return {
      size,
      release: () => {
        if (!active) return;
        active = false;
        this.used -= size;
        if (highlight) this.highlights -= size;
        for (const release of releases) release();
      },
    };
  }
}
