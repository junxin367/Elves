// 会话实例：实例目录状态与启用判断、当前与会话所属实例、新建会话的后端选项、会话位置显示与 Claude 回顾默认值提示；目录加载与实例列表渲染在 instance-catalog.js。

import { notice } from "../ui/host-hooks";
import { readMainSessionState } from "../core/pane-registry";
import { session, getSidebar } from "../core/state";
import { appearance } from "../../../../../assets/harness/features/appearance/theme.js";
import { creationInstanceId } from "../composer/creation-state";
import { conversationBackend } from "./capabilities";
import { currentThreadDisplay } from "./thread-cache";

export let sessionInstances: any = [],
  sessionInstanceRequest: any = null;
export function setSessionInstances(value?: any): any {
  return (sessionInstances = value);
}
export function setSessionInstanceRequest(value?: any): any {
  return (sessionInstanceRequest = value);
}
export let sessionTypes: any = [
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude" },
  { id: "antigravity", label: "Antigravity" },
];
export function setSessionTypes(value?: any): any {
  return (sessionTypes = value);
}
function sidebarSummaryForId(id?: any): any {
  if (!id || !getSidebar()) return null;
  return (
    [
      ...(getSidebar().recent || []),
      ...(getSidebar().pinnedThreads || []),
      ...(getSidebar().projects || []).flatMap((project: any) => project.threads || []),
    ].find((item: any) => item.id === id) || null
  );
}
export function availableSessionInstances(): any {
  if (sessionInstances.length) return sessionInstances;
  // 用户要求实例显示名不拼接“本机”“WSL”；目录未返回时的默认名称也遵循同一规则。
  // 启动初期在 /api/settings/environments 返回前，也要把共享设置中已启用的 Antigravity 实例纳入候选，
  // 避免点击历史 Antigravity 会话时误判为“此会话实例尚未启用”并卡在“正在读取模型...”。
  const codexInstalled = session?.codexInstalled !== false;
  const fallback: any = [
    {
      id: "codex:local",
      backend: "codex",
      label: "Codex",
      installed: codexInstalled,
      ready: codexInstalled,
      legacyDefault: codexInstalled,
    },
    ...(session?.claudeInstanceId
      ? [
          {
            id: session.claudeInstanceId,
            backend: "claude",
            distribution: session.claudeWslDistribution || "",
            label: ["Claude", session.claudeWslDistribution].filter(Boolean).join(" · "),
            ready: true,
            legacyDefault: true,
          },
        ]
      : []),
  ];
  if (appearance.sessionInstances && typeof appearance.sessionInstances === "object") {
    for (const [id, enabled] of Object.entries(appearance.sessionInstances)) {
      if (enabled !== true || fallback.some((item: any) => item.id === id)) continue;
      if (id.startsWith("antigravity:")) {
        fallback.push({
          id,
          backend: "antigravity",
          label: id === "antigravity:local" ? "Antigravity" : "Antigravity · WSL",
          ready: true,
          legacyDefault: false,
        });
      } else if (id.startsWith("claude:")) {
        // 启动初期在 /api/settings/environments 返回前，同样把共享设置中已启用的本机/其他 Claude 实例纳入候选，
        // 避免点击历史本机 Claude 会话时误判为未启用。
        fallback.push({
          id,
          backend: "claude",
          label: id === "claude:local" ? "Claude" : "Claude · WSL",
          ready: true,
          legacyDefault: false,
        });
      }
    }
  }
  return fallback;
}
// 领域视图：除「会话实例」安装管理页外，其余设置与业务入口统一经此 selector 过滤未安装的本机默认槽位。
export function installedSessionInstances(list: any = availableSessionInstances()): any {
  return (Array.isArray(list) ? list : []).filter((instance: any) => instance && typeof instance.id === "string" && instance.installed !== false);
}
export function conversationInstanceId(value?: any): any {
  if (value?.instanceId) return value.instanceId;
  const backend: any = conversationBackend(value);
  const instances: any = availableSessionInstances();
  const matched: any = instances.find(
    (instance: any) =>
      instance.backend === backend &&
      (value?.wslDistribution
        ? instance.distribution === value.wslDistribution && (!value.wslUser || instance.user === value.wslUser)
        : instance.legacyDefault),
  )?.id;
  if (matched) return matched;
  if (backend === "codex") return "codex:local";
  // Antigravity 等无 legacyDefault 的后端，在会话详情尚未加载且缺少显式 instanceId 时，
  // 优先匹配该后端已启用或已安装的实例，避免命中未安装的默认本机槽位而阻断模型加载与输入区。
  return (
    instances.find((instance: any) => instance.backend === backend && sessionInstanceEnabled(instance.id))?.id ||
    instances.find((instance: any) => instance.backend === backend && instance.ready)?.id ||
    instances.find((instance: any) => instance.backend === backend && instance.installed !== false)?.id ||
    instances.find((instance: any) => instance.backend === backend)?.id ||
    ""
  );
}
export function activeInstanceId(): any {
  const current: any = readMainSessionState().thread?.id === readMainSessionState().selectedId ? readMainSessionState().thread : null;
  const cached: any = currentThreadDisplay();
  const display: any = current || (cached?.id === readMainSessionState().selectedId ? cached : null) || sidebarSummaryForId(readMainSessionState().selectedId);
  return readMainSessionState().creating ? creationInstanceId : conversationInstanceId(display || { id: readMainSessionState().selectedId });
}
export function threadInstanceConfirmed(id?: any, backend?: any, paneThread: any = null): any {
  if (!id || !["claude", "antigravity"].includes(backend)) return true;
  const current: any = paneThread?.id === id ? paneThread : readMainSessionState().thread?.id === id ? readMainSessionState().thread : null;
  if (current?.instanceId || current?.wslDistribution) return true;
  const cached: any = currentThreadDisplay();
  if (cached?.id === id && (cached.instanceId || cached.wslDistribution)) return true;
  const summary: any = sidebarSummaryForId(id);
  if (summary?.instanceId || summary?.wslDistribution) return true;
  // 多实例下若尚未拿到会话实例元数据，禁止猜默认实例发起目录请求，等待 /api/read/thread 返回真实归属后再探测。
  const enabledCount: any = availableSessionInstances().filter((instance: any) => instance.backend === backend && sessionInstanceEnabled(instance.id)).length;
  return enabledCount <= 1;
}
export function sessionInstanceEnabled(id?: any, preferences: any = appearance): any {
  const instance: any = availableSessionInstances().find((value: any) => value.id === id);
  // 未安装的本机默认槽位不得在侧栏筛选、新建会话或已启用实例列表中透出，即使历史共享设置里曾残留 true。
  if (instance?.installed === false) return false;
  if (preferences.sessionInstances && typeof preferences.sessionInstances === "object") return preferences.sessionInstances[id] === true;
  return !!instance?.legacyDefault && preferences.sessionTypes?.[instance.backend] === true;
}
export function enabledInstanceIds(): any {
  // 所有环境统一按实例开关决定列表入口，不按发行版名称筛选。
  return availableSessionInstances()
    .filter((instance: any) => sessionInstanceEnabled(instance.id))
    .map((instance: any) => instance.id);
}
export function migrateSessionInstances(preferences?: any, instances?: any): any {
  // 旧类型开关仅迁移到原默认实例；新发现的同类型实例与未安装默认槽位保持关闭，各实例允许全部关闭。
  if (preferences.sessionInstances && typeof preferences.sessionInstances === "object") return false;
  preferences.sessionInstances = Object.fromEntries(
    instances.map((instance: any) => [
      instance.id,
      instance.installed !== false && instance.legacyDefault === true && preferences.sessionTypes?.[instance.backend] === true,
    ]),
  );
  return true;
}
const claudeRecapDefaultWarnings = new Map<any, any>();
export function reportClaudeRecapDefaults(result?: any, scope?: any): any {
  const warnings: any = [];
  for (const value of Array.isArray(result.claudeRecapDefaults) ? result.claudeRecapDefaults : []) {
    if (typeof value?.instanceId !== "string") continue;
    const key: any = JSON.stringify([scope, value.instanceId]);
    const message: any = typeof value.error === "string" ? value.error : "";
    if (!message) {
      claudeRecapDefaultWarnings.delete(key);
      continue;
    }
    if (claudeRecapDefaultWarnings.get(key) === message) continue;
    claudeRecapDefaultWarnings.set(key, message);
    const label: any = result.instances?.find((instance: any) => instance.id === value.instanceId)?.label || value.instanceId;
    warnings.push(`${label} 的离开期间回顾未能默认关闭：${message}`);
  }
  if (warnings.length) notice(warnings.join("\n"), true);
}

export function buildInstanceSelectOption(instance?: any, { includeBackend = false }: any = {}): any {
  return {
    value: instance.id,
    ...(includeBackend ? { backend: instance.backend } : {}),
    label: instance.label,
    icon: ["codex", "claude", "antigravity"].includes(instance.backend) ? instance.backend : "allSessions",
  };
}

export function listSessionInstanceOptions({ requireReady = false, includeBackend = false, prependAll = false }: any = {}): any {
  // 用户要求类型与环境实例分别控制；未接通的执行适配器只在设置中展示，不能悄悄改投默认实例；
  // 未开启的实例不出现在筛选菜单中，“全部会话”也只涵盖已开启实例。
  const items: any = availableSessionInstances()
    .filter((instance: any) => (!requireReady || instance.ready) && sessionInstanceEnabled(instance.id))
    .map((instance: any) => buildInstanceSelectOption(instance, { includeBackend }));
  return prependAll ? [{ value: "all", label: "全部会话", icon: "allSessions" }, ...items] : items;
}
export function threadLocation(value?: any, instances?: readonly any[]): string {
  // 用户要求（2026-12-18 补充 Bug 6 / 对齐 baseline instances.js:145）：
  // 顶部项目路径前仅显示非本机 WSL 实例的实际发行版名（格式：`wsl-elves-us · E:\code\junes\test`），不拼接类型、“本机”或“WSL”标签；
  // 兼容 React sessionStore 实例目录（wslDistribution）与协议层目录（distribution）。
  const catalog = Array.isArray(instances) ? instances : availableSessionInstances();
  const matched = value?.instanceId ? catalog.find((instance: any) => instance?.id === value.instanceId) : null;
  const rawDist =
    (typeof value?.wslDistribution === "string" && value.wslDistribution.trim()) ||
    (typeof matched?.distribution === "string" && matched.distribution.trim()) ||
    (typeof matched?.wslDistribution === "string" && matched.wslDistribution.trim()) ||
    "";
  const cwd = typeof value?.cwd === "string" ? value.cwd.trim() : "";
  return [rawDist, cwd].filter(Boolean).join(" · ");
}
export function creationLocationText(instanceId: any = creationInstanceId, instances?: readonly any[]): string {
  // 用户要求新建会话顶部说明按所选实例是否为 WSL 调整：本机保留“在本机创建会话”，
  // WSL 实例按所属发行版展示“在 WSL（<发行版>）创建会话”（目录未补齐发行版前先回退“在 WSL 创建会话”）；
  // 按 v0.1.3 基线还原（UIP-0039 / UIP-0104）：兼容 React sessionStore 实例目录（wslDistribution）与协议层目录（distribution / environmentId），
  // 与 WorkspaceRootApp 顶栏副标题及 startNewChat、setCreationBackend 保持同步联动。
  const id = typeof instanceId === "string" ? instanceId : "";
  // 按 6072e9be6 恢复（LP-0155 C2-1297）：实例目录为空数组时回退 availableSessionInstances() 及 session.claudeWslDistribution，保持项目下拉长名换行不变。
  const catalog = Array.isArray(instances) && instances.length > 0 ? instances : availableSessionInstances();
  const instance = id ? catalog.find((item: any) => item?.id === id) : null;
  const rawDistribution =
    (typeof instance?.distribution === "string" && instance.distribution.trim()) ||
    (typeof instance?.wslDistribution === "string" && instance.wslDistribution.trim()) ||
    (id.startsWith("claude:wsl:") && typeof session?.claudeWslDistribution === "string" ? session.claudeWslDistribution.trim() : "");
  const distribution = typeof rawDistribution === "string" ? rawDistribution.trim() : "";
  const isWsl = Boolean(distribution) || (typeof instance?.environmentId === "string" && instance.environmentId.startsWith("wsl:")) || id.includes(":wsl:");
  if (!isWsl) return "在本机创建会话";
  return distribution ? `在 WSL（${distribution}）创建会话` : "在 WSL 创建会话";
}
