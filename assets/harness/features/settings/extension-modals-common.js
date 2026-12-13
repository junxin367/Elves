// 跨实例统一扩展弹窗（MCP 与 Skills 共用）的表单字段工具与弹窗外壳。
// 严格复用 assets/harness/ui/* 公共组件；各业务弹窗仅传入自身字段定义、校验与提交回调。

import { createBadge } from "../../ui/badge.js";
import { createButton, setButtonLabel, setButtonLoading } from "../../ui/button.js";
import { createCheckbox } from "../../ui/checkbox.js";
import { copyText } from "../../ui/clipboard.js";
import { confirmAction, createModalDialog } from "../../ui/dialog.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { instanceDisplayLabel } from "./extension-matrix-model.js";

export function normalizeReturnFocus(target) {
  if (typeof target === "function") return target;
  return target ? () => target : null;
}

export function createReservedError() {
  const node = element("div", "mcp-field-error");
  node.setAttribute("role", "alert");
  node.setAttribute("aria-live", "polite");
  return node;
}

// 用户要求：去除 MCP 与 Skill 弹窗底部多余的空错误占位元素（KV/正文校验槽与表单提交错误槽），
// 无错误时不得在底部常驻空 DOM 或产生额外留白；仅在触发校验、读取或提交错误时按需挂载显示，清除后立即移除。
export function createDynamicError(extraClass = "") {
  const node = createReservedError();
  if (extraClass) node.classList.add(extraClass);
  return node;
}

export function setDynamicError(container, errorEl, message, { scrollIntoView = false } = {}) {
  const text = String(message || "");
  errorEl.textContent = text;
  if (text) {
    if (errorEl.parentElement !== container) container.append(errorEl);
    if (scrollIntoView) errorEl.scrollIntoView?.({ block: "nearest" });
  } else {
    errorEl.remove();
  }
}

export function setFieldError(inputEl, errorEl, message) {
  const text = String(message || "");
  errorEl.textContent = text;
  if (inputEl) {
    if (text) inputEl.setAttribute("aria-invalid", "true");
    else inputEl.removeAttribute("aria-invalid");
  }
}

export function clearFieldError(inputEl, errorEl, onClear = null) {
  if (errorEl.textContent) errorEl.textContent = "";
  inputEl?.removeAttribute("aria-invalid");
  onClear?.();
}

export function bindInputValue(inputEl, onChange) {
  inputEl.addEventListener("input", () => onChange(inputEl.value));
  return inputEl;
}

// 用户已确认 R24-Q3：表单标签统一使用 span（避免无 for 的孤立 label）。
export function createFieldSlot({ label, required = false, hint = "", control, errorNode = null }) {
  const group = element("div", "mcp-form-field");
  const head = element("div", "mcp-form-label-row");
  const lbl = element("span", "mcp-form-label", label);
  if (required) lbl.append(element("span", "mcp-form-required", " *"));
  head.append(lbl);
  if (hint) head.append(element("span", "mcp-form-hint", hint));
  group.append(head, control);
  if (errorNode) group.append(errorNode);
  return group;
}

// 用户已确认 R24-Q2：新建模式离线实例芯片统一带 .mcp-modal-brand-icon 品牌图标、可见“离线”徽章及悬停错误提示。
export function createTargetInstancesField({ label, hint = "", instances = [], selectedIds, ariaLabelForInstance }) {
  const group = element("div", "mcp-form-field");
  const head = element("div", "mcp-form-label-row");
  head.append(element("span", "mcp-form-label", label));
  if (hint) head.append(element("span", "mcp-form-hint", hint));
  const grid = element("div", "mcp-modal-inst-grid");
  for (const inst of instances) {
    const chip = element("label", `mcp-modal-inst-chip${inst.available ? "" : " is-disabled"}`);
    const cb = createCheckbox({
      checked: selectedIds.has(inst.id),
      disabled: !inst.available,
      ariaLabel: ariaLabelForInstance(inst),
      onChange: checked => {
        if (checked) selectedIds.add(inst.id);
        else selectedIds.delete(inst.id);
      },
    });
    const glyph = icon(inst.backend);
    glyph.classList.add("mcp-modal-brand-icon");
    chip.append(cb, glyph, element("span", "", instanceDisplayLabel(inst)));
    if (!inst.available) {
      chip.title = inst.error || "实例离线";
      chip.append(createBadge({ label: "离线", variant: "warning", size: "sm" }));
    }
    grid.append(chip);
  }
  group.append(head, grid);
  return group;
}

export function createInstanceSourceChips(sourceIds = [], instMap = new Map()) {
  const wrap = element("div", "mcp-import-sources");
  for (const instId of sourceIds) {
    const inst = instMap.get(instId);
    const chip = element("span", "mcp-import-source-chip");
    if (inst) {
      chip.append(icon(inst.backend), element("span", "", instanceDisplayLabel(inst)));
    } else {
      chip.textContent = instId;
    }
    wrap.append(chip);
  }
  return wrap;
}

export function initialEnabledInstanceSet(instances = [], item = null, isEdit = false) {
  return new Set(isEdit ? instances.filter(i => item?.enabled?.[i.id]).map(i => i.id) : instances.filter(i => i.available && !i.isWsl).map(i => i.id));
}

export function serializeDraftSignature(draft) {
  return JSON.stringify({
    ...draft,
    enabledInstances: [...(draft?.enabledInstances || [])].sort(),
  });
}

export function createImportSelectionCheckbox({ item, ariaLabel, selected, isImporting, registerControl, syncFoot }) {
  const cb = createCheckbox({
    checked: selected.has(item.id),
    ariaLabel,
    onChange: checked => {
      if (isImporting()) return;
      if (checked) selected.set(item.id, item);
      else selected.delete(item.id);
      syncFoot();
    },
  });
  registerControl(cb);
  return cb;
}

/**
 * 统一的新增/编辑表单弹窗外壳（遵循 DESIGN.md：表单弹窗禁点遮罩关闭、未保存关闭二次确认、
 * 底部提交错误按需挂载避免空占位留白）。
 */
export function createExtensionFormModal({
  title,
  subtitle,
  dialogClassName = "mcp-modal-dialog",
  discardMessage = "当前表单内容尚未保存，关闭后修改将丢失。",
  confirmLabel,
  busyLabel,
  initialSaveDisabled = false,
  canDiscardWithoutConfirm,
  isSubmitBlocked = null,
  validateAndBuild,
  onSave,
  onClose = null,
  returnFocus = null,
}) {
  let saving = false;
  let forceClosing = false;
  let closed = false;

  const modal = createModalDialog({
    title,
    subtitle,
    className: dialogClassName,
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: false,
    returnFocus: normalizeReturnFocus(returnFocus),
    onClose: detail => {
      closed = true;
      return onClose?.(detail);
    },
    canClose: () => !saving,
    onRequestClose: async reason => {
      if (saving) return;
      if (forceClosing || canDiscardWithoutConfirm()) {
        modal.close(reason);
        return;
      }
      const confirmed = await confirmAction("放弃未保存的修改？", discardMessage, "放弃并关闭", true);
      if (confirmed) {
        forceClosing = true;
        modal.close(reason);
      }
    },
  });

  const formError = createDynamicError("mcp-modal-submit-error");
  const setFormError = (message, opts) => setDynamicError(modal.body, formError, message, opts);

  const cancelBtn = createButton({
    label: "取消",
    variant: "secondary",
    size: "md",
    onClick: () => modal.requestClose("cancel"),
  });
  const saveBtn = createButton({
    label: confirmLabel,
    variant: "primary",
    size: "md",
    disabled: initialSaveDisabled,
    onClick: async () => {
      if (saving || isSubmitBlocked?.()) return;
      const result = validateAndBuild();
      if (!result?.valid) {
        const firstInvalid = modal.body.querySelector("[aria-invalid='true']");
        if (firstInvalid) firstInvalid.focus();
        else result?.fallbackErrorEl?.scrollIntoView?.({ block: "nearest" });
        return;
      }

      saving = true;
      setFormError("");
      cancelBtn.disabled = true;
      setButtonLoading(saveBtn, true, { busyLabel });
      try {
        await onSave(result.payload);
        if (!closed) {
          forceClosing = true;
          modal.close("saved");
        }
      } catch (error) {
        if (!closed) {
          setFormError(error?.message || "保存失败，请核对后重试", { scrollIntoView: true });
        }
      } finally {
        saving = false;
        if (!closed) {
          cancelBtn.disabled = false;
          setButtonLoading(saveBtn, false);
        }
      }
    },
  });

  modal.foot.append(cancelBtn, saveBtn);
  return {
    modal,
    cancelBtn,
    saveBtn,
    setFormError,
    isClosed: () => closed,
  };
}

/**
 * 统一的「从实例导入」批量导入弹窗外壳：
 * 用户已确认 R24-Q3：MCP 与 Skills 统一在导入进行中禁用全部条目控件、添加 `.is-importing` 并做 `closed` 守卫；
 * 底栏计数布局按 splitFooter 各自保持原样。
 */
export function createExtensionImportModal({
  title,
  subtitle,
  emptyText,
  discovered = [],
  initialSelected,
  renderItem,
  buildPayloadItem,
  onImport,
  onClose = null,
  returnFocus = null,
  splitFooter = false,
  fallbackError = "导入失败，请重试",
}) {
  const selected = initialSelected instanceof Map ? initialSelected : new Map();
  let importing = false;
  let closed = false;
  const itemControls = [];

  const modal = createModalDialog({
    title,
    subtitle,
    className: "mcp-modal-dialog",
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: false,
    returnFocus: normalizeReturnFocus(returnFocus),
    onClose: detail => {
      closed = true;
      return onClose?.(detail);
    },
    canClose: () => !importing,
  });

  const errorNode = createDynamicError("mcp-modal-submit-error");
  const setImportError = (message, opts) => setDynamicError(modal.body, errorNode, message, opts);

  const listWrap = element("div", "mcp-import-list");
  const countText = splitFooter ? element("span", "mcp-import-foot-count") : null;
  const cancelBtn = createButton({
    label: "关闭",
    variant: "secondary",
    size: "md",
    onClick: () => modal.requestClose("cancel"),
  });
  const importBtn = createButton({
    label: "导入所选",
    variant: "primary",
    size: "md",
    disabled: selected.size === 0,
    onClick: async () => {
      if (importing || !selected.size) return;
      importing = true;
      setImportError("");
      cancelBtn.disabled = true;
      listWrap.classList.add("is-importing");
      for (const ctrl of itemControls) ctrl.disabled = true;
      setButtonLoading(importBtn, true, { busyLabel: "正在导入" });
      try {
        const items = [...selected.values()].map(buildPayloadItem);
        await onImport(items);
        if (!closed) modal.close("imported");
      } catch (error) {
        if (!closed) {
          setImportError(error?.message || fallbackError, { scrollIntoView: true });
        }
      } finally {
        importing = false;
        if (!closed) {
          cancelBtn.disabled = false;
          listWrap.classList.remove("is-importing");
          for (const ctrl of itemControls) ctrl.disabled = false;
          setButtonLoading(importBtn, false);
          syncFoot();
        }
      }
    },
  });

  function syncFoot() {
    const n = selected.size;
    importBtn.disabled = importing || n === 0;
    if (splitFooter) {
      countText.textContent = discovered.length ? `已选择 ${n} / ${discovered.length} 项` : "";
    } else if (!importing) {
      setButtonLabel(importBtn, n > 0 ? `导入所选（${n}）` : "导入所选");
    }
  }

  if (!discovered.length) {
    const empty = element("div", "mcp-import-empty");
    empty.append(icon("check"), element("span", "", emptyText));
    listWrap.append(empty);
  } else {
    for (const item of discovered) {
      const row = renderItem(item, {
        selected,
        isImporting: () => importing,
        registerControl: ctrl => itemControls.push(ctrl),
        syncFoot,
      });
      if (row) listWrap.append(row);
    }
  }
  modal.body.append(listWrap);
  syncFoot();

  if (splitFooter) {
    modal.foot.classList.add("mcp-modal-foot--split");
    modal.foot.append(countText, element("div", "mcp-modal-foot-actions"));
    modal.foot.lastElementChild.append(cancelBtn, importBtn);
  } else {
    modal.foot.append(cancelBtn, importBtn);
  }
  modal.open();
  return modal;
}

/**
 * 统一的只读异步详情/原生映射预览弹窗外壳：封装加载代次、AbortController、关闭取消与复制代码按钮。
 */
export function createExtensionAsyncDetailModal({
  title,
  subtitle,
  dialogClassName = "mcp-modal-dialog",
  copyLabel,
  copySuccessText,
  getCopyText,
  canClose = null,
  useRequestClose = false,
  fetchData,
  loadErrorFallback,
  onRender,
  onClose = null,
  returnFocus = null,
}) {
  let data = null;
  let loading = true;
  let loadError = "";
  let loadToken = 0;
  let abortController = null;
  let closed = false;

  const modal = createModalDialog({
    title,
    subtitle,
    className: dialogClassName,
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: true,
    returnFocus: normalizeReturnFocus(returnFocus),
    ...(canClose ? { canClose } : {}),
    onClose: detail => {
      closed = true;
      abortController?.abort();
      abortController = null;
      return onClose?.(detail);
    },
  });

  const codePre = element("pre", "mcp-code-preview");
  const copyBtn = createButton({
    label: copyLabel,
    icon: icon("copy"),
    variant: "secondary",
    size: "md",
    disabled: true,
    onClick: async () => {
      const text = getCopyText(data);
      if (!text) return;
      const ok = await copyText(text, { silent: true });
      if (ok) notice(copySuccessText);
      else notice("复制失败，请手动选中复制", true);
    },
  });
  const closeBtn = createButton({
    label: "关闭",
    variant: "primary",
    size: "md",
    onClick: () => (useRequestClose ? modal.requestClose("close") : modal.close("close")),
  });
  modal.foot.append(copyBtn, closeBtn);

  function render() {
    onRender({ data, loading, loadError, codePre, copyBtn });
  }

  async function load() {
    abortController?.abort();
    abortController = typeof AbortController === "function" ? new AbortController() : null;
    const token = ++loadToken;
    loading = true;
    loadError = "";
    render();
    try {
      const res = await fetchData(abortController?.signal);
      if (closed || token !== loadToken) return;
      data = res ?? null;
    } catch (error) {
      if (closed || token !== loadToken || error?.name === "AbortError") return;
      loadError = error?.message || loadErrorFallback;
    } finally {
      if (!closed && token === loadToken) {
        loading = false;
        render();
      }
    }
  }

  return {
    modal,
    codePre,
    copyBtn,
    closeBtn,
    isClosed: () => closed,
    render,
    load,
  };
}
