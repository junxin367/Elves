// 设置 → 扩展 → Skills 跨实例统一管理独立页面。用户特定要求与规范对齐：
// 1. 矩阵外壳、方案 B+ 恒定 48px 表头、零位移状态槽与按实例并发调度由 ExtensionMatrixShell 统一提供；
// 2. 用户要求（2026-12-07 & 2026-12-09）：唯一实体数据默认保存在 ~/.agents/skills/<id>/：
//    - 原生直读 ~/.agents/skills/ 的实例（本机 Codex、本机 Antigravity 及共享宿主机 .agents 的 WSL Antigravity）均支持独立启停，绝不锁定开关；
//    - 其余实例通过目录链接接入（Windows Junction / WSL 软链），关闭仅移链不删源；
// 3. 写后自动失效并刷新输入区 `/` Skill 目录；
// 4. 用户要求设置里 Skills 图标统一为双层技能卡 skillCard（与左侧设置菜单及会话技能行保持一致）；
// 5. 用户要求（2026-12-10）：操作正常完成不再弹出信息通知，仅失败或目录冲突保留异常通知。

import { Badge, Tooltip, showToast } from "@elves/ui";
import { useCallback, useMemo, useState } from "react";
import { formatByteSize } from "../../../../../../assets/harness/format.js";
import type { ExtensionAdapter, ExtensionMatrixInstanceWithRevision, ImportExtensionItem } from "../adapter/extensionAdapter";
import { type ExtensionMatrixEntry, type SkillDraftInput, formatSyncReportSuffix } from "../model/extensionMatrixModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import { type ExtensionMatrixMutationContext, ExtensionMatrixShell, type ExtensionMatrixShellConfig, RichTooltipContent } from "./ExtensionMatrixShell";
import { SkillDetailModal, SkillEditModal, SkillImportModal } from "./SkillsModals";

export interface SkillsSectionProps {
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
      skill: ExtensionMatrixEntry | null;
      ctx: ExtensionMatrixMutationContext;
      instances: ExtensionMatrixInstanceWithRevision[];
      existingIds: Set<string>;
    }
  | { kind: "import"; ctx: ExtensionMatrixMutationContext; discovered: unknown[]; instances: ExtensionMatrixInstanceWithRevision[] }
  | { kind: "detail"; skill: ExtensionMatrixEntry };

function buildSkillsShellConfig(onAfterMutation: () => void): ExtensionMatrixShellConfig {
  return {
    kind: "skill",
    infoTipTitle: "单一源目录与独立启停规则",
    infoTipText:
      "全部 Skill 唯一实体保存在 ~/.agents/skills/：原生直读该目录的实例（如本机 Codex、Antigravity 及共享该目录的 WSL Antigravity）通过各自原生配置（config.toml / skills.json）独立启停；其余实例通过软链接（Windows Junction / WSL 软链）按需启停，关闭均不删除源文件。",
    subtitleNormal: "统一管理已接入实例的用户级 Skills，勾选对应实例即同步写入并立即生效。",
    subtitleRemote: "远程访问仅展示已纳管 Skill 与实例开关，不传输本机路径与源码；编辑请在本机完成。",
    searchPlaceholder: "搜索名称、标识或说明",
    overwriteNoteTipText: "勾选实例同步写入时，会覆盖该实例用户级 Skills 目录中同名的 Skill 目录。",
    remoteBadgeTipText: "远程访问不传输本机目录路径、SKILL.md 原文与未纳管目录，仅允许切换已纳管 Skill 开关。",
    footerDiscoveredText: count => `在各实例用户目录中发现 ${count} 个未纳管或存在差异的 Skill，点击右上角「从实例导入」查看。`,
    footerNormalText: "同步写入已勾选实例的用户级 Skills 目录并刷新 / 菜单；项目、插件与组织策略 Skill 仍由原生 CLI 管理。",
    noInstancesTitle: "暂无可同步的会话实例",
    noInstancesDescription: "请先在「设置 → 会话实例」确认至少已安装并就绪 Codex、Claude 或 Antigravity 实例。",
    emptyTitle: "还没有统一纳管的 Skill",
    emptyDescription: remote =>
      remote
        ? "请在 Elves 本机端导入或添加 Skill 到 ~/.agents/skills/，之后即可在远程端快速切换实例开关。"
        : "可以从已接入实例将独立目录汇入 ~/.agents/skills/，或直接新建 Skill。",
    unsupportedCapabilityError: "当前 Harness 服务版本暂不支持跨实例统一 Skills 管理，请更新服务后重试。",
    formatEnvGroupTip: group => group.items.map(i => i.name).join(" / "),
    formatInstanceHeaderTip: (inst, count, total) => {
      const lines: string[] = [];
      if (!inst.available) {
        lines.push(inst.error || "实例当前不可访问");
      } else if (inst.readsAgentsSkills) {
        const cfgName = inst.backend === "codex" ? "config.toml" : "skills.json";
        lines.push(`直读 ~/.agents/skills/ · 已开启 ${count} / ${total} 个 Skill（经 ${cfgName} 独立启停）`);
        if (inst.hiddenInSidebar) lines.push("侧边栏已隐藏，仍支持独立管理开关");
      } else {
        lines.push(`已链接开启 ${count} / ${total} 个 Skill`);
        if (inst.hiddenInSidebar) lines.push("侧边栏已隐藏，仍支持独立管理软链接");
      }
      return lines.join(" · ");
    },
    // 用户要求：即使实例直接读取 ~/.agents/skills/，也必须允许在矩阵中独立开关，绝不因直读而锁定。
    describeCellTooltip: (inst, { checked, remote, readOnly, conflictPending }) => {
      if (!inst.available) return inst.error || "实例不可访问";
      if (conflictPending) return "Skills 目录已在外部变化，请先重新读取核对";
      if (readOnly) return "当前为只读访问，无法修改开关";
      if (inst.readsAgentsSkills) {
        const isCodex = inst.backend === "codex";
        if (checked) {
          if (remote) return "已开启 · 点击关闭";
          return isCodex
            ? "已开启（直读 ~/.agents/skills/）· 点击在 config.toml 写入禁用项（不删除源文件）"
            : "已开启（直读 ~/.agents/skills/）· 点击在 skills.json 写入 exclude 关闭（不删除源文件）";
        }
        if (remote) return "已关闭 · 点击开启";
        return isCodex ? "已关闭（config.toml 已禁用）· 点击移除禁用项并开启" : "已关闭（skills.json 已排除）· 点击移除 exclude 并开启";
      }
      const linkKind = inst.isWsl ? "WSL 软链接" : "Junction 链接";
      if (checked) {
        if (remote) return "已开启 · 点击取消链接并关闭";
        return `已开启（${linkKind}）· 点击移除 ${inst.skillsDirPath || "目标目录"} 中的链接（保留源文件）`;
      }
      return remote ? "已关闭 · 点击建立软链接并开启" : `已关闭 · 点击在 ${inst.skillsDirPath || "目标目录"} 创建指向 ~/.agents/skills 的${linkKind}`;
    },
    renderRowBadges: (skill, { isMobile }) => (
      <>
        {!isMobile && skill.name && skill.name !== skill.id ? (
          <Tooltip delay={350} content={<RichTooltipContent title="Skill 目录标识" mono={skill.id} />}>
            <Badge variant="neutral" size="sm" className="h-[18px] max-w-[140px] shrink-0 truncate rounded-[5px] px-[5px] font-mono leading-[16px]">
              {skill.id}
            </Badge>
          </Tooltip>
        ) : null}
        {(skill.fileCount || 1) > 1 ? (
          isMobile ? (
            <Badge variant="neutral" size="sm" className="h-[18px] shrink-0 rounded-[5px] px-[5px] pb-[1px] leading-[16px]">
              {skill.fileCount} 文件
            </Badge>
          ) : (
            <Tooltip
              delay={350}
              content={
                <RichTooltipContent
                  title={`${skill.name || skill.id} 目录包`}
                  text={`共 ${skill.fileCount} 个文件（${formatByteSize(skill.totalBytes || 0)}），保存在 ~/.agents/skills/ 并由各实例原生直读或软链接共享。`}
                />
              }
            >
              <Badge variant="neutral" size="sm" className="h-[18px] shrink-0 rounded-[5px] px-[5px] pb-[1px] leading-[16px]">
                {skill.fileCount} 文件
              </Badge>
            </Tooltip>
          )
        ) : null}
      </>
    ),
    renderRowSubline: (skill, { isMobile }) => {
      if (!skill.description) return null;
      const line = (
        <div className="mt-[3px] truncate pl-[14px] text-[length:var(--control-font-size-sm,12px)] [line-height:normal] text-muted select-text">
          {skill.description}
        </div>
      );
      return isMobile ? (
        line
      ) : (
        <Tooltip delay={350} content={<RichTooltipContent title={skill.name || skill.id} text={skill.description} />}>
          {line}
        </Tooltip>
      );
    },
    buildDeleteConfirm: (skill, activeCount) => ({
      title: `删除 Skill「${skill.name || skill.id}」？`,
      description: skill.isExternalLink
        ? "仅移除此 Skill 的链接与实例引用，不会删除外部原始目录。"
        : activeCount > 0
          ? "将永久删除源目录（含附带文件）并移除各实例引用，无法撤销。"
          : "将永久删除此 Skill 源目录及附带文件，无法撤销。",
    }),
    onAfterMutation,
  };
}

export function SkillsSection({ bridge, adapter, active = true, className }: SkillsSectionProps) {
  const [modal, setModal] = useState<ModalState>({ kind: "none" });
  const closeModal = useCallback(() => setModal({ kind: "none" }), []);

  const refreshComposerSkills = useCallback(() => {
    try {
      void Promise.resolve(bridge.hostActions.refreshSkillCatalog({ reload: true })).catch(() => {});
    } catch {
      // 忽略宿主暂未实现目录刷新的非阻断异常。
    }
  }, [bridge]);

  const config = useMemo<ExtensionMatrixShellConfig>(() => buildSkillsShellConfig(refreshComposerSkills), [refreshComposerSkills]);

  const handleSave = useCallback(
    async ({ mode, draft }: { mode: "create" | "edit"; draft: SkillDraftInput }) => {
      if (modal.kind !== "edit") return;
      const { ctx } = modal;
      if (!ctx.canDesktopManage() || ctx.isConflictPending()) {
        throw new Error(ctx.getConflictMessage() || "当前无法保存，请关闭弹窗并重新读取核对");
      }
      await ctx.runGuardedExclusiveMutation({
        scopeChangedMessage: "当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再保存",
        execute: async ({ expectedRegistryRevision, expectedInstanceRevisions }) => {
          const res = await adapter.upsertSkill({ mode, draft, expectedRegistryRevision, expectedInstanceRevisions });
          ctx.applyAndRender(res);
          if (res.syncReport?.failed?.length) {
            const verb = mode === "edit" ? "保存" : "添加";
            showToast(`已${verb} Skill「${draft.name || draft.id}」${formatSyncReportSuffix(res.syncReport)}`, { variant: "danger" });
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
        execute: async ({ expectedRegistryRevision }) => {
          const res = await adapter.importSkills({ items, expectedRegistryRevision });
          ctx.applyAndRender(res);
          if (res.syncReport?.failed?.length) {
            const count = res.importedCount ?? items.length;
            showToast(`已导入 ${count} 个 Skill${formatSyncReportSuffix(res.syncReport)}`, { variant: "danger" });
          }
        },
      });
    },
    [adapter, modal],
  );

  const handleCopySkillMd = useCallback(
    async (text: string) => {
      if (!text) return;
      try {
        await bridge.hostActions.copyText(text, { silent: true });
        showToast("已复制 SKILL.md 原文", { variant: "success" });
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
        config={config}
        active={active}
        className={className}
        onOpenCreate={(ctx, { instances, existingIds }) => setModal({ kind: "edit", mode: "create", skill: null, ctx, instances, existingIds })}
        onOpenEdit={(skill, ctx, { instances, existingIds }) => setModal({ kind: "edit", mode: "edit", skill, ctx, instances, existingIds })}
        onOpenImport={(ctx, { discovered, instances }) => setModal({ kind: "import", ctx, discovered, instances })}
        onOpenInspect={skill => setModal({ kind: "detail", skill })}
      />

      <SkillEditModal
        open={modal.kind === "edit"}
        mode={modal.kind === "edit" ? modal.mode : "create"}
        skill={modal.kind === "edit" ? modal.skill : null}
        instances={modal.kind === "edit" ? modal.instances : []}
        existingIds={modal.kind === "edit" ? modal.existingIds : new Set()}
        fetchDetail={adapter.readSkillDetail}
        onSave={handleSave}
        onClose={closeModal}
      />

      <SkillImportModal
        open={modal.kind === "import"}
        discovered={modal.kind === "import" ? modal.discovered : []}
        instances={modal.kind === "import" ? modal.instances : []}
        onImport={handleImport}
        onClose={closeModal}
      />

      <SkillDetailModal
        open={modal.kind === "detail"}
        skill={modal.kind === "detail" ? modal.skill : null}
        fetchDetail={adapter.readSkillDetail}
        onCopy={handleCopySkillMd}
        onClose={closeModal}
      />
    </>
  );
}
