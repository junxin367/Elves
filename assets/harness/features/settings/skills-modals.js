// 跨实例统一 Skills 管理弹窗集合：新增/编辑表单、从实例导入、SKILL.md 与目录详情查看。
// 公共表单字段工具与弹窗外壳统一复用 extension-modals-common.js。

import { formatByteSize } from "../../format.js";
import { createBadge } from "../../ui/badge.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createTextInput, createTextarea } from "../../ui/input.js";
import { instanceDisplayLabel } from "./extension-matrix-model.js";
import {
  bindInputValue,
  clearFieldError,
  createDynamicError,
  createExtensionAsyncDetailModal,
  createExtensionFormModal,
  createExtensionImportModal,
  createFieldSlot,
  createImportSelectionCheckbox,
  createInstanceSourceChips,
  createReservedError,
  createTargetInstancesField,
  initialEnabledInstanceSet,
  serializeDraftSignature,
  setDynamicError,
  setFieldError,
} from "./extension-modals-common.js";
import { validateSkillDraft } from "./skills-header-model.js";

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
    enabledInstances: initialEnabledInstanceSet(instances, skill, isEdit),
  };
  let initialSig = serializeDraftSignature(draft);
  let loadingDetail = isEdit;
  let detailError = "";
  let detailAbort = null;

  let idInput;
  let idError;
  let nameInput;
  let nameError;
  let descInput;
  let descError;
  let setBodyError;

  const { modal, cancelBtn, saveBtn, setFormError, isClosed } = createExtensionFormModal({
    title: isEdit ? `编辑 Skill · ${skill.name || skill.id}` : "添加 Skill",
    subtitle: isEdit
      ? "保存后将直接更新 ~/.agents/skills/ 唯一源目录中的 SKILL.md（保留原有附带文件），全部已启用实例实时生效。"
      : "在 ~/.agents/skills/ 创建唯一源目录，并按所选会话实例自动启用或写入禁用配置。",
    dialogClassName: "mcp-modal-dialog skill-modal-dialog",
    discardMessage: "当前 Skill 编辑内容尚未保存，关闭后修改将丢失。",
    confirmLabel: isEdit ? "保存" : "添加 Skill",
    busyLabel: isEdit ? "正在保存" : "正在添加",
    initialSaveDisabled: isEdit,
    canDiscardWithoutConfirm: () => loadingDetail || Boolean(detailError) || serializeDraftSignature(draft) === initialSig,
    isSubmitBlocked: () => loadingDetail || Boolean(detailError),
    validateAndBuild: () => {
      const check = validateSkillDraft(draft, { mode: isEdit ? "update" : "create", existingIds });
      setFieldError(idInput, idError, check.errors.id);
      setFieldError(nameInput, nameError, check.errors.name);
      setFieldError(descInput, descError, check.errors.description);
      setBodyError(check.errors.body);
      if (!check.valid) return { valid: false };
      return {
        valid: true,
        payload: {
          mode: isEdit ? "update" : "create",
          skill: {
            id: draft.id.trim(),
            name: draft.name.trim() || draft.id.trim(),
            description: draft.description.trim(),
            body: draft.body,
          },
          enabledInstances: isEdit ? undefined : [...draft.enabledInstances],
        },
      };
    },
    onSave,
    onClose: detail => {
      detailAbort?.abort();
      detailAbort = null;
      return onClose?.(detail);
    },
    returnFocus,
  });

  const clearFormError = () => setFormError("");

  idError = createReservedError();
  idInput = bindInputValue(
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
      clearFieldError(idInput, idError, clearFormError);
    },
  );

  nameError = createReservedError();
  nameInput = bindInputValue(
    createTextInput({
      value: draft.name,
      placeholder: "留空则默认使用目录标识",
      ariaLabel: "Skill 显示名称",
      disabled: isEdit,
      autocomplete: "off",
    }),
    value => {
      draft.name = value;
      clearFieldError(nameInput, nameError, clearFormError);
    },
  );

  descError = createReservedError();
  descInput = bindInputValue(
    createTextInput({
      value: draft.description,
      placeholder: "简短说明触发场景与职责（写入 YAML frontmatter description）",
      ariaLabel: "Skill 说明",
      disabled: isEdit,
      autocomplete: "off",
    }),
    value => {
      draft.description = value;
      clearFieldError(descInput, descError, clearFormError);
    },
  );

  const extraFilesNotice = element("div", "skill-extra-files-hint");
  extraFilesNotice.hidden = true;

  const bodyError = createDynamicError();
  let bodyField = null;
  setBodyError = message => {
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
      clearFormError();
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
    // 用户要求（2026-12-09）：即使实例直读 ~/.agents/skills/（Codex / Antigravity），新建时也可自由取消勾选，
    // 未勾选时后端自动写入对应的 config.toml / skills.json 禁用项。
    modal.body.append(
      createTargetInstancesField({
        label: "创建后为以下实例启用",
        instances,
        selectedIds: draft.enabledInstances,
        ariaLabelForInstance: inst => `创建后为 ${instanceDisplayLabel(inst)} 启用`,
      }),
    );
  }

  modal.open({
    initialFocus: isEdit ? cancelBtn : idInput,
  });

  if (isEdit && typeof fetchDetail === "function") {
    detailAbort = typeof AbortController === "function" ? new AbortController() : null;
    void fetchDetail(skill.id, detailAbort?.signal)
      .then(res => {
        if (isClosed()) return;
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
              `此 Skill 源目录还包含 ${extraCount} 个附带文件（共 ${formatByteSize(res?.totalBytes || 0)}），编辑 SKILL.md 时会自动保留，全部已启用实例即时共享。`,
            ),
          );
        }
        initialSig = serializeDraftSignature(draft);
        if (document.activeElement === document.body || modal.dialog?.contains?.(document.activeElement)) {
          nameInput.focus();
        }
      })
      .catch(error => {
        if (isClosed() || error?.name === "AbortError") return;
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
  const initialSelected = new Map();
  for (const item of discovered) {
    if (!item.conflict) initialSelected.set(item.id, item);
  }

  return createExtensionImportModal({
    title: "从实例导入 Skill",
    subtitle:
      "扫描全部在线实例中尚未纳入 ~/.agents/skills/（或与源目录存在差异）的独立副本；导入后会汇入 ~/.agents/skills/ 并自动收敛原实例中的独立副本（直读清理副本或切换为软链接）。",
    emptyText: "所有在线实例中的 Skill 均已统一至 ~/.agents/skills/ 并完成共享收敛，暂无待导入项。",
    discovered,
    initialSelected,
    splitFooter: false,
    fallbackError: "导入失败，请重试",
    onImport,
    onClose,
    returnFocus,
    buildPayloadItem: item => ({
      id: item.id,
      sourceInstanceId: item.sourceInstanceId,
    }),
    renderItem: (item, { selected, isImporting, registerControl, syncFoot }) => {
      const row = element("label", `mcp-import-item${item.conflict ? " is-conflict" : ""}`);
      const cb = createImportSelectionCheckbox({
        item,
        ariaLabel: `选择导入 ${item.name || item.id}`,
        selected,
        isImporting,
        registerControl,
        syncFoot,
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
      main.append(createInstanceSourceChips(item.sources || [], instMap));
      row.append(cb, main);
      return row;
    },
  });
}

/**
 * 打开「查看 SKILL.md 与文件清单」弹窗：展示三端同步目标路径、目录内文件列表与完整 SKILL.md 源码。
 */
export function openSkillDetailModal({ skill, fetchDetail, onClose = null, returnFocus = null }) {
  const pathsBox = element("div", "skill-detail-section");
  const filesBox = element("div", "skill-detail-section");

  const detailView = createExtensionAsyncDetailModal({
    title: `Skill 详情 · ${skill.name || skill.id}`,
    subtitle: "唯一实体数据保存在 ~/.agents/skills/，各实例通过原生直读或软链接共享同一份目录。",
    dialogClassName: "mcp-modal-dialog skill-modal-dialog",
    copyLabel: "复制 SKILL.md",
    copySuccessText: "已复制 SKILL.md 原文",
    getCopyText: detail => detail?.skillMd || "",
    useRequestClose: false,
    fetchData: signal => fetchDetail(skill.id, signal),
    loadErrorFallback: "无法读取 Skill 详情",
    onClose,
    returnFocus,
    onRender: ({ data: detail, loading, loadError, codePre, copyBtn }) => {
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
                  item.state === "linked" || item.state === "direct" ? "success" : item.state === "offline" || item.state === "copy" ? "warning" : "neutral",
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
        filesBox.append(element("div", "mcp-form-label", `目录包含文件（${detail.files.length} 个，共 ${formatByteSize(detail.totalBytes || 0)}）`));
        const list = element("div", "skill-detail-files");
        for (const file of detail.files) {
          const chip = element("span", "skill-detail-file-chip");
          chip.append(element("code", "", file.path || ""), element("span", "skill-detail-file-size", formatByteSize(file.bytes || 0)));
          list.append(chip);
        }
        filesBox.append(list);
      }
      pathsBox.hidden = !pathsBox.childElementCount;
      filesBox.hidden = !filesBox.childElementCount;
      codePre.textContent = detail?.skillMd || "（无内容）";
      copyBtn.disabled = !detail?.skillMd;
    },
  });

  detailView.modal.body.append(pathsBox, filesBox, detailView.codePre);
  detailView.modal.open();
  void detailView.load();
  return detailView.modal;
}
