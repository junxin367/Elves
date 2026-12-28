import { copyRichContent, copyText, mintClipboardHtml } from "../../../../../packages/elves-ui/src/lib/clipboard";
import { MAX_FILE_MENTIONS, normalizeFileMentionPath, parseFileMentionPath } from "./composerFileMentions";
import type { ProseMirrorEditorViewLike, ProseMirrorPromptController, ProseMirrorPromptModule } from "./prosemirrorPromptHelpers";

export interface PromptContextMenuHostElement extends HTMLElement {
  value?: string;
  selectionStart?: number;
  selectionEnd?: number;
  captureSelectionRange?: () => { readonly pmFrom: number; readonly pmTo: number; readonly collapsed: boolean } | null;
  focusForContextMenu?: (options?: { readonly intent?: "user-edit" | "passive-restore" }) => boolean;
  selectAllContent?: () => boolean;
  setRangeText?: (
    replacement: string,
    start?: number,
    end?: number,
    selectionMode?: SelectionMode,
    options?: {
      readonly pmRange?: { readonly from: number; readonly to: number } | null;
      readonly separateHistory?: boolean;
      readonly syncSource?: string;
      readonly inputType?: string;
      readonly addToHistory?: boolean;
    },
  ) => void;
  handleContextMenuCopy?: (ctx?: {
    readonly snapshot?: { readonly pmRange?: unknown; readonly range?: unknown } | null;
  }) => Promise<{ readonly handled: boolean }>;
  handleContextMenuCut?: (ctx?: {
    readonly snapshot?: { readonly pmRange?: unknown; readonly range?: unknown } | null;
  }) => Promise<{ readonly handled: boolean }>;
}

interface ContextMenuHookDeps {
  readonly getModule: () => ProseMirrorPromptModule | null;
  readonly getController: () => ProseMirrorPromptController | null;
  readonly isDestroyed: () => boolean;
  readonly isReadOnly: () => boolean;
  readonly isDisabled: () => boolean;
}

function readPlainText(pmModule: ProseMirrorPromptModule, doc: unknown): string {
  if (typeof pmModule.docToPlainText === "function") return pmModule.docToPlainText(doc);
  return String(pmModule.extractStateFromDoc(doc).text ?? "");
}

function readPlainOffset(pmModule: ProseMirrorPromptModule, doc: unknown, pos: number, fallback: number): number {
  if (typeof pmModule.pmPosToPlainOffset === "function") return pmModule.pmPosToPlainOffset(doc, pos);
  return fallback;
}

function resolveDocRange(
  element: HTMLElement,
  pmModule: ProseMirrorPromptModule,
  view: ProseMirrorEditorViewLike,
  rangeOverride: unknown,
  requireNonCollapsed: boolean,
): { readonly from: number; readonly to: number } | null {
  if (typeof pmModule.resolvePmDocRange === "function") {
    return pmModule.resolvePmDocRange(element, rangeOverride ?? null, { requireNonCollapsed });
  }
  const override = rangeOverride as { readonly pmFrom?: number; readonly pmTo?: number } | null | undefined;
  const from = typeof override?.pmFrom === "number" ? override.pmFrom : view.state.selection.from;
  const to = typeof override?.pmTo === "number" ? override.pmTo : view.state.selection.to;
  if (requireNonCollapsed && to <= from) return null;
  return { from, to };
}

function buildCutIntegritySignature(pmModule: ProseMirrorPromptModule, doc: unknown): string {
  const extracted = pmModule.extractStateFromDoc(doc);
  return JSON.stringify([
    readPlainText(pmModule, doc),
    (extracted.skills || []).map(item => [item.path || item.name || "", item._offset ?? 0]),
    (extracted.fileMentions || []).map(item => [item.path || "", item.isDir === true, item._offset ?? 0]),
    (extracted.inlineQuotes || []).map(item => [item.id || "", item.text || "", item._offset ?? 0]),
  ]);
}

/**
 * 按 6072e9be6 恢复（LP-0831）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:604-669 & prompt-edit-history.js:92-143。
 * 在 ProseMirror 宿主节点挂载右键菜单所需的选区快照、全选、受控聚焦、单事务区间替换以及富文本复制/剪切钩子。
 */
export function attachProseMirrorContextMenuHooks(element: HTMLElement, deps: ContextMenuHookDeps): void {
  const host = element as PromptContextMenuHostElement;
  const isBlocked = () => {
    const controller = deps.getController();
    return (
      deps.isDestroyed() ||
      host.isConnected === false ||
      deps.isReadOnly() ||
      deps.isDisabled() ||
      !controller ||
      controller.view.isDestroyed ||
      controller.getDisabled()
    );
  };

  Object.defineProperties(host, {
    value: {
      configurable: true,
      get: () => {
        const pmModule = deps.getModule();
        const controller = deps.getController();
        if (!pmModule || !controller || controller.view.isDestroyed) return "";
        return readPlainText(pmModule, controller.view.state.doc);
      },
    },
    selectionStart: {
      configurable: true,
      get: () => {
        const pmModule = deps.getModule();
        const controller = deps.getController();
        if (!pmModule || !controller || controller.view.isDestroyed) return 0;
        const { doc, selection } = controller.view.state;
        return readPlainOffset(pmModule, doc, selection.from, 0);
      },
    },
    selectionEnd: {
      configurable: true,
      get: () => {
        const pmModule = deps.getModule();
        const controller = deps.getController();
        if (!pmModule || !controller || controller.view.isDestroyed) return 0;
        const { doc, selection } = controller.view.state;
        return readPlainOffset(pmModule, doc, selection.to, 0);
      },
    },
  });

  host.captureSelectionRange = () => {
    const pmModule = deps.getModule();
    const controller = deps.getController();
    if (!pmModule || !controller || controller.view.isDestroyed) return null;
    const range = resolveDocRange(host, pmModule, controller.view, null, false);
    if (!range) return null;
    return { pmFrom: range.from, pmTo: range.to, collapsed: range.from === range.to };
  };

  // 为 TextContextMenu 提供受控聚焦钩子，避免右键全选/复制/粘贴/剪切绕过紧凑态焦点守卫。（LP-0831 按 6072e9be6 恢复）
  host.focusForContextMenu = ({ intent = "user-edit" } = {}) => {
    const controller = deps.getController();
    if (deps.isDestroyed() || host.isConnected === false || deps.isDisabled() || !controller || controller.view.isDestroyed || controller.getDisabled()) {
      return false;
    }
    if (typeof host.closest === "function") {
      if (host.closest("[hidden],[inert]")) return false;
      if (intent !== "user-edit" && host.closest(".composer.is-compact-for-approval")) return false;
    }
    if (typeof document !== "undefined" && typeof document.querySelector === "function" && document.querySelector("dialog[open]")) {
      return false;
    }
    controller.view.focus();
    return true;
  };

  host.selectAllContent = () => {
    const pmModule = deps.getModule();
    const controller = deps.getController();
    if (!pmModule || !controller || controller.view.isDestroyed) return false;
    const view = controller.view;
    const doc = view.state.doc as { readonly content?: { readonly size?: number } };
    const docSize = typeof doc?.content?.size === "number" ? doc.content.size : 2;
    const from = typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(doc, 1, 1) : 1;
    const rawEnd = Math.max(1, docSize - 1);
    const to = Math.max(from, typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(doc, rawEnd, -1) : rawEnd);
    const selCtor = view.state.selection.constructor;
    if (typeof selCtor?.create !== "function" || !view.state.tr || typeof view.dispatch !== "function") return false;
    const sel = selCtor.create(doc, from, to);
    view.dispatch(view.state.tr.setSelection(sel).setMeta("addToHistory", false).setMeta("elvesSyncSource", "silent"));
    return true;
  };

  host.setRangeText = (replacement, start, end, selectionMode = "preserve", options = {}) => {
    const pmModule = deps.getModule();
    const controller = deps.getController();
    if (!pmModule || !controller || controller.view.isDestroyed) return;
    const view = controller.view;
    if (typeof pmModule.syncDomSelectionToView === "function") {
      pmModule.syncDomSelectionToView(view, host);
    }
    const doc = view.state.doc;
    const plainLen = readPlainText(pmModule, doc).length;
    const curSel = view.state.selection;
    const first = Math.min(Math.max(0, typeof start === "number" && Number.isFinite(start) ? start : readPlainOffset(pmModule, doc, curSel.from, 0)), plainLen);
    const last = Math.min(Math.max(first, typeof end === "number" && Number.isFinite(end) ? end : readPlainOffset(pmModule, doc, curSel.to, first)), plainLen);

    let rawFrom = curSel.from;
    let rawTo = curSel.to;
    if (options.pmRange && Number.isInteger(options.pmRange.from) && Number.isInteger(options.pmRange.to)) {
      rawFrom = options.pmRange.from;
      rawTo = options.pmRange.to;
    } else if (typeof pmModule.plainOffsetToPmPos === "function") {
      rawFrom = pmModule.plainOffsetToPmPos(doc, first, true);
      rawTo = first === last ? rawFrom : pmModule.plainOffsetToPmPos(doc, last, false);
      if (rawTo < rawFrom) rawTo = rawFrom;
    }

    const from = typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(doc, Math.min(rawFrom, rawTo), 1) : Math.min(rawFrom, rawTo);
    const to =
      rawFrom === rawTo
        ? from
        : Math.max(from, typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(doc, Math.max(rawFrom, rawTo), -1) : Math.max(rawFrom, rawTo));

    if (!view.state.tr || typeof view.state.tr.replaceRange !== "function" || typeof view.dispatch !== "function") return;
    const slice = typeof pmModule.buildPlainTextSlice === "function" ? pmModule.buildPlainTextSlice(replacement) : replacement;
    const tr = view.state.tr.replaceRange(from, to, slice).setMeta("elvesSyncSource", options.syncSource || "programmatic");
    if (options.addToHistory === false) tr.setMeta("addToHistory", false);
    if (options.inputType) tr.setMeta("inputType", options.inputType);

    const nextDoc = tr.doc ?? doc;
    const mappedEndRaw = tr.mapping ? tr.mapping.map(to, 1) : from + replacement.length;
    const mappedStartRaw = tr.mapping ? Math.min(mappedEndRaw, tr.mapping.map(from, -1)) : from;
    const mappedEnd = typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(nextDoc, mappedEndRaw, -1) : mappedEndRaw;
    const mappedStart = typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(nextDoc, mappedStartRaw, 1) : mappedStartRaw;
    const selCtor = curSel.constructor;
    if (typeof selCtor?.create === "function") {
      if (selectionMode === "select") {
        tr.setSelection(selCtor.create(nextDoc, mappedStart, Math.max(mappedStart, mappedEnd)));
      } else if (selectionMode === "start") {
        tr.setSelection(selCtor.create(nextDoc, mappedStart));
      } else if (selectionMode === "end") {
        tr.setSelection(selCtor.create(nextDoc, mappedEnd));
      } else if (tr.mapping) {
        const nextFrom = typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(nextDoc, tr.mapping.map(curSel.from), 1) : curSel.from;
        const nextTo = typeof pmModule.clampInlinePos === "function" ? pmModule.clampInlinePos(nextDoc, tr.mapping.map(curSel.to), -1) : curSel.to;
        tr.setSelection(selCtor.create(nextDoc, nextFrom, Math.max(nextFrom, nextTo)));
      }
    }
    if (options.syncSource === "user" && typeof tr.scrollIntoView === "function") {
      tr.scrollIntoView();
    }
    view.dispatch(tr);
    if (options.separateHistory) controller.closeHistoryGroup();
  };

  host.handleContextMenuCopy = async ({ snapshot } = {}) => {
    const pmModule = deps.getModule();
    const controller = deps.getController();
    if (!pmModule || !controller || controller.view.isDestroyed || typeof pmModule.serializePmRangeForClipboard !== "function") {
      return { handled: false };
    }
    const copyRange = resolveDocRange(host, pmModule, controller.view, snapshot?.pmRange || snapshot?.range, true);
    if (!copyRange) return { handled: false };
    const serialized = pmModule.serializePmRangeForClipboard(controller.view.state.doc, copyRange.from, copyRange.to, { includePlainOnly: true });
    if (!serialized) return { handled: false };
    if (serialized.plainOnly) {
      // 仅选中前置 Goal/Scheduled 徽章而无正文时不覆写用户剪贴板为空串。（LP-0831 按 6072e9be6 恢复）
      if (!serialized.plain) return { handled: true };
      await copyText(serialized.plain);
    } else {
      const mintedHtml = mintClipboardHtml(serialized.html);
      if (mintedHtml) {
        await copyRichContent({ plain: serialized.plain, html: mintedHtml });
      } else if (serialized.plain) {
        await copyText(serialized.plain);
      }
    }
    return { handled: true };
  };

  host.handleContextMenuCut = async ({ snapshot } = {}) => {
    if (isBlocked()) return { handled: true };
    const pmModule = deps.getModule();
    const controller = deps.getController();
    if (!pmModule || !controller || typeof pmModule.serializePmRangeForClipboard !== "function") {
      return { handled: false };
    }
    const view = controller.view;
    // 单一权威 ProseMirror 文档区间：不再依赖 DOM Selection 存活，免疫 HTTP 降级 textarea 破坏选区。（LP-0831 按 6072e9be6 恢复）
    const cutRange = resolveDocRange(host, pmModule, view, snapshot?.pmRange || snapshot?.range, true);
    if (!cutRange) return { handled: false };
    const serialized = pmModule.serializePmRangeForClipboard(view.state.doc, cutRange.from, cutRange.to, { includePlainOnly: true });
    if (!serialized) return { handled: false };

    const beforeDoc = view.state.doc;
    const beforeStart = readPlainOffset(pmModule, beforeDoc, cutRange.from, 0);
    const beforeEnd = readPlainOffset(pmModule, beforeDoc, cutRange.to, beforeStart);
    const beforeSig = buildCutIntegritySignature(pmModule, beforeDoc);
    const mintedHtml = serialized.plainOnly ? null : mintClipboardHtml(serialized.html);
    const copied = mintedHtml
      ? await copyRichContent({ plain: serialized.plain, html: mintedHtml }, { silent: true })
      : serialized.plain
        ? await copyText(serialized.plain, { silent: true })
        : true;
    if (!copied) return { handled: true };
    if (isBlocked() || deps.getController() !== controller) return { handled: true };
    if (buildCutIntegritySignature(pmModule, controller.view.state.doc) !== beforeSig) {
      return { handled: true };
    }
    if (typeof host.focusForContextMenu === "function") {
      host.focusForContextMenu({ intent: "user-edit" });
    }
    if (typeof host.setRangeText === "function") {
      host.setRangeText("", beforeStart, beforeEnd, "start", {
        pmRange: { from: cutRange.from, to: cutRange.to },
        separateHistory: true,
        syncSource: "user",
        inputType: "deleteByCut",
      });
    }
    return { handled: true };
  };
}

export function detachProseMirrorContextMenuHooks(element: HTMLElement): void {
  const host = element as PromptContextMenuHostElement;
  for (const key of [
    "value",
    "selectionStart",
    "selectionEnd",
    "captureSelectionRange",
    "focusForContextMenu",
    "selectAllContent",
    "setRangeText",
    "handleContextMenuCopy",
    "handleContextMenuCut",
  ] as const) {
    if (Object.prototype.hasOwnProperty.call(host, key)) {
      delete host[key];
    }
  }
}

export type FileMentionInsertInput =
  | string
  | {
      readonly path?: string;
      readonly isDir?: boolean;
      readonly isDirHint?: boolean;
      readonly kind?: string;
      readonly projectId?: string;
    }
  | null
  | undefined;

export interface FileMentionInsertOptions {
  readonly focus?: boolean;
  readonly expandApproval?: boolean;
  readonly remember?: boolean;
  readonly silent?: boolean;
}

export type FileMentionInsertResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly isDir: boolean;
      readonly baseName: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly limitReached?: boolean;
    };

export interface PromptFileMentionHostContext {
  readonly hasTarget?: () => boolean;
  readonly isCreating?: () => boolean;
  readonly getCurrentProjectId?: () => string;
  readonly expandApproval?: () => void;
  readonly closeFileMentionMenu?: () => void;
  readonly notify?: (message: string, isError?: boolean) => void;
}

export interface FileMentionInsertAvailability {
  readonly destroyed: boolean;
  readonly readOnly: boolean;
  readonly disabled: boolean;
  readonly hasTarget: boolean;
}

/**
 * 按 6072e9be6 恢复（LP-0475）：旧位置 assets/harness/features/composer/composer-quotes-mentions.js:187-189。
 */
export function isFileMentionInsertAvailable(state: FileMentionInsertAvailability): boolean {
  return !state.destroyed && !state.readOnly && !state.disabled && state.hasTarget;
}

export function formatFileMentionLimitError(maxMentions: number = MAX_FILE_MENTIONS): string {
  return `单条消息最多提及 ${maxMentions} 个工作区文件或目录`;
}

/**
 * 用户选择方案 A：暴露统一工作区文件/目录提及插入入口（供文件树/变更列表右键及外部触发复用），
 * 经 normalizeFileMentionPath 安全校验 + insertPmFileMentionAtCaret 单事务插入，按需展开审批/折叠输入区与聚焦。（LP-0475 按 6072e9be6 恢复）
 * 旧位置：assets/harness/features/composer/composer-quotes-mentions.js:191-254。
 */
export function prepareFileMentionInsertPayload(
  raw: FileMentionInsertInput,
  ctx: FileMentionInsertAvailability & {
    readonly isCreating: boolean;
    readonly currentProjectId: string;
  },
):
  | {
      readonly ok: true;
      readonly payload: { readonly path: string; readonly isDir: boolean; readonly projectId?: string };
      readonly baseName: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    } {
  if (!isFileMentionInsertAvailable(ctx)) {
    return { ok: false, error: "当前会话暂不可插入文件提及" };
  }
  const rawPath = typeof raw === "string" ? raw : (raw?.path ?? "");
  const parsed = parseFileMentionPath(rawPath || "");
  const normalizedPath = normalizeFileMentionPath(parsed.path);
  if (!normalizedPath) {
    return { ok: false, error: "文件路径无效，无法插入" };
  }
  const isDir =
    typeof raw === "object" && raw !== null
      ? Boolean(raw.isDir === true || raw.isDirHint === true || raw.kind === "directory" || raw.kind === "dir" || parsed.isDirHint)
      : Boolean(parsed.isDirHint);
  const explicitProjectId = typeof raw === "object" && raw !== null && typeof raw.projectId === "string" ? raw.projectId.trim().slice(0, 160) : "";
  const mentionProjectId =
    explicitProjectId ||
    (ctx.isCreating
      ? String(ctx.currentProjectId || "")
          .trim()
          .slice(0, 160)
      : "");
  const baseName = normalizedPath.split("/").at(-1) || normalizedPath;
  return {
    ok: true,
    payload: {
      path: normalizedPath,
      isDir,
      ...(mentionProjectId ? { projectId: mentionProjectId } : {}),
    },
    baseName,
  };
}

export { MAX_FILE_MENTIONS };
