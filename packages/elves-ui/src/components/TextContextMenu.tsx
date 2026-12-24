// 正文选区与可编辑输入框的统一 HTML 右键菜单安装器（方案 B：复用 ContextMenu + 右侧快捷键提示）。
// 只在冒泡阶段且未被业务自定义右键菜单消费（!event.defaultPrevented）时接管；
// 手机/Android/触屏环境保留系统原生选字与复制粘贴气泡，普通 Web 浏览器非文本空白区保留浏览器原生右键菜单。

import { useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  type ClipboardImageTarget,
  type CopyImageOptions,
  copyImage,
  copyRichContent,
  copyText,
  readClipboardText,
  serializeRichSkillSelection,
} from "../lib/clipboard";
import { Icon, type IconName } from "../primitives/Icon";
import { showToast } from "../primitives/Toast";
import { installHoverIntentGate } from "../primitives/hoverIntentGate";
import { ContextMenu, type ContextMenuItem, type ContextMenuPoint } from "./ContextMenu";
import { COMPACT_CONTEXT_MENU_MIN_WIDTH, type ContextShortcuts, platformContextShortcuts, shouldYieldToNativeTouchMenu } from "./contextMenuUtils";

const NON_TEXT_INPUT_TYPES = new Set(["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "hidden", "image"]);
const NAVIGATION_ARROW_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
const EXISTING_MENU_SELECTOR =
  ".elves-menu-popup, .ui-popup, .ui-menu, .session-related-menu, .quote-selection-toolbar, .quote-mobile-bar, .quote-preview-popover, [role='menu']";

export interface EditableSelectionSnapshot {
  supportsRange: boolean;
  start: number;
  end: number;
  text: string;
  hasSelection: boolean;
  range: Range | null;
  pmRange?: { collapsed?: boolean; pmFrom?: number; pmTo?: number } | null;
}

export interface CustomEditableHooks {
  value?: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  disabled?: boolean;
  readOnly?: boolean;
  captureSelectionRange?: () => { collapsed?: boolean; pmFrom?: number; pmTo?: number } | null;
  focusForContextMenu?: (options: { intent: "user-edit" | "passive-restore" }) => boolean | undefined;
  selectAllContent?: () => boolean;
  setRangeText?: (replacement: string, start: number, end: number, selectionMode?: SelectionMode, options?: Record<string, unknown>) => void;
  handleContextMenuCut?: (ctx: {
    element: HTMLElement;
    snapshot: EditableSelectionSnapshot;
  }) => Promise<{ handled?: boolean } | null | undefined> | { handled?: boolean } | null | undefined;
  handleContextMenuCopy?: (ctx: {
    element: HTMLElement;
    snapshot: EditableSelectionSnapshot;
  }) => Promise<{ handled?: boolean } | null | undefined> | { handled?: boolean } | null | undefined;
  handleContextMenuPaste?: (ctx: {
    element: HTMLElement;
    snapshot: EditableSelectionSnapshot;
    shortcuts: ContextShortcuts;
  }) => Promise<TextContextPasteHookResult | null | undefined> | TextContextPasteHookResult | null | undefined;
}

export type EditableElement = HTMLElement & CustomEditableHooks;

export interface TextContextPasteHookResult {
  handled?: boolean;
  failed?: boolean;
  text?: string;
}

export interface TextContextQuoteAction {
  label?: string;
  // 按 6072e9be6 恢复（LP-0830）：旧位置 assets/harness/ui/text-context-menu.js:507，允许引用动作指定图标键（默认 quote）。
  icon?: IconName;
  action: () => void | Promise<void>;
}

export interface TextContextMenuOpenRequest {
  label: string;
  items: ReadonlyArray<ContextMenuItem>;
  point: ContextMenuPoint;
  minWidth: number;
  keyboardTrigger: boolean;
  restoreFocusTarget: HTMLElement | null;
}

export interface InstallTextContextMenuOptions {
  /** 监听右键事件的宿主节点（默认 document） */
  root?: EventTarget | null;
  /** 判定是否运行于桌面客户端（默认探测全局 __ELVES_CLIENT__ / __ELVES_LOCAL_INPUTS__ 桥） */
  isDesktopClient?: () => boolean;
  /** 判定是否运行于 Android 容器（默认探测 navigator.userAgent 或 __ELVES_ANDROID__） */
  isAndroidContainer?: () => boolean;
  /** 全局自定义粘贴钩子（例如聊天输入区 #prompt 富文本/图片粘贴接管） */
  onPaste?:
    | ((ctx: {
        element: HTMLElement;
        snapshot: EditableSelectionSnapshot;
        shortcuts: ContextShortcuts;
      }) => Promise<TextContextPasteHookResult | null | undefined> | TextContextPasteHookResult | null | undefined)
    | null;
  /** 可选划词引用动作提供器（OPT-011） */
  getQuoteAction?: ((ctx: { selection: Selection | null; target: HTMLElement | null; rawText: string }) => TextContextQuoteAction | null | undefined) | null;
  /** 外部自定义通知桥（默认走 @elves/ui showToast） */
  notify?: (message: string, isError?: boolean) => void;
  /** 可选受控菜单打开回调（由 GlobalTextContextMenu 或单测消费；未传时自动创建隔离 Portal 挂载 ContextMenu） */
  onOpenMenu?: (request: TextContextMenuOpenRequest) => void;
  /** 可选受控菜单关闭回调 */
  onCloseMenu?: () => void;
}

function defaultIsDesktopClient(): boolean {
  const g = globalThis as Record<string, unknown>;
  const client = g.__ELVES_CLIENT__ as { open?: unknown; openPreview?: unknown } | undefined;
  const localInputs = g.__ELVES_LOCAL_INPUTS__ as { pick?: unknown } | undefined;
  const tauri = g.__TAURI__ as { core?: { invoke?: unknown } } | undefined;
  return (
    typeof client?.open === "function" ||
    typeof client?.openPreview === "function" ||
    typeof localInputs?.pick === "function" ||
    typeof tauri?.core?.invoke === "function"
  );
}

function defaultIsAndroidContainer(): boolean {
  const g = globalThis as Record<string, unknown>;
  if (typeof (g.ElvesAndroid as { readonly postMessage?: unknown } | undefined)?.postMessage === "function") return true;
  if (g.__ELVES_ANDROID__) return true;
  if (typeof document !== "undefined" && document.documentElement?.dataset?.platform === "android") return true;
  if (typeof navigator !== "undefined" && /ElvesAndroid/i.test(navigator.userAgent || "")) return true;
  return false;
}

function emitTextContextNotice(message: string, isError: boolean, notify?: (message: string, isError?: boolean) => void): void {
  if (typeof notify === "function") {
    notify(message, isError);
    return;
  }
  showToast(message, { variant: isError ? "danger" : "default" });
}

function resolveElement(target: EventTarget | null | undefined): HTMLElement | null {
  if (!target || typeof target !== "object") return null;
  const node = target as Node;
  if (node.nodeType === 1) return node as HTMLElement;
  return (node as { parentElement?: HTMLElement | null }).parentElement ?? null;
}

function hasFiniteContextPoint(event: MouseEvent | null | undefined): boolean {
  if (!event || typeof event !== "object") return false;
  const x = event.clientX;
  const y = event.clientY;
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && (x > 0 || y > 0);
}

/**
 * 识别键盘触发的 contextmenu 事件（Shift+F10 / ContextMenu 键）：
 * Chromium / WebView2 派发的 PointerEvent 常带焦点中心非零坐标，但 button === -1 且 pointerType === "" / pointerId === -1；
 * Firefox 与合成测试则常为 (0,0)、(-1,-1) 或缺失坐标。
 */
export function isKeyboardContextMenuEvent(event: MouseEvent | PointerEvent | null | undefined): boolean {
  if (!event || typeof event !== "object") return true;
  const pointerEvent = event as PointerEvent;
  if ((pointerEvent.pointerType === "touch" || pointerEvent.pointerType === "pen") && hasFiniteContextPoint(event)) return false;
  if (event.button === -1) return true;
  if (typeof pointerEvent.pointerType === "string" && pointerEvent.pointerType === "") return true;
  if (typeof pointerEvent.pointerId === "number" && pointerEvent.pointerId === -1) return true;
  return !hasFiniteContextPoint(event);
}

export function findEditableTarget(target: EventTarget | null | undefined): EditableElement | null {
  const node = resolveElement(target);
  if (!node?.closest) return null;
  const field = node.closest("textarea, input") as HTMLInputElement | HTMLTextAreaElement | null;
  if (field) {
    if (field.disabled) return null;
    if (field.tagName === "INPUT" && NON_TEXT_INPUT_TYPES.has(String((field as HTMLInputElement).type || "text").toLowerCase())) {
      return null;
    }
    return field as unknown as EditableElement;
  }
  const editable = node.closest('[contenteditable="true"], [contenteditable=""]') as EditableElement | null;
  if (!editable) return null;
  if (editable.disabled || editable.getAttribute?.("aria-disabled") === "true" || editable.getAttribute?.("contenteditable") === "false") {
    return null;
  }
  return editable;
}

function isTextFormControl(element: EditableElement | null | undefined): boolean {
  return element?.tagName === "INPUT" || element?.tagName === "TEXTAREA";
}

function isPasswordInput(element: EditableElement | null | undefined): boolean {
  return element?.tagName === "INPUT" && String((element as unknown as HTMLInputElement).type || "").toLowerCase() === "password";
}

function isNumberInput(element: EditableElement | null | undefined): boolean {
  return element?.tagName === "INPUT" && String((element as unknown as HTMLInputElement).type || "").toLowerCase() === "number";
}

function isValidNumberReplacement(text: unknown): boolean {
  const trimmed = String(text ?? "").trim();
  return trimmed !== "" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed) && Number.isFinite(Number(trimmed));
}

function tryNativeTextCommand(replacement: string, isDelete: boolean): boolean {
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  try {
    return isDelete ? document.execCommand("delete") === true : document.execCommand("insertText", false, replacement) === true;
  } catch {
    return false;
  }
}

function isReadOnlyEditable(element: EditableElement | null | undefined): boolean {
  return element?.readOnly === true || element?.getAttribute?.("aria-readonly") === "true";
}

function isDisabledEditable(element: EditableElement | null | undefined): boolean {
  if (!element) return true;
  if (element.disabled === true || element.getAttribute?.("aria-disabled") === "true") return true;
  return !isTextFormControl(element) && element.getAttribute?.("contenteditable") === "false";
}

function isBlockedEditable(element: EditableElement | null | undefined): boolean {
  return !element?.isConnected || isReadOnlyEditable(element) || isDisabledEditable(element);
}

function editableHasContent(element: EditableElement | null | undefined): boolean {
  if (!element) return false;
  if (isTextFormControl(element)) return String(element.value ?? "").length > 0;
  if (typeof element.value === "string" && element.value.length > 0) return true;
  if (element.querySelector?.(".inline-skill, .inline-goal, .inline-scheduled")) return true;
  return String(element.textContent || "").length > 0;
}

function captureEditableSelection(element: EditableElement): EditableSelectionSnapshot {
  if (isTextFormControl(element)) {
    let start: number | null = null;
    let end: number | null = null;
    try {
      if (typeof element.selectionStart === "number" && typeof element.selectionEnd === "number") {
        start = element.selectionStart;
        end = element.selectionEnd;
      }
    } catch {}
    if (start != null && end != null) {
      const value = String(element.value ?? "");
      const text = value.slice(start, end);
      return { supportsRange: true, start, end, text, hasSelection: end > start, range: null };
    }
    const text = globalThis.window?.getSelection?.()?.toString() || "";
    return { supportsRange: false, start: 0, end: 0, text, hasSelection: text.length > 0, range: null };
  }

  const selection = globalThis.window?.getSelection?.();
  let range: Range | null = null;
  let text = "";
  let hasSelection = false;
  if (selection?.rangeCount) {
    const current = selection.getRangeAt(0);
    if (element.contains(current.startContainer) && element.contains(current.endContainer)) {
      range = typeof current.cloneRange === "function" ? current.cloneRange() : current;
      text = selection.toString() || "";
      hasSelection = !current.collapsed;
    }
  }
  const pmRange = typeof element.captureSelectionRange === "function" ? element.captureSelectionRange() : null;
  const customRange = typeof element.setRangeText === "function" && typeof element.selectionStart === "number" && typeof element.selectionEnd === "number";
  const start = customRange && typeof element.selectionStart === "number" ? element.selectionStart : 0;
  const end = customRange && typeof element.selectionEnd === "number" ? element.selectionEnd : 0;
  if (!text && customRange && end > start) {
    text = String(element.value ?? "").slice(start, end);
  }
  hasSelection = hasSelection || Boolean(pmRange && !pmRange.collapsed) || (customRange && end > start);
  return { supportsRange: customRange, start, end, text, hasSelection, range, pmRange };
}

function focusEditableTarget(element: EditableElement, intent: "user-edit" | "passive-restore" = "user-edit"): boolean {
  if (typeof element?.focusForContextMenu === "function") {
    return element.focusForContextMenu({ intent }) !== false;
  }
  element?.focus?.({ preventScroll: true });
  return true;
}

function restoreEditableSelection(
  element: EditableElement,
  snapshot: EditableSelectionSnapshot,
  { intent = "user-edit" }: { intent?: "user-edit" | "passive-restore" } = {},
): void {
  if (!focusEditableTarget(element, intent)) return;
  if (isTextFormControl(element)) {
    const inputEl = element as unknown as HTMLInputElement | HTMLTextAreaElement;
    if (snapshot?.supportsRange && typeof inputEl.setSelectionRange === "function") {
      try {
        inputEl.setSelectionRange(snapshot.start, snapshot.end);
      } catch {}
    }
    return;
  }
  if (snapshot?.range) {
    const selection = globalThis.window?.getSelection?.();
    if (selection) {
      try {
        selection.removeAllRanges();
        selection.addRange(typeof snapshot.range.cloneRange === "function" ? snapshot.range.cloneRange() : snapshot.range);
      } catch {}
    }
  }
}

function dispatchInputEvent(element: EditableElement, inputType = "insertText", { canonicalUpdated = false } = {}): void {
  let event: Event | null = null;
  if (typeof globalThis.InputEvent === "function") {
    try {
      event = new globalThis.InputEvent("input", { bubbles: true, inputType });
    } catch {}
  }
  if (!event && typeof globalThis.Event === "function") {
    event = new globalThis.Event("input", { bubbles: true });
  }
  if (event && canonicalUpdated) {
    (event as Event & { _elvesCanonicalUpdated?: boolean })._elvesCanonicalUpdated = true;
  }
  if (event) element.dispatchEvent?.(event);
}

function applyEditableReplacement(
  element: EditableElement,
  snapshot: EditableSelectionSnapshot,
  replacement: string,
  selectionMode: SelectionMode,
  inputType: string,
): void {
  restoreEditableSelection(element, snapshot);
  if (isTextFormControl(element)) {
    const isDelete = selectionMode === "start" && replacement === "";
    // 原生表单控件优先经 document.execCommand（insertText / delete）执行，保留 Chromium/WebView2
    // 原生 Ctrl+Z 撤销栈并兼容不支持 selectionStart 的 <input type="number"> 选区替换；失败再回退。
    if (isNumberInput(element) && !isDelete) {
      const trimmed = String(replacement ?? "").trim();
      if (!isValidNumberReplacement(trimmed)) return;
      if (tryNativeTextCommand(trimmed, false)) return;
      element.value = trimmed;
      dispatchInputEvent(element, inputType);
      return;
    }
    if (tryNativeTextCommand(replacement, isDelete)) return;
    if (snapshot?.supportsRange && typeof element.setRangeText === "function") {
      element.setRangeText(replacement, snapshot.start, snapshot.end, selectionMode);
    } else if (isDelete) {
      const current = String(element.value ?? "");
      if (snapshot?.text && current === snapshot.text) element.value = "";
      else if (snapshot?.text && current.includes(snapshot.text)) element.value = current.replace(snapshot.text, "");
    } else {
      element.value = replacement;
    }
    dispatchInputEvent(element, inputType);
    return;
  }
  if (typeof element.setRangeText === "function" && snapshot?.supportsRange) {
    const pmRange = snapshot.pmRange && Number.isInteger(snapshot.pmRange.pmFrom) ? { from: snapshot.pmRange.pmFrom, to: snapshot.pmRange.pmTo } : null;
    element.setRangeText(replacement, snapshot.start, snapshot.end, selectionMode, {
      pmRange,
      separateHistory: true,
      syncSource: "user",
      inputType,
    });
    if (!pmRange) dispatchInputEvent(element, inputType, { canonicalUpdated: true });
    return;
  }
  const selection = globalThis.window?.getSelection?.();
  if (selection?.rangeCount) {
    const range = selection.getRangeAt(0);
    if (element.contains(range.startContainer) && element.contains(range.endContainer)) {
      range.deleteContents();
      if (replacement) {
        const textNode = document.createTextNode(replacement);
        range.insertNode(textNode);
        range.setStartAfter(textNode);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      dispatchInputEvent(element, inputType);
    }
  }
}

function selectAllEditable(element: EditableElement): void {
  if (!focusEditableTarget(element, "user-edit")) return;
  if (isTextFormControl(element)) {
    const inputEl = element as unknown as HTMLInputElement | HTMLTextAreaElement;
    if (typeof inputEl.select === "function") inputEl.select();
    else if (typeof inputEl.setSelectionRange === "function") {
      try {
        inputEl.setSelectionRange(0, String(inputEl.value ?? "").length);
      } catch {}
    }
    return;
  }
  if (typeof element.selectAllContent === "function" && element.selectAllContent()) {
    if (typeof globalThis.Event === "function") {
      element.dispatchEvent?.(new globalThis.Event("select", { bubbles: true }));
    }
    return;
  }
  const selection = globalThis.window?.getSelection?.();
  if (!selection || typeof document === "undefined" || typeof document.createRange !== "function") return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
  if (typeof globalThis.Event === "function") {
    element.dispatchEvent?.(new globalThis.Event("select", { bubbles: true }));
  }
}

export function selectionContainsPoint(selection: Selection | null | undefined, x: number, y: number, target: EventTarget | null = null): boolean {
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  if (!x && !y) return true;
  const tolerance = 4;
  let checkedRects = false;
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    if (typeof range?.getClientRects === "function") {
      const rects = Array.from(range.getClientRects()).filter(rect => rect && (rect.width > 0 || rect.height > 0));
      if (rects.length) {
        checkedRects = true;
        if (rects.some(rect => x >= rect.left - tolerance && x <= rect.right + tolerance && y >= rect.top - tolerance && y <= rect.bottom + tolerance)) {
          return true;
        }
      }
    }
  }
  if (checkedRects) return false;
  const first = selection.getRangeAt(0);
  if (typeof first?.intersectsNode === "function" && target && typeof target === "object" && "nodeType" in target) {
    try {
      return first.intersectsNode(target as Node);
    } catch {}
  }
  return true;
}

function selectionFallbackPosition(selection: Selection | null | undefined, fallbackTarget: HTMLElement | null): ContextMenuPoint {
  try {
    const rect = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect?.() : null;
    if (rect && (rect.width > 0 || rect.height > 0)) return { x: rect.left, y: rect.bottom + 4 };
  } catch {}
  const rect = fallbackTarget?.getBoundingClientRect?.();
  if (rect) return { x: rect.left, y: rect.bottom + 4 };
  return { x: 16, y: 16 };
}

/**
 * 构建图片媒体统一右键菜单项（对齐原 ui/media-menu.js）：
 * 用户要求三处图片展示都能复制原图；方案 B 紧凑自适应宽度统一下限 112px，消除 4 字文案右侧空白。
 * 允许 image 传入函数，支持 Mermaid 主题切换替换内部 <img> 后仍准确复制当前最新图表。
 */
export function createImageContextMenuItems(
  image: ClipboardImageTarget | (() => ClipboardImageTarget),
  options?: CopyImageOptions,
): ReadonlyArray<ContextMenuItem> {
  return [
    {
      id: "copyImage",
      label: "复制图片",
      icon: <Icon name="copy" size="1em" />,
      onSelect: () => {
        const target = typeof image === "function" ? image() : image;
        if (target) void copyImage(target, options);
      },
    },
  ];
}

/**
 * 安装全局 HTML 方案 B 文本右键菜单（支持可编辑输入框、普通正文选区、#prompt 自定义粘贴钩子与划词引用）。
 * 在普通浏览器非文本/无选区位置不调用 preventDefault()，避免破坏浏览器原生非文本右键菜单。
 */
export function installTextContextMenu({
  root = typeof document !== "undefined" ? document : null,
  isDesktopClient = defaultIsDesktopClient,
  isAndroidContainer = defaultIsAndroidContainer,
  onPaste = null,
  getQuoteAction = null,
  notify,
  onOpenMenu,
  onCloseMenu,
}: InstallTextContextMenuOptions = {}): () => void {
  if (!root || typeof root.addEventListener !== "function") return () => {};

  let portalHost: HTMLDivElement | null = null;
  let portalRoot: Root | null = null;
  let activeStandaloneMenu: TextContextMenuOpenRequest | null = null;

  const renderStandaloneMenu = (request: TextContextMenuOpenRequest | null) => {
    activeStandaloneMenu = request;
    if (typeof document === "undefined" || !document.body) return;
    if (!request && !portalRoot) return;
    if (!portalHost) {
      portalHost = document.createElement("div");
      portalHost.dataset.elvesTextContextMenuHost = "true";
      document.body.append(portalHost);
      portalRoot = createRoot(portalHost);
    }
    portalRoot?.render(
      request ? (
        <ContextMenu
          open
          anchorPoint={request.point}
          items={request.items}
          ariaLabel={request.label}
          minWidth={request.minWidth}
          restoreFocusOnClose={request.keyboardTrigger}
          restoreFocusTarget={request.restoreFocusTarget}
          onOpenChange={nextOpen => {
            if (!nextOpen) renderStandaloneMenu(null);
          }}
        />
      ) : (
        <ContextMenu open={false} items={[]} />
      ),
    );
  };

  const openMenu = (request: TextContextMenuOpenRequest) => {
    if (onOpenMenu) onOpenMenu(request);
    else renderStandaloneMenu(request);
  };

  const closeMenu = () => {
    if (onCloseMenu) onCloseMenu();
    else if (activeStandaloneMenu) renderStandaloneMenu(null);
  };

  const handleContextMenu = (rawEvent: Event) => {
    const event = rawEvent as MouseEvent;
    if (event.defaultPrevented) return;
    const coarseNoHover = typeof window !== "undefined" && window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
    const pointerType = (event as PointerEvent).pointerType ?? null;
    if (
      shouldYieldToNativeTouchMenu({
        isAndroidContainer: isAndroidContainer(),
        pointerType,
        isDesktopClient: isDesktopClient(),
        coarseNoHover,
      })
    ) {
      return;
    }

    const target = resolveElement(event.target);
    // 已打开的公共菜单、会话菜单或划词引用浮层内部不再嵌套打开新的上下文弹层，避免顶掉当前浮层。
    if (target?.closest?.(EXISTING_MENU_SELECTOR)) {
      if (isDesktopClient()) event.preventDefault();
      return;
    }

    const shortcuts = platformContextShortcuts();
    const keyboardTrigger = isKeyboardContextMenuEvent(event);
    const editable = findEditableTarget(target);

    if (editable) {
      event.preventDefault();
      const snapshot = captureEditableSelection(editable);
      const readOnly = isReadOnlyEditable(editable) || isDisabledEditable(editable);
      const password = isPasswordInput(editable);
      const hasContent = editableHasContent(editable);
      const items: ContextMenuItem[] = [
        {
          id: "cut",
          label: "剪切",
          icon: <Icon name="eraser" size="1em" />,
          shortcut: shortcuts.cut,
          ariaKeyShortcuts: shortcuts.cutAria,
          disabled: readOnly || password || !snapshot.hasSelection,
          onSelect: () => {
            void (async () => {
              if (isBlockedEditable(editable) || isPasswordInput(editable)) return;
              if (typeof editable.handleContextMenuCut === "function") {
                const result = await editable.handleContextMenuCut({ element: editable, snapshot });
                if (result?.handled) return;
              }
              if (snapshot.text) {
                const copied = await copyText(snapshot.text, { silent: true, notify });
                if (!copied) return;
              }
              if (isBlockedEditable(editable) || isPasswordInput(editable)) return;
              applyEditableReplacement(editable, snapshot, "", "start", "deleteByCut");
            })();
          },
        },
        {
          id: "copy",
          label: "复制",
          icon: <Icon name="copy" size="1em" />,
          shortcut: shortcuts.copy,
          ariaKeyShortcuts: shortcuts.copyAria,
          disabled: password || !snapshot.hasSelection,
          onSelect: () => {
            void (async () => {
              if (typeof editable.handleContextMenuCopy === "function") {
                const result = await editable.handleContextMenuCopy({ element: editable, snapshot });
                if (result?.handled) return;
              }
              if (!snapshot.text) return;
              restoreEditableSelection(editable, snapshot, { intent: "passive-restore" });
              await copyText(snapshot.text, { notify });
            })();
          },
        },
        {
          id: "paste",
          label: "粘贴",
          icon: <Icon name="file" size="1em" />,
          shortcut: shortcuts.paste,
          ariaKeyShortcuts: shortcuts.pasteAria,
          disabled: readOnly,
          onSelect: () => {
            void (async () => {
              if (isBlockedEditable(editable)) return;
              const hasElementHandler = typeof editable.handleContextMenuPaste === "function";
              if (!hasElementHandler) restoreEditableSelection(editable, snapshot, { intent: "user-edit" });
              const customPaste = hasElementHandler ? editable.handleContextMenuPaste : onPaste;
              if (typeof customPaste === "function") {
                const result = await customPaste({ element: editable, snapshot, shortcuts });
                if (result?.handled) {
                  if (typeof result.text === "string" && result.text !== "" && !isBlockedEditable(editable)) {
                    const normalized = editable.tagName === "INPUT" ? result.text.replace(/[\r\n]+/g, "") : result.text.replace(/\r\n?/g, "\n");
                    // 空剪贴板或归一化后为空串时直接返回，避免误删当前已选文本。
                    if (normalized === "") return;
                    applyEditableReplacement(editable, snapshot, normalized, "end", "insertFromPaste");
                  }
                  return;
                }
                if (result?.failed) {
                  emitTextContextNotice(`无法读取剪贴板，请按 ${shortcuts.paste} 粘贴`, true, notify);
                  return;
                }
              }
              const clip = await readClipboardText();
              if (!clip.ok) {
                emitTextContextNotice(`无法读取剪贴板，请按 ${shortcuts.paste} 粘贴`, true, notify);
                return;
              }
              if (clip.text === "" || isBlockedEditable(editable)) return;
              const normalized = editable.tagName === "INPUT" ? clip.text.replace(/[\r\n]+/g, "") : clip.text.replace(/\r\n?/g, "\n");
              if (normalized === "") return;
              applyEditableReplacement(editable, snapshot, normalized, "end", "insertFromPaste");
            })();
          },
        },
        {
          id: "selectAll",
          label: "全选",
          icon: <Icon name="allSessions" size="1em" />,
          shortcut: shortcuts.selectAll,
          ariaKeyShortcuts: shortcuts.selectAllAria,
          separatorBefore: true,
          disabled: !hasContent,
          onSelect: () => {
            if (!editable.isConnected) return;
            selectAllEditable(editable);
          },
        },
      ];
      const point = keyboardTrigger ? selectionFallbackPosition(globalThis.window?.getSelection?.(), editable) : { x: event.clientX, y: event.clientY };
      openMenu({
        label: "编辑操作",
        items,
        point,
        minWidth: COMPACT_CONTEXT_MENU_MIN_WIDTH,
        keyboardTrigger,
        restoreFocusTarget: editable,
      });
      return;
    }

    const selection = globalThis.window?.getSelection?.() ?? null;
    const rawText = selection?.toString?.() || "";
    const hasMeaningfulText = rawText.replace(/\u200b/g, "").length > 0;
    if (hasMeaningfulText && (keyboardTrigger || selectionContainsPoint(selection, event.clientX, event.clientY, event.target))) {
      event.preventDefault();
      // 历史用户气泡中的 .message-skill 等芯片选区经右键“复制”时同步写入富文本 HTML，保证粘贴回编辑区无损还原。
      const richSkillCopy = selection?.rangeCount ? serializeRichSkillSelection(selection.getRangeAt(0)) : null;
      const quoteAction = typeof getQuoteAction === "function" ? getQuoteAction({ selection, target, rawText }) : null;
      const items: ContextMenuItem[] = [
        ...(quoteAction && typeof quoteAction.action === "function"
          ? [
              {
                id: "quote",
                label: quoteAction.label || "引用到输入框",
                icon: <Icon name={quoteAction.icon || "quote"} size="1em" />,
                onSelect: () => {
                  void quoteAction.action();
                },
              },
            ]
          : []),
        {
          id: "copy",
          label: "复制",
          icon: <Icon name="copy" size="1em" />,
          shortcut: shortcuts.copy,
          ariaKeyShortcuts: shortcuts.copyAria,
          onSelect: () => {
            void (richSkillCopy ? copyRichContent(richSkillCopy, { notify }) : copyText(rawText, { notify }));
          },
        },
      ];
      const point = keyboardTrigger ? selectionFallbackPosition(selection, target) : { x: event.clientX, y: event.clientY };
      openMenu({
        label: "文本操作",
        items,
        point,
        minWidth: COMPACT_CONTEXT_MENU_MIN_WIDTH,
        keyboardTrigger,
        restoreFocusTarget: target,
      });
      return;
    }

    closeMenu();
    if (isDesktopClient()) event.preventDefault();
  };

  root.addEventListener("contextmenu", handleContextMenu);
  return () => {
    root.removeEventListener("contextmenu", handleContextMenu);
    if (portalRoot) {
      portalRoot.unmount();
      portalRoot = null;
    }
    if (portalHost) {
      portalHost.remove();
      portalHost = null;
    }
  };
}

export interface GlobalTextContextMenuProps extends Omit<InstallTextContextMenuOptions, "onOpenMenu" | "onCloseMenu"> {
  /** 是否同时安装 UI-003 输入模态（pointer/keyboard）与 F5 拦截守卫，默认 false（按宿主需要显式开启） */
  installModalityGuards?: boolean;
}

/**
 * 壳层声明式挂载组件：安装全局 HTML 方案 B 文本右键菜单并直接复用 ContextMenu 渲染（零额外独立 React Root）。
 */
export function GlobalTextContextMenu({
  root,
  isDesktopClient,
  isAndroidContainer,
  onPaste,
  getQuoteAction,
  notify,
  installModalityGuards = false,
}: GlobalTextContextMenuProps) {
  const [menuState, setMenuState] = useState<TextContextMenuOpenRequest | null>(null);

  useEffect(() => {
    return installTextContextMenu({
      root,
      isDesktopClient,
      isAndroidContainer,
      onPaste,
      getQuoteAction,
      notify,
      onOpenMenu: request => setMenuState(request),
      onCloseMenu: () => setMenuState(null),
    });
  }, [root, isDesktopClient, isAndroidContainer, onPaste, getQuoteAction, notify]);

  useEffect(() => {
    if (!installModalityGuards) return;
    return installInputModalityAndF5Guards({ listenDocumentPointerdown: true });
  }, [installModalityGuards]);

  return (
    <ContextMenu
      open={Boolean(menuState)}
      anchorPoint={menuState?.point ?? null}
      items={menuState?.items ?? []}
      ariaLabel={menuState?.label ?? "文本操作"}
      minWidth={menuState?.minWidth ?? COMPACT_CONTEXT_MENU_MIN_WIDTH}
      restoreFocusOnClose={menuState?.keyboardTrigger ?? false}
      restoreFocusTarget={menuState?.restoreFocusTarget ?? null}
      onOpenChange={nextOpen => {
        if (!nextOpen) setMenuState(null);
      }}
    />
  );
}

// 用户要求全库统一焦点治理（UI-003 扩展）：仅把键盘导航键视为切入 keyboard 模态，
// 弹窗内打字、按 Enter 或 Esc 不把 pointer 模态误切为 keyboard，从而阻断鼠标点开弹窗/预览/菜单后误亮 :focus-visible 蓝框；
// 供主工作区、独立预览页与代理管理器共用同一套判定与拦截。
export function isTextEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement & { readOnly?: boolean; disabled?: boolean; type?: string };
  if (el.isContentEditable) return true;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA") return !el.readOnly && !el.disabled;
  if (tag === "INPUT") {
    const type = String(el.type || "text").toLowerCase();
    if (NON_TEXT_INPUT_TYPES.has(type)) return false;
    return !el.readOnly && !el.disabled;
  }
  return Boolean(el.closest?.('[contenteditable="true"],[contenteditable=""],.prompt-editor'));
}

export function isKeyboardNavigationKey(event: KeyboardEvent | null | undefined): boolean {
  if (!event || event.isComposing) return false;
  if (event.key === "Tab" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) return true;
  const targetEl = event.target as HTMLElement | null;
  if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === "ArrowDown" && targetEl?.classList?.contains?.("ui-datetime-input")) return true;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if ((event.key === "ArrowUp" || event.key === "ArrowDown") && targetEl?.classList?.contains?.("menu-search")) return true;
  if (NAVIGATION_ARROW_KEYS.has(event.key)) return !isTextEditableTarget(event.target);
  return false;
}

// 用户要求禁用 F5 刷新，仅开放纯 Ctrl+F5 强制刷新（须与桌面端 apps/elves/src-tauri/src/desktop.rs
// 的 WebView2 AcceleratorKeyPressed 拦截规则同步核对）。
export function isBlockedF5Shortcut(event: KeyboardEvent | null | undefined): boolean {
  if (!event) return false;
  const isF5 = event.key === "F5" || event.code === "F5" || event.keyCode === 116;
  if (!isF5) return false;
  return !(event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey);
}

export function blockF5Shortcut(event: KeyboardEvent | null | undefined): boolean {
  if (!isBlockedF5Shortcut(event)) return false;
  event?.preventDefault?.();
  event?.stopImmediatePropagation?.();
  return true;
}

export function markPointerModality(doc: Document | null | undefined = typeof document !== "undefined" ? document : null): void {
  if (doc?.documentElement?.dataset) doc.documentElement.dataset.inputModality = "pointer";
}

export function syncKeyboardModality(
  event: KeyboardEvent | null | undefined,
  doc: Document | null | undefined = typeof document !== "undefined" ? document : null,
): boolean {
  if (blockF5Shortcut(event)) return true;
  if (isKeyboardNavigationKey(event) && doc?.documentElement?.dataset) {
    doc.documentElement.dataset.inputModality = "keyboard";
  }
  return false;
}

export interface InputModalityGuardOptions {
  win?: EventTarget | null;
  doc?: Document | null;
  listenDocumentPointerdown?: boolean;
}

export function installInputModalityAndF5Guards({
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
  listenDocumentPointerdown = false,
}: InputModalityGuardOptions = {}): () => void {
  const onPointer = () => markPointerModality(doc);
  const onKeydown = (event: Event) => {
    syncKeyboardModality(event as KeyboardEvent, doc);
  };
  // 在 window 捕获阶段优先监听（主页面同时监听 document 捕获阶段）：避免挂在 window 捕获阶段的组件调用
  // stopPropagation() 后阻断模态更新；同时挂载 300ms 悬停意图与滚动防误触门禁（按 Document 引用计数共享）。
  const disposeHoverIntentGate = installHoverIntentGate({ win, doc });
  win?.addEventListener?.("pointerdown", onPointer, { capture: true });
  win?.addEventListener?.("keydown", onKeydown, { capture: true });
  if (listenDocumentPointerdown) doc?.addEventListener?.("pointerdown", onPointer, { capture: true });
  return () => {
    disposeHoverIntentGate();
    win?.removeEventListener?.("pointerdown", onPointer, { capture: true });
    win?.removeEventListener?.("keydown", onKeydown, { capture: true });
    if (listenDocumentPointerdown) doc?.removeEventListener?.("pointerdown", onPointer, { capture: true });
  };
}
