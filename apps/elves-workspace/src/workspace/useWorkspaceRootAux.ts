// WorkspaceRootApp 辅助状态与副作用封装：
// 将 Fast 模式、提示词优化、会话 Token 统计、Claude/AGY 额度、Skill 目录、新建会话项目分支、
// 排队撤回编辑与多源引用路由收口到独立模块，避免 WorkspaceRootApp 单函数持续膨胀。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type ComposerAttachmentRef,
  type ComposerMetricsSnapshot,
  type ConversationBackend,
  type FileMentionChip,
  type InlineQuoteChip,
  type InstanceQuotaSummary,
  type MessageQuoteSelectionPayload,
  type PromptComposerFastModeState,
  type PromptOptimizationSettings,
  type PromptOptimizationState,
  type QueueDisplayItem,
  type SkillChip,
  type SlashAutocompleteItem,
  type TopQuoteCard,
  routeQuoteForComposer,
} from "./conversation/index";
import type { DiffSelectionQuotePayload } from "../engines/diff/index";
import type { ReaderCodeQuotePayload, ReaderFileContextTarget } from "./reader/index";
import type { ApprovalController } from "./runtime/approvalController";
import type { ComposerController, ComposerDraftPayload } from "./runtime/composerController";
import type { RuntimeTransport } from "./runtime/runtimeTransport";
import { createQuoteCardFromMessage, readNonEmptyString } from "./workspaceViewProjectors";

export interface WorkspaceRootAuxParams {
  readonly ownerKey: string;
  readonly authenticated: boolean;
  readonly metricsActive: boolean;
  readonly isRunning: boolean;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly activeBackend: ConversationBackend;
  readonly activeInstanceId: string;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly draft: ComposerDraftPayload;
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
  readonly composer: ComposerController;
  readonly approval: ApprovalController;
  readonly transport: RuntimeTransport;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly saveSharedSettings?: (patch: Record<string, unknown>) => Promise<unknown>;
  readonly authScope?: string;
  readonly threadFastMode?: boolean;
  readonly threadMeta?: Readonly<Record<string, unknown>> | null;
}

export interface WorkspaceRootAuxState {
  readonly gitBranch: string | null;
  readonly slashItems: readonly SlashAutocompleteItem[];
  readonly loadingSkills: boolean;
  readonly fastMode: PromptComposerFastModeState | null;
  readonly onToggleFastMode: (nextEnabled: boolean) => void;
  readonly promptOptimization: PromptOptimizationState | null;
  readonly onTriggerPromptOptimization: () => void;
  readonly onCancelPromptOptimization: () => void;
  readonly onUndoPromptOptimization: () => void;
  readonly onSavePromptOptimizationSettings: (settings: PromptOptimizationSettings) => Promise<void>;
  readonly composerMetrics: ComposerMetricsSnapshot | null;
  readonly quotaSummary: InstanceQuotaSummary | null;
  readonly onQuotaRefresh: (opts: { readonly manual: boolean; readonly verifyAccount: boolean }) => void;
  readonly editingQueued: boolean;
  readonly queueInsertBeforeIds: readonly string[];
  readonly clearQueuedEditMeta: () => void;
  readonly handleWithdrawQueuedToDraft: (item: QueueDisplayItem) => Promise<void>;
  readonly handleQuoteMessage: (payload: MessageQuoteSelectionPayload) => void;
  readonly handleQuoteReaderCode: (quote: ReaderCodeQuotePayload) => void;
  readonly handleQuoteReaderDiff: (quote: DiffSelectionQuotePayload | null) => void;
  readonly handleQuoteReaderFileTarget: (target: ReaderFileContextTarget) => void;
  readonly permissionMode: string;
  readonly supportedPermissionModes: readonly string[] | null;
  readonly allowBypassPermission: boolean;
  readonly permissionPendingMode: string | null;
  readonly permissionEffectiveMode: string | null;
  readonly onPermissionModeChange: (mode: string) => void;
}

interface PermissionCatalogEntry {
  readonly scope: string;
  readonly modes: readonly string[];
  readonly defaultMode: string;
  readonly loadedAt: number;
  readonly error?: string;
}

const NEW_CHAT_PERMISSION_STORAGE_KEY = "elves-new-chat-permission-v1";
const PERMISSION_CATALOG_TTL_MS = 60_000;

function readStoredNewChatPermission(scope: string, instanceId: string): string | null {
  if (!instanceId || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(NEW_CHAT_PERMISSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const key = `${scope || "local"}::${instanceId}`;
    const value = parsed?.[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

function writeStoredNewChatPermission(scope: string, instanceId: string, mode: string): void {
  if (!instanceId || typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(NEW_CHAT_PERMISSION_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const next = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...parsed } : {};
    next[`${scope || "local"}::${instanceId}`] = mode;
    window.localStorage.setItem(NEW_CHAT_PERMISSION_STORAGE_KEY, JSON.stringify(next));
  } catch {}
}

function readStringArray(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items.length > 0 ? items : null;
}

function sameClaudePermissionMode(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return (a === "default" || a === "manual") && (b === "default" || b === "manual");
}

function hydrateWithdrawnDraft(raw: Readonly<Record<string, unknown>>): Partial<ComposerDraftPayload> {
  const prompt = readNonEmptyString(raw.prompt) ?? readNonEmptyString(raw.text) ?? "";
  const fileMentions = Array.isArray(raw.fileMentions) ? (raw.fileMentions as FileMentionChip[]) : [];
  const skills = Array.isArray(raw.skills) ? (raw.skills as SkillChip[]) : [];
  const rawQuotes = Array.isArray(raw.quotedReferences) ? raw.quotedReferences : Array.isArray(raw.quotes) ? raw.quotes : [];
  const quotes: TopQuoteCard[] = [];
  const inlineQuotes: InlineQuoteChip[] = [];
  for (let i = 0; i < rawQuotes.length; i++) {
    const q = rawQuotes[i] as Record<string, unknown> | null;
    if (!q || typeof q !== "object") continue;
    const id = readNonEmptyString(q.id) ?? `withdrawn-q-${i}`;
    const text = readNonEmptyString(q.text) ?? readNonEmptyString(q.preview) ?? "";
    if (q.placement === "inline") {
      inlineQuotes.push({ id, kind: q.kind === "code" ? "code" : "message", text, role: readNonEmptyString(q.role) });
    } else {
      const kind: TopQuoteCard["kind"] =
        q.kind === "diff" || q.kind === "file" || q.kind === "code" || q.kind === "doc" || q.kind === "workspaceFile" ? q.kind : "message";
      quotes.push({
        id,
        kind,
        text,
        title: readNonEmptyString(q.title),
        sourcePath: readNonEmptyString(q.sourcePath) ?? readNonEmptyString(q.path),
        lineRange: readNonEmptyString(q.lineRange),
      });
    }
  }
  const attachments: ComposerAttachmentRef[] = [];
  const rawFiles = Array.isArray(raw.attachments) ? raw.attachments : Array.isArray(raw.fileAttachments) ? raw.fileAttachments : [];
  for (let i = 0; i < rawFiles.length; i++) {
    const f = rawFiles[i] as Record<string, unknown> | null;
    if (!f || typeof f !== "object") continue;
    const kind = f.kind === "image" || f.kind === "video" || f.kind === "folder" ? f.kind : "file";
    attachments.push({
      id: readNonEmptyString(f.id) ?? `withdrawn-att-${i}`,
      kind,
      name: readNonEmptyString(f.name) ?? "附件",
      path: readNonEmptyString(f.path),
      previewUrl: readNonEmptyString(f.previewUrl) ?? readNonEmptyString(f.url),
      mime: readNonEmptyString(f.mime),
    });
  }
  return { text: prompt, fileMentions, skills, quotes, inlineQuotes, attachments };
}

function useCurrentSessionMetrics(params: WorkspaceRootAuxParams) {
  const { activeBackend, activeInstanceId, authScope, selectedThreadId, threadMeta, transport, isRunning, metricsActive } = params;
  const [metrics, setMetrics] = useState<ComposerMetricsSnapshot | null>(null);
  const threadId =
    params.authenticated &&
    params.capabilities.sessionMetrics === true &&
    !params.creating &&
    threadMeta?.id === selectedThreadId &&
    threadMeta?.viewKind !== "subagent" &&
    !threadMeta?.sideThreadClosed &&
    activeInstanceId &&
    (threadMeta?.instanceId || threadMeta?.backend)
      ? selectedThreadId
      : null;
  useEffect(() => setMetrics(null), [activeBackend, activeInstanceId, authScope, threadId]);

  useEffect(() => {
    if (!metricsActive || !threadId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    // AGY 的自动压缩由当前会话增量统计发现并推送 tokenUsage；累计统计本身不能用作圆环占用。
    // 仅前台串行读取，执行中 2 秒、空闲 15 秒。轮次结束切换间隔时立即补读。
    const refresh = async () => {
      clearTimeout(timer);
      pending?.abort();
      if (document.hidden) return;
      const controller = new AbortController();
      pending = controller;
      try {
        const res = await transport.request<Record<string, unknown>>("/api/read/sessionMetrics", {
          method: "POST",
          body: { threadId, backend: activeBackend, instanceId: activeInstanceId },
          signal: controller.signal,
        });
        if (controller.signal.aborted || !res || (res.threadId && res.threadId !== threadId)) return;
        if (res.metrics && typeof res.metrics === "object") setMetrics(res.metrics as ComposerMetricsSnapshot);
        else if (typeof res.totalTokens === "number" && res.totalTokens > 0) setMetrics({ totalTokens: res.totalTokens });
      } catch {
        // 统计暂不可用时保留同会话上次实测值，不阻塞正文。
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, isRunning ? 2_000 : 15_000);
      }
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      clearTimeout(timer);
      pending?.abort();
    };
  }, [activeBackend, activeInstanceId, authScope, isRunning, metricsActive, threadId, transport]);
  return metrics;
}

export function useWorkspaceRootAux(params: WorkspaceRootAuxParams): WorkspaceRootAuxState {
  const {
    ownerKey,
    authenticated,
    creating,
    selectedThreadId,
    selectedProjectId,
    activeBackend,
    activeInstanceId,
    capabilities,
    draft,
    updateDraft,
    composer,
    approval,
    transport,
    showNotice,
    saveSharedSettings,
    authScope = "local",
    threadFastMode,
    threadMeta,
  } = params;

  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [slashItems, setSlashItems] = useState<readonly SlashAutocompleteItem[]>([]);
  const [loadingSkills, setLoadingSkills] = useState(false);
  const [fastEnabled, setFastEnabled] = useState(false);
  const [fastLoading, setFastLoading] = useState(false);
  const [optState, setOptState] = useState<{
    status: "idle" | "loading" | "optimized";
    requestId: string | null;
    originalText: string | null;
    optimizedText: string | null;
  }>({ status: "idle", requestId: null, originalText: null, optimizedText: null });
  const composerMetrics = useCurrentSessionMetrics(params);
  const [quotaSummary, setQuotaSummary] = useState<InstanceQuotaSummary | null>(null);
  const [editingQueued, setEditingQueued] = useState(false);
  const [queueInsertBeforeIds, setQueueInsertBeforeIds] = useState<readonly string[]>([]);
  const [permissionCatalogs, setPermissionCatalogs] = useState<Readonly<Record<string, PermissionCatalogEntry>>>({});
  const [permissionMode, setPermissionMode] = useState("configured");
  const permissionCatalogsRef = useRef(permissionCatalogs);
  permissionCatalogsRef.current = permissionCatalogs;
  const permissionSavingRef = useRef<Set<string>>(new Set());

  const sessionPermissionsEnabled = capabilities.sessionPermissions === true;
  const threadPermissionMode = readNonEmptyString(threadMeta?.permissionMode);

  // 对齐 6072e9be6 features/composer/permissions.js：按实例读取 Claude/AGY 权限目录（60 秒缓存，授权变更不复用旧能力）。
  useEffect(() => {
    if (!authenticated || !sessionPermissionsEnabled || !activeInstanceId) return;
    if (activeBackend !== "claude" && activeBackend !== "antigravity") return;
    const cached = permissionCatalogsRef.current[activeInstanceId];
    if (cached && cached.scope === authScope && !cached.error && Date.now() - cached.loadedAt < PERMISSION_CATALOG_TTL_MS) return;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let cancelled = false;
    void composer
      .loadPermissions(activeInstanceId, controller?.signal)
      .then(result => {
        if (cancelled) return;
        const modes = readStringArray(result?.supportedModes) ?? [];
        const settings =
          result?.settings && typeof result.settings === "object" && !Array.isArray(result.settings) ? (result.settings as Record<string, unknown>) : null;
        const defaultMode = readNonEmptyString(settings?.defaultMode) ?? readNonEmptyString(result?.defaultMode) ?? "";
        setPermissionCatalogs(prev => ({
          ...prev,
          [activeInstanceId]: { scope: authScope, modes, defaultMode, loadedAt: Date.now() },
        }));
      })
      .catch(error => {
        if (cancelled || (error instanceof Error && error.name === "AbortError")) return;
        const message = error instanceof Error ? error.message : "读取实例权限失败";
        setPermissionCatalogs(prev => ({
          ...prev,
          [activeInstanceId]: { scope: authScope, modes: [], defaultMode: "", loadedAt: Date.now(), error: message },
        }));
      });
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [activeBackend, activeInstanceId, authScope, authenticated, composer, sessionPermissionsEnabled]);

  const activePermissionCatalog = useMemo(() => {
    const entry = activeInstanceId ? permissionCatalogs[activeInstanceId] : undefined;
    return entry && entry.scope === authScope ? entry : null;
  }, [activeInstanceId, authScope, permissionCatalogs]);

  // 同步当前会话/新建态权限模式：新建态按实例记住上次选择，无记忆时继承实例默认权限设置（不修改原生全局配置）。
  useEffect(() => {
    if (!creating && threadPermissionMode) {
      setPermissionMode(threadPermissionMode);
      return;
    }
    if (creating) {
      const stored = readStoredNewChatPermission(authScope, activeInstanceId);
      if (stored) {
        setPermissionMode(stored);
        return;
      }
      if (activeBackend === "codex") {
        setPermissionMode("configured");
      } else {
        setPermissionMode(activePermissionCatalog?.defaultMode || "default");
      }
      return;
    }
    setPermissionMode(activeBackend === "codex" ? "configured" : activePermissionCatalog?.defaultMode || "default");
  }, [activeBackend, activeInstanceId, activePermissionCatalog?.defaultMode, authScope, creating, selectedThreadId, threadPermissionMode]);

  const permissionDerived = useMemo(() => {
    const runtimeModes = readStringArray(threadMeta?.permissionModes);
    const nativeSettings =
      threadMeta?.nativeSettings && typeof threadMeta.nativeSettings === "object" && !Array.isArray(threadMeta.nativeSettings)
        ? (threadMeta.nativeSettings as Record<string, unknown>)
        : null;
    const nativePermission = readNonEmptyString(nativeSettings?.permissionMode) ?? null;
    const changesObj =
      nativeSettings?.changes && typeof nativeSettings.changes === "object" && !Array.isArray(nativeSettings.changes)
        ? (nativeSettings.changes as Record<string, unknown>)
        : null;
    const changeRec =
      changesObj?.permissionMode && typeof changesObj.permissionMode === "object" && !Array.isArray(changesObj.permissionMode)
        ? (changesObj.permissionMode as Record<string, unknown>)
        : null;

    let supportedModes: readonly string[] | null = null;
    if (activeBackend === "antigravity") {
      supportedModes = !creating && runtimeModes ? runtimeModes : activePermissionCatalog?.modes.length ? activePermissionCatalog.modes : null;
    } else if (activeBackend === "claude") {
      const catalogModes = activePermissionCatalog?.modes.length ? activePermissionCatalog.modes : null;
      if (!creating && catalogModes) {
        const effectiveRuntime = runtimeModes ?? ["default", "manual", "acceptEdits", "plan"];
        const instanceAllowsBypass = activePermissionCatalog?.defaultMode === "bypassPermissions";
        supportedModes = catalogModes.filter(
          mode =>
            effectiveRuntime.includes(mode) ||
            (instanceAllowsBypass && mode === "bypassPermissions") ||
            ((mode === "default" || mode === "manual") && effectiveRuntime.some(v => v === "default" || v === "manual")),
        );
      } else {
        supportedModes = catalogModes;
      }
    }

    const allowBypass =
      activeBackend !== "claude"
        ? true
        : !supportedModes
          ? true
          : supportedModes.includes("bypassPermissions") || activePermissionCatalog?.defaultMode === "bypassPermissions";

    const desiredPermission = permissionMode === "configured" ? activePermissionCatalog?.defaultMode || null : permissionMode;
    const isPending =
      activeBackend === "claude" &&
      !creating &&
      readNonEmptyString(changeRec?.requested) === permissionMode &&
      readNonEmptyString(changeRec?.state) === "pending" &&
      !sameClaudePermissionMode(nativePermission, desiredPermission);

    return {
      supportedPermissionModes: supportedModes,
      allowBypassPermission: allowBypass,
      permissionPendingMode: isPending ? permissionMode : null,
      permissionEffectiveMode: isPending ? nativePermission : null,
    };
  }, [activeBackend, activePermissionCatalog, creating, permissionMode, threadMeta]);

  const onPermissionModeChange = useCallback(
    (nextMode: string) => {
      if (!nextMode) return;
      if (creating) {
        setPermissionMode(nextMode);
        writeStoredNewChatPermission(authScope, activeInstanceId, nextMode);
        return;
      }
      if (!selectedThreadId || !activeInstanceId) {
        setPermissionMode(nextMode);
        return;
      }
      if (permissionSavingRef.current.has(selectedThreadId)) return;
      const previousMode = permissionMode;
      permissionSavingRef.current.add(selectedThreadId);
      setPermissionMode(nextMode);
      void composer
        .setThreadPermissionMode(selectedThreadId, activeInstanceId, nextMode)
        .then(result => {
          showNotice(
            result.appliesTo === "immediate"
              ? "会话权限已生效。"
              : result.permissionPending === true
                ? "权限选择已保存，等待原生可安全切换时生效；当前会话可继续使用。"
                : "已保存，仅本会话的后续新轮次使用所选权限。",
          );
        })
        .catch(error => {
          setPermissionMode(previousMode);
          showNotice(error instanceof Error ? error.message : "保存会话权限失败", true);
        })
        .finally(() => {
          permissionSavingRef.current.delete(selectedThreadId);
        });
    },
    [activeInstanceId, authScope, composer, creating, permissionMode, selectedThreadId, showNotice],
  );

  useEffect(() => {
    setFastEnabled(threadFastMode === true);
  }, [selectedThreadId, threadFastMode]);

  // N-06：新建会话切换项目时拉取当前项目 Git 分支
  useEffect(() => {
    if (!authenticated || !creating || !selectedProjectId) {
      setGitBranch(null);
      return;
    }
    let cancelled = false;
    void transport
      .request<Record<string, unknown>>("/api/workspace/context", { method: "POST", body: { projectId: selectedProjectId } })
      .then(res => {
        if (cancelled) return;
        const git = res?.git as Record<string, unknown> | undefined;
        const branch = readNonEmptyString(git?.branch) ?? readNonEmptyString(res?.branch) ?? null;
        setGitBranch(branch);
      })
      .catch(() => {
        if (!cancelled) setGitBranch(null);
      });
    return () => {
      cancelled = true;
    };
  }, [authenticated, creating, selectedProjectId, transport]);

  // 加载当前实例/项目/会话的 Skills 目录供 `/` 补全使用
  useEffect(() => {
    if (!authenticated || !activeInstanceId) {
      setSlashItems([]);
      return;
    }
    let cancelled = false;
    setLoadingSkills(true);
    void composer
      .loadSkills({
        backend: activeBackend,
        instanceId: activeInstanceId,
        threadId: creating ? undefined : (selectedThreadId ?? undefined),
        projectId: creating ? (selectedProjectId ?? undefined) : undefined,
      })
      .then(snap => {
        if (cancelled) return;
        const items: SlashAutocompleteItem[] = (snap.skills ?? []).map(skill => ({
          id: `skill:${skill.name}:${skill.path}`,
          kind: "skill",
          name: skill.name,
          description: skill.description || "",
          path: skill.path,
        }));
        setSlashItems(items);
      })
      .catch(() => {
        if (!cancelled) setSlashItems([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingSkills(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeBackend, activeInstanceId, authenticated, composer, creating, selectedProjectId, selectedThreadId]);

  // 读取 Claude / Antigravity 订阅额度（C-15）
  const loadQuota = useCallback(
    (opts?: { readonly manual?: boolean; readonly verifyAccount?: boolean }) => {
      if (!authenticated || (activeBackend !== "claude" && activeBackend !== "antigravity") || !activeInstanceId) {
        setQuotaSummary(null);
        return;
      }
      const allowed = activeBackend === "claude" ? capabilities.claudeSubscriptionUsage === true : capabilities.antigravityUsage === true;
      if (!allowed) {
        setQuotaSummary(null);
        return;
      }
      void composer
        .loadQuotaUsage({
          backend: activeBackend,
          instanceId: activeInstanceId,
          manualRefresh: opts?.manual === true,
          verifyAccount: opts?.verifyAccount === true,
        })
        .then(snap => {
          if (!snap || !snap.usage) {
            setQuotaSummary(null);
            return;
          }
          const usage = snap.usage;
          const profile = snap.profile ?? {};
          const windows: NonNullable<InstanceQuotaSummary["windows"]>[number][] = [];
          const fiveHour = usage.fiveHour as Record<string, unknown> | undefined;
          const sevenDay = usage.sevenDay as Record<string, unknown> | undefined;
          if (fiveHour && typeof fiveHour.usedPercent === "number") {
            windows.push({
              key: "fiveHour",
              short: "5h",
              label: "5 小时",
              usedPercent: fiveHour.usedPercent,
              remainingPercent: typeof fiveHour.remainingPercent === "number" ? fiveHour.remainingPercent : Math.max(0, 100 - fiveHour.usedPercent),
              resetAtMs: typeof fiveHour.resetAtMs === "number" ? fiveHour.resetAtMs : null,
            });
          }
          if (sevenDay && typeof sevenDay.usedPercent === "number") {
            windows.push({
              key: "sevenDay",
              short: "7d",
              label: "7 天",
              usedPercent: sevenDay.usedPercent,
              remainingPercent: typeof sevenDay.remainingPercent === "number" ? sevenDay.remainingPercent : Math.max(0, 100 - sevenDay.usedPercent),
              resetAtMs: typeof sevenDay.resetAtMs === "number" ? sevenDay.resetAtMs : null,
            });
          }
          setQuotaSummary({
            backend: activeBackend,
            accountEmail: readNonEmptyString(profile.email) ?? readNonEmptyString(usage.accountEmail),
            subscriptionLabel: readNonEmptyString(profile.plan) ?? readNonEmptyString(usage.subscriptionLabel),
            windows: windows.length > 0 ? windows : undefined,
            observedAtMs: snap.checkedAt,
            refreshing: snap.refreshing,
          });
        })
        .catch(() => {});
    },
    [activeBackend, activeInstanceId, authenticated, capabilities.antigravityUsage, capabilities.claudeSubscriptionUsage, composer],
  );

  useEffect(() => {
    loadQuota();
  }, [loadQuota]);

  const onToggleFastMode = useCallback(
    (nextEnabled: boolean) => {
      setFastEnabled(nextEnabled);
      if (creating || !selectedThreadId) return;
      setFastLoading(true);
      void transport
        .request("/api/action/setFastMode", { method: "POST", body: { threadId: selectedThreadId, fastMode: nextEnabled } })
        .catch(err => {
          setFastEnabled(!nextEnabled);
          showNotice(err instanceof Error ? err.message : "切换 Fast 模式失败", true);
        })
        .finally(() => setFastLoading(false));
    },
    [creating, selectedThreadId, showNotice, transport],
  );

  const onTriggerPromptOptimization = useCallback(() => {
    const raw = draft.text.trim();
    if (!raw || optState.status === "loading") return;
    setOptState({ status: "loading", requestId: null, originalText: draft.text, optimizedText: null });
    void composer
      .optimizePrompt({ input: raw })
      .then(res => {
        if (res.status === "completed" && res.text) {
          setOptState({ status: "optimized", requestId: res.requestId || null, originalText: draft.text, optimizedText: res.text });
          updateDraft(prev => ({ ...prev, text: res.text! }));
        } else {
          setOptState({ status: "idle", requestId: null, originalText: null, optimizedText: null });
          if (res.message) showNotice(res.message, true);
        }
      })
      .catch(err => {
        setOptState({ status: "idle", requestId: null, originalText: null, optimizedText: null });
        showNotice(err instanceof Error ? err.message : "提示词优化失败", true);
      });
  }, [composer, draft.text, optState.status, showNotice, updateDraft]);

  const onCancelPromptOptimization = useCallback(() => {
    if (optState.requestId) void composer.cancelPromptOptimization(optState.requestId).catch(() => {});
    setOptState({ status: "idle", requestId: null, originalText: null, optimizedText: null });
  }, [composer, optState.requestId]);

  const onUndoPromptOptimization = useCallback(() => {
    if (optState.originalText !== null) updateDraft(prev => ({ ...prev, text: optState.originalText! }));
    setOptState({ status: "idle", requestId: null, originalText: null, optimizedText: null });
  }, [optState.originalText, updateDraft]);

  const onSavePromptOptimizationSettings = useCallback(
    async (settings: PromptOptimizationSettings) => {
      if (!saveSharedSettings) return;
      await saveSharedSettings({ promptOptimization: settings });
      showNotice("已保存提示词优化设置。");
    },
    [saveSharedSettings, showNotice],
  );

  const clearQueuedEditMeta = useCallback(() => {
    setEditingQueued(false);
    setQueueInsertBeforeIds([]);
  }, []);

  const handleWithdrawQueuedToDraft = useCallback(
    async (item: QueueDisplayItem) => {
      if (!selectedThreadId) return;
      const res = await approval.withdrawQueuedMessageToDraft(ownerKey, selectedThreadId, item.id);
      if (res.status !== "completed") {
        if (res.error) showNotice(res.error, true);
        return;
      }
      const hydrated = res.withdrawnDraft ? hydrateWithdrawnDraft(res.withdrawnDraft) : { text: item.prompt };
      updateDraft(prev => ({ ...prev, ...hydrated }));
      setEditingQueued(true);
      setQueueInsertBeforeIds(res.queueInsertBeforeIds ?? []);
    },
    [approval, ownerKey, selectedThreadId, showNotice, updateDraft],
  );

  // D-Quote：短正文选区路由为行内 .inline-quote 胶囊，长正文/文件/Diff 走顶部引用栏
  const handleQuoteMessage = useCallback(
    (payload: MessageQuoteSelectionPayload) => {
      const card = createQuoteCardFromMessage(payload.message, payload.selectedText, selectedThreadId, payload);
      const routed = routeQuoteForComposer(card);
      if (routed.placement === "inline" && routed.inlineQuote) {
        const inlineQuote = routed.inlineQuote;
        updateDraft(prev => ({ ...prev, inlineQuotes: [...prev.inlineQuotes, inlineQuote] }));
      } else {
        const topQuote = routed.topQuote ?? card;
        updateDraft(prev => ({ ...prev, quotes: [...prev.quotes, topQuote] }));
      }
    },
    [selectedThreadId, updateDraft],
  );

  const handleQuoteReaderCode = useCallback(
    (quote: ReaderCodeQuotePayload) => {
      const card: TopQuoteCard = {
        id: `q-file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "file",
        text: quote.text,
        sourcePath: quote.filePath,
        sourceThreadId: selectedThreadId ?? undefined,
        sourceProjectId: creating ? (selectedProjectId ?? undefined) : undefined,
        lineStart: quote.startLine,
        lineEnd: quote.endLine,
        lineRange: quote.lineRangeLabel,
      };
      updateDraft(prev => ({ ...prev, quotes: [...prev.quotes, card] }));
    },
    [creating, selectedProjectId, selectedThreadId, updateDraft],
  );

  const handleQuoteReaderDiff = useCallback(
    (quote: DiffSelectionQuotePayload | null) => {
      if (!quote?.text) return;
      const card: TopQuoteCard = {
        id: `q-diff-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "diff",
        text: quote.text,
        sourcePath: quote.filePath,
        sourceThreadId: selectedThreadId ?? undefined,
        sourceProjectId: creating ? (selectedProjectId ?? undefined) : undefined,
        lineStart: quote.startLine ?? undefined,
        lineEnd: quote.endLine ?? undefined,
        lineRange: quote.lineRangeLabel || undefined,
      };
      updateDraft(prev => ({ ...prev, quotes: [...prev.quotes, card] }));
    },
    [creating, selectedProjectId, selectedThreadId, updateDraft],
  );

  const handleQuoteReaderFileTarget = useCallback(
    (target: ReaderFileContextTarget) => {
      const baseName = target.path.split(/[\\/]/).filter(Boolean).at(-1) || target.path;
      const card: TopQuoteCard = {
        id: `q-path-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "workspaceFile",
        text: target.path,
        title: baseName,
        sourcePath: target.path,
        sourceThreadId: selectedThreadId ?? undefined,
        sourceProjectId: creating ? (selectedProjectId ?? undefined) : undefined,
      };
      updateDraft(prev => ({ ...prev, quotes: [...prev.quotes, card] }));
    },
    [creating, selectedProjectId, selectedThreadId, updateDraft],
  );

  const fastMode: PromptComposerFastModeState | null =
    capabilities.fastMode === true && activeBackend === "codex" ? { visible: true, enabled: fastEnabled, loading: fastLoading } : null;

  const promptOptimization: PromptOptimizationState | null =
    capabilities.promptOptimization === true
      ? {
          status: optState.status === "optimized" ? "applied" : optState.status,
          originalDraftText: optState.originalText ?? undefined,
          optimizedText: optState.optimizedText ?? undefined,
          canUndo: optState.status === "optimized" && optState.originalText !== null,
        }
      : null;

  return {
    gitBranch,
    slashItems,
    loadingSkills,
    fastMode,
    onToggleFastMode,
    promptOptimization,
    onTriggerPromptOptimization,
    onCancelPromptOptimization,
    onUndoPromptOptimization,
    onSavePromptOptimizationSettings,
    composerMetrics,
    quotaSummary,
    onQuotaRefresh: loadQuota,
    editingQueued,
    queueInsertBeforeIds,
    clearQueuedEditMeta,
    handleWithdrawQueuedToDraft,
    handleQuoteMessage,
    handleQuoteReaderCode,
    handleQuoteReaderDiff,
    handleQuoteReaderFileTarget,
    permissionMode,
    supportedPermissionModes: permissionDerived.supportedPermissionModes,
    allowBypassPermission: permissionDerived.allowBypassPermission,
    permissionPendingMode: permissionDerived.permissionPendingMode,
    permissionEffectiveMode: permissionDerived.permissionEffectiveMode,
    onPermissionModeChange,
  };
}
