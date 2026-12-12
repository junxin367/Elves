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
import { formatSkillBytes, instanceDisplayLabel, validateSkillDraft } from "./skills-header-model.js";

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

// 用户要求：去除 Skill 弹窗底部多出来的 2 个空错误占位元素（SKILL.md 正文校验槽与表单提交错误槽），
// 无错误时不得在底部常驻空 DOM 或产生额外留白；仅在触发校验、读取或提交错误时按需挂载显示，清除后立即移除。
function createDynamicError(extraClass = "") {
  const node = createReservedError();
  if (extraClass) node.classList.add(extraClass);
  return node;
}

function setDynamicError(container, errorEl, message, { scrollIntoView = false } = {}) {
  const text = String(message || "");
  errorEl.textContent = text;
  if (text) {
    if (errorEl.parentElement !== container) container.append(errorEl);
    if (scrollIntoView) errorEl.scrollIntoView?.({ block: "nearest" });
  } else {
    errorEl.remove();
  }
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
 * 打开新增或编辑统一 Skill 弹窗（遵循 DESIGN.md：表单弹窗禁点遮罩关闭、未保存关闭二次确认；
 * 上方字段保留 18px 预留错误槽，底部正文校验与表单提交错误按需挂载以避免空占位留白）。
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
      isEdit ? instances.filter(i => skill?.enabled?.[i.id]).map(i => i.id) : instances.filter(i => i.available && !i.isWsl).map(i => i.id),
    ),
  };

  const snapshotSignature = () =>
    JSON.stringify({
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
      ? "保存后将直接更新 ~/.agents/skills/ 唯一源目录中的 SKILL.md（保留原有附带文件），全部已启用实例实时生效。"
      : "在 ~/.agents/skills/ 创建唯一源目录，并按所选会话实例自动启用或写入禁用配置。",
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
      const confirmed = await confirmAction("放弃未保存的修改？", "当前 Skill 编辑内容尚未保存，关闭后修改将丢失。", "放弃并关闭", true);
      if (confirmed) {
        forceClosing = true;
        modal.close(reason);
      }
    },
  });

  const formError = createDynamicError("mcp-modal-submit-error");
  const setFormError = (message, opts) => setDynamicError(modal.body, formError, message, opts);

  const idError = createReservedError();
  const idInput = bindInputValue(
    createTextInput({
      value: draft.id,
      placeholder: "如 my-review-skill（目录名）",
      ariaLabel: "Skill 目录标识",
      disabled: isEdit,
      spellcheck: false,
      autocomplete: "off",
      className: "mcp-input-mono",
    }),
    value => {
      draft.id = value;
      clearFieldError(idInput, idError);
      setFormError("");
    },
  );

  const nameError = createReservedError();
  const nameInput = bindInputValue(
    createTextInput({
      value: draft.name,
      placeholder: "留空则默认使用目录标识",
      ariaLabel: "Skill 显示名称",
      disabled: isEdit,
      autocomplete: "off",
    }),
    value => {
      draft.name = value;
      clearFieldError(nameInput, nameError);
      setFormError("");
    },
  );

  const descError = createReservedError();
  const descInput = bindInputValue(
    createTextInput({
      value: draft.description,
      placeholder: "简短说明触发场景与职责（写入 YAML frontmatter description）",
      ariaLabel: "Skill 说明",
      disabled: isEdit,
      autocomplete: "off",
    }),
    value => {
      draft.description = value;
      clearFieldError(descInput, descError);
      setFormError("");
    },
  );

  const extraFilesNotice = element("div", "skill-extra-files-hint");
  extraFilesNotice.hidden = true;

  const bodyError = createDynamicError();
  let bodyField = null;
  const setBodyError = message => {
    const text = String(message || "");
    if (text) bodyInput.setAttribute("aria-invalid", "true");
    else bodyInput.removeAttribute("aria-invalid");
    if (bodyField) setDynamicError(bodyField, bodyError, text, { scrollIntoView: Boolean(text) });
  };
  const bodyInput = bindInputValue(
    createTextarea({
      value: draft.body,
      placeholder: isEdit ? "正在读取 SKILL.md 正文…" : "# 技能说明\n\n填写执行步骤、约束与示例…",
      ariaLabel: "SKILL.md 正文内容",
      rows: 10,
      mono: true,
      spellcheck: false,
      disabled: isEdit,
      className: "skill-body-textarea",
    }),
    value => {
      draft.body = value;
      setBodyError("");
      setFormError("");
    },
  );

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

  bodyField = createFieldSlot({
    label: "SKILL.md 正文",
    required: true,
    hint: "支持 Markdown，保存时自动维护 YAML frontmatter",
    control: bodyInput,
  });

  modal.body.append(
    topGrid,
    createFieldSlot({
      label: "简要说明",
      hint: "在 `/` 菜单与列表中展示",
      control: descInput,
      errorNode: descError,
    }),
    extraFilesNotice,
    bodyField,
  );

  if (!isEdit && instances.length > 0) {
    const targetSection = element("div", "mcp-form-field");
    const targetHead = element("div", "mcp-form-label-row");
    targetHead.append(element("span", "mcp-form-label", "创建后为以下实例启用"));
    targetSection.append(targetHead);
    const targetList = element("div", "mcp-modal-inst-grid");
    for (const inst of instances) {
      // 用户要求（2026-12-09）：即使实例直读 ~/.agents/skills/（Codex / Antigravity），新建时也可自由取消勾选，
      // 未勾选时后端自动写入对应的 config.toml / skills.json 禁用项。
      const chip = element("label", `mcp-modal-inst-chip${!inst.available ? " is-disabled" : ""}`);
      const cb = createCheckbox({
        checked: draft.enabledInstances.has(inst.id),
        disabled: !inst.available,
        ariaLabel: `创建后为 ${instanceDisplayLabel(inst)} 启用`,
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

  const cancelBtn = createButton({
    label: "取消",
    variant: "secondary",
    size: "md",
    onClick: () => modal.requestClose("cancel"),
  });
  const saveBtn = createButton({
    label: isEdit ? "保存" : "添加 Skill",
    variant: "primary",
    size: "md",
    disabled: isEdit,
    onClick: async () => {
      if (saving || loadingDetail || detailError) return;
      const check = validateSkillDraft(draft, { mode: isEdit ? "update" : "create", existingIds });
      setFieldError(idInput, idError, check.errors.id);
      setFieldError(nameInput, nameError, check.errors.name);
      setFieldError(descInput, descError, check.errors.description);
      setBodyError(check.errors.body);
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
      setFormError("");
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
        setFormError(error?.message || "保存失败，请核对后重试", { scrollIntoView: true });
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
          // 遵循 DESIGN.md 第 12.1 / 56.1 条：由独立图标槽位承载首行垂直居中，不在 .ui-icon 上设 margin-top。
          const hintIcon = element("span", "skill-extra-files-hint-icon");
          hintIcon.append(icon("info"));
          extraFilesNotice.replaceChildren(
            hintIcon,
            element(
              "span",
              "",
              `此 Skill 源目录还包含 ${extraCount} 个附带文件（共 ${formatSkillBytes(res?.totalBytes || 0)}），编辑 SKILL.md 时会自动保留，全部已启用实例即时共享。`,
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
        setFormError(detailError, { scrollIntoView: true });
      });
  }

  return modal;
}

/**
 * 打开「从实例导入 Skill」弹窗：批量将原生目录中未纳管或内容有差异的完整 Skill 目录包吸收进统一仓库。
 */
export function openSkillImportModal({ discovered = [], instances = [], onImport, onClose = null, returnFocus = null }) {
  const instMap = new Map(instances.map(i => [i.id, i]));
  const selected = new Map();
  for (const item of discovered) {
    if (!item.conflict) selected.set(item.id, item);
  }
  let importing = false;

  const modal = createModalDialog({
    title: "从实例导入 Skill",
    subtitle:
      "扫描全部在线实例中尚未纳入 ~/.agents/skills/（或与源目录存在差异）的独立副本；导入后会汇入 ~/.agents/skills/ 并自动收敛原实例中的独立副本（直读清理副本或切换为软链接）。",
    className: "mcp-modal-dialog",
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: false,
    returnFocus: normalizeReturnFocus(returnFocus),
    onClose,
    canClose: () => !importing,
  });

  const errorNode = createDynamicError("mcp-modal-submit-error");
  const setImportError = (message, opts) => setDynamicError(modal.body, errorNode, message, opts);

  const listWrap = element("div", "mcp-import-list");
  if (!discovered.length) {
    const empty = element("div", "mcp-import-empty");
    empty.append(icon("check"), element("span", "", "所有在线实例中的 Skill 均已统一至 ~/.agents/skills/ 并完成共享收敛，暂无待导入项。"));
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
        titleLine.append(createBadge({ label: "覆盖源目录并收敛", variant: "warning", size: "sm" }));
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

  modal.body.append(listWrap);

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
      setImportError("");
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
        setImportError(error?.message || "导入失败，请重试", { scrollIntoView: true });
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
export function openSkillDetailModal({ skill, fetchDetail, onClose = null, returnFocus = null }) {
  let detail = null;
  let loading = true;
  let loadError = "";
  let loadToken = 0;
  let abortController = null;
  let closed = false;

  const modal = createModalDialog({
    title: `Skill 详情 · ${skill.name || skill.id}`,
    subtitle: "唯一实体数据保存在 ~/.agents/skills/，各实例通过原生直读或软链接共享同一份目录。",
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
    pathsBox.hidden = true;
    filesBox.hidden = true;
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
    if (detail?.canonicalPath) {
      pathsBox.append(element("div", "mcp-form-label", "唯一源目录（~/.agents/skills）"));
      const srcList = element("div", "skill-detail-list");
      const srcRow = element("div", "skill-detail-row");
      const srcLabel = element("span", "skill-detail-row-label");
      srcLabel.append(element("span", "", detail.isExternalLink ? "源路径（外部链接）" : "源路径"));
      srcRow.append(srcLabel, element("code", "skill-detail-row-path", detail.canonicalPath));
      srcList.append(srcRow);
      pathsBox.append(srcList);
    }
    if (Array.isArray(detail?.targetPaths) && detail.targetPaths.length) {
      const stateLabels = {
        direct: "直读启用",
        linked: "已软链",
        copy: "历史副本",
        disabled: "已禁用",
        unlinked: "未链接",
        offline: "离线",
      };
      pathsBox.append(element("div", "mcp-form-label", "各实例同步与启停状态"));
      const list = element("div", "skill-detail-list");
      for (const item of detail.targetPaths) {
        const row = element("div", "skill-detail-row");
        const label = element("span", "skill-detail-row-label");
        label.append(icon(item.backend), element("span", "", item.label || item.instanceId));
        const tag = stateLabels[item.state];
        if (tag) {
          label.append(
            createBadge({
              label: tag,
              variant:
                item.state === "linked" || item.state === "direct"
                  ? "success"
                  : item.state === "offline" || item.state === "copy"
                    ? "warning"
                    : "neutral",
              size: "sm",
            }),
          );
        }
        const pathEl = element("code", "skill-detail-row-path", item.path || "");
        if (item.configPath) {
          pathEl.title = `启停配置文件：${item.configPath}`;
        }
        row.append(label, pathEl);
        list.append(row);
      }
      pathsBox.append(list);
    }
    if (Array.isArray(detail?.files) && detail.files.length) {
      filesBox.append(
        element("div", "mcp-form-label", `目录包含文件（${detail.files.length} 个，共 ${formatSkillBytes(detail.totalBytes || 0)}）`),
      );
      const list = element("div", "skill-detail-files");
      for (const file of detail.files) {
        const chip = element("span", "skill-detail-file-chip");
        chip.append(element("code", "", file.path || ""), element("span", "skill-detail-file-size", formatSkillBytes(file.bytes || 0)));
        list.append(chip);
      }
      filesBox.append(list);
    }
    pathsBox.hidden = !pathsBox.childElementCount;
    filesBox.hidden = !filesBox.childElementCount;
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
