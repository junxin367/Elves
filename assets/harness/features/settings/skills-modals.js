// 跨实例统一 Skills 管理弹窗集合（严格复用 ui/dialog.js、ui/button.js、ui/input.js、ui/checkbox.js、ui/badge.js、ui/clipboard.js）。
import { createBadge } from "../../ui/badge.js";
import { createButton, setButtonLabel, setButtonLoading } from "../../ui/button.js";
import { createCheckbox } from "../../ui/checkbox.js";
import { copyText } from "../../ui/clipboard.js";
import { confirmAction, createModalDialog } from "../../ui/dialog.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createTextInput, createTextarea } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import {
  formatSkillBytes,
  instanceDisplayLabel,
  validateSkillDraft,
} from "./skills-header-model.js";

function normalizeReturnFocus(target) {
  if (typeof target === "function") return target;
  return target ? () => target : null;
}

function createReservedError() {
  const node = element("div", "mcp-field-error");
  node.setAttribute("role", "alert");
  node.setAttribute("aria-live", "polite");
  return node;
}

function setFieldError(inputEl, errorEl, message) {
  errorEl.textContent = message || "";
  if (inputEl) {
    if (message) inputEl.setAttribute("aria-invalid", "true");
    else inputEl.removeAttribute("aria-invalid");
  }
}

function clearFieldError(inputEl, errorEl) {
  if (errorEl.textContent) errorEl.textContent = "";
  inputEl?.removeAttribute("aria-invalid");
}

function bindInputValue(inputEl, onChange) {
  inputEl.addEventListener("input", () => onChange(inputEl.value));
  return inputEl;
}

function createFieldSlot({ label, required = false, hint = "", control, errorNode = null }) {
  const wrap = element("div", "mcp-form-field");
  const labelRow = element("div", "mcp-form-label-row");
  const lbl = element("label", "mcp-form-label", label);
  if (required) lbl.append(element("span", "mcp-form-required", " *"));
  labelRow.append(lbl);
  if (hint) labelRow.append(element("span", "mcp-form-hint", hint));
  wrap.append(labelRow, control);
  if (errorNode) wrap.append(errorNode);
  return wrap;
}

/**
 * 打开新增或编辑统一 Skill 弹窗（遵循 DESIGN.md：表单弹窗禁点遮罩关闭、未保存关闭二次确认、18px 预留错误槽）。
 */
export function openSkillEditModal({
  mode = "create",
  skill = null,
  instances = [],
  existingIds = new Set(),
  fetchDetail = null,
  onSave,
  onClose = null,
  returnFocus = null,
}) {
  const isEdit = mode === "update" && Boolean(skill);
  const draft = {
    id: isEdit ? String(skill.id || "") : "",
    name: isEdit ? String(skill.name || "") : "",
    description: isEdit ? String(skill.description || "") : "",
    body: "",
    enabledInstances: new Set(
      isEdit
        ? instances.filter(i => skill?.enabled?.[i.id]).map(i => i.id)
        : instances.filter(i => i.available && !i.isWsl).map(i => i.id),
    ),
  };

  const snapshotSignature = () => JSON.stringify({
    ...draft,
    enabledInstances: [...draft.enabledInstances].sort(),
  });
  let initialSig = snapshotSignature();
  let loadingDetail = isEdit;
  let detailError = "";
  let saving = false;
  let forceClosing = false;
  let closed = false;
  let detailAbort = null;

  const modal = createModalDialog({
    title: isEdit ? `编辑 Skill · ${skill.name || skill.id}` : "添加 Skill",
    subtitle: isEdit
      ? "保存后将更新 Elves 统一仓库中的 SKILL.md（保留目录内原有附带文件），并自动同步到已开启且在线的实例。"
      : "填写规范 Skill 信息与 SKILL.md 正文，并勾选需要立即同步写入的会话实例。",
    className: "mcp-modal-dialog skill-modal-dialog",
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: false,
    returnFocus: normalizeReturnFocus(returnFocus),
    onClose: detail => {
      closed = true;
      detailAbort?.abort();
      detailAbort = null;
      return onClose?.(detail);
    },
    canClose: () => !saving,
    onRequestClose: async reason => {
      if (saving) return;
      if (forceClosing || loadingDetail || detailError || snapshotSignature() === initialSig) {
        modal.close(reason);
        return;
      }
      const confirmed = await confirmAction(
        "放弃未保存的修改？",
        "当前 Skill 编辑内容尚未保存，关闭后修改将丢失。",
        "放弃并关闭",
        true,
      );
      if (confirmed) {
        forceClosing = true;
        modal.close(reason);
      }
    },
  });

  const formError = createReservedError();
  formError.classList.add("mcp-modal-submit-error");

  const idError = createReservedError();
  const idInput = bindInputValue(createTextInput({
    value: draft.id,
    placeholder: "如 my-review-skill（目录名）",
    ariaLabel: "Skill 目录标识",
    disabled: isEdit,
    spellcheck: false,
    autocomplete: "off",
    className: "mcp-input-mono",
  }), value => {
    draft.id = value;
    clearFieldError(idInput, idError);
  });

  const nameError = createReservedError();
  const nameInput = bindInputValue(createTextInput({
    value: draft.name,
    placeholder: "留空则默认使用目录标识",
    ariaLabel: "Skill 显示名称",
    disabled: isEdit,
    autocomplete: "off",
  }), value => {
    draft.name = value;
    clearFieldError(nameInput, nameError);
  });

  const descError = createReservedError();
  const descInput = bindInputValue(createTextInput({
    value: draft.description,
    placeholder: "简短说明触发场景与职责（写入 YAML frontmatter description）",
    ariaLabel: "Skill 说明",
    disabled: isEdit,
    autocomplete: "off",
  }), value => {
    draft.description = value;
    clearFieldError(descInput, descError);
  });

  const extraFilesNotice = element("div", "skill-extra-files-hint");
  extraFilesNotice.hidden = true;

  const bodyError = createReservedError();
  const bodyInput = bindInputValue(createTextarea({
    value: draft.body,
    placeholder: isEdit ? "正在读取 SKILL.md 正文…" : "# 技能说明\n\n填写执行步骤、约束与示例…",
    ariaLabel: "SKILL.md 正文内容",
    rows: 10,
    mono: true,
    spellcheck: false,
    disabled: isEdit,
    className: "skill-body-textarea",
  }), value => {
    draft.body = value;
    clearFieldError(bodyInput, bodyError);
  });

  const topGrid = element("div", "skill-modal-meta-grid");
  topGrid.append(
    createFieldSlot({
      label: "目录标识（ID）",
      required: true,
      hint: isEdit ? "编辑时不可修改" : "同步后的子目录名",
      control: idInput,
      errorNode: idError,
    }),
    createFieldSlot({
      label: "显示名称",
      hint: "可选，写入 frontmatter name",
      control: nameInput,
      errorNode: nameError,
    }),
  );

  modal.body.append(
    topGrid,
    createFieldSlot({
      label: "简要说明",
      hint: "在 `/` 菜单与列表中展示",
      control: descInput,
      errorNode: descError,
    }),
    extraFilesNotice,
    createFieldSlot({
      label: "SKILL.md 正文",
      required: true,
      hint: "支持 Markdown，保存时自动维护 YAML frontmatter",
      control: bodyInput,
      errorNode: bodyError,
    }),
  );

  if (!isEdit && instances.length > 0) {
    const targetSection = element("div", "mcp-form-field");
    const targetHead = element("div", "mcp-form-label-row");
    targetHead.append(element("span", "mcp-form-label", "创建后立即同步到以下实例"));
    targetSection.append(targetHead);
    const targetList = element("div", "mcp-modal-inst-grid");
    for (const inst of instances) {
      const chip = element("label", `mcp-modal-inst-chip${inst.available ? "" : " is-disabled"}`);
      const cb = createCheckbox({
        checked: draft.enabledInstances.has(inst.id),
        disabled: !inst.available,
        ariaLabel: `同步到 ${instanceDisplayLabel(inst)}`,
        onChange: checked => {
          if (checked) draft.enabledInstances.add(inst.id);
          else draft.enabledInstances.delete(inst.id);
        },
      });
      chip.append(cb, icon(inst.backend), element("span", "", instanceDisplayLabel(inst)));
      if (!inst.available) {
        chip.append(createBadge({ label: "离线", variant: "warning", size: "sm" }));
      }
      targetList.append(chip);
    }
    targetSection.append(targetList);
    modal.body.append(targetSection);
  }

  modal.body.append(formError);

  const cancelBtn = createButton({
    label: "取消",
    variant: "secondary",
    size: "md",
    onClick: () => modal.requestClose("cancel"),
  });
  const saveBtn = createButton({
    label: isEdit ? "保存并同步" : "添加 Skill",
    variant: "primary",
    size: "md",
    disabled: isEdit,
    onClick: async () => {
      if (saving || loadingDetail || detailError) return;
      const check = validateSkillDraft(draft, { mode: isEdit ? "update" : "create", existingIds });
      setFieldError(idInput, idError, check.errors.id);
      setFieldError(nameInput, nameError, check.errors.name);
      setFieldError(descInput, descError, check.errors.description);
      setFieldError(bodyInput, bodyError, check.errors.body);
      if (!check.valid) {
        modal.body.querySelector("[aria-invalid='true']")?.focus();
        return;
      }

      const payloadSkill = {
        id: draft.id.trim(),
        name: draft.name.trim() || draft.id.trim(),
        description: draft.description.trim(),
        body: draft.body,
      };

      saving = true;
      formError.textContent = "";
      cancelBtn.disabled = true;
      setButtonLoading(saveBtn, true, { busyLabel: isEdit ? "正在保存" : "正在添加" });
      try {
        await onSave({
          mode: isEdit ? "update" : "create",
          skill: payloadSkill,
          enabledInstances: isEdit ? undefined : [...draft.enabledInstances],
        });
        forceClosing = true;
        modal.close("saved");
      } catch (error) {
        formError.textContent = error?.message || "保存失败，请核对后重试";
      } finally {
        saving = false;
        cancelBtn.disabled = false;
        setButtonLoading(saveBtn, false);
      }
    },
  });

  modal.foot.append(cancelBtn, saveBtn);
  modal.open({
    initialFocus: isEdit ? cancelBtn : idInput,
  });

  if (isEdit && typeof fetchDetail === "function") {
    detailAbort = typeof AbortController === "function" ? new AbortController() : null;
    void fetchDetail(skill.id, detailAbort?.signal)
      .then(res => {
        if (closed) return;
        loadingDetail = false;
        draft.name = String(res?.name ?? draft.name);
        draft.description = String(res?.description ?? draft.description);
        draft.body = String(res?.body ?? "");
        nameInput.value = draft.name;
        descInput.value = draft.description;
        bodyInput.value = draft.body;
        bodyInput.placeholder = "# 技能说明\n\n填写执行步骤、约束与示例…";
        nameInput.disabled = false;
        descInput.disabled = false;
        bodyInput.disabled = false;
        saveBtn.disabled = false;
        const extraCount = Math.max(0, (Number(res?.fileCount) || 1) - 1);
        if (extraCount > 0) {
          extraFilesNotice.hidden = false;
          extraFilesNotice.replaceChildren(
            icon("info"),
            element(
              "span",
              "",
              `此 Skill 目录还包含 ${extraCount} 个附带文件（共 ${formatSkillBytes(res?.totalBytes || 0)}），编辑 SKILL.md 时会自动保留并一并同步。`,
            ),
          );
        }
        initialSig = snapshotSignature();
        if (document.activeElement === document.body || modal.dialog?.contains?.(document.activeElement)) {
          nameInput.focus();
        }
      })
      .catch(error => {
        if (closed || error?.name === "AbortError") return;
        loadingDetail = false;
        detailError = error?.message || "无法读取该 Skill 的 SKILL.md 内容";
        bodyInput.placeholder = detailError;
        formError.textContent = detailError;
      });
  }

  return modal;
}

/**
 * 打开「从实例导入 Skill」弹窗：批量将原生目录中未纳管或内容有差异的完整 Skill 目录包吸收进统一仓库。
 */
export function openSkillImportModal({
  discovered = [],
  instances = [],
  onImport,
  onClose = null,
  returnFocus = null,
}) {
  const instMap = new Map(instances.map(i => [i.id, i]));
  const selected = new Map();
  for (const item of discovered) {
    if (!item.conflict) selected.set(item.id, item);
  }
  let importing = false;

  const modal = createModalDialog({
    title: "从实例导入 Skill",
    subtitle: "扫描全部已接入且在线实例的用户级 Skills 目录；导入会完整复制目录与附带文件到 Elves 统一仓库，不会改写原实例目录。",
    className: "mcp-modal-dialog",
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: false,
    returnFocus: normalizeReturnFocus(returnFocus),
    onClose,
    canClose: () => !importing,
  });

  const errorNode = createReservedError();
  errorNode.classList.add("mcp-modal-submit-error");

  const listWrap = element("div", "mcp-import-list");
  if (!discovered.length) {
    const empty = element("div", "mcp-import-empty");
    empty.append(
      icon("check"),
      element("span", "", "所有在线实例用户目录中的 Skill 均已纳入统一列表且与仓库一致，暂无待导入项。"),
    );
    listWrap.append(empty);
  } else {
    for (const item of discovered) {
      const row = element("label", `mcp-import-item${item.conflict ? " is-conflict" : ""}`);
      const cb = createCheckbox({
        checked: selected.has(item.id),
        ariaLabel: `选择导入 ${item.name || item.id}`,
        onChange: checked => {
          if (checked) selected.set(item.id, item);
          else selected.delete(item.id);
          syncFoot();
        },
      });
      const main = element("div", "mcp-import-item-copy");
      const titleLine = element("div", "mcp-import-item-top");
      titleLine.append(element("span", "mcp-server-name", item.name || item.id));
      if (item.name && item.name !== item.id) {
        const idBadge = createBadge({ label: item.id, variant: "neutral", size: "sm", className: "mcp-badge-mono skill-id-badge" });
        idBadge.title = item.id;
        titleLine.append(idBadge);
      }
      if ((item.fileCount || 1) > 1) {
        titleLine.append(createBadge({ label: `${item.fileCount} 文件`, variant: "neutral", size: "sm" }));
      }
      if (item.conflict) {
        titleLine.append(createBadge({ label: "覆盖仓库差异", variant: "warning", size: "sm" }));
      }
      main.append(titleLine);
      if (item.description) {
        main.append(element("div", "mcp-import-preview", item.description));
      }
      if (item.conflictNote) {
        main.append(element("div", "mcp-import-conflict-note", item.conflictNote));
      }
      const sourcesLine = element("div", "mcp-import-sources");
      for (const sid of item.sources || []) {
        const inst = instMap.get(sid);
        const chip = element("span", "mcp-import-source-chip");
        if (inst) chip.append(icon(inst.backend));
        chip.append(element("span", "", inst ? instanceDisplayLabel(inst) : sid));
        sourcesLine.append(chip);
      }
      main.append(sourcesLine);
      row.append(cb, main);
      listWrap.append(row);
    }
  }

  modal.body.append(listWrap, errorNode);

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
      if (importing || selected.size === 0) return;
      importing = true;
      errorNode.textContent = "";
      cancelBtn.disabled = true;
      setButtonLoading(importBtn, true, { busyLabel: "正在导入" });
      try {
        const items = [...selected.values()].map(item => ({
          id: item.id,
          sourceInstanceId: item.sourceInstanceId,
        }));
        await onImport(items);
        modal.close("imported");
      } catch (error) {
        errorNode.textContent = error?.message || "导入失败，请重试";
      } finally {
        importing = false;
        cancelBtn.disabled = false;
        setButtonLoading(importBtn, false);
        syncFoot();
      }
    },
  });

  function syncFoot() {
    importBtn.disabled = importing || selected.size === 0;
    if (!importing) {
      setButtonLabel(importBtn, selected.size > 0 ? `导入所选（${selected.size}）` : "导入所选");
    }
  }
  syncFoot();

  modal.foot.append(cancelBtn, importBtn);
  modal.open();
  return modal;
}

/**
 * 打开「查看 SKILL.md 与文件清单」弹窗：展示三端同步目标路径、目录内文件列表与完整 SKILL.md 源码。
 */
export function openSkillDetailModal({
  skill,
  fetchDetail,
  onClose = null,
  returnFocus = null,
}) {
  let detail = null;
  let loading = true;
  let loadError = "";
  let loadToken = 0;
  let abortController = null;
  let closed = false;

  const modal = createModalDialog({
    title: `Skill 详情 · ${skill.name || skill.id}`,
    subtitle: "以下内容来自 Elves 统一仓库，勾选各实例时将按完整目录树原子同步。",
    className: "mcp-modal-dialog skill-modal-dialog",
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: true,
    returnFocus: normalizeReturnFocus(returnFocus),
    onClose: info => {
      closed = true;
      abortController?.abort();
      abortController = null;
      return onClose?.(info);
    },
  });

  const pathsBox = element("div", "skill-detail-section");
  const filesBox = element("div", "skill-detail-section");
  const codePre = element("pre", "mcp-code-preview");
  modal.body.append(pathsBox, filesBox, codePre);

  const copyBtn = createButton({
    label: "复制 SKILL.md",
    icon: icon("copy"),
    variant: "secondary",
    size: "md",
    disabled: true,
    onClick: async () => {
      const text = detail?.skillMd || "";
      if (!text) return;
      const ok = await copyText(text, { silent: true });
      if (ok) notice("已复制 SKILL.md 原文");
      else notice("复制失败，请手动选中复制", true);
    },
  });
  const closeBtn = createButton({
    label: "关闭",
    variant: "primary",
    size: "md",
    onClick: () => modal.close("close"),
  });
  modal.foot.append(copyBtn, closeBtn);

  function render() {
    pathsBox.replaceChildren();
    filesBox.replaceChildren();
    if (loading) {
      codePre.textContent = "正在读取 SKILL.md 与目录文件清单…";
      copyBtn.disabled = true;
      return;
    }
    if (loadError) {
      codePre.textContent = loadError;
      copyBtn.disabled = true;
      return;
    }
    if (Array.isArray(detail?.targetPaths) && detail.targetPaths.length) {
      pathsBox.append(element("div", "mcp-form-label", "各实例同步目标目录"));
      const list = element("div", "skill-detail-list");
      for (const item of detail.targetPaths) {
        const row = element("div", "skill-detail-row");
        const label = element("span", "skill-detail-row-label");
        label.append(icon(item.backend), element("span", "", item.label || item.instanceId));
        row.append(label, element("code", "skill-detail-row-path", item.path || ""));
        list.append(row);
      }
      pathsBox.append(list);
    }
    if (Array.isArray(detail?.files) && detail.files.length) {
      filesBox.append(
        element(
          "div",
          "mcp-form-label",
          `目录包含文件（${detail.files.length} 个，共 ${formatSkillBytes(detail.totalBytes || 0)}）`,
        ),
      );
      const list = element("div", "skill-detail-files");
      for (const file of detail.files) {
        const chip = element("span", "skill-detail-file-chip");
        chip.append(
          element("code", "", file.path || ""),
          element("span", "skill-detail-file-size", formatSkillBytes(file.bytes || 0)),
        );
        list.append(chip);
      }
      filesBox.append(list);
    }
    codePre.textContent = detail?.skillMd || "（无内容）";
    copyBtn.disabled = !detail?.skillMd;
  }

  async function load() {
    abortController?.abort();
    abortController = typeof AbortController === "function" ? new AbortController() : null;
    const token = ++loadToken;
    loading = true;
    loadError = "";
    render();
    try {
      const res = await fetchDetail(skill.id, abortController?.signal);
      if (closed || token !== loadToken) return;
      detail = res || null;
    } catch (error) {
      if (closed || token !== loadToken || error?.name === "AbortError") return;
      loadError = error?.message || "无法读取 Skill 详情";
    } finally {
      if (!closed && token === loadToken) {
        loading = false;
        render();
      }
    }
  }

  modal.open();
  void load();
  return modal;
}
