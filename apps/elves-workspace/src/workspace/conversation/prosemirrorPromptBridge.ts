import type { ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip } from "./conversationModel";
import type { PromptEditorBridge, PromptEditorDocSnapshot, PromptEditorHandle, PromptEditorMountOptions } from "./PromptComposer";

/**
 * 宿主原生 ProseMirror 提示词模块运行时 ESM 路径：
 * 严禁静态 import `assets/harness/features/composer/prosemirror-prompt.js`，否则 Vite/Rolldown
 * 会将整份 ProseMirror 打包进 conversation chunk（+300 kB），并分裂出第二份 promptSchema / promptViews WeakMap。
 */
export const DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL = "/features/composer/prosemirror-prompt.js";

export interface ProseMirrorExtractedSkill {
  readonly name: string;
  readonly path: string;
  readonly displayName?: string;
  readonly backend?: string;
  readonly unresolved?: boolean;
  readonly _offset?: number;
  readonly _order?: number;
}

export interface ProseMirrorExtractedFileMention {
  readonly path: string;
  readonly isDir?: boolean;
  readonly unresolved?: boolean;
  readonly projectId?: string;
  readonly _offset?: number;
  readonly _order?: number;
}

export interface ProseMirrorExtractedInlineQuote {
  readonly id: string;
  readonly kind?: "message" | "code";
  readonly text: string;
  readonly role?: string;
  readonly sourceMessageId?: string;
  readonly sourceThreadId?: string;
  readonly language?: string;
  readonly _offset?: number;
  readonly _order?: number;
}

export interface ProseMirrorExtractedState {
  readonly text: string;
  readonly skills: readonly ProseMirrorExtractedSkill[];
  readonly fileMentions: readonly ProseMirrorExtractedFileMention[];
  readonly inlineQuotes: readonly ProseMirrorExtractedInlineQuote[];
  readonly hasGoal: boolean;
  readonly scheduledAtMs: number | null;
}

export interface ProseMirrorEditorViewLike {
  readonly state: {
    readonly doc: unknown;
    readonly selection: { readonly from: number; readonly to: number; readonly empty: boolean };
  };
  readonly isDestroyed: boolean;
  readonly focus: () => void;
  readonly destroy: () => void;
}

export interface ProseMirrorPromptController {
  readonly view: ProseMirrorEditorViewLike;
  readonly getDisabled: () => boolean;
  readonly setDisabled: (next: boolean) => void;
  readonly syncEditable: () => void;
  readonly resetState: (doc?: unknown, options?: { silent?: boolean }) => void;
  readonly undo: () => boolean;
  readonly redo: () => boolean;
  readonly closeHistoryGroup: () => void;
  readonly destroy: () => void;
}

export interface ProseMirrorPromptHooks {
  readonly isReadOnly?: () => boolean;
  readonly allowSkills?: () => boolean;
  readonly allowedSkillBackend?: () => string;
  readonly resolveProjectName?: (projectId: string) => string;
  readonly getCurrentProjectId?: () => string;
  readonly onDocChanged?: (info: {
    readonly doc: unknown;
    readonly state: unknown;
    readonly extracted: ProseMirrorExtractedState;
    readonly isHistoryStep: boolean;
    readonly inputType: string;
    readonly composing: boolean;
    readonly syncSource: string;
  }) => void;
  readonly onSelectionChanged?: (info: { readonly state: unknown; readonly composing: boolean }) => void;
  readonly onKeydown?: (view: ProseMirrorEditorViewLike, event: KeyboardEvent) => boolean | undefined;
  readonly resolveEnterAction?: (event: KeyboardEvent) => "send" | "newline" | "ignore" | "none";
  readonly onPaste?: (view: ProseMirrorEditorViewLike, event: ClipboardEvent) => boolean | undefined;
  readonly onDrop?: (view: ProseMirrorEditorViewLike, event: DragEvent) => boolean | undefined;
  readonly onUndoAtEmptyHistory?: () => void;
  readonly onCompositionStart?: () => void;
  readonly onCompositionEnd?: (event: CompositionEvent) => void;
}

export interface ProseMirrorPromptModule {
  readonly mountProseMirrorPrompt: (prompt: HTMLElement, hooks?: ProseMirrorPromptHooks) => ProseMirrorPromptController;
  readonly buildDocFromParts: (
    text?: string,
    skills?: ReadonlyArray<unknown>,
    goalMode?: boolean,
    scheduledAt?: number | null,
    fileMentions?: ReadonlyArray<unknown>,
    inlineQuotes?: ReadonlyArray<unknown>,
  ) => unknown;
  readonly extractStateFromDoc: (doc: unknown) => ProseMirrorExtractedState;
  readonly insertPmSkillAtSlash: (
    prompt: HTMLElement,
    range: { pmFrom?: number; pmTo?: number; queryStart?: number; queryEnd?: number },
    skill: unknown,
  ) => { appendedSpace: boolean; caretPos: number } | null;
  readonly insertPmFileMentionAtCaret: (prompt: HTMLElement, fileMention: unknown) => unknown;
  readonly insertPmInlineQuoteAtCaret: (prompt: HTMLElement, rawQuote: unknown) => unknown;
  readonly removePmInlineQuoteById: (prompt: HTMLElement, quoteId: string) => boolean;
}

export type ProseMirrorPromptModuleLoader = () => Promise<ProseMirrorPromptModule>;

export interface ProseMirrorPromptBridgeOptions {
  /** 可选直接注入宿主已加载的 prosemirror-prompt 模块，零异步延迟挂载且共享单一 promptSchema/promptViews */
  readonly promptModule?: ProseMirrorPromptModule;
  /** 可选自定义模块异步加载器（缺省经外部 ESM 动态加载 DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL） */
  readonly loadPromptModule?: ProseMirrorPromptModuleLoader;
  /** 外部 ESM 运行时路径，默认 "/features/composer/prosemirror-prompt.js" */
  readonly moduleUrl?: string;
  /** 动态读取发送快捷键偏好（默认按 mountOptions.sendShortcut 或 "ctrl_enter"） */
  readonly getSendShortcut?: () => "enter" | "ctrl_enter";
  /** 可选项目名解析器，供同名文件芯片显示父目录/项目名消歧 */
  readonly resolveProjectName?: (projectId: string) => string;
  /** 可选当前项目 ID 解析器 */
  readonly getCurrentProjectId?: () => string;
  /** 可选透传键盘/选区/输入法/粘贴/拖放/空撤销钩子 */
  readonly onKeydown?: ProseMirrorPromptHooks["onKeydown"];
  readonly onSelectionChanged?: ProseMirrorPromptHooks["onSelectionChanged"];
  readonly onCompositionStart?: ProseMirrorPromptHooks["onCompositionStart"];
  readonly onCompositionEnd?: ProseMirrorPromptHooks["onCompositionEnd"];
  readonly onPaste?: ProseMirrorPromptHooks["onPaste"];
  readonly onDrop?: ProseMirrorPromptHooks["onDrop"];
  readonly onUndoAtEmptyHistory?: ProseMirrorPromptHooks["onUndoAtEmptyHistory"];
  /** 异步按需加载外部模块失败时的可选回调 */
  readonly onLoadError?: (error: unknown) => void;
}

const pendingModuleLoads = new Map<string, Promise<ProseMirrorPromptModule>>();
const resolvedModuleCache = new Map<string, ProseMirrorPromptModule>();

function isProseMirrorPromptModule(candidate: unknown): candidate is ProseMirrorPromptModule {
  if (!candidate || typeof candidate !== "object") return false;
  const mod = candidate as Partial<ProseMirrorPromptModule>;
  return typeof mod.mountProseMirrorPrompt === "function" && typeof mod.buildDocFromParts === "function" && typeof mod.extractStateFromDoc === "function";
}

/**
 * 运行时动态加载宿主原生外部 ESM `/features/composer/prosemirror-prompt.js`：
 * 复用浏览器模块表中的同一份实例（单一 promptSchema 与 promptViews WeakMap），零静态打包。
 */
export function loadProseMirrorPromptModule(moduleUrl: string = DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL): Promise<ProseMirrorPromptModule> {
  const runtimeSpecifier = String(moduleUrl || DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL);
  const cached = resolvedModuleCache.get(runtimeSpecifier);
  if (cached) {
    return Promise.resolve(cached);
  }
  const inFlight = pendingModuleLoads.get(runtimeSpecifier);
  if (inFlight) {
    return inFlight;
  }
  const loadPromise = (import(/* @vite-ignore */ runtimeSpecifier) as Promise<unknown>)
    .then(loaded => {
      if (!isProseMirrorPromptModule(loaded)) {
        throw new Error(`ProseMirror 提示词模块缺少必要导出：${runtimeSpecifier}`);
      }
      resolvedModuleCache.set(runtimeSpecifier, loaded);
      pendingModuleLoads.delete(runtimeSpecifier);
      return loaded;
    })
    .catch(error => {
      pendingModuleLoads.delete(runtimeSpecifier);
      throw error;
    });
  pendingModuleLoads.set(runtimeSpecifier, loadPromise);
  return loadPromise;
}

function normalizeBackendTag(value: unknown): ConversationBackend | "" {
  return value === "codex" || value === "claude" || value === "antigravity" ? value : "";
}

function normalizeExtractedSnapshot(extracted: ProseMirrorExtractedState): PromptEditorDocSnapshot {
  const skills: SkillChip[] = (Array.isArray(extracted.skills) ? extracted.skills : []).map(item => ({
    name: String(item.name || ""),
    path: String(item.path || ""),
    ...(item.displayName ? { displayName: String(item.displayName) } : {}),
    ...(normalizeBackendTag(item.backend) ? { backend: normalizeBackendTag(item.backend) } : {}),
    ...(item.unresolved === true || !item.path ? { unresolved: true } : {}),
    ...(Number.isFinite(item._offset) ? { _offset: item._offset } : {}),
    ...(Number.isFinite(item._order) ? { _order: item._order } : {}),
  }));

  const fileMentions: FileMentionChip[] = (Array.isArray(extracted.fileMentions) ? extracted.fileMentions : []).map(item => ({
    path: String(item.path || ""),
    ...(item.isDir === true ? { isDir: true } : {}),
    ...(item.unresolved === true ? { unresolved: true } : {}),
    ...(item.projectId ? { projectId: String(item.projectId) } : {}),
    ...(Number.isFinite(item._offset) ? { _offset: item._offset } : {}),
    ...(Number.isFinite(item._order) ? { _order: item._order } : {}),
  }));

  const inlineQuotes: InlineQuoteChip[] = (Array.isArray(extracted.inlineQuotes) ? extracted.inlineQuotes : []).map(item => ({
    id: String(item.id || ""),
    kind: item.kind === "code" ? "code" : "message",
    text: String(item.text || ""),
    ...(item.role ? { role: String(item.role) } : {}),
    ...(item.sourceMessageId ? { sourceMessageId: String(item.sourceMessageId) } : {}),
    ...(item.sourceThreadId ? { sourceThreadId: String(item.sourceThreadId) } : {}),
    ...(item.language ? { language: String(item.language) } : {}),
    ...(Number.isFinite(item._offset) ? { _offset: item._offset } : {}),
    ...(Number.isFinite(item._order) ? { _order: item._order } : {}),
  }));

  return {
    text: String(extracted.text ?? ""),
    skills,
    fileMentions,
    inlineQuotes,
    hasGoal: extracted.hasGoal === true,
    scheduledAtMs:
      typeof extracted.scheduledAtMs === "number" && Number.isFinite(extracted.scheduledAtMs) && extracted.scheduledAtMs > 0 ? extracted.scheduledAtMs : null,
  };
}

function buildProseMirrorDoc(snapshot: PromptEditorDocSnapshot, promptModule?: Pick<ProseMirrorPromptModule, "buildDocFromParts">): unknown {
  const mod = promptModule ?? resolvedModuleCache.get(DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL);
  if (!mod || typeof mod.buildDocFromParts !== "function") {
    throw new Error("buildProseMirrorDoc 需要传入已加载的 prosemirror-prompt 模块或先完成 loadProseMirrorPromptModule()");
  }
  return mod.buildDocFromParts(snapshot.text, snapshot.skills, snapshot.hasGoal, snapshot.scheduledAtMs, snapshot.fileMentions, snapshot.inlineQuotes);
}

function resolveEnterBehavior(event: KeyboardEvent, shortcut: "enter" | "ctrl_enter"): "send" | "newline" | "ignore" {
  if (event.key !== "Enter") return "ignore";
  if (shortcut === "enter") {
    if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      return "send";
    }
    return "newline";
  }
  if ((event.ctrlKey || event.metaKey) && !event.altKey) {
    return "send";
  }
  return "newline";
}

function resolveBridgeOptions(
  first?: ProseMirrorPromptModule | ProseMirrorPromptModuleLoader | ProseMirrorPromptBridgeOptions,
  extraOptions?: Omit<ProseMirrorPromptBridgeOptions, "promptModule" | "loadPromptModule">,
): ProseMirrorPromptBridgeOptions {
  if (typeof first === "function") {
    return { ...(extraOptions ?? {}), loadPromptModule: first };
  }
  if (isProseMirrorPromptModule(first)) {
    return { ...(extraOptions ?? {}), promptModule: first };
  }
  return first ?? {};
}

/** 从 ProseMirror state 估算纯文本光标偏移量，供 `/` 与 `@` 实时补全查询与 textarea 保持一致行为。 */
function computePlainCaretOffsetFromPmState(state: unknown, fallbackLength: number): { readonly caretOffset: number; readonly empty: boolean } {
  const pmState = state as {
    readonly doc?: {
      readonly content?: { readonly size?: number };
      readonly textBetween?: (from: number, to: number, blockSeparator?: string, leafText?: string) => string;
    };
    readonly selection?: { readonly from?: number; readonly to?: number; readonly empty?: boolean };
  } | null;
  const from = pmState?.selection?.from;
  const to = pmState?.selection?.to;
  const empty = pmState?.selection?.empty !== false && from === to;
  if (typeof from === "number" && pmState?.doc && typeof pmState.doc.textBetween === "function") {
    const docSize = typeof pmState.doc.content?.size === "number" ? pmState.doc.content.size : from;
    const clampedFrom = Math.max(0, Math.min(from, docSize));
    try {
      // 原子芯片在 extractStateFromDoc 中不计入普通文本长度（通过 _offset 锚定），leafText 传空串保持纯文本偏移严格一致
      const before = pmState.doc.textBetween(0, clampedFrom, "\n", "");
      return { caretOffset: before.length, empty };
    } catch {
      return { caretOffset: fallbackLength, empty };
    }
  }
  return { caretOffset: fallbackLength, empty };
}

function mountLoadedProseMirrorController(
  pmModule: ProseMirrorPromptModule,
  mountOptions: PromptEditorMountOptions,
  bridgeOptions: ProseMirrorPromptBridgeOptions,
  onSnapshotUpdated: (snapshot: PromptEditorDocSnapshot) => void,
): ProseMirrorPromptController {
  return pmModule.mountProseMirrorPrompt(mountOptions.element, {
    isReadOnly: () => mountOptions.readOnly,
    allowSkills: () => mountOptions.allowSkills,
    allowedSkillBackend: () => mountOptions.allowedSkillBackend,
    resolveProjectName: projectId => mountOptions.resolveProjectName?.(projectId) ?? bridgeOptions.resolveProjectName?.(projectId) ?? "",
    getCurrentProjectId: () => mountOptions.getCurrentProjectId?.() ?? bridgeOptions.getCurrentProjectId?.() ?? "",
    onKeydown: (view, event) => {
      if (mountOptions.onKeydown?.(event) === true) return true;
      return bridgeOptions.onKeydown?.(view, event);
    },
    onSelectionChanged: info => {
      const caret = computePlainCaretOffsetFromPmState(info.state, 0);
      mountOptions.onSelectionChanged?.({ caretOffset: caret.caretOffset, empty: caret.empty, composing: info.composing });
      bridgeOptions.onSelectionChanged?.(info);
    },
    onCompositionStart: () => {
      mountOptions.onCompositionStart?.();
      bridgeOptions.onCompositionStart?.();
    },
    onCompositionEnd: event => {
      mountOptions.onCompositionEnd?.(event);
      bridgeOptions.onCompositionEnd?.(event);
    },
    onPaste: bridgeOptions.onPaste,
    onDrop: bridgeOptions.onDrop,
    onUndoAtEmptyHistory: () => {
      mountOptions.onUndoAtEmptyHistory?.();
      bridgeOptions.onUndoAtEmptyHistory?.();
    },
    onDocChanged: ({ state, extracted, composing }) => {
      const snapshot = normalizeExtractedSnapshot(extracted);
      onSnapshotUpdated(snapshot);
      mountOptions.onDocChanged(snapshot);
      const caret = computePlainCaretOffsetFromPmState(state, snapshot.text.length);
      mountOptions.onSelectionChanged?.({ caretOffset: caret.caretOffset, empty: caret.empty, composing });
    },
    resolveEnterAction: event => {
      const shortcut = bridgeOptions.getSendShortcut?.() ?? mountOptions.getSendShortcut?.() ?? mountOptions.sendShortcut ?? "ctrl_enter";
      const action = resolveEnterBehavior(event, shortcut);
      if (action === "send") {
        mountOptions.onSubmit?.();
      }
      return action;
    },
  });
}

/**
 * 封装宿主原生 `/features/composer/prosemirror-prompt.js` 内核，
 * 为 React `PromptComposer` 提供 100% 对齐 `PromptEditorBridge` 契约的 ProseMirror 编辑器工厂：
 * - 支持直接注入宿主已加载的模块对象（同步零延迟挂载）；
 * - 支持缺省按需动态加载外部 ESM `/features/composer/prosemirror-prompt.js`（零静态打包、共享单一 promptSchema 与 promptViews）；
 * - 异步加载期间自动缓冲文档同步/禁用/聚焦/芯片插入指令，并在卸载/销毁后取消挂载杜绝竞态。
 */
export function createProseMirrorPromptBridge(
  moduleOrLoaderOrOptions?: ProseMirrorPromptModule | ProseMirrorPromptModuleLoader | ProseMirrorPromptBridgeOptions,
  extraOptions?: Omit<ProseMirrorPromptBridgeOptions, "promptModule" | "loadPromptModule">,
): PromptEditorBridge {
  const bridgeOptions = resolveBridgeOptions(moduleOrLoaderOrOptions, extraOptions);
  const moduleUrl = bridgeOptions.moduleUrl ?? DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL;

  const createPromptEditor = (mountOptions: PromptEditorMountOptions): PromptEditorHandle => {
    const { element } = mountOptions;
    element.dataset.placeholder = mountOptions.placeholder;

    let destroyed = false;
    let activeModule: ProseMirrorPromptModule | null = null;
    let activeController: ProseMirrorPromptController | null = null;

    let latestSnapshot: PromptEditorDocSnapshot = mountOptions.initialSnapshot;
    let latestDocSilent = true;
    let pendingReset: { doc: unknown; options?: { readonly silent?: boolean } } | null = null;
    let latestDisabled = mountOptions.disabled;
    let pendingFocus = false;
    const pendingOps: Array<(mod: ProseMirrorPromptModule, controller: ProseMirrorPromptController) => void> = [];

    const handleFocus = () => mountOptions.onFocus?.();
    const handleBlur = () => mountOptions.onBlur?.();
    element.addEventListener("focus", handleFocus);
    element.addEventListener("blur", handleBlur);

    const mountWithModule = (pmModule: ProseMirrorPromptModule) => {
      if (destroyed) return;
      activeModule = pmModule;
      const controller = mountLoadedProseMirrorController(pmModule, mountOptions, bridgeOptions, snapshot => {
        latestSnapshot = snapshot;
      });
      activeController = controller;

      if (pendingReset) {
        controller.resetState(pendingReset.doc, pendingReset.options);
        pendingReset = null;
      } else {
        const initialDoc = buildProseMirrorDoc(latestSnapshot, pmModule);
        controller.resetState(initialDoc, { silent: latestDocSilent });
      }
      controller.setDisabled(latestDisabled);

      if (pendingOps.length > 0) {
        const queued = pendingOps.splice(0);
        for (const op of queued) {
          if (destroyed) return;
          op(pmModule, controller);
        }
      }
      if (pendingFocus && !destroyed && !controller.view.isDestroyed) {
        pendingFocus = false;
        controller.view.focus();
      }
    };

    const syncModule = bridgeOptions.promptModule ?? (bridgeOptions.loadPromptModule ? undefined : resolvedModuleCache.get(moduleUrl));
    if (syncModule) {
      mountWithModule(syncModule);
    } else {
      const loader = bridgeOptions.loadPromptModule ?? (() => loadProseMirrorPromptModule(moduleUrl));
      void loader()
        .then(loaded => {
          if (destroyed || !isProseMirrorPromptModule(loaded)) return;
          mountWithModule(loaded);
        })
        .catch(error => {
          if (destroyed) return;
          bridgeOptions.onLoadError?.(error);
        });
    }

    return {
      get view() {
        return activeController?.view;
      },
      getSnapshot: () => {
        if (activeController && activeModule) {
          return normalizeExtractedSnapshot(activeModule.extractStateFromDoc(activeController.view.state.doc));
        }
        return latestSnapshot;
      },
      setDoc: (snapshot, options) => {
        latestSnapshot = snapshot;
        latestDocSilent = options?.silent ?? true;
        pendingReset = null;
        if (activeController && activeModule) {
          const nextDoc = buildProseMirrorDoc(snapshot, activeModule);
          activeController.resetState(nextDoc, { silent: latestDocSilent });
        }
      },
      resetState: (doc, options) => {
        if (activeController) {
          activeController.resetState(doc, options);
        } else {
          pendingReset = { doc, options };
        }
      },
      setDisabled: disabled => {
        latestDisabled = disabled;
        activeController?.setDisabled(disabled);
      },
      syncEditable: () => {
        activeController?.syncEditable();
      },
      focus: () => {
        const controller = activeController;
        if (controller) {
          if (!controller.view.isDestroyed) {
            controller.view.focus();
          }
        } else if (!destroyed) {
          pendingFocus = true;
        }
      },
      blur: () => {
        pendingFocus = false;
        element.blur();
      },
      undo: () => activeController?.undo() ?? false,
      redo: () => activeController?.redo() ?? false,
      insertFileMention: mention => {
        if (activeController && activeModule) {
          activeModule.insertPmFileMentionAtCaret(element, mention);
        } else if (!destroyed) {
          pendingOps.push(mod => {
            mod.insertPmFileMentionAtCaret(element, mention);
          });
        }
      },
      insertSkill: skill => {
        if (activeController && activeModule) {
          const { from, to } = activeController.view.state.selection;
          activeModule.insertPmSkillAtSlash(element, { pmFrom: from, pmTo: to }, skill);
        } else if (!destroyed) {
          pendingOps.push((mod, controller) => {
            const { from, to } = controller.view.state.selection;
            mod.insertPmSkillAtSlash(element, { pmFrom: from, pmTo: to }, skill);
          });
        }
      },
      insertInlineQuote: quote => {
        // 用户要求（2026-12-09）：引用文件/短文本插入芯片后，焦点与可见光标必须准确落在插入芯片之后（末尾）；
        // 失焦期间 ProseMirror.dispatch() 不会写回浏览器 DOM Selection，聚焦前先快照权威选区，聚焦后再经 view.focus() 强制 domSel.sync()。
        // 同理，通过左下角「+」菜单点击「目标」/「定时发送」改写文档后光标必须落在标签之后（与 `/` 路径一致），显式调用 view.focus() 强制同步 DOM 选区。
        if (activeController && activeModule) {
          activeModule.insertPmInlineQuoteAtCaret(element, quote);
          if (!activeController.view.isDestroyed) {
            activeController.view.focus();
          }
        } else if (!destroyed) {
          pendingOps.push((mod, controller) => {
            mod.insertPmInlineQuoteAtCaret(element, quote);
            if (!controller.view.isDestroyed) {
              controller.view.focus();
            }
          });
        }
      },
      removeInlineQuoteById: quoteId => {
        if (activeController && activeModule) {
          return activeModule.removePmInlineQuoteById(element, quoteId);
        }
        if (!destroyed) {
          pendingOps.push(mod => {
            mod.removePmInlineQuoteById(element, quoteId);
          });
        }
        return false;
      },
      destroy: () => {
        destroyed = true;
        pendingFocus = false;
        pendingReset = null;
        pendingOps.length = 0;
        element.removeEventListener("focus", handleFocus);
        element.removeEventListener("blur", handleBlur);
        activeController?.destroy();
        activeController = null;
        activeModule = null;
      },
    };
  };

  return { createPromptEditor };
}

let defaultPromptBridge: PromptEditorBridge | null = null;

/**
 * 默认即插即用的 ProseMirror 提示词编辑器挂载工厂（无顶层副作用），
 * 可直接传入 `<PromptComposer createPromptEditor={createProseMirrorPromptEditor} />`。
 *
 * 编辑器焦点、选区与紧凑态联动规范（同步核对原 prompt-editor.js:63,353,376,555,826 与 composer-approval-focus.js:79,114）：
 * - 用户要求（UI-004）：统一称“思考深度”，文案真源位于根目录 display-labels.js 与 settingsModel.ts；
 * - 用户要求切换会话时即使编辑区无内容也将光标焦点放入编辑区；遵循跨端焦点规范：PC 端（Elves 客户端与 PC 网页含窄窗）自动聚焦，
 *   Android App 与纯触屏移动网页不因空输入框自动唤起软键盘；右侧同文档侧边会话面板拥有独立编辑器实例与焦点调度；
 * - 用户要求切换会话后有内容从末尾续写、无内容在 PC 端也将光标放入编辑区；数值末尾还须越过尾部 Skill/目标/定时标签，不改写草稿；
 * - 用户要求定时标签与光标间自动留一个实际空格；只补缺失的首空格，正文、Skill、行内文件提及与行内短引用的原位置同步后移；
 * - 用户要求问答/审核弹窗展开时输入区收紧为两行紧凑态（编辑区固定单行 24px + 下方原有按钮行）；处于紧凑态时不写死内联高度，
 *   交由 CSS 精准控制并在展开恢复 80px 时保留 240ms 平滑高度过渡，同时归零滚动位置露出第一行草稿；
 * - 用户要求通过快捷键创建、菜单打开、点击侧边标签或重新展开侧边面板时，输入框就绪后自动切入侧边编辑区（显式跨面板切焦不受被动防抢焦守卫拦截）；
 * - 用户要求问答/审核与输入区三态联动：card 展开态收紧两行紧凑态、点击输入框或收起按钮收为 38px 胶囊并恢复 80px 完整编辑区，
 *   问答无论展开或收起均叠在消息队列上方（is-qa-overlap），普通审核避让在消息队列上方。
 */
export function createProseMirrorPromptEditor(mountOptions: PromptEditorMountOptions): PromptEditorHandle {
  if (!defaultPromptBridge) {
    defaultPromptBridge = createProseMirrorPromptBridge();
  }
  return defaultPromptBridge.createPromptEditor(mountOptions);
}

/**
 * 在实际编辑器节点（ProseMirror `[contenteditable="true"]` 或 `<textarea>`）上维护 W-30 组合框无障碍属性：
 * 菜单展开时写入 `aria-autocomplete="list"`、`aria-controls`、`aria-expanded="true"` 与 `aria-activedescendant`；
 * 菜单收起时清除 `aria-activedescendant` 与 `aria-controls` 并设 `aria-expanded="false"`。
 */
export function syncComposerAutocompleteAria(
  editorElement: HTMLElement | null,
  state: {
    readonly expanded: boolean;
    readonly menuId: string;
    readonly activeOptionId: string | null;
  },
): void {
  if (!editorElement || typeof editorElement.setAttribute !== "function") return;
  editorElement.setAttribute("aria-autocomplete", "list");
  editorElement.setAttribute("aria-expanded", state.expanded ? "true" : "false");
  if (state.expanded) {
    editorElement.setAttribute("aria-controls", state.menuId);
    if (state.activeOptionId) {
      editorElement.setAttribute("aria-activedescendant", state.activeOptionId);
    } else {
      editorElement.removeAttribute("aria-activedescendant");
    }
  } else {
    editorElement.removeAttribute("aria-controls");
    editorElement.removeAttribute("aria-activedescendant");
  }
}

export { buildProseMirrorDoc, normalizeExtractedSnapshot };
