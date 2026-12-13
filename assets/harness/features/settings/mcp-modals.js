// 跨实例统一 MCP 桌面端弹窗集合：新增/编辑表单、从实例导入、三端原生映射预览。
// 公共表单字段工具与弹窗外壳统一复用 extension-modals-common.js。

import { createBadge } from "../../ui/badge.js";
import { createButton, setButtonLoading } from "../../ui/button.js";
import { createCheckbox } from "../../ui/checkbox.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createTextInput } from "../../ui/input.js";
import { createSegmented } from "../../ui/segmented.js";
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
import { formatArgsText, parseArgsText, validateMcpDraft } from "./mcp-header-model.js";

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
export function openMcpEditModal({ mode = "create", server = null, instances = [], existingIds = new Set(), onSave, onClose = null, returnFocus = null }) {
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
    enabledInstances: initialEnabledInstanceSet(instances, server, isEdit),
  };
  const initialSig = serializeDraftSignature(draft);

  let idInput;
  let idError;
  let cmdInput;
  let cmdError;
  let urlInput;
  let urlError;
  let envError;
  let headerError;
  let setEnvError;
  let setHeaderError;

  const { modal, setFormError } = createExtensionFormModal({
    title: isEdit ? `编辑 MCP · ${server.id}` : "添加 MCP 服务",
    subtitle: isEdit ? "保存后将同步更新该服务当前已勾选且在线的实例原生配置。" : "填写统一规范配置，并勾选需要立即同步写入的会话实例。",
    dialogClassName: "mcp-modal-dialog",
    discardMessage: "当前表单内容尚未保存，关闭后修改将丢失。",
    confirmLabel: isEdit ? "保存并同步" : "添加 MCP",
    busyLabel: isEdit ? "正在保存" : "正在添加",
    canDiscardWithoutConfirm: () => serializeDraftSignature(draft) === initialSig,
    validateAndBuild: () => {
      const check = validateMcpDraft(draft, { mode: isEdit ? "update" : "create", existingIds });
      setFieldError(idInput, idError, check.errors.id);
      setFieldError(cmdInput, cmdError, check.errors.command);
      setFieldError(urlInput, urlError, check.errors.url);
      setEnvError(draft.transport === "stdio" ? check.errors.kv : "");
      setHeaderError(draft.transport !== "stdio" ? check.errors.kv : "");
      if (!check.valid) {
        return {
          valid: false,
          fallbackErrorEl: draft.transport === "stdio" ? envError : headerError,
        };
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
      return {
        valid: true,
        payload: {
          mode: isEdit ? "update" : "create",
          server: payloadServer,
          enabledInstances: isEdit ? undefined : [...draft.enabledInstances],
        },
      };
    },
    onSave,
    onClose,
    returnFocus,
  });

  const clearFormError = () => setFormError("");

  idError = createReservedError();
  idInput = bindInputValue(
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
      clearFieldError(idInput, idError, clearFormError);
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
      clearFormError();
      syncTransportPanels();
    },
  });
  modal.body.append(
    createFieldSlot({
      label: "传输类型",
      control: transportSeg.root,
    }),
  );

  const stdioPanel = element("div", "mcp-transport-panel");
  cmdError = createReservedError();
  cmdInput = bindInputValue(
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
      clearFieldError(cmdInput, cmdError, clearFormError);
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

  // 环境变量与请求头 KV 列表（底部校验错误按需挂载，无错误时不占底部空间）
  const envSection = element("div", "mcp-kv-section");
  envError = createDynamicError();
  const envList = element("div", "mcp-kv-list");
  const headerSection = element("div", "mcp-kv-section");
  headerError = createDynamicError();
  const headerList = element("div", "mcp-kv-list");

  setEnvError = (message, opts) => setDynamicError(envSection, envError, message, opts);
  setHeaderError = (message, opts) => setDynamicError(headerSection, headerError, message, opts);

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
          clearFormError();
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
          clearFormError();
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

  const remotePanel = element("div", "mcp-transport-panel");
  urlError = createReservedError();
  urlInput = bindInputValue(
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
      clearFieldError(urlInput, urlError, clearFormError);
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

  if (!isEdit && instances.length > 0) {
    modal.body.append(
      createTargetInstancesField({
        label: "创建后立即开启的实例",
        hint: "也可留空，稍后在矩阵中勾选",
        instances,
        selectedIds: draft.enabledInstances,
        ariaLabelForInstance: inst => `创建后同步到 ${instanceDisplayLabel(inst)}`,
      }),
    );
  }

  const syncTransportPanels = () => {
    const isStdio = draft.transport === "stdio";
    stdioPanel.hidden = !isStdio;
    remotePanel.hidden = isStdio;
  };
  syncTransportPanels();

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
  const initialSelected = new Map();
  const chosenSources = new Map();
  for (const item of discovered) {
    initialSelected.set(item.id, item);
    chosenSources.set(item.id, item.sourceInstanceId || item.sources?.[0] || "");
  }

  return createExtensionImportModal({
    title: "从实例导入 MCP",
    subtitle: "扫描全部已接入且在线实例的未纳管用户级配置；导入后将作为统一配置并同步覆盖其他已开启该 MCP 的在线实例。",
    emptyText: "所有在线实例中的用户级 MCP 服务均已纳入统一列表，暂无待导入项。",
    discovered,
    initialSelected,
    splitFooter: true,
    fallbackError: "导入失败，请重新读取后重试",
    onImport,
    onClose,
    returnFocus,
    buildPayloadItem: item => ({
      id: item.id,
      sourceInstanceId: chosenSources.get(item.id) || item.sourceInstanceId,
    }),
    renderItem: (item, { selected, isImporting, registerControl, syncFoot }) => {
      const sourceOptions = Array.isArray(item.sourceOptions) ? item.sourceOptions : [];
      const hasMultiChoice = Boolean(item.hasSourceDiff) && sourceOptions.length > 1;
      // DESIGN.md 第 53/61 条：卡片内含互斥单选来源选择器时，外层使用 div 避免整卡点击产生歧义，由复选框与单选组各自承担交互。
      const row = element(hasMultiChoice ? "div" : "label", `mcp-import-item${hasMultiChoice ? " is-multi-source" : ""}`);
      const cb = createImportSelectionCheckbox({
        item,
        ariaLabel: `选择导入 ${item.id}`,
        selected,
        isImporting,
        registerControl,
        syncFoot,
      });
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
            if (isImporting() || !radio.checked) return;
            chosenSources.set(item.id, opt.instanceId);
            transportBadge.textContent = opt.transport || item.transport;
            for (const entry of optionNodes) {
              entry.node.classList.toggle("is-selected", entry.instanceId === opt.instanceId);
            }
          });
          registerControl(radio);

          const optCopy = element("div", "mcp-import-source-option-copy");
          const optHead = element("div", "mcp-import-source-option-head");
          const inst = instMap.get(opt.instanceId);
          if (inst) {
            optHead.append(icon(inst.backend), element("span", "mcp-import-source-option-name", instanceDisplayLabel(inst)));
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
        copy.append(createInstanceSourceChips(item.sources || [], instMap));
      }
      row.append(cb, copy);
      return row;
    },
  });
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
  let syncing = false;
  let currentDiffs = Array.isArray(server?.instanceDiffs) ? [...server.instanceDiffs] : [];

  const snippetFor = previews => {
    if (!previews) return "";
    if (activeTab === "codex") return previews.codexToml || "";
    if (activeTab === "claude") return previews.claudeJson || "";
    return previews.antigravityJson || "";
  };

  const detailView = createExtensionAsyncDetailModal({
    title: `原生配置映射 · ${serverId}`,
    subtitle: "以下片段由后端真实写入 Codec 生成，与勾选实例时实际落盘内容完全一致。",
    dialogClassName: "mcp-modal-dialog",
    copyLabel: "复制片段",
    copySuccessText: "已复制原生配置片段",
    getCopyText: snippetFor,
    canClose: () => !syncing,
    useRequestClose: true,
    fetchData: async signal => (await fetchPreview(serverId, wslMode, signal))?.previews || null,
    loadErrorFallback: "无法生成原生映射预览",
    onClose,
    returnFocus,
    onRender: ({ data, loading, loadError, codePre, copyBtn }) => {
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
      const snippet = snippetFor(data);
      codePre.textContent = snippet || "（无内容）";
      copyBtn.disabled = !snippet;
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
      detailView.render();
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
        void detailView.load();
      },
    });
    wslToggle.append(cb, element("span", "", "预览 WSL 投影"));
    bar.append(wslToggle);
  }

  const diffHost = element("div", "mcp-diff-host");
  const syncErrorNode = createDynamicError("mcp-modal-submit-error");
  const setSyncError = (message, opts) => setDynamicError(detailView.modal.body, syncErrorNode, message, opts);

  function renderDiffHost() {
    const hadSyncFocus = typeof document !== "undefined" && diffHost.contains(document.activeElement);
    diffHost.replaceChildren();
    diffHost.hidden = currentDiffs.length === 0;
    if (!currentDiffs.length) {
      if (hadSyncFocus && !detailView.isClosed()) detailView.closeBtn.focus?.();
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
              detailView.closeBtn.disabled = true;
              setButtonLoading(syncBtn, true, { busyLabel: "正在同步" });
              try {
                const updatedServer = await onSync();
                if (detailView.isClosed()) return;
                currentDiffs = Array.isArray(updatedServer?.instanceDiffs) ? [...updatedServer.instanceDiffs] : [];
                renderDiffHost();
              } catch (error) {
                if (!detailView.isClosed()) {
                  setSyncError(error?.message || "同步失败，请重新读取核对后重试", { scrollIntoView: true });
                }
              } finally {
                syncing = false;
                if (!detailView.isClosed()) {
                  detailView.closeBtn.disabled = false;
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

  detailView.modal.body.append(bar, detailView.codePre, diffHost);
  detailView.modal.open();
  void detailView.load();
  return detailView.modal;
}
