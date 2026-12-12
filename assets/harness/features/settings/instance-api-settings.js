// 本机端专属的会话实例独立 API 设置页（用户要求仅支持 Codex 与 Claude，Antigravity 不支持 API 模式接入与设置）：
// Codex 保留名称、API 请求地址、API Key、模型列表四项；
// Claude 保留名称、API 请求地址、API Key（含 Auth Token / API Key 鉴权切换）与单表合并「模型映射」
// （前 4 行固定 Sonnet/Opus/Fable/Haiku 原生角色槽位，下方可手动追加自定义行写入原生 modelPicker）。
// 远程网页、PWA 和 Android 不开放此入口，服务端 /api/settings/instance-api 亦强制校验本机授权。
import { createBadge } from "../../ui/badge.js";
import { createButton, setButtonLoading } from "../../ui/button.js";
import { createCheckbox } from "../../ui/checkbox.js";
import { button, element } from "../../ui/dom.js";
import { confirmAction } from "../../ui/dialog.js";
import { icon } from "../../ui/icons.js";
import { createActionInput, createTextInput } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import { createSegmented } from "../../ui/segmented.js";
import { createStateBlock } from "../../ui/state-block.js";
import { api } from "../api.js";

const DEFAULT_CONTEXT_WINDOW = 1000000;
const MAX_CONTEXT_WINDOW = 10000000;
const CLAUDE_FIXED_ROLES = [
  { role: "sonnet", label: "Sonnet" },
  { role: "opus", label: "Opus" },
  { role: "fable", label: "Fable" },
  { role: "haiku", label: "Haiku" },
];

function strip1mSuffix(raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length >= 4 && trimmed.slice(-4).toLowerCase() === "[1m]") {
    return { base: trimmed.slice(0, -4).trim(), had1m: true };
  }
  return { base: trimmed, had1m: false };
}

function normalizeRows(rows) {
  return (Array.isArray(rows) ? rows : []).map(row => ({
    request: String(row?.request ?? "").trim(),
    alias: String(row?.alias ?? "").trim(),
    context: row?.context == null || row.context === "" ? "" : String(row.context).trim(),
  }));
}

function normalizeClaudeMappings(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const fixedMap = new Map();
  const customRows = [];
  for (const row of list) {
    const role = String(row?.role ?? "")
      .trim()
      .toLowerCase();
    const { base, had1m } = strip1mSuffix(row?.request);
    const normalized = {
      role,
      alias: String(row?.alias ?? "").trim(),
      request: base,
      supports1m: row?.supports1m === true || had1m,
    };
    if (CLAUDE_FIXED_ROLES.some(item => item.role === role) && !fixedMap.has(role)) {
      fixedMap.set(role, normalized);
    } else if (role === "custom" && base) {
      customRows.push({ ...normalized, role: "custom" });
    }
  }
  return [
    ...CLAUDE_FIXED_ROLES.map(
      ({ role }) =>
        fixedMap.get(role) || {
          role,
          alias: "",
          request: "",
          supports1m: false,
        },
    ),
    ...customRows,
  ];
}

function roleLabel(role) {
  return CLAUDE_FIXED_ROLES.find(item => item.role === role)?.label || "自定义";
}

function serializeDraft(draft, isClaude) {
  if (isClaude) {
    return JSON.stringify({
      name: draft.name.trim(),
      url: draft.url.trim(),
      key: draft.key.trim(),
      authMode: draft.authMode === "api_key" ? "api_key" : "auth_token",
      mappings: draft.mappings.map(row => {
        const { base, had1m } = strip1mSuffix(row.request);
        return {
          role: row.role,
          alias: row.alias.trim(),
          request: base,
          supports1m: row.supports1m === true || had1m,
        };
      }),
    });
  }
  return JSON.stringify({
    name: draft.name.trim(),
    url: draft.url.trim(),
    key: draft.key.trim(),
    models: draft.models.map(row => ({
      request: row.request.trim(),
      alias: row.alias.trim(),
      context: String(row.context ?? "").trim(),
    })),
  });
}

export function mountInstanceApiSettings({
  container,
  instanceId,
  instanceLabel,
  backend,
  titleElement = null,
  onBack = () => {},
  onSaved = () => {},
}) {
  const isClaude = backend === "claude";
  let disposed = false,
    loading = true,
    saving = false,
    keyVisible = false;
  let revision = "",
    preferenceRevision = "",
    loadError = "";
  let modelChoices = [];
  let knownContextMap = new Map();
  let initialSnapshot = "";
  let dragIndex = -1;
  let activeMenu = null;

  const draft = {
    name: "",
    url: "",
    key: "",
    authMode: "auth_token",
    models: [],
    mappings: normalizeClaudeMappings([]),
  };

  container.replaceChildren();
  const page = element("section", "instance-api-settings-page");
  // 用户确认方案 B：顶部主标题「API 设置」与当前实例标识由外层会话实例页原位承载，
  // 子页不再重复渲染内部标题与副标题，仅保留顶部面包屑及底部分割线直入表单。
  if (titleElement?.id) page.setAttribute("aria-labelledby", titleElement.id);
  else page.setAttribute("aria-label", "API 设置");

  // 顶部面包屑：返回按钮回到会话实例主页，有未保存改动时先弹确认弹窗。
  const breadcrumb = element("nav", "instance-api-breadcrumb");
  breadcrumb.setAttribute("aria-label", "面包屑");
  const backButton = button("", "返回会话实例", () => void requestClose(), "instance-api-back-btn");
  backButton.append(icon("back"), document.createTextNode("会话实例"));
  const currentCrumb = element("span", "", "API 设置");
  currentCrumb.setAttribute("aria-current", "page");
  breadcrumb.append(
    backButton,
    element("span", "instance-api-crumb-sep", "/"),
    element("span", "", instanceLabel || instanceId),
    element("span", "instance-api-crumb-sep", "/"),
    currentCrumb,
  );

  const form = element("form", "instance-api-form");
  form.noValidate = true;
  form.autocomplete = "off";

  // 1. 名称（选填，留空时接入方式行回退显示 API 地址）
  const nameField = element("div", "instance-api-field");
  const nameLabel = element("label", "instance-api-field-label", "名称");
  nameLabel.htmlFor = "instance-api-name";
  const nameInput = createTextInput({
    id: "instance-api-name",
    name: "name",
    maxLength: 100,
    placeholder: "选填，留空时接入方式行显示 API 地址",
    className: "instance-api-input",
  });
  // 遵循 DESIGN.md 第 31.1 条：表单字段错误使用 .is-reserved 固定预留槽位，避免报错/清除时下方两列与模型列表反复跳动。
  const nameError = element("p", "instance-api-field-error is-reserved");
  nameError.hidden = true;
  nameField.append(nameLabel, nameInput, nameError);

  // 2 & 3. API 请求地址 与 API Key 同行等宽两列；用户要求去除两列下方描述文字，密钥带眼睛显隐切换。
  const connectionGrid = element("div", "instance-api-connection-grid");

  const urlField = element("div", "instance-api-field");
  const urlLabelRow = element("div", "instance-api-field-label-row");
  const urlLabel = element("label", "instance-api-field-label");
  urlLabel.htmlFor = "instance-api-url";
  urlLabel.append(document.createTextNode("API 请求地址"), element("span", "instance-api-required", "*"));
  urlLabelRow.append(urlLabel);
  const urlInput = createTextInput({
    id: "instance-api-url",
    name: "url",
    type: "url",
    required: true,
    spellcheck: false,
    placeholder: isClaude
      ? "https://gateway.example.com 或 https://api.anthropic.com"
      : "https://api.example.com/v1 或 http://127.0.0.1:45221/v1",
    className: "instance-api-input",
  });
  const urlError = element("p", "instance-api-field-error is-reserved");
  urlError.hidden = true;
  urlField.append(urlLabelRow, urlInput, urlError);

  const keyField = element("div", "instance-api-field");
  const keyLabelRow = element("div", "instance-api-field-label-row");
  const keyLabel = element("label", "instance-api-field-label");
  keyLabel.htmlFor = "instance-api-key";
  keyLabel.append(document.createTextNode("API Key"), element("span", "instance-api-required", "*"));
  keyLabelRow.append(keyLabel);

  let authSegmented = null;
  const authButtons = [];
  if (isClaude) {
    // Claude 支持 Auth Token（Bearer 头，默认）与 API Key（x-api-key 头）两种原生 env 鉴权方式，互斥落盘；
    // 复用 ui/segmented.js 并保留 .instance-api-auth-seg 22px 紧凑高度以免撑高标签行。
    authSegmented = createSegmented({
      size: "sm",
      value: draft.authMode,
      ariaLabel: "Claude 鉴权字段",
      className: "instance-api-auth-seg",
      itemClassName: "instance-api-auth-btn",
      syncPressed: true,
      options: [
        {
          value: "auth_token",
          label: "Auth Token",
          title: "写入 env.ANTHROPIC_AUTH_TOKEN（Bearer 头，适用于绝大多数第三方中转/网关）",
          ariaLabel: "写入 env.ANTHROPIC_AUTH_TOKEN（Bearer 头，适用于绝大多数第三方中转/网关）",
          dataset: { authMode: "auth_token" },
        },
        {
          value: "api_key",
          label: "API Key",
          title: "写入 env.ANTHROPIC_API_KEY（x-api-key 头，适用于官方直连或直通网关）",
          ariaLabel: "写入 env.ANTHROPIC_API_KEY（x-api-key 头，适用于官方直连或直通网关）",
          dataset: { authMode: "api_key" },
        },
      ],
      onChange: mode => {
        if (loading || saving || loadError) return;
        draft.authMode = mode;
        syncAuthMode();
      },
    });
    authButtons.push(...authSegmented.items);
    keyLabelRow.append(authSegmented.root);
  }

  const keyToggle = button(
    "",
    "显示 API Key",
    () => {
      keyVisible = !keyVisible;
      syncKeyVisibility();
    },
    "instance-api-secret-toggle",
  );
  const { wrap: secretWrap, input: keyInput } = createActionInput({
    id: "instance-api-key",
    name: "key",
    type: "password",
    required: true,
    autocomplete: "new-password",
    spellcheck: false,
    placeholder: "输入 API Key",
    className: "instance-api-secret-wrap",
    inputClassName: "instance-api-input",
    actions: [keyToggle],
  });
  const keyError = element("p", "instance-api-field-error is-reserved");
  keyError.hidden = true;
  keyField.append(keyLabelRow, secretWrap, keyError);

  connectionGrid.append(urlField, keyField);

  // 4. 模型区块：Codex 为「模型列表」，Claude 为单表合并「模型映射」（4 档固定角色 + 可手动添加自定义模型）。
  const modelSection = element("section", "instance-api-model-section");
  const modelHeading = element("div", "instance-api-model-heading");
  const modelTitle = element("h4", "");
  const modelCount = createBadge({ label: "0", size: "sm", variant: "neutral", className: "instance-api-model-count" });
  modelTitle.append(document.createTextNode(isClaude ? "模型映射" : "模型列表"), modelCount);
  const addModelButton = createButton({
    label: "手动添加",
    accessibleLabel: "手动添加模型",
    icon: "plus",
    variant: "secondary",
    className: "instance-api-btn",
    onClick: () => {
      if (loading || saving) return;
      clearError(modelError);
      if (isClaude) {
        draft.mappings.push({ role: "custom", alias: "", request: "", supports1m: true });
        renderClaudeMappings();
        const lastInput = modelRowsBody.querySelector("tr:last-child input[data-field='request']");
        lastInput?.focus();
        return;
      }
      draft.models.push({ request: "", alias: "", context: String(DEFAULT_CONTEXT_WINDOW) });
      renderCodexModels();
      const lastInput = modelRowsBody.querySelector("tr:last-child input[data-field='request']");
      lastInput?.focus();
    },
  });
  modelHeading.append(modelTitle, addModelButton);

  // 用户要求去除模型映射标题下方的描述信息，仅保留标题、手动添加按钮与表格主体。
  const tableScroll = element("div", "instance-api-model-scroll");
  const table = element("table", isClaude ? "instance-api-map-table" : "instance-api-model-table");
  table.setAttribute("aria-label", isClaude ? "Claude 模型映射" : "API 模型列表");
  const colgroup = document.createElement("colgroup");
  const colClasses = isClaude ? ["role", "alias", "request", "ctx1m", "remove"] : ["drag", "alias", "request", "context", "remove"];
  for (const cls of colClasses) {
    const col = document.createElement("col");
    col.className = cls;
    colgroup.append(col);
  }
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  const headers = isClaude
    ? [
        ["模型角色", ""],
        ["菜单显示名", ""],
        ["实际请求模型", ""],
        // 用户要求表头使用「支持 1M」替代「声明支持 1M」，配合 style.css 的 col.ctx1m=68px 减少宽度占用。
        ["支持 1M", ""],
        ["", "操作"],
      ]
    : [
        ["", "排序"],
        ["菜单显示名", ""],
        ["实际请求模型", ""],
        ["上下文窗口", ""],
        ["", "操作"],
      ];
  for (const [text, aria] of headers) {
    const th = document.createElement("th");
    if (text) th.textContent = text;
    if (aria) th.setAttribute("aria-label", aria);
    headRow.append(th);
  }
  thead.append(headRow);
  const modelRowsBody = document.createElement("tbody");
  table.append(colgroup, thead, modelRowsBody);
  tableScroll.append(table);

  const emptyModels = createStateBlock({
    kind: "empty",
    density: "compact",
    title: "还没有模型",
    description: "点击“手动添加”，然后选择或输入实际请求模型。",
    className: "instance-api-empty",
  }).root;
  emptyModels.hidden = true;

  // 遵循 DESIGN.md 第 31.1 条：模型表级错误与上方字段错误统一使用 .is-reserved 固定 18px 预留槽，报错或清除时底栏 0px 跳动。
  const modelError = element("p", "instance-api-field-error is-reserved");
  modelError.setAttribute("role", "alert");
  modelError.hidden = true;

  modelSection.append(modelHeading, tableScroll, emptyModels, modelError);

  const status = element("p", "appearance-hint instance-api-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  const footer = element("footer", "instance-api-footer");
  const cancelButton = createButton({
    label: "取消",
    accessibleLabel: "取消编辑",
    variant: "secondary",
    className: "instance-api-btn",
    onClick: () => void requestClose(),
  });
  // 遵循 DESIGN.md 第 30/49 条：复用公共按钮内置 Loading 锁宽能力，进入保存态保持原始宽度不推开取消按钮。
  const saveButton = createButton({
    label: "保存",
    accessibleLabel: "保存 API 设置",
    variant: "primary",
    type: "submit",
    supportLoading: true,
    className: "instance-api-btn",
    labelClassName: "instance-api-btn-label",
  });
  const footerActions = element("div", "instance-api-footer-actions");
  footerActions.append(cancelButton, saveButton);
  footer.append(status, footerActions);

  const fieldsWrap = element("div", "instance-api-fields-wrap");
  fieldsWrap.append(nameField, connectionGrid, modelSection);

  // 遵循 DESIGN.md 第 28/101/102 条与用户要求：首次读取渲染与表单 1:1 等高的整块纯骨架（含标签与表头，不半实半虚），
  // 并在骨架态与锁宽保存态均不在底栏重复显示“正在读取…/正在保存…”文案。
  const makeSkelLine = (width, kind = "sm") => {
    const node = element("span", `ui-skel-line ui-skel-line--${kind}`);
    if (node.style) node.style.width = width;
    node.setAttribute("aria-hidden", "true");
    return node;
  };
  const makeSkelCtrl = (width = "100%", height = "") => {
    const node = element("span", "ui-skel ui-skel--ctrl");
    if (node.style) {
      node.style.width = width;
      node.style.display = "block";
      if (height) node.style.height = height;
    }
    node.setAttribute("aria-hidden", "true");
    return node;
  };
  const skeletonForm = element("div", "instance-api-skeleton-form");
  skeletonForm.setAttribute("aria-hidden", "true");
  const skelName = element("div", "instance-api-field");
  const skelNameLabel = element("div", "instance-api-field-label");
  skelNameLabel.append(makeSkelLine("40px"));
  const skelNameErr = element("p", "instance-api-field-error is-reserved");
  skelNameErr.hidden = true;
  skelName.append(skelNameLabel, makeSkelCtrl(), skelNameErr);
  const skelConn = element("div", "instance-api-connection-grid");
  for (const w of ["82px", "56px"]) {
    const col = element("div", "instance-api-field");
    const rowLabel = element("div", "instance-api-field-label-row");
    rowLabel.append(makeSkelLine(w));
    const colErr = element("p", "instance-api-field-error is-reserved");
    colErr.hidden = true;
    col.append(rowLabel, makeSkelCtrl(), colErr);
    skelConn.append(col);
  }
  const skelModelSection = element("section", "instance-api-model-section");
  const skelModelHead = element("div", "instance-api-heading-skeleton");
  skelModelHead.append(makeSkelLine("64px"), makeSkelCtrl("76px", "36px"));
  const skelTable = element("div", "instance-api-skeleton-table");
  const skelHeaderRow = element("div", "instance-api-skeleton-row");
  for (const w of ["66px", "76px", "62px"]) skelHeaderRow.append(makeSkelLine(w));
  skelTable.append(skelHeaderRow);
  const skeletonRowCount = isClaude ? 4 : 3;
  for (let i = 0; i < skeletonRowCount; i++) {
    const r = element("div", "instance-api-skeleton-row");
    r.append(makeSkelCtrl(), makeSkelCtrl(), makeSkelCtrl());
    skelTable.append(r);
  }
  const skelModelErr = element("p", "instance-api-field-error is-reserved");
  skelModelErr.hidden = true;
  skelModelSection.append(skelModelHead, skelTable, skelModelErr);
  skeletonForm.append(skelName, skelConn, skelModelSection);

  form.append(skeletonForm, fieldsWrap, footer);

  // 遵循 DESIGN.md 第 9.1 节与用户审定的 State Block D+E 融合定稿：初始读取失败时以紧凑错误缺省块替换表单主体并提供重试与返回。
  const retryLoadButton = createButton({
    label: "重试",
    accessibleLabel: "重新读取当前实例 API 设置",
    icon: "retry",
    variant: "primary",
    size: "sm",
    className: "instance-api-btn",
    onClick: () => void loadApiSettings(),
  });
  const errorBackButton = createButton({
    label: "返回会话实例",
    accessibleLabel: "返回会话实例",
    variant: "secondary",
    size: "sm",
    className: "instance-api-btn",
    onClick: () => void requestClose(),
  });
  const loadErrorBlock = createStateBlock({
    kind: "error",
    density: "compact",
    title: "无法读取当前实例 API 设置",
    description: "",
    actions: [retryLoadButton, errorBackButton],
    className: "instance-api-load-error",
    role: "alert",
  });
  const loadErrorState = loadErrorBlock.root;
  const loadErrorReason = loadErrorBlock.descNode;
  loadErrorState.hidden = true;

  page.append(breadcrumb, loadErrorState, form);
  container.append(page);

  // 实际请求模型内联搜索下拉菜单（挂载到 document.body，避免被卡片或表格裁切）。
  const comboMenu = element("div", "instance-api-model-menu");
  comboMenu.id = "instance-api-model-listbox";
  comboMenu.setAttribute("role", "listbox");
  comboMenu.setAttribute("aria-label", "选择实际请求模型");
  comboMenu.hidden = true;
  comboMenu.inert = true;
  document.body.append(comboMenu);

  function setError(node, input, text) {
    node.textContent = text || "";
    node.hidden = !text;
    if (input) {
      if (text) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    }
  }
  function clearError(node, input = null) {
    setError(node, input, "");
  }

  function syncAuthMode() {
    if (!isClaude || !authSegmented) return;
    const mode = draft.authMode === "api_key" ? "api_key" : "auth_token";
    authSegmented.setValue(mode);
  }

  function syncKeyVisibility() {
    keyInput.type = keyVisible ? "text" : "password";
    keyToggle.replaceChildren(icon(keyVisible ? "eyeOff" : "eye"));
    keyToggle.setAttribute("aria-label", keyVisible ? "隐藏 API Key" : "显示 API Key");
    keyToggle.title = keyVisible ? "隐藏 API Key" : "显示 API Key";
    keyToggle.setAttribute("aria-pressed", String(keyVisible));
  }

  function isDirty() {
    return !loading && !loadError && serializeDraft(draft, isClaude) !== initialSnapshot;
  }

  function syncControls() {
    const failed = !!loadError && !loading;
    const busy = loading || saving || failed;
    form.hidden = failed;
    skeletonForm.hidden = !loading;
    fieldsWrap.hidden = loading;
    form.setAttribute("aria-busy", String(Boolean(loading || saving)));
    loadErrorState.hidden = !failed;
    loadErrorReason.textContent = loadError;
    loadErrorReason.hidden = !loadError;
    retryLoadButton.disabled = loading;
    errorBackButton.disabled = saving;
    nameInput.disabled = urlInput.disabled = keyInput.disabled = keyToggle.disabled = busy;
    // 通过分段切换器统一同步容器 aria-disabled 与当前激活项 tabIndex，避免加载完成后全员 tabIndex = -1 导致 Tab 死锁。
    if (typeof authSegmented?.setDisabled === "function") authSegmented.setDisabled(busy);
    else for (const btn of authButtons) btn.disabled = busy;
    addModelButton.disabled = busy;
    setButtonLoading(saveButton, saving, { busyLabel: "正在保存", disabled: busy });
    backButton.disabled = cancelButton.disabled = saving;
    for (const control of modelRowsBody.querySelectorAll("input, button")) control.disabled = busy;
    // 骨架屏与锁宽保存按钮均已清晰表达加载状态，底栏不再重复显示“正在读取…/正在保存…”。
    status.textContent = "";
  }

  function knownDefaultContext(modelId) {
    const key = String(modelId || "")
      .trim()
      .toLowerCase();
    return knownContextMap.get(key) ?? null;
  }

  function applyCodexRequestModelChange(row, previousRequest, nextRequest, contextInput) {
    const prevTrimmed = previousRequest.trim();
    const nextTrimmed = nextRequest.trim();
    row.request = nextRequest;
    // 用户要求：切换实际请求模型时，仅当原上下文为空、默认 1000000 或等于旧模型已知默认值时自动补填，不覆盖手动值。
    const currentCtx = String(row.context ?? "").trim();
    const prevKnown = knownDefaultContext(prevTrimmed);
    const nextKnown = knownDefaultContext(nextTrimmed);
    const untouched =
      !currentCtx || currentCtx === String(DEFAULT_CONTEXT_WINDOW) || (prevKnown != null && currentCtx === String(prevKnown));
    if (untouched && nextKnown != null) {
      row.context = String(nextKnown);
      if (contextInput) contextInput.value = row.context;
    }
  }

  function applyClaudeRequestModelPick(row, nextModel, aliasInput) {
    const prev = row.request.trim();
    row.request = nextModel;
    // 仅当菜单显示名为空或此前与旧请求模型一致时跟随同步，不覆盖用户手动输入的品牌名。
    if (!row.alias.trim() || row.alias.trim() === prev) {
      row.alias = nextModel;
      if (aliasInput) aliasInput.value = nextModel;
    }
  }

  let comboClearTimer = null;
  function cancelComboClear() {
    if (comboClearTimer) {
      clearTimeout(comboClearTimer);
      comboClearTimer = null;
    }
  }
  function closeComboMenu() {
    if (!activeMenu) return;
    activeMenu.input?.setAttribute("aria-expanded", "false");
    activeMenu.input?.removeAttribute("aria-activedescendant");
    activeMenu = null;
    comboMenu.inert = true;
    comboMenu.hidden = true;
    // 用户要求（OPT-002 & DESIGN.md 99.5）：保留菜单内容 120ms 供 CSS allow-discrete 微缩放淡出呈现，动画结束后再清空条目；重开时立即取消清理。
    cancelComboClear();
    if (typeof window !== "undefined" && typeof getComputedStyle === "function" && typeof comboMenu.getAnimations === "function") {
      comboClearTimer = setTimeout(() => {
        comboClearTimer = null;
        if (comboMenu.hidden && !activeMenu) comboMenu.replaceChildren();
      }, 150);
    } else {
      comboMenu.replaceChildren();
    }
  }

  function positionComboMenu(input) {
    const rect = input.getBoundingClientRect();
    const viewportHeight = window.innerHeight || 768;
    const spaceBelow = viewportHeight - rect.bottom - 12;
    const menuHeight = Math.min(220, Math.max(120, spaceBelow));
    comboMenu.style.width = `${Math.max(160, rect.width)}px`;
    comboMenu.style.left = `${Math.max(8, Math.min(rect.left, (window.innerWidth || 1024) - rect.width - 8))}px`;
    if (spaceBelow < 140 && rect.top > 180) {
      if (comboMenu.dataset) comboMenu.dataset.direction = "up";
      comboMenu.style.top = "";
      comboMenu.style.bottom = `${viewportHeight - rect.top + 4}px`;
      comboMenu.style.maxHeight = `${Math.min(220, rect.top - 16)}px`;
    } else {
      if (comboMenu.dataset) comboMenu.dataset.direction = "down";
      comboMenu.style.bottom = "";
      comboMenu.style.top = `${rect.bottom + 4}px`;
      comboMenu.style.maxHeight = `${menuHeight}px`;
    }
  }

  function renderComboMenu() {
    if (!activeMenu) return;
    cancelComboClear();
    const { input, row, contextInput, aliasInput } = activeMenu;
    const query = input.value.trim().toLowerCase();
    const existing = new Set(modelChoices.map(item => item.model.toLowerCase()));
    const merged = [...modelChoices];
    const sourceRows = isClaude ? draft.mappings : draft.models;
    for (const item of sourceRows) {
      const id = strip1mSuffix(item.request).base;
      if (id && !existing.has(id.toLowerCase())) {
        existing.add(id.toLowerCase());
        merged.push({ model: id, context: Number(item.context) || DEFAULT_CONTEXT_WINDOW });
      }
    }
    const filtered = merged.filter(item => !query || item.model.toLowerCase().includes(query));
    activeMenu.filtered = filtered;
    if (activeMenu.highlighted >= filtered.length) activeMenu.highlighted = filtered.length ? 0 : -1;
    comboMenu.replaceChildren();
    if (!filtered.length) {
      input.removeAttribute("aria-activedescendant");
      comboMenu.append(element("div", "instance-api-model-menu-empty", "无预设匹配，可直接使用当前输入值"));
    } else {
      let highlightedOption = null;
      filtered.forEach((choice, idx) => {
        const option = element("button", "instance-api-model-option", choice.model);
        option.id = `instance-api-model-opt-${idx}`;
        option.type = "button";
        option.setAttribute("role", "option");
        const selected = choice.model.toLowerCase() === input.value.trim().toLowerCase();
        option.setAttribute("aria-selected", String(selected));
        if (idx === activeMenu.highlighted) {
          option.classList.add("is-highlighted");
          highlightedOption = option;
        }
        option.onmousedown = event => {
          event.preventDefault();
          input.value = choice.model;
          if (isClaude) applyClaudeRequestModelPick(row, choice.model, aliasInput);
          else applyCodexRequestModelChange(row, row.request, choice.model, contextInput);
          input.removeAttribute("aria-invalid");
          clearError(modelError);
          closeComboMenu();
        };
        comboMenu.append(option);
      });
      if (highlightedOption) {
        input.setAttribute("aria-activedescendant", highlightedOption.id);
        highlightedOption.scrollIntoView?.({ block: "nearest" });
      } else {
        input.removeAttribute("aria-activedescendant");
      }
    }
    positionComboMenu(input);
    comboMenu.inert = false;
    comboMenu.hidden = false;
    input.setAttribute("aria-expanded", "true");
  }

  function openComboMenu(input, row, { contextInput = null, aliasInput = null } = {}) {
    if (loading || saving || loadError) return;
    activeMenu = { input, row, contextInput, aliasInput, filtered: [], highlighted: -1 };
    renderComboMenu();
  }

  function bindComboInputEvents(reqInput, row, { contextInput = null, aliasInput = null } = {}) {
    reqInput.onfocus = () => openComboMenu(reqInput, row, { contextInput, aliasInput });
    reqInput.onclick = () => {
      if (!activeMenu || activeMenu.input !== reqInput) openComboMenu(reqInput, row, { contextInput, aliasInput });
    };
    reqInput.oninput = () => {
      if (isClaude) row.request = reqInput.value;
      else applyCodexRequestModelChange(row, row.request, reqInput.value, contextInput);
      reqInput.removeAttribute("aria-invalid");
      clearError(modelError);
      if (!activeMenu || activeMenu.input !== reqInput) openComboMenu(reqInput, row, { contextInput, aliasInput });
      else renderComboMenu();
    };
    reqInput.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        if (activeMenu) {
          event.preventDefault();
          closeComboMenu();
        }
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!activeMenu || activeMenu.input !== reqInput) openComboMenu(reqInput, row, { contextInput, aliasInput });
        const total = activeMenu?.filtered?.length || 0;
        if (!total) return;
        activeMenu.highlighted =
          event.key === "ArrowDown" ? (activeMenu.highlighted + 1) % total : (activeMenu.highlighted - 1 + total) % total;
        renderComboMenu();
        return;
      }
      if (event.key === "Enter" && activeMenu && activeMenu.input === reqInput && activeMenu.highlighted >= 0) {
        event.preventDefault();
        const chosen = activeMenu.filtered[activeMenu.highlighted];
        if (chosen) {
          reqInput.value = chosen.model;
          if (isClaude) applyClaudeRequestModelPick(row, chosen.model, aliasInput);
          else applyCodexRequestModelChange(row, row.request, chosen.model, contextInput);
          clearError(modelError);
          closeComboMenu();
        }
      }
    };
    reqInput.onblur = () => {
      window.setTimeout(() => {
        if (activeMenu?.input === reqInput) closeComboMenu();
      }, 120);
    };
  }

  function moveModelRow(from, to) {
    if (from < 0 || to < 0 || from >= draft.models.length || to >= draft.models.length || from === to) return;
    const [item] = draft.models.splice(from, 1);
    draft.models.splice(to, 0, item);
    renderCodexModels();
  }

  function renderClaudeMappings() {
    closeComboMenu();
    modelRowsBody.replaceChildren();
    modelCount.textContent = String(draft.mappings.length);
    emptyModels.hidden = true;
    tableScroll.hidden = false;

    const firstCustomIndex = draft.mappings.findIndex(item => item.role === "custom");
    draft.mappings.forEach((row, index) => {
      const tr = document.createElement("tr");
      tr.dataset.index = String(index);
      tr.dataset.role = row.role;
      if (index === firstCustomIndex) tr.classList.add("is-custom-first");

      const isCustom = row.role === "custom";
      const label = roleLabel(row.role);

      // 1. 模型角色（前 4 行固定不可删，第 5 行起为可删自定义行）
      const roleTd = document.createElement("td");
      const pill = createBadge({
        label,
        variant: "neutral",
        className: isCustom ? "instance-api-role-pill is-custom" : "instance-api-role-pill",
      });
      roleTd.append(pill);

      // 2. 菜单显示名
      const aliasTd = document.createElement("td");
      const aliasInput = createTextInput({
        type: "text",
        maxLength: 120,
        placeholder: "留空显示请求模型",
        ariaLabel: `${label}菜单显示名`,
        value: row.alias,
        className: "instance-api-input",
      });
      aliasInput.dataset.field = "alias";
      aliasInput.oninput = () => {
        row.alias = aliasInput.value;
      };
      aliasTd.append(aliasInput);

      // 3. 实际请求模型（复用 Codex 同款内联搜索组合框）
      const reqTd = document.createElement("td");
      const comboWrap = element("div", "instance-api-model-combo");
      const reqInput = createTextInput({
        type: "text",
        maxLength: 200,
        spellcheck: false,
        placeholder: "点击选择或输入实际请求模型",
        ariaLabel: `${label}实际请求模型`,
        value: row.request,
        className: "instance-api-input",
      });
      reqInput.dataset.field = "request";
      reqInput.setAttribute("role", "combobox");
      reqInput.setAttribute("aria-autocomplete", "list");
      reqInput.setAttribute("aria-controls", comboMenu.id);
      reqInput.setAttribute("aria-expanded", "false");
      bindComboInputEvents(reqInput, row, { aliasInput });
      comboWrap.append(reqInput);
      reqTd.append(comboWrap);

      // 4. 支持 1M（用户要求纯复选框，表头已有「支持 1M」，单元格不再重复渲染 1M 文案）
      const ctx1mTd = document.createElement("td");
      const checkLabel = element("label", "instance-api-map-check");
      const checkbox = createCheckbox({
        checked: row.supports1m === true,
        ariaLabel: `${label}支持 1M 上下文`,
      });
      checkbox.dataset.field = "supports1m";
      checkbox.onchange = () => {
        row.supports1m = checkbox.checked;
      };
      checkLabel.append(checkbox);
      ctx1mTd.append(checkLabel);

      // 5. 操作列（仅自定义行可删除）
      const removeTd = document.createElement("td");
      if (isCustom) {
        const removeBtn = button(
          "",
          `删除第 ${index + 1} 行自定义模型`,
          () => {
            if (loading || saving) return;
            draft.mappings.splice(index, 1);
            clearError(modelError);
            renderClaudeMappings();
            const next =
              modelRowsBody.querySelectorAll(".instance-api-remove-btn")[
                Math.min(index - CLAUDE_FIXED_ROLES.length, draft.mappings.length - CLAUDE_FIXED_ROLES.length - 1)
              ];
            (next || addModelButton).focus({ preventScroll: true });
          },
          "icon-button instance-api-remove-btn",
        );
        removeBtn.append(icon("trash"));
        removeTd.append(removeBtn);
      }

      tr.append(roleTd, aliasTd, reqTd, ctx1mTd, removeTd);
      modelRowsBody.append(tr);
    });
    syncControls();
  }

  function renderCodexModels() {
    closeComboMenu();
    modelRowsBody.replaceChildren();
    modelCount.textContent = String(draft.models.length);
    emptyModels.hidden = draft.models.length > 0;
    tableScroll.hidden = draft.models.length === 0;

    draft.models.forEach((row, index) => {
      const tr = document.createElement("tr");
      tr.draggable = true;
      tr.dataset.index = String(index);

      // 拖拽把手列（兼顾鼠标拖放与 Alt+↑/↓ 键盘排序）
      const dragTd = document.createElement("td");
      const handle = button("", "拖动排序（也可聚焦后按 Alt+↑/↓ 调整顺序）", null, "instance-api-drag-handle");
      handle.append(icon("grip"));
      handle.onkeydown = event => {
        if (!event.altKey) return;
        if (event.key === "ArrowUp" && index > 0) {
          event.preventDefault();
          moveModelRow(index, index - 1);
          modelRowsBody.querySelectorAll(".instance-api-drag-handle")[index - 1]?.focus();
        } else if (event.key === "ArrowDown" && index < draft.models.length - 1) {
          event.preventDefault();
          moveModelRow(index, index + 1);
          modelRowsBody.querySelectorAll(".instance-api-drag-handle")[index + 1]?.focus();
        }
      };
      dragTd.append(handle);

      // 菜单显示名
      const aliasTd = document.createElement("td");
      const aliasInput = createTextInput({
        type: "text",
        maxLength: 120,
        placeholder: "选填，留空显示模型名",
        ariaLabel: `第 ${index + 1} 行菜单显示名`,
        value: row.alias,
        className: "instance-api-input",
      });
      aliasInput.dataset.field = "alias";
      aliasInput.oninput = () => {
        row.alias = aliasInput.value;
      };
      aliasTd.append(aliasInput);

      // 上下文窗口（提前创建引用，供实际请求模型联动自动补填；与全站数字框保持左对齐与等宽数字，样式见 style.css）
      const ctxTd = document.createElement("td");
      const ctxInput = createTextInput({
        type: "number",
        inputMode: "numeric",
        min: "1",
        max: String(MAX_CONTEXT_WINDOW),
        step: "1",
        placeholder: String(DEFAULT_CONTEXT_WINDOW),
        ariaLabel: `第 ${index + 1} 行上下文窗口`,
        value: row.context,
        className: "instance-api-input instance-api-context-input",
      });
      ctxInput.dataset.field = "context";
      ctxInput.oninput = () => {
        row.context = ctxInput.value;
        ctxInput.removeAttribute("aria-invalid");
        clearError(modelError);
      };
      ctxTd.append(ctxInput);

      // 实际请求模型（类代理管理器 ModelChoiceInput：原地搜索 + 等宽贴靠下拉 + 自由输入）
      const reqTd = document.createElement("td");
      const comboWrap = element("div", "instance-api-model-combo");
      const reqInput = createTextInput({
        type: "text",
        maxLength: 200,
        spellcheck: false,
        placeholder: "选择或输入模型 ID",
        ariaLabel: `第 ${index + 1} 行实际请求模型`,
        value: row.request,
        className: "instance-api-input",
      });
      reqInput.dataset.field = "request";
      reqInput.setAttribute("role", "combobox");
      reqInput.setAttribute("aria-autocomplete", "list");
      reqInput.setAttribute("aria-controls", comboMenu.id);
      reqInput.setAttribute("aria-expanded", "false");
      bindComboInputEvents(reqInput, row, { contextInput: ctxInput });
      comboWrap.append(reqInput);
      reqTd.append(comboWrap);

      // 删除按钮
      const removeTd = document.createElement("td");
      const removeBtn = button(
        "",
        `删除第 ${index + 1} 行模型`,
        () => {
          if (loading || saving) return;
          draft.models.splice(index, 1);
          clearError(modelError);
          renderCodexModels();
        },
        "icon-button instance-api-remove-btn",
      );
      removeBtn.append(icon("trash"));
      removeTd.append(removeBtn);

      tr.ondragstart = event => {
        dragIndex = index;
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", String(index));
        }
      };
      tr.ondragover = event => {
        if (dragIndex < 0 || dragIndex === index) return;
        event.preventDefault();
        tr.dataset.dropTarget = "true";
      };
      tr.ondragleave = () => {
        delete tr.dataset.dropTarget;
      };
      tr.ondrop = event => {
        event.preventDefault();
        delete tr.dataset.dropTarget;
        if (dragIndex >= 0 && dragIndex !== index) moveModelRow(dragIndex, index);
        dragIndex = -1;
      };
      tr.ondragend = () => {
        dragIndex = -1;
        for (const el of modelRowsBody.querySelectorAll("tr[data-drop-target]")) delete el.dataset.dropTarget;
      };

      tr.append(dragTd, aliasTd, reqTd, ctxTd, removeTd);
      modelRowsBody.append(tr);
    });
    syncControls();
  }

  function renderModels() {
    if (isClaude) renderClaudeMappings();
    else renderCodexModels();
  }

  function validateForm() {
    clearError(nameError, nameInput);
    clearError(urlError, urlInput);
    clearError(keyError, keyInput);
    clearError(modelError);

    let firstInvalid = null;
    const name = draft.name.trim();
    if (Array.from(name).length > 100 || /[\u0000-\u001f\u007f]/u.test(name)) {
      setError(nameError, nameInput, "名称最多 100 个字符且不能包含控制字符。");
      firstInvalid ||= nameInput;
    }

    const url = draft.url.trim();
    let urlValid = false;
    if (url && !/[\u0000-\u001f\u007f]/u.test(url)) {
      try {
        const parsed = new URL(url.replace(/#+$/u, ""));
        urlValid = (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname;
      } catch {
        urlValid = false;
      }
    }
    if (!urlValid) {
      setError(urlError, urlInput, "请输入有效的 http 或 https API 请求地址。");
      firstInvalid ||= urlInput;
    }

    const key = draft.key.trim();
    if (!key || /[\u0000-\u001f\u007f]/u.test(key)) {
      setError(keyError, keyInput, "请输入有效的 API Key。");
      firstInvalid ||= keyInput;
    }

    if (isClaude) {
      const rowElements = [...modelRowsBody.querySelectorAll("tr")];
      let hasAny = false;
      const customSeen = new Set();
      for (let idx = 0; idx < draft.mappings.length; idx++) {
        const row = draft.mappings[idx];
        const reqInput = rowElements[idx]?.querySelector("input[data-field='request']");
        const aliasInput = rowElements[idx]?.querySelector("input[data-field='alias']");
        const { base } = strip1mSuffix(row.request);
        const rawReq = String(row.request ?? "");
        const alias = String(row.alias ?? "").trim();
        if (Array.from(base).length > 200 || /[\u0000-\u001f\u007f]/u.test(rawReq)) {
          setError(modelError, reqInput, `第 ${idx + 1} 行实际请求模型过长或包含非法字符。`);
          firstInvalid ||= reqInput;
          break;
        }
        if (Array.from(alias).length > 120 || /[\u0000-\u001f\u007f]/u.test(alias)) {
          setError(modelError, aliasInput, `第 ${idx + 1} 行菜单显示名过长或包含非法字符。`);
          firstInvalid ||= aliasInput;
          break;
        }
        if (base) hasAny = true;
        if (row.role === "custom") {
          if (!base) {
            setError(modelError, reqInput, `请填写第 ${idx + 1} 行（自定义）的实际请求模型，或删除该行。`);
            firstInvalid ||= reqInput;
            break;
          }
          const lowered = base.toLowerCase();
          if (customSeen.has(lowered)) {
            setError(modelError, reqInput, `自定义模型“${base}”重复，请保留唯一项。`);
            firstInvalid ||= reqInput;
            break;
          }
          customSeen.add(lowered);
        }
      }
      if (!firstInvalid && !hasAny) {
        const firstReq = rowElements[0]?.querySelector("input[data-field='request']") || addModelButton;
        setError(modelError, firstReq, "请至少为一个模型角色填写实际请求模型。");
        firstInvalid ||= firstReq;
      }
      if (firstInvalid) {
        firstInvalid.focus?.();
        return null;
      }
      return {
        name,
        url,
        key,
        authMode: draft.authMode === "api_key" ? "api_key" : "auth_token",
        mappings: draft.mappings.map(row => {
          const { base, had1m } = strip1mSuffix(row.request);
          return {
            role: row.role,
            alias: row.alias.trim(),
            request: base,
            supports1m: row.supports1m === true || had1m,
          };
        }),
      };
    }

    if (!draft.models.length) {
      setError(modelError, null, "请至少保留 1 个模型后再保存。");
      firstInvalid ||= addModelButton;
    } else {
      const seen = new Set();
      const rowElements = [...modelRowsBody.querySelectorAll("tr")];
      for (let idx = 0; idx < draft.models.length; idx++) {
        const item = draft.models[idx];
        const reqInput = rowElements[idx]?.querySelector("input[data-field='request']");
        const ctxInput = rowElements[idx]?.querySelector("input[data-field='context']");
        const req = item.request.trim();
        if (!req || Array.from(req).length > 200 || /[\u0000-\u001f\u007f]/u.test(req)) {
          setError(modelError, reqInput, `第 ${idx + 1} 行请填写有效的实际请求模型。`);
          firstInvalid ||= reqInput;
          break;
        }
        const lowered = req.toLowerCase();
        if (seen.has(lowered)) {
          setError(modelError, reqInput, `实际请求模型“${req}”重复，请保留唯一项。`);
          firstInvalid ||= reqInput;
          break;
        }
        seen.add(lowered);
        const ctx = Number(String(item.context ?? "").trim());
        if (!Number.isSafeInteger(ctx) || ctx < 1 || ctx > MAX_CONTEXT_WINDOW) {
          setError(modelError, ctxInput, `第 ${idx + 1} 行上下文窗口需为 1～${MAX_CONTEXT_WINDOW} 的正整数。`);
          firstInvalid ||= ctxInput;
          break;
        }
      }
    }

    if (firstInvalid) {
      firstInvalid.focus?.();
      return null;
    }
    return {
      name,
      url,
      key,
      models: draft.models.map(item => ({
        request: item.request.trim(),
        alias: item.alias.trim(),
        context: Number(String(item.context ?? "").trim()),
      })),
    };
  }

  nameInput.oninput = () => {
    draft.name = nameInput.value;
    clearError(nameError, nameInput);
  };
  urlInput.oninput = () => {
    draft.url = urlInput.value;
    clearError(urlError, urlInput);
  };
  keyInput.oninput = () => {
    draft.key = keyInput.value;
    clearError(keyError, keyInput);
  };

  form.onsubmit = async event => {
    event.preventDefault();
    if (loading || saving || loadError) return;
    const valid = validateForm();
    if (!valid) return;
    saving = true;
    closeComboMenu();
    syncControls();
    try {
      const result = await api("/api/settings/instance-api", {
        instanceId,
        operation: "save",
        expectedRevision: revision,
        expectedPreferenceRevision: preferenceRevision,
        ...valid,
      });
      if (disposed) return;
      notice("已保存");
      dispose();
      onSaved(result);
    } catch (error) {
      if (disposed) return;
      saving = false;
      syncControls();
      status.textContent = error?.message || "保存 API 设置失败，请核对后重试。";
      notice(error?.message || "保存失败", true);
    }
  };

  async function requestClose() {
    if (saving || disposed) return false;
    closeComboMenu();
    if (isDirty()) {
      const discard = await confirmAction("放弃本次修改？", "尚未保存的 API 设置修改会被丢弃。", "放弃修改");
      if (!discard || disposed) return false;
    }
    dispose();
    onBack();
    return true;
  }

  function handleEscape() {
    if (disposed) return false;
    if (activeMenu) {
      closeComboMenu();
      return true;
    }
    void requestClose();
    return true;
  }

  const onWindowScrollOrResize = () => {
    if (activeMenu?.input?.isConnected) positionComboMenu(activeMenu.input);
    else closeComboMenu();
  };
  const onDocumentPointerDown = event => {
    if (!activeMenu) return;
    if (event.target === activeMenu.input || comboMenu.contains(event.target)) return;
    closeComboMenu();
  };
  const onNativeBack = event => {
    if (disposed || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    void requestClose();
  };

  window.addEventListener("resize", onWindowScrollOrResize);
  window.addEventListener("scroll", onWindowScrollOrResize, true);
  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  window.addEventListener("elves-native-back", onNativeBack);

  function dispose() {
    if (disposed) return;
    disposed = true;
    closeComboMenu();
    cancelComboClear();
    comboMenu.remove();
    window.removeEventListener("resize", onWindowScrollOrResize);
    window.removeEventListener("scroll", onWindowScrollOrResize, true);
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    window.removeEventListener("elves-native-back", onNativeBack);
    container.replaceChildren();
  }

  let loadGeneration = 0;
  async function loadApiSettings() {
    const gen = ++loadGeneration;
    loading = true;
    loadError = "";
    closeComboMenu();
    syncControls();
    try {
      const result = await api("/api/settings/instance-api", {
        instanceId,
        operation: "read",
      });
      if (disposed || gen !== loadGeneration) return;
      revision = String(result.revision || "");
      preferenceRevision = String(result.preferenceRevision || "");
      modelChoices = Array.isArray(result.modelChoices) ? result.modelChoices : [];
      knownContextMap = new Map(
        modelChoices
          .filter(item => item && typeof item.model === "string" && Number.isSafeInteger(item.context))
          .map(item => [item.model.toLowerCase(), item.context]),
      );
      draft.name = String(result.name || "");
      draft.url = String(result.url || "");
      draft.key = String(result.key || "");
      if (isClaude) {
        draft.authMode = result.authMode === "api_key" ? "api_key" : "auth_token";
        draft.mappings = normalizeClaudeMappings(result.mappings);
      } else {
        draft.models = normalizeRows(result.models);
      }
      nameInput.value = draft.name;
      urlInput.value = draft.url;
      keyInput.value = draft.key;
      syncAuthMode();
      initialSnapshot = serializeDraft(draft, isClaude);
      loading = false;
      renderModels();
      (titleElement || backButton).focus?.({ preventScroll: true });
    } catch (error) {
      if (disposed || gen !== loadGeneration) return;
      loading = false;
      loadError = error.message || "无法读取当前实例 API 设置。";
      syncControls();
    }
  }

  syncAuthMode();
  syncKeyVisibility();
  void loadApiSettings();

  return {
    dispose,
    requestClose,
    handleEscape,
    isDirty,
  };
}
