export interface StagedLayoutMotionTarget {
  readonly el: HTMLElement;
  readonly capturedTop: number;
  readonly gen: number;
}

let stagedLayoutMotionTarget: StagedLayoutMotionTarget | null = null;
let stagedLayoutMotionTargetGen = 0;
let stagedLayoutMotionClearChannel: MessageChannel | null = null;
let stagedLayoutMotionClearChannelCtor: typeof MessageChannel | null = null;

function readTargetElementViewportTop(el: HTMLElement): number {
  const firstRect = typeof el.getClientRects === "function" ? el.getClientRects()?.[0] : undefined;
  if (firstRect && Number.isFinite(firstRect.top)) {
    return firstRect.top;
  }
  return el.getBoundingClientRect().top;
}

function unrefPort(port: MessagePort | undefined): void {
  const maybeNodePort = port as unknown as { readonly unref?: () => void } | undefined;
  if (typeof maybeNodePort?.unref === "function") {
    maybeNodePort.unref();
  }
}

function unrefStagedClearPortIfIdle(): void {
  if (stagedLayoutMotionTarget !== null || !stagedLayoutMotionClearChannel) return;
  unrefPort(stagedLayoutMotionClearChannel.port1);
  unrefPort(stagedLayoutMotionClearChannel.port2);
}

function scheduleStagedLayoutMotionTargetAutoClear(gen: number): void {
  if (typeof MessageChannel !== "function") return;
  if (!stagedLayoutMotionClearChannel || stagedLayoutMotionClearChannelCtor !== MessageChannel) {
    stagedLayoutMotionClearChannelCtor = MessageChannel;
    stagedLayoutMotionClearChannel = new MessageChannel();
    unrefPort(stagedLayoutMotionClearChannel.port2);
    stagedLayoutMotionClearChannel.port1.onmessage = event => {
      if (stagedLayoutMotionTarget && stagedLayoutMotionTarget.gen === event.data) {
        stagedLayoutMotionTarget = null;
      }
      unrefStagedClearPortIfIdle();
    };
  }
  const port1 = stagedLayoutMotionClearChannel.port1 as unknown as { readonly ref?: () => void };
  if (typeof port1.ref === "function") {
    port1.ref();
  }
  stagedLayoutMotionClearChannel.port2.postMessage(gen);
}

/**
 * UI-050（4.1-3）：登记下一次推栏过渡的被点击目标元素（单槽、零定时器、零毫秒窗口）。
 * 拆为独立零依赖模块以避免 markdown.ts 静态拉入整份 offscreenFreeze.ts 污染首屏 workspace-core 闭包；
 * 通过模块级惰性 MessageChannel 在当前点击事件及 React 微任务提交与布局副作用全部同步执行完毕后的下一宏任务首拍自动清零，
 * 若右侧面板早已展开未触发 0 -> 1 推栏则自动清空无残留。
 */
export function stageNextLayoutMotionTarget(targetEl: HTMLElement | null): void {
  if (!targetEl || !targetEl.isConnected) return;
  const capturedTop = readTargetElementViewportTop(targetEl);
  if (!Number.isFinite(capturedTop)) return;
  stagedLayoutMotionTargetGen += 1;
  const gen = stagedLayoutMotionTargetGen;
  stagedLayoutMotionTarget = { el: targetEl, capturedTop, gen };
  scheduleStagedLayoutMotionTargetAutoClear(gen);
}

/** UI-050（4.1-3 / F5）：只读查看当前已登记的推栏目标，供调用方先核对列表归属再显式消费，避免多面板同帧推栏误吞另一面板目标。 */
export function peekStagedLayoutMotionTarget(): StagedLayoutMotionTarget | null {
  return stagedLayoutMotionTarget;
}

/** UI-050（4.1-3 / F5）：按代次精确清空单槽推栏目标并释放空闲 MessagePort 引用。 */
export function clearStagedLayoutMotionTarget(expectedGen?: number): void {
  if (expectedGen !== undefined && stagedLayoutMotionTarget?.gen !== expectedGen) return;
  stagedLayoutMotionTarget = null;
  unrefStagedClearPortIfIdle();
}
