import { Button, ConfirmDialog, ContainerDialog, Input, copyText as copyTextToClipboard } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { creationLocationText, threadLocation } from "../protocol/session/instances";
import { MAIN_RECEIPT_OWNER_KEY, isThreadSliceActive, workspaceStores } from "../stores";
import {
  type ApprovalDockMode,
  type CompactionStateSnapshot,
  type ComposerModelCapability,
  type ContextWindowUsageInput,
  type ConversationBackend,
  type PromptEditorHandle,
  type PromptSubmitPayload,
  type QueueDisplayItem,
  type WorkspaceFileCandidate,
  createConversationPaneIdentity,
  resolveComposerReasoningEffortOptions,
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
import { syncNewChatHash, syncThreadHash } from "./runtime/conversationController";
import { type WorkspaceHostDeps, useWorkspaceRuntime } from "./runtime/useWorkspaceRuntime";
import { OPEN_IN_INSTANCE_CLI_IDS, type MainNavRouteId, type SidebarProjectEntry, type SidebarThreadEntry } from "./shell/index";
import {
  type CodexCreationDefaultsSnapshot,
  type ComposerModelCatalogMeta,
  type RememberedNewChatChoice,
  parseCodexCreationDefaults,
  readRememberedNewChatChoice,
  useExternalOwnershipActions,
  useWorkspaceRootAux,
} from "./useWorkspaceRootAux";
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
  | { readonly kind: "claude-project-trust"; readonly instanceLabel: string; readonly trustPath: string }
  | null;
type ModelCatalogState = {
  readonly owner: string;
  readonly list: readonly ComposerModelCapability[];
  readonly defaultModel: string;
  readonly defaultReasoningEffort: string;
  readonly allowUltra: boolean;
  readonly loadedAt: number;
  readonly ready: boolean;
  readonly fastModeAvailability: unknown;
  readonly fastModelAliases: Readonly<Record<string, string>> | null;
  readonly error: string;
};
const EMPTY_MODEL_CATALOG: ModelCatalogState = {
  owner: "",
  list: [],
  defaultModel: "",
  defaultReasoningEffort: "",
  allowUltra: true,
  loadedAt: 0,
  ready: false,
  fastModeAvailability: null,
  fastModelAliases: null,
  error: "",
};

function findModelEntry(list: readonly ComposerModelCapability[], id: string | undefined, backend: ConversationBackend): ComposerModelCapability | undefined {
  if (!id) return undefined;
  const direct = list.find(m => m.id === id || m.model === id);
  if (direct || backend !== "claude") return direct;
  return list.find(m => {
    const rec = m as unknown as Record<string, unknown>;
    return rec.resolvedModel === id || (Array.isArray(rec.equivalentModels) && rec.equivalentModels.includes(id));
  });
}

function modelIdsMatch(left: string | undefined, right: string | undefined, list: readonly ComposerModelCapability[], backend: ConversationBackend): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  const matched = findModelEntry(list, left, backend);
  return Boolean(matched && matched === findModelEntry(list, right, backend));
}

function defaultEffortForModel(model: ComposerModelCapability | undefined, allowUltra: boolean, preferred = ""): string {
  const efforts = resolveComposerReasoningEffortOptions(model, { allowUltra }).map(opt => opt.value);
  if (preferred && efforts.includes(preferred)) return preferred;
  if (model?.defaultReasoningEffort && efforts.includes(model.defaultReasoningEffort)) return model.defaultReasoningEffort;
  return efforts.includes("medium") ? "medium" : (efforts[0] ?? "");
}

// 按 v0.1.3 基线还原（UIP-0107 / UIP-0108 / new-chat-settings.js:93-138）：
// 新建 Codex 会话经 POST /api/read/newSessionDefaults 同步生效默认模型、思考深度与权限模式，按授权域/实例/项目/目录版本隔离缓存。
function useCodexCreationDefaults(
  activeKey: string,
  connected: boolean,
  instanceId: string,
  projectId: string | null,
  transport: {
    readonly request: <T = unknown>(
      path: string,
      init?: { readonly method?: "GET" | "POST"; readonly body?: unknown; readonly signal?: AbortSignal },
    ) => Promise<T>;
  },
  showNotice: (message: string, isError?: boolean) => void,
): CodexCreationDefaultsSnapshot | null {
  const cacheRef = useRef<Map<string, CodexCreationDefaultsSnapshot>>(new Map());
  const [state, setState] = useState<CodexCreationDefaultsSnapshot | null>(null);

  useEffect(() => {
    if (!activeKey || !connected) return;
    const cached = cacheRef.current.get(activeKey);
    if (cached) {
      setState(cached);
      return;
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let cancelled = false;
    void transport
      .request<Record<string, unknown>>("/api/read/newSessionDefaults", {
        method: "POST",
        body: { backend: "codex", instanceId, projectId: projectId ?? "" },
        signal: controller?.signal,
      })
      .then(res => {
        if (cancelled || controller?.signal.aborted) return;
        const parsed = parseCodexCreationDefaults(res, activeKey);
        if (!parsed) throw new Error("Codex 新会话默认设置返回无效，请重新读取");
        cacheRef.current.set(activeKey, parsed);
        setState(parsed);
      })
      .catch(error => {
        if (cancelled || controller?.signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
        showNotice(`无法读取 Codex 新会话默认设置：${error instanceof Error ? error.message : String(error)}`, true);
      });
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [activeKey, connected, instanceId, projectId, showNotice, transport]);

  if (!activeKey) return null;
  return state?.key === activeKey ? state : (cacheRef.current.get(activeKey) ?? null);
}

// 按 v0.1.3 基线还原（UIP-0108 / UIP-0109 / model-choice.js:13-52）：
// 合并模型目录加载、Fast 目录就绪元信息、共享 settings.newChat 记忆与 Codex /api/read/newSessionDefaults 默认值解析（桌面与手机共用）。
function useComposerModels(params: {
  readonly composer: ComposerController;
  readonly scope: string | null;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly creating: boolean;
  readonly threadId: string | undefined;
  readonly threadModel: string | undefined;
  readonly threadEffort: string | undefined;
  readonly rememberedNewChat: RememberedNewChatChoice;
  readonly codexCreationDefaults: CodexCreationDefaultsSnapshot | null;
  readonly codexSessionDefaultsEnabled: boolean;
  readonly creationResetToken: number;
  readonly onCatalogInvalidated: () => void;
}) {
  const {
    composer,
    scope,
    backend,
    instanceId,
    creating,
    threadId,
    threadModel,
    threadEffort,
    rememberedNewChat,
    codexCreationDefaults,
    codexSessionDefaultsEnabled,
    creationResetToken,
    onCatalogInvalidated,
  } = params;
  const catalogOwner = JSON.stringify([scope, backend, instanceId, threadId ?? ""]);
  const choiceOwner = creating
    ? JSON.stringify([scope, "new", instanceId, creationResetToken])
    : JSON.stringify([scope, "thread", instanceId, threadId ?? "", threadModel ?? ""]);
  const [catalog, setCatalog] = useState<ModelCatalogState>(EMPTY_MODEL_CATALOG);
  const [manualChoice, setManualChoice] = useState<{ readonly owner: string; readonly selectedId: string; readonly effort: string }>({
    owner: "",
    selectedId: "",
    effort: "",
  });

  useEffect(() => {
    if (!scope || !instanceId) return;
    let generation = 0;
    const load = (hard: boolean) => {
      const request = ++generation;
      if (hard)
        setCatalog(prev => ({
          ...prev,
          owner: catalogOwner,
          list: [],
          allowUltra: false,
          loadedAt: 0,
          ready: false,
          fastModeAvailability: null,
          fastModelAliases: null,
          error: "",
        }));
      void composer
        .loadModels({ backend, instanceId, threadId })
        .then(snap => {
          if (request !== generation) return;
          setCatalog({
            owner: catalogOwner,
            list: snap.models,
            defaultModel: snap.defaultModel,
            defaultReasoningEffort: snap.defaultReasoningEffort,
            allowUltra: snap.ultraReasoningEnabled,
            loadedAt: snap.loadedAt,
            ready: true,
            fastModeAvailability: snap.fastModeAvailability ?? null,
            fastModelAliases: snap.fastModelAliases ?? null,
            error: "",
          });
        })
        .catch(error => {
          if (request !== generation) return;
          const message = error instanceof Error ? error.message : "读取模型目录失败";
          setCatalog(prev => ({ ...(prev.owner === catalogOwner ? prev : { ...EMPTY_MODEL_CATALOG, owner: catalogOwner }), ready: false, error: message }));
        });
    };
    const unsubscribe = composer.subscribeModelCatalog((id, hard) => {
      if (!id || id === instanceId) {
        onCatalogInvalidated();
        load(hard);
      }
    });
    load(false);
    return () => {
      generation++;
      unsubscribe();
    };
  }, [backend, catalogOwner, composer, instanceId, onCatalogInvalidated, scope, threadId]);

  const activeCatalog = catalog.owner === catalogOwner ? catalog : EMPTY_MODEL_CATALOG;
  const activeManual = manualChoice.owner === choiceOwner ? manualChoice : null;

  const resolved = useMemo(() => {
    const { list, allowUltra } = activeCatalog;
    const visible = (id: string | undefined) => {
      const hit = findModelEntry(list, id, backend);
      return hit && !hit.hidden ? hit : undefined;
    };
    if (!creating) {
      // API 保存只替换可选目录。已有会话即使正在使用隐藏或刚移除的模型，也不能被切到第一项。
      const selected = activeManual?.selectedId || threadModel;
      const current = findModelEntry(list, selected, backend);
      const first = visible(activeCatalog.defaultModel) ?? list.find(m => !m.hidden);
      return {
        selectedId: threadId && selected ? (current?.id ?? selected) : current && !current.hidden ? current.id : (first?.id ?? ""),
        effort: activeManual?.effort || threadEffort || activeCatalog.defaultReasoningEffort || "",
      };
    }

    const rememberedModel = visible(rememberedNewChat.model);
    const defaultsModel = backend === "codex" ? visible(codexCreationDefaults?.model) : undefined;
    const selectedId =
      visible(activeManual?.selectedId)?.id ??
      (list.length === 0 ? activeManual?.selectedId : undefined) ??
      rememberedModel?.id ??
      (list.length === 0 ? rememberedNewChat.model : undefined) ??
      defaultsModel?.id ??
      (backend === "codex" && list.length === 0 ? codexCreationDefaults?.model : undefined) ??
      visible(activeCatalog.defaultModel)?.id ??
      list.find(m => !m.hidden)?.id ??
      "";
    const activeModel = findModelEntry(list, selectedId, backend);
    const efforts = activeModel ? resolveComposerReasoningEffortOptions(activeModel, { allowUltra }).map(opt => opt.value) : [];
    const okEffort = (value: string | undefined): value is string => Boolean(value && (efforts.length === 0 || efforts.includes(value)));
    let effort = "";
    if (okEffort(activeManual?.effort)) {
      effort = activeManual!.effort;
    } else if (okEffort(rememberedNewChat.reasoningEffort) && modelIdsMatch(selectedId, rememberedNewChat.model, list, backend)) {
      // 用户要求深度和模型成对记忆；旧模型失效、能力变化或切换模型后不能套用另一模型的等级。
      effort = rememberedNewChat.reasoningEffort;
    } else if (backend === "claude" || backend === "antigravity") {
      effort = okEffort(activeCatalog.defaultReasoningEffort) ? activeCatalog.defaultReasoningEffort : defaultEffortForModel(activeModel, allowUltra);
    } else if (codexCreationDefaults && modelIdsMatch(selectedId, codexCreationDefaults.model, list, backend)) {
      effort = okEffort(codexCreationDefaults.reasoningEffort) ? codexCreationDefaults.reasoningEffort : defaultEffortForModel(activeModel, allowUltra);
    } else if (codexSessionDefaultsEnabled) {
      effort = codexCreationDefaults || rememberedModel ? defaultEffortForModel(activeModel, allowUltra) : "";
    } else {
      effort =
        okEffort(activeCatalog.defaultReasoningEffort) && modelIdsMatch(selectedId, activeCatalog.defaultModel, list, backend)
          ? activeCatalog.defaultReasoningEffort
          : defaultEffortForModel(activeModel, allowUltra);
    }
    return { selectedId, effort };
  }, [
    activeCatalog,
    activeManual,
    backend,
    codexCreationDefaults,
    codexSessionDefaultsEnabled,
    creating,
    rememberedNewChat,
    threadEffort,
    threadId,
    threadModel,
  ]);

  const latestSelectedIdRef = useRef(resolved.selectedId);
  latestSelectedIdRef.current = resolved.selectedId;

  const catalogMeta = useMemo<ComposerModelCatalogMeta>(
    () => ({
      models: activeCatalog.list,
      loadedAt: activeCatalog.loadedAt,
      ready: activeCatalog.ready,
      fastModeAvailability: activeCatalog.fastModeAvailability,
      fastModelAliases: activeCatalog.fastModelAliases,
      error: activeCatalog.error,
    }),
    [activeCatalog],
  );
  const selectModel = useCallback(
    (nextModelId: string) => {
      const nextEffort = defaultEffortForModel(findModelEntry(activeCatalog.list, nextModelId, backend), activeCatalog.allowUltra, resolved.effort);
      latestSelectedIdRef.current = nextModelId;
      setManualChoice({ owner: choiceOwner, selectedId: nextModelId, effort: nextEffort });
      return { modelId: nextModelId, effort: nextEffort };
    },
    [activeCatalog.allowUltra, activeCatalog.list, backend, choiceOwner, resolved.effort],
  );
  const selectEffort = useCallback(
    (nextEffort: string) => {
      const currentModelId = latestSelectedIdRef.current || resolved.selectedId;
      setManualChoice(prev => ({
        owner: choiceOwner,
        selectedId: prev.owner === choiceOwner && prev.selectedId ? prev.selectedId : currentModelId,
        effort: nextEffort,
      }));
      return { modelId: currentModelId, effort: nextEffort };
    },
    [choiceOwner, resolved.selectedId],
  );

  return {
    list: activeCatalog.list,
    selectedId: resolved.selectedId,
    effort: resolved.effort,
    allowUltra: activeCatalog.allowUltra,
    catalogMeta,
    selectModel,
    selectEffort,
  };
}
export function resolveThreadCompactionControlState(params: {
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly compaction: Readonly<Record<string, unknown>> | null | undefined;
  readonly activeBackend: ConversationBackend;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly readOnly: boolean;
  readonly activeConnected: boolean;
  readonly isRunning: boolean;
  readonly sendingOrBusy: boolean;
  readonly hasPendingReceipts: boolean;
  readonly editingMessage: boolean;
  readonly editingQueued: boolean;
}): {
  readonly compacting: boolean;
  readonly compactionState: CompactionStateSnapshot | null;
  readonly canCompact: boolean;
  readonly compactionDisabled: boolean;
} {
  const rawCaps = params.thread?.capabilities;
  const threadCaps = rawCaps && typeof rawCaps === "object" && !Array.isArray(rawCaps) ? (rawCaps as Record<string, unknown>) : null;
  const rawState = params.compaction?.state;
  const recordState: CompactionStateSnapshot["state"] =
    rawState === "pending" || rawState === "running" || rawState === "unknown" ? rawState : params.compaction?.active === true ? "running" : "idle";
  const compacting = recordState !== "idle";
  const compactionState: CompactionStateSnapshot | null = compacting
    ? {
        state: recordState,
        receiptId: readNonEmptyString(params.compaction?.receiptId) ?? null,
        acknowledged: params.compaction?.acknowledged === true,
        nativeConfirmed: Boolean(params.compaction?.turnId || params.compaction?.itemId),
      }
    : null;
  // 按 v0.1.3 基线还原（UIP-0196 / session-menu-controller.js:773-805）：
  // 依据服务端与会话 compact 能力计算“＋”菜单压缩项可见性与可用态（桌面与手机共用）。
  const canCompact = params.capabilities.compact !== false && (params.creating || threadCaps?.compact !== false);
  const runningCompactAllowed =
    params.activeBackend === "claude"
      ? threadCaps?.remoteQueue === true || threadCaps?.nativeQueue === true
      : params.activeBackend === "antigravity"
        ? threadCaps?.compact !== false
        : false;
  const compactionDisabled =
    params.creating ||
    !params.selectedThreadId ||
    params.thread?.id !== params.selectedThreadId ||
    params.readOnly ||
    !params.activeConnected ||
    params.sendingOrBusy ||
    params.hasPendingReceipts ||
    (params.isRunning && !runningCompactAllowed) ||
    params.editingMessage ||
    params.editingQueued ||
    compacting ||
    (params.activeBackend === "antigravity" && threadCaps?.compact === false);
  return { compacting, compactionState, canCompact, compactionDisabled };
}

// 按 v0.1.3 基线还原（UIP-0037 / selection-state.js:31-60, page-lifecycle.js:577-595）：
// 同步地址栏 #thread=<id> 并在浏览器前进/后退时切换对应会话或新建页；手机端阅读器返回栈保留当前 #thread=<id> 不误触发切换。
function useThreadHashHistorySync(params: {
  readonly active: boolean;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly sidebar: Readonly<{
    readonly threads?: readonly SidebarThreadEntry[];
    readonly pinned?: readonly SidebarThreadEntry[];
    readonly projects?: readonly { readonly threads?: readonly SidebarThreadEntry[] }[];
  }> | null;
  readonly onSwitchSessionView: (opts: {
    readonly thread?: SidebarThreadEntry;
    readonly projectId?: string | null;
    readonly replaceHistory?: boolean;
  }) => Promise<void>;
}) {
  const { active, creating, selectedThreadId, selectedProjectId, sidebar, onSwitchSessionView } = params;
  const prevSelectedThreadIdRef = useRef<string | null>(selectedThreadId);

  useEffect(() => {
    const prevId = prevSelectedThreadIdRef.current;
    prevSelectedThreadIdRef.current = selectedThreadId;
    if (!active) return;
    if (!creating && selectedThreadId) {
      syncThreadHash(selectedThreadId, { replace: true });
    } else if (prevId && !selectedThreadId) {
      syncNewChatHash({ replace: true });
    }
  }, [active, creating, selectedThreadId]);

  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const handlePopState = () => {
      const hashThread = new URLSearchParams(window.location.hash.slice(1)).get("thread")?.trim() || null;
      if (hashThread) {
        if (!creating && hashThread === selectedThreadId) return;
        const known =
          sidebar?.threads?.find(item => item.id === hashThread) ??
          sidebar?.pinned?.find(item => item.id === hashThread) ??
          sidebar?.projects?.flatMap(p => p.threads ?? []).find(item => item.id === hashThread);
        void onSwitchSessionView({
          thread: {
            id: hashThread,
            title: known?.title || "会话",
            backend: known?.backend,
            instanceId: known?.instanceId,
          },
          replaceHistory: true,
        });
      } else if (!creating && selectedThreadId) {
        void onSwitchSessionView({ projectId: selectedProjectId, replaceHistory: true });
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [active, creating, onSwitchSessionView, selectedProjectId, selectedThreadId, sidebar]);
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
  const [creationResetToken, setCreationResetToken] = useState(0);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedInstanceId, setSelectedInstanceId] = useState("");
  const [sharedSettingsSnap, setSharedSettingsSnap] = useState(() => runtime.settingsRuntimeBridge.sharedSettings.getSnapshot());
  const [draft, setDraft] = useState<ComposerDraftPayload>(EMPTY_COMPOSER_DRAFT);
  const [fileSearch, setFileSearch] = useState<{ list: readonly WorkspaceFileCandidate[]; loading: boolean }>({ list: [], loading: false });
  const [inlineOp, setInlineOp] = useState<InlineOpState>({ editId: null, editBusy: false, retryId: null });
  const [dockMode, setDockMode] = useState<ApprovalDockMode>("card");
  const [confirmState, setConfirmState] = useState<ConfirmActionState>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const trustConfirmResolveRef = useRef<((confirmed: boolean) => void) | null>(null);
  const settleTrustConfirm = useCallback((confirmed: boolean) => {
    const resolve = trustConfirmResolveRef.current;
    trustConfirmResolveRef.current = null;
    if (resolve) resolve(confirmed);
  }, []);
  const requestClaudeProjectTrust = useCallback(
    (info: { readonly instanceLabel: string; readonly trustPath: string }) => {
      settleTrustConfirm(false);
      return new Promise<boolean>(resolve => {
        trustConfirmResolveRef.current = resolve;
        setConfirmState({ kind: "claude-project-trust", instanceLabel: info.instanceLabel, trustPath: info.trustPath });
      });
    },
    [settleTrustConfirm],
  );
  useEffect(() => {
    // 切换项目、实例、退出新建页或切换授权域时自动取消未决的 Claude 项目目录信任弹窗，防止旧确认串用于新目标。
    settleTrustConfirm(false);
    setConfirmState(prev => (prev?.kind === "claude-project-trust" ? null : prev));
  }, [authState.authScope, creating, selectedInstanceId, selectedProjectId, settleTrustConfirm]);
  const [threadLoadError, setThreadLoadError] = useState<{ readonly threadId: string; readonly message: string } | null>(null);
  const lastSavedNewChatRef = useRef("");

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
    // 按 v0.1.3 基线还原（UIP-0037 / selection.js:118）：进入新建会话时清理地址栏 #thread 参数。
    syncNewChatHash();
    runtime.consumePendingNativeProject();
  }, [runtime]);

  const threadInst = readNonEmptyString(threadSlice?.thread?.instanceId);
  const activeBackend: ConversationBackend =
    !creating && selectedThreadId
      ? inferConversationBackend(readNonEmptyString(threadSlice?.thread?.backend), selectedThreadId)
      : (creationInstance?.backend ?? "codex");
  const activeInstanceId = creating ? (creationInstance?.id ?? "") : (threadInst ?? enabledInstances.find(item => item.backend === activeBackend)?.id ?? "");
  const authScopeKey = authState.authScope || "local";
  const transportConnected = sessionState.transportConnected === true;
  const activeConnected = (!creating || creationInstance?.ready === true) && resolveBackendConnected(activeBackend, { transportConnected });
  const codexSessionDefaultsEnabled = authState.capabilities.codexSessionDefaults === true;
  const [defaultsCatalogVersion, setDefaultsCatalogVersion] = useState(0);
  const bumpDefaultsCatalogVersion = useCallback(() => setDefaultsCatalogVersion(v => v + 1), []);
  const rememberedNewChat = useMemo<RememberedNewChatChoice>(
    () => (sharedSettingsSnap.ready ? readRememberedNewChatChoice(sharedSettingsSnap.settings, activeInstanceId) : {}),
    [activeInstanceId, sharedSettingsSnap],
  );
  const codexDefaultsKey =
    authState.authenticated && creating && activeBackend === "codex" && codexSessionDefaultsEnabled && activeInstanceId
      ? JSON.stringify([authScopeKey, activeInstanceId, selectedProjectId ?? "", defaultsCatalogVersion])
      : "";
  const codexCreationDefaults = useCodexCreationDefaults(codexDefaultsKey, activeConnected, activeInstanceId, selectedProjectId, transport, showNotice);
  const modelState = useComposerModels({
    composer,
    scope: authState.authenticated ? authScopeKey : null,
    backend: activeBackend,
    instanceId: activeInstanceId,
    creating,
    threadId: creating ? undefined : (selectedThreadId ?? undefined),
    threadModel: creating ? undefined : threadSlice?.thread?.model,
    threadEffort: creating ? undefined : threadSlice?.thread?.reasoningEffort,
    rememberedNewChat,
    codexCreationDefaults,
    codexSessionDefaultsEnabled,
    creationResetToken,
    onCatalogInvalidated: bumpDefaultsCatalogVersion,
  });
  const rememberNewChatSettings = useCallback(
    (patch: RememberedNewChatChoice) => {
      if (!creating || !activeInstanceId) return;
      if (activeBackend !== "codex" && activeBackend !== "claude" && activeBackend !== "antigravity") return;
      const sig = JSON.stringify([authScopeKey, activeInstanceId, patch]);
      if (lastSavedNewChatRef.current === sig) return;
      lastSavedNewChatRef.current = sig;
      void runtime.settingsRuntimeBridge.sharedSettings.saveSharedSettings({ newChat: { [activeInstanceId]: patch } }).catch(error => {
        if (lastSavedNewChatRef.current === sig) lastSavedNewChatRef.current = "";
        showNotice(`新会话偏好未能共享：${error instanceof Error ? error.message : String(error)}`, true);
      });
    },
    [activeBackend, activeInstanceId, authScopeKey, creating, runtime.settingsRuntimeBridge.sharedSettings, showNotice],
  );
  // 按 v0.1.3 基线还原（UIP-0038 / UIP-0105 / session-tools.js:211-212,521）：无项目新建会话页保留独立阅读器作用域 `new:`，使桌面顶栏右上角 .workspace-reader-toggle 始终可见并可打开新标签页；真实目标存在性由 hasReaderTarget 独立判定。
  const activeScopeKey = creating ? `new:${selectedProjectId ?? ""}` : selectedThreadId ? `thread:${selectedThreadId}` : null;
  const hasReaderTarget = Boolean(creating ? selectedProjectId : selectedThreadId);
  const readerIdentity = useMemo(
    () => ({ scopeKey: activeScopeKey ?? undefined, threadId: selectedThreadId, projectId: selectedProjectId }),
    [activeScopeKey, selectedProjectId, selectedThreadId],
  );
  // 稳定透传给 WorkspaceReader / useOpenInAppsPrefetch 的打开方式查询回调，避免每次根组件渲染重建下游预热句柄（UIP-0003 / UIP-0237 / UIP-0299 / UIP-0305）。
  const handleLoadOpenInApps = useCallback(
    async (target: { readonly path: string }) => (await reader.loadOpenInTargets(readerIdentity, target.path)).targets,
    [reader, readerIdentity],
  );

  const saveSharedSettings = useCallback(
    (patch: Record<string, unknown>) => runtime.settingsRuntimeBridge.sharedSettings.saveSharedSettings(patch),
    [runtime.settingsRuntimeBridge.sharedSettings],
  );
  const refreshSharedSettings = useCallback(
    (force?: boolean) => runtime.settingsRuntimeBridge.sharedSettings.refreshSharedSettings(force),
    [runtime.settingsRuntimeBridge.sharedSettings],
  );
  const isRunning = isThreadSliceActive(threadSlice);
  const composerEditorHandleRef = useRef<PromptEditorHandle | null>(null);
  const rawThreadFastMode = (threadSlice?.thread as Record<string, unknown> | undefined)?.fastMode;
  const aux = useWorkspaceRootAux({
    ownerKey: OWNER,
    authenticated: authState.authenticated,
    connected: activeConnected,
    readOnly: authState.readOnly,
    metricsActive: activeRoute === "sessions" && transportConnected,
    isRunning,
    creating,
    selectedThreadId,
    selectedProjectId,
    activeBackend,
    activeInstanceId,
    selectedModelId: modelState.selectedId,
    modelCatalog: modelState.catalogMeta,
    rememberedNewChat,
    codexCreationDefaults,
    onRememberNewChat: rememberNewChatSettings,
    capabilities: authState.capabilities,
    draft,
    updateDraft,
    composer,
    approval,
    transport,
    showNotice,
    saveSharedSettings,
    refreshSharedSettings,
    // 按 v0.1.3 基线还原（UIP-0218）：透传共享设置已保存的 promptOptimization 与就绪状态，驱动设置弹窗回显已存配置与默认系统提示词。
    sharedSettingsReady: sharedSettingsSnap.ready,
    sharedPromptOptimization: sharedSettingsSnap.settings.promptOptimization,
    isAndroidContainer,
    authScope: authScopeKey,
    threadFastMode: typeof rawThreadFastMode === "boolean" ? rawThreadFastMode : undefined,
    threadMeta: (threadSlice?.thread as Record<string, unknown> | undefined) ?? null,
    // 按 v0.1.3 基线还原（UIP-0167）：透传当前会话轮次记录供 useWorkspaceRootAux 推导工具耗时与压缩耗时（桌面与手机共用）。
    threadTurns: creating ? undefined : (threadSlice?.turns as readonly Readonly<Record<string, unknown>>[] | undefined),
    composerEditorHandleRef,
  });

  useEffect(() => useReaderStore.getState().setActiveSessionScope(activeScopeKey), [activeScopeKey]);

  // 按 v0.1.3 基线还原（UIP-0092 / UIP-0107 / UIP-0108）：同步共享设置快照（projectThreadLimit 与 settings.newChat 记忆）。
  useEffect(() => {
    const syncSharedSettings = () => {
      const snap = runtime.settingsRuntimeBridge.sharedSettings.getSnapshot();
      setSharedSettingsSnap(snap);
      const sharedLimit = snap.settings.projectThreadLimit;
      const fallbackLimit = runtime.settingsRuntimeBridge.appearance.getState().projectThreadLimit;
      workspaceStores.sidebar.getState().setProjectThreadLimit(typeof sharedLimit === "number" ? sharedLimit : fallbackLimit);
    };
    syncSharedSettings();
    return runtime.settingsRuntimeBridge.sharedSettings.subscribe(syncSharedSettings);
  }, [runtime.settingsRuntimeBridge]);

  useEffect(() => {
    if (!authState.authenticated || !draftDirtyRef.current) return;
    const tid = creating ? null : selectedThreadId;
    const timer = setTimeout(() => {
      draftDirtyRef.current = false;
      void composer.saveDraft(tid, draft).catch(() => {});
    }, 300);
    return () => clearTimeout(timer);
  }, [authState.authenticated, composer, creating, draft, selectedThreadId]);

  const { clearQueuedEditMeta, resetNewChatDraftAux } = aux;

  const switchSessionView = useCallback(
    async (opts: { readonly thread?: SidebarThreadEntry; readonly projectId?: string | null; readonly replaceHistory?: boolean }) => {
      setActiveRoute("sessions");
      const threadId = opts.thread?.id ?? null;
      if (threadId) setCreating(false);
      else {
        workspaceStores.receipt.getState().resetOwnerRequests(OWNER);
        workspaceStores.syncFromCoreState({ selectedThreadId: null });
        setCreating(true);
        setSelectedProjectId(opts.projectId ?? null);
        setCreationResetToken(v => v + 1);
        resetNewChatDraftAux();
        if (!opts.replaceHistory) syncNewChatHash();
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
        await conversation.selectAndLoadThread(opts.thread.id, {
          backend,
          instanceId: opts.thread.instanceId,
          replaceHistory: opts.replaceHistory,
        });
      } catch (err) {
        // S5：历史加载失败仅在正文内渲染无框错误状态块，不再弹出多余红色底部 Toast
        const msg = err instanceof Error ? err.message : "加载会话失败";
        setThreadLoadError({ threadId: opts.thread.id, message: msg });
      }
    },
    [composer, conversation, resetNewChatDraftAux],
  );

  useThreadHashHistorySync({
    active: authState.authenticated && authState.phase === "connected",
    creating,
    selectedThreadId,
    selectedProjectId,
    sidebar: sessionState.sidebar,
    onSwitchSessionView: switchSessionView,
  });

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
        requireClaudeProjectTrust: creating && activeBackend === "claude" && authState.capabilities.claudeProjectTrust === true,
        confirmClaudeProjectTrust: requestClaudeProjectTrust,
        draft: {
          ...payload,
          model: payload.modelId,
          ...(creating && activeBackend === "codex" && authState.capabilities.fastMode === true
            ? { fastMode: Boolean(aux.fastMode?.enabled && !aux.fastMode?.disabled) }
            : {}),
        },
      });
      if (outcome.status === "completed" || outcome.status === "queued") {
        draftDirtyRef.current = false;
        setDraft(EMPTY_COMPOSER_DRAFT);
        clearQueuedEditMeta();
        if (creating && outcome.threadId) {
          resetNewChatDraftAux();
          setCreationResetToken(v => v + 1);
          setCreating(false);
          void conversation.selectAndLoadThread(outcome.threadId, { backend: activeBackend, instanceId: activeInstanceId }).catch(() => {});
          void sidebar.loadSidebar({ fresh: true }).catch(() => {});
        }
      } else if (outcome.error) showNotice(outcome.error, outcome.status === "failed");
    },
    [
      activeBackend,
      activeConnected,
      activeInstanceId,
      authState.capabilities.claudeProjectTrust,
      authState.capabilities.fastMode,
      aux.fastMode?.disabled,
      aux.fastMode?.enabled,
      clearQueuedEditMeta,
      composer,
      conversation,
      creating,
      requestClaudeProjectTrust,
      resetNewChatDraftAux,
      selectedProjectId,
      selectedThreadId,
      showNotice,
      sidebar,
    ],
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
  // 按 v0.1.3 基线还原（UIP-0106 / shell.js:561, selection.js:97, selection-state.js:21-30）：点击「＋ 新建会话」默认继承当前选中会话所属且仍存在的项目（桌面与手机抽屉共用）。
  const resolveSelectedThreadProjectId = useCallback((): string | null => {
    if (creating || !selectedThreadId) return null;
    const directProjectId = readNonEmptyString((threadSlice?.thread as Record<string, unknown> | undefined)?.projectId);
    const summaryProjectId = [...sidebarData.recent, ...sidebarData.pinned].find(item => item.id === selectedThreadId)?.projectId;
    const groupProjectId = sidebarData.groups.find(group => group.threads?.some(item => item.id === selectedThreadId))?.id;
    const candidate = directProjectId ?? summaryProjectId ?? groupProjectId ?? null;
    return candidate && sidebarData.projects.some(project => project.id === candidate) ? candidate : null;
  }, [creating, selectedThreadId, sidebarData.groups, sidebarData.pinned, sidebarData.projects, sidebarData.recent, threadSlice?.thread]);
  // 按 v0.1.3 基线还原（UIP-0304）：固定 onMarkRead 回调引用，避免父组件重渲染引发 ConversationPane 重复 markRead 请求风暴。
  const handleMarkRead = useCallback(
    (threadId: string) => {
      void conversation.reportThreadRead(threadId);
    },
    [conversation],
  );
  // 只在服务明确移除时解除新会话的项目选择，不能因筛选、分页或临时断线清空草稿或退出已打开的会话。
  useEffect(() => {
    if (selectedProjectId && sessionState.sidebar?.removedProjectIds?.includes(selectedProjectId)) setSelectedProjectId(null);
  }, [selectedProjectId, sessionState.sidebar?.removedProjectIds]);
  useEffect(() => {
    setConfirmState(current => (current?.kind === "remove-project" ? null : current));
  }, [authState.authScope]);
  const threadRec = threadSlice?.thread as Record<string, unknown> | undefined;
  const passiveActiveTurnId = readNonEmptyString(threadRec?.passiveActiveTurnId) ?? null;
  const passiveStartedAtMs =
    typeof threadRec?.passiveStartedAtMs === "number" && Number.isFinite(threadRec.passiveStartedAtMs) ? threadRec.passiveStartedAtMs : null;
  // 按 v0.1.3 基线还原（UIP-0126、UIP-0127、UIP-0128、UIP-0129）：透传 threadId、运行态与 Antigravity 被动唤醒起点，驱动整轮耗时、活动组归并与子智能体目标校验（桌面与手机共用）。
  const transcriptItems = useMemo(
    () =>
      projectTurnsToTranscript(threadSlice?.turns, {
        backend: activeBackend,
        sessionPlan: threadSlice?.sessionPlan,
        threadId: creating ? null : selectedThreadId,
        threadRunning: isRunning,
        passiveActiveTurnId,
        passiveStartedAtMs,
      }),
    [activeBackend, creating, isRunning, passiveActiveTurnId, passiveStartedAtMs, selectedThreadId, threadSlice?.sessionPlan, threadSlice?.turns],
  );
  const { approvals, questions, elicitations, dockRequestOrder } = useMemo(
    () => projectDockEntries(receiptOwner?.approvals ?? [], receiptOwner?.questions ?? []),
    [receiptOwner?.approvals, receiptOwner?.questions],
  );
  const queuedMessages = useMemo(() => projectQueuedMessages(threadSlice?.queue.messages), [threadSlice?.queue.messages]);
  const pendingReceipts = useMemo(() => projectPendingReceipts(receiptOwner?.pending), [receiptOwner?.pending]);
  const compactionControl = useMemo(
    () =>
      resolveThreadCompactionControlState({
        capabilities: authState.capabilities,
        thread: (threadSlice?.thread as Record<string, unknown> | undefined) ?? null,
        compaction: (threadSlice?.compaction as Record<string, unknown> | undefined) ?? null,
        activeBackend,
        creating,
        selectedThreadId,
        readOnly: authState.readOnly,
        activeConnected,
        isRunning,
        sendingOrBusy: receiptOwner?.activities.sending === true || receiptOwner?.activities.busy === true || receiptOwner?.activities.stopping === true,
        hasPendingReceipts: pendingReceipts.length > 0,
        editingMessage: Boolean(inlineOp.editId),
        editingQueued: aux.editingQueued,
      }),
    [
      activeBackend,
      activeConnected,
      authState.capabilities,
      authState.readOnly,
      aux.editingQueued,
      creating,
      inlineOp.editId,
      isRunning,
      pendingReceipts.length,
      receiptOwner?.activities.busy,
      receiptOwner?.activities.sending,
      receiptOwner?.activities.stopping,
      selectedThreadId,
      threadSlice?.compaction,
      threadSlice?.thread,
    ],
  );
  const { compacting: compactionLocked, compactionState, canCompact, compactionDisabled } = compactionControl;
  const handleTriggerCompaction = useCallback(() => {
    if (creating || !selectedThreadId || compactionDisabled) return;
    const modelChanged = Boolean(modelState.selectedId && !modelIdsMatch(modelState.selectedId, threadSlice?.thread?.model, modelState.list, activeBackend));
    const effortChanged = Boolean(modelState.effort && (modelChanged || modelState.effort !== (threadSlice?.thread?.reasoningEffort || "")));
    const choice =
      activeBackend === "claude" || activeBackend === "antigravity"
        ? {
            ...(modelChanged ? { model: modelState.selectedId } : {}),
            ...(effortChanged ? { reasoningEffort: modelState.effort } : {}),
          }
        : {};
    void conversation.triggerCompaction(selectedThreadId, choice).catch(error => {
      showNotice(error instanceof Error ? error.message : "上下文压缩失败", true);
    });
  }, [
    activeBackend,
    compactionDisabled,
    conversation,
    creating,
    modelState.effort,
    modelState.list,
    modelState.selectedId,
    selectedThreadId,
    showNotice,
    threadSlice?.thread?.model,
    threadSlice?.thread?.reasoningEffort,
  ]);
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
    // 按 v0.1.3 基线还原（UIP-0039 / selection.js:149）：新建会话态无论是否已选或继承项目，顶栏主标题固定展示「新建会话」（项目与环境说明由副标题/项目选择器承载）。
    if (creating) return "新建会话";
    return readNonEmptyString(threadSlice?.thread?.title) ?? sidebarData.recent.find(t => t.id === selectedThreadId)?.title ?? "会话";
  }, [creating, selectedThreadId, sidebarData.recent, threadSlice?.thread?.title]);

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
  // 按 v0.1.3 基线还原（UIP-0100）：/api/session 返回的 File Explorer 原生彩色 PNG 存于 authState.sessionSnapshot.openInExplorerIcon，供项目右键与文件菜单复用。
  const explorerIconFallback =
    readNonEmptyString(authState.sessionSnapshot?.openInExplorerIcon) ??
    readNonEmptyString((authState as unknown as Record<string, unknown>).openInExplorerIcon) ??
    null;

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
      if (hasReaderTarget && activeScopeKey) void reader.openFileTab(readerIdentity, path, { line });
    },
    onOpenIndependentWindow: isDesktopClient
      ? path => {
          void runtime.openPreviewInWindow(buildPreviewWindowTarget({ kind: "file", path }, { creating, selectedThreadId, selectedProjectId }));
        }
      : undefined,
    onQuoteFileMention: (quotePath, isDir) => {
      const editorHandle = composerEditorHandleRef.current;
      if (editorHandle?.insertFileMention) {
        editorHandle.insertFileMention({ path: quotePath, isDir });
        editorHandle.focus?.();
        return;
      }
      updateDraft(prev => {
        if (prev.fileMentions.some(item => item.path === quotePath)) return prev;
        return { ...prev, fileMentions: [...prev.fileMentions, { path: quotePath, isDir }] };
      });
    },
    onCopyText: copyText,
    onShowNotice: showNotice,
  });

  const ownershipSessionSnapshot = useMemo(
    () => ({
      ...(authState.sessionSnapshot ?? {}),
      capabilities: authState.capabilities,
      readOnly: authState.readOnly,
    }),
    [authState.capabilities, authState.readOnly, authState.sessionSnapshot],
  );

  const externalOwnership = useExternalOwnershipActions({
    creating,
    threadId: selectedThreadId,
    thread: (threadSlice?.thread as Readonly<Record<string, unknown>> | null) ?? null,
    externalWriter: threadSlice?.externalWriter === true,
    sessionSnapshot: ownershipSessionSnapshot,
    authScope: authState.authScope,
    connected: activeConnected,
    readOnly: authState.readOnly,
    reloadThread: tid => conversation.reloadThread(tid),
    getLatestThread: tid => {
      const slice = workspaceStores.threadLive.getState().byThreadId[tid];
      if (!slice) return null;
      return { ...(slice.thread ?? { id: tid }), externalWriter: slice.externalWriter || slice.thread?.externalWriter === true };
    },
    transport,
    showNotice,
    onReleasedFocus: () => composerEditorHandleRef.current?.focus?.(),
  });

  const activeConversationSubtitle = useMemo(() => {
    // 按 v0.1.3 基线还原（UIP-0039 / UIP-0104）：新建会话页顶栏副标题统一随当前所选本机/WSL 实例动态展示（本机“在本机创建会话”、WSL“在 WSL（<发行版>）创建会话”或回退“在 WSL 创建会话”），不写死静态文案也不在选项目后改显项目路径。
    if (creating) {
      return creationLocationText(activeInstanceId, sessionState.instances);
    }
    // 用户要求（2026-12-18 补充 Bug 6 / 对齐 baseline history.js:742 & selection.js:359）：
    // WSL 实例会话在项目路径前显示所属 WSL 发行版名（如 `wsl-elves-us · E:\code\junes\test`），桌面与手机顶栏共用。
    const mergedMeta = activeThreadMeta
      ? {
          ...(fallbackThreadMeta ?? {}),
          ...activeThreadMeta,
          wslDistribution:
            readNonEmptyString((activeThreadMeta as Record<string, unknown>).wslDistribution) ?? fallbackThreadMeta?.wslDistribution ?? undefined,
          instanceId: readNonEmptyString((activeThreadMeta as Record<string, unknown>).instanceId) ?? fallbackThreadMeta?.instanceId ?? undefined,
          cwd: readNonEmptyString(activeThreadMeta.cwd) ?? fallbackThreadMeta?.cwd ?? undefined,
        }
      : fallbackThreadMeta;
    return threadLocation(mergedMeta, sessionState.instances) || readNonEmptyString(activeThreadMeta?.cwd) || "";
  }, [activeInstanceId, activeThreadMeta, creating, fallbackThreadMeta, sessionState.instances]);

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

  // 按 v0.1.3 基线还原（UIP-0129 / subagents.js:163-168）：主会话正文子智能体过程卡片点击后按 ID 在右侧标签页（手机端整页）打开只读子智能体详情。
  const handleOpenSubagentById = useCallback(
    (subagentId: string) => {
      const targetId = subagentId.trim();
      if (creating || !selectedThreadId || !activeScopeKey || !targetId) return;
      const fromMenu = [...(sideMenuSnapshot?.subagents ?? []), ...(sideMenuSnapshot?.completedSubagents ?? [])].find(entry => entry.id === targetId);
      if (fromMenu) {
        openSubagentTab(fromMenu);
        return;
      }
      const toReaderSubagentStatus = (status: string, running?: boolean): "active" | "completed" | "unknown" =>
        running || status === "active" ? "active" : status === "unknown" ? "unknown" : "completed";
      for (const item of transcriptItems) {
        if (item.subagent?.subagentId === targetId) {
          openSubagentTab({ id: targetId, name: item.subagent.name, status: toReaderSubagentStatus(item.subagent.status, item.subagent.running) });
          return;
        }
        const nested = item.activityEntries?.find(entry => entry.kind === "subagent" && entry.subagent.subagentId === targetId);
        if (nested && nested.kind === "subagent") {
          openSubagentTab({
            id: targetId,
            name: nested.subagent.name,
            status: toReaderSubagentStatus(nested.subagent.status, nested.subagent.running),
          });
          return;
        }
      }
      openSubagentTab({ id: targetId, name: "子智能体" });
    },
    [activeScopeKey, creating, openSubagentTab, selectedThreadId, sideMenuSnapshot?.completedSubagents, sideMenuSnapshot?.subagents, transcriptItems],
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
  const notifyDockOutcome = (result: unknown) => {
    void Promise.resolve(result).then(res => {
      if (!res || typeof res !== "object") return;
      const rec = res as { readonly status?: string; readonly error?: string };
      if ((rec.status === "failed" || rec.status === "validation_error") && rec.error) {
        showNotice(rec.error, true);
      }
    });
  };
  const cancelOrDecline = (tid: string, id: string, kind: string, method?: string) =>
    kind === "cancel" ? approval.cancelElicitation(OWNER, tid, id, method) : approval.declineElicitation(OWNER, tid, id, method);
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
                          void conversation
                            .selectAndLoadThread(tid, { backend: activeBackend, instanceId: activeInstanceId, replaceHistory: true })
                            .catch(() => {});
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
          // 按 v0.1.3 基线还原（UIP-0099 / UIP-0100）：本机桌面项目右键第 3 项显示「在资源管理器中打开」并复用彩色 File Explorer PNG；远程 PC、手机、PWA 与 Android 不提供。
          canOpenInExplorer: isDesktopClient && workspaceOpenInSupported,
          explorerIconFallback,
          canOpenInLocalApp: isDesktopClient && workspaceOpenInSupported,
          canAutoNameThread: authState.capabilities.conversationNaming !== false,
          priorityClearing,
          onSelectThread: thread => void switchSessionView({ thread }),
          onViewModeChange: mode => void sidebar.setViewMode(mode),
          onToggleShowPinnedInRecent: show => void sidebar.setShowPinned(show),
          onPrioritySortChange: sort => void sidebar.setPrioritySort(sort),
          onClearPriorityRead: ids => void sidebar.clearRecentPriority(ids),
          onLoadMore: () => void sidebar.loadMoreSidebar(),
          onNewSession: () => void switchSessionView({ projectId: resolveSelectedThreadProjectId() }),
          onNewSessionInProject: project => void switchSessionView({ projectId: project.id }),
          onAddProject: isDesktopClient ? () => void runtime.requestAddFolder() : undefined,
          onTogglePinThread: thread => void sidebar.togglePinThread(thread.id, !thread.pinned),
          onTogglePinProject: project => void sidebar.togglePinProject(project.id, !project.pinned),
          onRemoveProject: project => setConfirmState({ kind: "remove-project", project }),
          onOpenProjectInExplorer:
            isDesktopClient && workspaceOpenInSupported
              ? project => {
                  void reader.openInApplication({ scopeKey: `project:${project.id}`, projectId: project.id }, "fileManager").catch(err => {
                    showNotice(err instanceof Error ? err.message : "无法打开工作区应用。", true);
                  });
                }
              : undefined,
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
          onMarkRead: handleMarkRead,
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
          onApproveDecision: withThread((tid, id: string, decision, extra?: { readonly optionId?: string }) => {
            const raw = receiptOwner?.approvals.find(a => a.id === id);
            if (!raw) return;
            notifyDockOutcome(approval.submitApproval(OWNER, tid, raw, { decision, optionId: extra?.optionId }));
          }),
          onSubmitQuestion: withThread((tid, payload) => {
            const raw = findQuestion(payload.requestId);
            if (!raw) return;
            const projected = questions.find(q => q.id === payload.requestId);
            const questionIds = projected?.questions.map(q => q.id);
            const map = buildQuestionAnswerMap(payload.answers, payload.customInputs, questionIds);
            notifyDockOutcome(
              raw.isAsync
                ? approval.submitAsyncQuestion(OWNER, tid, raw, map, { fields: projected?.questions })
                : approval.submitBlockingQuestion(OWNER, tid, raw, map, projected?.questions),
            );
          }),
          onSkipQuestion: withThread((tid, id: string) => {
            const raw = findQuestion(id);
            if (!raw) return;
            notifyDockOutcome(
              raw.isAsync
                ? approval.submitAsyncQuestion(OWNER, tid, raw, null, { skip: true })
                : raw.method === "item/tool/requestUserInput"
                  ? approval.skipBlockingQuestion(OWNER, tid, raw)
                  : cancelOrDecline(tid, id, "cancel", raw.method),
            );
          }),
          onCancelQuestion: withThread((tid, id: string, kind) => {
            const raw = findQuestion(id);
            if (!raw) return;
            notifyDockOutcome(
              raw.isAsync
                ? approval.submitAsyncQuestion(OWNER, tid, raw, null, { skip: true })
                : raw.method === "item/tool/requestUserInput"
                  ? approval.skipBlockingQuestion(OWNER, tid, raw)
                  : cancelOrDecline(tid, id, kind, raw.method),
            );
          }),
          onSubmitElicitation: withThread((tid, payload) => {
            const raw = elicitations.find(e => e.id === payload.requestId);
            if (payload.action === "accept" && raw) {
              notifyDockOutcome(approval.submitElicitationForm(OWNER, tid, raw, payload.content ?? {}));
              return;
            }
            notifyDockOutcome(cancelOrDecline(tid, payload.requestId, payload.action, raw?.method));
          }),
          ...draft,
          composerText: draft.text,
          onComposerTextChange: text => updateDraft(p => ({ ...p, text })),
          // 同步 ProseMirror 完整文档快照（含 text/skills/fileMentions/inlineQuotes/hasGoal/scheduledAtMs 及 _offset/_order），
          // 修复退格删除行内引用/芯片后 React 草稿残留导致后续引用或输入时旧胶囊复活（2026-12-18 补充 Bug 2）。
          onEditorSnapshotSync: snapshot =>
            updateDraft(p => ({
              ...p,
              text: snapshot.text,
              skills: snapshot.skills,
              fileMentions: snapshot.fileMentions,
              inlineQuotes: snapshot.inlineQuotes,
              goalMode: snapshot.hasGoal,
              scheduledAtMs: snapshot.scheduledAtMs,
            })),
          composerEditorHandleRef,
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
          promptOptimizationDefaultSystemPrompt: aux.promptOptimizationDefaultSystemPrompt,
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
              void conversation
                .selectAndLoadThread(selectedThreadId, { backend: activeBackend, instanceId: activeInstanceId, replaceHistory: true })
                .catch(() => {});
          },
          models: modelState.list,
          selectedModelId: modelState.selectedId,
          onModelChange: selectedId => {
            const next = modelState.selectModel(selectedId);
            if (creating) rememberNewChatSettings({ model: next.modelId, reasoningEffort: next.effort });
          },
          reasoningEffort: modelState.effort,
          onReasoningEffortChange: effort => {
            const next = modelState.selectEffort(effort);
            if (creating && next.modelId) rememberNewChatSettings({ model: next.modelId, reasoningEffort: next.effort });
          },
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
          externalWriterDescription: externalOwnership.description,
          canReleaseExternalWriter: externalOwnership.canRelease,
          externalWriterReleaseConfirmDescription: externalOwnership.releaseConfirmDescription,
          externalWriterRetrying: externalOwnership.retrying,
          externalWriterReleasing: externalOwnership.releasing,
          onRetryExternalWriter: externalOwnership.onRetry,
          onReleaseExternalWriter: externalOwnership.onRelease,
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
            const direct = transcriptItems.find(it => it.id === itemId);
            if (direct?.toolCall?.deferredBlobId) {
              return conversation.hydrateToolOutput(tid, { blobId: direct.toolCall.deferredBlobId, itemId, turnId: direct.turnId ?? undefined });
            }
            for (const it of transcriptItems) {
              const stepFromList = it.activitySteps?.find(s => s.id === itemId && s.deferredBlobId);
              if (stepFromList?.deferredBlobId) {
                return conversation.hydrateToolOutput(tid, { blobId: stepFromList.deferredBlobId, itemId, turnId: it.turnId ?? undefined });
              }
              const entryMatch = it.activityEntries?.find(e => e.kind === "step" && e.step.id === itemId && e.step.deferredBlobId);
              if (entryMatch && entryMatch.kind === "step" && entryMatch.step.deferredBlobId) {
                return conversation.hydrateToolOutput(tid, { blobId: entryMatch.step.deferredBlobId, itemId, turnId: it.turnId ?? undefined });
              }
            }
          }),
          historyError:
            !creating && selectedThreadId && threadLoadError?.threadId === selectedThreadId && transcriptItems.length === 0 ? threadLoadError.message : null,
          onRetryHistory: () => {
            if (!selectedThreadId) return;
            setThreadLoadError(null);
            void conversation
              .selectAndLoadThread(selectedThreadId, { backend: activeBackend, instanceId: activeInstanceId, replaceHistory: true })
              .catch(err => {
                setThreadLoadError({ threadId: selectedThreadId, message: err instanceof Error ? err.message : "加载会话失败" });
              });
          },
          retryingTurnErrorId: inlineOp.retryId,
          onOpenFileLink: (path, line) => hasReaderTarget && activeScopeKey && void reader.openFileTab(readerIdentity, path, { line }),
          onOpenBrowser: path => localFileMenu.openBrowser(path),
          getFileMenuOptions: localFileMenu.getFileMenuOptions,
          prefetchFileContextMenu: localFileMenu.prefetchFileContextMenu,
          onOpenDiff: path => hasReaderTarget && activeScopeKey && void reader.openDiffTab(readerIdentity, { path, section: "unstaged" }),
          // 按 v0.1.3 基线还原（UIP-0129）：向主会话正文透传子智能体只读详情打开回调（桌面右侧标签与手机整页共用）。
          onOpenSubagent: !creating && Boolean(selectedThreadId) ? handleOpenSubagentById : undefined,
          // 按 v0.1.3 基线还原（UIP-0196）：向 ConversationPane / PromptComposer / ComposerAddMenuButton 透传压缩状态与触发回调（桌面与手机共用）。
          compacting: compactionLocked,
          compactionState,
          canCompact,
          compactionDisabled,
          onTriggerCompaction: handleTriggerCompaction,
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
            hasTarget: hasReaderTarget,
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
          onLoadOpenInApps: handleLoadOpenInApps,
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
        onOpenChange={open => {
          if (!open && !confirmBusy) {
            if (confirmState?.kind === "claude-project-trust") settleTrustConfirm(false);
            setConfirmState(null);
          }
        }}
        tone={confirmState?.kind === "claude-project-trust" ? "warning" : "danger"}
        title={
          removeTarget
            ? "移除项目"
            : confirmState?.kind === "delete"
              ? "删除会话"
              : confirmState?.kind === "claude-project-trust"
                ? "信任 Claude 项目目录"
                : "退出登录"
        }
        description={
          removeTarget ? (
            <span className="[overflow-wrap:anywhere]">
              移除「{removeTarget.name || removeTarget.id}」后，所有设备的项目列表和最近会话都会隐藏该项目及关联会话。不删除磁盘文件或会话历史。
              {removeTarget.path ? <span className="mt-2 block">{removeTarget.path}</span> : null}
            </span>
          ) : confirmState?.kind === "delete" ? (
            `删除「${confirmState.thread.title || "未命名会话"}」后将无法恢复，不影响项目文件。继续？`
          ) : confirmState?.kind === "claude-project-trust" ? (
            <span className="whitespace-pre-line [overflow-wrap:anywhere]">
              {`实例：${confirmState.instanceLabel}\n目录：${confirmState.trustPath}\n允许 Claude 加载此项目的规则和工具配置。仅确认你信任的项目；确认后继续发送当前消息。`}
            </span>
          ) : (
            "将撤销当前设备授权并清理本地草稿，再次访问需要重新输入访问密钥。继续？"
          )
        }
        confirmLabel={
          removeTarget ? "移除" : confirmState?.kind === "delete" ? "删除" : confirmState?.kind === "claude-project-trust" ? "信任并继续" : "退出登录"
        }
        confirmDisabled={Boolean(removeTarget && (authState.readOnly || !transportConnected || !sidebarData.projects.some(p => p.id === removeTarget.id)))}
        confirmLoading={confirmBusy}
        onConfirm={() => {
          if (!confirmState || confirmBusy) return;
          if (confirmState.kind === "claude-project-trust") {
            setConfirmState(null);
            settleTrustConfirm(true);
            return;
          }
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
