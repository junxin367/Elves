// 侧栏空搜索框自动收起控制器：
// 用户要求：
// 1. 搜索框有关键词（或处于输入法组词中）时一律保留，不自动关闭；
// 2. 搜索框为空且用户离开搜索相关区域时，采用延迟收起（默认 4000ms），避免用户去正文等位置划词复制准备回来粘贴时被立即关掉；
//    主指针拖选期间暂停计时、松手后重新计时，复制（原生 copy 与应用内剪贴板 elves-copy）及外部右键菜单触发时同样刷新延迟；
// 3. 侧栏本身收起/隐藏、移动端抽屉关闭或主导航切离会话页时，空搜索框直接静默收起；退出登录流程无需单独处理；
// 4. 自动收起时不抢焦点、不关闭用户刚打开的弹出菜单；切到外部应用/标签页（window 失焦）不触发自动收起。

export const SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS = 4000;

export function closeSearchIfExternalTarget(
  target: any,
  { isActive, isRelatedTarget, cancel, schedule, clearExternalPointer = null, skipWhenExternalPointerDown = false, clearPointerOnExternal = false }: any,
): any {
  if (!isActive()) return false;
  if (isRelatedTarget(target)) {
    clearExternalPointer?.();
    cancel();
    return false;
  }
  if (skipWhenExternalPointerDown) return false;
  if (clearPointerOnExternal) clearExternalPointer?.();
  schedule();
  return true;
}

function nodeContains(root?: any, target?: any): any {
  if (!root || !target) return false;
  if (root === target) return true;
  if (typeof root.contains === "function") {
    try {
      return root.contains(target);
    } catch {
      return false;
    }
  }
  return false;
}

export function createSidebarSearchAutoClose({
  doc = typeof document !== "undefined" ? document : null,
  win = typeof window !== "undefined" ? window : null,
  searchControl,
  searchInput,
  searchToggle,
  relatedContainers = [],
  isRelatedPopupTarget = null,
  hasRelatedPopupOpen = null,
  isOpen = () => Boolean(searchControl && !searchControl.hidden),
  isEmpty = () => !searchInput?.value,
  onAutoClose,
  delayMs = SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS,
  setTimer = (callback?: any, ms?: any) => setTimeout(callback, ms),
  clearTimer = (id: any) => clearTimeout(id),
}: any = {}): any {
  let timer: any = null;
  let composing: any = false;
  let externalPrimaryPointerDown: any = false;
  let externalPointerId: any = null;
  let disposed: any = false;

  const clearExternalPointer = () => {
    externalPrimaryPointerDown = false;
    externalPointerId = null;
  };

  const isRelatedTarget = (target: any) => {
    if (!target) return false;
    if (nodeContains(searchControl, target) || nodeContains(searchToggle, target)) return true;
    for (const container of relatedContainers) {
      if (nodeContains(container, target)) return true;
    }
    if (typeof isRelatedPopupTarget === "function" && isRelatedPopupTarget(target)) return true;
    return false;
  };

  const canAutoClose = () => {
    if (disposed || !isOpen() || composing || !isEmpty()) return false;
    if (searchControl && searchControl.isConnected === false) return false;
    return true;
  };

  const cancel = () => {
    if (timer != null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const closeNowIfEmpty = () => {
    clearExternalPointer();
    cancel();
    if (!canAutoClose()) return false;
    onAutoClose?.();
    return true;
  };

  const schedule = () => {
    cancel();
    if (!canAutoClose()) return false;
    timer = setTimer(() => {
      timer = null;
      if (externalPrimaryPointerDown || !canAutoClose()) return;
      // 到期前若焦点已回到搜索框/配套控件，或搜索框右键菜单/实例筛选菜单正展开，则取消收起。
      if (isRelatedTarget(doc?.activeElement) || hasRelatedPopupOpen?.()) return;
      onAutoClose?.();
    }, delayMs);
    return true;
  };

  const onPointerDown = (event: any) => {
    if (disposed || !isOpen()) return;
    if (isRelatedTarget(event?.target)) {
      clearExternalPointer();
      cancel();
      return;
    }
    // 忽略多指触控的次指针，避免第二根手指干扰主指针拖拽状态或提前触发收起。
    if (event?.isPrimary === false) return;
    // 主按键（含触摸/笔）按下可能是划词拖选，暂缓倒计时到松手；
    // 这里不提前用 canAutoClose() 拦截主指针记录，确保 IME 组词期间点击外部、松手前已结束组词且为空时也能正常结算。
    const isPrimaryDragCandidate: any = event?.button === 0 || event?.button == null;
    if (isPrimaryDragCandidate) {
      externalPrimaryPointerDown = true;
      externalPointerId = event?.pointerId ?? null;
      cancel();
    } else if (!externalPrimaryPointerDown) {
      // 右键/辅助键可能弹系统菜单且不派发 pointerup，在非主按键拖选期间直接刷新延迟防止卡死。
      schedule();
    }
  };

  const isControllerActive = () => !disposed && isOpen();

  const onPointerFinish = (event: any) => {
    if (!externalPrimaryPointerDown) return;
    if (externalPointerId != null && event?.pointerId != null && event.pointerId !== externalPointerId) return;
    clearExternalPointer();
    closeSearchIfExternalTarget(event?.target, { isActive: isControllerActive, isRelatedTarget, cancel, schedule });
  };

  const onPointerMove = (event: any) => {
    if (!externalPrimaryPointerDown) return;
    if (externalPointerId != null && event?.pointerId != null && event.pointerId !== externalPointerId) return;
    // 鼠标在窗口外松手不会触发 document.pointerup；指针移回窗口且左键已释放时立即兜底结算。
    if (event?.pointerType === "mouse" && typeof event.buttons === "number" && (event.buttons & 1) === 0) {
      clearExternalPointer();
      closeSearchIfExternalTarget(event?.target, { isActive: isControllerActive, isRelatedTarget, cancel, schedule });
    }
  };

  const onWindowBlur = () => {
    // 切去外部窗口/标签页不触发自动收起，但须复位未闭合的拖拽标志防止回到应用后永久卡死。
    clearExternalPointer();
  };

  const onContextMenu = (event: any) => {
    closeSearchIfExternalTarget(event?.target, {
      isActive: isControllerActive,
      isRelatedTarget,
      cancel,
      schedule,
      clearExternalPointer,
      clearPointerOnExternal: true,
    });
  };

  const onFocusIn = (event: any) => {
    closeSearchIfExternalTarget(event?.target, {
      isActive: isControllerActive,
      isRelatedTarget,
      cancel,
      schedule,
      clearExternalPointer,
      skipWhenExternalPointerDown: externalPrimaryPointerDown,
    });
  };

  const onCopy = (event: any) => {
    if (disposed || !isOpen() || !canAutoClose()) return;
    // 迟到的异步剪贴板 elves-copy 到达时，若焦点已回到搜索相关区域或正展开搜索相关菜单，不得误重启倒计时。
    if (isRelatedTarget(event?.target) || isRelatedTarget(doc?.activeElement) || hasRelatedPopupOpen?.()) return;
    // 用户在页面其他位置执行复制（原生 Ctrl+C 或应用内按钮/菜单复制），刷新延迟窗口方便切回搜索框粘贴。
    clearExternalPointer();
    schedule();
  };

  const onCompositionStart = () => {
    composing = true;
    cancel();
  };

  const onCompositionEnd = () => {
    composing = false;
  };

  const onSearchInput = () => {
    cancel();
  };

  const onSearchKeyDown = (event: any) => {
    if (event?.key !== "Escape") cancel();
  };

  const onOpenStateChange = (open: any) => {
    clearExternalPointer();
    if (!open) composing = false;
    cancel();
  };

  doc?.addEventListener?.("pointerdown", onPointerDown, true);
  doc?.addEventListener?.("pointerup", onPointerFinish, true);
  doc?.addEventListener?.("pointercancel", onPointerFinish, true);
  doc?.addEventListener?.("pointermove", onPointerMove, { capture: true, passive: true });
  doc?.addEventListener?.("contextmenu", onContextMenu, true);
  doc?.addEventListener?.("focusin", onFocusIn, true);
  doc?.addEventListener?.("copy", onCopy, true);
  doc?.addEventListener?.("elves-copy", onCopy, true);
  win?.addEventListener?.("blur", onWindowBlur);
  searchInput?.addEventListener?.("compositionstart", onCompositionStart);
  searchInput?.addEventListener?.("compositionend", onCompositionEnd);
  searchInput?.addEventListener?.("input", onSearchInput);
  searchInput?.addEventListener?.("keydown", onSearchKeyDown);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearExternalPointer();
    composing = false;
    cancel();
    doc?.removeEventListener?.("pointerdown", onPointerDown, true);
    doc?.removeEventListener?.("pointerup", onPointerFinish, true);
    doc?.removeEventListener?.("pointercancel", onPointerFinish, true);
    doc?.removeEventListener?.("pointermove", onPointerMove, true);
    doc?.removeEventListener?.("contextmenu", onContextMenu, true);
    doc?.removeEventListener?.("focusin", onFocusIn, true);
    doc?.removeEventListener?.("copy", onCopy, true);
    doc?.removeEventListener?.("elves-copy", onCopy, true);
    win?.removeEventListener?.("blur", onWindowBlur);
    searchInput?.removeEventListener?.("compositionstart", onCompositionStart);
    searchInput?.removeEventListener?.("compositionend", onCompositionEnd);
    searchInput?.removeEventListener?.("input", onSearchInput);
    searchInput?.removeEventListener?.("keydown", onSearchKeyDown);
  };

  return {
    cancel,
    schedule,
    closeNowIfEmpty,
    onOpenStateChange,
    dispose,
    hasPendingTimer: () => timer != null,
  };
}
