// 用户确认的实例设置：顶部实例栏统一展示实例选择、显示开关与接入方式；
// 主体按「显示模型 → 缓存与压缩 → 连接与模型推理 → 子智能体与常规设置 → 记忆 → 高级选项」分组，
// 本机端在 API 接入行提供独立 API 设置页入口，远程网页/PWA/Android 隐藏且后端拒绝。
import { createBadge } from "../../ui/badge.js";
import { createButton, setButtonLoading } from "../../ui/button.js";
import { copyText } from "../../ui/clipboard.js";
import { button, element } from "../../ui/dom.js";
import { confirmAction, createModalDialog, openSettingsPrompt } from "../../ui/dialog.js";
import { icon } from "../../ui/icons.js";
import { applyTextInput, createSearchInput, createUnitInput } from "../../ui/input.js";
import { configureModelMenuWidth } from "../../ui/menu-parts.js";
import { selectControl, setSelectOptions } from "../../ui/select.js";
import { createStateBlock } from "../../ui/state-block.js";
import { createSwitch, setSwitchState } from "../../ui/switch.js";
import { activePopup, closePopup, openPopup, renderPopup, togglePopup } from "../../ui/popup.js";
import { getAllRegisteredConversationPanes, readMainComposerState } from "../../core/pane-registry.js";
import { getConnected, session } from "../../core/state.js";
import { readCache } from "../../core/stores.js";
import { loadModels, refreshSkillCatalog, updateComposer } from "../../core/actions.js";
import { api } from "../api.js";
import { privateInputScope } from "../session/capabilities.js";
import { activeInstanceId, availableSessionInstances, sessionInstanceEnabled, sessionInstances } from "../session/instances.js";
import { setInstanceDisplay } from "../session/instance-catalog.js";
import { invalidateModelCatalog } from "../session/thread-cache.js";
import { formatSendShortcutLabels, isMacShortcutPlatform, normalizeSendShortcut } from "../composer/composer-rules.js";
import { setSelectedEffort } from "../composer/options-state.js";
import { sharedSettingsState, sharedSettingsWritable, subscribeSharedSettings } from "./shared-state.js";
import {
  abortInstanceSettingsRead,
  cachedInstanceSettings,
  hydratePersistedInstanceSettings,
  instanceSettingsIdentity,
  invalidateInstanceSettings,
  purgeInstanceSettings,
  readInstanceSettings,
  settingsEnvironments,
  storeInstanceSettings,
  syncInstanceCatalogAndStore,
} from "./instance-settings-cache.js";
import { mountInstanceApiSettings } from "./instance-api-settings.js";
import { notice } from "../../ui/notice.js";

const sections = {
  general: "会话实例",
  skills: "Skills",
  mcp: "MCP",
  hooks: "钩子",
};
const settingsInstanceIdPattern = /^[a-z][a-z0-9:_-]{0,159}$/;
const rememberedSettingsInstances = new Map();
function settingsInstanceStorageKey(scope) {
  return scope ? `elves-settings-instance:${scope}` : "";
}
// 用户要求进入设置页「会话实例」不再跟随当前选中会话所属实例，而是按上一次在设置页选择的实例展示；
// 按授权 scope 隔离内存与 localStorage 记忆，退出重进设置页及刷新/重启后均恢复上次选择。
export function readRememberedSettingsInstance(scope = privateInputScope(session)) {
  if (!scope) return "";
  const cached = rememberedSettingsInstances.get(scope);
  if (typeof cached === "string" && settingsInstanceIdPattern.test(cached)) return cached;
  const key = settingsInstanceStorageKey(scope);
  if (key && typeof localStorage !== "undefined") {
    try {
      const saved = String(localStorage.getItem(key) || "").trim();
      if (settingsInstanceIdPattern.test(saved)) {
        rememberedSettingsInstances.set(scope, saved);
        return saved;
      }
    } catch {}
  }
  return "";
}
export function rememberSettingsInstance(value, scope = privateInputScope(session)) {
  if (!scope || typeof value !== "string" || !settingsInstanceIdPattern.test(value)) return;
  rememberedSettingsInstances.set(scope, value);
  const key = settingsInstanceStorageKey(scope);
  if (key && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(key, value);
    } catch {}
  }
}
// 用户要求后续可扩展设置；导航分组、名称和图标集中登记，新增页面不再复制整段侧栏模板。
export const settingsNavigation = [
  {
    id: "personal",
    label: "个人",
    items: [
      { id: "general", label: "常规", icon: "settings" },
      { id: "customization", label: "外观", icon: "sun" },
      { id: "shortcuts", label: "快捷键", icon: "keyboard" },
    ],
  },
  {
    id: "agents",
    label: "智能体",
    items: [
      // 用户要求模型、思考及压缩配置统一从“会话实例”进入，共用同一个实例选择和保存版本。
      { id: "types", label: "会话实例", icon: "allSessions" },
      // 用户要求该设置入口统一称“会话命名”，与页面标题、提示及产品规范保持一致。
      { id: "naming", label: "会话命名", icon: "edit" },
      { id: "permissions", label: "权限", icon: "shield" },
      { id: "instructions", label: "自定义指令", icon: "edit" },
    ],
  },
  {
    id: "extensions",
    label: "扩展",
    items: [
      // 用户要求设置里 Skills 菜单图标统一为新生成的双层技能卡 skillCard（与会话内技能使用/读取图标一致）。
      { id: "skills", label: "Skills", icon: "skillCard" },
      { id: "mcp", label: "MCP", icon: "network" },
      { id: "hooks", label: "钩子", icon: "hook" },
    ],
  },
  {
    id: "tools",
    label: "设备工具",
    androidOnly: true,
    items: [
      { id: "notifications", label: "通知事件", icon: "globe" },
      { id: "diagnostics", label: "诊断日志", icon: "tools" },
    ],
  },
];
export const instanceSettingPages = [
  {
    id: "types",
    label: "会话实例",
    section: "general",
    description: "按实例管理版本升级、接入方式、显示模型、缓存压缩、连接推理与高级选项。",
  },
  { id: "hooks", label: "钩子", section: "hooks", description: "查看和管理所选实例的原生钩子。" },
];
function brand(backend) {
  // 用户要求保留现有 Codex 结形、Claude 橙色星芒；实例选择器和页标题均直接复用现有 icon()。
  const node = icon(backend);
  node.classList.add("instance-settings-brand");
  node.dataset.backend = backend;
  return node;
}
function maskAccountEmail(account) {
  const email = typeof account === "string" ? account.trim() : "";
  const at = email.lastIndexOf("@");
  // 与额度弹窗保持同一脱敏规则：@ 前保留前 3 个字符并固定追加 ***，域名完整保留。
  return at < 0 ? email : `${[...email.slice(0, at)].slice(0, 3).join("")}***${email.slice(at)}`;
}
// 用户要求（2026-12-06）：程序路径在桌面端采用保尾截断，前置目录过长省略、尾部文件名始终可见，划词复制保留完整原始路径。
function splitExecutablePath(raw) {
  const value = typeof raw === "string" ? raw : "";
  const sepIndex = Math.max(value.lastIndexOf("\\"), value.lastIndexOf("/"));
  if (sepIndex <= 0 || sepIndex >= value.length - 1) return { prefix: "", tail: value };
  return { prefix: value.slice(0, sepIndex), tail: value.slice(sepIndex) };
}
function formatVersionText(version) {
  const text = typeof version === "string" ? version.trim() : "";
  if (!text) return "未检测到";
  return /^[vV]/.test(text) ? text : `v${text}`;
}
function formatRelativeCheckTime(checkedAtMs) {
  if (!Number.isFinite(checkedAtMs) || checkedAtMs <= 0) return "";
  const deltaSec = Math.max(0, Math.floor((Date.now() - checkedAtMs) / 1000));
  if (deltaSec < 60) return "刚刚已检查";
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) return `${deltaMin} 分钟前已检查`;
  const deltaHour = Math.floor(deltaMin / 60);
  if (deltaHour < 24) return `${deltaHour} 小时前已检查`;
  return `${Math.floor(deltaHour / 24)} 天前已检查`;
}
function fieldCopy(label, description) {
  const copy = element("span", "appearance-field-copy");
  copy.append(element("span", "", label));
  if (description) copy.append(element("small", "", description));
  return copy;
}
function switchControl(label, value) {
  // 缺少显式值时使用原生默认；通过 ui/switch.js 三态（indeterminate）写入 role="checkbox" + aria-checked="mixed"，不能读成“关闭”。
  return createSwitch({
    checked: value === true,
    indeterminate: value == null,
    ariaLabel: value == null ? `${label}，使用原生默认` : label,
  });
}
function section(parent, label, backend = null) {
  const node = element("section", "appearance-section");
  if (label) {
    const heading = element("h4", "instance-settings-section-heading");
    if (backend) heading.append(brand(backend));
    heading.append(document.createTextNode(label));
    node.append(heading);
  }
  const card = element("div", "appearance-card");
  node.append(card);
  parent.append(node);
  return card;
}
// 用户要求默认状态统一口径；实例原生配置的空值称“使用原生默认”，模型能力的默认值单独注明来源。
const inherit = { value: "", label: "使用原生默认" };
const booleanOptions = [inherit, { value: "true", label: "开启" }, { value: "false", label: "关闭" }];
const boolValue = value => (value == null ? "" : String(value));
const apiValue = value => (value === "" ? null : value === "true" ? true : value === "false" ? false : value);

export function mountInstanceSettingsPage({
  page,
  section: name,
  getSelectedInstance = () => "",
  setSelectedInstance = () => {},
  apiTitleElement = null,
  onApiSettingsChange = () => {},
}) {
  const scope = privateInputScope(session);
  let disposed = false,
    selected = "",
    record = null,
    detecting = false,
    loading = false,
    manualReloading = false,
    saving = false,
    needsRead = false;
  let resettingMemories = false,
    emailRevealed = false;
  let savingHidden = false,
    pendingHidden = null,
    queuedHidden = null,
    recordIdentity = "",
    promptEditor = null;
  let generation = 0,
    catalogSyncSeq = 0,
    userSelectedInstance = false,
    message = "",
    externalRefresh = false,
    inventoryQuery = "";
  let apiSettingsView = null,
    apiReturnFocus = null,
    upgradeLogDialog = null,
    remoteUpdatingTimer = null,
    loginWatchTimer = null;
  const runtimeOpByInstance = new Map();
  const loginOpByInstance = new Map();
  const clearRemoteUpdatingTimer = () => {
    if (remoteUpdatingTimer != null) {
      clearTimeout(remoteUpdatingTimer);
      remoteUpdatingTimer = null;
    }
  };
  const clearLoginWatchTimer = () => {
    if (loginWatchTimer != null) {
      clearTimeout(loginWatchTimer);
      loginWatchTimer = null;
    }
  };
  const getLoginOp = (id = selected) =>
    loginOpByInstance.get(id) || { phase: "idle", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false };
  const setLoginOp = (id, next) => {
    if (!id) return;
    if (!next || (next.phase === "idle" && !next.emailWatchExhausted)) loginOpByInstance.delete(id);
    else loginOpByInstance.set(id, { onboarding: false, emailWatchExhausted: false, ...next });
  };
  const isConnectionConfigured = conn =>
    Boolean(
      conn &&
        (conn.mode === "api" ||
          conn.authenticated === true ||
          (typeof conn.email === "string" && conn.email.trim()) ||
          (typeof conn.plan === "string" && conn.plan.trim())),
    );
  // Antigravity 登录恢复时 ACP 会先拿到订阅等级（plan），后台 TUI 再补齐邮箱（email）。
  const isAntigravityEmailPending = rec =>
    Boolean(
      rec &&
        rec.backend === "antigravity" &&
        rec.connection &&
        (rec.connection.authenticated === true || (typeof rec.connection.plan === "string" && rec.connection.plan.trim())) &&
        !(typeof rec.connection.email === "string" && rec.connection.email.trim()),
    );
  const needsLoginWatch = (op, rec) => {
    if (op.phase === "waiting") return !isConnectionConfigured(rec?.connection);
    if (op.phase === "hydrating_email") {
      if (!isAntigravityEmailPending(rec)) return false;
      // 已至少核对过一轮且后端明确报告不再探测邮箱时立即收敛，避免后台 TUI 失败后提示卡死。
      if (op.attempts >= 1 && rec?.connection?.emailProbing === false) return false;
      return true;
    }
    return false;
  };
  // 将登录/邮箱补齐状态机跃迁从纯渲染函数 renderIdentity() 中剥离：
  // 仅在数据到达或显式触发时执行状态收敛，避免 render 与定时器互相改写形成无限复位自旋。
  const reconcileLoginOp = (id, rec, { resetExhausted = false } = {}) => {
    if (!id || !rec?.connection) return;
    const conn = rec.connection;
    const current = getLoginOp(id);
    if (current.phase === "logging_out" || current.phase === "confirming_logout") return;
    const emailPending = isAntigravityEmailPending(rec);
    if (resetExhausted && current.emailWatchExhausted) {
      setLoginOp(id, { ...current, emailWatchExhausted: false });
    }
    const op = getLoginOp(id);
    if (!isConnectionConfigured(conn)) {
      if (op.phase === "hydrating_email" || op.emailWatchExhausted) {
        setLoginOp(id, { phase: "idle" });
        if (id === selected) clearLoginWatchTimer();
      }
      return;
    }
    if (!emailPending) {
      if (op.phase !== "idle" || op.emailWatchExhausted) {
        setLoginOp(id, { phase: "idle" });
        if (id === selected) clearLoginWatchTimer();
      }
      return;
    }
    if (op.phase === "waiting") {
      setLoginOp(id, { phase: "hydrating_email", command: op.command, attempts: 0, emailWatchExhausted: false });
      return;
    }
    if (op.phase === "hydrating_email") {
      if (op.attempts >= 1 && conn.emailProbing === false) {
        setLoginOp(id, { phase: "idle", command: "", attempts: 0, emailWatchExhausted: true });
        if (id === selected) clearLoginWatchTimer();
      }
      return;
    }
    if (op.phase === "idle") {
      if (conn.emailProbing === true && !op.emailWatchExhausted) {
        setLoginOp(id, { phase: "hydrating_email", command: "", attempts: 0, emailWatchExhausted: false });
      } else if (conn.emailProbing === false && op.emailWatchExhausted) {
        // 后端已明确结束本轮探测，清除耗尽标记以允许后续新一次主动重探重新展示过渡态。
        setLoginOp(id, { phase: "idle", command: "", attempts: 0, emailWatchExhausted: false });
      }
    }
  };
  let lastFocusRefreshAt = 0;
  let pendingFocusRefresh = false;
  const triggerFocusLoginRefresh = () => {
    if (!alive() || name !== "general" || page.closest?.(".appearance-settings-page")?.hidden) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const op = getLoginOp(selected);
    if (!needsLoginWatch(op, record)) return;
    const now = Date.now();
    if (now - lastFocusRefreshAt < 1000) return;
    lastFocusRefreshAt = now;
    if (!loading && !detecting && !saving && !resettingMemories) {
      pendingFocusRefresh = false;
      void refresh(false, { bypassFresh: true });
    } else if (loading) {
      // 切回窗口瞬间恰逢前一次读取在途时记下补发标记，等当前读取结束后立即复查，不再空等 3 秒。
      pendingFocusRefresh = true;
    }
  };
  const scheduleLoginWatch = () => {
    if (loginWatchTimer != null || !alive() || name !== "general") return;
    const id = selected;
    const op = getLoginOp(id);
    const maxAttempts = op.phase === "hydrating_email" ? 15 : 45;
    if ((op.phase !== "waiting" && op.phase !== "hydrating_email") || op.attempts >= maxAttempts) return;
    loginWatchTimer = setTimeout(() => {
      loginWatchTimer = null;
      if (!alive() || name !== "general" || selected !== id || page.closest?.(".appearance-settings-page")?.hidden) return;
      const currentOp = getLoginOp(id);
      const limit = currentOp.phase === "hydrating_email" ? 15 : 45;
      if (!needsLoginWatch(currentOp, record)) {
        setLoginOp(id, { phase: "idle", command: "", attempts: 0, emailWatchExhausted: currentOp.phase === "hydrating_email" });
        renderIdentity();
        return;
      }
      if (currentOp.attempts >= limit) {
        setLoginOp(id, { phase: "idle", command: "", attempts: 0, emailWatchExhausted: currentOp.phase === "hydrating_email" });
        renderIdentity();
        return;
      }
      setLoginOp(id, { ...currentOp, attempts: currentOp.attempts + 1 });
      if (!loading && !detecting && !saving && !resettingMemories) {
        void refresh(false, { bypassFresh: true });
      } else {
        scheduleLoginWatch();
      }
    }, 3000);
  };
  const scheduleRemoteUpdatingCheck = () => {
    if (remoteUpdatingTimer != null || !alive() || name !== "general") return;
    remoteUpdatingTimer = setTimeout(() => {
      remoteUpdatingTimer = null;
      if (!alive() || name !== "general" || page.closest?.(".appearance-settings-page")?.hidden) return;
      if (record?.runtime?.updating === true && !loading && !detecting && !saving && !resettingMemories) {
        // 绕过 60 秒热缓存检查后端实时 updating 标志，但不传 forceReload 以免触发慢探测。
        void refresh(false, { bypassFresh: true });
      }
    }, 4000);
  };
  const getRuntimeOp = (id = selected) => runtimeOpByInstance.get(id) || { phase: "idle", message: "", output: "", failedAction: "" };
  const setRuntimeOp = (id, next) => {
    if (!id) return;
    if (!next || next.phase === "idle") runtimeOpByInstance.delete(id);
    else runtimeOpByInstance.set(id, next);
  };
  const identityControls = new Set();
  const inventoryControls = new Set();
  const alive = () => !disposed && page.isConnected && scope === privateInputScope(session);
  // 过期缓存后台核对时可继续编辑；已知跨端变化或服务、CLI 身份变化后，旧记录只供查看。
  // 拆分身份权限校验与缓存阻断校验：显示模型连续勾选保存期间，本次 save() 自身会先将缓存标为 blocked，
  // 仅放行本次保存导致的缓存失效，身份、权限、只读与外部刷新阻断仍严格生效。
  const identityActionBase = () =>
    alive() &&
    getConnected() &&
    session &&
    !session.readOnly &&
    !record?.readOnly &&
    !detecting &&
    !!record &&
    recordIdentity === instanceSettingsIdentity(selected, name) &&
    !!currentInstance() &&
    !currentInstance().error &&
    record.backend === currentInstance().backend;
  const identityWritable = () => identityActionBase() && !needsRead;
  const isLoginBusy = (id = selected) => {
    const phase = getLoginOp(id).phase;
    return phase === "launching" || phase === "confirming" || phase === "logging_out" || phase === "confirming_logout";
  };
  const flushExternalRefreshIfIdle = () => {
    if (!externalRefresh || !alive() || saving || resettingMemories || detecting || loading || isLoginBusy()) return;
    const op = getRuntimeOp(selected);
    if (op.phase === "checking" || op.phase === "upgrading" || op.phase === "installing") return;
    externalRefresh = false;
    pendingFocusRefresh = false;
    void read();
  };
  const baseWritable = () => identityWritable() && !cachedInstanceSettings(selected, name)?.blocked;
  const writable = () => baseWritable() && !saving && !resettingMemories && !isLoginBusy();
  const currentInstance = () => availableSessionInstances().find(instance => instance.id === selected);
  const promptReadable = () => alive() && getConnected() && !!record && recordIdentity === instanceSettingsIdentity(selected, name);
  function retireRead() {
    generation++;
    loading = false;
    manualReloading = false;
    return generation;
  }
  function skelLine(kind, width) {
    const node = element("span", `ui-skel-line ui-skel-line--${kind}`);
    if (node.style) node.style.width = width;
    node.setAttribute("aria-hidden", "true");
    return node;
  }
  function skelBox(width, height, extra = "") {
    const node = element("span", `ui-skel${extra ? ` ${extra}` : ""}`);
    if (node.style) {
      node.style.width = width;
      if (height) node.style.height = height;
    }
    node.setAttribute("aria-hidden", "true");
    return node;
  }

  // 主视图容器与本机独立 API 设置页容器互斥显示，避免破坏外层设置页滚动与页签结构。
  const mainView = element("div", "instance-settings-main-view");
  const apiView = element("div", "instance-settings-api-view");
  apiView.hidden = true;

  const head = element("div", "appearance-card instance-settings-target");
  const targetRow = element("div", "appearance-field");
  const instances = selectControl(
    `settings-${name}-instance`,
    name === "general" ? "当前会话实例" : `${sections[name]}的会话实例`,
    [],
    "",
    "",
    option => [
      option?.icon ? brand(option.icon) : icon("allSessions"),
      element("span", "select-label", option?.label || "请选择会话实例"),
      icon("chevron"),
    ],
  );
  // 无可选实例时允许空选以展示「请选择会话实例」，避免触发器回落选中已禁用的未安装槽位。
  instances.selectAllowEmpty = true;
  targetRow.append(element("span", "", "会话实例"), instances);
  head.append(targetRow);
  const display = switchControl("显示此实例", false);
  const displayCopy = fieldCopy("显示此实例", "所有客户端共用，不影响运行中的任务。");
  const displayCopyHint = displayCopy.children?.[1] || null;
  const identityRow = element("div", "appearance-field instance-identity-row");
  // 遵循 DESIGN.md 第 31 / 31.1 条与用户要求：接入方式行接入 .appearance-field-copy--compact 36px 紧凑槽位
  // （18px 标题 + 2px 间距 + 16px 提示 = 36px），避免登录过渡态/「正在读取账号邮箱…」提示显隐导致该行在 60px 与 66px 间跳动；
  // 同步核对 style.css 中 .appearance-field-copy--compact 与 .instance-identity-copy / .instance-identity-hint。
  const identityCopy = element("div", "appearance-field-copy appearance-field-copy--compact instance-identity-copy");
  const identityLabel = element("span", "appearance-field-title instance-identity-label", "接入方式");
  const identityHint = element("small", "instance-identity-hint");
  identityHint.hidden = true;
  identityCopy.append(identityLabel, identityHint);
  const identityValue = element("div", "instance-identity-value");
  if (name === "general") {
    // 用户要求设置行标题与说明不通过 <label> 转发点击触发右侧开关或控件；控件本体已具备完整 aria-label。
    const row = element("div", "appearance-field");
    row.append(displayCopy, display);
    head.append(row);
    // 用户要求在「显示此实例」下方新增「接入方式」行，统一展示当前实例账号/订阅或 API 名称/地址；
    // 未登录、未接入 API 时采用方案 B（左侧状态说明 + 右侧 28px 纯操作按钮组）。
    identityRow.append(identityCopy, identityValue);
    identityRow.hidden = true;
    head.append(identityRow);
  }
  const contentHost = element("div", "ui-revalidating-host instance-settings-content-host");
  const revalidatingBar = element("div", "ui-revalidating-bar");
  revalidatingBar.setAttribute("aria-hidden", "true");
  const content = element("div", "instance-settings-content ui-revalidating-body");
  contentHost.append(revalidatingBar, content);
  const status = element("p", "appearance-hint instance-settings-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  // 用户要求全部设置页操作栏统一置于卡片外部底部、采用“左状态 + 右按钮”同行底栏，「重新读取」统一使用 secondary 描边按钮并支持锁宽 Loading。
  const reload = createButton({
    label: "重新读取",
    accessibleLabel: "重新读取当前实例设置",
    variant: "secondary",
    supportLoading: true,
    onClick: () => void (name === "general" ? reloadCatalogAndSettings() : refresh(true)),
  });
  const actions = element("div", "appearance-action-buttons instance-settings-actions");
  actions.append(reload);
  const footer = element("div", "settings-page-footer instance-settings-footer");
  footer.append(status, actions);
  // 用户要求设置页移除独立“重新检测实例”按钮，且 WSL 改名后能识别新实例并隐藏旧实例：
  // 进入「会话实例」页时在后台静默强扫实例目录，点击「重新读取」时同步强扫目录后再重读当前实例设置。
  mainView.append(head, contentHost, footer);
  page.append(mainView, apiView);

  // 用户要求所有会话实例统一提供「显示模型」且改用多选菜单，避免长开关列表占用页面；
  // 持久复用同一触发器并在连续勾选保存期间保持弹层不关闭，保留搜索词、焦点与滚动位置。
  const visibilityTrigger = button(
    "",
    "显示模型",
    () => togglePopup(visibilityTrigger),
    "select-trigger instance-model-visibility-trigger",
  );
  visibilityTrigger.id = `settings-${name}-hiddenModelIds`;
  visibilityTrigger.setAttribute("aria-haspopup", "menu");
  visibilityTrigger.setAttribute("aria-expanded", "false");
  visibilityTrigger.searchMode = "auto";
  configureModelMenuWidth(visibilityTrigger);
  visibilityTrigger.selectSearchLabel = "搜索模型";
  visibilityTrigger.selectSearchPlaceholder = "搜索模型";
  visibilityTrigger.popupEmptyText = "尚未取得当前实例的完整模型目录";
  visibilityTrigger.menuOptions = [];
  visibilityTrigger.onkeydown = event => {
    if (visibilityTrigger.disabled || event.isComposing) return;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      openPopup(visibilityTrigger, { edge: event.key === "Home" ? "first" : event.key === "End" ? "last" : null, focusSearch: false });
    }
  };
  const controls = new Set(),
    promptControls = new Set();

  function syncApiSubpageHeader(target = null) {
    if (name === "general") onApiSettingsChange(target);
  }

  function closeApiSettings({ restoreFocus = true } = {}) {
    if (!apiSettingsView) return;
    apiSettingsView.dispose();
    apiSettingsView = null;
    apiView.hidden = true;
    mainView.hidden = false;
    syncApiSubpageHeader(null);
    if (restoreFocus && apiReturnFocus?.isConnected && !apiReturnFocus.disabled) {
      apiReturnFocus.focus({ preventScroll: true });
    }
    apiReturnFocus = null;
  }

  function openApiSettings(trigger) {
    if (name !== "general" || !alive() || !record || apiSettingsView) return;
    // 用户明确要求：Antigravity 不支持 API 模式接入与设置，仅 Codex 与 Claude 可打开独立 API 设置页。
    if (record.backend === "antigravity") return;
    if (record.connection?.canConfigureApi !== true || session?.capabilities?.desktopInstanceApiSettings !== true) return;
    closePopup();
    apiReturnFocus = trigger || null;
    mainView.hidden = true;
    apiView.hidden = false;
    const targetId = selected;
    const targetBackend = record.backend;
    const targetLabel = currentInstance()?.label || targetId;
    syncApiSubpageHeader({ backend: targetBackend, label: targetLabel });
    apiSettingsView = mountInstanceApiSettings({
      container: apiView,
      instanceId: targetId,
      instanceLabel: targetLabel,
      backend: targetBackend,
      titleElement: apiTitleElement,
      onBack() {
        apiSettingsView = null;
        apiView.hidden = true;
        mainView.hidden = false;
        syncApiSubpageHeader(null);
        if (apiReturnFocus?.isConnected && !apiReturnFocus.disabled) {
          apiReturnFocus.focus({ preventScroll: true });
        }
        apiReturnFocus = null;
        // API 子页打开期间若收到跨端设置更新，返回主页后立即补发核对，避免主页控件静默锁死。
        if (alive() && (externalRefresh || cachedInstanceSettings(selected, name)?.blocked)) {
          externalRefresh = false;
          void read();
        }
      },
      onSaved() {
        apiSettingsView = null;
        apiView.hidden = true;
        mainView.hidden = false;
        syncApiSubpageHeader(null);
        invalidateInstanceSettings(targetId);
        void invalidateModelCatalog(scope, { mode: "hard", instanceId: targetId, notifySidePanes: true }).catch(() => {});
        if (targetId === activeInstanceId()) {
          // 统一失效入口已同步驱逐 L1/L2 与运行态槽位；先同步启动强刷登记 promise，再更新输入区。
          // 透传 includeAvailable:true，避免当前停留在 Claude 历史会话时被后端返回 catalogComplete:false 导致目录清空。
          if (scope === privateInputScope(session)) void loadModels(true, { includeAvailable: true }).catch(() => {});
          updateComposer();
        }
        void refresh(true).then(() => {
          const entryBtn = identityRow.querySelector(".instance-api-entry-btn");
          if (entryBtn?.isConnected && !entryBtn.disabled) entryBtn.focus({ preventScroll: true });
        });
        apiReturnFocus = null;
      },
    });
  }

  async function startInstanceLogin({ confirmOnboarding = false } = {}) {
    if (name !== "general" || !alive() || !record || !selected) return;
    const id = selected;
    const currentLogin = getLoginOp(id);
    if (
      currentLogin.phase === "launching" ||
      currentLogin.phase === "confirming" ||
      currentLogin.phase === "logging_out" ||
      currentLogin.phase === "confirming_logout" ||
      saving ||
      resettingMemories ||
      detecting
    )
      return;
    if (record.connection?.canLogin !== true || session?.capabilities?.desktopInstanceApiSettings !== true) return;
    const runtimeOp = getRuntimeOp(id);
    if (runtimeOp.phase === "checking" || runtimeOp.phase === "upgrading" || runtimeOp.phase === "installing") return;
    closePopup();
    clearLoginWatchTimer();
    setLoginOp(id, { phase: "launching", command: "", onboarding: false, attempts: 0 });
    message = "";
    renderIdentity();
    sync();
    try {
      const payload = {
        instanceId: id,
        section: "general",
        operation: "login",
      };
      if (confirmOnboarding) payload.confirmOnboarding = true;
      const result = await api("/api/settings/instance", payload);
      if (!result || result.ok === false) {
        throw new Error(result?.message || "无法打开终端登录窗口");
      }
      // 用户要求（2026-12-10）：会话实例触发登录时先判断是否需要首次引导；
      // Antigravity 未完成 CLI 首次引导时由服务端返回 onboardingRequired: true，前端复用统一确认弹窗说明原因，
      // 仅提供「打开终端完成登录与引导」与「取消」（不提供跳过引导的入口），用户确认后再拉起纯 agy 并开启自动刷新轮询。
      if (!confirmOnboarding && result.onboardingRequired === true) {
        const instanceLabel =
          typeof result.instanceLabel === "string" && result.instanceLabel.trim()
            ? result.instanceLabel.trim()
            : currentInstance()?.label || id;
        const manualCommand = typeof result.command === "string" ? result.command.trim() : "";
        if (!alive() || selected !== id) {
          setLoginOp(id, { phase: "idle" });
          return;
        }
        setLoginOp(id, { phase: "confirming", command: manualCommand, onboarding: true, attempts: 0 });
        renderIdentity();
        sync();
        const dialogMessage = [
          `当前 Antigravity 实例（${instanceLabel}）尚未完成 CLI 首次引导，直接跳过引导会导致后续编辑消息等功能受阻。`,
          "点击下方按钮将在终端启动 agy，请按界面提示依次完成登录与首次引导；完成后输入 /exit 或关闭窗口，Elves 将自动刷新登录状态。",
        ].join("\n");
        const confirmed = await confirmAction(
          "需要先完成 Antigravity 首次引导",
          dialogMessage,
          "打开终端完成登录与引导",
          false,
          "agy-onboarding-confirmation",
        );
        if (getLoginOp(id).phase === "confirming") {
          setLoginOp(id, { phase: "idle" });
        }
        if (!alive() || selected !== id) return;
        const latestRuntimeOp = getRuntimeOp(id);
        const canContinueOnboardingLogin =
          confirmed &&
          Boolean(record) &&
          record.connection?.canLogin === true &&
          session?.capabilities?.desktopInstanceApiSettings === true &&
          !saving &&
          !resettingMemories &&
          !detecting &&
          latestRuntimeOp.phase !== "checking" &&
          latestRuntimeOp.phase !== "upgrading" &&
          latestRuntimeOp.phase !== "installing";
        if (!canContinueOnboardingLogin) {
          reconcileLoginOp(id, record);
          renderIdentity();
          sync();
          flushExternalRefreshIfIdle();
          return;
        }
        await startInstanceLogin({ confirmOnboarding: true });
        return;
      }
      if (result.launched === false) {
        throw new Error(result.message || "无法打开终端登录窗口");
      }
      const command = typeof result.command === "string" ? result.command.trim() : "";
      const isOnboardingLaunch = result.onboarding === true || confirmOnboarding;
      // 无论用户中途是否切换了其他实例，都必须先结算原实例 id 的 launching 状态，避免切回后按钮永久锁死。
      setLoginOp(id, {
        phase: "waiting",
        command,
        onboarding: isOnboardingLaunch,
        attempts: 0,
        emailWatchExhausted: false,
      });
      if (!alive() || selected !== id) return;
      notice(
        result.message ||
          (isOnboardingLaunch
            ? "已在终端启动 agy，请依次完成登录与首次引导。"
            : command
              ? `已在终端启动 ${command}`
              : "已在终端打开登录流程"),
      );
      renderIdentity();
      sync();
      flushExternalRefreshIfIdle();
    } catch (error) {
      setLoginOp(id, { phase: "idle" });
      if (alive() && selected === id) {
        message = error.message || "打开终端登录失败。";
        notice(message, true);
        renderIdentity();
        sync();
        flushExternalRefreshIfIdle();
      }
    }
  }

  async function startInstanceLogout() {
    if (name !== "general" || !alive() || !record || !selected) return;
    const id = selected;
    const currentLogin = getLoginOp(id);
    if (
      currentLogin.phase === "launching" ||
      currentLogin.phase === "confirming" ||
      currentLogin.phase === "logging_out" ||
      currentLogin.phase === "confirming_logout" ||
      saving ||
      resettingMemories ||
      detecting
    )
      return;
    if (
      record.backend !== "antigravity" ||
      record.connection?.canLogout !== true ||
      session?.capabilities?.desktopInstanceApiSettings !== true
    )
      return;
    const runtimeOp = getRuntimeOp(id);
    if (runtimeOp.phase === "checking" || runtimeOp.phase === "upgrading" || runtimeOp.phase === "installing") return;
    closePopup();
    clearLoginWatchTimer();
    setLoginOp(id, { phase: "confirming_logout", command: "", onboarding: false, attempts: 0 });
    renderIdentity();
    sync();
    const instanceLabel = currentInstance()?.label || id;
    const confirmed = await confirmAction(
      "退出 Antigravity 账号",
      [
        `确定退出当前 Antigravity 实例（${instanceLabel}）的登录状态吗？`,
        "此操作将经官方 `agy logout` 清除该实例本地保存的 OAuth 凭据，不会删除历史会话；退出后可重新登录或切换其他账号。",
      ].join("\n"),
      "退出登录",
      true,
      "agy-onboarding-confirmation",
    );
    if (getLoginOp(id).phase === "confirming_logout") {
      setLoginOp(id, { phase: "idle" });
    }
    if (!alive() || selected !== id) return;
    const latestRuntimeOp = getRuntimeOp(id);
    const canProceed =
      confirmed &&
      Boolean(record) &&
      record.backend === "antigravity" &&
      record.connection?.canLogout === true &&
      session?.capabilities?.desktopInstanceApiSettings === true &&
      !saving &&
      !resettingMemories &&
      !detecting &&
      latestRuntimeOp.phase !== "checking" &&
      latestRuntimeOp.phase !== "upgrading" &&
      latestRuntimeOp.phase !== "installing";
    if (!canProceed) {
      reconcileLoginOp(id, record);
      renderIdentity();
      sync();
      flushExternalRefreshIfIdle();
      return;
    }
    setLoginOp(id, { phase: "logging_out", command: "", onboarding: false, attempts: 0 });
    message = "";
    renderIdentity();
    sync();
    try {
      const result = await api("/api/settings/instance", {
        instanceId: id,
        section: "general",
        operation: "logout",
      });
      if (!result || result.ok === false) {
        throw new Error(result?.message || "退出登录失败");
      }
      setLoginOp(id, { phase: "idle" });
      // 无论用户中途是否已切换实例，先无条件清除内存热缓存、持久化快照与模型目录缓存，防止切回后闪现旧账号邮箱。
      purgeInstanceSettings(id, "general");
      invalidateInstanceSettings(id);
      void invalidateModelCatalog(scope, { mode: "hard", instanceId: id, notifySidePanes: true }).catch(() => {});
      if (!alive() || selected !== id) return;
      emailRevealed = false;
      const signedOutRecord =
        record && record.instanceId === id
          ? {
              ...record,
              connection: {
                mode: "account",
                authenticated: false,
                apiName: "",
                apiUrl: "",
                email: null,
                plan: null,
                canConfigureApi: false,
                canLogin: true,
                canLogout: false,
              },
            }
          : null;
      if (signedOutRecord) record = signedOutRecord;
      renderIdentity();
      sync();
      notice(result.message || "已退出 Antigravity 账号登录。");
      try {
        await refresh(true, { keepRecord: signedOutRecord });
      } catch {}
    } catch (error) {
      setLoginOp(id, { phase: "idle" });
      if (alive() && selected === id) {
        message = error.message || "退出登录失败。";
        notice(message, true);
        renderIdentity();
        sync();
        flushExternalRefreshIfIdle();
      }
    }
  }

  function renderIdentity() {
    if (name !== "general") return;
    identityControls.clear();
    const connection = record?.connection;
    const setIdentityHint = (text = "", tone = "") => {
      identityHint.textContent = text;
      identityHint.hidden = !text;
      identityHint.className = tone ? `instance-identity-hint ${tone}` : "instance-identity-hint";
    };
    if (!connection) {
      // 无缓存首次加载时保留 3 行顶部卡片高度，整行纯骨架占位（绝不在同一行混搭实字“接入方式”与骨架条）。
      setIdentityHint("");
      identityRow.classList?.remove?.("is-unconfigured");
      if (!record && (loading || detecting) && !message) {
        identityRow.hidden = false;
        identityLabel.replaceChildren(skelLine("title", "60px"));
        identityValue.replaceChildren(skelBox("138px", "14px"), skelBox("42px", "20px", "ui-skel--pill"));
        return;
      }
      identityRow.hidden = true;
      identityLabel.textContent = "接入方式";
      identityValue.replaceChildren();
      return;
    }
    identityRow.hidden = false;
    identityLabel.textContent = "接入方式";
    identityValue.replaceChildren();
    // renderIdentity() 保持纯只读渲染（状态跃迁由 reconcileLoginOp 在数据到达时显式驱动）。
    // 用户明确要求：Antigravity 不支持 API 模式接入与设置，固定按账号模式展示，仅 Codex 与 Claude 支持 API 模式。
    if (record.backend !== "antigravity" && connection.mode === "api") {
      setIdentityHint("");
      identityRow.classList?.remove?.("is-unconfigured");
      // 用户要求：API 接入行优先显示用户设置的名称，留空时回退显示等宽 API 地址；设置入口仅本机端显示。
      const apiName = typeof connection.apiName === "string" ? connection.apiName.trim() : "";
      const apiUrl = typeof connection.apiUrl === "string" ? connection.apiUrl.trim() : "";
      if (apiName) {
        const nameNode = element("span", "instance-identity-api-name", apiName);
        nameNode.title = apiUrl ? `${apiName} · ${apiUrl}` : apiName;
        identityValue.append(nameNode);
      } else {
        const urlNode = element("span", "instance-identity-url", apiUrl || "API 接入");
        urlNode.title = apiUrl;
        identityValue.append(urlNode);
      }
      if (connection.canConfigureApi === true && session?.capabilities?.desktopInstanceApiSettings === true) {
        const entryButton = button("设置", "打开 API 设置", null, "instance-api-entry-btn");
        entryButton.id = `settings-${name}-api-entry`;
        entryButton.onclick = () => openApiSettings(entryButton);
        identityControls.add(entryButton);
        identityValue.append(entryButton);
      }
      return;
    }
    const appendAntigravityLogoutButton = () => {
      if (record.backend !== "antigravity" || connection.canLogout !== true || session?.capabilities?.desktopInstanceApiSettings !== true)
        return;
      const op = getLoginOp(selected);
      const isLoggingOut = op.phase === "logging_out";
      const isConfirmingLogout = op.phase === "confirming_logout";
      const logoutButton = button(
        "",
        isLoggingOut ? "正在退出 Antigravity 账号" : "退出登录",
        null,
        isLoggingOut ? "instance-conn-btn instance-logout-entry-btn is-busy" : "instance-conn-btn instance-logout-entry-btn",
      );
      logoutButton.id = `settings-${name}-logout-entry`;
      if (isLoggingOut) {
        logoutButton.setAttribute("aria-busy", "true");
        const logoutSpinner = element("span", "instance-version-tag-spinner");
        logoutSpinner.setAttribute("aria-hidden", "true");
        logoutSpinner.append(icon("sessionActive"));
        logoutButton.append(logoutSpinner, element("span", "", "正在退出…"));
        logoutButton.settingsUnsupported = true;
      } else {
        logoutButton.append(icon("logout"), element("span", "", "退出登录"));
        logoutButton.onclick = () => void startInstanceLogout();
        if (isConfirmingLogout) logoutButton.settingsUnsupported = true;
      }
      identityControls.add(logoutButton);
      identityValue.append(logoutButton);
    };
    const email = typeof connection.email === "string" ? connection.email.trim() : "";
    const plan = typeof connection.plan === "string" ? connection.plan.trim() : "";
    if (email || plan) {
      // 用户确认优化（2026-12-09）：Antigravity 登录后若先拿到订阅标签、邮箱仍在后台补齐，
      // 仅在 hydrating_email 过渡态（且未达轮询上限耗尽）展示左侧轻量「正在读取账号邮箱…」（不挤压右侧订阅标签）。
      const loginOpNow = getLoginOp(selected);
      const isLoggingOut = loginOpNow.phase === "logging_out";
      const waitingEmail =
        !isLoggingOut &&
        !email &&
        record.backend === "antigravity" &&
        loginOpNow.phase === "hydrating_email" &&
        !loginOpNow.emailWatchExhausted;
      setIdentityHint(
        isLoggingOut ? "正在退出账号…" : waitingEmail ? "正在读取账号邮箱…" : "",
        isLoggingOut || waitingEmail ? "is-info" : "",
      );
      identityRow.classList?.remove?.("is-unconfigured");
      if (email) {
        const emailNode = element("span", "instance-identity-email", emailRevealed ? email : maskAccountEmail(email));
        emailNode.title = emailRevealed ? email : "点击右侧按钮显示完整邮箱";
        const eyeButton = button(
          "",
          emailRevealed ? "隐藏邮箱" : "显示完整邮箱",
          () => {
            emailRevealed = !emailRevealed;
            renderIdentity();
          },
          "icon-button instance-identity-eye",
        );
        eyeButton.setAttribute("aria-pressed", String(emailRevealed));
        eyeButton.append(icon(emailRevealed ? "eyeOff" : "eye"));
        identityValue.append(emailNode, eyeButton);
      }
      if (plan) {
        identityValue.append(createBadge({ label: plan, size: "sm", variant: "neutral", className: "instance-identity-plan" }));
      }
      appendAntigravityLogoutButton();
      return;
    }
    if (connection.authenticated === true) {
      const isLoggingOut = getLoginOp(selected).phase === "logging_out";
      setIdentityHint(isLoggingOut ? "正在退出账号…" : "", isLoggingOut ? "is-info" : "");
      identityRow.classList?.remove?.("is-unconfigured");
      identityValue.append(element("span", "muted", "账号登录"));
      appendAntigravityLogoutButton();
      return;
    }
    // 用户确认方案 B（2026-12-08）：未登录、未接入 API 时采用“左侧状态说明 + 右侧 28px 纯操作按钮组”，
    // 与上方「显示此实例」左文结构及下方「当前版本」28px 按钮基线对齐；Antigravity 严禁展示 API 接入按钮，远程端仅显示只读状态。
    const isDesktop = session?.capabilities?.desktopInstanceApiSettings === true;
    const supportsApi = record.backend !== "antigravity" && connection.canConfigureApi === true && isDesktop;
    const supportsLogin = connection.canLogin === true && isDesktop;
    if (supportsApi || supportsLogin) {
      identityRow.classList?.add?.("is-unconfigured");
      const loginOp = getLoginOp(selected);
      const isLaunching = loginOp.phase === "launching";
      const isConfirming = loginOp.phase === "confirming";
      const isWaiting = loginOp.phase === "waiting";
      if (isLaunching) {
        setIdentityHint("正在打开终端登录窗口…", "is-info");
      } else if (isWaiting) {
        const cmdText = loginOp.command ? ` ${loginOp.command}` : "";
        setIdentityHint(
          loginOp.onboarding
            ? `已在终端启动${cmdText}，完成登录与引导后将自动刷新，也可点击重新读取。`
            : `已在终端启动${cmdText}，完成登录后将自动刷新，也可点击重新读取。`,
          "is-info",
        );
      } else {
        setIdentityHint(supportsApi ? "尚未登录账号或配置 API，任选一种方式接入。" : "尚未登录账号，登录后即可使用此实例。", "is-warning");
      }
      const actionsWrap = element("div", "instance-conn-actions");
      if (supportsApi) {
        const apiButton = button("", "配置 API 接入", null, "instance-conn-btn instance-api-entry-btn");
        apiButton.id = `settings-${name}-api-entry`;
        apiButton.append(icon("key"), element("span", "", "API 接入"));
        apiButton.onclick = () => openApiSettings(apiButton);
        apiButton.settingsUnsupported = isLaunching || isConfirming;
        identityControls.add(apiButton);
        actionsWrap.append(apiButton);
      }
      if (supportsLogin) {
        const loginLabel = supportsApi ? "账号登录" : "登录";
        const loginButton = button(
          "",
          isLaunching ? "正在打开终端登录" : `${loginLabel}（在终端打开）`,
          null,
          isLaunching
            ? "instance-conn-btn instance-login-entry-btn is-busy"
            : "instance-conn-btn instance-conn-btn--primary instance-login-entry-btn",
        );
        loginButton.id = `settings-${name}-login-entry`;
        if (isLaunching) {
          loginButton.setAttribute("aria-busy", "true");
          const loginSpinner = element("span", "instance-version-tag-spinner");
          loginSpinner.setAttribute("aria-hidden", "true");
          loginSpinner.append(icon("sessionActive"));
          loginButton.append(loginSpinner, element("span", "", "正在打开…"));
          loginButton.settingsUnsupported = true;
        } else {
          loginButton.append(icon("login"), element("span", "", loginLabel));
          loginButton.onclick = () => void startInstanceLogin();
          if (isConfirming) loginButton.settingsUnsupported = true;
        }
        identityControls.add(loginButton);
        actionsWrap.append(loginButton);
      }
      identityValue.append(actionsWrap);
      return;
    }
    if (connection.authenticated === false) {
      identityRow.classList?.remove?.("is-unconfigured");
      const supportsApiText = record.backend !== "antigravity";
      setIdentityHint(supportsApiText ? "请在本机桌面端完成账号登录或 API 接入。" : "请在本机桌面端完成账号登录。");
      identityValue.append(element("span", "muted", supportsApiText ? "未接入" : "未登录"));
      return;
    }
    setIdentityHint("");
    identityRow.classList?.remove?.("is-unconfigured");
    identityValue.append(element("span", "muted", "账号登录"));
  }

  function sync() {
    const runtimeOp = getRuntimeOp(selected);
    const localRuntimeBusy = runtimeOp.phase === "checking" || runtimeOp.phase === "upgrading" || runtimeOp.phase === "installing";
    const remoteRuntimeUpdating = !localRuntimeBusy && record?.runtime?.updating === true;
    const runtimeBusy = localRuntimeBusy || remoteRuntimeUpdating;
    if (remoteRuntimeUpdating && alive() && name === "general" && !page.closest?.(".appearance-settings-page")?.hidden) {
      scheduleRemoteUpdatingCheck();
    } else {
      clearRemoteUpdatingTimer();
    }
    if (
      needsLoginWatch(getLoginOp(selected), record) &&
      alive() &&
      name === "general" &&
      !page.closest?.(".appearance-settings-page")?.hidden
    ) {
      scheduleLoginWatch();
    } else {
      clearLoginWatchTimer();
    }
    const isUninstalled = currentInstance()?.installed === false || record?.runtime?.installed === false;
    const loginBusy = isLoginBusy();
    instances.disabled = !alive() || detecting || saving || resettingMemories || loginBusy || !availableSessionInstances().length;
    // 跨标签页看到的远程 updating 状态不得锁定「重新读取」按钮，否则对方无变更结束时本页无法恢复。
    // 「会话实例」主设置页在当前目标失效时也允许点击「重新读取」以触发强制环境重扫，恢复新改名 WSL 实例。
    const reloadDisabled =
      !alive() ||
      detecting ||
      saving ||
      resettingMemories ||
      loading ||
      localRuntimeBusy ||
      loginBusy ||
      !session ||
      !getConnected() ||
      (name !== "general" && (!currentInstance() || !!currentInstance().error || currentInstance().installed === false));
    // 手动重新读取且已有内容时保留原卡片不清空，按钮原位锁宽转圈并展示顶部 2px 扫描进度线；
    // 无缓存首读骨架期仅禁用按钮，避免与骨架屏双重加载动画叠加。
    const showManualReload = manualReloading && loading && !!record;
    setButtonLoading(reload, showManualReload, { busyLabel: "正在重新读取", disabled: reloadDisabled });
    contentHost.classList?.toggle?.("is-revalidating", showManualReload);
    contentHost.setAttribute("aria-busy", String(Boolean(loading || detecting || runtimeBusy || loginBusy)));
    // 显示开关来自服务端共享偏好，不等待原生配置读取；未安装实例禁用显示开关并提示先安装。
    // 统一经 setSwitchState 同步 checked / indeterminate / disabled 与 role / aria-checked。
    if (displayCopyHint) {
      displayCopyHint.textContent = isUninstalled
        ? "尚未安装，请先在下方「版本与升级」安装后开启。"
        : "所有客户端共用，不影响运行中的任务。";
    }
    setSwitchState(display, {
      checked: !isUninstalled && sessionInstanceEnabled(selected),
      indeterminate: !currentInstance(),
      disabled:
        !alive() ||
        detecting ||
        saving ||
        resettingMemories ||
        !currentInstance() ||
        isUninstalled ||
        !getConnected() ||
        !sharedSettingsWritable(session),
    });
    // 用户要求：已有零跳动骨架、持久化缓存静默更新或锁宽重读按钮时，底栏不再重复显示“正在读取实例设置…”文案；
    // 仅保留明确的业务状态反馈（保存、删除记忆、只读提示与错误说明）。
    status.textContent = resettingMemories ? "正在删除 Codex 记忆…" : saving ? "正在保存…" : message;
    const canWrite = writable() && !runtimeBusy;
    // 仅本次显示模型保存（savingHidden）飞行中忽略自身 invalidateInstanceSettings() 导致的 blocked，
    // 保留全部身份、授权、只读与错误状态校验；非本保存期或保存其他设置时仍与 canWrite 一致。
    const canWriteVisibility = savingHidden ? identityWritable() : canWrite;
    for (const control of controls) {
      control.disabled = (control === visibilityTrigger ? !canWriteVisibility : !canWrite) || control.settingsUnsupported === true;
    }
    // 接入方式行按钮（登录 / 退出登录 / API 设置）不携带 expectedRevision 保存配置，
    // 不受 needsRead 或缓存 blocked 锁死（例如退出登录后 refresh(true) 瞬态失败时仍须允许重新登录）。
    const canOperateIdentity = identityActionBase() && !saving && !resettingMemories && !loginBusy && !runtimeBusy;
    for (const control of identityControls) {
      control.disabled = !canOperateIdentity || control.settingsUnsupported === true;
    }
    if (
      activePopup?.trigger &&
      (!activePopup.trigger.isConnected || activePopup.trigger.disabled) &&
      (activePopup.trigger === visibilityTrigger || controls.has(activePopup.trigger))
    )
      closePopup();
    const canReadPrompt = promptReadable() && !detecting && !saving && !resettingMemories;
    for (const control of promptControls) control.disabled = !canReadPrompt;
    if (promptEditor) alive() ? promptEditor.sync() : promptEditor.close();
  }

  function addSwitch(card, key, label, description, value, unsupported = false, disabledTitle = "") {
    // 用户要求设置行使用非交互 div 容器，避免点击标题、说明或空白区误触右侧开关。
    const row = element("div", "appearance-field");
    const control = switchControl(label, value);
    control.id = `settings-${name}-${key}`;
    control.settingsUnsupported = unsupported;
    if (disabledTitle && unsupported) control.title = disabledTitle;
    const inherited = value == null ? "当前使用原生默认设置。" : "";
    const copyText = [description, inherited].filter(Boolean).join(" ");
    row.append(fieldCopy(label, copyText), control);
    const owner = record,
      ownerId = selected;
    control.onchange = () => {
      if (record === owner && selected === ownerId && control.isConnected) void save({ [key]: control.checked });
    };
    controls.add(control);
    card.append(row);
    return control;
  }

  function settingSelect(key, label, options, value, transform = apiValue, unsupported = false) {
    if (!options.some(option => option.value === value)) options = [...options, { value, label: `${value}（当前配置）`, disabled: true }];
    const control = selectControl(`settings-${name}-${key}`, label, options, value);
    control.settingsUnsupported = unsupported;
    const owner = record,
      ownerId = selected;
    control.onchange = () => {
      if (record !== owner || selected !== ownerId || !control.isConnected) return;
      void save({ [key]: transform(control.value) });
    };
    controls.add(control);
    return control;
  }

  function addSelect(card, key, label, description, options, value, transform = apiValue, unsupported = false) {
    const row = element("div", "appearance-field");
    row.append(fieldCopy(label, description), settingSelect(key, label, options, value, transform, unsupported));
    card.append(row);
  }

  function appendExtraOptionRow(card, option, { booleanAsSwitch = false } = {}) {
    const value = record.settings[option.id];
    if (option.readOnly) {
      const row = element("div", "appearance-field");
      const label = option.options?.find(choice => choice.value === value)?.label;
      const configured = label || String(value);
      const text =
        option.id === "compactionModel"
          ? option.enabledKey && record.settings[option.enabledKey] === false
            ? "已关闭"
            : configured
          : option.cliPreview
            ? option.cliPreview
            : option.id === "compactionPrompt"
              ? "不支持"
              : option.id === "remoteCompactionV2"
                ? value === true
                  ? "默认开启"
                  : "已关闭"
                : option.valueInvalid
                  ? "配置值无效"
                  : value == null
                    ? "使用原生默认"
                    : `配置值：${configured}`;
      // 用户要求只读描述项（如「不支持」）与同位置 Select / Button 行保持完全等高，切换实例不发生高度跳动；
      // 通过 .instance-setting-readonly-value 对齐 36px 控件高度与 --control-font-size-md（联动 style.css 中 .appearance-card .appearance-field 最小行高）。
      row.append(
        fieldCopy(option.label, option.readOnlyReason || option.description),
        element("span", "muted instance-setting-readonly-value", text),
      );
      card.append(row);
      return;
    }
    if (option.kind === "boolean") {
      if (booleanAsSwitch || option.id === "remoteCompactionV2" || option.id === "threadStoreCompression") {
        addSwitch(card, option.id, option.label, option.description, value);
      } else {
        addSelect(card, option.id, option.label, option.description, booleanOptions, boolValue(value));
      }
    } else if (option.kind === "enum" && option.modeKey && Array.isArray(option.modeOptions)) {
      // 用户要求「手动压缩模型」增加独立开关（默认关闭，避免默认就生效）：
      // 关闭时禁用模型与策略选择并保留已选配置；开启后右侧按 [模型 Select] [策略菜单按钮] [开关] 排列（手机端开关置于首行右侧）。
      const row = element("div", "appearance-field instance-setting-compaction-model-row");
      const enabledKey = option.enabledKey || "";
      const enabled = enabledKey ? record.settings[enabledKey] === true : true;
      const modeKey = option.modeKey;
      const modeValue = record.settings[modeKey] ?? option.modeValue ?? option.modeOptions[0]?.value ?? "";
      const currentMode = option.modeOptions.find(choice => choice.value === modeValue) || option.modeOptions[0];
      const owner = record,
        ownerId = selected;
      let toggle = null;
      if (enabledKey) {
        toggle = switchControl(`启用${option.label}`, enabled);
        toggle.id = `settings-${name}-${enabledKey}`;
        toggle.classList.add("instance-setting-compaction-model-switch");
        toggle.onchange = () => {
          if (record === owner && selected === ownerId && toggle.isConnected) void save({ [enabledKey]: toggle.checked });
        };
        controls.add(toggle);
      }
      const modeTrigger = button(
        "",
        `${option.label}使用策略`,
        () => togglePopup(modeTrigger),
        "select-trigger instance-setting-mode-trigger",
      );
      modeTrigger.id = `settings-${name}-${modeKey}`;
      modeTrigger.settingsUnsupported = !enabled;
      modeTrigger.setAttribute("aria-haspopup", "menu");
      modeTrigger.setAttribute("aria-expanded", "false");
      modeTrigger.setAttribute("aria-description", `当前策略：${currentMode?.label || ""}`);
      modeTrigger.title = `${option.label}策略：${currentMode?.label || ""}${currentMode?.description ? ` · ${currentMode.description}` : ""}`;
      modeTrigger.replaceChildren(element("span", "select-label", currentMode?.label || "选择策略"), icon("chevron"));
      modeTrigger.menuOptions = option.modeOptions.map(choice => ({
        value: choice.value,
        label: choice.label,
        description: choice.description || "",
        checkable: true,
        selected: choice.value === modeValue,
        action: () => {
          if (record !== owner || selected !== ownerId || !modeTrigger.isConnected) return;
          if (choice.value !== modeValue) void save({ [modeKey]: choice.value });
        },
      }));
      modeTrigger.onkeydown = event => {
        if (modeTrigger.disabled || event.isComposing) return;
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          openPopup(modeTrigger, { edge: event.key === "Home" ? "first" : event.key === "End" ? "last" : null, focusSearch: false });
        }
      };
      const modelOptions = option.options.length ? option.options : [{ value: "session", label: "跟随会话模型" }];
      const modelValue = value || "session";
      // 选择「跟随会话模型」提交 "session"，与服务端返回的 settings.compactionModel 一致（服务端落盘时仍移除偏好键，不改动策略）。
      const modelSelect = settingSelect(option.id, option.label, modelOptions, modelValue, next => next, !enabled);
      modelSelect.classList.add("instance-setting-compaction-model-select");
      modelSelect.searchMode = "auto";
      configureModelMenuWidth(modelSelect);
      modelSelect.selectSearchLabel = "搜索手动压缩模型";
      modelSelect.selectSearchPlaceholder = "搜索手动压缩模型";
      controls.add(modeTrigger);
      const box = element("span", "instance-setting-compaction-model-control");
      box.append(modelSelect, modeTrigger);
      if (toggle) row.append(fieldCopy(option.label, option.description), box, toggle);
      else row.append(fieldCopy(option.label, option.description), box);
      card.append(row);
    } else if (option.kind === "enum") {
      addSelect(card, option.id, option.label, option.description, [inherit, ...option.options], value || "", value => value || null);
    } else if (option.kind === "text") {
      addPromptSetting(card, option, value);
    } else if (option.kind === "integer") {
      // 用户要求自动压缩阈值三端统一用百分比输入（50～98%）且不展示输入框左侧预览；
      // 上下文大小三端统一按各自配置回显，未配置时输入框留空并仅在存在 cliPreview 时于左侧显示当前状态。
      const unit = option.unit || "";
      const hasMeta = Boolean(option.cliPreview || unit);
      // 整数设置行同样使用非交互 div，避免点击左侧标题或空白区聚焦输入框。
      const row = element("div", hasMeta ? "appearance-field instance-setting-number-row" : "appearance-field");
      const input = element("input");
      input.type = "number";
      input.step = "1";
      input.setAttribute("inputmode", "numeric");
      input.id = `settings-${name}-${option.id}`;
      input.setAttribute("aria-label", option.label);
      input.min = String(option.min);
      input.max = String(option.max);
      // 用户要求三端「上下文大小」与「自动压缩阈值」仅回显已配置的合法值，未配置时输入框保持留空并显示 placeholder。
      input.placeholder = option.defaultLabel || "使用原生默认";
      input.value = value == null ? "" : String(value);
      const owner = record,
        ownerId = selected;
      input.onchange = () => {
        // 数字控件失焦可能晚于切换实例或重新读取；旧控件不能借用新目标及新版本保存。
        if (record !== owner || selected !== ownerId || !input.isConnected) return;
        const raw = input.value.trim(),
          next = raw === "" ? null : Number(raw);
        if (input.validity?.badInput || (raw !== "" && (!Number.isSafeInteger(next) || next < option.min || next > option.max))) {
          input.value = value == null ? "" : String(value);
          input.setAttribute("aria-invalid", "true");
          const unitSuffix = unit ? (unit === "%" ? unit : ` ${unit}`) : "";
          message = `${option.label}需要填写 ${option.min}～${option.max}${unitSuffix} 的整数，或留空使用原生默认。`;
          sync();
          return;
        }
        if (next !== value) void save({ [option.id]: next });
      };
      input.oninput = () => input.removeAttribute("aria-invalid");
      input.onkeydown = event => {
        if (event.key === "Enter") {
          event.preventDefault();
          input.blur();
        }
      };
      // 与现有数字设置共用容器；带对应 CLI 数值预览或单位时在右侧并排展示，窄屏自动折行避免挤占说明列。
      const box = element("span", option.cliPreview || unit ? "appearance-number instance-setting-number-control" : "appearance-number");
      if (option.cliPreview) {
        const preview = element("span", "instance-setting-cli-value", option.cliPreview);
        preview.title = option.cliPreview;
        box.append(preview);
      }
      if (unit) {
        // 用户要求设置页全部定宽表单 Input 桌面端统一为 120px，并按 360px～760px 视口连续线性收缩（120px→90px）。
        const wide = option.max > 999;
        const unitField = createUnitInput({
          input,
          unit,
          width: 120,
          className: wide ? "instance-setting-unit-input is-wide" : "instance-setting-unit-input",
          unitClassName: "instance-setting-unit",
        });
        box.append(unitField.wrap);
      } else {
        applyTextInput(input, { width: 120 });
        box.append(input);
      }
      row.append(fieldCopy(option.label, option.description), box);
      controls.add(input);
      card.append(row);
    }
  }

  function renderCodexConnectionAndReasoning() {
    if (record.backend !== "codex") return;
    // 用户确认按方案 A：连接与模型推理（WebSocket、开放 Ultra 思考深度、思考摘要、默认服务档位）归入同一卡片，紧随缓存与压缩。
    const card = section(content, "连接与模型推理");
    const ws = record.websocket;
    if (ws) {
      // 用户要求彻底简化 WebSocket 设置：不再探测上游也不限制本地代理，自定义 provider 直接开关 supports_websockets。
      const wsDescription =
        ws.state === "official"
          ? "官方 OpenAI 接入由 Codex 原生自动管理 WebSocket。"
          : "直接修改 config.toml 的 supports_websockets，并同步目录 prefer_websockets。";
      const disabledTitle = ws.canToggle ? "" : ws.message || "当前接入方式不支持手动切换 WebSocket";
      addSwitch(card, "responsesWebsocketEnabled", "WebSocket", wsDescription, ws.enabled === true, !ws.canToggle, disabledTitle);
    }
    if (typeof record.settings.ultraReasoningEnabled === "boolean") {
      addSwitch(card, "ultraReasoningEnabled", "开放 Ultra 思考深度", "仅支持的模型可见。", record.settings.ultraReasoningEnabled);
    }
    const extraReasoning = (record.extraSettings || []).filter(option => option.group === "连接与模型推理");
    for (const option of extraReasoning) appendExtraOptionRow(card, option);
    content.append(element("p", "appearance-hint", "连接与推理原生项写入所选实例的 config.toml，新会话或重新加载后生效。"));
  }

  function renderSubagentsAndGeneral() {
    const backend = record.backend,
      values = record.settings;
    if (backend === "antigravity") {
      // 当 renderModelVisibility 已在 models 为空时展示过 capabilityError，此处不重复输出；其余情况仅展示一次。
      const modelErrorRendered = Array.isArray(record.settings.hiddenModelIds) && !(record.models || []).length;
      if (record.capabilityError && !modelErrorRendered)
        content.append(element("p", "appearance-hint error-text", `部分 Antigravity 实例能力核对失败：${record.capabilityError}`));
      return;
    }
    if (backend === "codex") {
      // 用户要求：将子智能体 V2 开关与子智能体并发上限收拢到独立卡片，与常规/记忆/高级选项职责清晰分离。
      const card = section(content, "子智能体");
      addSwitch(card, "multiAgent", "子智能体（V2 模式）", "控制 features.multi_agent_v2.enabled。", values.multiAgent);
      const subagentExtras = (record.extraSettings || []).filter(option => option.group === "子智能体与常规设置");
      for (const option of subagentExtras) appendExtraOptionRow(card, option);
      content.append(element("p", "appearance-hint", "仅修改所选实例的 config.toml，新会话或重新加载后生效。"));
      return;
    }
    const card = section(content, "Claude 常规设置", "claude");
    addSwitch(card, "awaySummaryEnabled", "离开期间回顾", "关闭后保留已有回顾。", values.awaySummaryEnabled);
    addSelect(
      card,
      "promptSuggestionEnabled",
      "输入建议",
      "",
      booleanOptions,
      boolValue(values.promptSuggestionEnabled),
      apiValue,
      record.capabilities?.promptSuggestions !== true,
    );
    content.append(element("p", "appearance-hint", "回顾和输入建议保存在所选实例的原生配置，新会话生效。"));
    if (record.capabilities?.promptSuggestions !== true) {
      content.append(element("p", "appearance-hint", "该实例的 Claude CLI 尚未确认支持输入建议，对应控件暂不可用。"));
    }
  }

  function renderCodexMemory() {
    if (record.backend !== "codex") return;
    // 用户要求记忆设置严格对齐 Codex App：启用记忆功能（已按要求定名）、允许从使用工具的聊天中生成记忆、删除 Codex 记忆。
    const values = record.settings;
    const card = section(content, "记忆");
    addSwitch(card, "memories", "启用记忆功能", "根据本地聊天创建记忆，并用于后续对话的个性化体验。", values.memories);
    const memoriesEnabled = values.memories === true;
    const allowTools = Object.hasOwn(values, "memoriesAllowTools") ? values.memoriesAllowTools : true;
    addSwitch(
      card,
      "memoriesAllowTools",
      "允许从使用工具的聊天中生成记忆",
      "从使用过 MCP 工具或网页搜索的聊天生成记忆。",
      memoriesEnabled ? allowTools : false,
      !memoriesEnabled,
      "请先开启上方“启用记忆功能”",
    );
    const deleteRow = element("div", "appearance-field");
    const deleteButton = createButton({
      label: "删除",
      accessibleLabel: "删除本机上的全部 Codex 记忆",
      variant: "danger-soft",
      size: "sm",
      className: "danger-button instance-danger-btn",
      onClick: () => {
        void resetCodexMemories();
      },
    });
    deleteButton.id = `settings-${name}-resetMemories`;
    deleteButton.settingsUnsupported = selected !== "codex:local";
    controls.add(deleteButton);
    deleteRow.append(fieldCopy("删除 Codex 记忆", "删除本机上的全部 Codex 记忆。"), deleteButton);
    card.append(deleteRow);
    content.append(
      element("p", "appearance-hint", "开关写入所选实例的 config.toml；删除通过独立 Codex CLI app-server memory/reset 清空本地记忆。"),
    );
  }

  function renderAdvancedOptions() {
    const backend = record.backend,
      values = record.settings;
    const advancedExtras = (record.extraSettings || []).filter(option => option.group === "高级选项");
    if (backend === "antigravity") {
      // 用户要求（2026-12-07）：Antigravity 实例高级选项开放“持久侧边会话”开关（与 Codex 语义一致，默认关闭）。
      const sideUnsupported = record.capabilities?.sideThreads === false;
      if (typeof values.persistentSideThreads !== "boolean" && !sideUnsupported && !advancedExtras.length) return;
      const card = section(content, "高级选项");
      if (typeof values.persistentSideThreads === "boolean" || sideUnsupported) {
        addSwitch(
          card,
          "persistentSideThreads",
          "持久侧边会话",
          sideUnsupported
            ? "当前 Antigravity CLI 版本不支持侧边会话，升级 agy CLI 后可开启。"
            : "仅影响新建侧边，关闭标签或重启后保留历史。",
          values.persistentSideThreads === true,
          typeof values.persistentSideThreads !== "boolean" || sideUnsupported,
        );
      }
      for (const option of advancedExtras) appendExtraOptionRow(card, option, { booleanAsSwitch: true });
      return;
    }
    if (backend === "codex") {
      // 用户要求：将任务清单（Todo）、目标模式、持久侧边会话、压缩本地聊天历史统一归入高级选项，废弃 Chronicle 与实验性上下文管理。
      const card = section(content, "高级选项");
      addSwitch(card, "todo", "任务清单（Todo）", "", values.todo);
      addSwitch(card, "goals", "目标模式", "", values.goals);
      addSwitch(
        card,
        "persistentSideThreads",
        "持久侧边会话",
        "仅影响新建侧边，关闭标签或重启后保留历史。",
        values.persistentSideThreads === true,
        typeof values.persistentSideThreads !== "boolean",
      );
      for (const option of advancedExtras) appendExtraOptionRow(card, option, { booleanAsSwitch: true });
      content.append(element("p", "appearance-hint", "原生配置项仅修改所选实例的 config.toml，新会话或重新加载后生效。"));
      if (record.capabilityError) content.append(element("p", "appearance-hint", `部分原生设置能力核对失败：${record.capabilityError}`));
      return;
    }
    if (record.capabilityError) content.append(element("p", "appearance-hint", `部分原生设置能力核对失败：${record.capabilityError}`));
    if (!advancedExtras.length) return;
    const card = section(content, "高级选项");
    for (const option of advancedExtras) appendExtraOptionRow(card, option);
  }

  function currentHiddenModelIds() {
    return pendingHidden ?? (Array.isArray(record?.settings?.hiddenModelIds) ? record.settings.hiddenModelIds : []);
  }
  function syncModelVisibilityTrigger() {
    const owner = record,
      ownerId = selected,
      ownerIdentity = recordIdentity;
    if (!owner || !Array.isArray(owner.settings?.hiddenModelIds)) {
      visibilityTrigger.menuOptions = [];
      return;
    }
    const hidden = currentHiddenModelIds(),
      hiddenSet = new Set(hidden),
      models = owner.models || [];
    const hiddenInCatalog = models.filter(model => hiddenSet.has(model.model)).length;
    const visibleCount = models.length - hiddenInCatalog;
    const summary = !models.length
      ? hidden.length
        ? `已隐藏 ${hidden.length} 个模型`
        : "暂无可选模型"
      : !hiddenInCatalog
        ? `全部显示（${models.length}）`
        : visibleCount === 0
          ? `已全部隐藏（0/${models.length}）`
          : `已显示 ${visibleCount}/${models.length} 个模型`;
    visibilityTrigger.setAttribute("aria-description", `当前状态：${summary}`);
    visibilityTrigger.title = `显示模型：${summary}`;
    visibilityTrigger.replaceChildren(element("span", "select-label", summary), icon("chevron"));
    visibilityTrigger.popupEmptyText = owner.capabilityError
      ? `未能返回模型列表（${owner.capabilityError}）`
      : "尚未取得当前实例的完整模型目录";
    // 无目录且无已隐藏项时禁用触发器并在下方说明原因；存在历史隐藏项时仍允许打开菜单执行“全部显示”。
    visibilityTrigger.settingsUnsupported = !models.length && !hidden.length;
    const applyHidden = next => {
      if (selected !== ownerId || recordIdentity !== ownerIdentity || !visibilityTrigger.isConnected) return;
      if (savingHidden) {
        if (!identityWritable()) {
          sync();
          return;
        }
        pendingHidden = next;
        queuedHidden = next;
        syncModelVisibilityTrigger();
        if (activePopup?.trigger === visibilityTrigger) renderPopup();
        return;
      }
      if (!writable()) return;
      pendingHidden = next;
      queuedHidden = null;
      savingHidden = true;
      syncModelVisibilityTrigger();
      if (activePopup?.trigger === visibilityTrigger) renderPopup();
      void save({ hiddenModelIds: next });
    };
    // 完整原生目录仍保留在多选菜单中，隐藏名单只按当前实例保存，不能变成全局模型白名单或修改原生配置文件。
    visibilityTrigger.menuOptions = [
      ...models.map(model => {
        const label = model.displayName || model.model;
        return {
          value: model.model,
          label,
          description: label === model.model ? "" : model.model,
          searchText: model.model,
          checkable: true,
          selected: !hiddenSet.has(model.model),
          keepOpen: true,
          action: () => {
            const next = new Set(currentHiddenModelIds());
            if (next.has(model.model)) next.delete(model.model);
            else next.add(model.model);
            applyHidden([...next]);
          },
        };
      }),
      {
        value: "__show_all__",
        label: "全部显示",
        footer: true,
        separatorBefore: true,
        keepOpen: true,
        disabled: !hidden.length,
        action: () => {
          if (currentHiddenModelIds().length) applyHidden([]);
        },
      },
    ];
  }
  function buildInstanceSelectOptions(extraUnavailableId = "") {
    const list = availableSessionInstances();
    const runtimeById = new Map();
    if (name === "general") {
      for (const inst of list) {
        const rt = inst.id === selected && record?.runtime ? record.runtime : cachedInstanceSettings(inst.id, "general")?.value?.runtime;
        if (rt) runtimeById.set(inst.id, rt);
      }
    }
    // 用户要求（2026-12-07）：「设置 → 会话实例」下拉列表不显示版本号、新版本提示或“选中后查看版本”，
    // 版本与升级信息统一由页面内的「版本与升级」卡片展示；下拉项仅在实例异常或未安装时附带状态说明。
    const choices = list.map(instance => {
      const rt = runtimeById.get(instance.id);
      const uninstalled = instance.installed === false || rt?.installed === false;
      const description = instance.error ? "暂不可用" : uninstalled ? "未安装" : "";
      return {
        value: instance.id,
        label: instance.label,
        icon: instance.backend,
        ...(description ? { description } : {}),
        // 用户要求（2026-12-06）：会话实例常规页始终允许选中本机未安装的 Codex / Claude / Antigravity 以触发一键安装；
        // 扩展页（Skills / MCP / 钩子）仅允许选择已安装实例。
        disabled: !!instance.error || (name !== "general" && uninstalled),
      };
    });
    if (extraUnavailableId && !choices.some(option => option.value === extraUnavailableId)) {
      const previous = instances.selectOptions.find(option => option.value === extraUnavailableId);
      choices.push({
        value: extraUnavailableId,
        label: previous?.label || extraUnavailableId,
        icon: previous?.icon || extraUnavailableId.split(":")[0],
        description: "暂不可用",
        disabled: true,
      });
    }
    return choices;
  }

  function openUpgradeLogDialog(title, errorMessage, output, returnFocusEl) {
    upgradeLogDialog?.close?.();
    const modal = createModalDialog({
      id: "instance-upgrade-log-dialog",
      title: title || "升级失败详情",
      subtitle: errorMessage || "",
      className: "instance-upgrade-log-dialog",
      closeOnBackdrop: true,
      returnFocus: () => (returnFocusEl?.isConnected && !returnFocusEl.disabled ? returnFocusEl : null),
      onClose: () => {
        if (upgradeLogDialog === modal) upgradeLogDialog = null;
      },
    });
    const pre = element("pre", "instance-upgrade-log-pre", output || errorMessage || "无详细输出");
    modal.body.append(pre);
    const copyBtn = createButton({
      label: "复制日志",
      accessibleLabel: "复制升级输出日志",
      variant: "secondary",
      onClick: async () => {
        const copied = await copyText(output || errorMessage || "", { silent: true });
        if (copied) notice("已复制升级日志");
      },
    });
    const closeBtn = createButton({
      label: "关闭",
      accessibleLabel: "关闭升级失败详情弹窗",
      variant: "primary",
      onClick: () => modal.close(),
    });
    modal.foot?.append(copyBtn, closeBtn);
    upgradeLogDialog = modal;
    modal.open({ initialFocus: closeBtn });
  }

  async function runVersionCheck() {
    const id = selected,
      before = record,
      identity = instanceSettingsIdentity(id, name);
    const currentOp = getRuntimeOp(id);
    if (!writable() || !before?.runtime || ["checking", "upgrading", "installing"].includes(currentOp.phase)) return;
    // 撤销页面读取代次并中止缓存层在途后台读取，防止旧读取失败把 entry.blocked 置 true 锁死新显露的操作/重试按钮。
    retireRead();
    abortInstanceSettingsRead(id, name);
    setRuntimeOp(id, { phase: "checking", message: "", output: "", failedAction: "" });
    message = "";
    render();
    try {
      const result = await api("/api/settings/instance", {
        instanceId: id,
        section: "general",
        operation: "checkUpdate",
      });
      if (scope !== privateInputScope(session)) return;
      if (identity !== instanceSettingsIdentity(id, name)) {
        setRuntimeOp(id, { phase: "idle" });
        if (alive() && selected === id) render();
        return;
      }
      const checked = storeInstanceSettings(id, name, checkedResult(result, id));
      if (selected === id) {
        record = checked;
        needsRead = false;
        message = "";
      }
      const rt = checked.runtime;
      if (rt?.hasUpdate && rt.latestVersion) {
        setRuntimeOp(id, { phase: "idle" });
        if (alive() && selected === id) notice(`发现新版本 ${formatVersionText(rt.latestVersion)}`);
      } else {
        const latestText = rt?.version ? `已是最新版本 ${formatVersionText(rt.version)}` : "已是最新版本";
        // 已是最新时回退到 idle，由 runtime.lastCheckedAtMs 动态计算相对检查时间，避免“刚刚已检查”永久冻结并遮蔽后续状态。
        setRuntimeOp(id, { phase: "idle" });
        if (alive() && selected === id) notice(latestText);
      }
      if (selected === id && cachedInstanceSettings(id, name)?.fresh) externalRefresh = false;
    } catch (error) {
      const reason = error?.message || "检查新版本失败，请稍后重试。";
      setRuntimeOp(id, { phase: "error", message: reason, output: "", failedAction: "check" });
      if (alive() && selected === id) notice(reason, true);
    } finally {
      if (alive()) {
        if (name === "general") setSelectOptions(instances, buildInstanceSelectOptions(), selected);
        if (selected === id) {
          render();
          if (externalRefresh) {
            externalRefresh = false;
            void read();
          }
        }
      }
    }
  }

  async function runManualUpgrade() {
    const id = selected,
      before = record,
      identity = instanceSettingsIdentity(id, name);
    const currentOp = getRuntimeOp(id);
    if (!writable() || !before?.runtime || ["checking", "upgrading", "installing"].includes(currentOp.phase)) return;
    retireRead();
    abortInstanceSettingsRead(id, name);
    setRuntimeOp(id, { phase: "upgrading", message: "", output: "", failedAction: "" });
    message = "";
    render();
    try {
      const result = await api("/api/settings/instance", {
        instanceId: id,
        section: "general",
        operation: "upgrade",
      });
      if (scope !== privateInputScope(session)) return;
      if (identity !== instanceSettingsIdentity(id, name)) {
        setRuntimeOp(id, { phase: "idle" });
        if (alive() && selected === id) render();
        return;
      }
      const checked = storeInstanceSettings(id, name, checkedResult(result, id));
      if (selected === id) {
        record = checked;
        needsRead = false;
        message = "";
      }
      const upgrade = result.upgradeResult;
      if (upgrade && upgrade.ok === false) {
        const failMsg = upgrade.message || "升级失败，请查看详情后重试。";
        setRuntimeOp(id, {
          phase: "error",
          message: failMsg,
          output: typeof upgrade.output === "string" ? upgrade.output : "",
          failedAction: "upgrade",
        });
        if (alive() && selected === id) notice(failMsg, true);
      } else {
        const okMsg =
          upgrade?.message || (checked.runtime?.version ? `当前版本 ${formatVersionText(checked.runtime.version)}。` : "升级已完成。");
        setRuntimeOp(id, { phase: "success", message: okMsg, output: "", failedAction: "" });
        if (alive() && selected === id) notice(okMsg);
        if (upgrade?.upgraded) {
          // 架构收敛（软失效）：CLI 升级完成后保留当前目录过渡展示并标记待核对，随后后台静默强刷，
          // 不清空当前模型列表，避免用户升级后切回新会话看到“正在读取模型…”。
          void invalidateModelCatalog(scope, { mode: "soft", instanceId: id, notifySidePanes: true }).catch(() => {});
          if (id === activeInstanceId()) {
            // 透传 includeAvailable:true，确保 Claude 历史会话的后台强刷真正触发原生重探而非命中后端旧缓存。
            if (scope === privateInputScope(session)) void loadModels(true, { background: true, includeAvailable: true }).catch(() => {});
            updateComposer();
          }
        }
      }
      if (selected === id && cachedInstanceSettings(id, name)?.fresh) externalRefresh = false;
    } catch (error) {
      const reason = error?.message || "升级失败，请稍后重试。";
      setRuntimeOp(id, { phase: "error", message: reason, output: "", failedAction: "upgrade" });
      if (alive() && selected === id) notice(reason, true);
    } finally {
      if (alive()) {
        if (name === "general") setSelectOptions(instances, buildInstanceSelectOptions(), selected);
        if (selected === id) {
          render();
          if (externalRefresh) {
            externalRefresh = false;
            void read();
          }
        }
      }
    }
  }

  async function runLocalInstall() {
    const id = selected,
      before = record;
    const currentOp = getRuntimeOp(id);
    if (!writable() || !before?.runtime || ["checking", "upgrading", "installing"].includes(currentOp.phase)) return;
    retireRead();
    abortInstanceSettingsRead(id, name);
    setRuntimeOp(id, { phase: "installing", message: "", output: "", failedAction: "" });
    message = "";
    render();
    try {
      const result = await api("/api/settings/instance", {
        instanceId: id,
        section: "general",
        operation: "install",
      });
      if (scope !== privateInputScope(session)) return;
      const install = result.installResult;
      const becameInstalled = install?.installed === true || result.runtime?.installed === true;
      if (becameInstalled) {
        const validated = checkedResult(result, id);
        const { synced: envSynced, record: checked } = await syncInstanceCatalogAndStore(id, name, validated, { expectedInstalled: true });
        if (scope !== privateInputScope(session)) return;
        if (selected === id) {
          record = checked;
          if (envSynced) {
            recordIdentity = instanceSettingsIdentity(id, name);
            needsRead = false;
            message = "";
            if (cachedInstanceSettings(id, name)?.fresh) externalRefresh = false;
          } else {
            needsRead = true;
            message = "安装已完成，但实例目录同步失败，请点击「重新读取」重试。";
          }
        }
        if (install && install.ok === false) {
          const failMsg = install.message || "安装脚本退出异常，但已检测到可执行文件，请查看详情确认。";
          setRuntimeOp(id, {
            phase: "error",
            message: failMsg,
            output: typeof install.output === "string" ? install.output : "",
            failedAction: "install",
          });
          if (alive() && selected === id) notice(failMsg, true);
        } else {
          const okMsg =
            install?.message || (checked.runtime?.version ? `已安装 ${formatVersionText(checked.runtime.version)}。` : "安装已完成。");
          setRuntimeOp(id, { phase: "success", message: okMsg, output: "", failedAction: "" });
          if (alive() && selected === id) notice(okMsg);
        }
      } else if (install && install.ok === false) {
        const failMsg = install.message || "安装失败，请查看详情后重试。";
        setRuntimeOp(id, {
          phase: "error",
          message: failMsg,
          output: typeof install.output === "string" ? install.output : "",
          failedAction: "install",
        });
        if (alive() && selected === id) notice(failMsg, true);
      } else {
        const checked = storeInstanceSettings(id, name, checkedResult(result, id));
        if (selected === id) {
          record = checked;
          needsRead = false;
          message = "";
          if (cachedInstanceSettings(id, name)?.fresh) externalRefresh = false;
        }
        setRuntimeOp(id, { phase: "idle" });
      }
    } catch (error) {
      const reason = error?.message || "安装失败，请稍后重试。";
      setRuntimeOp(id, { phase: "error", message: reason, output: "", failedAction: "install" });
      if (alive() && selected === id) notice(reason, true);
    } finally {
      if (alive()) {
        if (name === "general") setSelectOptions(instances, buildInstanceSelectOptions(), selected);
        if (selected === id) {
          render();
          if (externalRefresh) {
            externalRefresh = false;
            void read();
          }
        }
      }
    }
  }

  function renderRuntimeSection() {
    // 用户要求（2026-12-06）：在「设置 → 会话实例」顶部实例栏下方展示「版本与升级」卡片，包含：
    // 1) 当前版本：版本号（未安装显示“未安装”）+ 单个合并后的 28px 紧凑操作标签（安装/检查更新/升级/检查并升级）或 20px 静态只读状态徽章；
    // 2) 程序路径：桌面端双段保尾截断（完整可选中复制）+ 32×32 复制按钮；
    // 3) 禁用自动升级：已安装时展示，按三端实际配置/调度分别持久化与说明，不影响手动升级。
    const runtime = record?.runtime;
    if (!runtime) return;
    const op = getRuntimeOp(selected);
    const isReadOnly = Boolean(record.readOnly || session?.readOnly);
    const isUninstalled = runtime.installed === false || runtime.updateStrategy === "installable";
    const isChecking = op.phase === "checking";
    const isInstalling = op.phase === "installing" || (isUninstalled && runtime.updating === true);
    const isUpgrading = op.phase === "upgrading" || (!isUninstalled && !isInstalling && runtime.updating === true);
    const isBusy = isChecking || isUpgrading || isInstalling;
    const isInstallable = isUninstalled && runtime.updateStrategy === "installable";
    const isExternal = !isUninstalled && runtime.updateStrategy === "external";
    const isMissing = !isUninstalled && (!runtime.path || runtime.updateStrategy === "unsupported");
    const isBlocked = !isUninstalled && !isExternal && !isMissing && Boolean(runtime.blockedReason);
    const hasUpdate =
      !isUninstalled &&
      !isExternal &&
      !isMissing &&
      !isBlocked &&
      !isReadOnly &&
      runtime.hasUpdate === true &&
      Boolean(runtime.latestVersion);
    const hasMatchingRetryError =
      op.phase === "error" &&
      (isUninstalled ? op.failedAction === "install" : op.failedAction === "check" || op.failedAction === "upgrade");

    const card = section(content, "版本与升级");
    card.classList.add("instance-runtime-card");
    if (isBusy) card.classList.add("is-busy");
    const scanBar = element("div", "ui-revalidating-bar");
    scanBar.setAttribute("aria-hidden", "true");
    card.append(scanBar);

    const versionRow = element("div", "appearance-field instance-version-row");
    const versionCopy = element("span", "appearance-field-copy");
    versionCopy.append(element("span", "", "当前版本"));
    const sub = element("small", "");
    if (isChecking) {
      sub.classList.add("is-info");
      sub.textContent = "正在查询新版本…";
    } else if (isInstalling) {
      sub.classList.add("is-info");
      sub.textContent =
        record.backend === "claude"
          ? "正在经 Anthropic 官方脚本下载并安装 Claude CLI…"
          : record.backend === "antigravity"
            ? "正在经 Google 官方脚本下载并安装 Antigravity CLI…"
            : "正在经 OpenAI 官方脚本下载并安装 Codex CLI…";
    } else if (isUpgrading) {
      sub.classList.add("is-info");
      sub.textContent =
        record.backend === "claude"
          ? "正在运行官方 claude update 检查并升级…"
          : record.backend === "antigravity"
            ? "正在运行官方 agy update 检查并升级…"
            : "正在升级，完成后新会话将使用新版本…";
    } else if (op.phase === "error") {
      sub.classList.add("is-error");
      sub.append(document.createTextNode(op.message || "操作失败，请稍后重试。"));
      if (op.output) {
        const failTitle = op.failedAction === "install" ? "安装失败" : "升级失败";
        const detailBtn = button("查看详情", `查看${failTitle}详细输出`, null, "text-button instance-version-inline-link");
        detailBtn.onclick = () =>
          openUpgradeLogDialog(
            `${currentInstance()?.label || "实例"} ${failTitle}`,
            op.message || `${failTitle}，请查看下方命令输出`,
            op.output,
            detailBtn,
          );
        sub.append(detailBtn);
      }
    } else if (isUninstalled) {
      if (isReadOnly) {
        sub.textContent = record.readOnlyReason || "当前为只读访问，无法执行安装。";
      } else {
        sub.textContent = runtime.installDescription || "本机尚未安装此 CLI，点击右侧一键安装。";
      }
    } else if (isExternal) {
      sub.textContent = runtime.externalReason || "当前路径由外部托管，请通过原安装方式更新。";
    } else if (isMissing) {
      sub.classList.add("is-warning");
      sub.textContent = runtime.versionError || "未检测到可用的 CLI 可执行文件，请先安装对应 CLI。";
    } else if (isBlocked) {
      sub.classList.add("is-warning");
      sub.textContent = runtime.blockedReason;
    } else if (isReadOnly) {
      sub.textContent = record.readOnlyReason || "当前为只读访问，仅支持查看版本信息。";
    } else if (hasUpdate) {
      sub.classList.add("is-success");
      sub.textContent = `发现新版本 ${formatVersionText(runtime.latestVersion)}，点击右侧标签开始升级。`;
    } else if (runtime.versionError) {
      sub.classList.add("is-warning");
      sub.textContent = runtime.versionError;
    } else if (op.phase === "success" && op.message) {
      sub.classList.add("is-success");
      sub.textContent = op.message;
    } else if (runtime.updateStrategy === "two-step") {
      const rel = formatRelativeCheckTime(runtime.lastCheckedAtMs);
      sub.textContent = rel ? `已是最新版本 · ${rel}` : "点击右侧检查新版本并手动升级。";
    } else {
      sub.textContent = "点击右侧经官方 CLI 直接检查并升级。";
    }
    versionCopy.append(sub);

    const versionControl = element("span", "instance-version-control");
    const versionNum = element(
      "span",
      !isUninstalled && runtime.version ? "instance-version-number" : "instance-version-number is-unknown",
      isUninstalled ? "未安装" : formatVersionText(runtime.version),
    );
    versionControl.append(versionNum);

    if (isChecking || isUpgrading || isInstalling) {
      const busyText = isChecking ? "检查中…" : isInstalling ? "安装中…" : "升级中…";
      const busyTag = button(
        "",
        isChecking ? "正在检查更新" : isInstalling ? "正在安装" : "正在升级",
        null,
        "instance-version-tag instance-version-tag--busy",
      );
      busyTag.id = `settings-${name}-version-action`;
      busyTag.disabled = true;
      busyTag.setAttribute("aria-busy", "true");
      const spinner = element("span", "instance-version-tag-spinner");
      spinner.setAttribute("aria-hidden", "true");
      spinner.append(icon("sessionActive"));
      busyTag.append(spinner, document.createTextNode(busyText));
      versionControl.append(busyTag);
    } else if (isUninstalled) {
      if (isReadOnly) {
        versionControl.append(createBadge({ label: "只读", size: "sm", variant: "neutral" }));
      } else if (isInstallable && hasMatchingRetryError) {
        const retryInstall = button(
          "",
          "重试安装",
          () => {
            void runLocalInstall();
          },
          "instance-version-tag instance-version-tag--retry",
        );
        retryInstall.id = `settings-${name}-version-action`;
        retryInstall.replaceChildren(icon("retry"), document.createTextNode("重试安装"));
        controls.add(retryInstall);
        versionControl.append(retryInstall);
      } else if (isInstallable) {
        const installTag = button(
          "",
          `安装 ${currentInstance()?.label || "CLI"}`,
          () => {
            void runLocalInstall();
          },
          "instance-version-tag instance-version-tag--upgrade",
        );
        installTag.id = `settings-${name}-version-action`;
        installTag.replaceChildren(icon("download"), document.createTextNode("安装"));
        controls.add(installTag);
        versionControl.append(installTag);
      } else {
        versionControl.append(createBadge({ label: "未安装", size: "sm", variant: "warning" }));
      }
    } else if (isExternal) {
      versionControl.append(createBadge({ label: "外部托管", size: "sm", variant: "neutral" }));
    } else if (isMissing) {
      versionControl.append(createBadge({ label: "未就绪", size: "sm", variant: "warning" }));
    } else if (isBlocked) {
      versionControl.append(createBadge({ label: "会话占用", size: "sm", variant: "warning" }));
    } else if (isReadOnly) {
      versionControl.append(createBadge({ label: "只读", size: "sm", variant: "neutral" }));
    } else if (hasMatchingRetryError) {
      const isCheckRetry = op.failedAction === "check";
      const retryLabel = isCheckRetry ? "重试检查" : "重试升级";
      const retryTag = button(
        "",
        retryLabel,
        () => {
          if (isCheckRetry) void runVersionCheck();
          else void runManualUpgrade();
        },
        "instance-version-tag instance-version-tag--retry",
      );
      retryTag.id = `settings-${name}-version-action`;
      retryTag.replaceChildren(icon("retry"), document.createTextNode(retryLabel));
      controls.add(retryTag);
      versionControl.append(retryTag);
    } else if (hasUpdate) {
      const targetVer = formatVersionText(runtime.latestVersion);
      const upgradeTag = button(
        "",
        `升级至 ${targetVer}`,
        () => {
          void runManualUpgrade();
        },
        "instance-version-tag instance-version-tag--upgrade",
      );
      upgradeTag.id = `settings-${name}-version-action`;
      upgradeTag.replaceChildren(icon("arrowUp"), document.createTextNode(`升级 ${targetVer}`));
      controls.add(upgradeTag);
      versionControl.append(upgradeTag);
    } else if (runtime.updateStrategy === "two-step") {
      const checkTag = button(
        "检查更新",
        "检查当前实例的新版本",
        () => {
          void runVersionCheck();
        },
        "instance-version-tag instance-version-tag--neutral",
      );
      checkTag.id = `settings-${name}-version-action`;
      controls.add(checkTag);
      versionControl.append(checkTag);
    } else {
      const oneStepTag = button(
        "检查并升级",
        "经官方 CLI 检查并升级当前实例",
        () => {
          void runManualUpgrade();
        },
        "instance-version-tag instance-version-tag--neutral",
      );
      oneStepTag.id = `settings-${name}-version-action`;
      controls.add(oneStepTag);
      versionControl.append(oneStepTag);
    }
    versionRow.append(versionCopy, versionControl);
    card.append(versionRow);

    const pathRow = element("div", "appearance-field instance-path-row");
    pathRow.append(fieldCopy("程序路径", runtime.installSource || ""));
    const pathControl = element("span", "instance-path-control");
    if (runtime.path) {
      const { prefix, tail } = splitExecutablePath(runtime.path);
      const pathValue = element("span", "instance-path-value");
      pathValue.title = runtime.path;
      if (prefix) pathValue.append(element("span", "instance-path-prefix", prefix));
      pathValue.append(element("span", "instance-path-tail", tail));
      let copyResetTimer = null;
      const copyBtn = button(
        "",
        "复制程序路径",
        async () => {
          const copied = await copyText(runtime.path, { silent: true });
          if (!copied || !copyBtn.isConnected) return;
          notice("已复制程序路径");
          copyBtn.classList?.add?.("is-copied");
          copyBtn.replaceChildren(icon("check"));
          if (copyResetTimer != null) clearTimeout(copyResetTimer);
          copyResetTimer = setTimeout(() => {
            copyResetTimer = null;
            if (!copyBtn.isConnected) return;
            copyBtn.classList?.remove?.("is-copied");
            copyBtn.replaceChildren(icon("copy"));
          }, 1500);
        },
        "icon-button instance-path-copy",
      );
      copyBtn.id = `settings-${name}-copy-path`;
      copyBtn.append(icon("copy"));
      pathControl.append(pathValue, copyBtn);
    } else {
      pathControl.append(element("span", "instance-path-value is-missing", "未检测到可执行文件"));
    }
    pathRow.append(pathControl);
    card.append(pathRow);

    if (!isUninstalled && typeof record.settings.disableAutoUpdate === "boolean") {
      addSwitch(
        card,
        "disableAutoUpdate",
        "禁用自动升级",
        runtime.autoUpdateDescription || "开启后停止自动升级，仅保留手动升级。",
        record.settings.disableAutoUpdate,
      );
    }
  }

  function renderModelVisibility() {
    // 用户要求所有会话实例统一提供「显示模型」且使用多选菜单，避免长列表占满页面；
    // 手机端（<=760px）与数值/手动压缩模型行一致改为纵向排列，防止 240px 触发器将左侧文案挤成单字竖排。
    if (!Array.isArray(record.settings.hiddenModelIds)) return;
    const models = record.models || [];
    const card = section(content, "显示模型");
    syncModelVisibilityTrigger();
    const row = element("div", "appearance-field instance-model-visibility-row");
    row.append(fieldCopy("可选模型", "仅隐藏选择列表，已有会话保留当前模型。"), visibilityTrigger);
    controls.add(visibilityTrigger);
    card.append(row);
    if (!models.length)
      content.append(
        element(
          "p",
          "appearance-hint",
          record.capabilityError
            ? `当前实例未能返回模型列表（${record.capabilityError}），请确认登录状态后点击重新读取。`
            : "尚未取得当前实例的完整模型目录；可以先在菜单中恢复全部显示，再重新读取。",
        ),
      );
  }
  function renderInventory() {
    const inventory = record.inventory || {};
    // Antigravity 的 hooks.json 按具名钩子单独声明 enabled，无全局总开关。
    if (name === "hooks" && record.backend !== "antigravity") {
      const card = section(content, "钩子设置");
      addSwitch(card, "enabled", "开启钩子", "按所选实例的原生钩子配置执行。", inventory.enabled);
    }
    if (inventory.message) content.append(element("p", "appearance-hint", inventory.message));
    const rows = Array.isArray(inventory.data) ? inventory.data : [];
    if (name === "skills" || name === "mcp") {
      // 用户要求参考 Codex App：Skills 和 MCP 列表提供本地搜索，按已读取的目录字段筛选，
      // 不改变后端目录、实例配置或开关状态；搜索框统一 240px（复用 ui/input.js createSearchInput），清空后保留焦点。
      const label = name === "mcp" ? "MCP 服务" : "Skill";
      let renderRows = () => {};
      const searchField = createSearchInput({
        width: 240,
        value: inventoryQuery,
        placeholder: `搜索${label}`,
        ariaLabel: `搜索${label}`,
        clearLabel: `清除${label}搜索`,
        className: "instance-settings-search-control",
        inputClassName: "instance-settings-search",
        clearClassName: "instance-settings-search-clear",
        onInput: value => {
          inventoryQuery = value;
          renderRows();
        },
        onClear: () => {
          inventoryQuery = "";
          renderRows();
        },
      });
      content.append(searchField.wrap);
      // 用户要求 Skills 与 MCP 搜索框上下间距统一；两页共用无重复分组标题的列表布局。
      const card = section(content, ["skills", "mcp"].includes(name) ? "" : `所选实例的 ${sections[name]}`);
      const list = element("div", "instance-settings-inventory-list");
      card.append(list);
      renderRows = () => {
        for (const control of inventoryControls) controls.delete(control);
        inventoryControls.clear();
        list.replaceChildren();
        const query = inventoryQuery.trim().toLocaleLowerCase();
        const filtered = rows.filter(
          value =>
            !query ||
            [value.name, value.id, value.path, value.transport, value.description]
              .filter(Boolean)
              .join(" ")
              .toLocaleLowerCase()
              .includes(query),
        );
        if (!filtered.length) {
          const emptyKind = rows.length ? "no-results" : inventory.error ? "error" : "empty";
          const emptyTitle = rows.length ? "没有匹配的结果" : inventory.error ? `无法读取${sections[name]}` : `暂无${sections[name]}`;
          const emptyDesc = rows.length ? "尝试更换关键词或清除搜索后再试。" : inventory.error || `所选实例尚未返回${sections[name]}。`;
          list.append(
            createStateBlock({
              kind: emptyKind,
              density: "compact",
              title: emptyTitle,
              description: emptyDesc,
              className: "instance-settings-inventory-empty",
            }).root,
          );
          return;
        }
        appendInventoryRows(list, filtered);
      };
      renderRows();
      return;
    }
    if (!rows.length) {
      content.append(
        createStateBlock({
          kind: inventory.error ? "error" : "empty",
          density: "compact",
          title: inventory.error ? `无法读取${sections[name]}` : `暂无${sections[name]}`,
          description: inventory.error || `所选实例尚未返回${sections[name]}。`,
          className: "instance-settings-inventory-empty",
        }).root,
      );
      return;
    }
    const card = section(content, ["skills", "mcp"].includes(name) ? "" : `所选实例的 ${sections[name]}`);
    appendInventoryRows(card, rows);
  }
  function appendInventoryRows(card, rows) {
    for (const value of rows) {
      const row = element("div", "appearance-field");
      const codexMcp = name === "mcp" && record.backend === "codex";
      const inherited = value.enabled == null && (value.canToggle === true || Object.hasOwn(value, "enabled"));
      // 用户要求 Codex MCP 保留原生默认值语义；默认值只决定开关初始位置，不额外展示“已开启/已关闭”文字。
      const enabled = codexMcp && inherited ? value.defaultEnabled : value.enabled;
      // 用户要求 MCP 列表右侧只保留开关，不重复显示“已开启/已关闭”状态文案。
      const description = value.description || value.transport || "";
      row.append(fieldCopy(value.name || value.id || value.path, description));
      if (value.canToggle === true) {
        const control = switchControl(value.name || value.id, enabled);
        const owner = record,
          ownerId = selected;
        control.onchange = () => {
          if (record === owner && selected === ownerId && control.isConnected) {
            const actionKey = name === "skills" ? "skill" : name === "hooks" ? "hook" : "server";
            void save({ [actionKey]: { id: value.id, enabled: control.checked } });
          }
        };
        controls.add(control);
        inventoryControls.add(control);
        row.append(control);
      } else if (value.readOnlyReason) {
        row.append(element("span", "muted instance-setting-readonly-value", value.readOnlyReason));
      } else if (typeof value.enabled === "boolean" && name !== "mcp") {
        row.append(element("span", "muted instance-setting-readonly-value", value.enabled ? "已开启" : "已关闭"));
      } else if (inherited) {
        row.append(element("span", "muted instance-setting-readonly-value", "使用原生默认"));
      }
      card.append(row);
    }
  }
  function addPromptSetting(card, option, value) {
    const row = element("div", "appearance-field");
    const owner = record,
      ownerId = selected;
    const control = createButton({
      label: "设置",
      accessibleLabel: `设置${option.label}`,
      variant: "secondary",
      onClick: () => {
        if (control.disabled || !control.isConnected || record !== owner || selected !== ownerId || promptEditor) return;
        const identity = recordIdentity;
        const expected = { revision: record.revision, preferenceRevision: record.preferenceRevision };
        const getBlock = () => {
          if (!promptReadable() || selected !== ownerId || recordIdentity !== identity) return "实例、服务或授权已变化，请重新打开设置。";
          if (
            record.revision !== expected.revision ||
            record.preferenceRevision !== expected.preferenceRevision ||
            record.settings[option.id] !== value
          )
            return "实例设置已更新，请关闭后重新打开核对。";
          return writable() ? "" : "当前无法修改，请核对连接和写入权限，必要时重新读取。";
        };
        // 用户要求按实例在弹窗设置压缩提示词。恢复默认待保存后才移除覆盖，写入使用打开时的两个版本。
        const defaultValue = option.defaultValue || (owner.backend === "claude" ? null : undefined);
        promptEditor = openSettingsPrompt({
          title: option.label,
          value,
          defaultValue,
          max: option.max,
          getBlock,
          returnFocus: () => (selected === ownerId ? [...promptControls].find(item => item.id === control.id) : null),
          onClose() {
            promptEditor = null;
          },
          async onSave(value) {
            const blocked = getBlock();
            if (blocked) throw new Error(blocked);
            const error = await save({ [option.id]: value }, expected);
            if (error) throw new Error(error);
          },
        });
      },
    });
    control.id = `settings-${name}-${option.id}-prompt`;
    control.setAttribute("aria-haspopup", "dialog");
    row.append(fieldCopy(option.label, option.description), control);
    promptControls.add(control);
    card.append(row);
  }
  function renderExtraSettings({ onlyGroup = "", excludeGroups = [], showCapabilityError = true } = {}) {
    const allRows = record.extraSettings || [];
    if (!allRows.length) return;
    const rows = allRows.filter(option => (onlyGroup ? option.group === onlyGroup : true) && !excludeGroups.includes(option.group));
    if (showCapabilityError && record.capabilityError)
      content.append(element("p", "appearance-hint", `部分原生设置能力核对失败：${record.capabilityError}`));
    if (!rows.length) return;
    const groups = new Map();
    for (const option of rows) {
      if (!groups.has(option.group)) groups.set(option.group, section(content, option.group));
      appendExtraOptionRow(groups.get(option.group), option);
    }
  }
  function renderSkeleton() {
    // 遵循 DESIGN.md 第 28/101/102 条与用户要求：无缓存首次读取时渲染与真实卡片 1:1 等高的整行纯骨架（绝不同行混搭实字与骨架），
    // 且底栏不再重复显示“正在读取实例设置…”。
    const appendSkeletonCard = (titleWidth, rows) => {
      const group = element("section", "appearance-section instance-settings-skeleton");
      group.setAttribute("aria-hidden", "true");
      if (titleWidth) {
        const heading = element("h4");
        heading.append(skelLine("sm", titleWidth));
        group.append(heading);
      }
      const card = element("div", "appearance-card");
      for (const spec of rows) {
        const row = element("div", spec.rowClass ? `appearance-field ${spec.rowClass}` : "appearance-field");
        const copy = element("span", "appearance-field-copy");
        copy.append(skelLine("title", spec.title));
        if (spec.sub) copy.append(skelLine("sub", spec.sub));
        const right =
          spec.kind === "switch"
            ? skelBox("34px", "20px", "ui-skel--switch")
            : spec.kind === "version"
              ? (() => {
                  const wrap = element("span", "instance-version-control");
                  wrap.append(skelBox("62px", "14px"), skelBox("78px", "28px"));
                  return wrap;
                })()
              : spec.kind === "path"
                ? (() => {
                    const wrap = element("span", "instance-path-control");
                    wrap.append(skelBox("200px", "28px"), skelBox("32px", "32px"));
                    return wrap;
                  })()
                : spec.kind === "readonly"
                  ? (() => {
                      const wrap = element("span", "instance-setting-readonly-value");
                      wrap.append(skelBox(spec.ctrl || "48px", "14px"));
                      return wrap;
                    })()
                  : skelBox(spec.ctrl || "120px", "", "ui-skel--ctrl");
        row.append(copy, right);
        card.append(row);
      }
      group.append(card);
      content.append(group);
    };
    if (name === "general") {
      appendSkeletonCard("72px", [
        { title: "58px", sub: "168px", kind: "version", rowClass: "instance-version-row" },
        { title: "58px", sub: "124px", kind: "path", rowClass: "instance-path-row" },
        { title: "86px", sub: "228px", kind: "switch" },
      ]);
      appendSkeletonCard("58px", [{ title: "140px", sub: "220px", ctrl: "210px", rowClass: "instance-model-visibility-row" }]);
      appendSkeletonCard("72px", [
        { title: "86px", sub: "148px", ctrl: "116px" },
        { title: "96px", sub: "178px", ctrl: "100px" },
        { title: "72px", sub: "130px", kind: "readonly", ctrl: "46px" },
      ]);
      return;
    }
    if (["skills", "mcp"].includes(name)) {
      const searchSkel = element("div", "instance-settings-search-skeleton");
      searchSkel.setAttribute("aria-hidden", "true");
      searchSkel.append(skelBox("240px", "", "ui-skel--ctrl"));
      content.append(searchSkel);
    }
    appendSkeletonCard(["skills", "mcp"].includes(name) ? "" : "76px", [
      { title: "140px", sub: "208px", kind: "switch" },
      { title: "175px", sub: "240px", kind: "switch" },
      { title: "130px", sub: "198px", kind: "switch" },
      { title: "155px", sub: "224px", kind: "switch" },
    ]);
  }
  function render() {
    content.replaceChildren();
    controls.clear();
    identityControls.clear();
    inventoryControls.clear();
    promptControls.clear();
    renderIdentity();
    if (record) {
      if (name === "general") {
        // 用户确认的最终 8 区块顺序（含顶部实例栏）：
        // 1. 顶部实例栏（会话实例、显示此实例、接入方式）
        // 2. 版本与升级（当前版本 + 合并紧凑操作标签/安装按钮、程序路径 + 复制、禁用自动升级）
        // 3. 显示模型
        // 4. 缓存与压缩（Codex 6 项含 Remote Compaction V2 / Claude 5 项 / AGY 5 项）
        // 5. 连接与模型推理（仅 Codex：WebSocket、开放 Ultra 思考深度、思考摘要、默认服务档位）
        // 6. 子智能体与常规设置（Codex 子智能体 / Claude 常规）
        // 7. 记忆（仅 Codex：启用记忆功能、允许从使用工具的聊天中生成记忆、删除 Codex 记忆）
        // 8. 高级选项（Codex：Todo、目标模式、持久侧边会话、压缩本地聊天历史 / Claude 5 项）
        renderRuntimeSection();
        if (record.runtime?.installed === false) {
          content.append(element("p", "appearance-hint", "安装完成后即可在此配置接入方式、显示模型与实例选项，并开启「显示此实例」使用。"));
        } else {
          renderModelVisibility();
          renderExtraSettings({ onlyGroup: "缓存与压缩", showCapabilityError: false });
          renderCodexConnectionAndReasoning();
          renderSubagentsAndGeneral();
          renderCodexMemory();
          renderAdvancedOptions();
          renderExtraSettings({
            excludeGroups: ["缓存与压缩", "连接与模型推理", "子智能体与常规设置", "高级选项"],
            showCapabilityError: false,
          });
          content.append(element("p", "appearance-hint", "项目设置、启动参数和组织策略仍按原生优先级生效。"));
        }
      } else {
        renderInventory();
        renderExtraSettings({});
      }
      if (record.readOnly || session?.readOnly) message ||= record.readOnlyReason || "当前为只读访问";
    } else if ((loading || detecting) && !message) {
      renderSkeleton();
    }
    sync();
    if (activePopup?.trigger === visibilityTrigger) {
      if (visibilityTrigger.isConnected && !visibilityTrigger.disabled) renderPopup();
      else closePopup();
    }
  }
  function checkedResult(result, id) {
    const target = availableSessionInstances().find(instance => instance.id === id);
    if (
      !result ||
      result.ok === false ||
      result.instanceId !== id ||
      result.backend !== target?.backend ||
      typeof result.readOnly !== "boolean" ||
      typeof result.revision !== "string" ||
      typeof result.preferenceRevision !== "string" ||
      !result.settings ||
      Array.isArray(result.settings) ||
      typeof result.settings !== "object"
    )
      throw new Error("实例设置返回结果无法确认，请重新读取。");
    const values = result.settings;
    if (result.connection != null) {
      const conn = result.connection;
      if (
        typeof conn !== "object" ||
        !["account", "api"].includes(conn.mode) ||
        typeof conn.canConfigureApi !== "boolean" ||
        (conn.authenticated != null && typeof conn.authenticated !== "boolean") ||
        (conn.canLogin != null && typeof conn.canLogin !== "boolean")
      )
        throw new Error("实例接入方式返回格式无效，请重新读取。");
    }
    if (result.websocket != null) {
      const ws = result.websocket;
      if (
        typeof ws !== "object" ||
        !["custom", "official"].includes(ws.state) ||
        typeof ws.enabled !== "boolean" ||
        typeof ws.canToggle !== "boolean"
      )
        throw new Error("实例 WebSocket 状态返回格式无效，请重新读取。");
    }
    if (result.runtime != null) {
      const rt = result.runtime;
      if (
        typeof rt !== "object" ||
        Array.isArray(rt) ||
        typeof rt.path !== "string" ||
        typeof rt.updateStrategy !== "string" ||
        (rt.version != null && typeof rt.version !== "string") ||
        (rt.latestVersion != null && typeof rt.latestVersion !== "string")
      )
        throw new Error("实例版本信息返回格式无效，请重新读取。");
    }
    if (
      values.hiddenModelIds != null &&
      (!Array.isArray(values.hiddenModelIds) ||
        values.hiddenModelIds.length > 512 ||
        new Set(values.hiddenModelIds).size !== values.hiddenModelIds.length ||
        values.hiddenModelIds.some(id => typeof id !== "string" || !id.length || id.length > 200 || /[\u0000-\u001f\u007f]/u.test(id)))
    )
      throw new Error("实例模型显示设置返回格式无效，请重新读取。");
    if (
      result.extraSettings != null &&
      (!Array.isArray(result.extraSettings) ||
        result.extraSettings.length > 100 ||
        result.extraSettings.some(
          option =>
            !option ||
            typeof option.id !== "string" ||
            typeof option.label !== "string" ||
            typeof option.group !== "string" ||
            typeof option.description !== "string" ||
            typeof option.readOnly !== "boolean" ||
            !Object.hasOwn(values, option.id) ||
            (option.valueInvalid != null && typeof option.valueInvalid !== "boolean") ||
            (option.unit != null && typeof option.unit !== "string") ||
            (option.cliPreview != null && typeof option.cliPreview !== "string") ||
            (option.defaultLabel != null && typeof option.defaultLabel !== "string") ||
            (option.enabledKey != null &&
              (typeof option.enabledKey !== "string" ||
                !option.enabledKey ||
                !Object.hasOwn(values, option.enabledKey) ||
                typeof values[option.enabledKey] !== "boolean")) ||
            (option.modeKey != null &&
              (typeof option.modeKey !== "string" ||
                !option.modeKey ||
                !Object.hasOwn(values, option.modeKey) ||
                !Array.isArray(option.modeOptions) ||
                !option.modeOptions.length ||
                option.modeOptions.some(choice => !choice || typeof choice.value !== "string" || typeof choice.label !== "string") ||
                !option.modeOptions.some(choice => choice.value === values[option.modeKey]))) ||
            !["boolean", "integer", "integerString", "enum", "text"].includes(option.kind) ||
            !Array.isArray(option.options) ||
            option.options.some(choice => !choice || typeof choice.value !== "string" || typeof choice.label !== "string") ||
            (option.readOnly && typeof option.readOnlyReason !== "string") ||
            (!option.readOnly &&
              (option.kind === "boolean"
                ? values[option.id] !== null && typeof values[option.id] !== "boolean"
                : option.kind === "integer"
                  ? !Number.isSafeInteger(option.min) ||
                    !Number.isSafeInteger(option.max) ||
                    option.min < 1 ||
                    option.max < option.min ||
                    (values[option.id] !== null &&
                      (!Number.isSafeInteger(values[option.id]) || values[option.id] < option.min || values[option.id] > option.max))
                  : option.kind === "enum"
                    ? values[option.id] !== null && !option.options.some(choice => choice.value === values[option.id])
                    : option.kind === "text"
                      ? !Number.isSafeInteger(option.max) ||
                        option.max < 1 ||
                        option.max > 20000 ||
                        (values[option.id] !== null && typeof values[option.id] !== "string") ||
                        (option.defaultValue != null && typeof option.defaultValue !== "string")
                      : true)),
        ))
    )
      throw new Error("实例额外设置字段无法确认，请重新读取。");
    if (name === "general" && result.runtime?.installed !== false) {
      const keys =
        result.backend === "codex"
          ? ["todo", "memories", "multiAgent", "goals"]
          : result.backend === "claude"
            ? ["awaySummaryEnabled", "promptSuggestionEnabled"]
            : [];
      if (keys.some(key => !Object.hasOwn(values, key) || (values[key] !== null && typeof values[key] !== "boolean")))
        throw new Error("实例常规设置字段不完整，请重新读取。");
      if (
        result.backend === "codex" &&
        Object.hasOwn(values, "memoriesAllowTools") &&
        values.memoriesAllowTools !== null &&
        typeof values.memoriesAllowTools !== "boolean"
      )
        throw new Error("记忆工具开关字段无效，请重新读取。");
      if (
        (result.backend === "codex" || result.backend === "antigravity") &&
        Object.hasOwn(values, "persistentSideThreads") &&
        typeof values.persistentSideThreads !== "boolean"
      )
        throw new Error("持久侧边开关字段无效，请重新读取。");
      if (Object.hasOwn(values, "disableAutoUpdate") && typeof values.disableAutoUpdate !== "boolean")
        throw new Error("禁用自动升级开关字段无效，请重新读取。");
    }
    if (name === "general" && result.models != null) {
      if (
        !Array.isArray(result.models) ||
        result.models.some(
          model =>
            !model ||
            typeof model.model !== "string" ||
            (model.hiddenByInstance != null && typeof model.hiddenByInstance !== "boolean") ||
            (model.displayName != null && typeof model.displayName !== "string") ||
            (model.supportedReasoningEfforts != null &&
              (!Array.isArray(model.supportedReasoningEfforts) ||
                model.supportedReasoningEfforts.some(effort => !effort || typeof effort.reasoningEffort !== "string"))),
        ) ||
        (result.backend === "codex" && typeof values.ultraReasoningEnabled !== "boolean")
      )
        throw new Error("实例模型设置字段不完整，请重新读取。");
    } else if (
      name !== "general" &&
      (!result.inventory ||
        !Array.isArray(result.inventory.data) ||
        result.inventory.data.some(
          row =>
            !row ||
            typeof row !== "object" ||
            typeof (row.name || row.id || row.path) !== "string" ||
            (row.canToggle === true && typeof row.id !== "string") ||
            (row.enabled != null && typeof row.enabled !== "boolean") ||
            (row.defaultEnabled != null && typeof row.defaultEnabled !== "boolean"),
        ) ||
        (name === "hooks" &&
          (!Object.hasOwn(result.inventory, "enabled") ||
            (result.inventory.enabled !== null && typeof result.inventory.enabled !== "boolean"))))
    ) {
      throw new Error("实例扩展列表字段不完整，请重新读取。");
    }
    return result;
  }

  async function resetCodexMemories() {
    if (!writable() || record?.backend !== "codex" || selected !== "codex:local") return;
    const confirmed = await confirmAction("删除全部 Codex 记忆？", "将清空本机全部 Codex 记忆，无法撤销。", "确认删除", true);
    if (!confirmed || !writable() || selected !== "codex:local") return;
    const id = selected,
      before = record,
      identity = instanceSettingsIdentity(id, name);
    retireRead();
    invalidateInstanceSettings(id);
    resettingMemories = true;
    message = "";
    render();
    try {
      const result = await api("/api/settings/instance", {
        instanceId: id,
        section: "general",
        operation: "resetMemories",
        expectedRevision: before.revision,
        expectedPreferenceRevision: before.preferenceRevision,
      });
      if (scope !== privateInputScope(session) || selected !== id) return;
      if (identity !== instanceSettingsIdentity(id, name)) throw new Error("实例或服务已变化，请重新读取核对结果。");
      record = storeInstanceSettings(id, name, checkedResult(result, id));
      message = "已删除本机上的全部 Codex 记忆。";
      notice("已删除本机上的全部 Codex 记忆");
    } catch (error) {
      if (alive() && selected === id) {
        record = before;
        needsRead = true;
        message = error.message || "删除 Codex 记忆失败。";
        notice(message, true);
      }
    } finally {
      if (alive() && selected === id) {
        resettingMemories = false;
        render();
        if (externalRefresh) {
          externalRefresh = false;
          void read();
        }
      }
    }
  }

  async function read() {
    return refresh();
  }
  async function refresh(force = false, { bypassFresh = false, keepRecord = null } = {}) {
    if (!alive() || saving || resettingMemories || detecting) return;
    const id = selected,
      version = retireRead(),
      previous = record;
    needsRead = false;
    if (!id || !currentInstance() || currentInstance().error) {
      record = null;
      message = "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。";
      render();
      return;
    }
    if (name !== "general" && currentInstance().installed === false) {
      record = null;
      message = "所选实例尚未安装，请先在「会话实例」页完成安装。";
      render();
      return;
    }
    if (!session || !getConnected()) {
      record = null;
      message = "连接远程服务后可读取实例设置。";
      render();
      return;
    }
    const cached = cachedInstanceSettings(id, name);
    try {
      record = cached ? checkedResult(cached.value, id) : keepRecord ? checkedResult(keepRecord, id) : null;
    } catch {
      invalidateInstanceSettings(id);
      record = null;
    }
    recordIdentity = instanceSettingsIdentity(id, name);
    const skipFreshCache = force || bypassFresh || record?.runtime?.updating === true || needsLoginWatch(getLoginOp(id), record);
    needsRead = force || cached?.blocked === true;
    if (!skipFreshCache && cached?.fresh && record) {
      reconcileLoginOp(id, record);
      if (record !== previous) render();
      else sync();
      return;
    }
    // 缓存显示与请求生命周期分开；切页或关窗只撤销页面接收，其他入口可继续复用同一在途读取。
    loading = true;
    manualReloading = Boolean(force && record);
    message = "";
    // 立即发起后端核对请求；若内存中无缓存且本地持久缓存可用，并行快速回填持久化展示快照（优先秒开缓存、静默更新），
    // 未命中持久缓存时才渲染 1:1 等高骨架屏兜底。
    const requestPromise = readInstanceSettings(id, name, {
      force,
      bypassFresh: skipFreshCache && !force,
      background: !!record || page.closest?.(".appearance-settings-page")?.hidden === true,
    });
    // 先挂载静默 catch，避免持久化缓存 60ms 竞态等待期间后端快失败触发未处理拒绝告警。
    requestPromise.catch(() => {});
    let showingSkeleton = false;
    if (record) {
      if (record !== previous) render();
      else sync();
    } else if (!force && typeof readCache?.get === "function") {
      // 进入异步持久化读取竞态前先同步顶部「显示此实例」开关与按钮，防止 60ms 窗口内仍显示上一个实例状态并误操作新实例。
      sync();
      const hydrateAbort = new AbortController();
      let persisted = null;
      let timer = null;
      try {
        // 将已发出的实时请求一并纳入竞速：若本机后端先返回，直接落入实时结果而不再被慢 IDB 拖满 60ms 闪出一帧骨架。
        persisted = await Promise.race([
          hydratePersistedInstanceSettings(id, name, {
            signal: hydrateAbort.signal,
            validate: value => checkedResult(value, id),
          }),
          requestPromise.then(
            () => ({ liveSettled: true }),
            () => ({ liveSettled: true }),
          ),
          new Promise(resolve => {
            timer = setTimeout(() => resolve(null), 60);
          }),
        ]);
      } finally {
        if (timer != null) clearTimeout(timer);
        hydrateAbort.abort();
      }
      if (!alive() || selected !== id || generation !== version) return;
      if (persisted?.liveSettled) {
        showingSkeleton = false;
      } else if (persisted?.value) {
        record = persisted.value;
        needsRead = persisted.blocked === true;
        showingSkeleton = false;
        render();
      } else {
        showingSkeleton = true;
        render();
      }
    } else {
      showingSkeleton = true;
      render();
    }
    let changed = false;
    try {
      const result = await requestPromise;
      if (!alive() || selected !== id || generation !== version) return;
      const catalogInstalled = currentInstance()?.installed !== false;
      const validated = checkedResult(result, id);
      const runtimeInstalled = validated.runtime?.installed !== false;
      const installStateFlipped = name === "general" && validated.runtime != null && catalogInstalled !== runtimeInstalled;
      changed = record !== validated || showingSkeleton || installStateFlipped;
      record = validated;
      recordIdentity = instanceSettingsIdentity(id, name);
      needsRead = false;
      reconcileLoginOp(id, record, { resetExhausted: force });
      const existingOp = getRuntimeOp(id);
      if ((force || installStateFlipped) && (existingOp.phase === "error" || existingOp.phase === "success")) {
        setRuntimeOp(id, { phase: "idle" });
        changed = true;
      }
      if (name === "general" && record.runtime) {
        if (installStateFlipped) {
          const { synced: envSynced, record: syncedRecord } = await syncInstanceCatalogAndStore(id, name, record, {
            expectedInstalled: runtimeInstalled,
          });
          if (!alive() || selected !== id || generation !== version) return;
          record = syncedRecord;
          if (envSynced) {
            recordIdentity = instanceSettingsIdentity(id, name);
          } else {
            needsRead = true;
            message = "实例安装状态已变化，但实例目录同步失败，请点击「重新读取」重试。";
          }
          setSelectOptions(instances, buildInstanceSelectOptions(), selected);
        } else {
          setSelectOptions(instances, buildInstanceSelectOptions(), selected);
        }
      }
    } catch (error) {
      if (alive() && selected === id && generation === version && error.name !== "AbortError") {
        needsRead = true;
        changed = showingSkeleton;
        message = record ? `后台核对失败，保留上次设置；重新读取后可继续修改。${error.message}` : error.message;
      }
    } finally {
      if (alive() && selected === id && generation === version) {
        loading = false;
        manualReloading = false;
        if (changed) render();
        else sync();
        if (externalRefresh) {
          externalRefresh = false;
          pendingFocusRefresh = false;
          void read();
        } else if (pendingFocusRefresh) {
          pendingFocusRefresh = false;
          if (needsLoginWatch(getLoginOp(selected), record)) void refresh(false, { bypassFresh: true });
        }
      }
    }
  }
  async function save(settings, expected = record) {
    const isHiddenOnly = Object.keys(settings).length === 1 && Object.hasOwn(settings, "hiddenModelIds");
    if (!writable()) {
      if (isHiddenOnly) {
        savingHidden = false;
        pendingHidden = null;
        queuedHidden = null;
      }
      render();
      return "当前无法保存，请重新读取核对。";
    }
    const id = selected,
      before = record,
      identity = instanceSettingsIdentity(selected, name);
    // 保存先撤销同一实例旧读取；旧快照不能在成功回执之后回填，也不能带着旧版本继续写入其他分类。
    retireRead();
    invalidateInstanceSettings(id);
    saving = true;
    message = "";
    if (isHiddenOnly) {
      savingHidden = true;
      sync();
    } else {
      render();
    }
    let keepHiddenSaving = false;
    try {
      const result = await api("/api/settings/instance", {
        instanceId: id,
        section: name,
        operation: "save",
        settings,
        expectedRevision: expected.revision,
        expectedPreferenceRevision: expected.preferenceRevision,
      });
      if (scope !== privateInputScope(session) || selected !== id) return "保存结果不属于当前实例或授权。";
      if (identity !== instanceSettingsIdentity(id, name)) throw new Error("实例或服务已变化，请重新读取核对保存结果。");
      record = checkedResult(result, id);
      for (const [key, value] of Object.entries(settings)) {
        const actual =
          key === "enabled"
            ? record.inventory?.enabled
            : ["skill", "server", "hook"].includes(key)
              ? record.inventory?.data?.find(row => row.id === value.id)?.enabled
              : record.settings[key];
        if (
          key === "hiddenModelIds"
            ? JSON.stringify(actual) !== JSON.stringify(value)
            : actual !== (["skill", "server", "hook"].includes(key) ? value.enabled : value)
        )
          throw new Error("保存结果与所选设置不一致，请重新读取核对。");
      }
      record = storeInstanceSettings(id, name, record);
      if (cachedInstanceSettings(id, name)?.blocked) {
        needsRead = true;
        externalRefresh = true;
      }
      if (
        name === "general" &&
        ["ultraReasoningEnabled", "defaultServiceTier", "hiddenModelIds"].some(key => Object.hasOwn(settings, key))
      ) {
        if (id === activeInstanceId() && record.backend === "codex" && record.settings.ultraReasoningEnabled === false) {
          // 关闭 Ultra 后清理所有已挂载面板（主会话与侧边会话）尚未提交的 Ultra 选择，避免下一次发送继续携带禁用等级；已有原生会话深度保持原值。
          if (readMainComposerState().selectedEffort === "ultra") setSelectedEffort("");
          for (const pane of getAllRegisteredConversationPanes()) {
            if (pane?.composer?.state?.selectedEffort === "ultra" && pane.backend !== "claude") {
              pane.composer.state.selectedEffort = "";
            }
          }
        }
        // 已确认的配置变更通过统一硬失效入口同步驱逐 L1/L2、运行态注册表并通知侧边面板。
        void invalidateModelCatalog(scope, { mode: "hard", instanceId: id, notifySidePanes: true }).catch(() => {});
        if (id === activeInstanceId()) {
          if (scope === privateInputScope(session)) {
            // 仅改 hiddenModelIds 时保持 force=false（后端直接按现有缓存重算可见性），同时透传 includeAvailable:true 兼容 Claude 历史会话。
            void loadModels(!Object.hasOwn(settings, "hiddenModelIds"), { includeAvailable: true }).catch(() => {});
          }
          updateComposer();
        }
      } else if (name === "skills") {
        // 用户修改原生 Skill 后及时撤销旧补全缓存；只为当前实例主动重读，不借用其他会话的环境探测。
        void refreshSkillCatalog({ reload: id === activeInstanceId() }).catch(() => {});
      }
      if (
        isHiddenOnly &&
        queuedHidden !== null &&
        alive() &&
        selected === id &&
        !needsRead &&
        identity === instanceSettingsIdentity(id, name)
      ) {
        const followUp = queuedHidden;
        queuedHidden = null;
        if (JSON.stringify(followUp) !== JSON.stringify(record.settings.hiddenModelIds)) {
          keepHiddenSaving = true;
          saving = false;
          syncModelVisibilityTrigger();
          return await save({ hiddenModelIds: followUp }, record);
        }
      }
      if (alive())
        message = Object.hasOwn(settings, "hiddenModelIds")
          ? "模型显示设置已保存，已有会话继续使用当前模型。"
          : Object.hasOwn(settings, "disableAutoUpdate")
            ? record.backend === "antigravity"
              ? settings.disableAutoUpdate
                ? "已禁用自动升级，Elves 将不再在启动与空闲时自动运行 agy update。"
                : "已开启自动升级，Elves 将在空闲时按计划自动更新 Antigravity CLI。"
              : settings.disableAutoUpdate
                ? "已禁用自动升级，不影响手动升级。"
                : "已恢复自动升级，新会话生效。"
            : Object.hasOwn(settings, "compactionModelEnabled") ||
                Object.hasOwn(settings, "compactionModel") ||
                Object.hasOwn(settings, "compactionModelMode")
              ? "已保存，下次手动压缩时生效。"
              : "已保存，新会话或重新加载后生效。";
      return "";
    } catch (error) {
      queuedHidden = null;
      const failure = `${error.message} 未自动重复保存，请重新读取核对。`;
      if (alive() && selected === id) {
        record = before;
        needsRead = true;
        message = failure;
      }
      return failure;
    } finally {
      if (!keepHiddenSaving) {
        if (isHiddenOnly) {
          savingHidden = false;
          pendingHidden = null;
          queuedHidden = null;
        }
        if (alive() && selected === id) {
          saving = false;
          render();
          if (externalRefresh) {
            externalRefresh = false;
            void read();
          }
        }
      }
    }
  }
  function pickFallbackInstance(choices) {
    const firstInstalled = choices.find(
      option => !option.disabled && availableSessionInstances().find(item => item.id === option.value)?.installed !== false,
    );
    return firstInstalled?.value || choices.find(option => !option.disabled)?.value || "";
  }
  async function syncEnvironmentsQuiet(syncSeq) {
    try {
      await settingsEnvironments(true, { quietMaxAgeMs: 15000 });
    } catch {
      return;
    }
    if (!alive() || syncSeq !== catalogSyncSeq || detecting || saving || resettingMemories) return;
    const choices = buildInstanceSelectOptions();
    const selectedChoice = selected ? choices.find(option => option.value === selected && !option.disabled) : null;
    if (selectedChoice) {
      setSelectOptions(instances, choices, selected);
      sync();
      return;
    }
    if (!selected || !userSelectedInstance) {
      const nextSelected = pickFallbackInstance(choices);
      if (nextSelected !== selected) emailRevealed = false;
      selected = nextSelected;
      setSelectedInstance(selected);
      setSelectOptions(instances, choices, selected);
      if (selected) void refresh(false);
      else {
        record = null;
        message = "尚未检测到可配置的会话实例。";
        render();
      }
      return;
    }
    setSelectOptions(instances, buildInstanceSelectOptions(selected), selected);
    record = null;
    message = "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。";
    render();
  }
  async function reloadCatalogAndSettings() {
    if (!alive() || saving || resettingMemories || detecting || loading || isLoginBusy()) return;
    if (!session || !getConnected()) {
      await refresh(true);
      return;
    }
    const syncSeq = ++catalogSyncSeq;
    const version = retireRead();
    loading = true;
    manualReloading = Boolean(record);
    message = "";
    sync();
    try {
      await settingsEnvironments(true);
    } catch (error) {
      if (!alive() || generation !== version) return;
      loading = false;
      manualReloading = false;
      if (error?.name !== "AbortError") {
        message = error?.message || "重新检测会话实例失败。";
      }
      sync();
      return;
    }
    if (!alive() || syncSeq !== catalogSyncSeq || generation !== version) return;
    loading = false;
    manualReloading = false;
    const choices = buildInstanceSelectOptions();
    const selectedChoice = selected ? choices.find(option => option.value === selected && !option.disabled) : null;
    if (selectedChoice) {
      setSelectOptions(instances, choices, selected);
      await refresh(true);
      return;
    }
    if (!selected || !userSelectedInstance || !record) {
      const nextSelected = pickFallbackInstance(choices);
      if (nextSelected !== selected) emailRevealed = false;
      selected = nextSelected;
      setSelectedInstance(selected);
      setSelectOptions(instances, choices, selected);
      if (selected) await refresh(true);
      else {
        record = null;
        message = "尚未检测到可配置的会话实例。";
        render();
      }
      return;
    }
    setSelectOptions(instances, buildInstanceSelectOptions(selected), selected);
    record = null;
    message = "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。";
    render();
  }
  async function show(force = false) {
    if (!alive() || saving || resettingMemories) return;
    if (apiSettingsView) {
      const closed = await confirmLeaveApiSettings();
      if (!closed || !alive()) return;
    }
    if (activePopup?.trigger && (activePopup.trigger === visibilityTrigger || controls.has(activePopup.trigger))) closePopup();
    pendingHidden = null;
    queuedHidden = null;
    const syncSeq = ++catalogSyncSeq;
    // 重新检测开始即撤销旧读取和写入口；迟到的旧回包不能盖掉“实例不可用”，也不能恢复旧控件。
    const version = retireRead();
    // 首次无目录或显式强刷时同步等待扫描；已有目录进入「会话实例」页时先秒开展示，同时在后台静默强扫目录。
    detecting = force || !sessionInstances.length;
    message = "";
    const shouldQuietSync = name === "general" && !detecting;
    if (detecting && !record) render();
    else sync();
    if (!session || !getConnected()) {
      detecting = false;
      record = null;
      message = "连接远程服务后可读取实例设置。";
      render();
      return;
    }
    try {
      if (detecting) {
        if (force) invalidateInstanceSettings(selected || getSelectedInstance() || readRememberedSettingsInstance(scope));
        await settingsEnvironments(force || !sessionInstances.length);
      }
      if (!alive() || generation !== version) return;
      const choices = buildInstanceSelectOptions();
      // 用户要求进入设置页不再按当前选中会话所属实例展示，而是恢复上一次在设置页选择的实例；
      // 页面内已显式选中的目标在目录刷新中失效时仍保留原目标并停止写入，不悄悄改投其他实例；
      // 首次进入设置页时读取上次记忆的实例，若已不可用或无记忆则回退列表首个可用实例。
      const explicitTarget = getSelectedInstance() || selected;
      const rememberedTarget = !explicitTarget ? readRememberedSettingsInstance(scope) : "";
      const explicitChoice = explicitTarget ? choices.find(option => option.value === explicitTarget) : null;
      detecting = false;
      if (explicitTarget && (!explicitChoice || explicitChoice.disabled)) {
        const unavailableChoices = buildInstanceSelectOptions(explicitTarget);
        selected = explicitTarget;
        emailRevealed = false;
        setSelectOptions(instances, unavailableChoices, selected);
        record = null;
        const explicitInst = availableSessionInstances().find(item => item.id === explicitTarget);
        message =
          explicitInst && !explicitInst.error && explicitInst.installed === false
            ? "所选实例尚未安装，请先在「会话实例」页完成安装。"
            : "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。";
        render();
        if (shouldQuietSync) void syncEnvironmentsQuiet(syncSeq);
        return;
      }
      const rememberedChoice = rememberedTarget ? choices.find(option => option.value === rememberedTarget && !option.disabled) : null;
      // 初次无记忆时优先选中首个已安装可用实例，全部未安装时仍选中本机首个默认实例（Codex）。
      const nextSelected = explicitTarget || rememberedChoice?.value || pickFallbackInstance(choices);
      if (nextSelected !== selected) emailRevealed = false;
      selected = nextSelected;
      setSelectedInstance(selected);
      setSelectOptions(instances, choices, selected);
      if (shouldQuietSync) void syncEnvironmentsQuiet(syncSeq);
      if (selected) await refresh(force);
      else {
        record = null;
        message = "尚未检测到可配置的会话实例。";
        render();
      }
    } catch (error) {
      if (alive() && generation === version) {
        record = null;
        message = error.message;
        render();
      }
    } finally {
      if (alive() && generation === version) {
        detecting = false;
        sync();
      }
    }
  }
  instances.onchange = () => {
    if (!alive() || saving || resettingMemories || detecting || isLoginBusy()) {
      sync();
      return;
    }
    closeApiSettings({ restoreFocus: false });
    if (activePopup?.trigger && (activePopup.trigger === visibilityTrigger || controls.has(activePopup.trigger))) closePopup();
    pendingHidden = null;
    queuedHidden = null;
    emailRevealed = false;
    userSelectedInstance = true;
    selected = instances.value;
    rememberSettingsInstance(selected, scope);
    setSelectedInstance(selected);
    void read();
  };
  display.onchange = () => {
    setSwitchState(display, { checked: Boolean(display.checked) });
    if (alive() && !detecting && !saving && !resettingMemories && sharedSettingsWritable(session))
      void setInstanceDisplay(selected, display.checked).catch(error => {
        notice(error.message, true);
        sync();
      });
    sync();
  };
  const unsubscribe = subscribeSharedSettings(change => {
    if (!alive()) return;
    sync();
    if (
      change.instance &&
      (!change.instanceId || change.instanceId === selected) &&
      !page.closest?.(".appearance-settings-page")?.hidden &&
      !apiSettingsView
    ) {
      const op = getRuntimeOp(selected);
      const opBusy = op.phase === "checking" || op.phase === "upgrading" || op.phase === "installing";
      if (saving || resettingMemories || detecting || loading || opBusy || isLoginBusy()) externalRefresh = true;
      else if (name !== "general" && currentInstance()?.installed === false) {
        // 扩展页若当前停在未安装实例上，仅在收到该实例的明确变更事件（如另一标签页完成了安装）时重扫目录，
        // 全局重连事件（无 instanceId）不向未安装实例发起必然 409 的读取请求。
        if (change.instanceId === selected) void show(true);
      } else void read();
    }
  });
  const confirmLeaveApiSettings = async () => {
    if (!apiSettingsView) return true;
    const closed = await apiSettingsView.requestClose?.();
    return closed === true;
  };
  const handleApiSettingsEscape = () => {
    if (!apiSettingsView || apiView.hidden) return false;
    return apiSettingsView.handleEscape?.() === true;
  };
  const onFocusRefresh = () => triggerFocusLoginRefresh();
  if (name === "general" && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("focus", onFocusRefresh);
  }
  if (name === "general" && typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onFocusRefresh);
  }
  render();
  return {
    show,
    hasActiveApiSettings: () => !!apiSettingsView && !apiView.hidden,
    confirmLeaveApiSettings,
    handleApiSettingsEscape,
    dispose() {
      disposed = true;
      catalogSyncSeq++;
      pendingFocusRefresh = false;
      clearRemoteUpdatingTimer();
      clearLoginWatchTimer();
      if (name === "general" && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("focus", onFocusRefresh);
      }
      if (name === "general" && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onFocusRefresh);
      }
      closeApiSettings({ restoreFocus: false });
      pendingHidden = null;
      queuedHidden = null;
      upgradeLogDialog?.close?.();
      upgradeLogDialog = null;
      if (activePopup?.trigger && (activePopup.trigger === visibilityTrigger || controls.has(activePopup.trigger))) closePopup();
      promptEditor?.close();
      retireRead();
      unsubscribe();
    },
  };
}

export function mountShortcuts(page) {
  const mac = isMacShortcutPlatform();
  const modifier = mac ? "⌘" : "Ctrl";
  const card = section(page, "会话编辑区");
  // 用户要求只显示快捷键，且发送/换行两行随「常规 → 会话发送 → 发送快捷键」共享设置实时联动；
  // 列表逐项对应输入区已有按键处理，不增加未实现的全局快捷键。
  let sendKbd = null;
  let newlineKbd = null;
  for (const [label, keys, dynamicKind] of [
    ["发送消息", `${modifier} + Enter`, "send"],
    ["换行", "Enter", "newline"],
    ["撤销", `${modifier} + Z`, ""],
    ["重做", `${modifier} + Y / ${modifier} + Shift + Z`, ""],
    ["选择命令或 Skill", "↑ / ↓", ""],
    ["确认命令或 Skill", "Enter / Tab", ""],
    ["关闭菜单或设置", "Esc", ""],
  ]) {
    const row = element("div", "appearance-field shortcut-setting-row");
    const kbd = element("kbd", "", keys);
    if (dynamicKind) {
      row.dataset.shortcutRow = dynamicKind;
      if (dynamicKind === "send") sendKbd = kbd;
      else if (dynamicKind === "newline") newlineKbd = kbd;
    }
    row.append(element("span", "", label), kbd);
    card.append(row);
  }
  const syncShortcutKeys = () => {
    const labels = formatSendShortcutLabels(normalizeSendShortcut(sharedSettingsState.settings?.sendShortcut), { isMac: mac });
    if (sendKbd) sendKbd.textContent = labels.sendKey;
    if (newlineKbd) {
      newlineKbd.textContent = labels.mode === "enter" ? `${labels.newlineKey} / Shift + Enter` : labels.newlineKey;
    }
  };
  syncShortcutKeys();
  const unsubscribe = subscribeSharedSettings(() => syncShortcutKeys());
  page.append(element("p", "appearance-hint", "编辑快捷键在输入框获得焦点时生效；命令菜单中的 Enter / Tab 用于选择当前项。"));
  return {
    sync: syncShortcutKeys,
    dispose() {
      unsubscribe();
    },
  };
}
