// 跨实例统一 MCP 桌面端弹窗集合：新增/编辑表单、从实例导入、三端原生映射预览。
// 严格复用 assets/harness/ui/* 公共组件（createModalDialog / confirmAction / createButton /
// createTextInput / createSegmented / createCheckbox / createBadge / copyText / notice），不重复造轮子。

import { createBadge } from "../../ui/badge.js";
import { createButton, setButtonLoading } from "../../ui/button.js";
import { createCheckbox } from "../../ui/checkbox.js";
import { copyText } from "../../ui/clipboard.js";
import { confirmAction, createModalDialog } from "../../ui/dialog.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createTextInput } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import { createSegmented } from "../../ui/segmented.js";
import { formatArgsText, instanceDisplayLabel, parseArgsText, validateMcpDraft } from "./mcp-header-model.js";

function objectToRows(map) {
  if (!map || typeof map !== "object") return [];
  return Object.entries(map).map(([key, value]) => ({ key, value: String(value ?? "") }));
}

function rowsToObject(rows) {
  const out = {};
  for (const row of rows) {
    const key = String(row?.key || "").trim();
    if (!key) continue;
    out[key] = String(row?.value ?? "");
  }
  return out;
}

function createFieldSlot({ label, required = false, hint = "", control, errorNode }) {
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

function createReservedError() {
  const node = element("div", "mcp-field-error");
  node.setAttribute("role", "alert");
  node.setAttribute("aria-live", "polite");
  return node;
}

// 用户要求：去除 MCP 弹窗底部多出来的 2 个空错误占位元素（环境变量/请求头校验槽与表单提交错误槽），
// 无错误时不得在底部常驻空 DOM 或产生额外留白；仅在触发校验或提交错误时按需挂载显示，清除后立即移除。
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

function bindInputValue(input, onInput) {
  input.addEventListener("input", () => onInput(input.value));
  return input;
}

function normalizeReturnFocus(target) {
  if (typeof target === "function") return target;
  return target ? () => target : null;
}

/**
 * 渲染已开启实例与统一仓库存在配置差异的按需说明块（仅在主动打开「编辑 / 查看原生配置映射」且存在差异时挂载）。
 */
function buildInstanceDiffsSection({ diffs = [], instances = [], note = "", actionButton = null }) {
  if (!Array.isArray(diffs) || diffs.length === 0) return null;
  const instMap = new Map(instances.map(i => [i.id, i]));
  const box = element("div", "mcp-diff-callout");
  const head = element("div", "mcp-diff-callout-head");
  const titleWrap = element("div", "mcp-diff-callout-title-wrap");
  titleWrap.append(icon("warning"), element("span", "mcp-diff-callout-title", `有 ${diffs.length} 个已开启实例当前配置与统一仓库不一致`));
  head.append(titleWrap);
  if (actionButton) head.append(actionButton);
  box.append(head);
  if (note) {
    box.append(element("div", "mcp-diff-callout-note", note));
  }
  const list = element("div", "mcp-diff-list");
  for (const diff of diffs) {
    const inst = instMap.get(diff.instanceId);
    const row = element("div", "mcp-diff-row");
    const rowTop = element("div", "mcp-diff-row-top");
    const instTag = element("span", "mcp-import-source-chip");
    if (inst) {
      instTag.append(icon(inst.backend), element("span", "", instanceDisplayLabel(inst)));
    } else {
      instTag.textContent = diff.instanceId;
    }
    const reasons = Array.isArray(diff.summary) && diff.summary.length ? diff.summary.join("；") : "原生配置与统一仓库不同";
    rowTop.append(instTag, element("span", "mcp-diff-row-reason", reasons));
    row.append(rowTop);
    if (diff.targetPreview) {
      row.append(element("div", "mcp-diff-row-preview", diff.targetPreview));
    }
    list.append(row);
  }
  box.append(list);
  return box;
}

/**
 * 打开新增或编辑统一 MCP 服务弹窗（遵循 DESIGN.md：表单弹窗禁止点击遮罩关闭、未保存关闭二次确认；
 * 上方字段保留 18px 预留错误槽，底部 KV 校验与表单提交错误按需挂载以避免空占位留白）。
 */
export function openMcpEditModal({
  mode = "create",
  server = null,
  instances = [],
  existingIds = new Set(),
  onSave,
  onClose = null,
  returnFocus = null,
}) {
  const isEdit = mode === "update" && Boolean(server);
  const draft = {
    id: isEdit ? String(server.id || "") : "",
    transport: isEdit ? String(server.transport || "stdio") : "stdio",
    command: isEdit ? String(server.command || "") : "",
    argsText: isEdit ? formatArgsText(server.args || []) : "",
    cwd: isEdit ? String(server.cwd || "") : "",
    envRows: isEdit ? objectToRows(server.env) : [],
    url: isEdit ? String(server.url || "") : "",
    headerRows: isEdit ? objectToRows(server.headers) : [],
    enabledInstances: new Set(
      isEdit
        ? instances.filter(i => server?.enabled?.[i.id]).map(i => i.id)
        : instances.filter(i => i.available && !i.isWsl).map(i => i.id),
    ),
  };

  const snapshotSignature = () =>
    JSON.stringify({
      ...draft,
      enabledInstances: [...draft.enabledInstances].sort(),
    });
  const initialSig = snapshotSignature();
  let saving = false;
  let forceClosing = false;

  const modal = createModalDialog({
    title: isEdit ? `编辑 MCP · ${server.id}` : "添加 MCP 服务",
    subtitle: isEdit ? "保存后将同步更新该服务当前已勾选且在线的实例原生配置。" : "填写统一规范配置，并勾选需要立即同步写入的会话实例。",
    className: "mcp-modal-dialog",
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: false,
    returnFocus: normalizeReturnFocus(returnFocus),
    onClose,
    canClose: () => !saving,
    onRequestClose: async reason => {
      if (saving) return;
      if (forceClosing || snapshotSignature() === initialSig) {
        modal.close(reason);
        return;
      }
      const confirmed = await confirmAction("放弃未保存的修改？", "当前表单内容尚未保存，关闭后修改将丢失。", "放弃并关闭", true);
      if (confirmed) {
        forceClosing = true;
        modal.close(reason);
      }
    },
  });

  // 名称
  const idError = createReservedError();
  const idInput = bindInputValue(
    createTextInput({
      value: draft.id,
      placeholder: "例如 context7、figma、mcp-server-tapd",
      ariaLabel: "MCP 服务名称",
      disabled: isEdit,
      spellcheck: false,
      autocomplete: "off",
      className: "mcp-input-mono",
    }),
    value => {
      draft.id = value;
      clearFieldError(idInput, idError);
    },
  );
  modal.body.append(
    createFieldSlot({
      label: "服务名称（ID）",
      required: true,
      hint: isEdit ? "服务名称不可修改" : "仅支持字母、数字及 - _ . @",
      control: idInput,
      errorNode: idError,
    }),
  );

  if (isEdit && Array.isArray(server?.instanceDiffs) && server.instanceDiffs.length > 0) {
    // 用户要求（2026-12-09）：所有实例共用同一份 MCP 配置；不在主界面常驻打扰，仅在主动编辑时展示当前差异并随保存同步生效。
    const diffSection = buildInstanceDiffsSection({
      diffs: server.instanceDiffs,
      instances,
      note: "所有实例共用统一配置；点击「保存并同步」将把下方配置同步覆盖全部已开启且在线的实例。",
    });
    if (diffSection) modal.body.append(diffSection);
  }

  // 传输方式分段切换
  const transportSeg = createSegmented({
    value: draft.transport,
    ariaLabel: "MCP 传输方式",
    options: [
      { value: "stdio", label: "stdio（本地命令）" },
      { value: "http", label: "http（Streamable HTTP）" },
      { value: "sse", label: "sse（Server-Sent Events）" },
    ],
    onChange: next => {
      draft.transport = next;
      setEnvError("");
      setHeaderError("");
      setFormError("");
      syncTransportPanels();
    },
  });
  modal.body.append(
    createFieldSlot({
      label: "传输类型",
      control: transportSeg.root,
    }),
  );

  // stdio 配置区
  const stdioPanel = element("div", "mcp-transport-panel");
  const cmdError = createReservedError();
  const cmdInput = bindInputValue(
    createTextInput({
      value: draft.command,
      placeholder: "例如 npx、uvx 或可执行文件完整路径",
      ariaLabel: "启动命令",
      spellcheck: false,
      autocomplete: "off",
      className: "mcp-input-mono",
    }),
    value => {
      draft.command = value;
      clearFieldError(cmdInput, cmdError);
    },
  );
  const argsInput = bindInputValue(
    createTextInput({
      value: draft.argsText,
      placeholder: "例如 -y @upstash/context7-mcp（空格分隔，含空格参数用引号）",
      ariaLabel: "启动参数",
      spellcheck: false,
      autocomplete: "off",
      className: "mcp-input-mono",
    }),
    value => {
      draft.argsText = value;
    },
  );
  const cwdInput = bindInputValue(
    createTextInput({
      value: draft.cwd,
      placeholder: "留空使用默认工作目录",
      ariaLabel: "工作目录（可选）",
      spellcheck: false,
      autocomplete: "off",
      className: "mcp-input-mono",
    }),
    value => {
      draft.cwd = value;
    },
  );

  // 环境变量 KV 列表（底部 envError 按需挂载，无错误时不占底部空间）
  const envSection = element("div", "mcp-kv-section");
  const envError = createDynamicError();
  const envList = element("div", "mcp-kv-list");
  const headerSection = element("div", "mcp-kv-section");
  const headerError = createDynamicError();
  const headerList = element("div", "mcp-kv-list");
  const formError = createDynamicError("mcp-modal-submit-error");

  const setEnvError = (message, opts) => setDynamicError(envSection, envError, message, opts);
  const setHeaderError = (message, opts) => setDynamicError(headerSection, headerError, message, opts);
  const setFormError = (message, opts) => setDynamicError(modal.body, formError, message, opts);

  const renderKvList = (container, rows, keyPlaceholder, valPlaceholder, isSecret = true) => {
    container.replaceChildren();
    container.hidden = rows.length === 0;
    rows.forEach((row, index) => {
      const line = element("div", "mcp-kv-row");
      const keyInput = bindInputValue(
        createTextInput({
          value: row.key,
          placeholder: keyPlaceholder,
          ariaLabel: `${keyPlaceholder} ${index + 1}`,
          spellcheck: false,
          autocomplete: "off",
          className: "mcp-input-mono mcp-kv-key",
        }),
        value => {
          row.key = value;
          setEnvError("");
          setHeaderError("");
          setFormError("");
        },
      );
      const valInput = bindInputValue(
        createTextInput({
          value: row.value,
          type: isSecret ? "password" : "text",
          placeholder: valPlaceholder,
          ariaLabel: `${valPlaceholder} ${index + 1}`,
          spellcheck: false,
          autocomplete: "off",
          className: "mcp-input-mono mcp-kv-val",
        }),
        value => {
          row.value = value;
        },
      );
      const toggleVis = button(
        "",
        "显示或隐藏值",
        () => {
          const show = valInput.type === "password";
          valInput.type = show ? "text" : "password";
          toggleVis.replaceChildren(icon(show ? "eyeOff" : "eye"));
        },
        "icon-button mcp-kv-icon",
      );
      toggleVis.append(icon("eye"));
      const removeBtn = button(
        "",
        "移除此行",
        () => {
          rows.splice(index, 1);
          setEnvError("");
          setHeaderError("");
          setFormError("");
          renderKvList(container, rows, keyPlaceholder, valPlaceholder, isSecret);
        },
        "icon-button mcp-kv-icon",
      );
      removeBtn.append(icon("trash"));
      line.append(keyInput, valInput, toggleVis, removeBtn);
      container.append(line);
    });
  };
  const addEnvBtn = createButton({
    label: "添加环境变量",
    icon: icon("plus"),
    variant: "secondary",
    size: "sm",
    onClick: () => {
      draft.envRows.push({ key: "", value: "" });
      renderKvList(envList, draft.envRows, "变量名（如 API_KEY）", "变量值", true);
      envList.lastElementChild?.querySelector("input")?.focus();
    },
  });
  const envHead = element("div", "mcp-form-label-row");
  envHead.append(element("span", "mcp-form-label", "环境变量（env）"), addEnvBtn);
  renderKvList(envList, draft.envRows, "变量名（如 API_KEY）", "变量值", true);
  envSection.append(envHead, envList);

  // 用户要求（2026-12-07）：Windows ↔ WSL 跨系统适配由服务端自动处理，不在弹窗中要求用户手动填写 WSL 覆盖命令。
  stdioPanel.append(
    createFieldSlot({ label: "启动命令", required: true, control: cmdInput, errorNode: cmdError }),
    createFieldSlot({ label: "启动参数", hint: "留空表示无参数", control: argsInput }),
    createFieldSlot({ label: "工作目录（可选）", control: cwdInput }),
    envSection,
  );

  // HTTP / SSE 配置区
  const remotePanel = element("div", "mcp-transport-panel");
  const urlError = createReservedError();
  const urlInput = bindInputValue(
    createTextInput({
      value: draft.url,
      placeholder: "https://mcp.example.com/mcp",
      ariaLabel: "服务 URL 地址",
      spellcheck: false,
      autocomplete: "off",
      className: "mcp-input-mono",
    }),
    value => {
      draft.url = value;
      clearFieldError(urlInput, urlError);
    },
  );
  const addHeaderBtn = createButton({
    label: "添加请求头",
    icon: icon("plus"),
    variant: "secondary",
    size: "sm",
    onClick: () => {
      draft.headerRows.push({ key: "", value: "" });
      renderKvList(headerList, draft.headerRows, "Header 名称（如 Authorization）", "Header 值", true);
      headerList.lastElementChild?.querySelector("input")?.focus();
    },
  });
  const headerHead = element("div", "mcp-form-label-row");
  headerHead.append(element("span", "mcp-form-label", "请求头（headers）"), addHeaderBtn);
  renderKvList(headerList, draft.headerRows, "Header 名称（如 Authorization）", "Header 值", true);
  headerSection.append(headerHead, headerList);

  remotePanel.append(createFieldSlot({ label: "服务地址（URL）", required: true, control: urlInput, errorNode: urlError }), headerSection);

  modal.body.append(stdioPanel, remotePanel);

  // 新建模式提供“创建后立即开启的实例”多选区
  if (!isEdit && instances.length > 0) {
    const instGroup = element("div", "mcp-form-field");
    instGroup.append(element("div", "mcp-form-label-row", ""));
    instGroup.firstElementChild.append(
      element("span", "mcp-form-label", "创建后立即开启的实例"),
      element("span", "mcp-form-hint", "也可留空，稍后在矩阵中勾选"),
    );
    const instGrid = element("div", "mcp-modal-inst-grid");
    for (const inst of instances) {
      const item = element("label", `mcp-modal-inst-chip${inst.available ? "" : " is-disabled"}`);
      const cb = createCheckbox({
        checked: draft.enabledInstances.has(inst.id),
        disabled: !inst.available,
        ariaLabel: `创建后同步到 ${instanceDisplayLabel(inst)}`,
        onChange: checked => {
          if (checked) draft.enabledInstances.add(inst.id);
          else draft.enabledInstances.delete(inst.id);
        },
      });
      const glyph = icon(inst.backend);
      glyph.classList.add("mcp-modal-brand-icon");
      item.append(cb, glyph, element("span", "", instanceDisplayLabel(inst)));
      if (!inst.available) item.title = inst.error || "实例离线";
      instGrid.append(item);
    }
    instGroup.append(instGrid);
    modal.body.append(instGroup);
  }

  const syncTransportPanels = () => {
    const isStdio = draft.transport === "stdio";
    stdioPanel.hidden = !isStdio;
    remotePanel.hidden = isStdio;
  };
  syncTransportPanels();

  function clearFieldError(input, errNode) {
    input.removeAttribute("aria-invalid");
    errNode.textContent = "";
    setFormError("");
  }
  function setFieldError(input, errNode, message) {
    if (message) {
      input.setAttribute("aria-invalid", "true");
      errNode.textContent = message;
    } else {
      input.removeAttribute("aria-invalid");
      errNode.textContent = "";
    }
  }

  const cancelBtn = createButton({
    label: "取消",
    variant: "secondary",
    size: "md",
    onClick: () => modal.requestClose("cancel"),
  });
  const saveBtn = createButton({
    label: isEdit ? "保存并同步" : "添加 MCP",
    variant: "primary",
    size: "md",
    onClick: async () => {
      if (saving) return;
      const check = validateMcpDraft(draft, { mode: isEdit ? "update" : "create", existingIds });
      setFieldError(idInput, idError, check.errors.id);
      setFieldError(cmdInput, cmdError, check.errors.command);
      setFieldError(urlInput, urlError, check.errors.url);
      setEnvError(draft.transport === "stdio" ? check.errors.kv : "");
      setHeaderError(draft.transport !== "stdio" ? check.errors.kv : "");
      if (!check.valid) {
        const firstInvalid = modal.body.querySelector("[aria-invalid='true']");
        if (firstInvalid) firstInvalid.focus();
        else (draft.transport === "stdio" ? envError : headerError).scrollIntoView?.({ block: "nearest" });
        return;
      }

      const payloadServer =
        draft.transport === "stdio"
          ? {
              id: draft.id.trim(),
              transport: "stdio",
              command: draft.command.trim(),
              args: parseArgsText(draft.argsText),
              env: rowsToObject(draft.envRows),
              ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
            }
          : {
              id: draft.id.trim(),
              transport: draft.transport,
              url: draft.url.trim(),
              headers: rowsToObject(draft.headerRows),
            };

      saving = true;
      setFormError("");
      cancelBtn.disabled = true;
      setButtonLoading(saveBtn, true, { busyLabel: isEdit ? "正在保存" : "正在添加" });
      try {
        await onSave({
          mode: isEdit ? "update" : "create",
          server: payloadServer,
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
    initialFocus: isEdit ? (draft.transport === "stdio" ? cmdInput : urlInput) : idInput,
  });
  return modal;
}

/**
 * 打开「从实例导入」弹窗：批量将原生配置中未纳管的 MCP 吸收进统一仓库；
 * 用户要求（2026-12-09）：当同一 MCP 在多个实例中的凭据或配置不同时，在导入弹窗内单选其中一个实例导入，
 * 并由后端同步覆盖其他已开启该 MCP 的在线实例，确保所有实例共用同一份配置。
 */
export function openMcpImportModal({ discovered = [], instances = [], onImport, onClose = null, returnFocus = null }) {
  const instMap = new Map(instances.map(i => [i.id, i]));
  const selected = new Map();
  const chosenSources = new Map();
  for (const item of discovered) {
    selected.set(item.id, item);
    chosenSources.set(item.id, item.sourceInstanceId || item.sources?.[0] || "");
  }
  let importing = false;
  let closed = false;
  const itemControls = [];

  const modal = createModalDialog({
    title: "从实例导入 MCP",
    subtitle: "扫描全部已接入且在线实例的未纳管用户级配置；导入后将作为统一配置并同步覆盖其他已开启该 MCP 的在线实例。",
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
  if (!discovered.length) {
    const empty = element("div", "mcp-import-empty");
    empty.append(icon("check"), element("span", "", "所有在线实例中的用户级 MCP 服务均已纳入统一列表，暂无待导入项。"));
    listWrap.append(empty);
  } else {
    for (const item of discovered) {
      const sourceOptions = Array.isArray(item.sourceOptions) ? item.sourceOptions : [];
      const hasMultiChoice = Boolean(item.hasSourceDiff) && sourceOptions.length > 1;
      // DESIGN.md 第 53/61 条：卡片内含互斥单选来源选择器时，外层使用 div 避免整卡点击产生歧义，由复选框与单选组各自承担交互。
      const row = element(hasMultiChoice ? "div" : "label", `mcp-import-item${hasMultiChoice ? " is-multi-source" : ""}`);
      const cb = createCheckbox({
        checked: selected.has(item.id),
        ariaLabel: `选择导入 ${item.id}`,
        onChange: checked => {
          if (importing) return;
          if (checked) selected.set(item.id, item);
          else selected.delete(item.id);
          syncFoot();
        },
      });
      itemControls.push(cb);
      const copy = element("div", "mcp-import-item-copy");
      const top = element("div", "mcp-import-item-top");
      const transportBadge = createBadge({
        label: item.transport,
        variant: "neutral",
        size: "sm",
        className: "mcp-badge-mono",
      });
      top.append(element("span", "mcp-server-name", item.id), transportBadge);
      if (hasMultiChoice) {
        top.append(createBadge({ label: "多实例存在差异 · 请单选来源", variant: "warning", size: "sm" }));
      }
      copy.append(top);

      if (hasMultiChoice) {
        if (item.sourceDiffNote) {
          copy.append(element("div", "mcp-import-conflict-note", item.sourceDiffNote));
        }
        const picker = element("div", "mcp-import-source-picker");
        picker.setAttribute("role", "radiogroup");
        picker.setAttribute("aria-label", `选择 ${item.id} 的导入来源实例`);
        const radioName = `mcp-import-src-${item.id}`;
        const optionNodes = [];
        for (const opt of sourceOptions) {
          const optRow = element("label", "mcp-import-source-option");
          const radio = element("input", "mcp-import-source-radio");
          radio.type = "radio";
          radio.name = radioName;
          radio.value = opt.instanceId;
          const isCurrent = (chosenSources.get(item.id) || "") === opt.instanceId;
          radio.checked = isCurrent;
          optRow.classList.toggle("is-selected", isCurrent);

          radio.addEventListener("change", () => {
            if (importing || !radio.checked) return;
            chosenSources.set(item.id, opt.instanceId);
            transportBadge.textContent = opt.transport || item.transport;
            for (const entry of optionNodes) {
              entry.node.classList.toggle("is-selected", entry.instanceId === opt.instanceId);
            }
          });
          itemControls.push(radio);

          const optCopy = element("div", "mcp-import-source-option-copy");
          const optHead = element("div", "mcp-import-source-option-head");
          const inst = instMap.get(opt.instanceId);
          if (inst) {
            const glyph = icon(inst.backend);
            optHead.append(glyph, element("span", "mcp-import-source-option-name", instanceDisplayLabel(inst)));
          } else {
            optHead.append(element("span", "mcp-import-source-option-name", opt.instanceId));
          }
          if (opt.variantLabel) {
            optHead.append(createBadge({ label: opt.variantLabel, variant: "info", size: "sm" }));
          }
          if (!opt.enabled) {
            optHead.append(createBadge({ label: "当前已关闭", variant: "neutral", size: "sm" }));
          }
          optCopy.append(optHead);
          if (opt.targetPreview) {
            optCopy.append(element("div", "mcp-import-preview", opt.targetPreview));
          }
          optRow.append(radio, optCopy);
          optionNodes.push({ instanceId: opt.instanceId, node: optRow });
          picker.append(optRow);
        }
        copy.append(picker);
      } else {
        if (item.targetPreview) {
          copy.append(element("div", "mcp-import-preview", item.targetPreview));
        }
        const sources = element("div", "mcp-import-sources");
        for (const instId of item.sources || []) {
          const inst = instMap.get(instId);
          const tag = element("span", "mcp-import-source-chip");
          if (inst) {
            const glyph = icon(inst.backend);
            tag.append(glyph, element("span", "", instanceDisplayLabel(inst)));
          } else {
            tag.textContent = instId;
          }
          sources.append(tag);
        }
        copy.append(sources);
      }
      row.append(cb, copy);
      listWrap.append(row);
    }
  }
  modal.body.append(listWrap);

  const countText = element("span", "mcp-import-foot-count");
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
    onClick: async () => {
      if (importing || !selected.size) return;
      importing = true;
      setImportError("");
      cancelBtn.disabled = true;
      listWrap.classList.add("is-importing");
      for (const ctrl of itemControls) ctrl.disabled = true;
      setButtonLoading(importBtn, true, { busyLabel: "正在导入" });
      try {
        const items = [...selected.values()].map(item => ({
          id: item.id,
          sourceInstanceId: chosenSources.get(item.id) || item.sourceInstanceId,
        }));
        await onImport(items);
        if (!closed) modal.close("imported");
      } catch (error) {
        if (!closed) {
          setImportError(error?.message || "导入失败，请重新读取后重试", { scrollIntoView: true });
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
    countText.textContent = discovered.length ? `已选择 ${n} / ${discovered.length} 项` : "";
    importBtn.disabled = importing || n === 0;
  }
  syncFoot();

  modal.foot.classList.add("mcp-modal-foot--split");
  modal.foot.append(countText, element("div", "mcp-modal-foot-actions"));
  modal.foot.lastElementChild.append(cancelBtn, importBtn);
  modal.open();
  return modal;
}

/**
 * 打开「查看原生配置映射」弹窗：调用后端真实三端 Codec 生成 TOML / JSON 片段，所见即所写；
 * 若当前存在与统一仓库配置不一致的已开启实例，按需展示差异并支持一键同步统一。
 */
export function openMcpPreviewModal({
  serverId,
  server = null,
  instances = [],
  hasWsl = false,
  canSync = false,
  onSync = null,
  fetchPreview,
  onClose = null,
  returnFocus = null,
}) {
  let activeTab = "codex";
  let wslMode = false;
  let previews = null;
  let loading = true;
  let loadError = "";
  let loadToken = 0;
  let abortController = null;
  let closed = false;
  let syncing = false;
  let currentDiffs = Array.isArray(server?.instanceDiffs) ? [...server.instanceDiffs] : [];

  const modal = createModalDialog({
    title: `原生配置映射 · ${serverId}`,
    subtitle: "以下片段由后端真实写入 Codec 生成，与勾选实例时实际落盘内容完全一致。",
    className: "mcp-modal-dialog",
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: true,
    returnFocus: normalizeReturnFocus(returnFocus),
    canClose: () => !syncing,
    onClose: detail => {
      closed = true;
      abortController?.abort();
      abortController = null;
      return onClose?.(detail);
    },
  });

  const bar = element("div", "mcp-preview-bar");
  const seg = createSegmented({
    value: activeTab,
    ariaLabel: "选择目标后端格式",
    options: [
      { value: "codex", label: "Codex · config.toml" },
      { value: "claude", label: "Claude · .claude.json" },
      { value: "antigravity", label: "Antigravity · mcp_config.json" },
    ],
    onChange: next => {
      activeTab = next;
      renderCode();
    },
  });
  bar.append(seg.root);

  if (hasWsl) {
    const wslToggle = element("label", "mcp-preview-wsl-toggle");
    const cb = createCheckbox({
      checked: false,
      ariaLabel: "按 WSL 环境预览投影结果",
      onChange: checked => {
        wslMode = checked;
        void load();
      },
    });
    wslToggle.append(cb, element("span", "", "预览 WSL 投影"));
    bar.append(wslToggle);
  }

  const codePre = element("pre", "mcp-code-preview");
  const diffHost = element("div", "mcp-diff-host");
  const syncErrorNode = createDynamicError("mcp-modal-submit-error");
  const setSyncError = (message, opts) => setDynamicError(modal.body, syncErrorNode, message, opts);

  const copyBtn = createButton({
    label: "复制片段",
    icon: icon("copy"),
    variant: "secondary",
    size: "md",
    disabled: true,
    onClick: async () => {
      const text = currentSnippet();
      if (!text) return;
      const ok = await copyText(text, { silent: true });
      if (ok) notice("已复制原生配置片段");
      else notice("复制失败，请手动选中复制", true);
    },
  });
  const closeBtn = createButton({
    label: "关闭",
    variant: "primary",
    size: "md",
    onClick: () => modal.requestClose("close"),
  });

  function renderDiffHost() {
    const hadSyncFocus = typeof document !== "undefined" && diffHost.contains(document.activeElement);
    diffHost.replaceChildren();
    diffHost.hidden = currentDiffs.length === 0;
    if (!currentDiffs.length) {
      if (hadSyncFocus && !closed) closeBtn.focus?.();
      return;
    }
    const syncBtn =
      canSync && typeof onSync === "function"
        ? createButton({
            label: "同步到全部已开启实例",
            variant: "secondary",
            size: "sm",
            onClick: async () => {
              if (syncing) return;
              syncing = true;
              setSyncError("");
              closeBtn.disabled = true;
              setButtonLoading(syncBtn, true, { busyLabel: "正在同步" });
              try {
                const updatedServer = await onSync();
                if (closed) return;
                currentDiffs = Array.isArray(updatedServer?.instanceDiffs) ? [...updatedServer.instanceDiffs] : [];
                renderDiffHost();
              } catch (error) {
                if (!closed) {
                  setSyncError(error?.message || "同步失败，请重新读取核对后重试", { scrollIntoView: true });
                }
              } finally {
                syncing = false;
                if (!closed) {
                  closeBtn.disabled = false;
                  setButtonLoading(syncBtn, false);
                }
              }
            },
          })
        : null;
    const section = buildInstanceDiffsSection({
      diffs: currentDiffs,
      instances,
      note: "所有实例共用统一仓库配置；同步后将用上方原生映射覆盖上述已开启的在线实例。",
      actionButton: syncBtn,
    });
    if (section) diffHost.append(section);
  }
  renderDiffHost();

  modal.body.append(bar, codePre, diffHost);
  modal.foot.append(copyBtn, closeBtn);

  function currentSnippet() {
    if (!previews) return "";
    if (activeTab === "codex") return previews.codexToml || "";
    if (activeTab === "claude") return previews.claudeJson || "";
    return previews.antigravityJson || "";
  }

  function renderCode() {
    if (loading) {
      codePre.textContent = "正在生成原生映射预览…";
      copyBtn.disabled = true;
      return;
    }
    if (loadError) {
      codePre.textContent = loadError;
      copyBtn.disabled = true;
      return;
    }
    codePre.textContent = currentSnippet() || "（无内容）";
    copyBtn.disabled = !currentSnippet();
  }

  async function load() {
    abortController?.abort();
    abortController = typeof AbortController === "function" ? new AbortController() : null;
    const token = ++loadToken;
    loading = true;
    loadError = "";
    renderCode();
    try {
      const res = await fetchPreview(serverId, wslMode, abortController?.signal);
      if (closed || token !== loadToken) return;
      previews = res?.previews || null;
    } catch (error) {
      if (closed || token !== loadToken || error?.name === "AbortError") return;
      loadError = error?.message || "无法生成原生映射预览";
    } finally {
      if (!closed && token === loadToken) {
        loading = false;
        renderCode();
      }
    }
  }

  modal.open();
  void load();
  return modal;
}
