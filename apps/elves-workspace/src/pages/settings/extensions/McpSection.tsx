// 设置 → 扩展 → MCP 跨实例统一管理独立页面。用户特定要求与规范对齐：
// 1. 矩阵外壳、方案 B+ 恒定 48px 表头、零位移状态槽与按实例并发调度由 ExtensionMatrixShell 统一提供；
// 2. 远程网页端严格脱敏（不显示命令/URL/env/headers/导入/新增/操作列/覆盖提示），仅允许切换已纳管开关；
// 3. 统一 MCP 数据包含凭据，仅保留按授权 scope 隔离的内存热缓存，严禁写入浏览器 IndexedDB/localStorage；
// 4. Windows ↔ WSL 跨系统命令由服务端自动适配，勾选 WSL 实例直接同步，不再拦截弹窗；
// 5. 用户要求 Codex MCP 保留原生默认值语义且右侧只保留开关，不重复显示“已开启/已关闭”状态文案；
// 6. 用户要求（R24-Q1）：MCP 写操作对齐 Skills 静默成功策略，正常完成不再弹出信息通知，仅失败、冲突或部分同步失败保留异常通知。

import { Badge, Tooltip, showToast } from "@elves/ui";
import { useCallback, useState } from "react";
import type { ExtensionAdapter, ExtensionMatrixInstanceWithRevision, ImportExtensionItem } from "../adapter/extensionAdapter";
import { type ExtensionMatrixEntry, type McpDraftInput, formatMcpTargetPreview, formatSyncReportSuffix } from "../model/extensionMatrixModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import { type ExtensionMatrixMutationContext, ExtensionMatrixShell, type ExtensionMatrixShellConfig, RichTooltipContent } from "./ExtensionMatrixShell";
import { McpEditModal, McpImportModal, McpPreviewModal } from "./McpModals";

export interface McpSectionProps {
  bridge: SettingsRuntimeBridge;
  adapter: ExtensionAdapter;
  active?: boolean;
  className?: string;
}

type ModalState =
  | { kind: "none" }
  | {
      kind: "edit";
      mode: "create" | "edit";
      server: ExtensionMatrixEntry | null;
      ctx: ExtensionMatrixMutationContext;
      instances: ExtensionMatrixInstanceWithRevision[];
      existingIds: Set<string>;
    }
  | { kind: "import"; ctx: ExtensionMatrixMutationContext; discovered: unknown[]; instances: ExtensionMatrixInstanceWithRevision[] }
  | {
      kind: "preview";
      server: ExtensionMatrixEntry;
      ctx: ExtensionMatrixMutationContext;
      instances: ExtensionMatrixInstanceWithRevision[];
      canManage: boolean;
    };

const MCP_SHELL_CONFIG: ExtensionMatrixShellConfig = {
  kind: "mcp",
  infoTipTitle: "同步与覆盖规则",
  infoTipText: "勾选实例即将该 MCP 同步写入对应实例的用户级配置文件，取消勾选则从该实例移除并保留在 Elves 统一列表；项目、插件与组织策略继续由原生 CLI 管理。",
  subtitleNormal: "统一管理已接入实例的 MCP 服务，勾选对应实例即同步写入用户级配置。",
  subtitleRemote: "远程访问仅展示名称与实例开关，不传输命令、地址与凭据；编辑请在本机完成。",
  searchPlaceholder: "搜索名称、命令或地址",
  searchRemotePlaceholder: "搜索 MCP 名称或传输类型",
  overwriteNoteTipText: "勾选实例同步写入时，会覆盖该实例原生用户级配置中同名的 MCP 条目。",
  remoteBadgeTipText: "远程访问不传输命令、地址、环境变量与 Header，仅允许切换已纳管实例开关。",
  footerDiscoveredText: count => `在各实例原生配置中发现 ${count} 个未纳管的 MCP，点击右上角「从实例导入」查看。`,
  footerNormalText: "同步写入已勾选实例的用户级配置，新会话生效；项目、插件与组织策略仍由原生 CLI 管理。",
  noInstancesTitle: "暂无已接入的会话实例",
  noInstancesDescription: "请先在「设置 → 会话实例」安装或接入至少一个 Codex、Claude 或 Antigravity 实例后再管理统一 MCP。",
  emptyTitle: "还没有统一纳管的 MCP 服务",
  emptyDescription: remote =>
    remote
      ? "请在 Elves 本机端导入或添加 MCP 服务，之后即可在远程端快速切换实例开关。"
      : "可以从已接入的 Codex、Claude、Antigravity 实例一键导入现有配置，或直接添加新的 MCP 服务并勾选生效实例。",
  unsupportedCapabilityError: "当前 Harness 服务版本暂不支持跨实例统一 MCP 管理，请更新服务后重试。",
  formatEnvGroupTip: group => `该环境下共 ${group.items.length} 个已接入实例`,
  formatInstanceHeaderTip: (inst, count, total) => {
    const sidebarNote = inst.hiddenInSidebar ? " · 侧栏已隐藏" : "";
    return inst.available ? `已开启 ${count} / ${total} 个 MCP${sidebarNote}` : `不可同步：${inst.error || "实例离线或配置文件不可访问"}`;
  },
  describeCellTooltip: (inst, { checked, remote, readOnly, conflictPending }) => {
    if (!inst.available) return inst.error || "实例不可同步";
    if (conflictPending) return "配置文件已在外部变化，请先重新读取核对";
    if (readOnly) return "当前为只读访问，无法修改开关";
    if (checked) return remote ? "已开启 · 点击关闭同步" : `已开启 · 点击取消并从 ${inst.configPath || "原生配置"} 移除`;
    return remote ? "已关闭 · 点击开启同步" : `已关闭 · 点击勾选并同步写入 ${inst.configPath || "原生配置"}`;
  },
  renderRowBadges: item =>
    item.transport ? (
      <Badge variant="neutral" size="sm" className="h-[18px] shrink-0 rounded-[5px] px-[5px] font-mono leading-[16px]">
        {item.transport}
      </Badge>
    ) : null,
  renderRowSubline: (item, { remote, isMobile }) => {
    const preview = formatMcpTargetPreview(item, remote);
    if (!preview) return null;
    const line = (
      <div className="mt-[3px] truncate pl-[14px] font-mono text-[length:var(--control-font-size-sm,12px)] [line-height:normal] text-muted select-text">
        {preview}
      </div>
    );
    return isMobile ? (
      line
    ) : (
      <Tooltip delay={350} content={<RichTooltipContent title={item.id} mono={preview} />}>
        {line}
      </Tooltip>
    );
  },
  buildDeleteConfirm: (server, activeCount) => ({
    title: `删除 MCP「${server.id}」？`,
    description: activeCount > 0 ? `将永久删除并从 ${activeCount} 个已启用实例的配置中移除，无法撤销。` : "将永久删除此 MCP 配置，无法撤销。",
  }),
};

export function McpSection({ bridge, adapter, active = true, className }: McpSectionProps) {
  const [modal, setModal] = useState<ModalState>({ kind: "none" });
  const closeModal = useCallback(() => setModal({ kind: "none" }), []);

  const handleSave = useCallback(
    async ({ mode, draft }: { mode: "create" | "edit"; draft: McpDraftInput }) => {
      if (modal.kind !== "edit") return;
      const { ctx } = modal;
      if (!ctx.canDesktopManage() || ctx.isConflictPending()) {
        throw new Error(ctx.getConflictMessage() || "当前无法保存，请关闭弹窗并重新读取核对");
      }
      await ctx.runGuardedExclusiveMutation({
        scopeChangedMessage: "当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再保存",
        execute: async ({ expectedRegistryRevision, expectedInstanceRevisions }) => {
          const res = await adapter.upsertMcp({ mode, draft, expectedRegistryRevision, expectedInstanceRevisions });
          ctx.applyAndRender(res);
          // 用户要求（2026-12-10 & R24-Q1）：保存/添加成功后列表已有即时状态反馈，关闭正常信息通知，仅部分实例同步失败时保留异常通知。
          if (res.syncReport?.failed?.length) {
            const verb = mode === "edit" ? "保存" : "添加";
            showToast(`已${verb} MCP「${draft.id.trim()}」${formatSyncReportSuffix(res.syncReport)}`, { variant: "danger" });
          }
        },
      });
    },
    [adapter, modal],
  );

  const handleImport = useCallback(
    async (items: ImportExtensionItem[]) => {
      if (modal.kind !== "import") return;
      const { ctx } = modal;
      if (!ctx.canDesktopManage() || ctx.isConflictPending()) {
        throw new Error(ctx.getConflictMessage() || "当前无法导入，请关闭弹窗并重新读取核对");
      }
      await ctx.runGuardedExclusiveMutation({
        scopeChangedMessage: "当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再导入",
        execute: async ({ expectedRegistryRevision, expectedInstanceRevisions }) => {
          const res = await adapter.importMcp({ items, expectedRegistryRevision, expectedInstanceRevisions });
          ctx.applyAndRender(res);
          // 用户要求（2026-12-10 & R24-Q1）：导入成功后弹窗关闭且列表即已刷新，不再弹出正常信息通知，仅部分同步失败时保留异常通知。
          if (res.syncReport?.failed?.length) {
            const count = res.importedCount ?? items.length;
            showToast(`已导入 ${count} 个 MCP 服务${formatSyncReportSuffix(res.syncReport)}`, { variant: "danger" });
          }
        },
      });
    },
    [adapter, modal],
  );

  const handleSync = useCallback(
    async (server: ExtensionMatrixEntry): Promise<ExtensionMatrixEntry | null> => {
      if (modal.kind !== "preview") return null;
      const { ctx } = modal;
      if (!ctx.canDesktopManage() || ctx.isConflictPending()) {
        throw new Error(ctx.getConflictMessage() || "当前无法同步，请先重新读取核对");
      }
      return ctx.runGuardedExclusiveMutation({
        scopeChangedMessage: "当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再同步",
        execute: async ({ expectedRegistryRevision, expectedInstanceRevisions }) => {
          const res = await adapter.syncMcp({ id: server.id, expectedRegistryRevision, expectedInstanceRevisions });
          ctx.applyAndRender(res);
          // 用户要求（R24-Q1）：同步正常完成不再弹出信息通知，仅部分实例同步失败时保留异常通知。
          if (res.syncReport?.failed?.length) {
            showToast(`已将「${server.id}」统一配置同步至已开启实例${formatSyncReportSuffix(res.syncReport)}`, { variant: "danger" });
          }
          return ctx.getSnapshot()?.entries.find(s => s.id === server.id) ?? null;
        },
      });
    },
    [adapter, modal],
  );

  const handleCopySnippet = useCallback(
    async (text: string) => {
      if (!text) return;
      try {
        await bridge.hostActions.copyText(text, { silent: true });
        showToast("已复制原生配置片段", { variant: "success" });
      } catch {
        showToast("复制失败，请手动选中复制", { variant: "danger" });
      }
    },
    [bridge],
  );

  return (
    <>
      <ExtensionMatrixShell
        bridge={bridge}
        adapter={adapter}
        config={MCP_SHELL_CONFIG}
        active={active}
        className={className}
        onOpenCreate={(ctx, { instances, existingIds }) => setModal({ kind: "edit", mode: "create", server: null, ctx, instances, existingIds })}
        onOpenEdit={(server, ctx, { instances, existingIds }) => setModal({ kind: "edit", mode: "edit", server, ctx, instances, existingIds })}
        onOpenImport={(ctx, { discovered, instances }) => setModal({ kind: "import", ctx, discovered, instances })}
        onOpenInspect={(server, ctx, { instances, canManage }) => setModal({ kind: "preview", server, ctx, instances, canManage })}
      />

      <McpEditModal
        open={modal.kind === "edit"}
        mode={modal.kind === "edit" ? modal.mode : "create"}
        server={modal.kind === "edit" ? modal.server : null}
        instances={modal.kind === "edit" ? modal.instances : []}
        existingIds={modal.kind === "edit" ? modal.existingIds : new Set()}
        onSave={handleSave}
        onClose={closeModal}
      />

      <McpImportModal
        open={modal.kind === "import"}
        discovered={modal.kind === "import" ? modal.discovered : []}
        instances={modal.kind === "import" ? modal.instances : []}
        onImport={handleImport}
        onClose={closeModal}
      />

      <McpPreviewModal
        open={modal.kind === "preview"}
        server={modal.kind === "preview" ? modal.server : null}
        instances={modal.kind === "preview" ? modal.instances : []}
        canSync={modal.kind === "preview" ? modal.canManage : false}
        fetchPreview={adapter.previewMcp}
        onSync={handleSync}
        onCopy={handleCopySnippet}
        onClose={closeModal}
      />
    </>
  );
}
