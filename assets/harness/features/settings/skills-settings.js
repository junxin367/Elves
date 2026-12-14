// 设置 → 扩展 → Skills 跨实例统一管理独立页面（与 MCP、会话命名、权限同级，由 features/appearance/dialog.js 挂载）。
//
// 用户特定要求与规范对齐：
// 1. 矩阵外壳、方案 B+ 恒定 48px 表头、零位移状态槽与按实例并发调度由 extension-settings-shell.js 统一提供；
// 2. 用户要求（2026-12-07 & 2026-12-09）：唯一实体数据默认保存在 ~/.agents/skills/<id>/：
//    - 原生直读 ~/.agents/skills/ 的实例（本机 Codex、本机 Antigravity 及共享宿主机 .agents 的 WSL Antigravity）
//      均支持独立启停（分别通过 config.toml [[skills.config]] 与 skills.json 顶层 exclude），绝不锁定开关；
//    - 其余实例（本机/WSL Claude、独立 WSL Antigravity）通过目录链接接入（Windows Junction / WSL 软链），关闭仅移链不删源；
// 3. 写后自动失效并刷新输入区 `/` Skill 目录；
// 4. 用户要求设置里 Skills 图标统一为双层技能卡 skillCard（与左侧设置菜单及会话技能行保持一致）；
// 5. 用户要求（2026-12-10）：操作正常完成不再弹出信息通知，仅失败或目录冲突保留异常通知。

import { formatByteSize } from "../../format.js";
import { createBadge } from "../../ui/badge.js";
import { createButton } from "../../ui/button.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { refreshSkillCatalog } from "../../core/actions.js";
import { api } from "../api.js";
import { instanceDisplayLabel } from "./extension-matrix-model.js";
import { createExtensionHotCacheStore, mountExtensionMatrixSettings } from "./extension-settings-shell.js";
import { filterSkills } from "./skills-header-model.js";
import { openSkillDetailModal, openSkillEditModal, openSkillImportModal } from "./skills-modals.js";

const skillsHotCacheStore = createExtensionHotCacheStore({
  endpoint: "/api/settings/skills",
  changeKey: "skillsChanged",
  desktopCapKey: "desktopSkillsManagement",
  unifiedCapKey: "unifiedSkills",
});

function notifyComposerSkillsRefreshed() {
  try {
    void Promise.resolve(refreshSkillCatalog({ reload: true })).catch(() => {});
  } catch {}
}

export function mountSkillsSettings(host) {
  return mountExtensionMatrixSettings(host, {
    store: skillsHotCacheStore,
    rootClassName: "mcp-settings-root skills-settings-root",
    snapshotItemsKey: "skills",
    itemPayloadKey: "skill",
    includeInstanceRevisionsOnImport: false,
    title: "Skills",
    infoAriaLabel: "Skills 统一管理规则说明",
    infoTipTitle: "单一源目录与独立启停规则",
    infoTipText:
      "全部 Skill 唯一实体保存在 ~/.agents/skills/：原生直读该目录的实例（如本机 Codex、Antigravity 及共享该目录的 WSL Antigravity）通过各自原生配置（config.toml / skills.json）独立启停；其余实例通过软链接（Windows Junction / WSL 软链）按需启停，关闭均不删除源文件。",
    subtitleNormal: "统一管理已接入实例的用户级 Skills，勾选对应实例即同步写入并立即生效。",
    subtitleRemote: "远程访问仅展示已纳管 Skill 与实例开关，不传输本机路径与源码；编辑请在本机完成。",
    addButtonLabel: "添加 Skill",
    searchPlaceholder: "搜索名称、标识或说明",
    searchAriaLabel: "搜索 Skills",
    searchClearLabel: "清除 Skills 搜索",
    filterAriaLabel: "按开关状态筛选 Skills",
    overwriteNoteLabel: "同步将覆盖实例同名目录",
    overwriteNoteTipText: "勾选实例同步写入时，会覆盖该实例用户级 Skills 目录中同名的 Skill 目录。",
    importReadOnlyTitle: "只读访问无法导入",
    addReadOnlyTitle: "只读访问无法添加",
    conflictActionTitle: "外部 Skills 目录已变化，请先点击底部「重新读取」核对",
    importDotAriaLabel: count => `发现 ${count} 个未纳管或存在差异的 Skill`,
    readOnlyBadgeTipText: "当前仅可查看各实例 Skills 同步状态，无法新增、编辑或切换开关。",
    conflictBadgeLabel: "目录冲突",
    conflictBadgeTipTitle: "外部 Skills 目录已变化",
    conflictBadgeDefaultTipText: "实例 Skills 目录已在外部修改，请点击底部「重新读取」核对。",
    conflictDefaultMessage: "Skills 目录已在外部变化，请先重新读取核对。",
    remoteBadgeTipText: "远程访问不传输本机目录路径、SKILL.md 原文与未纳管目录，仅允许切换已纳管 Skill 开关。",
    footerConflictFallback: "实例 Skills 目录已在外部变化，已暂停写入，请点击右侧「重新读取」核对。",
    footerDiscoveredText: count => `在各实例用户目录中发现 ${count} 个未纳管或存在差异的 Skill，点击右上角「从实例导入」查看。`,
    footerNormalText: "同步写入已勾选实例的用户级 Skills 目录并刷新 / 菜单；项目、插件与组织策略 Skill 仍由原生 CLI 管理。",
    skeletonTagWidth: 46,
    nameColumnHeader: "Skill",
    offlineCountSymbol: "!",
    busySpinnerLabel: "正在更新开关状态",
    editButtonLabel: "编辑 Skill",
    editConflictTip: "请先重新读取核对目录",
    inspectMenuLabel: "查看 SKILL.md 与文件",
    deleteMenuLabel: "删除 Skill",
    importPartialUnit: "个 Skill",
    unsupportedBatchPattern: /不支持的 Skills 操作类型/,
    unsupportedCapabilityError: "当前 Harness 服务版本暂不支持跨实例统一 Skills 管理，请更新服务后重试。",
    errorTitle: "无法读取统一 Skills 配置",
    readFailureShort: "读取统一 Skills 配置失败",
    readFailureFallback: "读取统一 Skills 配置失败，请稍后重试。",
    reloadFailureFallback: "重新读取统一 Skills 配置失败",
    toggleConflictFallback: inst => `${instanceDisplayLabel(inst)} Skills 目录已在外部变化，已暂停写入，请点击右侧「重新读取」核对。`,
    toggleFailureFallback: "切换 Skill 开关失败，请重试",
    deleteFailureFallback: "删除 Skill 失败，请重试",
    // 用户要求设置里 Skills 图标统一为双层技能卡 skillCard（与左侧设置菜单及会话技能行保持一致）。
    emptyIcon: "skillCard",
    noInstancesCountLabel: "0 个 Skill",
    noInstancesTitle: "暂无可同步的会话实例",
    noInstancesDescription: "请先在「设置 → 会话实例」确认至少已安装并就绪 Codex、Claude 或 Antigravity 实例。",
    zeroItemsCountLabel: "0 个 Skill",
    emptyTitle: "还没有统一纳管的 Skill",
    emptyDescription: remote =>
      remote
        ? "请在 Elves 本机端导入或添加 Skill 到 ~/.agents/skills/，之后即可在远程端快速切换实例开关。"
        : "可以从已接入实例将独立目录汇入 ~/.agents/skills/，或直接新建 Skill。",
    buildEmptyActions: ({ discoveredCount, openImport, openCreate }) => {
      const actions = [];
      if (discoveredCount > 0) {
        actions.push(
          createButton({
            label: `从实例导入（${discoveredCount}）`,
            icon: icon("download"),
            variant: "primary",
            size: "sm",
            onClick: openImport,
          }),
        );
      }
      actions.push(
        createButton({
          label: "添加 Skill",
          icon: icon("plus"),
          variant: discoveredCount > 0 ? "secondary" : "primary",
          size: "sm",
          onClick: openCreate,
        }),
      );
      return actions;
    },
    filterItems: filterSkills,
    formatItemCount: (shown, total, filtered) => (filtered ? `匹配 ${shown} / ${total} 个 Skill` : `${total} 个 Skill`),
    noResultsTitle: "没有匹配的 Skill",
    getItemLabel: skill => skill.name || skill.id,
    getInstancePath: inst => inst.skillsDirPath,
    formatEnvGroupTip: group => group.items.map(i => i.name).join(" / "),
    formatInstanceHeaderTip: (inst, count, total) => {
      const tipLines = [];
      if (!inst.available) {
        tipLines.push(inst.error || "实例当前不可访问");
      } else if (inst.readsAgentsSkills) {
        const cfgName = inst.backend === "codex" ? "config.toml" : "skills.json";
        tipLines.push(`直读 ~/.agents/skills/ · 已开启 ${count} / ${total} 个 Skill（经 ${cfgName} 独立启停）`);
        if (inst.hiddenInSidebar) tipLines.push("侧边栏已隐藏，仍支持独立管理开关");
      } else {
        tipLines.push(`已链接开启 ${count} / ${total} 个 Skill`);
        if (inst.hiddenInSidebar) tipLines.push("侧边栏已隐藏，仍支持独立管理软链接");
      }
      return tipLines.join(" · ");
    },
    // 用户要求（2026-12-09）：即使实例直接读取 ~/.agents/skills/，也必须允许在矩阵中独立开关，不再因直读而锁定。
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
    appendRowBadges: (mainLine, skill, { isMobile }) => {
      if (!isMobile && skill.name && skill.name !== skill.id) {
        const idBadge = createBadge({ label: skill.id, variant: "neutral", size: "sm", className: "mcp-badge-mono skill-id-badge" });
        idBadge.setAttribute("data-tip-title", "Skill 目录标识");
        idBadge.setAttribute("data-tip-mono", skill.id);
        mainLine.append(idBadge);
      }
      if ((skill.fileCount || 1) > 1) {
        const filesBadge = createBadge({ label: `${skill.fileCount} 文件`, variant: "neutral", size: "sm" });
        if (!isMobile) {
          filesBadge.setAttribute("data-tip-title", `${skill.name || skill.id} 目录包`);
          filesBadge.setAttribute(
            "data-tip-text",
            `共 ${skill.fileCount} 个文件（${formatByteSize(skill.totalBytes || 0)}），保存在 ~/.agents/skills/ 并由各实例原生直读或软链接共享。`,
          );
        }
        mainLine.append(filesBadge);
      }
    },
    createRowSubline: (skill, { isMobile }) => {
      if (!skill.description) return null;
      const sub = element("div", "mcp-target-sub skill-desc-sub", skill.description);
      if (!isMobile) {
        sub.setAttribute("data-tip-title", skill.name || skill.id);
        sub.setAttribute("data-tip-text", skill.description);
      }
      return sub;
    },
    openEditModal: ({ mode, item, instances, existingIds, returnFocus, onClose, onSave }) =>
      openSkillEditModal({
        mode,
        skill: item,
        instances,
        existingIds,
        returnFocus,
        fetchDetail: (id, signal) => api("/api/settings/skills", { action: "detail", id }, undefined, signal),
        onClose,
        onSave,
      }),
    openImportModal: ({ discovered, instances, returnFocus, onClose, onImport }) =>
      openSkillImportModal({
        discovered,
        instances,
        returnFocus,
        onClose,
        onImport,
      }),
    openInspectModal: ({ item, returnFocus, onClose }) =>
      openSkillDetailModal({
        skill: item,
        returnFocus,
        onClose,
        fetchDetail: (id, signal) => api("/api/settings/skills", { action: "detail", id }, undefined, signal),
      }),
    buildDeleteConfirm: (skill, activeCount) => {
      const label = skill.name || skill.id;
      const description = skill.isExternalLink
        ? "仅移除此 Skill 的链接与实例引用，不会删除外部原始目录。"
        : activeCount > 0
          ? "将永久删除源目录（含附带文件）并移除各实例引用，无法撤销。"
          : "将永久删除此 Skill 源目录及附带文件，无法撤销。";
      return {
        title: `删除 Skill「${label}」？`,
        description,
      };
    },
    onAfterMutation: notifyComposerSkillsRefreshed,
  });
}
