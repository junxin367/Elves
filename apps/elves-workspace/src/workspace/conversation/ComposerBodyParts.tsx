import { cn } from "@elves/ui";
import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useThemeStore } from "../../stores/themeStore";
import { ScheduledMessagesListBar } from "./ComposerAuxBars";
import { GoalBannerCard } from "./GoalBannerCard";
import {
  ExternalOwnershipBanner,
  NewChatCreationBar,
  type NewChatInstanceOption,
  type NewChatProjectOption,
  PendingReceiptsBanner,
  SideExpiredBanner,
} from "./ComposerBanners";
import { buildAttachmentsFromBrowserFiles } from "./conversationModel";
import type { PromptComposerProps, PromptEditorBridge } from "./promptComposerTypes";
import { consumePromptInputMeta } from "./prosemirrorPromptBridge";

const PROMPT_EDITOR_MIN_HEIGHT_PX = 80;
const PROMPT_EDITOR_MAX_HEIGHT_PX = 180;
const COMPACT_EXPAND_TIMEOUT_MS = 280;
const NEW_CHAT_BAR_EXIT_FALLBACK_MS = 250;

// 按 v0.1.3 基线还原（UIP-0191、UIP-0110）：ProseMirror 直接挂载在 div#prompt 上并运行时维护 ProseMirror / is-empty / goal-only 类名；
// React 侧 className 必须保持静态常量，紧凑态与禁用态改由 data-compact / aria-disabled 属性驱动，防止状态变化时覆写 className 抹除占位文案与排版规则（桌面与手机共用）。
const PROMPT_EDITOR_PM_HOST_CLASS =
  "prompt-editor w-full border-0 bg-transparent py-0 pr-0 pl-[4px] text-[length:var(--font-size,14px)] leading-[1.7] text-fg outline-none select-text whitespace-pre-wrap break-words transition-[height,min-height,max-height] duration-[240ms] ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none data-[compact=true]:h-[max(24px,1.7em)] data-[compact=true]:min-h-[max(24px,1.7em)] data-[compact=true]:max-h-[max(24px,1.7em)] data-[compact=true]:overflow-hidden data-[compact=false]:h-[80px] data-[compact=false]:min-h-[80px] data-[compact=false]:max-h-[var(--prompt-editor-max-height,180px)] data-[compact=false]:overflow-y-hidden aria-disabled:cursor-not-allowed aria-disabled:opacity-45";

interface FrozenNewChatBarSnapshot {
  readonly projects: readonly NewChatProjectOption[];
  readonly selectedProjectId: string | null;
  readonly gitBranch?: string | null;
  readonly instances: readonly NewChatInstanceOption[];
  readonly selectedInstanceId: string;
}

interface NewChatCreationBarExitState {
  readonly isCreating: boolean;
  readonly isCollapsing: boolean;
  readonly setExiting: (next: boolean) => void;
}

/**
 * 新建会话项目/实例条退场状态机：
 * - 初始非新建态零挂载，进入新建态（false -> true）首帧直出无延迟；
 * - 仅在新建发送受理交接至新会话（creating: true -> false 且刚在新建态发起发送、目标会话处于发送/运行态）时播放 220ms 折叠退场；
 * - 用户从新建会话直接点击侧栏切换至其他已有会话时 0ms 同步卸载，杜绝退场残影叠盖目标会话底部消息。
 */
export function useNewChatCreationBarExitState(props: PromptComposerProps): NewChatCreationBarExitState {
  const isCreating = Boolean(props.creating);
  const isSending = Boolean(props.sending);
  const isRunning = props.confirmedRunning === true;
  const reducedMotion = useThemeStore(state => state.reducedMotion);
  const [wasCreating, setWasCreating] = useState(isCreating);
  const [sendingWhileCreating, setSendingWhileCreating] = useState(() => isCreating && isSending);
  const [exiting, setExiting] = useState(false);

  if (wasCreating !== isCreating) {
    setWasCreating(isCreating);
    if (wasCreating && !isCreating) {
      const isSendHandover = (sendingWhileCreating || isSending) && (isRunning || isSending);
      setSendingWhileCreating(false);
      if (isSendHandover && !reducedMotion) {
        setExiting(true);
      } else if (exiting) {
        setExiting(false);
      }
    } else if (isCreating) {
      setSendingWhileCreating(isSending);
      if (exiting) {
        setExiting(false);
      }
    }
  } else if (isCreating && isSending !== sendingWhileCreating) {
    setSendingWhileCreating(isSending);
  }
  if (exiting && reducedMotion) {
    setExiting(false);
  }

  useEffect(() => {
    if (!exiting) return;
    const timer = setTimeout(() => setExiting(false), NEW_CHAT_BAR_EXIT_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [exiting]);

  return {
    isCreating,
    isCollapsing: !isCreating && exiting,
    setExiting,
  };
}

/**
 * 新建会话项目/实例条平滑退场壳层（P1）：
 * 默认脱离底部输入坞纵向布局流悬浮于 .composer 顶边外侧（bottom-full），不顶高 .composer-area、不压缩 .messages 会话内容区高度。
 */
function AnimatedNewChatCreationBar({
  props,
  isDisabled,
  exitState,
}: {
  readonly props: PromptComposerProps;
  readonly isDisabled: boolean;
  readonly exitState: NewChatCreationBarExitState;
}) {
  const { isCreating, isCollapsing, setExiting } = exitState;
  const frozenSnapshotRef = useRef<FrozenNewChatBarSnapshot>({
    projects: props.projects ?? [],
    selectedProjectId: props.selectedProjectId ?? null,
    gitBranch: props.gitBranch,
    instances: props.instances ?? [],
    selectedInstanceId: props.selectedInstanceId ?? "",
  });

  useLayoutEffect(() => {
    if (!isCreating) return;
    frozenSnapshotRef.current = {
      projects: props.projects ?? [],
      selectedProjectId: props.selectedProjectId ?? null,
      gitBranch: props.gitBranch,
      instances: props.instances ?? [],
      selectedInstanceId: props.selectedInstanceId ?? "",
    };
  }, [isCreating, props.gitBranch, props.instances, props.projects, props.selectedInstanceId, props.selectedProjectId]);

  if (!isCreating && !isCollapsing) return null;

  const barSnapshot = isCollapsing ? frozenSnapshotRef.current : null;

  return (
    <div
      data-role="new-chat-creation-collapse"
      data-exiting={isCollapsing ? "true" : undefined}
      inert={isCollapsing || undefined}
      onTransitionEnd={event => {
        if (isCollapsing && event.target === event.currentTarget && event.propertyName === "grid-template-rows") {
          setExiting(false);
        }
      }}
      className={cn("new-chat-project-collapse", isCollapsing ? "is-exiting pointer-events-none" : "pointer-events-auto")}
    >
      <div className={cn("min-h-0", isCollapsing && "overflow-hidden")}>
        <NewChatCreationBar
          projects={barSnapshot ? barSnapshot.projects : (props.projects ?? [])}
          selectedProjectId={barSnapshot ? barSnapshot.selectedProjectId : (props.selectedProjectId ?? null)}
          onProjectChange={isCollapsing ? undefined : props.onProjectChange}
          gitBranch={barSnapshot ? barSnapshot.gitBranch : props.gitBranch}
          instances={barSnapshot ? barSnapshot.instances : (props.instances ?? [])}
          selectedInstanceId={barSnapshot ? barSnapshot.selectedInstanceId : (props.selectedInstanceId ?? "")}
          onInstanceChange={isCollapsing ? undefined : props.onInstanceChange}
          disabled={isCollapsing || isDisabled}
          className="!mb-0"
        />
      </div>
    </div>
  );
}

/** 输入区顶部外围堆叠条：待确认回执、（未由外部 dock 接管时的）定时消息与目标栏、以及悬浮在 .composer 顶部不顶高会话内容区的新建会话栏。 */
export function ComposerTopBanners({ props, isDisabled }: { readonly props: PromptComposerProps; readonly isDisabled: boolean }) {
  const showInlineContext = !props.suppressTopContextBars && ((props.scheduledMessages?.length ?? 0) > 0 || Boolean(props.activeGoal));
  const exitState = useNewChatCreationBarExitState(props);
  const floatNewChatStack = (exitState.isCreating || exitState.isCollapsing) && !showInlineContext && !props.inlineNewChatTop;

  if (floatNewChatStack) {
    return (
      <div data-role="composer-new-top-float" className="composer-new-top-float pointer-events-none absolute inset-x-0 bottom-full flex flex-col">
        <PendingReceiptsBanner
          receipts={props.pendingReceipts ?? []}
          backend={props.backend}
          connected={props.connected}
          onCheckReceipt={props.onCheckPendingReceipt}
          onManualConfirm={props.onManualConfirmPendingReceipt}
          onGiveUpWaiting={props.onGiveUpPendingReceipt}
          className="pointer-events-auto"
        />
        <AnimatedNewChatCreationBar props={props} isDisabled={isDisabled} exitState={exitState} />
      </div>
    );
  }

  return (
    <>
      <PendingReceiptsBanner
        receipts={props.pendingReceipts ?? []}
        backend={props.backend}
        connected={props.connected}
        onCheckReceipt={props.onCheckPendingReceipt}
        onManualConfirm={props.onManualConfirmPendingReceipt}
        onGiveUpWaiting={props.onGiveUpPendingReceipt}
      />

      {showInlineContext ? (
        /* 用户要求（OPT-042 5.6）：手机竖屏主会话叠层态由 workspace-app.css 同步调整为 mx 6px / -mb 6px / pb 5px；需与 ConversationDockStageParts.tsx 同步核对。 */
        <div
          data-role="composer-context"
          className="composer-context mx-[12px] -mb-[1px] flex max-h-[min(32dvh,260px)] flex-col overflow-hidden rounded-t-[14px] rounded-b-none border border-b-0 border-line bg-control max-[760px]:mx-[8px]"
        >
          <ScheduledMessagesListBar
            items={props.scheduledMessages ?? []}
            disabled={isDisabled}
            embedded
            onEditScheduled={props.onEditScheduledMessage}
            onCancelScheduled={props.onCancelScheduledMessage}
          />
          {props.activeGoal ? (
            <div
              role="region"
              aria-label="会话目标"
              className={cn("w-full min-w-0", (props.scheduledMessages?.length ?? 0) > 0 && "shadow-[inset_0_1px_var(--line)]")}
            >
              <GoalBannerCard
                paneId={props.paneId ?? "composer"}
                goal={props.activeGoal}
                backend={props.backend}
                online={props.connected !== false}
                readOnly={props.capabilities.readOnly || isDisabled}
                onPause={props.onPauseGoal}
                onResume={props.onResumeGoal}
                onEdit={props.onEditGoal}
                onCancel={props.onCancelGoal}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <AnimatedNewChatCreationBar props={props} isDisabled={isDisabled} exitState={exitState} />
    </>
  );
}

export interface PromptEditorSizingElement {
  isConnected?: boolean;
  _approvalTransitioning?: boolean;
  scrollHeight: number;
  scrollTop: number;
  offsetHeight?: number;
  value?: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  style: { height: string; overflowY: string };
  contains?: (node: Node | null) => boolean;
  getBoundingClientRect?: () => { readonly height: number };
  addEventListener?: (type: string, listener: (event: TransitionEvent) => void) => void;
  removeEventListener?: (type: string, listener: (event: TransitionEvent) => void) => void;
}

export interface SyncPromptEditorHeightOptions {
  readonly followEnd?: boolean;
  readonly text?: string;
  readonly isFocused?: boolean;
  readonly selectionAtEnd?: boolean;
  readonly onCancelTransition?: () => void;
}

/**
 * 用户要求末尾输入仍保持光标可见；撤销/重做沿用已恢复的滚动位置，不能当作新输入跟随。（LP-0471 按 6072e9be6 恢复）
 * 旧位置：assets/harness/features/composer/composer-editor-bindings.js:102-117。
 */
export function shouldFollowEndForPromptInput(
  event?: { readonly inputType?: string; readonly isHistoryStep?: boolean; readonly syncSource?: string } | null,
): boolean {
  if (event?.syncSource === "silent" || event?.syncSource === "programmatic" || event?.syncSource === "reset") {
    return false;
  }
  if (event?.isHistoryStep === true) return false;
  return !["historyUndo", "historyRedo"].includes(String(event?.inputType ?? ""));
}

function readPromptEditorBounds(
  el: PromptEditorSizingElement,
  getComputedStyleFn?: typeof globalThis.getComputedStyle,
): { readonly minHeight: number; readonly maxHeight: number } {
  const getter = getComputedStyleFn ?? (typeof getComputedStyle === "function" ? getComputedStyle : undefined);
  let minHeight = PROMPT_EDITOR_MIN_HEIGHT_PX;
  let maxHeight = PROMPT_EDITOR_MAX_HEIGHT_PX;
  if (getter && (typeof Element === "undefined" || el instanceof Element || !("nodeType" in el))) {
    const style = getter(el as unknown as Element) as
      | CSSStyleDeclaration
      | { readonly minHeight?: string; readonly maxHeight?: string; getPropertyValue?: (name: string) => string }
      | null;
    if (style) {
      const parsedMin = parseFloat(style.minHeight ?? "");
      if (Number.isFinite(parsedMin) && parsedMin > 0) minHeight = parsedMin;
      const cssVar = typeof style.getPropertyValue === "function" ? parseFloat(style.getPropertyValue("--prompt-editor-max-height")) : Number.NaN;
      if (Number.isFinite(cssVar) && cssVar > 0) {
        maxHeight = cssVar;
      } else {
        const parsedMax = parseFloat(style.maxHeight ?? "");
        if (Number.isFinite(parsedMax) && parsedMax > 0) maxHeight = parsedMax;
      }
    }
  }
  return { minHeight, maxHeight };
}

/**
 * 按 6072e9be6 恢复（LP-0465 / LP-0471 / LP-0506 / LP-0143）：旧位置 assets/harness/features/composer/prompt-editor.js:824-876。
 * - 紧凑态不写死内联高度并归零 scrollTop；
 * - 展开 240ms 过渡期间（_approvalTransitioning）被动重算早退不打断动画，仅用户输入 followEnd 立刻解锁跟手重算；
 * - 用户要求手动滚动不被末尾光标拉回；仅实际输入或切换会话后的一次末尾定位请求跟随，普通刷新、撤销及其他草稿恢复保留阅读位置。（LP-0506 / LP-0143 按 6072e9be6 恢复）
 * - height=auto 的测量可能重置滚动位置，主输入框与历史消息编辑框都须在重算后恢复。（LP-0143 按 6072e9be6 恢复）
 */
export function syncPromptEditorHeight(el: PromptEditorSizingElement | null, compactForDock: boolean, options: SyncPromptEditorHeightOptions = {}): void {
  if (!el || el.isConnected === false) return;
  if (compactForDock) {
    // 紧凑态严禁写死内联 height，交由 CSS `max(24px, 1.7em)` + 240ms 平滑过渡控制，同时归零滚顶避免伪滚动条与裁切第一行
    el._approvalTransitioning = false;
    el.style.height = "";
    el.style.overflowY = "";
    el.scrollTop = 0;
    return;
  }
  if (el._approvalTransitioning) {
    if (!options.followEnd) return;
    el._approvalTransitioning = false;
    options.onCancelTransition?.();
  }

  const prevScrollTop = el.scrollTop;
  const rawValue = typeof options.text === "string" ? options.text : typeof el.value === "string" ? el.value : "";
  const isFocused =
    options.isFocused !== undefined
      ? options.isFocused
      : typeof document !== "undefined" &&
        (document.activeElement === (el as unknown as Element) || (typeof el.contains === "function" && el.contains(document.activeElement)));
  const caretAtEnd =
    options.selectionAtEnd !== undefined
      ? options.selectionAtEnd
      : typeof el.selectionStart === "number" && typeof el.selectionEnd === "number"
        ? el.selectionStart === el.selectionEnd && el.selectionEnd === rawValue.length
        : false;
  const followCaret = Boolean(options.followEnd) && isFocused && caretAtEnd;

  el.style.height = "auto";
  const { minHeight, maxHeight } = readPromptEditorBounds(el);
  const measured = Math.max(minHeight, el.scrollHeight);
  const nextHeight = Math.min(measured, maxHeight);
  el.style.height = `${nextHeight}px`;
  const overflows = measured > maxHeight;
  el.style.overflowY = overflows ? "auto" : "hidden";
  if (!overflows) {
    el.scrollTop = 0;
  } else {
    el.scrollTop = followCaret ? el.scrollHeight : prevScrollTop;
  }
}

export interface CompactExpandTransitionControllerDeps {
  readonly setTimeout?: typeof globalThis.setTimeout;
  readonly clearTimeout?: typeof globalThis.clearTimeout;
  readonly matchMedia?: typeof globalThis.matchMedia;
  readonly getComputedStyle?: typeof globalThis.getComputedStyle;
  readonly getActiveElement?: () => Element | null;
}

/**
 * 按 6072e9be6 恢复（LP-0465）：旧位置 assets/harness/features/composer/composer-approval-focus.js:118-146,165-199。
 * 协调审批/问答弹窗收起后输入区从两行紧凑态向 80px~180px 展开的单段 240ms 过渡（监听 transitionend[height] + 280ms 超时兜底）。
 */
export function createCompactExpandTransitionController(deps: CompactExpandTransitionControllerDeps = {}) {
  const setTimer = deps.setTimeout ?? globalThis.setTimeout;
  const clearTimer = deps.clearTimeout ?? globalThis.clearTimeout;
  const matchMediaFn = deps.matchMedia ?? (typeof matchMedia === "function" ? matchMedia : undefined);
  const getStyleFn = deps.getComputedStyle ?? (typeof getComputedStyle === "function" ? getComputedStyle : undefined);
  const getActiveEl = deps.getActiveElement ?? (() => (typeof document !== "undefined" ? document.activeElement : null));

  let phase: "idle" | "transitioning" = "idle";
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let endHandler: ((event: TransitionEvent) => void) | null = null;
  let activeTarget: PromptEditorSizingElement | null = null;

  const finishCompactExpandTransition = (el: PromptEditorSizingElement | null, { resize = true }: { readonly resize?: boolean } = {}) => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    const target = el ?? activeTarget;
    if (endHandler && target?.removeEventListener) {
      target.removeEventListener("transitionend", endHandler);
    }
    endHandler = null;
    activeTarget = null;
    phase = "idle";
    if (target?._approvalTransitioning) {
      target._approvalTransitioning = false;
      if (resize && target.isConnected !== false) {
        const active = getActiveEl();
        const isFocused = active === (target as unknown as Element) || (typeof target.contains === "function" && active != null && target.contains(active));
        syncPromptEditorHeight(target, false, { followEnd: isFocused, isFocused });
      }
    }
  };

  const startCompactExpandTransition = (el: PromptEditorSizingElement | null) => {
    if (!el) return;
    finishCompactExpandTransition(el, { resize: false });
    const reducedMotion = Boolean(matchMediaFn && matchMediaFn("(prefers-reduced-motion: reduce)")?.matches === true);
    if (reducedMotion || el.isConnected === false) {
      el.style.height = "";
      const active = getActiveEl();
      const isFocused = active === (el as unknown as Element) || (typeof el.contains === "function" && active != null && el.contains(active));
      syncPromptEditorHeight(el, false, { followEnd: isFocused, isFocused });
      return;
    }
    const expandFromHeight = Math.max(24, Math.round(el.getBoundingClientRect?.().height || 24));
    let maxH = PROMPT_EDITOR_MAX_HEIGHT_PX;
    if (getStyleFn) {
      const parsed = parseFloat(getStyleFn(el as unknown as Element).getPropertyValue("--prompt-editor-max-height"));
      if (Number.isFinite(parsed) && parsed > 0) maxH = parsed;
    }
    const expandTargetHeight = Math.round(Math.min(maxH, Math.max(PROMPT_EDITOR_MIN_HEIGHT_PX, el.scrollHeight || PROMPT_EDITOR_MIN_HEIGHT_PX)));
    el.style.height = `${expandFromHeight}px`;
    el.style.overflowY = "hidden";
    phase = "transitioning";
    activeTarget = el;
    el._approvalTransitioning = true;
    void el.offsetHeight;
    el.style.height = `${expandTargetHeight}px`;
    endHandler = event => {
      if (event.target === (el as unknown as EventTarget) && event.propertyName === "height") {
        finishCompactExpandTransition(el, { resize: true });
      }
    };
    el.addEventListener?.("transitionend", endHandler);
    timer = setTimer(() => finishCompactExpandTransition(el, { resize: true }), COMPACT_EXPAND_TIMEOUT_MS);
  };

  return {
    startCompactExpandTransition,
    finishCompactExpandTransition,
    getPhase: () => phase,
    dispose: (el: PromptEditorSizingElement | null) => finishCompactExpandTransition(el, { resize: false }),
  };
}

/**
 * 提示词编辑器核心承载面（C-03，对齐 conversation.css:19,44-49,114-116,205-212,1582-1591）：
 * - `.prompt-editor` 初始 `height: 80px; min-height: 80px; max-height: var(--prompt-editor-max-height, 180px); padding: 0 0 0 4px; line-height: 1.7`；
 * - 接入动态增高与滚底跟随；
 * - `compactForDock` 紧凑态收紧为 `max(24px, 1.7em)` + `240ms cubic-bezier(.22,1,.36,1)` 平滑过渡，多行草稿显示右下角 `.composer-draft-badge` 胶囊（不遮挡 placeholder）；
 * - OPT-042 5.4：手机竖屏主会话滚动收放通过 `.conversation-pane[data-scroll-collapse="enabled"] .composer-input` 消费 `--composer-rows` / `--composer-reveal`（不进 React 状态）。
 */
export function ComposerEditorSurface({
  isMainPane = false,
  createPromptEditor,
  pmHostRef,
  placeholder,
  suppressPlaceholder = false,
  compactForDock,
  text,
  isDisabled,
  lineCount,
  onTextChange,
  onFocusIntent,
  onBlur,
  onCompositionStart,
  onCompositionEnd,
  onCaretPosChange,
  onTextareaKeyDown,
}: {
  readonly isMainPane?: boolean;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly pmHostRef: RefObject<HTMLDivElement | null>;
  readonly placeholder: string;
  /** 用户要求：定时发送并开启「压缩」标签时（非禁用/断连提示态）隐藏占位描述信息，pmHost 仍保留 data-placeholder 供 ProseMirror 在删标签同帧恢复。 */
  readonly suppressPlaceholder?: boolean;
  readonly compactForDock: boolean;
  readonly text: string;
  readonly isDisabled: boolean;
  readonly lineCount: number;
  readonly onTextChange: (nextText: string) => void;
  readonly onFocusIntent?: () => void;
  readonly onBlur?: () => void;
  readonly onCompositionStart?: () => void;
  readonly onCompositionEnd?: () => void;
  readonly onCaretPosChange: (pos: number) => void;
  readonly onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevCompactRef = useRef<boolean>(compactForDock);
  const pendingTextareaInputRef = useRef<{ readonly followEnd: boolean; readonly selectionAtEnd: boolean } | null>(null);
  const expandTransitionRef = useRef<ReturnType<typeof createCompactExpandTransitionController> | null>(null);
  if (!expandTransitionRef.current) {
    expandTransitionRef.current = createCompactExpandTransitionController();
  }

  useLayoutEffect(() => {
    const target = (createPromptEditor ? pmHostRef.current : textareaRef.current) as PromptEditorSizingElement | null;
    const wasCompact = prevCompactRef.current;
    prevCompactRef.current = compactForDock;
    const transitionCtrl = expandTransitionRef.current;
    if (!target) return;

    if (compactForDock) {
      transitionCtrl?.finishCompactExpandTransition(target, { resize: false });
      syncPromptEditorHeight(target, true);
      return;
    }
    if (wasCompact && !compactForDock) {
      transitionCtrl?.startCompactExpandTransition(target);
      return;
    }

    const pmMeta = createPromptEditor ? consumePromptInputMeta(pmHostRef.current) : null;
    const taMeta = !createPromptEditor ? pendingTextareaInputRef.current : null;
    pendingTextareaInputRef.current = null;
    // ProseMirror 已在 onDocChanged 同步输入栈完成同文本首帧测高时跳过二次 height=auto 强制回流
    if (pmMeta && pmMeta.heightSyncedText === text && !target._approvalTransitioning && target.style.height) {
      return;
    }
    const followEnd = pmMeta ? shouldFollowEndForPromptInput(pmMeta) : taMeta ? taMeta.followEnd : false;
    const selectionAtEnd = pmMeta ? pmMeta.caretAtEnd : taMeta ? taMeta.selectionAtEnd : undefined;
    syncPromptEditorHeight(target, false, {
      followEnd,
      text,
      selectionAtEnd,
      onCancelTransition: () => transitionCtrl?.finishCompactExpandTransition(target, { resize: false }),
    });
  }, [compactForDock, createPromptEditor, pmHostRef, text]);

  useEffect(() => {
    return () => {
      const target = (createPromptEditor ? pmHostRef.current : textareaRef.current) as PromptEditorSizingElement | null;
      expandTransitionRef.current?.dispose(target);
    };
  }, [createPromptEditor, pmHostRef]);

  // 用户要求（UI-006）：恢复焦点后 /query 与 @query 无需补空格就能显示；focus 不保证伴随 selectionchange。（LP-0531 按 6072e9be6 恢复）
  useEffect(() => {
    if (createPromptEditor || typeof document === "undefined") return;
    const handleSelectionChange = () => {
      const el = textareaRef.current;
      if (!el || document.activeElement !== el) return;
      onCaretPosChange(el.selectionStart ?? el.value.length);
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => document.removeEventListener("selectionchange", handleSelectionChange);
  }, [createPromptEditor, onCaretPosChange]);

  const showDraftBadge = compactForDock && lineCount > 1 && text.trim().length > 0;
  const visiblePlaceholder = suppressPlaceholder ? "" : placeholder;

  return (
    <div
      className={cn(
        // 用户要求（OPT-042 5.4）：仅在 workspace-app.css `.conversation-pane[data-scroll-collapse="enabled"] .composer-input` 下启用 Grid 折叠与读取 --composer-rows / --composer-reveal，
        // 锁定端（电脑/平板/横屏/侧边）保持常规文档流，严禁按 760px 媒体查询直接折叠，也不写内联 pointer-events。
        "composer-input min-w-0",
      )}
    >
      <div className="composer-input-content relative min-w-0">
        {createPromptEditor ? (
          // 按 v0.1.3 基线还原（UIP-0192）：ProseMirror 宿主显式声明 role="textbox" 与 aria-multiline="true"（桌面与手机共用）。
          <div
            id={isMainPane ? "prompt" : undefined}
            ref={pmHostRef}
            data-role="prosemirror-host"
            data-compact={compactForDock ? "true" : "false"}
            data-placeholder={placeholder}
            role="textbox"
            aria-multiline="true"
            aria-label="消息输入"
            aria-placeholder={visiblePlaceholder}
            aria-disabled={isDisabled ? "true" : "false"}
            onPointerDown={() => onFocusIntent?.()}
            className={PROMPT_EDITOR_PM_HOST_CLASS}
          />
        ) : (
          <textarea
            id={isMainPane ? "prompt" : undefined}
            ref={textareaRef}
            data-role="prompt-textarea"
            aria-label="消息输入"
            aria-disabled={isDisabled ? "true" : "false"}
            value={text}
            disabled={isDisabled}
            placeholder={visiblePlaceholder}
            rows={compactForDock ? 1 : 3}
            onFocus={event => {
              onFocusIntent?.();
              const el = event.currentTarget;
              queueMicrotask(() => {
                if (textareaRef.current !== el) return;
                onCaretPosChange(el.selectionStart ?? el.value.length);
              });
            }}
            onBlur={() => onBlur?.()}
            onCompositionStart={() => onCompositionStart?.()}
            onCompositionEnd={() => onCompositionEnd?.()}
            onSelect={event => onCaretPosChange(event.currentTarget.selectionStart ?? text.length)}
            onChange={event => {
              const nextVal = event.target.value;
              const selStart = event.currentTarget.selectionStart ?? nextVal.length;
              const selEnd = event.currentTarget.selectionEnd ?? selStart;
              const nativeInputType = (event.nativeEvent as InputEvent | undefined)?.inputType;
              pendingTextareaInputRef.current = {
                followEnd: shouldFollowEndForPromptInput({ inputType: nativeInputType }),
                selectionAtEnd: selStart === selEnd && selEnd === nextVal.length,
              };
              onTextChange(nextVal);
              onCaretPosChange(selStart);
            }}
            onKeyDown={onTextareaKeyDown}
            className={cn(
              "prompt-editor block w-full resize-none border-0 bg-transparent py-0 pr-0 pl-[4px] font-sans text-[length:var(--font-size,14px)] leading-[1.7] text-fg outline-none",
              "placeholder:text-muted select-text disabled:cursor-not-allowed disabled:opacity-45",
              "transition-[height,min-height,max-height] duration-[240ms] ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none",
              compactForDock
                ? "h-[max(24px,1.7em)] min-h-[max(24px,1.7em)] max-h-[max(24px,1.7em)] overflow-hidden"
                : "h-[80px] min-h-[80px] max-h-[var(--prompt-editor-max-height,180px)] overflow-y-hidden",
            )}
          />
        )}

        {showDraftBadge ? (
          <span
            aria-hidden="true"
            data-role="compact-draft-hint"
            className="composer-draft-badge visible pointer-events-none absolute right-[4px] bottom-[2px] z-[1] rounded-full border border-line bg-control px-[6px] py-[1px] text-[0.71429rem] leading-[1.4] text-muted select-none"
          >
            {lineCount} 行草稿
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** 隐藏浏览器原生文件选择器，与桌面 __ELVES_LOCAL_INPUTS__ 桥接协同降级。 */
export function ComposerHiddenFileInput({
  fileInputRef,
  existingCount,
  onAddAttachments,
}: {
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
  readonly existingCount: number;
  readonly onAddAttachments?: PromptComposerProps["onAddAttachments"];
}) {
  return (
    <input
      ref={fileInputRef}
      type="file"
      multiple
      hidden
      onChange={event => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        if (files.length === 0 || !onAddAttachments) return;
        const built = buildAttachmentsFromBrowserFiles(files, { existingCount });
        onAddAttachments(built.attachments, built.errors.join("；") || undefined);
      }}
    />
  );
}

/** 渲染侧边过期或外部占用替代横幅（命中时接管输入区）。 */
export function ComposerBlockedFallback({ props }: { readonly props: PromptComposerProps }) {
  if (props.sideExpiredMode) {
    return (
      <div className="composer-anchor relative min-w-0">
        <SideExpiredBanner mode={props.sideExpiredMode} className={props.className} />
      </div>
    );
  }
  if (props.externalWriter) {
    const isMainPane = props.semanticIds !== false;
    const resolvedButtonVariant = props.externalWriterButtonVariant ?? (isMainPane ? "text" : "secondary");
    return (
      <div className="composer-anchor relative min-w-0">
        <ExternalOwnershipBanner
          description={props.externalWriterDescription ?? (isMainPane ? undefined : "另一个应用或终端当前正持有此会话的写入权限。")}
          canRelease={props.canReleaseExternalWriter}
          releaseConfirmDescription={props.externalWriterReleaseConfirmDescription}
          buttonVariant={resolvedButtonVariant}
          semanticIds={isMainPane}
          retrying={props.externalWriterRetrying}
          releasing={props.externalWriterReleasing}
          // 按 6072e9be6 恢复（LP-0198）：旧位置 assets/harness/features/composer/session-send-controller.js:1388-1398；离线时同步禁用重试与关闭其他占用按钮。
          disabled={Boolean(props.disabled) || props.connected === false}
          onRetry={props.onRetryExternalWriter}
          onRelease={props.onReleaseExternalWriter}
          className={props.className}
        />
      </div>
    );
  }
  return null;
}
