// 正文选区与可编辑输入框的统一 HTML 右键菜单（方案 B：.thread-row-popup + 右侧快捷键提示）。
// 只在冒泡阶段且未被业务自定义右键菜单消费（!event.defaultPrevented）时接管；
// 手机/触屏环境保留系统原生选字与复制粘贴气泡，不干扰移动端交互。

import { isAndroidContainer } from "../platform.js";
import { copyRichContent, copyText, readClipboardText, serializeRichSkillSelection } from "./clipboard.js";
import { COMPACT_CONTEXT_MENU_MIN_WIDTH } from "./menu-parts.js";
import { notice } from "./notice.js";
import { activePopup, closePopup, isKeyboardContextMenuEvent, openPopup } from "./popup.js";

const NON_TEXT_INPUT_TYPES = new Set(["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "hidden", "image"]);

function defaultIsDesktopClient() {
  return (
    typeof globalThis.__ELVES_CLIENT__?.open === "function" ||
    typeof globalThis.__ELVES_CLIENT__?.openPreview === "function" ||
    typeof globalThis.__ELVES_LOCAL_INPUTS__?.pick === "function"
  );
}

function isTouchOnlyContext(event, isDesktopClient) {
  if (isAndroidContainer()) return true;
  if (event?.pointerType === "touch") return true;
  if (isDesktopClient()) return false;
  return globalThis.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
}

export function platformContextShortcuts(navigatorObj = globalThis.navigator) {
  const platform = navigatorObj?.userAgentData?.platform || navigatorObj?.platform || "";
  const mac = /Mac/i.test(platform);
  return mac
    ? {
        cut: "⌘X",
        copy: "⌘C",
        paste: "⌘V",
        selectAll: "⌘A",
        cutAria: "Meta+X",
        copyAria: "Meta+C",
        pasteAria: "Meta+V",
        selectAllAria: "Meta+A",
      }
    : {
        cut: "Ctrl+X",
        copy: "Ctrl+C",
        paste: "Ctrl+V",
        selectAll: "Ctrl+A",
        cutAria: "Control+X",
        copyAria: "Control+C",
        pasteAria: "Control+V",
        selectAllAria: "Control+A",
      };
}

function resolveElement(target) {
  if (!target) return null;
  if (target.nodeType === 1) return target;
  return target.parentElement || null;
}

export function findEditableTarget(target) {
  const node = resolveElement(target);
  if (!node?.closest) return null;
  const field = node.closest("textarea, input");
  if (field) {
    if (field.disabled) return null;
    if (field.tagName === "INPUT" && NON_TEXT_INPUT_TYPES.has(String(field.type || "text").toLowerCase())) {
      return null;
    }
    return field;
  }
  const editable = node.closest('[contenteditable="true"], [contenteditable=""]');
  if (!editable) return null;
  if (editable.disabled || editable.getAttribute?.("aria-disabled") === "true" || editable.getAttribute?.("contenteditable") === "false") {
    return null;
  }
  return editable;
}

function isTextFormControl(element) {
  return element?.tagName === "INPUT" || element?.tagName === "TEXTAREA";
}

function isPasswordInput(element) {
  return element?.tagName === "INPUT" && String(element.type || "").toLowerCase() === "password";
}

function isNumberInput(element) {
  return element?.tagName === "INPUT" && String(element.type || "").toLowerCase() === "number";
}

function isValidNumberReplacement(text) {
  const trimmed = String(text ?? "").trim();
  return trimmed !== "" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed) && Number.isFinite(Number(trimmed));
}

function tryNativeTextCommand(replacement, isDelete) {
  if (typeof document?.execCommand !== "function") return false;
  try {
    return isDelete ? document.execCommand("delete") === true : document.execCommand("insertText", false, replacement) === true;
  } catch {
    return false;
  }
}

function isReadOnlyEditable(element) {
  return element?.readOnly === true || element?.getAttribute?.("aria-readonly") === "true";
}

function isDisabledEditable(element) {
  if (!element) return true;
  if (element.disabled === true || element.getAttribute?.("aria-disabled") === "true") return true;
  return !isTextFormControl(element) && element.getAttribute?.("contenteditable") === "false";
}

function isBlockedEditable(element) {
  return !element?.isConnected || isReadOnlyEditable(element) || isDisabledEditable(element);
}

function editableHasContent(element) {
  if (isTextFormControl(element)) return String(element.value ?? "").length > 0;
  if (typeof element?.value === "string" && element.value.length > 0) return true;
  if (element?.querySelector?.(".inline-skill, .inline-goal, .inline-scheduled")) return true;
  return String(element?.textContent || "").length > 0;
}

function captureEditableSelection(element) {
  if (isTextFormControl(element)) {
    let start = null,
      end = null;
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
  let range = null,
    text = "",
    hasSelection = false;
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
  const start = customRange ? element.selectionStart : 0;
  const end = customRange ? element.selectionEnd : 0;
  if (!text && customRange && end > start) {
    text = String(element.value ?? "").slice(start, end);
  }
  hasSelection = hasSelection || Boolean(pmRange && !pmRange.collapsed) || (customRange && end > start);
  return { supportsRange: customRange, start, end, text, hasSelection, range, pmRange };
}

function focusEditableTarget(element, intent = "user-edit") {
  if (typeof element?.focusForContextMenu === "function") {
    return element.focusForContextMenu({ intent }) !== false;
  }
  element?.focus?.({ preventScroll: true });
  return true;
}

function restoreEditableSelection(element, snapshot, { intent = "user-edit" } = {}) {
  if (!focusEditableTarget(element, intent)) return;
  if (isTextFormControl(element)) {
    if (snapshot?.supportsRange && typeof element.setSelectionRange === "function") {
      try {
        element.setSelectionRange(snapshot.start, snapshot.end);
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

function dispatchInputEvent(element, inputType = "insertText", { canonicalUpdated = false } = {}) {
  let event = null;
  if (typeof globalThis.InputEvent === "function") {
    try {
      event = new globalThis.InputEvent("input", { bubbles: true, inputType });
    } catch {}
  }
  if (!event && typeof globalThis.Event === "function") {
    event = new globalThis.Event("input", { bubbles: true });
  }
  // 仅当调用方刚通过 setRangeText 同步更新了 #prompt 的规范文本时显式标注，避免 shell.js 把原生 Ctrl+X/粘贴误判为可还原规范文本。
  if (event && canonicalUpdated) event._elvesCanonicalUpdated = true;
  if (event) element.dispatchEvent?.(event);
}

function applyEditableReplacement(element, snapshot, replacement, selectionMode, inputType) {
  restoreEditableSelection(element, snapshot);
  if (isTextFormControl(element)) {
    const isDelete = selectionMode === "start" && replacement === "";
    // 原生表单控件优先经 document.execCommand（insertText / delete）执行，保留 Chromium/WebView2
    // 原生 Ctrl+Z 撤销栈并兼容不支持 selectionStart 的 <input type="number"> 选区替换；失败再回退。
    if (isNumberInput(element) && !isDelete) {
      const trimmed = String(replacement ?? "").trim();
      if (!isValidNumberReplacement(trimmed)) return;
      if (tryNativeTextCommand(trimmed, false)) return;
      // 不支持 selectionStart 且 execCommand 不可用时整值覆盖合法数字，避免旧值与粘贴值拼接（如 950 -> 950800）。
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

function selectAllEditable(element) {
  if (!focusEditableTarget(element, "user-edit")) return;
  if (isTextFormControl(element)) {
    if (typeof element.select === "function") element.select();
    else if (typeof element.setSelectionRange === "function") {
      try {
        element.setSelectionRange(0, String(element.value ?? "").length);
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
  if (!selection || typeof document.createRange !== "function") return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
  if (typeof globalThis.Event === "function") {
    element.dispatchEvent?.(new globalThis.Event("select", { bubbles: true }));
  }
}

export function selectionContainsPoint(selection, x, y, target = null) {
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  if (!x && !y) return true;
  const tolerance = 4;
  let checkedRects = false;
  for (let index = 0; index < selection.rangeCount; index++) {
    const range = selection.getRangeAt(index);
    if (typeof range?.getClientRects === "function") {
      const rects = [...range.getClientRects()].filter(rect => rect && (rect.width > 0 || rect.height > 0));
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
  if (typeof first?.intersectsNode === "function" && target) {
    try {
      return first.intersectsNode(target);
    } catch {}
  }
  return true;
}

function selectionFallbackPosition(selection, fallbackTarget) {
  try {
    const rect = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect?.() : null;
    if (rect && (rect.width > 0 || rect.height > 0)) return { x: rect.left, y: rect.bottom + 4 };
  } catch {}
  const rect = fallbackTarget?.getBoundingClientRect?.();
  if (rect) return { x: rect.left, y: rect.bottom + 4 };
  return { x: 16, y: 16 };
}

function createContextAnchor(target, { label, menuOptions, skipAnchorBounds = false }) {
  const hostElement = resolveElement(target) || document.body;
  return {
    get isConnected() {
      return hostElement ? hostElement.isConnected !== false : true;
    },
    get hidden() {
      return !!hostElement?.hidden;
    },
    disabled: false,
    popupLabel: label,
    // 用户选定方案 B：沿用 .thread-row-popup 公共菜单样式与 112px 紧凑自适应宽度。
    popupClassName: "text-context-popup thread-row-popup",
    popupWidth: COMPACT_CONTEXT_MENU_MIN_WIDTH,
    popupAutoWidth: true,
    popupManagesAria: false,
    popupPreserveSelection: true,
    popupRestoreFocus: false,
    popupSkipAnchorBounds: skipAnchorBounds,
    menuOptions,
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
    closest: selector => hostElement?.closest?.(selector) || null,
    getBoundingClientRect: () => hostElement?.getBoundingClientRect?.() || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    // 右键菜单打开后左键点击正文或输入框自身应立即收起弹层，因此锚点不吞掉外部点击检测。
    contains: () => false,
    focus: options =>
      typeof hostElement?.focusForContextMenu === "function" ? hostElement.focusForContextMenu({ intent: "passive-restore" }) : hostElement?.focus?.(options),
  };
}

export function installTextContextMenu({ root = document, isDesktopClient = defaultIsDesktopClient, onPaste = null, getQuoteAction = null } = {}) {
  const handleContextMenu = event => {
    if (event.defaultPrevented) return;
    if (isTouchOnlyContext(event, isDesktopClient)) return;
    const target = resolveElement(event.target);
    // 已打开的公共菜单、会话菜单或划词引用浮层内部不再嵌套打开新的上下文弹层，避免顶掉当前浮层。
    if (target?.closest?.(".ui-popup, .ui-menu, .session-related-menu, .quote-selection-toolbar, .quote-mobile-bar, .quote-preview-popover")) {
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
      const anchor = createContextAnchor(editable, {
        label: "编辑操作",
        menuOptions: [
          {
            value: "cut",
            label: "剪切",
            icon: "eraser",
            shortcut: shortcuts.cut,
            ariaKeyShortcuts: shortcuts.cutAria,
            disabled: readOnly || password || !snapshot.hasSelection,
            action: async () => {
              if (isBlockedEditable(editable) || isPasswordInput(editable)) return;
              if (typeof editable.handleContextMenuCut === "function") {
                const result = await editable.handleContextMenuCut({ element: editable, snapshot });
                if (result?.handled) return;
              }
              if (snapshot.text) {
                const copied = await copyText(snapshot.text, { silent: true });
                if (!copied) return;
              }
              if (isBlockedEditable(editable) || isPasswordInput(editable)) return;
              applyEditableReplacement(editable, snapshot, "", "start", "deleteByCut");
            },
          },
          {
            value: "copy",
            label: "复制",
            icon: "copy",
            shortcut: shortcuts.copy,
            ariaKeyShortcuts: shortcuts.copyAria,
            disabled: password || !snapshot.hasSelection,
            action: async () => {
              if (typeof editable.handleContextMenuCopy === "function") {
                const result = await editable.handleContextMenuCopy({ element: editable, snapshot });
                if (result?.handled) return;
              }
              if (!snapshot.text) return;
              restoreEditableSelection(editable, snapshot, { intent: "passive-restore" });
              await copyText(snapshot.text);
            },
          },
          {
            value: "paste",
            label: "粘贴",
            icon: "document",
            shortcut: shortcuts.paste,
            ariaKeyShortcuts: shortcuts.pasteAria,
            disabled: readOnly,
            action: async () => {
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
                  notice(`无法读取剪贴板，请按 ${shortcuts.paste} 粘贴`, true);
                  return;
                }
              }
              const clip = await readClipboardText();
              if (!clip.ok) {
                notice(`无法读取剪贴板，请按 ${shortcuts.paste} 粘贴`, true);
                return;
              }
              if (clip.text === "" || isBlockedEditable(editable)) return;
              const normalized = editable.tagName === "INPUT" ? clip.text.replace(/[\r\n]+/g, "") : clip.text.replace(/\r\n?/g, "\n");
              if (normalized === "") return;
              applyEditableReplacement(editable, snapshot, normalized, "end", "insertFromPaste");
            },
          },
          {
            value: "selectAll",
            label: "全选",
            icon: "allSessions",
            shortcut: shortcuts.selectAll,
            ariaKeyShortcuts: shortcuts.selectAllAria,
            separatorBefore: true,
            disabled: !hasContent,
            action: () => {
              if (!editable.isConnected) return;
              selectAllEditable(editable);
            },
          },
        ],
      });
      const position = keyboardTrigger ? selectionFallbackPosition(globalThis.window?.getSelection?.(), editable) : { x: event.clientX, y: event.clientY };
      openPopup(anchor, {
        position,
        focus: keyboardTrigger,
        managesAria: false,
        preserveSelection: true,
        // 键盘 Shift+F10 / ContextMenu 打开时焦点已迁入菜单，按 Esc 关闭须回焦编辑框避免焦点跌落至 document.body；指针右键不回焦。
        restoreFocus: keyboardTrigger,
      });
      return;
    }

    const selection = globalThis.window?.getSelection?.();
    const rawText = selection?.toString?.() || "";
    const hasMeaningfulText = rawText.replace(/\u200b/g, "").length > 0;
    if (hasMeaningfulText && (keyboardTrigger || selectionContainsPoint(selection, event.clientX, event.clientY, event.target))) {
      event.preventDefault();
      // 历史用户气泡中的 .message-skill 选区经右键“复制”时同步写入 data-skill-* HTML，保证桌面端粘贴回 Codex 编辑区无损还原。
      const richSkillCopy = selection?.rangeCount ? serializeRichSkillSelection(selection.getRangeAt(0)) : null;
      const quoteAction = typeof getQuoteAction === "function" ? getQuoteAction({ selection, target, rawText }) : null;
      const menuOptions = [
        ...(quoteAction && typeof quoteAction.action === "function"
          ? [
              {
                value: "quote",
                label: quoteAction.label || "引用到输入框",
                icon: quoteAction.icon || "quote",
                action: () => quoteAction.action(),
              },
            ]
          : []),
        {
          value: "copy",
          label: "复制",
          icon: "copy",
          shortcut: shortcuts.copy,
          ariaKeyShortcuts: shortcuts.copyAria,
          action: () => void (richSkillCopy ? copyRichContent(richSkillCopy) : copyText(rawText)),
        },
      ];
      const anchor = createContextAnchor(target || document.body, {
        label: "文本操作",
        skipAnchorBounds: true,
        menuOptions,
      });
      const position = keyboardTrigger ? selectionFallbackPosition(selection, target) : { x: event.clientX, y: event.clientY };
      openPopup(anchor, {
        position,
        focus: keyboardTrigger,
        managesAria: false,
        preserveSelection: true,
        restoreFocus: keyboardTrigger,
      });
      return;
    }

    if (activePopup) closePopup();
    if (isDesktopClient()) event.preventDefault();
  };

  root.addEventListener("contextmenu", handleContextMenu);
  return () => root.removeEventListener("contextmenu", handleContextMenu);
}

const NAVIGATION_ARROW_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

// 用户要求全库统一焦点治理（UI-003 扩展）：仅把键盘导航键视为切入 keyboard 模态，
// 弹窗内打字、按 Enter 或 Esc 不把 pointer 模态误切为 keyboard，从而阻断鼠标点开弹窗/预览/菜单后误亮 :focus-visible 蓝框；
// 供主页面 global-input.js 与独立预览页 workspace-preview.js 共用同一套判定与拦截。
export function isTextEditableTarget(target) {
  if (!target || typeof target !== "object") return false;
  if (target.isContentEditable) return true;
  const tag = typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA") return !target.readOnly && !target.disabled;
  if (tag === "INPUT") {
    const type = String(target.type || "text").toLowerCase();
    if (NON_TEXT_INPUT_TYPES.has(type)) return false;
    return !target.readOnly && !target.disabled;
  }
  return !!target.closest?.('[contenteditable="true"],[contenteditable=""],.prompt-editor');
}

export function isKeyboardNavigationKey(event) {
  if (!event || event.isComposing) return false;
  if (event.key === "Tab" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) return true;
  if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === "ArrowDown" && event.target?.classList?.contains?.("ui-datetime-input")) return true;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if ((event.key === "ArrowUp" || event.key === "ArrowDown") && event.target?.classList?.contains?.("menu-search")) return true;
  if (NAVIGATION_ARROW_KEYS.has(event.key)) return !isTextEditableTarget(event.target);
  return false;
}

// 用户要求禁用 F5 刷新，仅开放纯 Ctrl+F5 强制刷新（须与桌面端 apps/elves/src-tauri/src/desktop.rs
// 的 WebView2 AcceleratorKeyPressed 拦截规则同步核对）。
export function isBlockedF5Shortcut(event) {
  if (!event) return false;
  const isF5 = event.key === "F5" || event.code === "F5" || event.keyCode === 116;
  if (!isF5) return false;
  return !(event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey);
}

export function blockF5Shortcut(event) {
  if (!isBlockedF5Shortcut(event)) return false;
  event.preventDefault?.();
  event.stopImmediatePropagation?.();
  return true;
}

export function markPointerModality(doc = document) {
  if (doc?.documentElement?.dataset) doc.documentElement.dataset.inputModality = "pointer";
}

export function syncKeyboardModality(event, doc = document) {
  if (blockF5Shortcut(event)) return true;
  if (isKeyboardNavigationKey(event) && doc?.documentElement?.dataset) {
    doc.documentElement.dataset.inputModality = "keyboard";
  }
  return false;
}

export function installInputModalityAndF5Guards({ win = window, doc = document, listenDocumentPointerdown = false } = {}) {
  const onPointer = () => markPointerModality(doc);
  const onKeydown = event => {
    syncKeyboardModality(event, doc);
  };
  // 在 window 捕获阶段优先监听（主页面同时监听 document 捕获阶段）：避免挂在 window 捕获阶段的组件调用
  // stopPropagation() 后阻断模态更新；保留可选链以兼容未模拟 window.addEventListener 的轻量单测上下文。
  win?.addEventListener?.("pointerdown", onPointer, { capture: true });
  win?.addEventListener?.("keydown", onKeydown, { capture: true });
  if (listenDocumentPointerdown) doc?.addEventListener?.("pointerdown", onPointer, { capture: true });
}
