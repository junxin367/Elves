// 跨实例统一扩展设置页（MCP / Skills）共享弹窗状态、受守卫写操作、部分失败通知与剪贴板复制辅助模块。

import { showToast } from "@elves/ui";
import { useCallback, useMemo, useState } from "react";
import type { ExtensionAdapter, ExtensionMatrixInstanceWithRevision, ExtensionSyncReport, ImportExtensionItem } from "../adapter/extensionAdapter";
import { type ExtensionMatrixEntry, formatSyncReportSuffix } from "../model/extensionMatrixModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import {
  type ExtensionMatrixMutationContext,
  ExtensionMatrixShell,
  type ExtensionMatrixShellConfig,
  type ExtensionMatrixSnapshot,
} from "./ExtensionMatrixShell";

export interface ExtensionSectionBaseProps {
  bridge: SettingsRuntimeBridge;
  adapter: ExtensionAdapter;
  active?: boolean;
  className?: string;
}

export type ExtensionSectionModalState<TInspect> =
  | { kind: "none" }
  | {
      kind: "edit";
      mode: "create" | "edit";
      entry: ExtensionMatrixEntry | null;
      ctx: ExtensionMatrixMutationContext;
      instances: ExtensionMatrixInstanceWithRevision[];
      existingIds: Set<string>;
    }
  | {
      kind: "import";
      ctx: ExtensionMatrixMutationContext;
      discovered: unknown[];
      instances: ExtensionMatrixInstanceWithRevision[];
    }
  | ({ kind: "inspect" } & TInspect);

const EMPTY_INSTANCES: ExtensionMatrixInstanceWithRevision[] = [];
const EMPTY_DISCOVERED: unknown[] = [];
const EMPTY_EXISTING_IDS = new Set<string>();

export async function runGuardedExtensionMutation<T>(
  ctx: ExtensionMatrixMutationContext,
  options: {
    readonly conflictFallback: string;
    readonly scopeChangedMessage: string;
    readonly execute: (revs: { expectedRegistryRevision: string; expectedInstanceRevisions: Record<string, string> }) => Promise<T>;
  },
): Promise<T | null> {
  if (!ctx.canDesktopManage() || ctx.isConflictPending()) {
    throw new Error(ctx.getConflictMessage() || options.conflictFallback);
  }
  return ctx.runGuardedExclusiveMutation({
    scopeChangedMessage: options.scopeChangedMessage,
    execute: options.execute,
  });
}

export function showPartialSyncFailureToast(syncReport: ExtensionSyncReport | undefined, prefix: string): void {
  if (syncReport?.failed?.length) {
    showToast(`${prefix}${formatSyncReportSuffix(syncReport)}`, { variant: "danger" });
  }
}

export function useExtensionSaveAndImportHandlers<TDraft, TInspect>(params: {
  readonly modal: ExtensionSectionModalState<TInspect>;
  readonly upsert: (input: {
    mode: "create" | "edit";
    draft: TDraft;
    expectedRegistryRevision: string;
    expectedInstanceRevisions: Record<string, string>;
  }) => Promise<ExtensionMatrixSnapshot & { syncReport?: ExtensionSyncReport }>;
  readonly importItems: (input: {
    items: ImportExtensionItem[];
    expectedRegistryRevision: string;
    expectedInstanceRevisions: Record<string, string>;
  }) => Promise<ExtensionMatrixSnapshot & { syncReport?: ExtensionSyncReport; importedCount?: number }>;
  readonly formatSavePrefix: (mode: "create" | "edit", draft: TDraft) => string;
  readonly formatImportPrefix: (count: number) => string;
}) {
  const { modal, upsert, importItems, formatSavePrefix, formatImportPrefix } = params;

  const handleSave = useCallback(
    async ({ mode, draft }: { mode: "create" | "edit"; draft: TDraft }) => {
      if (modal.kind !== "edit") return;
      await runGuardedExtensionMutation(modal.ctx, {
        conflictFallback: "当前无法保存，请关闭弹窗并重新读取核对",
        scopeChangedMessage: "当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再保存",
        execute: async ({ expectedRegistryRevision, expectedInstanceRevisions }) => {
          const res = await upsert({ mode, draft, expectedRegistryRevision, expectedInstanceRevisions });
          modal.ctx.applyAndRender(res);
          // 用户要求（2026-12-10 & R24-Q1）：保存/添加成功后列表已有即时状态反馈，关闭正常信息通知，仅部分实例同步失败时保留异常通知。
          showPartialSyncFailureToast(res.syncReport, formatSavePrefix(mode, draft));
        },
      });
    },
    [formatSavePrefix, modal, upsert],
  );

  const handleImport = useCallback(
    async (items: ImportExtensionItem[]) => {
      if (modal.kind !== "import") return;
      await runGuardedExtensionMutation(modal.ctx, {
        conflictFallback: "当前无法导入，请关闭弹窗并重新读取核对",
        scopeChangedMessage: "当前访问权限或会话状态已变化，请关闭弹窗并重新读取后再导入",
        execute: async ({ expectedRegistryRevision, expectedInstanceRevisions }) => {
          const res = await importItems({ items, expectedRegistryRevision, expectedInstanceRevisions });
          modal.ctx.applyAndRender(res);
          // 用户要求（2026-12-10 & R24-Q1）：导入成功后弹窗关闭且列表即已刷新，不再弹出正常信息通知，仅部分同步失败时保留异常通知。
          const count = res.importedCount ?? items.length;
          showPartialSyncFailureToast(res.syncReport, formatImportPrefix(count));
        },
      });
    },
    [formatImportPrefix, importItems, modal],
  );

  return { handleSave, handleImport };
}

// 按 6072e9be6 恢复（LP-0690）：旧位置 assets/harness/features/settings/extension-modals-common.js:421-434；
// 检查 copyText 布尔返回值 ok，仅 ok === true 时提示成功，false 或异常时提示复制失败。
export function useCopyExtensionContent(bridge: SettingsRuntimeBridge, successMessage: string) {
  return useCallback(
    async (text: string) => {
      if (!text) return;
      try {
        const ok = await bridge.hostActions.copyText(text, { silent: true });
        if (ok === true) showToast(successMessage, { variant: "success" });
        else showToast("复制失败，请手动选中复制", { variant: "danger" });
      } catch {
        showToast("复制失败，请手动选中复制", { variant: "danger" });
      }
    },
    [bridge, successMessage],
  );
}

export function useExtensionSectionModals<TInspect>() {
  const [modal, setModal] = useState<ExtensionSectionModalState<TInspect>>({ kind: "none" });
  const closeModal = useCallback(() => setModal({ kind: "none" }), []);

  const openCreate = useCallback(
    (ctx: ExtensionMatrixMutationContext, payload: { instances: ExtensionMatrixInstanceWithRevision[]; existingIds: Set<string> }) => {
      setModal({ kind: "edit", mode: "create", entry: null, ctx, instances: payload.instances, existingIds: payload.existingIds });
    },
    [],
  );

  const openEdit = useCallback(
    (
      entry: ExtensionMatrixEntry,
      ctx: ExtensionMatrixMutationContext,
      payload: { instances: ExtensionMatrixInstanceWithRevision[]; existingIds: Set<string> },
    ) => {
      setModal({ kind: "edit", mode: "edit", entry, ctx, instances: payload.instances, existingIds: payload.existingIds });
    },
    [],
  );

  const openImport = useCallback(
    (ctx: ExtensionMatrixMutationContext, payload: { discovered: unknown[]; instances: ExtensionMatrixInstanceWithRevision[] }) => {
      setModal({ kind: "import", ctx, discovered: payload.discovered, instances: payload.instances });
    },
    [],
  );

  const openInspect = useCallback((inspectState: TInspect) => {
    setModal({ kind: "inspect", ...inspectState });
  }, []);

  const editModalCommon = useMemo(
    () => ({
      open: modal.kind === "edit",
      mode: modal.kind === "edit" ? modal.mode : ("create" as const),
      instances: modal.kind === "edit" ? modal.instances : EMPTY_INSTANCES,
      existingIds: modal.kind === "edit" ? modal.existingIds : EMPTY_EXISTING_IDS,
      onClose: closeModal,
    }),
    [closeModal, modal],
  );

  const importModalCommon = useMemo(
    () => ({
      open: modal.kind === "import",
      discovered: modal.kind === "import" ? modal.discovered : EMPTY_DISCOVERED,
      instances: modal.kind === "import" ? modal.instances : EMPTY_INSTANCES,
      onClose: closeModal,
    }),
    [closeModal, modal],
  );

  return {
    modal,
    closeModal,
    openCreate,
    openEdit,
    openImport,
    openInspect,
    editModalCommon,
    importModalCommon,
  };
}

export function ExtensionSectionMatrixView({
  bridge,
  adapter,
  config,
  active,
  className,
  onOpenCreate,
  onOpenEdit,
  onOpenImport,
  onOpenInspect,
}: ExtensionSectionBaseProps & {
  config: ExtensionMatrixShellConfig;
  onOpenCreate: (ctx: ExtensionMatrixMutationContext, payload: { instances: ExtensionMatrixInstanceWithRevision[]; existingIds: Set<string> }) => void;
  onOpenEdit: (
    entry: ExtensionMatrixEntry,
    ctx: ExtensionMatrixMutationContext,
    payload: { instances: ExtensionMatrixInstanceWithRevision[]; existingIds: Set<string> },
  ) => void;
  onOpenImport: (ctx: ExtensionMatrixMutationContext, payload: { discovered: unknown[]; instances: ExtensionMatrixInstanceWithRevision[] }) => void;
  onOpenInspect: (
    entry: ExtensionMatrixEntry,
    ctx: ExtensionMatrixMutationContext,
    payload: { instances: ExtensionMatrixInstanceWithRevision[]; canManage: boolean },
  ) => void;
}) {
  return (
    <ExtensionMatrixShell
      bridge={bridge}
      adapter={adapter}
      config={config}
      active={active}
      className={className}
      onOpenCreate={onOpenCreate}
      onOpenEdit={onOpenEdit}
      onOpenImport={onOpenImport}
      onOpenInspect={onOpenInspect}
    />
  );
}
