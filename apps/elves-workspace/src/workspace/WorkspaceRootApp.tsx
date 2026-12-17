import { Button, ConfirmDialog, ContainerDialog, Input, copyText as copyTextToClipboard } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MAIN_RECEIPT_OWNER_KEY, isThreadSliceActive, workspaceStores } from "../stores";
import {
  type ApprovalDockMode,
  type ComposerModelCapability,
  type ContextWindowUsageInput,
  type ConversationBackend,
  type PromptSubmitPayload,
  type QueueDisplayItem,
  type WorkspaceFileCandidate,
  createConversationPaneIdentity,
} from "./conversation/index";
import { LoginScreen } from "./LoginScreen";
import { useLocalFileContextMenu } from "./localFileMenuController";
import {
  type ReaderBackgroundTaskItem,
  type ReaderSideSessionData,
  type ReaderSubagentItem,
  type SideSessionMenuSnapshot,
  useReaderStore,
} from "./reader/index";
import { SubagentSessionView } from "./reader/SubagentSessionView";
import type { ComposerController, ComposerDraftPayload } from "./runtime/composerController";
import { type WorkspaceHostDeps, useWorkspaceRuntime } from "./runtime/useWorkspaceRuntime";
import { OPEN_IN_INSTANCE_CLI_IDS, type MainNavRouteId, type SidebarProjectEntry, type SidebarThreadEntry } from "./shell/index";
import { useWorkspaceRootAux } from "./useWorkspaceRootAux";
import { WorkspaceApp } from "./WorkspaceApp";
import {
  EMPTY_COMPOSER_DRAFT,
  buildPreviewWindowTarget,
  buildQuestionAnswerMap,
  createWorkspaceReaderLoaders,
  inferConversationBackend,
  projectDockEntries,
  projectPendingReceipts,
  projectQueuedMessages,
  projectSidebarData,
  projectTurnsToTranscript,
  readNonEmptyString,
  resolveAnyBackendConnected,
  resolveBackendConnected,
  resolveSessionWindowDocumentTitle,
} from "./workspaceViewProjectors";

export interface WorkspaceRootAppProps {
  readonly hostDeps?: WorkspaceHostDeps;
  readonly className?: string;
}

type ConfirmActionState =
  | { readonly kind: "delete"; readonly thread: SidebarThreadEntry }
  | { readonly kind: "remove-project"; readonly project: SidebarProjectEntry }
  | { readonly kind: "logout" }
  | null;
type ModelState = { owner: string; list: readonly ComposerModelCapability[]; selectedId: string; effort: string; allowUltra: boolean };

function useComposerModels(
  composer: ComposerController,
  scope: string | null,
  backend: ConversationBackend,
  instanceId: string,
  threadId: string | undefined,
  threadModel: string | undefined,
  threadEffort: string | undefined,
) {
  const owner = JSON.stringify([scope, instanceId, threadId, threadModel]);
  const [state, setState] = useState<ModelState>({ owner: "", list: [], selectedId: "", effort: "", allowUltra: true });
  useEffect(() => {
    if (!scope || !instanceId) return;
    let generation = 0;
    const load = (hard: boolean) => {
      const request = ++generation;
      if (hard) setState(prev => ({ ...prev, list: [], allowUltra: false }));
      void composer
        .loadModels({ backend, instanceId, threadId })
        .then(snap => {
          if (request !== generation) return;
          setState(prev => {
            // API 保存只替换可选目录。已有会话即使正在使用隐藏或刚移除的模型，也不能被切到第一项。
            const selected = prev.owner === owner ? prev.selectedId : threadModel;
            const current = selected ? snap.models.find(m => m.id === selected || m.model === selected) : undefined;
            const first = snap.models.find(m => !m.hidden && (m.id === snap.defaultModel || m.model === snap.defaultModel)) ?? snap.models.find(m => !m.hidden);
            return {
              owner,
              list: snap.models,
              allowUltra: snap.ultraReasoningEnabled,
              selectedId: threadId && selected ? (current?.id ?? selected) : current && !current.hidden ? current.id : (first?.id ?? ""),
              effort: (prev.owner === owner ? prev.effort : threadEffort) || snap.defaultReasoningEffort,
            };
          });
        })
        .catch(() => {});
    };
    const unsubscribe = composer.subscribeModelCatalog((id, hard) => {
      if (!id || id === instanceId) load(hard);
    });
    load(false);
    return () => {
      generation++;
      unsubscribe();
    };
  }, [backend, composer, instanceId, owner, scope, threadEffort, threadId, threadModel]);
  const current = state.owner === owner ? state : { owner, list: [], selectedId: threadModel ?? "", effort: threadEffort ?? "", allowUltra: false };
  return [current, setState] as const;
}
type InlineOpState = { editId: string | null; editBusy: boolean; retryId: string | null };

const OWNER = MAIN_RECEIPT_OWNER_KEY;

/**
 * Elves 全功能生产根应用：
 * - 统一装配 useWorkspaceRuntime（10 大运行时控制器 + 宿主传输/事件注入 + 桌面原生桥）与全量 React 视图；
 * - 桌面本机端永不展示远程登录页，仅初始化失败展示原因与重试；网页/PWA/Android 未授权展示 LoginScreen（含离线设置）。
 */
export function WorkspaceRootApp({ hostDeps = {}, className }: WorkspaceRootAppProps) {
  const runtime = useWorkspaceRuntime(hostDeps);
  const { controllers, authState, isDesktopClient, isAndroidContainer, platform, osPlatform, isSessionWindow, showNotice } = runtime;
  const { auth, sidebar, conversation, composer, approval, reader, transport } = controllers;

  const sessionState = workspaceStores.session();
  const priorityClearing = workspaceStores.sidebar(s => s.priorityClearingScope !== null);
  const selectedThreadId = sessionState.selectedThreadId;
  const threadSlice = workspaceStores.threadLive(s => (selectedThreadId ? s.byThreadId[selectedThreadId] : undefined));
  const receiptOwner = workspaceStores.receipt(s => s.owners[OWNER]);
  const readerAuthEpoch = useReaderStore(s => s.authEpoch);

  const [activeRoute, setActiveRoute] = useState<MainNavRouteId>("sessions");
  const [creating, setCreating] = useState(() => !hostDeps.initialThreadId?.trim());
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedInstanceId, setSelectedInstanceId] = useState("");
  const [draft, setDraft] = useState<ComposerDraftPayload>(EMPTY_COMPOSER_DRAFT);
  const [fileSearch, setFileSearch] = useState<{ list: readonly WorkspaceFileCandidate[]; loading: boolean }>({ list: [], loading: false });
  const [inlineOp, setInlineOp] = useState<InlineOpState>({ editId: null, editBusy: false, retryId: null });
  const [dockMode, setDockMode] = useState<ApprovalDockMode>("card");
  const [confirmState, setConfirmState] = useState<ConfirmActionState>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [threadLoadError, setThreadLoadError] = useState<{ readonly threadId: string; readonly message: string } | null>(null);

  const leaveGuardRef = useRef<(() => boolean | Promise<boolean>) | null>(null);
  const registerLeaveGuard = useCallback((guard: (() => boolean | Promise<boolean>) | null) => {
    leaveGuardRef.current = guard;
  }, []);
  const draftDirtyRef = useRef(false);
  const updateDraft = useCallback((updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => {
    draftDirtyRef.current = true;
    setDraft(updater);
  }, []);

  const enabledInstances = useMemo(
    () =>
      sessionState.instances
        .filter(i => i.enabled !== false)
        .map(i => ({
          id: i.id,
          backend: inferConversationBackend(i.backend, i.id),
          label: i.label || i.name || i.id,
          ready: i.connected !== false,
          connectionMode: i.connectionMode,
        })),
    [sessionState.instances],
  );

  // 首次只启用 AGY 时，后端和实例 ID 必须取同一条目录记录，不能先用默认 Codex 加载或派发。
  const creationInstance = enabledInstances.find(item => item.id === selectedInstanceId) ?? enabledInstances.find(item => item.ready) ?? enabledInstances[0];

  useEffect(() => {
    if (selectedThreadId && creating) setCreating(false);
  }, [creating, selectedThreadId]);

  useEffect(() => {
    if (!runtime.pendingNativeProjectId) return;
    setActiveRoute("sessions");
    workspaceStores.syncFromCoreState({ selectedThreadId: null });
    setCreating(true);
    setSelectedProjectId(runtime.pendingNativeProjectId);
    runtime.consumePendingNativeProject();
  }, [runtime]);

  const threadInst = readNonEmptyString(threadSlice?.thread?.instanceId);
  const activeBackend: ConversationBackend =
    !creating && selectedThreadId
      ? inferConversationBackend(readNonEmptyString(threadSlice?.thread?.backend), selectedThreadId)
      : (creationInstance?.backend ?? "codex");
  const activeInstanceId = creating ? (creationInstance?.id ?? "") : (threadInst ?? enabledInstances.find(item => item.backend === activeBackend)?.id ?? "");
  const [modelState, setModelState] = useComposerModels(
    composer,
    authState.authenticated ? authState.authScope || "local" : null,
    activeBackend,
    activeInstanceId,
    creating ? undefined : (selectedThreadId ?? undefined),
    creating ? undefined : threadSlice?.thread?.model,
    creating ? undefined : threadSlice?.thread?.reasoningEffort,
  );
  const transportConnected = sessionState.transportConnected === true;
  const activeConnected = (!creating || creationInstance?.ready === true) && resolveBackendConnected(activeBackend, { transportConnected });
  const activeScopeKey = creating ? (selectedProjectId ? `new:${selectedProjectId}` : null) : selectedThreadId ? `thread:${selectedThreadId}` : null;
  const readerIdentity = useMemo(
    () => ({ scopeKey: activeScopeKey ?? undefined, threadId: selectedThreadId, projectId: selectedProjectId }),
    [activeScopeKey, selectedProjectId, selectedThreadId],
  );

  const isRunning = isThreadSliceActive(threadSlice);
  const aux = useWorkspaceRootAux({
    ownerKey: OWNER,
    authenticated: authState.authenticated,
    metricsActive: activeRoute === "sessions" && transportConnected,
    isRunning,
    creating,
    selectedThreadId,
    selectedProjectId,
    activeBackend,
    activeInstanceId,
    capabilities: authState.capabilities,
    draft,
    updateDraft,
    composer,
    approval,
    transport,
    showNotice,
    saveSharedSettings: patch => transport.request("/api/settings/shared", { method: "POST", body: { patch } }),
    authScope: authState.authScope || "local",
    threadFastMode: (threadSlice?.thread as Record<string, unknown> | undefined)?.fastMode === true,
    threadMeta: (threadSlice?.thread as Record<string, unknown> | undefined) ?? null,
  });

  useEffect(() => useReaderStore.getState().setActiveSessionScope(activeScopeKey), [activeScopeKey]);

  useEffect(() => {
    if (!authState.authenticated || !draftDirtyRef.current) return;
    const tid = creating ? null : selectedThreadId;
    const timer = setTimeout(() => {
      draftDirtyRef.current = false;
      void composer.saveDraft(tid, draft).catch(() => {});
    }, 300);
    return () => clearTimeout(timer);
  }, [authState.authenticated, composer, creating, draft, selectedThreadId]);

  const switchSessionView = useCallback(
    async (opts: { readonly thread?: SidebarThreadEntry; readonly projectId?: string | null }) => {
      setActiveRoute("sessions");
      const threadId = opts.thread?.id ?? null;
      if (threadId) setCreating(false);
      else {
        workspaceStores.syncFromCoreState({ selectedThreadId: null });
        setCreating(true);
        setSelectedProjectId(opts.projectId ?? null);
      }
      draftDirtyRef.current = false;
      const loaded = await composer.loadDraft(threadId).catch(() => null);
      setDraft(loaded ? { ...EMPTY_COMPOSER_DRAFT, ...loaded } : EMPTY_COMPOSER_DRAFT);
      if (!opts.thread) {
        setThreadLoadError(null);
        return;
      }
      setThreadLoadError(null);
      try {
        const backend = inferConversationBackend(opts.thread.backend, opts.thread.id);
        await conversation.selectAndLoadThread(opts.thread.id, { backend, instanceId: opts.thread.instanceId });
      } catch (err) {
        // S5：历史加载失败仅在正文内渲染无框错误状态块，不再弹出多余红色底部 Toast
        const msg = err instanceof Error ? err.message : "加载会话失败";
        setThreadLoadError({ threadId: opts.thread.id, message: msg });
      }
    },
    [composer, conversation, showNotice],
  );

  const handleSelectRoute = useCallback(
    async (nextRoute: MainNavRouteId) => {
      if (nextRoute === activeRoute) return;
      if (leaveGuardRef.current && !(await Promise.resolve(leaveGuardRef.current()))) return;
      setActiveRoute(nextRoute);
    },
    [activeRoute],
  );

  const handleSubmitPrompt = useCallback(
    async (payload: PromptSubmitPayload) => {
      if (!activeConnected || !resolveBackendConnected(activeBackend)) return;
      const outcome = await composer.submitMessage({
        ownerKey: OWNER,
        creating,
        threadId: creating ? null : selectedThreadId,
        projectId: creating ? (selectedProjectId ?? "") : undefined,
        backend: activeBackend,
        instanceId: activeInstanceId,
        draft: { ...payload, model: payload.modelId },
      });
      if (outcome.status === "completed" || outcome.status === "queued") {
        draftDirtyRef.current = false;
        setDraft(EMPTY_COMPOSER_DRAFT);
        aux.clearQueuedEditMeta();
        if (creating && outcome.threadId) {
          setCreating(false);
          void conversation.selectAndLoadThread(outcome.threadId, { backend: activeBackend, instanceId: activeInstanceId }).catch(() => {});
          void sidebar.loadSidebar({ fresh: true }).catch(() => {});
        }
      } else if (outcome.error) showNotice(outcome.error, outcome.status === "failed");
    },
    [activeBackend, activeConnected, activeInstanceId, composer, conversation, creating, selectedProjectId, selectedThreadId, showNotice, sidebar],
  );

  const copyText = useCallback(
    (value: string) => {
      if (!value) return;
      void copyTextToClipboard(value).then(
        ok => showNotice(ok ? "已复制" : "无法复制，请手动选择内容。", !ok),
        () => showNotice("无法复制，请手动选择内容。", true),
      );
    },
    [showNotice],
  );

  const sidebarData = useMemo(() => projectSidebarData(sessionState.sidebar), [sessionState.sidebar]);
  // 只在服务明确移除时解除新会话的项目选择，不能因筛选、分页或临时断线清空草稿或退出已打开的会话。
  useEffect(() => {
    if (selectedProjectId && sessionState.sidebar?.removedProjectIds?.includes(selectedProjectId)) setSelectedProjectId(null);
  }, [selectedProjectId, sessionState.sidebar?.removedProjectIds]);
  useEffect(() => {
    setConfirmState(current => (current?.kind === "remove-project" ? null : current));
  }, [authState.authScope]);
  const transcriptItems = useMemo(
    () => projectTurnsToTranscript(threadSlice?.turns, { backend: activeBackend, sessionPlan: threadSlice?.sessionPlan }),
    [activeBackend, threadSlice?.sessionPlan, threadSlice?.turns],
  );
  const { approvals, questions, elicitations, dockRequestOrder } = useMemo(
    () => projectDockEntries(receiptOwner?.approvals ?? [], receiptOwner?.questions ?? []),
    [receiptOwner?.approvals, receiptOwner?.questions],
  );
  const queuedMessages = useMemo(() => projectQueuedMessages(threadSlice?.queue.messages), [threadSlice?.queue.messages]);
  const pendingReceipts = useMemo(() => projectPendingReceipts(receiptOwner?.pending), [receiptOwner?.pending]);
  const sessionPermissionsSupported = authState.capabilities.sessionPermissions === true;
  const paneIdentity = useMemo(
    () =>
      createConversationPaneIdentity({
        paneId: "main-pane",
        paneKind: "main",
        threadId: creating ? null : selectedThreadId,
        backend: activeBackend,
        instanceId: activeInstanceId,
        capabilityOverrides: { readOnly: authState.readOnly, canSwitchPermissionMode: sessionPermissionsSupported },
      }),
    [activeBackend, activeInstanceId, authState.readOnly, creating, selectedThreadId, sessionPermissionsSupported],
  );

  const readerLoaders = useMemo(() => createWorkspaceReaderLoaders(reader), [reader]);
  useEffect(() => {
    if (activeRoute === "sessions" && authState.authenticated && transportConnected) return reader.startLiveRefresh();
  }, [activeRoute, authState.authenticated, transportConnected, reader]);

  const activeConversationTitle = useMemo(() => {
    if (creating) {
      const proj = sidebarData.projects.find(p => p.id === selectedProjectId);
      return proj ? `新会话 · ${proj.name}` : "新建会话";
    }
    return readNonEmptyString(threadSlice?.thread?.title) ?? sidebarData.recent.find(t => t.id === selectedThreadId)?.title ?? "会话";
  }, [creating, selectedProjectId, selectedThreadId, sidebarData.projects, sidebarData.recent, threadSlice?.thread?.title]);

  // 用户要求（独立会话窗口任务栏标题同步）：独立会话窗口跟随当前会话标题，非会话窗口与退出登录时保留原标题。
  const defaultTitleRef = useRef(typeof document !== "undefined" ? document.title : "Elves · 远程会话");
  useEffect(() => {
    if (!isSessionWindow || typeof document === "undefined") return;
    document.title = resolveSessionWindowDocumentTitle({
      isSessionWindow,
      authenticated: authState.authenticated && authState.phase === "connected",
      title: creating ? null : activeConversationTitle,
      fallbackTitle: defaultTitleRef.current,
    });
  }, [activeConversationTitle, authState.authenticated, authState.phase, creating, isSessionWindow]);

  const activeThreadMeta = useMemo(() => {
    if (creating || !selectedThreadId) return null;
    return threadSlice?.thread ?? sidebarData.recent.find(t => t.id === selectedThreadId) ?? null;
  }, [creating, selectedThreadId, sidebarData.recent, threadSlice?.thread]);

  const fallbackThreadMeta = useMemo(() => {
    if (creating || !selectedThreadId) return null;
    const hit = sidebarData.recent.find(t => t.id === selectedThreadId) ?? sidebarData.pinned.find(t => t.id === selectedThreadId);
    if (!hit) return null;
    return {
      id: hit.id,
      cwd: readNonEmptyString(hit.cwd) ?? null,
      backend: readNonEmptyString(hit.backend) ?? null,
      instanceId: readNonEmptyString(hit.instanceId) ?? null,
      wslDistribution: readNonEmptyString(hit.wslDistribution) ?? null,
    };
  }, [creating, selectedThreadId, sidebarData.pinned, sidebarData.recent]);

  // 对齐 6072e9be6 platform.js:232-236：仅 Tauri 原生桌面端且具备 __ELVES_CLIENT__.open 桥接时展示「独立窗口打开」。
  const hasDesktopWindowOpenBridge =
    isDesktopClient &&
    typeof window !== "undefined" &&
    typeof (window as unknown as { __TAURI__?: { core?: { invoke?: unknown } } }).__TAURI__?.core?.invoke === "function" &&
    typeof (window as unknown as { __ELVES_CLIENT__?: { open?: unknown } }).__ELVES_CLIENT__?.open === "function";

  const workspaceOpenInSupported = authState.capabilities.workspaceOpenIn === true;
  const explorerIconFallback = readNonEmptyString((authState as unknown as Record<string, unknown>).openInExplorerIcon) ?? null;

  const localFileMenu = useLocalFileContextMenu({
    scopeKey: activeScopeKey,
    authEpoch: readerAuthEpoch,
    readerIdentity,
    workspaceCwd: readNonEmptyString(activeThreadMeta?.cwd) ?? sidebarData.projects.find(p => p.id === selectedProjectId)?.path ?? "",
    isDesktopClient,
    isAndroidContainer,
    workspaceOpenIn: workspaceOpenInSupported,
    explorerIconFallback,
    readOnly: authState.readOnly,
    creating,
    selectedThreadId,
    selectedProjectId,
    transport,
    reader,
    onOpenFile: (path, line) => {
      if (activeScopeKey) void reader.openFileTab(readerIdentity, path, { line });
    },
    onOpenIndependentWindow: isDesktopClient
      ? path => {
          void runtime.openPreviewInWindow(buildPreviewWindowTarget({ kind: "file", path }, { creating, selectedThreadId, selectedProjectId }));
        }
      : undefined,
    onQuoteFileMention: (quotePath, isDir) => {
      updateDraft(prev => {
        if (prev.fileMentions.some(item => item.path === quotePath)) return prev;
        return { ...prev, fileMentions: [...prev.fileMentions, { path: quotePath, isDir }] };
      });
    },
    onCopyText: copyText,
    onShowNotice: showNotice,
  });

  const activeConversationSubtitle = useMemo(() => {
    if (creating) {
      const proj = sidebarData.projects.find(p => p.id === selectedProjectId);
      return proj?.path || proj?.name || "在选定环境中开始新会话";
    }
    return readNonEmptyString(activeThreadMeta?.cwd) ?? "";
  }, [activeThreadMeta?.cwd, creating, selectedProjectId, sidebarData.projects]);

  const anyBackendConnected = resolveAnyBackendConnected({ transportConnected });

  const isThreadBackendConnected = useCallback((thread: SidebarThreadEntry) => resolveBackendConnected(thread, { transportConnected }), [transportConnected]);

  const openReaderTab = useCallback(
    (kind: "changes" | "files" | "records" | "subagents") => {
      if (!activeScopeKey) return;
      const store = useReaderStore.getState();
      const titleMap = { changes: "变更", files: "打开文件", records: "后台任务", subagents: "子智能体" } as const;
      store.openTab({ kind, title: titleMap[kind] }, activeScopeKey);
      store.setPanelOpen(true, activeScopeKey);
    },
    [activeScopeKey],
  );

  const [sideMenuSnapshot, setSideMenuSnapshot] = useState<SideSessionMenuSnapshot | null>(null);
  const [sideMenuPrevSnapshot, setSideMenuPrevSnapshot] = useState<SideSessionMenuSnapshot | null>(null);
  const [createSidePending, setCreateSidePending] = useState(false);
  const [renameSideTarget, setRenameSideTarget] = useState<{ readonly item: ReaderSideSessionData; readonly draft: string; readonly busy: boolean } | null>(
    null,
  );

  const refreshSideMenuData = useCallback(
    async (threadId: string, scopeKey: string | null, opts: { readonly force?: boolean; readonly quiet?: boolean } = {}) => {
      const safeId = threadId.trim();
      if (!safeId) return;
      const [related, tasks] = await Promise.all([
        reader.refreshRelatedSnapshot(safeId, { scopeKey: scopeKey ?? undefined, force: opts.force, quiet: opts.quiet ?? true }),
        reader.refreshBackgroundTasks(safeId).catch(() => [] as readonly ReaderBackgroundTaskItem[]),
      ]);
      if (workspaceStores.session.getState().selectedThreadId !== safeId) return;
      setSideMenuSnapshot(prev => {
        if (prev && prev.threadId === safeId) setSideMenuPrevSnapshot(prev);
        if (!related) {
          return prev && prev.threadId === safeId ? { ...prev, backgroundTasks: tasks } : prev;
        }
        return { ...related, backgroundTasks: tasks.length > 0 ? tasks : related.backgroundTasks };
      });
    },
    [reader],
  );

  useEffect(() => {
    if (creating || !selectedThreadId || !authState.authenticated || authState.phase !== "connected") {
      setSideMenuSnapshot(null);
      setSideMenuPrevSnapshot(null);
      return;
    }
    const cached = reader.getCachedRelatedSnapshot(selectedThreadId);
    setSideMenuPrevSnapshot(cached);
    setSideMenuSnapshot(cached);
    if (transportConnected) {
      void refreshSideMenuData(selectedThreadId, activeScopeKey, { quiet: true });
    }
  }, [activeScopeKey, authState.authenticated, authState.phase, creating, reader, refreshSideMenuData, selectedThreadId, transportConnected]);

  const openSubagentTab = useCallback(
    (agent: ReaderSubagentItem) => {
      if (!activeScopeKey) return;
      const store = useReaderStore.getState();
      store.openTab(
        {
          kind: "subagent",
          threadId: agent.id,
          title: agent.name || agent.title || "子智能体",
          subagentData: {
            threadId: agent.id,
            name: agent.name || agent.title,
            status: agent.status,
            outcome: agent.outcome,
            elapsedMs: agent.elapsedMs,
            startedAtMs: agent.startedAtMs,
            ephemeral: agent.ephemeral,
            colorToken: agent.colorToken,
          },
        },
        activeScopeKey,
      );
      store.setPanelOpen(true, activeScopeKey);
    },
    [activeScopeKey],
  );

  const openTaskTab = useCallback(
    (task: ReaderBackgroundTaskItem) => {
      if (!activeScopeKey) return;
      const store = useReaderStore.getState();
      store.openTab({ kind: "task", taskId: task.id, title: "任务详情", taskDetailData: task }, activeScopeKey);
      store.setPanelOpen(true, activeScopeKey);
    },
    [activeScopeKey],
  );

  const openSideTab = useCallback(
    (side: ReaderSideSessionData) => {
      if (!activeScopeKey || !side.threadId) return;
      const store = useReaderStore.getState();
      store.openTab(
        {
          kind: "side",
          threadId: side.threadId,
          title: side.title || "侧边会话",
          sideSessionData: side,
        },
        activeScopeKey,
      );
      store.setPanelOpen(true, activeScopeKey);
    },
    [activeScopeKey],
  );

  const handleCreateSideThread = useCallback(async () => {
    if (creating || !selectedThreadId || !activeScopeKey || createSidePending) return;
    setCreateSidePending(true);
    try {
      const created = await reader.createSideThread(selectedThreadId, { scopeKey: activeScopeKey });
      await refreshSideMenuData(selectedThreadId, activeScopeKey, { force: true, quiet: true });
      if (created?.threadId) openSideTab(created);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "新建侧边会话失败", true);
    } finally {
      setCreateSidePending(false);
    }
  }, [activeScopeKey, createSidePending, creating, openSideTab, reader, refreshSideMenuData, selectedThreadId, showNotice]);

  const handleCloseSideThread = useCallback(
    async (side: ReaderSideSessionData) => {
      if (creating || !selectedThreadId || !activeScopeKey || !side.threadId) return;
      try {
        await reader.closeSideThread(side.threadId, selectedThreadId, { scopeKey: activeScopeKey });
        await refreshSideMenuData(selectedThreadId, activeScopeKey, { force: true, quiet: true });
      } catch (error) {
        showNotice(error instanceof Error ? error.message : "关闭侧边会话失败", true);
      }
    },
    [activeScopeKey, creating, reader, refreshSideMenuData, selectedThreadId, showNotice],
  );

  const handleSubmitRenameSideThread = useCallback(async () => {
    if (!renameSideTarget || renameSideTarget.busy) return;
    const nextTitle = renameSideTarget.draft.trim();
    if (!nextTitle) return;
    setRenameSideTarget(prev => (prev ? { ...prev, busy: true } : null));
    try {
      const ok = await sidebar.renameThread(renameSideTarget.item.threadId, nextTitle);
      if (ok && selectedThreadId) {
        await refreshSideMenuData(selectedThreadId, activeScopeKey, { force: true, quiet: true });
      }
      setRenameSideTarget(null);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "重命名侧边会话失败", true);
      setRenameSideTarget(prev => (prev ? { ...prev, busy: false } : null));
    }
  }, [activeScopeKey, refreshSideMenuData, renameSideTarget, selectedThreadId, showNotice, sidebar]);

  if (!authState.authenticated || authState.phase !== "connected") {
    return (
      <LoginScreen
        authState={authState}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        settingsRuntimeBridge={runtime.settingsRuntimeBridge}
        onSubmitAccessKey={auth.loginWithAccessKey}
        onCheckLoginStatus={auth.checkLoginStatus}
        onRetryNative={auth.recoverNativeAuth}
        onRetryConnection={auth.connectSession}
        onLogout={isDesktopClient ? undefined : auth.logout}
        className={className}
      />
    );
  }

  const requestLogout = isDesktopClient ? undefined : () => setConfirmState({ kind: "logout" });
  const loggingOut = confirmBusy && confirmState?.kind === "logout";
  const removeTarget = confirmState?.kind === "remove-project" ? confirmState.project : null;
  const queuedIds = queuedMessages.map(m => m.id);
  const withThread =
    <A extends unknown[]>(fn: (tid: string, ...args: A) => unknown) =>
    (...args: A) => {
      if (selectedThreadId) void fn(selectedThreadId, ...args);
    };
  const cancelOrDecline = (tid: string, id: string, kind: string) =>
    kind === "cancel" ? approval.cancelElicitation(OWNER, tid, id) : approval.declineElicitation(OWNER, tid, id);
  const findQuestion = (id: string) => receiptOwner?.questions.find(q => q.id === id);

  return (
    <>
      <WorkspaceApp
        className={className}
        activeRoute={activeRoute}
        conversationTitle={activeConversationTitle}
        conversationSubtitle={activeConversationSubtitle}
        conversationBackend={creating ? null : activeBackend}
        creatingConversation={creating}
        connectionIndicator={{
          ...runtime.connectionIndicator,
          onProbe: () => void runtime.refreshConnection(),
        }}
        sessionTools={{
          hidden: !activeScopeKey,
          onOpenChanges: () => openReaderTab("changes"),
          onOpenFiles: () => openReaderTab("files"),
          onOpenBackgroundTasks: !creating && Boolean(selectedThreadId) ? () => openReaderTab("records") : undefined,
          onOpenSubagents: () => openReaderTab("subagents"),
          subagentsEnabled: !creating && Boolean(selectedThreadId),
          sideThreadsEnabled: !creating && Boolean(selectedThreadId),
          canCreateSideThread: !creating && Boolean(selectedThreadId) && !authState.readOnly,
        }}
        sideSessionMenu={{
          snapshot: sideMenuSnapshot,
          previousSnapshot: sideMenuPrevSnapshot,
          connected: transportConnected,
          readOnly: authState.readOnly,
          hasSelectedThread: !creating && Boolean(selectedThreadId),
          authEpoch: readerAuthEpoch,
          isDesktopClient,
          isAndroidContainer,
          subagentsEnabled: !creating && Boolean(selectedThreadId),
          sideThreadsEnabled: !creating && Boolean(selectedThreadId),
          createSidePending,
          onOpenChange: nextOpen => {
            if (nextOpen && !creating && selectedThreadId && transportConnected) {
              void refreshSideMenuData(selectedThreadId, activeScopeKey, { force: true, quiet: true });
            }
          },
          onOpenChanges: () => openReaderTab("changes"),
          onOpenFiles: () => openReaderTab("files"),
          onOpenTaskRecords: !creating && Boolean(selectedThreadId) ? () => openReaderTab("records") : undefined,
          onOpenTask: openTaskTab,
          onOpenSubagent: openSubagentTab,
          onOpenSubagentsList: () => openReaderTab("subagents"),
          onOpenSideThread: openSideTab,
          onCreateSideThread: () => void handleCreateSideThread(),
          onRenameSideThread: side => setRenameSideTarget({ item: side, draft: side.title || "", busy: false }),
          onCloseSideThread: side => void handleCloseSideThread(side),
        }}
        openIn={
          isDesktopClient
            ? {
                workspaceOpenIn: workspaceOpenInSupported,
                isDesktopClient,
                authScope: authState.authScope || "local",
                explorerIconFallback,
                creating,
                readOnlyApartFromOwnership: authState.readOnly,
                elvesOwnsSession: Boolean(!creating && selectedThreadId && !threadSlice?.externalWriter),
                fallbackThreadMeta,
                thread: activeThreadMeta
                  ? {
                      id: activeThreadMeta.id,
                      cwd: readNonEmptyString(activeThreadMeta.cwd) ?? null,
                      backend: readNonEmptyString(activeThreadMeta.backend) ?? null,
                      instanceId: readNonEmptyString(activeThreadMeta.instanceId) ?? null,
                      wslDistribution: readNonEmptyString((activeThreadMeta as Record<string, unknown>).wslDistribution) ?? null,
                      externalWriter: threadSlice?.externalWriter === true ? { owner: "external" } : null,
                      running: isRunning,
                    }
                  : null,
                onFetchTargets: async () => await reader.loadOpenInTargets(readerIdentity),
                onOpenTarget: async (target, opts) => {
                  const res = await reader.openInApplication(readerIdentity, target.target, {
                    releaseHarness: opts?.releaseElvesOwnership === true,
                  });
                  // 对齐 6072e9be6 features/session/open-in.js:247-252：终端 CLI 启动并登记占用需 1~2 秒，稍后静默刷新会话状态以同步占用提示。
                  if (OPEN_IN_INSTANCE_CLI_IDS.has(target.target) && selectedThreadId) {
                    const tid = selectedThreadId;
                    for (const delay of [2500, 7000]) {
                      setTimeout(() => {
                        if (workspaceStores.session.getState().selectedThreadId === tid) {
                          void conversation.selectAndLoadThread(tid, { backend: activeBackend, instanceId: activeInstanceId }).catch(() => {});
                        }
                      }, delay);
                    }
                  }
                  return res;
                },
                onNoticeError: msg => showNotice(msg, true),
              }
            : undefined
        }
        onSelectRoute={nextRoute => void handleSelectRoute(nextRoute)}
        navigation={{
          platform,
          osPlatform,
          desktopRemoteAccess: authState.capabilities.desktopRemoteAccess !== false,
          isSessionWindow,
          desktopUpdate: runtime.desktopUpdate,
          onTriggerDesktopUpdate: () => void runtime.triggerDesktopUpdate(),
          onLogout: requestLogout,
          loggingOut,
        }}
        sidebar={{
          groups: sidebarData.groups,
          recentThreads: sidebarData.recent,
          pinnedThreads: sidebarData.pinned,
          instances: sessionState.instances,
          selectedThreadId: creating ? null : selectedThreadId,
          activeProjectId: selectedProjectId,
          readOnly: authState.readOnly,
          anyBackendConnected,
          isThreadBackendConnected,
          canOpenInWindow: hasDesktopWindowOpenBridge,
          canOpenInLocalApp: isDesktopClient && workspaceOpenInSupported,
          canAutoNameThread: authState.capabilities.conversationNaming !== false,
          priorityClearing,
          onSelectThread: thread => void switchSessionView({ thread }),
          onViewModeChange: mode => void sidebar.setViewMode(mode),
          onToggleShowPinnedInRecent: show => void sidebar.setShowPinned(show),
          onPrioritySortChange: sort => void sidebar.setPrioritySort(sort),
          onClearPriorityRead: ids => void sidebar.clearRecentPriority(ids),
          onLoadMore: () => void sidebar.loadMoreSidebar(),
          onNewSession: () => void switchSessionView({ projectId: null }),
          onNewSessionInProject: project => void switchSessionView({ projectId: project.id }),
          onAddProject: isDesktopClient ? () => void runtime.requestAddFolder() : undefined,
          onTogglePinThread: thread => void sidebar.togglePinThread(thread.id, !thread.pinned),
          onTogglePinProject: project => void sidebar.togglePinProject(project.id, !project.pinned),
          onRemoveProject: project => setConfirmState({ kind: "remove-project", project }),
          onToggleReadThread: thread => void sidebar.toggleThreadUnread(thread.id, !thread.hasUnreadTurn),
          onSubmitRenameThread: async (thread, title) => void (await sidebar.renameThread(thread.id, title)),
          onAutoNameThread: async (thread, mode) => void (await sidebar.triggerConversationNaming(thread.id, mode)),
          onOpenThreadInWindow: isDesktopClient ? thread => void runtime.openThreadInWindow(thread.id) : undefined,
          onLoadThreadOpenInTargets: isDesktopClient ? async thread => (await reader.loadOpenInTargets({ threadId: thread.id })).targets : undefined,
          onOpenThreadInTarget: isDesktopClient
            ? async (thread, target) => {
                await reader.openInApplication({ threadId: thread.id }, target.target);
              }
            : undefined,
          onCopyThreadCwd: thread => copyText(thread.cwd || ""),
          onCopyThreadSessionId: thread => copyText(thread.nativeId || thread.id),
          onRemoveThreadFromPriority: thread => void sidebar.clearRecentPriority([thread.id], { single: true }),
          onDeleteThread: thread => setConfirmState({ kind: "delete", thread }),
          onCheckThreadDeletion: (_thread, record) => void sidebar.checkThreadDeletion(record),
          onOpenSettings: () => void handleSelectRoute("settings"),
          onLogout: requestLogout,
          loggingOut,
        }}
        conversation={{
          pane: paneIdentity,
          items: transcriptItems,
          windowMode: threadSlice?.windowMode ?? "live_tail",
          onReturnToLatest: withThread(tid => conversation.returnToLiveTail(tid)),
          onMarkRead: threadId => void conversation.reportThreadRead(threadId),
          isStreaming: isRunning,
          confirmedRunning: selectedThreadId ? isRunning : false,
          sending: receiptOwner?.activities.sending === true,
          hasOlderItems: threadSlice?.hasOlder === true,
          onAtTopLoadOlder: () => (selectedThreadId ? conversation.loadOlderHistory(selectedThreadId).then(() => undefined) : undefined),
          queuedMessages,
          supportsRemoteQueue: true,
          onReorderQueued: withThread((tid, ids: readonly string[]) => approval.reorderQueuedMessages(OWNER, tid, queuedIds, ids)),
          onSteerQueued: withThread((tid, item: QueueDisplayItem) => approval.steerQueuedMessage(OWNER, tid, item.id)),
          onPauseQueued: withThread((tid, item: QueueDisplayItem) => approval.pauseQueuedMessage(OWNER, tid, item.id)),
          onResumeQueued: withThread((tid, item: QueueDisplayItem) => approval.resumeQueuedMessage(OWNER, tid, item.id)),
          onEditQueued: item => void aux.handleWithdrawQueuedToDraft(item),
          onRecallLastQueuedMessage: () => {
            const last = queuedMessages.at(-1);
            if (last) void aux.handleWithdrawQueuedToDraft(last);
          },
          editingQueued: aux.editingQueued,
          onUndoQueuedEdit: () => aux.clearQueuedEditMeta(),
          onDeleteQueued: withThread((tid, itemId: string) => approval.removeQueuedMessage(OWNER, tid, itemId)),
          approvals,
          questions,
          elicitations,
          dockRequestOrder,
          dockMode,
          onDockModeChange: setDockMode,
          onApproveDecision: withThread((tid, id: string, decision) => {
            const raw = receiptOwner?.approvals.find(a => a.id === id);
            return raw ? approval.submitApproval(OWNER, tid, raw, { decision }) : undefined;
          }),
          onSubmitQuestion: withThread((tid, payload) => {
            const raw = findQuestion(payload.requestId);
            if (!raw) return;
            const map = buildQuestionAnswerMap(payload.answers, payload.customInputs);
            return raw.isAsync ? approval.submitAsyncQuestion(OWNER, tid, raw, map) : approval.submitBlockingQuestion(OWNER, tid, raw, map);
          }),
          onSkipQuestion: withThread((tid, id: string) => {
            const raw = findQuestion(id);
            return raw ? (raw.isAsync ? approval.submitAsyncQuestion(OWNER, tid, raw, null, { skip: true }) : cancelOrDecline(tid, id, "cancel")) : undefined;
          }),
          onCancelQuestion: withThread((tid, id: string, kind) => {
            const raw = findQuestion(id);
            return raw ? (raw.isAsync ? approval.submitAsyncQuestion(OWNER, tid, raw, null, { skip: true }) : cancelOrDecline(tid, id, kind)) : undefined;
          }),
          onSubmitElicitation: withThread((tid, payload) => {
            const raw = elicitations.find(e => e.id === payload.requestId);
            if (payload.action === "accept" && raw) return approval.submitElicitationForm(OWNER, tid, raw, payload.content ?? {});
            return cancelOrDecline(tid, payload.requestId, payload.action);
          }),
          ...draft,
          composerText: draft.text,
          onComposerTextChange: text => updateDraft(p => ({ ...p, text })),
          onRemoveFileMention: path => updateDraft(p => ({ ...p, fileMentions: p.fileMentions.filter(i => i.path !== path) })),
          onRemoveSkill: t => updateDraft(p => ({ ...p, skills: p.skills.filter(i => i.name !== t.name || i.path !== t.path) })),
          onRemoveInlineQuote: id => updateDraft(p => ({ ...p, inlineQuotes: p.inlineQuotes.filter(i => i.id !== id) })),
          onRemoveQuote: id => updateDraft(p => ({ ...p, quotes: p.quotes.filter(i => i.id !== id) })),
          onClearAllQuotes: () => updateDraft(p => ({ ...p, quotes: [], inlineQuotes: [] })),
          onRemoveAttachment: id => updateDraft(p => ({ ...p, attachments: p.attachments.filter(i => i.id !== id) })),
          onAddAttachments: (next, notice) => {
            updateDraft(p => ({ ...p, attachments: [...p.attachments, ...next] }));
            if (notice) showNotice(notice);
          },
          onQuoteMessage: aux.handleQuoteMessage,
          onClearGoalMode: () => updateDraft(p => ({ ...p, goalMode: false })),
          onToggleGoalMode: () => updateDraft(p => ({ ...p, goalMode: !p.goalMode })),
          onClearScheduledAt: () => updateDraft(p => ({ ...p, scheduledAtMs: null })),
          onSetScheduledAt: scheduledAtMs => updateDraft(p => ({ ...p, scheduledAtMs })),
          connected: activeConnected,
          hasProject: Boolean(creating ? selectedProjectId : activeThreadMeta?.cwd),
          slashItems: aux.slashItems,
          loadingSkills: aux.loadingSkills,
          gitBranch: aux.gitBranch,
          fastMode: aux.fastMode,
          onToggleFastMode: aux.onToggleFastMode,
          promptOptimization: aux.promptOptimization,
          onTriggerPromptOptimization: aux.onTriggerPromptOptimization,
          onCancelPromptOptimization: aux.onCancelPromptOptimization,
          onUndoPromptOptimization: aux.onUndoPromptOptimization,
          onSavePromptOptimizationSettings: aux.onSavePromptOptimizationSettings,
          // UI-011：三个实例共用当前会话的单次上下文，压缩后的未知值和显式 0 均须立即反映到圆环。
          contextWindowInfo: creating ? null : ((threadSlice?.thread?.tokenUsage as ContextWindowUsageInput | null | undefined) ?? null),
          composerMetrics: aux.composerMetrics,
          quotaSummary: aux.quotaSummary,
          onQuotaRefresh: aux.onQuotaRefresh,
          sessionPermissionsSupported,
          onCopyImageNotice: (message, isError) => showNotice(message, isError),
          onOpenFileMention: (path, opts) => {
            const targetId = opts?.projectId ? { scopeKey: `new:${opts.projectId}`, projectId: opts.projectId } : readerIdentity;
            if (!targetId.scopeKey) return;
            if (opts?.isDir) void reader.openFilesTab(targetId, { path });
            else void reader.openFileTab(targetId, path);
          },
          onRetryMedia: () => {
            if (selectedThreadId)
              void conversation.selectAndLoadThread(selectedThreadId, { backend: activeBackend, instanceId: activeInstanceId }).catch(() => {});
          },
          models: modelState.list,
          selectedModelId: modelState.selectedId,
          onModelChange: selectedId => setModelState(prev => ({ ...prev, selectedId })),
          reasoningEffort: modelState.effort,
          onReasoningEffortChange: effort => setModelState(prev => ({ ...prev, effort })),
          allowUltraEffort: modelState.allowUltra,
          permissionMode: aux.permissionMode,
          supportedPermissionModes: aux.supportedPermissionModes,
          allowBypassPermission: aux.allowBypassPermission,
          permissionPendingMode: aux.permissionPendingMode,
          permissionEffectiveMode: aux.permissionEffectiveMode,
          onPermissionModeChange: aux.onPermissionModeChange,
          onSubmitPrompt: payload => void handleSubmitPrompt(payload),
          onStopRun: withThread(tid => composer.stopGeneration(OWNER, tid)),
          createPromptEditor: hostDeps.createPromptEditor,
          creating,
          projects: sidebarData.projects,
          selectedProjectId,
          onProjectChange: setSelectedProjectId,
          instances: enabledInstances,
          selectedInstanceId: activeInstanceId,
          onInstanceChange: nextInstanceId => {
            const nextBackend = enabledInstances.find(item => item.id === nextInstanceId)?.backend ?? "codex";
            setSelectedInstanceId(nextInstanceId);
            // N-06：跨后端切换实例共用 $new 单草稿，保留正文/附件/引用，清理异构后端 Skill 与原实例专属目标/定时字段
            if (creating && nextBackend !== activeBackend) {
              updateDraft(prev => ({ ...prev, skills: [], goalMode: false, scheduledAtMs: null }));
            }
          },
          externalWriter: threadSlice?.externalWriter === true,
          pendingReceipts,
          onCheckPendingReceipt: r => void composer.pollPendingReceipt(OWNER, r.id, { threadId: selectedThreadId }),
          onGiveUpPendingReceipt: () => void composer.abandonPendingReceipt(OWNER),
          workspaceFiles: fileSearch.list,
          loadingWorkspaceFiles: fileSearch.loading,
          onSearchWorkspaceFiles: query => {
            const target = creating ? (selectedProjectId ? { projectId: selectedProjectId } : null) : selectedThreadId ? { threadId: selectedThreadId } : null;
            if (!target) return;
            setFileSearch(prev => ({ ...prev, loading: true }));
            void composer.searchFileMentions(target, query).then(
              items => setFileSearch({ list: items.map(f => ({ path: f.path, name: f.name, isDir: f.isDir })), loading: false }),
              () => setFileSearch(prev => ({ ...prev, loading: false })),
            );
          },
          onCopyMessageText: copyText,
          onCopyCode: copyText,
          onEditAndResend: item => setInlineOp(prev => ({ ...prev, editId: item.id })),
          editingMessageId: inlineOp.editId,
          editingSubmitting: inlineOp.editBusy,
          onCancelMessageEdit: () => setInlineOp(prev => ({ ...prev, editId: null })),
          onSaveMessageEdit: async ({ item, text, quotes }) => {
            if (!selectedThreadId || !item.turnId) return;
            setInlineOp(prev => ({ ...prev, editBusy: true }));
            try {
              const out = await conversation.submitMessageEdit({ threadId: selectedThreadId, turnId: item.turnId, messageId: item.id, prompt: text, quotes });
              if (out.status === "completed") setInlineOp(prev => ({ ...prev, editId: null }));
              else if (out.error) showNotice(out.error, true);
            } finally {
              setInlineOp(prev => ({ ...prev, editBusy: false }));
            }
          },
          onForkTurn: async turnId => {
            if (!selectedThreadId) return;
            const out = await conversation.forkThreadAtTurn(selectedThreadId, turnId);
            if (out.status === "created" && out.threadId) {
              setCreating(false);
              void conversation.selectAndLoadThread(out.threadId);
              void sidebar.loadSidebar({ fresh: true });
            } else if (out.error) showNotice(out.error, true);
          },
          onRetryTurnError: async item => {
            if (!selectedThreadId || !item.turnId) return;
            setInlineOp(prev => ({ ...prev, retryId: item.id }));
            await composer.retryFailedTurn(selectedThreadId, item.turnId).finally(() => setInlineOp(prev => ({ ...prev, retryId: null })));
          },
          onHydrateToolOutput: withThread((tid, itemId: string) => {
            const found = transcriptItems.find(it => it.id === itemId);
            const blobId = found?.toolCall?.deferredBlobId;
            if (blobId) return conversation.hydrateToolOutput(tid, { blobId, itemId, turnId: found.turnId ?? undefined });
          }),
          historyError:
            !creating && selectedThreadId && threadLoadError?.threadId === selectedThreadId && transcriptItems.length === 0 ? threadLoadError.message : null,
          onRetryHistory: () => {
            if (!selectedThreadId) return;
            setThreadLoadError(null);
            void conversation.selectAndLoadThread(selectedThreadId, { backend: activeBackend, instanceId: activeInstanceId }).catch(err => {
              setThreadLoadError({ threadId: selectedThreadId, message: err instanceof Error ? err.message : "加载会话失败" });
            });
          },
          retryingTurnErrorId: inlineOp.retryId,
          onOpenFileLink: (path, line) => activeScopeKey && void reader.openFileTab(readerIdentity, path, { line }),
          onOpenBrowser: path => localFileMenu.openBrowser(path),
          getFileMenuOptions: localFileMenu.getFileMenuOptions,
          prefetchFileContextMenu: localFileMenu.prefetchFileContextMenu,
          onOpenDiff: path => activeScopeKey && void reader.openDiffTab(readerIdentity, { path, section: "unstaged" }),
          onCheckCompactionReceipt: withThread(tid => conversation.checkCompactionReceipt(tid)),
          onManualUnlockCompaction: withThread(tid => conversation.manuallyUnlockCompaction(tid)),
          isDesktopClient,
          isAndroidContainer,
        }}
        reader={{
          ...readerLoaders,
          sessionScopeKey: activeScopeKey,
          authEpoch: readerAuthEpoch,
          isDesktopClient,
          isAndroidContainer,
          allowHtmlPreview: authState.capabilities.workspaceHtmlPreview !== false,
          launcherCapabilities: {
            hasTarget: Boolean(activeScopeKey),
            canCreateSide: !creating && Boolean(selectedThreadId) && !authState.readOnly,
            subagentsEnabled: !creating && Boolean(selectedThreadId),
            taskScopeSupported: !creating && Boolean(selectedThreadId),
            connected: transportConnected,
          },
          onQuoteFileCode: aux.handleQuoteReaderCode,
          onQuoteDiffSelection: aux.handleQuoteReaderDiff,
          onQuoteFileTarget: aux.handleQuoteReaderFileTarget,
          onOpenExternalHtml: (_path, previewUrl) => {
            if (previewUrl && typeof window !== "undefined") window.open(previewUrl, "_blank", "noopener,noreferrer");
          },
          onRevokeHtmlPreviewLease: (leaseId, _url, reason) => void reader.revokeHtmlPreviewLease(leaseId, { keepalive: reason === "page-dispose" }),
          onCopyText: copyText,
          onLoadOpenInApps: async target => (await reader.loadOpenInTargets(readerIdentity, target.path)).targets,
          onOpenInApp: (target, app) => {
            void reader.openInApplication(readerIdentity, app.target, { path: target.path }).catch(err => {
              showNotice(err instanceof Error ? err.message : "无法打开应用", true);
            });
          },
          onOpenIndependentWindow: isDesktopClient
            ? target => void runtime.openPreviewInWindow(buildPreviewWindowTarget(target, { creating, selectedThreadId, selectedProjectId }))
            : undefined,
          onStopBackgroundTask: withThread((tid, task) => reader.stopBackgroundTask(tid, task.id)),
          onCreateSideThread: () => void handleCreateSideThread(),
          renderSubagent: ctx => (
            <SubagentSessionView
              context={ctx}
              transport={transport}
              fallbackBackend={activeBackend}
              fallbackInstanceId={activeInstanceId}
              fallbackInstanceLabel={enabledInstances.find(item => item.id === activeInstanceId)?.label || activeBackend}
              fallbackModelId={modelState.selectedId}
              fallbackReasoningEffort={modelState.effort}
              models={modelState.list}
              isDesktopClient={isDesktopClient}
              isAndroidContainer={isAndroidContainer}
              onCopyText={copyText}
            />
          ),
        }}
        remoteAccessProps={{ isDesktopClient, onNavigateBack: () => void handleSelectRoute("sessions") }}
        settingsProps={{ runtimeBridge: runtime.settingsRuntimeBridge, isMacPlatform: osPlatform === "macos", onRegisterLeaveGuard: registerLeaveGuard }}
      />

      <ConfirmDialog
        open={confirmState !== null}
        onOpenChange={open => !open && !confirmBusy && setConfirmState(null)}
        tone="danger"
        title={removeTarget ? "移除项目" : confirmState?.kind === "delete" ? "删除会话" : "退出登录"}
        description={
          removeTarget ? (
            <span className="[overflow-wrap:anywhere]">
              移除「{removeTarget.name || removeTarget.id}」后，所有设备的项目列表和最近会话都会隐藏该项目及关联会话。不删除磁盘文件或会话历史。
              {removeTarget.path ? <span className="mt-2 block">{removeTarget.path}</span> : null}
            </span>
          ) : confirmState?.kind === "delete" ? (
            `删除「${confirmState.thread.title || "未命名会话"}」后将无法恢复，不影响项目文件。继续？`
          ) : (
            "将撤销当前设备授权并清理本地草稿，再次访问需要重新输入访问密钥。继续？"
          )
        }
        confirmLabel={removeTarget ? "移除" : confirmState?.kind === "delete" ? "删除" : "退出登录"}
        confirmDisabled={Boolean(removeTarget && (authState.readOnly || !transportConnected || !sidebarData.projects.some(p => p.id === removeTarget.id)))}
        confirmLoading={confirmBusy}
        onConfirm={() => {
          if (!confirmState || confirmBusy) return;
          setConfirmBusy(true);
          if (confirmState.kind === "remove-project") {
            void sidebar
              .removeProject(confirmState.project.id)
              .then(ok => {
                if (ok) setConfirmState(null);
              })
              .finally(() => setConfirmBusy(false));
            return;
          }
          const task = confirmState.kind === "delete" ? sidebar.deleteThread({ id: confirmState.thread.id, title: confirmState.thread.title }) : auth.logout();
          void task.then(() => setConfirmState(null)).finally(() => setConfirmBusy(false));
        }}
      />
      <ContainerDialog
        open={Boolean(renameSideTarget)}
        onOpenChange={next => {
          if (!next && !renameSideTarget?.busy) setRenameSideTarget(null);
        }}
        title="重命名侧边会话"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" size="sm" disabled={Boolean(renameSideTarget?.busy)} onClick={() => setRenameSideTarget(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={Boolean(renameSideTarget?.busy)}
              disabled={!renameSideTarget?.draft.trim() || Boolean(renameSideTarget?.busy)}
              onClick={() => void handleSubmitRenameSideThread()}
            >
              保存
            </Button>
          </div>
        }
      >
        <form
          onSubmit={event => {
            event.preventDefault();
            void handleSubmitRenameSideThread();
          }}
        >
          <Input
            autoFocus
            value={renameSideTarget?.draft ?? ""}
            onChange={event => setRenameSideTarget(prev => (prev ? { ...prev, draft: event.target.value } : null))}
            placeholder="输入侧边会话名称"
            aria-label="侧边会话名称"
          />
        </form>
      </ContainerDialog>
    </>
  );
}
