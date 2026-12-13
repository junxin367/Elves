// 设置 → 扩展 → MCP 跨实例统一管理独立页面（与会话命名、权限同级，由 features/appearance/dialog.js 挂载）。
//
// 用户特定要求与规范对齐：
// 1. 矩阵外壳、方案 B+ 恒定 48px 表头、零位移状态槽与按实例并发调度由 extension-settings-shell.js 统一提供；
// 2. 远程网页端严格脱敏（不显示命令/URL/env/headers/导入/新增/操作列/覆盖提示），仅允许切换已纳管开关；
// 3. 统一 MCP 数据包含凭据，仅保留按授权 scope 隔离的内存热缓存，严禁写入浏览器 IndexedDB/localStorage；
// 4. Windows ↔ WSL 跨系统命令由服务端自动适配，勾选 WSL 实例直接同步，不再拦截弹窗；
// 5. 用户要求（R24-Q1）：MCP 写操作对齐 Skills 静默成功策略，正常完成不再弹出信息通知，仅失败、冲突或部分同步失败保留异常通知。

import { createBadge } from "../../ui/badge.js";
import { createButton } from "../../ui/button.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { api } from "../api.js";
import { instanceDisplayLabel } from "./extension-matrix-model.js";
import { createExtensionHotCacheStore, formatSyncReportSuffix, mountExtensionMatrixSettings } from "./extension-settings-shell.js";
import { filterMcpServers, formatServerTargetPreview } from "./mcp-header-model.js";
import { openMcpEditModal, openMcpImportModal, openMcpPreviewModal } from "./mcp-modals.js";

const mcpHotCacheStore = createExtensionHotCacheStore({
  endpoint: "/api/settings/mcp",
  changeKey: "mcpChanged",
  desktopCapKey: "desktopMcpManagement",
  unifiedCapKey: "unifiedMcp",
});

function syncMcpServer(server, ctx) {
  if (!ctx.canDesktopManage() || ctx.isConflictPending()) {
    return Promise.reject(new Error(ctx.getConflictMessage() || "当前无法同步，请先重新读取核对"));
  }
  const expectedScope = ctx.currentScopeKey();
  return ctx.runGuardedExclusiveMutation({
    expectedScope,
    scopeChangedMessage: "当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再同步",
    execute: async ({ expectedRegistryRevision, expectedInstanceRevisions }) => {
      const res = await api("/api/settings/mcp", {
        action: "sync",
        id: server.id,
        expectedRegistryRevision,
        expectedInstanceRevisions,
      });
      ctx.applyAndRender(res);
      // 用户要求（R24-Q1）：同步正常完成不再弹出信息通知，仅部分实例同步失败时保留异常通知。
      if (res.syncReport?.failed?.length) {
        const suffix = formatSyncReportSuffix(res.syncReport);
        notice(`已将「${server.id}」统一配置同步至已开启实例${suffix}`, true);
      }
      return ctx.getItems().find(s => s.id === server.id) || null;
    },
  });
}

export function mountMcpSettings(host) {
  return mountExtensionMatrixSettings(host, {
    store: mcpHotCacheStore,
    rootClassName: "mcp-settings-root",
    snapshotItemsKey: "servers",
    itemPayloadKey: "server",
    includeInstanceRevisionsOnImport: true,
    title: "MCP",
    infoAriaLabel: "MCP 同步规则说明",
    infoTipTitle: "同步与覆盖规则",
    infoTipText:
      "勾选实例即将该 MCP 同步写入对应实例的用户级配置文件，取消勾选则从该实例移除并保留在 Elves 统一列表；项目、插件与组织策略继续由原生 CLI 管理。",
    subtitleNormal: "统一管理已接入实例的 MCP 服务，勾选对应实例即同步写入用户级配置。",
    subtitleRemote: "远程访问仅展示名称与实例开关，不传输命令、地址与凭据；编辑请在本机完成。",
    addButtonLabel: "添加 MCP",
    searchPlaceholder: "搜索名称、命令或地址",
    searchRemotePlaceholder: "搜索 MCP 名称或传输类型",
    searchAriaLabel: "搜索 MCP 服务",
    searchClearLabel: "清除 MCP 搜索",
    filterAriaLabel: "按开关状态筛选 MCP",
    overwriteNoteLabel: "同步将覆盖实例同名配置",
    overwriteNoteTipText: "勾选实例同步写入时，会覆盖该实例原生用户级配置中同名的 MCP 条目。",
    importReadOnlyTitle: "只读访问无法导入配置",
    addReadOnlyTitle: "只读访问无法添加 MCP",
    conflictActionTitle: "外部配置文件已变化，请先点击底部「重新读取」核对",
    importDotAriaLabel: count => `发现 ${count} 个未纳管的 MCP`,
    readOnlyBadgeTipText: "当前仅可查看各实例同步状态，无法新增、编辑或切换开关。",
    conflictBadgeLabel: "配置冲突",
    conflictBadgeTipTitle: "外部配置文件已变化",
    conflictBadgeDefaultTipText: "原生配置文件已在外部修改，请点击底部「重新读取」核对。",
    conflictDefaultMessage: "配置文件已在外部变化，请先重新读取核对。",
    remoteBadgeTipText: "远程访问不传输命令、地址、环境变量与 Header，仅允许切换已纳管实例开关。",
    footerConflictFallback: "实例原生配置文件已在外部变化，已暂停写入，请点击右侧「重新读取」核对。",
    footerDiscoveredText: count => `在各实例原生配置中发现 ${count} 个未纳管的 MCP，点击右上角「从实例导入」查看。`,
    footerNormalText: "同步写入已勾选实例的用户级配置，新会话生效；项目、插件与组织策略仍由原生 CLI 管理。",
    skeletonTagWidth: 38,
    nameColumnHeader: "名称",
    offlineCountSymbol: "—",
    busySpinnerLabel: "正在同步",
    editButtonLabel: "编辑配置",
    editConflictTip: "请先重新读取核对配置",
    inspectMenuLabel: "查看原生配置映射",
    deleteMenuLabel: "删除 MCP",
    importPartialUnit: "个 MCP 服务",
    unsupportedBatchPattern: /不支持的 MCP 操作类型/,
    unsupportedCapabilityError: "当前 Harness 服务版本暂不支持跨实例统一 MCP 管理，请更新服务后重试。",
    errorTitle: "无法读取统一 MCP 配置",
    readFailureShort: "读取统一 MCP 配置失败",
    readFailureFallback: "读取统一 MCP 配置失败，请稍后重试。",
    reloadFailureFallback: "重新读取统一 MCP 配置失败",
    toggleConflictFallback: inst => `${instanceDisplayLabel(inst)} 配置文件已在外部变化，已暂停写入，请点击右侧「重新读取」核对。`,
    toggleFailureFallback: "切换 MCP 开关失败，请重试",
    deleteFailureFallback: "删除 MCP 失败，请重试",
    emptyIcon: "network",
    noInstancesCountLabel: "0 个实例",
    noInstancesTitle: "暂无已接入的会话实例",
    noInstancesDescription: "请先在「设置 → 会话实例」安装或接入至少一个 Codex、Claude 或 Antigravity 实例后再管理统一 MCP。",
    zeroItemsCountLabel: "0 个 MCP",
    emptyTitle: "还没有统一纳管的 MCP 服务",
    emptyDescription: remote =>
      remote
        ? "请在 Elves 本机端导入或添加 MCP 服务，之后即可在远程端快速切换实例开关。"
        : "可以从已接入的 Codex、Claude、Antigravity 实例一键导入现有配置，或直接添加新的 MCP 服务并勾选生效实例。",
    buildEmptyActions: ({ openImport, openCreate }) => [
      createButton({
        label: "从实例导入",
        icon: icon("download"),
        variant: "secondary",
        size: "sm",
        onClick: openImport,
      }),
      createButton({
        label: "添加 MCP",
        icon: icon("plus"),
        variant: "primary",
        size: "sm",
        onClick: openCreate,
      }),
    ],
    filterItems: filterMcpServers,
    formatItemCount: (shown, total, filtered) => (filtered ? `匹配 ${shown} / ${total} 个 MCP` : `${total} 个 MCP`),
    noResultsTitle: "没有匹配的 MCP 服务",
    getItemLabel: server => server.id,
    getInstancePath: inst => inst.configPath,
    formatEnvGroupTip: group => `该环境下共 ${group.items.length} 个已接入实例`,
    formatInstanceHeaderTip: (inst, count, total) => {
      const sidebarNote = inst.hiddenInSidebar ? " · 侧栏已隐藏" : "";
      return inst.available ? `已开启 ${count} / ${total} 个 MCP${sidebarNote}` : `不可同步：${inst.error || "实例离线或配置文件不可访问"}`;
    },
    describeCellTooltip: (inst, { checked, remote, readOnly, conflictPending }) => {
      if (!inst.available) return inst.error || "实例不可同步";
      if (conflictPending) return "配置文件已在外部变化，请先重新读取核对";
      if (readOnly) return "当前为只读访问，无法修改开关";
      if (checked) {
        return remote ? "已开启 · 点击关闭同步" : `已开启 · 点击取消并从 ${inst.configPath || "原生配置"} 移除`;
      }
      return remote ? "已关闭 · 点击开启同步" : `已关闭 · 点击勾选并同步写入 ${inst.configPath || "原生配置"}`;
    },
    appendRowBadges: (mainLine, server) => {
      mainLine.append(createBadge({ label: server.transport, variant: "neutral", size: "sm", className: "mcp-badge-mono" }));
    },
    createRowSubline: (server, { remote, isMobile }) => {
      const preview = formatServerTargetPreview(server, remote);
      if (!preview) return null;
      const sub = element("div", "mcp-target-sub", preview);
      if (!isMobile) {
        sub.setAttribute("data-tip-title", server.id);
        sub.setAttribute("data-tip-mono", preview);
      }
      return sub;
    },
    openEditModal: ({ mode, item, instances, existingIds, returnFocus, onClose, onSave }) =>
      openMcpEditModal({
        mode,
        server: item,
        instances,
        existingIds,
        returnFocus,
        onClose,
        onSave,
      }),
    openImportModal: ({ discovered, instances, returnFocus, onClose, onImport }) =>
      openMcpImportModal({
        discovered,
        instances,
        returnFocus,
        onClose,
        onImport,
      }),
    openInspectModal: ({ item, instances, canManage, returnFocus, onClose, ctx }) =>
      openMcpPreviewModal({
        serverId: item.id,
        server: item,
        instances,
        hasWsl: instances.some(i => i.isWsl),
        canSync: canManage,
        onSync: () => syncMcpServer(item, ctx),
        returnFocus,
        onClose,
        fetchPreview: (id, wsl, signal) => api("/api/settings/mcp", { action: "preview", id, wsl }, undefined, signal),
      }),
    buildDeleteConfirm: (server, activeCount) => ({
      title: `删除 MCP「${server.id}」？`,
      description: activeCount > 0 ? `将永久删除并从 ${activeCount} 个已启用实例的配置中移除，无法撤销。` : "将永久删除此 MCP 配置，无法撤销。",
    }),
  });
}
