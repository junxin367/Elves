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
import {
  formatArgsText, instanceDisplayLabel, parseArgsText, validateMcpDraft,
} from "./mcp-header-model.js";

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
  node.setAttribute("aria-live", "polite");
  return node;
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
 * 打开新增或编辑统一 MCP 服务弹窗（遵循 DESIGN.md：表单弹窗禁止点击遮罩关闭、未保存关闭二次确认、18px 预留错误槽）。
 */
export function openMcpEditModal({
  mode = "create",
  server = null,
  instances = [],
  existingIds = new Set(),
  focusWslOverride = false,
  onSave,
  onClose = null,
  returnFocus = null,
}) {
  const isEdit = mode === "update" && Boolean(server);
  const hasWslInstances = instances.some(inst => inst.isWsl);
  const draft = {
    id: isEdit ? String(server.id || "") : "",
    transport: isEdit ? String(server.transport || "stdio") : "stdio",
    command: isEdit ? String(server.command || "") : "",
    argsText: isEdit ? formatArgsText(server.args || []) : "",
    cwd: isEdit ? String(server.cwd || "") : "",
    wslCommand: isEdit ? String(server.wslCommand || "") : "",
    wslArgsText: isEdit ? formatArgsText(server.wslArgs || []) : "",
    envRows: isEdit ? objectToRows(server.env) : [],
    url: isEdit ? String(server.url || "") : "",
    headerRows: isEdit ? objectToRows(server.headers) : [],
    enabledInstances: new Set(
      isEdit
        ? instances.filter(i => server?.enabled?.[i.id]).map(i => i.id)
        : instances.filter(i => i.available && !i.isWsl).map(i => i.id)
    ),
  };

  const snapshotSignature = () => JSON.stringify({
    ...draft,
    enabledInstances: [...draft.enabledInstances].sort(),
  });
  const initialSig = snapshotSignature();
  let saving = false;
  let forceClosing = false;

  const modal = createModalDialog({
    title: isEdit ? `编辑 MCP · ${server.id}` : "添加 MCP 服务",
    subtitle: isEdit
      ? "保存后将同步更新该服务当前已勾选且在线的实例原生配置。"
      : "填写统一规范配置，并勾选需要立即同步写入的会话实例。",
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
      const confirmed = await confirmAction(
        "放弃未保存的修改？",
        "当前表单内容尚未保存，关闭后修改将丢失。",
        "放弃并关闭",
        true,
      );
      if (confirmed) {
        forceClosing = true;
        modal.close(reason);
      }
    },
  });

  // 名称
  const idError = createReservedError();
  const idInput = bindInputValue(createTextInput({
    value: draft.id,
    placeholder: "例如 context7、figma、mcp-server-tapd",
    ariaLabel: "MCP 服务名称",
    disabled: isEdit,
    spellcheck: false,
    autocomplete: "off",
    className: "mcp-input-mono",
  }), value => {
    draft.id = value;
    clearFieldError(idInput, idError);
  });
  modal.body.append(createFieldSlot({
    label: "服务名称（ID）",
    required: true,
    hint: isEdit ? "服务名称不可修改" : "仅支持字母、数字及 - _ . @",
    control: idInput,
    errorNode: idError,
  }));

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
      syncTransportPanels();
    },
  });
  modal.body.append(createFieldSlot({
    label: "传输类型",
    control: transportSeg.root,
  }));

  // stdio 配置区
  const stdioPanel = element("div", "mcp-transport-panel");
  const cmdError = createReservedError();
  const cmdInput = bindInputValue(createTextInput({
    value: draft.command,
    placeholder: "例如 npx、uvx 或可执行文件完整路径",
    ariaLabel: "启动命令",
    spellcheck: false,
    autocomplete: "off",
    className: "mcp-input-mono",
  }), value => {
    draft.command = value;
    clearFieldError(cmdInput, cmdError);
  });
  const argsInput = bindInputValue(createTextInput({
    value: draft.argsText,
    placeholder: "例如 -y @upstash/context7-mcp（空格分隔，含空格参数用引号）",
    ariaLabel: "启动参数",
    spellcheck: false,
    autocomplete: "off",
    className: "mcp-input-mono",
  }), value => { draft.argsText = value; });
  const cwdInput = bindInputValue(createTextInput({
    value: draft.cwd,
    placeholder: "留空使用默认工作目录",
    ariaLabel: "工作目录（可选）",
    spellcheck: false,
    autocomplete: "off",
    className: "mcp-input-mono",
  }), value => { draft.cwd = value; });

  // 环境变量 KV 列表
  const envSection = element("div", "mcp-kv-section");
  const envError = createReservedError();
  const envList = element("div", "mcp-kv-list");
  const renderKvList = (container, rows, keyPlaceholder, valPlaceholder, isSecret = true) => {
    container.replaceChildren();
    rows.forEach((row, index) => {
      const line = element("div", "mcp-kv-row");
      const keyInput = bindInputValue(createTextInput({
        value: row.key,
        placeholder: keyPlaceholder,
        ariaLabel: `${keyPlaceholder} ${index + 1}`,
        spellcheck: false,
        autocomplete: "off",
        className: "mcp-input-mono mcp-kv-key",
      }), value => { row.key = value; envError.textContent = ""; headerError.textContent = ""; });
      const valInput = bindInputValue(createTextInput({
        value: row.value,
        type: isSecret ? "password" : "text",
        placeholder: valPlaceholder,
        ariaLabel: `${valPlaceholder} ${index + 1}`,
        spellcheck: false,
        autocomplete: "off",
        className: "mcp-input-mono mcp-kv-val",
      }), value => { row.value = value; });
      const toggleVis = button("", "显示或隐藏值", () => {
        const show = valInput.type === "password";
        valInput.type = show ? "text" : "password";
        toggleVis.replaceChildren(icon(show ? "eyeOff" : "eye"));
      }, "icon-button mcp-kv-icon");
      toggleVis.append(icon("eye"));
      const removeBtn = button("", "移除此行", () => {
        rows.splice(index, 1);
        renderKvList(container, rows, keyPlaceholder, valPlaceholder, isSecret);
      }, "icon-button mcp-kv-icon");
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
  envSection.append(envHead, envList, envError);

  // WSL 命令覆盖区（仅在检测到 WSL 实例或已有覆盖值时展示）
  const wslSection = element("div", `mcp-wsl-override-box${focusWslOverride ? " is-highlighted" : ""}`);
  const wslCmdError = createReservedError();
  const wslCmdInput = bindInputValue(createTextInput({
    value: draft.wslCommand,
    placeholder: "Linux 可执行路径或命令（如 /usr/local/bin/gitnest-mcp）",
    ariaLabel: "WSL 覆盖命令",
    spellcheck: false,
    autocomplete: "off",
    className: "mcp-input-mono",
  }), value => {
    draft.wslCommand = value;
    clearFieldError(wslCmdInput, wslCmdError);
  });
  const wslArgsInput = bindInputValue(createTextInput({
    value: draft.wslArgsText,
    placeholder: "留空复用上方启动参数",
    ariaLabel: "WSL 覆盖参数",
    spellcheck: false,
    autocomplete: "off",
    className: "mcp-input-mono",
  }), value => {
    draft.wslArgsText = value;
    clearFieldError(wslCmdInput, wslCmdError);
  });
  const wslHead = element("div", "mcp-wsl-override-head");
  wslHead.append(
    element("span", "mcp-form-label", "WSL 环境命令覆盖（可选）"),
    createBadge({ label: "跨系统适配", variant: focusWslOverride ? "warning" : "neutral", size: "sm" }),
  );
  wslSection.append(
    wslHead,
    element("p", "mcp-wsl-override-desc", "npx / uvx 等跨平台命令会自动适配；若上方使用了 Windows 盘符路径或 .exe，请在此填写 WSL 内对应的 Linux 命令。"),
    createFieldSlot({ label: "WSL 启动命令", control: wslCmdInput, errorNode: wslCmdError }),
    createFieldSlot({ label: "WSL 启动参数（可选）", control: wslArgsInput }),
  );
  wslSection.hidden = !hasWslInstances && !draft.wslCommand && !focusWslOverride;

  stdioPanel.append(
    createFieldSlot({ label: "启动命令", required: true, control: cmdInput, errorNode: cmdError }),
    createFieldSlot({ label: "启动参数", hint: "留空表示无参数", control: argsInput }),
    createFieldSlot({ label: "工作目录（可选）", control: cwdInput }),
    envSection,
    wslSection,
  );

  // HTTP / SSE 配置区
  const remotePanel = element("div", "mcp-transport-panel");
  const urlError = createReservedError();
  const urlInput = bindInputValue(createTextInput({
    value: draft.url,
    placeholder: "https://mcp.example.com/mcp",
    ariaLabel: "服务 URL 地址",
    spellcheck: false,
    autocomplete: "off",
    className: "mcp-input-mono",
  }), value => {
    draft.url = value;
    clearFieldError(urlInput, urlError);
  });
  const headerSection = element("div", "mcp-kv-section");
  const headerError = createReservedError();
  const headerList = element("div", "mcp-kv-list");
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
  headerSection.append(headerHead, headerList, headerError);

  remotePanel.append(
    createFieldSlot({ label: "服务地址（URL）", required: true, control: urlInput, errorNode: urlError }),
    headerSection,
  );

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

  const formError = createReservedError();
  formError.classList.add("mcp-modal-submit-error");
  modal.body.append(formError);

  const syncTransportPanels = () => {
    const isStdio = draft.transport === "stdio";
    stdioPanel.hidden = !isStdio;
    remotePanel.hidden = isStdio;
  };
  syncTransportPanels();

  function clearFieldError(input, errNode) {
    input.removeAttribute("aria-invalid");
    errNode.textContent = "";
    formError.textContent = "";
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
      setFieldError(wslCmdInput, wslCmdError, check.errors.wslCommand);
      setFieldError(urlInput, urlError, check.errors.url);
      envError.textContent = draft.transport === "stdio" ? check.errors.kv : "";
      headerError.textContent = draft.transport !== "stdio" ? check.errors.kv : "";
      if (!check.valid) {
        const firstInvalid = modal.body.querySelector("[aria-invalid='true']");
        firstInvalid?.focus();
        return;
      }

      const payloadServer = draft.transport === "stdio"
        ? {
          id: draft.id.trim(),
          transport: "stdio",
          command: draft.command.trim(),
          args: parseArgsText(draft.argsText),
          env: rowsToObject(draft.envRows),
          ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
          ...(draft.wslCommand.trim() ? {
            wslCommand: draft.wslCommand.trim(),
            ...(draft.wslArgsText.trim() ? { wslArgs: parseArgsText(draft.wslArgsText) } : {}),
          } : {}),
        }
        : {
          id: draft.id.trim(),
          transport: draft.transport,
          url: draft.url.trim(),
          headers: rowsToObject(draft.headerRows),
        };

      saving = true;
      formError.textContent = "";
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
    initialFocus: focusWslOverride ? wslCmdInput : (isEdit ? (draft.transport === "stdio" ? cmdInput : urlInput) : idInput),
  });
  return modal;
}

/**
 * 打开「从实例导入」弹窗：批量将原生配置中未纳管或存在差异的 MCP 吸收进统一仓库。
 */
export function openMcpImportModal({
  discovered = [],
  instances = [],
  onImport,
  onClose = null,
  returnFocus = null,
}) {
  const instMap = new Map(instances.map(i => [i.id, i]));
  const selected = new Map();
  for (const item of discovered) {
    // 新增未纳管项默认勾选，已有同名差异项默认不勾选以防误覆盖
    if (!item.conflict) selected.set(item.id, item);
  }
  let importing = false;

  const modal = createModalDialog({
    title: "从实例导入 MCP",
    subtitle: "扫描全部已接入且在线实例的用户级原生配置；导入仅纳入 Elves 统一列表，不会改写原实例配置文件。",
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
      element("span", "", "所有在线实例中的用户级 MCP 服务均已纳入统一列表且与仓库一致，暂无待导入项。"),
    );
    listWrap.append(empty);
  } else {
    for (const item of discovered) {
      const row = element("label", `mcp-import-item${item.conflict ? " is-conflict" : ""}`);
      const cb = createCheckbox({
        checked: selected.has(item.id),
        ariaLabel: `选择导入 ${item.id}`,
        onChange: checked => {
          if (checked) selected.set(item.id, item);
          else selected.delete(item.id);
          syncFoot();
        },
      });
      const copy = element("div", "mcp-import-item-copy");
      const top = element("div", "mcp-import-item-top");
      top.append(
        element("span", "mcp-server-name", item.id),
        createBadge({ label: item.transport, variant: "neutral", size: "sm", className: "mcp-badge-mono" }),
      );
      if (item.conflict) {
        top.append(createBadge({ label: "同名存在差异", variant: "warning", size: "sm" }));
      }
      copy.append(top);
      if (item.targetPreview) {
        copy.append(element("div", "mcp-import-preview", item.targetPreview));
      }
      if (item.conflict && item.conflictNote) {
        copy.append(element("div", "mcp-import-conflict-note", item.conflictNote));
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
      row.append(cb, copy);
      listWrap.append(row);
    }
  }
  modal.body.append(listWrap, errorNode);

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
        errorNode.textContent = error?.message || "导入失败，请重新读取后重试";
      } finally {
        importing = false;
        cancelBtn.disabled = false;
        setButtonLoading(importBtn, false);
        syncFoot();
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
 * 打开「查看原生配置映射」弹窗：调用后端真实三端 Codec 生成 TOML / JSON 片段，所见即所写。
 */
export function openMcpPreviewModal({
  serverId,
  hasWsl = false,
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

  const modal = createModalDialog({
    title: `原生配置映射 · ${serverId}`,
    subtitle: "以下片段由后端真实写入 Codec 生成，与勾选实例时实际落盘内容完全一致。",
    className: "mcp-modal-dialog",
    bodyClassName: "mcp-modal-body",
    closeOnBackdrop: true,
    returnFocus: normalizeReturnFocus(returnFocus),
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
  modal.body.append(bar, codePre);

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
    onClick: () => modal.close("close"),
  });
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
