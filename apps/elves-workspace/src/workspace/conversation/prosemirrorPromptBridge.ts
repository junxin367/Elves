import { isAppleTouchShortcutPlatform, isTouchOnlyShortcutEnvironment, resolveSendShortcutAction } from "../../protocol/composer/composer-rules";
import type { PromptEditorBridge, PromptEditorDocSnapshot, PromptEditorHandle, PromptEditorMountOptions } from "./PromptComposer";
import {
  type AutoFocusEnvOptions,
  type PromptEndFocusContextSnapshot,
  type PromptEndFocusController,
  type ScheduledPromptSpacingInput,
  applyScheduledPromptSpacing,
  authorizePromptElementFocus,
  blurPromptEditorIfFocused,
  canAutoFocusPrompt,
  canInsertFileMention,
  canInsertFileMentionByHandle,
  computeScheduledPromptSpaceShift,
  consumePromptInputMeta,
  createPromptEndFocusController,
  fileMentionHostByElement,
  focusPromptEditorAtEnd,
  getMountedProseMirrorRuntime,
  isBlockedByCompactApproval,
  lastInputMetaByElement,
  markPromptInputMetaHeightSynced,
  mountedRuntimeByElement,
  mountedRuntimeByHandle,
  notifyPromptEndFocusSync,
  pasteHandlerByElement,
  peekPromptInputMeta,
  pendingFocusEndByHandle,
  registerPromptEndFocusSyncListener,
  registerPromptFileMentionHostContext,
  registerProseMirrorPasteHandler,
  resolveScheduledDialogFinalFocus,
  shouldAutoFocusEmptyPrompt,
  syncPromptSelectionAfterGoalBadge,
} from "./prosemirrorPromptBridgeHelpers";
import {
  type FileMentionInsertInput,
  type FileMentionInsertOptions,
  type FileMentionInsertResult,
  MAX_FILE_MENTIONS,
  type MountedProseMirrorRuntime,
  type PromptFileMentionHostContext,
  type PromptInputMetaRecord,
  type PromptSelectionSnapshot,
  type ProseMirrorEditorViewLike,
  type ProseMirrorExtractedFileMention,
  type ProseMirrorExtractedInlineQuote,
  type ProseMirrorExtractedSkill,
  type ProseMirrorExtractedState,
  type ProseMirrorPromptBridgeOptions,
  type ProseMirrorPromptController,
  type ProseMirrorPromptHooks,
  type ProseMirrorPromptModule,
  type ProseMirrorPromptModuleLoader,
  type ProseMirrorSlashSnapshotLike,
  attachProseMirrorContextMenuHooks,
  computePlainCaretOffsetFromPmState,
  computePlainSelectionRangeFromPmState,
  computePromptSelectionSnapshotFromPmState,
  detachProseMirrorContextMenuHooks,
  formatFileMentionLimitError,
  isFileMentionInsertAvailable,
  isProseMirrorPromptModule,
  normalizeExtractedSnapshot,
  prepareFileMentionInsertPayload,
  resolveBridgeOptions,
  resolveEnterBehavior,
  resolveExactLivePmQueryRange,
  syncComposerAutocompleteAria,
} from "./prosemirrorPromptHelpers";

export type {
  AutoFocusEnvOptions,
  FileMentionInsertInput,
  FileMentionInsertOptions,
  FileMentionInsertResult,
  MountedProseMirrorRuntime,
  PromptEndFocusContextSnapshot,
  PromptEndFocusController,
  PromptFileMentionHostContext,
  PromptInputMetaRecord,
  PromptSelectionSnapshot,
  ProseMirrorEditorViewLike,
  ProseMirrorExtractedFileMention,
  ProseMirrorExtractedInlineQuote,
  ProseMirrorExtractedSkill,
  ProseMirrorExtractedState,
  ProseMirrorPromptBridgeOptions,
  ProseMirrorPromptController,
  ProseMirrorPromptHooks,
  ProseMirrorPromptModule,
  ProseMirrorPromptModuleLoader,
  ProseMirrorSlashSnapshotLike,
  ScheduledPromptSpacingInput,
};

export {
  applyScheduledPromptSpacing,
  blurPromptEditorIfFocused,
  canAutoFocusPrompt,
  canInsertFileMention,
  computePlainSelectionRangeFromPmState,
  computePromptSelectionSnapshotFromPmState,
  computeScheduledPromptSpaceShift,
  consumePromptInputMeta,
  createPromptEndFocusController,
  focusPromptEditorAtEnd,
  formatFileMentionLimitError,
  getMountedProseMirrorRuntime,
  isBlockedByCompactApproval,
  markPromptInputMetaHeightSynced,
  notifyPromptEndFocusSync,
  peekPromptInputMeta,
  registerPromptEndFocusSyncListener,
  registerPromptFileMentionHostContext,
  registerProseMirrorPasteHandler,
  resolveExactLivePmQueryRange,
  resolveScheduledDialogFinalFocus,
  shouldAutoFocusEmptyPrompt,
  syncPromptSelectionAfterGoalBadge,
};

/**
 * 宿主原生 ProseMirror 提示词模块运行时 ESM 路径：
 * 严禁静态 import `assets/harness/features/composer/prosemirror-prompt.js`，否则 Vite/Rolldown
 * 会将整份 ProseMirror 打包进 conversation chunk（+300 kB），并分裂出第二份 promptSchema / promptViews WeakMap。
 */
export const DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL = "/features/composer/prosemirror-prompt.js";

const pendingModuleLoads = new Map<string, Promise<ProseMirrorPromptModule>>();
const resolvedModuleCache = new Map<string, ProseMirrorPromptModule>();

export interface InsertProseMirrorSkillResult {
  readonly inserted: boolean;
  readonly appendedSpace?: boolean;
  readonly caretPos?: number;
  readonly plainCaretOffset?: number;
}

/**
 * 参考 Codex App（insertMentionNodeInRange）：单条 ProseMirror 事务完成
 * 删除 /query + 插入原子 skillMention + 右侧非水平空白自动补 1 个真实空格，Ctrl+Z 一步完整撤回。（LP-0119 按 6072e9be6 恢复）
 * 旧位置：assets/harness/features/composer/session-menu-controller.js:1046-1061。
 */
export function insertProseMirrorSkillAtSlash(
  pmHost: HTMLElement | null | undefined,
  range: { readonly pmFrom?: number; readonly pmTo?: number; readonly queryStart?: number; readonly queryEnd?: number },
  skill: { readonly name: string; readonly path?: string; readonly displayName?: string; readonly backend?: string },
): InsertProseMirrorSkillResult {
  const runtime = getMountedProseMirrorRuntime(pmHost ?? null);
  if (!runtime || runtime.isDestroyed()) return { inserted: false };
  const pmModule = runtime.getModule();
  const controller = runtime.getController();
  if (!pmModule || !controller || controller.view.isDestroyed || typeof pmModule.insertPmSkillAtSlash !== "function") {
    return { inserted: false };
  }
  const exactRange = resolveExactLivePmQueryRange(controller.view.state, range);
  const res = pmModule.insertPmSkillAtSlash(runtime.element, exactRange, skill);
  if (!res) return { inserted: false };
  if (!controller.view.isDestroyed && typeof controller.view.focus === "function") {
    controller.view.focus();
  }
  const plainCaretOffset = computePlainCaretOffsetFromPmState(controller.view.state, 0).caretOffset;
  return {
    inserted: true,
    appendedSpace: Boolean(res.appendedSpace),
    caretPos: res.caretPos,
    plainCaretOffset,
  };
}

export interface InsertProseMirrorCompactResult {
  readonly toggled: boolean;
  readonly active?: boolean;
  readonly caretPos?: number;
  readonly plainCaretOffset?: number;
}

/**
 * 用户要求定时发送态下输入 `/compact` 选择压缩时不直接触发压缩请求，
 * 而是在同一 ProseMirror 事务内删除 `/compact` 并于定时发送标签后切换行内「压缩」标签（Ctrl+Z 一步撤回）。
 */
export function insertProseMirrorCompactAtSlash(
  pmHost: HTMLElement | null | undefined,
  range: { readonly pmFrom?: number; readonly pmTo?: number; readonly queryStart?: number; readonly queryEnd?: number },
): InsertProseMirrorCompactResult {
  const runtime = getMountedProseMirrorRuntime(pmHost ?? null);
  if (!runtime || runtime.isDestroyed()) return { toggled: false };
  const pmModule = runtime.getModule();
  const controller = runtime.getController();
  if (!pmModule || !controller || controller.view.isDestroyed || typeof pmModule.insertPmCompactAtSlash !== "function") {
    return { toggled: false };
  }
  const exactRange = resolveExactLivePmQueryRange(controller.view.state, range);
  const res = pmModule.insertPmCompactAtSlash(runtime.element, exactRange);
  if (!res) return { toggled: false };
  if (!controller.view.isDestroyed && typeof controller.view.focus === "function") {
    controller.view.focus();
  }
  const plainCaretOffset = computePlainCaretOffsetFromPmState(controller.view.state, 0).caretOffset;
  return {
    toggled: true,
    active: Boolean(res.active),
    caretPos: res.caretPos,
    plainCaretOffset,
  };
}

export interface InsertProseMirrorFileMentionResult {
  readonly inserted: boolean;
  readonly limitReached?: boolean;
  readonly appendedSpace?: boolean;
  readonly caretPos?: number;
  readonly plainCaretOffset?: number;
  readonly path?: string;
  readonly isDir?: boolean;
}

/**
 * 用户要求会话编辑区 `@` 搜索并选择工作区文件/目录后立即变成 `.inline-file` 行内原子标签（对齐 `/` 选择 Skill 的单事务链路）：
 * - 单条 ProseMirror 事务完成删除 `@query` + 插入 `fileMention` 原子节点 + 右侧非水平空白自动补 1 个真实空格，支持 Ctrl+Z 一步完整撤销；
 * - 新建会话（`$new`）模式下自动从宿主上下文补齐当前 `projectId`，确保切换项目后保留来源项目标识。
 */
export function insertProseMirrorFileMentionAtRange(
  pmHost: HTMLElement | null | undefined,
  range: { readonly pmFrom?: number; readonly pmTo?: number; readonly queryStart?: number; readonly queryEnd?: number },
  fileMention: { readonly path: string; readonly isDir?: boolean; readonly projectId?: string; readonly unresolved?: boolean },
): InsertProseMirrorFileMentionResult {
  const runtime = getMountedProseMirrorRuntime(pmHost ?? null);
  if (!runtime || runtime.isDestroyed()) return { inserted: false };
  const pmModule = runtime.getModule();
  const controller = runtime.getController();
  if (!pmModule || !controller || controller.view.isDestroyed || typeof pmModule.insertPmFileMentionAtRange !== "function") {
    return { inserted: false };
  }
  const hostCtx = fileMentionHostByElement.get(runtime.element);
  const prepared = prepareFileMentionInsertPayload(fileMention, {
    destroyed: false,
    readOnly: false,
    disabled: controller.getDisabled(),
    hasTarget: hostCtx?.hasTarget ? hostCtx.hasTarget() : true,
    isCreating: hostCtx?.isCreating ? hostCtx.isCreating() : false,
    currentProjectId: hostCtx?.getCurrentProjectId ? hostCtx.getCurrentProjectId() : "",
  });
  if (!prepared.ok) return { inserted: false };
  const exactRange = resolveExactLivePmQueryRange(controller.view.state, range);
  const res = pmModule.insertPmFileMentionAtRange(runtime.element, exactRange, {
    ...prepared.payload,
    ...(fileMention.unresolved ? { unresolved: true } : {}),
  });
  if (!res) return { inserted: false };
  if (res.limitReached) {
    return { inserted: false, limitReached: true };
  }
  if (!controller.view.isDestroyed && typeof controller.view.focus === "function") {
    controller.view.focus();
  }
  const plainCaretOffset = computePlainCaretOffsetFromPmState(controller.view.state, 0).caretOffset;
  return {
    inserted: true,
    appendedSpace: Boolean(res.appendedSpace),
    caretPos: res.caretPos,
    plainCaretOffset,
    path: res.path ?? prepared.payload.path,
    isDir: res.isDir ?? prepared.payload.isDir,
  };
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

function buildProseMirrorDoc(
  snapshot: PromptEditorDocSnapshot,
  promptModule?: Pick<ProseMirrorPromptModule, "buildDocFromParts">,
  options?: { readonly allowAbsoluteFileMentions?: boolean },
): unknown {
  const mod = promptModule ?? resolvedModuleCache.get(DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL);
  if (!mod || typeof mod.buildDocFromParts !== "function") {
    throw new Error("buildProseMirrorDoc 需要传入已加载的 prosemirror-prompt 模块或先完成 loadProseMirrorPromptModule()");
  }
  return mod.buildDocFromParts(
    snapshot.text,
    snapshot.skills,
    snapshot.hasGoal,
    snapshot.scheduledAtMs,
    snapshot.fileMentions,
    snapshot.inlineQuotes,
    Boolean(snapshot.scheduledAtMs !== null && snapshot.hasCompact),
    options?.allowAbsoluteFileMentions === true ? { allowAbsoluteFileMentions: true } : undefined,
  );
}

function mountLoadedProseMirrorController(
  pmModule: ProseMirrorPromptModule,
  mountOptions: PromptEditorMountOptions,
  bridgeOptions: ProseMirrorPromptBridgeOptions,
  onSnapshotUpdated: (snapshot: PromptEditorDocSnapshot) => void,
): ProseMirrorPromptController {
  let controller: ProseMirrorPromptController | null = null;
  controller = pmModule.mountProseMirrorPrompt(mountOptions.element, {
    isReadOnly: () => mountOptions.readOnly,
    allowSkills: () => mountOptions.allowSkills,
    allowedSkillBackend: () => mountOptions.allowedSkillBackend,
    ...(mountOptions.allowGoal !== undefined ? { allowGoal: () => mountOptions.allowGoal !== false } : {}),
    ...(mountOptions.allowScheduled !== undefined ? { allowScheduled: () => mountOptions.allowScheduled !== false } : {}),
    ...(mountOptions.allowCompact !== undefined ? { allowCompact: () => mountOptions.allowCompact !== false } : {}),
    ...(mountOptions.allowAbsoluteFileMentions !== undefined ? { allowAbsoluteFileMentions: () => mountOptions.allowAbsoluteFileMentions === true } : {}),
    resolveProjectName: projectId => mountOptions.resolveProjectName?.(projectId) ?? bridgeOptions.resolveProjectName?.(projectId) ?? "",
    getCurrentProjectId: () => mountOptions.getCurrentProjectId?.() ?? bridgeOptions.getCurrentProjectId?.() ?? "",
    onKeydown: (view, event) => {
      if (mountOptions.onKeydown?.(event) === true) return true;
      return bridgeOptions.onKeydown?.(view, event);
    },
    onSelectionChanged: info => {
      const sel = computePromptSelectionSnapshotFromPmState(pmModule, info.state, controller?.view ?? null, 0);
      mountOptions.onSelectionChanged?.({ ...sel, composing: info.composing });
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
    onPaste: (view, event) => {
      const registered = pasteHandlerByElement.get(mountOptions.element);
      if (registered && registered(event) === true) return true;
      return bridgeOptions.onPaste?.(view, event);
    },
    onDrop: bridgeOptions.onDrop,
    onUndoAtEmptyHistory: () => {
      mountOptions.onUndoAtEmptyHistory?.();
      bridgeOptions.onUndoAtEmptyHistory?.();
    },
    onDocChanged: ({ state, extracted, composing, inputType, isHistoryStep, syncSource }) => {
      const snapshot = normalizeExtractedSnapshot(extracted);
      const sel = computePromptSelectionSnapshotFromPmState(pmModule, state, controller?.view ?? null, snapshot.text.length);
      lastInputMetaByElement.set(mountOptions.element, {
        inputType: String(inputType || ""),
        isHistoryStep: Boolean(isHistoryStep),
        syncSource: String(syncSource || "user"),
        caretAtEnd: sel.empty && sel.caretOffset === snapshot.text.length,
      });
      onSnapshotUpdated(snapshot);
      mountOptions.onDocChanged(snapshot);
      mountOptions.onSelectionChanged?.({ ...sel, composing });
    },
    resolveEnterAction: event => {
      // 按 6072e9be6 恢复（LP-0131）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:204-255；
      // 统一经 resolveSendShortcutAction 仲裁换行/发送/防重与触屏软键盘；当已挂载 mountOptions.onKeydown 时发送键由
      // handleNonMenuComposerKeyDown 按 blockedBy / quoteConflictReason 三类分工仲裁，此处不再绕过 onKeydown 直接提交。
      const shortcut = bridgeOptions.getSendShortcut?.() ?? mountOptions.getSendShortcut?.() ?? mountOptions.sendShortcut ?? "ctrl_enter";
      const isAndroid =
        mountOptions.isAndroidContainer === true ||
        (typeof window !== "undefined" && Boolean((window as { ElvesAndroid?: { postMessage?: unknown } }).ElvesAndroid?.postMessage));
      const rawAction = resolveSendShortcutAction(event, {
        mode: shortcut,
        isComposing: false,
        allowShiftEnterNewline: true,
        allowSteerShortcut: mountOptions.allowSteerShortcut !== false,
        touchOnly: isAndroid || isTouchOnlyShortcutEnvironment(),
        isAppleTouch: isAppleTouchShortcutPlatform(),
      }) as "send" | "steer" | "newline" | "ignore" | "none";
      const action = rawAction === "none" ? resolveEnterBehavior(event, shortcut) : rawAction;
      if ((action === "send" || action === "steer") && !mountOptions.onKeydown) {
        mountOptions.onSubmit?.(action === "steer" ? { sendModeOverride: "steer" } : undefined);
      }
      return action;
    },
  });
  return controller;
}

interface PromptEditorMutableState {
  destroyed: boolean;
  activeModule: ProseMirrorPromptModule | null;
  activeController: ProseMirrorPromptController | null;
  latestSnapshot: PromptEditorDocSnapshot;
  latestDocSilent: boolean;
  pendingReset: { doc: unknown; options?: { readonly silent?: boolean } } | null;
  latestDisabled: boolean;
  pendingFocus: boolean;
  readonly pendingOps: Array<(mod: ProseMirrorPromptModule, controller: ProseMirrorPromptController) => void>;
}

function buildPromptEditorHandle(mountOptions: PromptEditorMountOptions, state: PromptEditorMutableState, cleanupListeners: () => void): PromptEditorHandle {
  const { element } = mountOptions;
  const handle: PromptEditorHandle = {
    get view() {
      return state.activeController?.view;
    },
    getSnapshot: () => {
      if (state.activeController && state.activeModule) {
        return normalizeExtractedSnapshot(
          state.activeModule.extractStateFromDoc(
            state.activeController.view.state.doc,
            mountOptions.allowAbsoluteFileMentions === true ? { allowAbsoluteFileMentions: true } : undefined,
          ),
        );
      }
      return state.latestSnapshot;
    },
    setDoc: (snapshot, options) => {
      state.latestSnapshot = snapshot;
      state.latestDocSilent = options?.silent ?? true;
      state.pendingReset = null;
      if (state.activeController && state.activeModule) {
        const nextDoc = buildProseMirrorDoc(snapshot, state.activeModule, {
          allowAbsoluteFileMentions: mountOptions.allowAbsoluteFileMentions === true,
        });
        state.activeController.resetState(nextDoc, { silent: state.latestDocSilent });
      }
    },
    resetState: (doc, options) => {
      if (state.activeController) {
        state.activeController.resetState(doc, options);
      } else {
        state.pendingReset = { doc, options };
      }
    },
    setDisabled: disabled => {
      state.latestDisabled = disabled;
      state.activeController?.setDisabled(disabled);
    },
    syncEditable: () => {
      state.activeController?.syncEditable();
    },
    focus: () => {
      // 用户要求（2026-12-23）：审批/问答紧凑态下拒绝未授权程序性聚焦（含异步挂载 pendingFocus），避免先拉起软键盘再被踢收导致闪烁。
      if (isBlockedByCompactApproval(element)) {
        state.pendingFocus = false;
        return;
      }
      const controller = state.activeController;
      if (controller) {
        if (!controller.view.isDestroyed) {
          controller.view.focus();
        }
      } else if (!state.destroyed) {
        state.pendingFocus = true;
      }
    },
    blur: () => {
      state.pendingFocus = false;
      element.blur();
    },
    undo: () => state.activeController?.undo() ?? false,
    redo: () => state.activeController?.redo() ?? false,
    insertFileMention: ((raw: FileMentionInsertInput, options: FileMentionInsertOptions = {}): FileMentionInsertResult => {
      // 用户选择方案 A：暴露统一工作区文件/目录提及插入入口（供文件树/变更列表右键及外部触发复用），
      // 经 normalizeFileMentionPath 安全校验 + insertPmFileMentionAtCaret 单事务插入，按需展开审批/折叠输入区与聚焦。（LP-0475 按 6072e9be6 恢复）
      const hostCtx = fileMentionHostByElement.get(element);
      const emitError = (error: string, limitReached?: boolean): FileMentionInsertResult => {
        if (options.silent !== true) {
          hostCtx?.notify?.(error, true);
        }
        return limitReached ? { ok: false, limitReached: true, error } : { ok: false, error };
      };
      const prepared = prepareFileMentionInsertPayload(raw, {
        destroyed: state.destroyed,
        readOnly: mountOptions.readOnly,
        disabled: state.latestDisabled || state.activeController?.getDisabled() === true,
        hasTarget: hostCtx?.hasTarget ? hostCtx.hasTarget() : true,
        isCreating: hostCtx?.isCreating ? hostCtx.isCreating() : false,
        currentProjectId: hostCtx?.getCurrentProjectId?.() ?? mountOptions.getCurrentProjectId?.() ?? "",
      });
      if (!prepared.ok) {
        return emitError(prepared.error);
      }
      const shouldFocus = options.focus !== false;
      const focusAfterInsert = (controller: ProseMirrorPromptController | null) => {
        if (!shouldFocus) return;
        authorizePromptElementFocus(
          element,
          controller,
          () => state.destroyed,
          () => {
            state.pendingFocus = true;
          },
        );
      };
      if (options.expandApproval !== false) {
        hostCtx?.expandApproval?.();
      }
      if (state.activeController && state.activeModule) {
        const inserted = state.activeModule.insertPmFileMentionAtCaret(element, prepared.payload) as { readonly limitReached?: boolean } | null | undefined;
        if (inserted?.limitReached || (!inserted && (state.latestSnapshot.fileMentions || []).length >= MAX_FILE_MENTIONS)) {
          return emitError(formatFileMentionLimitError(MAX_FILE_MENTIONS), true);
        }
        hostCtx?.closeFileMentionMenu?.();
        focusAfterInsert(state.activeController);
        return { ok: true, path: prepared.payload.path, isDir: prepared.payload.isDir, baseName: prepared.baseName };
      }
      if ((state.latestSnapshot.fileMentions || []).length >= MAX_FILE_MENTIONS) {
        return emitError(formatFileMentionLimitError(MAX_FILE_MENTIONS), true);
      }
      state.pendingOps.push((mod, controller) => {
        const inserted = mod.insertPmFileMentionAtCaret(element, prepared.payload) as { readonly limitReached?: boolean } | null | undefined;
        if (inserted?.limitReached) {
          emitError(formatFileMentionLimitError(MAX_FILE_MENTIONS), true);
          return;
        }
        hostCtx?.closeFileMentionMenu?.();
        focusAfterInsert(controller);
      });
      return { ok: true, path: prepared.payload.path, isDir: prepared.payload.isDir, baseName: prepared.baseName };
    }) as PromptEditorHandle["insertFileMention"],
    insertSkill: skill => {
      if (state.activeController && state.activeModule) {
        const { from, to } = state.activeController.view.state.selection;
        state.activeModule.insertPmSkillAtSlash(element, { pmFrom: from, pmTo: to }, skill);
      } else if (!state.destroyed) {
        state.pendingOps.push((mod, controller) => {
          const { from, to } = controller.view.state.selection;
          mod.insertPmSkillAtSlash(element, { pmFrom: from, pmTo: to }, skill);
        });
      }
    },
    insertInlineQuote: quote => {
      // 用户要求（2026-12-09）：引用文件/短文本插入芯片后，焦点与可见光标必须准确落在插入芯片之后（末尾）；
      // 失焦期间 ProseMirror.dispatch() 不会写回浏览器 DOM Selection，聚焦前先快照权威选区，聚焦后再经 view.focus() 强制 domSel.sync()。
      // 同理，通过左下角「+」菜单点击「目标」/「定时发送」改写文档后光标必须落在标签之后（与 `/` 路径一致），显式调用 view.focus() 强制同步 DOM 选区。
      if (state.activeController && state.activeModule) {
        state.activeModule.insertPmInlineQuoteAtCaret(element, quote);
        if (!state.activeController.view.isDestroyed) {
          state.activeController.view.focus();
        }
      } else if (!state.destroyed) {
        state.pendingOps.push((mod, controller) => {
          mod.insertPmInlineQuoteAtCaret(element, quote);
          if (!controller.view.isDestroyed) {
            controller.view.focus();
          }
        });
      }
    },
    removeInlineQuoteById: quoteId => {
      if (state.activeController && state.activeModule) {
        return state.activeModule.removePmInlineQuoteById(element, quoteId);
      }
      if (!state.destroyed) {
        state.pendingOps.push(mod => {
          mod.removePmInlineQuoteById(element, quoteId);
        });
      }
      return false;
    },
    destroy: () => {
      state.destroyed = true;
      state.pendingFocus = false;
      state.pendingReset = null;
      state.pendingOps.length = 0;
      lastInputMetaByElement.delete(element);
      mountedRuntimeByElement.delete(element);
      mountedRuntimeByHandle.delete(handle);
      canInsertFileMentionByHandle.delete(handle);
      detachProseMirrorContextMenuHooks(element);
      cleanupListeners();
      state.activeController?.destroy();
      state.activeController = null;
      state.activeModule = null;
    },
  };
  return handle;
}

function createPromptEditorInstance(
  mountOptions: PromptEditorMountOptions,
  bridgeOptions: ProseMirrorPromptBridgeOptions,
  moduleUrl: string,
): PromptEditorHandle {
  const { element } = mountOptions;
  element.dataset.placeholder = mountOptions.placeholder;

  const state: PromptEditorMutableState = {
    destroyed: false,
    activeModule: null,
    activeController: null,
    latestSnapshot: mountOptions.initialSnapshot,
    latestDocSilent: true,
    pendingReset: null,
    latestDisabled: mountOptions.disabled,
    pendingFocus: false,
    pendingOps: [],
  };

  const emitLiveSelectionForAutocomplete = () => {
    if (state.destroyed || !state.activeController || state.activeController.view.isDestroyed) return;
    const sel = computePromptSelectionSnapshotFromPmState(
      state.activeModule,
      state.activeController.view.state,
      state.activeController.view,
      state.latestSnapshot.text.length,
    );
    const composing = Boolean(state.activeController.isComposing?.() || state.activeController.view.composing);
    mountOptions.onSelectionChanged?.({ ...sel, composing });
  };

  // 用户要求（UI-006）：恢复焦点后 /query 与 @query 无需补空格就能显示；focus 不保证伴随 selectionchange。（LP-0531 按 6072e9be6 恢复）
  const handleFocus = () => {
    mountOptions.onFocus?.();
    queueMicrotask(() => {
      emitLiveSelectionForAutocomplete();
    });
  };
  const handleBlur = () => mountOptions.onBlur?.();
  const handleDocumentSelectionChange = () => {
    if (state.destroyed || !state.activeController || state.activeController.view.isDestroyed || typeof document === "undefined") return;
    const active = document.activeElement;
    const focusedInHost = active === element || (typeof element.contains === "function" && active != null && element.contains(active));
    if (!focusedInHost) return;
    state.activeModule?.syncDomSelectionToView?.(state.activeController.view, element);
    emitLiveSelectionForAutocomplete();
  };
  element.addEventListener("focus", handleFocus);
  element.addEventListener("blur", handleBlur);
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("selectionchange", handleDocumentSelectionChange);
  }

  const cleanupListeners = () => {
    element.removeEventListener("focus", handleFocus);
    element.removeEventListener("blur", handleBlur);
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("selectionchange", handleDocumentSelectionChange);
    }
  };

  const runtimeRecord: MountedProseMirrorRuntime = {
    element,
    getModule: () => state.activeModule,
    getController: () => state.activeController,
    isDestroyed: () => state.destroyed,
  };
  mountedRuntimeByElement.set(element, runtimeRecord);

  // 按 6072e9be6 恢复（LP-0831）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:604-669 & prompt-edit-history.js:92-143；
  // 在宿主节点挂载 #prompt 右键剪切/复制、选区快照、受控聚焦、全选与单事务区间替换钩子。
  attachProseMirrorContextMenuHooks(element, {
    getModule: () => state.activeModule,
    getController: () => state.activeController,
    isDestroyed: () => state.destroyed,
    isReadOnly: () => mountOptions.readOnly,
    isDisabled: () => state.latestDisabled,
  });

  const handle = buildPromptEditorHandle(mountOptions, state, cleanupListeners);

  const mountWithModule = (pmModule: ProseMirrorPromptModule) => {
    if (state.destroyed) return;
    state.activeModule = pmModule;
    const controller = mountLoadedProseMirrorController(pmModule, mountOptions, bridgeOptions, snapshot => {
      state.latestSnapshot = snapshot;
    });
    state.activeController = controller;

    if (state.pendingReset) {
      controller.resetState(state.pendingReset.doc, state.pendingReset.options);
      state.pendingReset = null;
    } else {
      const initialDoc = buildProseMirrorDoc(state.latestSnapshot, pmModule, {
        allowAbsoluteFileMentions: mountOptions.allowAbsoluteFileMentions === true,
      });
      controller.resetState(initialDoc, { silent: state.latestDocSilent });
    }
    controller.setDisabled(state.latestDisabled);

    if (state.pendingOps.length > 0) {
      const queued = state.pendingOps.splice(0);
      for (const op of queued) {
        if (state.destroyed) return;
        op(pmModule, controller);
      }
    }
    if (state.pendingFocus && !state.destroyed && !controller.view.isDestroyed) {
      state.pendingFocus = false;
      if (isBlockedByCompactApproval(element)) {
        pendingFocusEndByHandle.delete(handle);
      } else if (pendingFocusEndByHandle.has(handle)) {
        pendingFocusEndByHandle.delete(handle);
        focusPromptEditorAtEnd(handle);
      } else {
        controller.view.focus();
      }
    }
    if (!state.destroyed && !controller.view.isDestroyed) {
      notifyPromptEndFocusSync();
    }
  };

  const syncModule = bridgeOptions.promptModule ?? (bridgeOptions.loadPromptModule ? undefined : resolvedModuleCache.get(moduleUrl));
  if (syncModule) {
    mountWithModule(syncModule);
  } else {
    const loader = bridgeOptions.loadPromptModule ?? (() => loadProseMirrorPromptModule(moduleUrl));
    void loader()
      .then(loaded => {
        if (state.destroyed || !isProseMirrorPromptModule(loaded)) return;
        mountWithModule(loaded);
      })
      .catch(error => {
        if (state.destroyed) return;
        bridgeOptions.onLoadError?.(error);
      });
  }

  mountedRuntimeByHandle.set(handle, runtimeRecord);
  canInsertFileMentionByHandle.set(handle, () => {
    const hostCtx = fileMentionHostByElement.get(element);
    return isFileMentionInsertAvailable({
      destroyed: state.destroyed,
      readOnly: mountOptions.readOnly,
      disabled: state.latestDisabled || state.activeController?.getDisabled() === true,
      hasTarget: hostCtx?.hasTarget ? hostCtx.hasTarget() : true,
    });
  });
  return handle;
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
  return {
    createPromptEditor: (mountOptions: PromptEditorMountOptions) => createPromptEditorInstance(mountOptions, bridgeOptions, moduleUrl),
  };
}

let defaultPromptBridge: PromptEditorBridge | null = null;

/**
 * 默认即插即用的 ProseMirror 提示词编辑器挂载工厂（无顶层副作用），
 * 可直接传入 `<PromptComposer createPromptEditor={createProseMirrorPromptEditor} />`。
 *
 * 编辑器焦点、选区与紧凑态联动规范（同步核对原 prompt-editor.js:63,353,376,555,826 与 composer-approval-focus.js:79,114）：
 * - 用户要求（UI-004）：统一称“思考深度”，文案真源位于根目录 display-labels.js 与 settingsModel.ts；
 * - 用户要求切换会话时即使编辑区无内容也将光标焦点放入编辑区；遵循跨端焦点规范：PC 端（Elves 客户端与 PC 网页含窄窗）自动聚焦，
 *   Android App 与纯触屏移动网页不因空输入框自动唤起软键盘；手机版打开侧边会话不聚焦编辑区，PC 右侧同文档侧边面板拥有独立焦点调度；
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

export { buildProseMirrorDoc, normalizeExtractedSnapshot, syncComposerAutocompleteAria };
