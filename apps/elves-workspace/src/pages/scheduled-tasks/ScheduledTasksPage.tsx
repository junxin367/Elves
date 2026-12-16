import {
  Button,
  ConfirmDialog,
  Icon,
  RevalidatingContainer,
  SearchInput,
  Segmented,
  Select,
  type SelectOption,
  StateBlock,
  StateStage,
  cn,
  showToast,
} from "@elves/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useOverlayStore, useSessionStore } from "../../stores/index";
import { ScheduledBrandIcon } from "./ScheduledBrandIcon";
import { ScheduledTaskCard, ScheduledTaskSkeletonList } from "./ScheduledTaskCard";
import { ScheduledTaskEditor } from "./ScheduledTaskEditor";
import { type ScheduledTasksAdapter, createDefaultScheduledTasksAdapter } from "./scheduledTasksAdapter";
import {
  SCHEDULED_STATUS_TABS,
  type ScheduledInstanceItem,
  type ScheduledStatusTab,
  type ScheduledTaskRecord,
  type ScheduledWorkspaceProject,
  canEnableScheduledTask,
  countTasksByStatus,
  extractBackendFromInstanceId,
  filterScheduledTasks,
  resolveLocalTimezone,
} from "./scheduledTasksModel";
import { useScheduledTaskEditor } from "./useScheduledTaskEditor";

export interface ScheduledTasksPageProps {
  /** 定时任务仅在 Elves 本机工作区开放；网页/PWA/Android 传入 false 时渲染权限拦截态 */
  isLocalWorkspace?: boolean;
  /** 数据与操作适配器（未传时默认走同源 Harness /api/read/* 与 /api/action/*） */
  adapter?: ScheduledTasksAdapter;
  /** 外部注入的工作区项目列表；未传时自动读取 adapter.listProjects 或 sessionStore.sidebar.projects */
  projects?: ReadonlyArray<ScheduledWorkspaceProject>;
  /** 外部注入的初始会话实例列表（可选） */
  instances?: ReadonlyArray<ScheduledInstanceItem>;
  /** 只读态（可选，禁用新建/运行/启停/编辑/删除） */
  readOnly?: boolean;
  /** 跳转到任务关联会话的回调 */
  onOpenThread?: (threadId: string) => void | Promise<void>;
  /** 向主导航注册未保存离开确认守卫 */
  onRegisterLeaveGuard?: (guard: (() => Promise<boolean>) | null) => void;
  className?: string;
}

interface ScheduledTasksListViewProps {
  tasks: ReadonlyArray<ScheduledTaskRecord>;
  visibleTasks: ReadonlyArray<ScheduledTaskRecord>;
  tasksLoaded: boolean;
  revalidating: boolean;
  loadError: string;
  readOnly: boolean;
  statusTab: ScheduledStatusTab;
  statusCounts: Record<ScheduledStatusTab, number>;
  instanceFilter: string;
  filterInstanceOptions: ReadonlyArray<SelectOption<string>>;
  searchQuery: string;
  summaryText: string;
  nowMs: number;
  expandedPromptIds: ReadonlySet<string>;
  runningTaskIds: ReadonlySet<string>;
  togglingTargets: ReadonlyMap<string, boolean>;
  resolveInstanceLabel: (id: string) => string;
  resolveProjectName: (id?: string) => string;
  onRefresh: () => void;
  onRetryInit: () => void;
  onStatusTabChange: (tab: ScheduledStatusTab) => void;
  onInstanceFilterChange: (instanceId: string) => void;
  onSearchQueryChange: (query: string) => void;
  onClearFilters: () => void;
  onCreateTask: () => void;
  onToggleExpand: (taskId: string) => void;
  onOpenThread: (threadId: string) => void;
  onRunTask: (task: ScheduledTaskRecord) => void;
  onToggleTask: (task: ScheduledTaskRecord, enabled: boolean) => void;
  onEditTask: (task: ScheduledTaskRecord) => void;
  onDeleteTask: (task: ScheduledTaskRecord) => void;
}

function ScheduledTasksListView({
  tasks,
  visibleTasks,
  tasksLoaded,
  revalidating,
  loadError,
  readOnly,
  statusTab,
  statusCounts,
  instanceFilter,
  filterInstanceOptions,
  searchQuery,
  summaryText,
  nowMs,
  expandedPromptIds,
  runningTaskIds,
  togglingTargets,
  resolveInstanceLabel,
  resolveProjectName,
  onRefresh,
  onRetryInit,
  onStatusTabChange,
  onInstanceFilterChange,
  onSearchQueryChange,
  onClearFilters,
  onCreateTask,
  onToggleExpand,
  onOpenThread,
  onRunTask,
  onToggleTask,
  onEditTask,
  onDeleteTask,
}: ScheduledTasksListViewProps) {
  const statusSegmentedOptions = useMemo(
    () =>
      SCHEDULED_STATUS_TABS.map(tab => ({
        value: tab.value,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <span>{tab.label}</span>
            <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--text)_8%,transparent)] px-1 text-[0.7rem] leading-[1.4] tabular-nums opacity-85">
              {statusCounts[tab.value]}
            </span>
          </span>
        ),
      })),
    [statusCounts],
  );

  const showToolbar = tasksLoaded && tasks.length > 0;

  return (
    <div data-testid="scheduled-list-view" className="mx-auto flex w-full max-w-[1000px] min-w-0 flex-1 flex-col">
      {/* 用户要求：新建任务主按钮固定在页头右侧，空列表或首读骨架期隐藏筛选工具栏与旧基线一致 */}
      <header className="mb-[18px] flex shrink-0 flex-wrap items-start justify-between gap-4 max-[760px]:flex-col max-[760px]:items-stretch">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="m-0 text-[1.5rem] font-semibold leading-[1.3] text-fg">定时任务</h1>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              disabled={revalidating || (!tasksLoaded && !loadError)}
              aria-label="刷新定时任务"
              title="刷新定时任务"
              onClick={onRefresh}
            >
              <Icon name="refresh" size={16} className={cn(revalidating && "animate-spin motion-reduce:animate-none")} />
            </Button>
          </div>
          <p className="m-0 text-[0.82rem] leading-[1.45] text-muted tabular-nums">{summaryText}</p>
        </div>

        <Button
          variant="primary"
          size="md"
          disabled={readOnly}
          leadingIcon={<Icon name="plus" size="1em" />}
          aria-label="新建定时任务"
          className="shrink-0 max-md:w-full"
          onClick={onCreateTask}
        >
          新建任务
        </Button>
      </header>

      {/* 顶部筛选工具栏（严格对齐 6072e9be6 features.css .scheduled-toolbar：PC 两端对齐 justify-between，
          <=900px 竖排，<=760px 手机端拆为两行筛选——实例 Select 与搜索框各自占满整行不硬塞同行，Segmented 隐藏横向滚动条不截断）。 */}
      {showToolbar ? (
        <div
          data-testid="scheduled-toolbar"
          className="mb-4 flex shrink-0 flex-wrap items-center justify-between gap-3 max-[900px]:flex-col max-[900px]:items-stretch"
        >
          <Segmented<ScheduledStatusTab>
            options={statusSegmentedOptions}
            value={statusTab}
            size="md"
            ariaLabel="按任务状态筛选"
            className="min-h-9 max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>button]:h-[30px] [&>button]:shrink-0 [&>button]:px-2.5"
            onValueChange={onStatusTabChange}
          />

          <div className="flex min-w-0 flex-wrap items-center gap-2 max-[900px]:justify-between">
            <Select
              id="scheduled-filter-instance"
              width="full"
              size="md"
              allowEmpty
              options={filterInstanceOptions}
              value={instanceFilter}
              placeholder="全部实例"
              ariaLabel="按会话实例筛选"
              className="min-w-[136px] max-w-[220px] max-[760px]:max-w-none max-[760px]:flex-1"
              onValueChange={onInstanceFilterChange}
            />

            <SearchInput
              id="scheduled-search"
              size="md"
              value={searchQuery}
              placeholder="搜索任务、提示或项目"
              aria-label="搜索定时任务"
              className="w-[240px] max-[760px]:w-full max-[760px]:max-w-full max-[760px]:flex-[1_1_100%]"
              onValueChange={onSearchQueryChange}
              onClear={() => onSearchQueryChange("")}
            />
          </div>
        </div>
      ) : null}

      {/* 用户要求定时任务主列表独占缺省态（空态/无结果/错误）置于页面 4/6 线（StateStage），骨架屏与任务卡片行保持顶部起排；
          遵循 DESIGN.md 第 29 条与用户要求：列表外层接入 0px 占高扫描线容器（RevalidatingContainer），刷新已有任务时原位保留不清空。 */}
      {!tasksLoaded && !loadError ? (
        <ScheduledTaskSkeletonList />
      ) : !tasksLoaded && loadError ? (
        <StateStage className="flex-1">
          <StateBlock
            kind="error"
            title="无法读取定时任务"
            description={loadError}
            actions={
              <Button variant="primary" size="md" onClick={onRetryInit}>
                重试
              </Button>
            }
            className="min-h-[200px]"
          />
        </StateStage>
      ) : tasks.length === 0 ? (
        <RevalidatingContainer revalidating={revalidating} className="flex flex-1 flex-col" bodyClassName="flex flex-1 flex-col">
          <StateStage className="flex-1">
            <StateBlock
              kind="empty"
              icon={<Icon name="clock" size={18} />}
              title="暂无定时任务"
              description="创建一个定时任务，让指定实例按计划自动拉起新会话并执行提示。"
              actions={
                <Button variant="primary" size="md" disabled={readOnly} onClick={onCreateTask}>
                  新建任务
                </Button>
              }
              className="min-h-[200px]"
            />
          </StateStage>
        </RevalidatingContainer>
      ) : visibleTasks.length === 0 ? (
        <RevalidatingContainer revalidating={revalidating} className="flex flex-1 flex-col" bodyClassName="flex flex-1 flex-col">
          <StateStage className="flex-1">
            <StateBlock
              kind="no-results"
              title="没有匹配的定时任务"
              description="请调整状态、实例筛选条件或搜索关键词。"
              actions={
                <Button variant="secondary" size="md" onClick={onClearFilters}>
                  清除筛选
                </Button>
              }
              className="min-h-[200px]"
            />
          </StateStage>
        </RevalidatingContainer>
      ) : (
        <RevalidatingContainer revalidating={revalidating} className="flex flex-1 flex-col">
          <section aria-live="polite" className="flex flex-col gap-2.5">
            {visibleTasks.map(task => (
              <ScheduledTaskCard
                key={task.id}
                task={task}
                instanceLabel={resolveInstanceLabel(task.instanceId)}
                projectLabel={resolveProjectName(task.projectId)}
                nowMs={nowMs}
                expanded={expandedPromptIds.has(task.id)}
                running={runningTaskIds.has(task.id)}
                togglingTarget={togglingTargets.has(task.id) ? (togglingTargets.get(task.id) ?? null) : null}
                readOnly={readOnly}
                onToggleExpand={onToggleExpand}
                onOpenThread={onOpenThread}
                onRun={onRunTask}
                onToggleEnabled={onToggleTask}
                onEdit={onEditTask}
                onDelete={onDeleteTask}
              />
            ))}
          </section>
        </RevalidatingContainer>
      )}
    </div>
  );
}

interface UseScheduledTasksDataParams {
  adapter: ScheduledTasksAdapter;
  isLocalWorkspace: boolean;
  providedProjects?: ReadonlyArray<ScheduledWorkspaceProject>;
  providedInstances?: ReadonlyArray<ScheduledInstanceItem>;
  onTasksSynced: (tasks: ReadonlyArray<ScheduledTaskRecord>) => void;
}

function useScheduledTasksData({ adapter, isLocalWorkspace, providedProjects, providedInstances, onTasksSynced }: UseScheduledTasksDataParams) {
  const storeSidebarProjects = useSessionStore(state => state.sidebar?.projects);
  const storeInstances = useSessionStore(state => state.instances);

  const [tasks, setTasks] = useState<ReadonlyArray<ScheduledTaskRecord>>([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [revalidating, setRevalidating] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [loadedInstances, setLoadedInstances] = useState<ReadonlyArray<ScheduledInstanceItem>>([]);
  const [adapterProjects, setAdapterProjects] = useState<ReadonlyArray<ScheduledWorkspaceProject>>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const disposedRef = useRef(false);
  const refreshEpochRef = useRef(0);
  const instancesLoadedRef = useRef(false);
  const tasksLoadedRef = useRef(false);
  const projectsRequestRef = useRef<Promise<ReadonlyArray<ScheduledWorkspaceProject> | null> | null>(null);
  const projectsLoadedRef = useRef(false);
  const hasProvidedProjectsRef = useRef(providedProjects !== undefined);
  const onTasksSyncedRef = useRef(onTasksSynced);

  useLayoutEffect(() => {
    tasksLoadedRef.current = tasksLoaded;
    hasProvidedProjectsRef.current = providedProjects !== undefined;
    onTasksSyncedRef.current = onTasksSynced;
  }, [tasksLoaded, providedProjects, onTasksSynced]);

  const instances = useMemo<ReadonlyArray<ScheduledInstanceItem>>(() => {
    if (loadedInstances.length > 0) return loadedInstances;
    if (providedInstances && providedInstances.length > 0) return providedInstances;
    return storeInstances
      .filter(item => Boolean(item && item.id))
      .map(item => ({
        id: item.id,
        label: item.label || item.name || item.id,
        backend: item.backend || extractBackendFromInstanceId(item.id),
        ready: item.connected !== false,
        enabled: item.enabled !== false,
      }));
  }, [loadedInstances, providedInstances, storeInstances]);

  const availableInstanceIds = useMemo(
    () => new Set(instances.filter(item => item.ready !== false && item.enabled !== false).map(item => item.id)),
    [instances],
  );

  const projects = useMemo<ReadonlyArray<ScheduledWorkspaceProject>>(() => {
    if (providedProjects) return providedProjects;
    if (adapterProjects.length > 0) return adapterProjects;
    if (!Array.isArray(storeSidebarProjects)) return [];
    return storeSidebarProjects
      .filter((item): item is typeof item & { id: string } => Boolean(item && item.id))
      .map(item => ({ id: item.id, name: item.name || item.id, cwd: item.cwd || item.path || "" }));
  }, [adapterProjects, providedProjects, storeSidebarProjects]);

  const ensureInstancesLoaded = useCallback(async (): Promise<ReadonlyArray<ScheduledInstanceItem>> => {
    if (instancesLoadedRef.current && loadedInstances.length > 0) return loadedInstances;
    try {
      const result = await adapter.listInstances(true);
      if (!disposedRef.current) {
        instancesLoadedRef.current = true;
        setLoadedInstances(result);
      }
      return result;
    } catch {
      return instances;
    }
  }, [adapter, instances, loadedInstances]);

  const refreshTasks = useCallback(
    async ({ background = false }: { background?: boolean } = {}) => {
      if (disposedRef.current || !isLocalWorkspace) return;
      const epoch = ++refreshEpochRef.current;
      const hasLoaded = tasksLoadedRef.current;
      const silent = background && hasLoaded;

      if (!silent) {
        if (hasLoaded) setRevalidating(true);
        else setLoadError("");
      }

      try {
        const list = await adapter.listTasks();
        if (disposedRef.current || epoch !== refreshEpochRef.current) return;
        setTasks(list);
        setTasksLoaded(true);
        setLoadError("");
        setNowMs(Date.now());
        onTasksSyncedRef.current(list);
      } catch (error) {
        if (disposedRef.current || epoch !== refreshEpochRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        if (!silent && !hasLoaded) setLoadError(message || "无法读取定时任务列表");
        else showToast(message || "刷新定时任务失败", { variant: "danger" });
      } finally {
        if (!disposedRef.current && epoch === refreshEpochRef.current) setRevalidating(false);
      }
    },
    [adapter, isLocalWorkspace],
  );

  const loadProjectsOnce = useCallback(async (): Promise<ReadonlyArray<ScheduledWorkspaceProject> | null> => {
    // 外部已注入 projects 或已完成首轮读取时不再重复调用 adapter.listProjects；并发触发复用同一在途 Promise。
    if (hasProvidedProjectsRef.current || !adapter.listProjects || projectsLoadedRef.current) {
      return null;
    }
    if (projectsRequestRef.current) {
      return projectsRequestRef.current;
    }
    const request = Promise.resolve(adapter.listProjects())
      .then(result => {
        if (!disposedRef.current && Array.isArray(result)) {
          projectsLoadedRef.current = true;
        }
        return result;
      })
      .finally(() => {
        if (projectsRequestRef.current === request) {
          projectsRequestRef.current = null;
        }
      });
    projectsRequestRef.current = request;
    return request;
  }, [adapter]);

  const initialize = useCallback(async () => {
    if (!isLocalWorkspace) return;
    setLoadError("");
    if (tasksLoadedRef.current) setRevalidating(true);
    try {
      const [instSettled, projSettled] = await Promise.allSettled([adapter.listInstances(true), loadProjectsOnce()]);
      if (disposedRef.current) return;
      if (instSettled.status === "fulfilled") {
        instancesLoadedRef.current = true;
        setLoadedInstances(instSettled.value);
      } else {
        // 不再静默吞掉实例加载错误，显式反馈失败原因以便排查环境或授权异常
        const instMessage = instSettled.reason instanceof Error ? instSettled.reason.message : String(instSettled.reason || "无法读取会话实例列表");
        showToast(`读取会话实例失败：${instMessage}`, { variant: "danger" });
      }
      if (projSettled.status === "fulfilled" && projSettled.value) {
        setAdapterProjects(projSettled.value);
      }
      await refreshTasks();
    } catch (error) {
      if (disposedRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setRevalidating(false);
      if (tasksLoadedRef.current) showToast(message, { variant: "danger" });
      else setLoadError(message);
    }
  }, [adapter, isLocalWorkspace, loadProjectsOnce, refreshTasks]);

  useEffect(() => {
    disposedRef.current = false;
    projectsLoadedRef.current = false;
    projectsRequestRef.current = null;
    if (!isLocalWorkspace) return () => {};
    void initialize();
    const unsubscribe = adapter.subscribeChanges?.(() => void refreshTasks({ background: true }));
    const timer = setInterval(() => {
      if (!disposedRef.current) setNowMs(Date.now());
    }, 60_000);
    return () => {
      disposedRef.current = true;
      refreshEpochRef.current += 1;
      projectsRequestRef.current = null;
      unsubscribe?.();
      clearInterval(timer);
    };
  }, [adapter, initialize, isLocalWorkspace, refreshTasks]);

  return {
    tasks,
    tasksLoaded,
    revalidating,
    loadError,
    instances,
    availableInstanceIds,
    projects,
    nowMs,
    instancesLoadedRef,
    disposedRef,
    ensureInstancesLoaded,
    refreshTasks,
    initialize,
  };
}

/*
 * Elves 定时任务主页面（React 19 + @elves/ui）：
 * - 1000px 居中主视图，仅 Elves 本机工作区可用（非本机显示 StateBlock permission）；
 * - 列表视图与页内二级双栏表单页（方案 B）同容器切换，返回自动恢复原筛选与滚动位置；
 * - 删除与未保存离开均经危险 ConfirmDialog 二次确认，过期一次性任务启用自动拦截并引导重设时间。
 */
export function ScheduledTasksPage({
  isLocalWorkspace = true,
  adapter: providedAdapter,
  projects: providedProjects,
  instances: providedInstances,
  readOnly = false,
  onOpenThread,
  onRegisterLeaveGuard,
  className,
}: ScheduledTasksPageProps) {
  const onOpenThreadRef = useRef(onOpenThread);
  useLayoutEffect(() => {
    onOpenThreadRef.current = onOpenThread;
  }, [onOpenThread]);

  const [defaultAdapter] = useState<ScheduledTasksAdapter>(() =>
    createDefaultScheduledTasksAdapter({
      openThread: threadId => onOpenThreadRef.current?.(threadId),
    }),
  );
  const adapter = providedAdapter ?? defaultAdapter;

  const [statusTab, setStatusTab] = useState<ScheduledStatusTab>("all");
  const [instanceFilter, setInstanceFilter] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedPromptIds, setExpandedPromptIds] = useState<ReadonlySet<string>>(() => new Set());
  const [runningTaskIds, setRunningTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [togglingTargets, setTogglingTargets] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [deleteTarget, setDeleteTarget] = useState<ScheduledTaskRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const savedListScrollTopRef = useRef(0);
  const syncEditorFromServerRef = useRef<(list: ReadonlyArray<ScheduledTaskRecord>) => void>(() => {});

  const data = useScheduledTasksData({
    adapter,
    isLocalWorkspace,
    providedProjects,
    providedInstances,
    onTasksSynced: list => syncEditorFromServerRef.current(list),
  });

  const restoreListScroll = useCallback(() => {
    const targetTop = savedListScrollTopRef.current;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = targetTop;
      });
    } else if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = targetTop;
    }
  }, []);

  const editor = useScheduledTaskEditor({
    adapter,
    instances: data.instances,
    availableInstanceIds: data.availableInstanceIds,
    ensureInstancesLoaded: data.ensureInstancesLoaded,
    onSaved: async (taskName, isEdit) => {
      showToast(isEdit ? `已保存「${taskName}」的修改` : `已创建定时任务「${taskName}」`, { variant: "success" });
      await data.refreshTasks({ background: true });
    },
    onClosed: restoreListScroll,
  });

  useLayoutEffect(() => {
    syncEditorFromServerRef.current = editor.syncEditingTaskFromServer;
  }, [editor.syncEditingTaskFromServer]);

  useEffect(() => {
    onRegisterLeaveGuard?.(editor.editorOpen ? editor.confirmLeaveEditor : null);
    return () => onRegisterLeaveGuard?.(null);
  }, [editor.confirmLeaveEditor, editor.editorOpen, onRegisterLeaveGuard]);

  useEffect(() => {
    if (!editor.editorOpen || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || editor.leaveConfirmOpen) return;
      // 优先检查统一浮层注册栈：只要 Select / DateTimePicker / ConfirmDialog 等任意浮层处于打开态，绝不误退编辑页。
      if (useOverlayStore.getState().hasOpenOverlay()) {
        return;
      }
      // 排除正处于 120/165ms 退场过渡期的弹层（data-ending-style），避免刚关闭弹层后立刻按 Esc 被误拦截
      if (
        document.querySelector(
          '[role="dialog"]:not([data-ending-style]), [role="alertdialog"]:not([data-ending-style]), [role="listbox"]:not([data-ending-style]), .elves-menu-popup:not([data-ending-style])',
        )
      ) {
        return;
      }
      event.preventDefault();
      void editor.requestCloseEditor();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [editor]);

  const resolveInstanceLabel = useCallback(
    (instanceId: string) => data.instances.find(item => item.id === instanceId)?.label || instanceId || "未知实例",
    [data.instances],
  );
  const resolveProjectName = useCallback(
    (projectId?: string) => (!projectId ? "独立工作区" : data.projects.find(item => item.id === projectId)?.name || projectId),
    [data.projects],
  );

  const handleOpenEditor = useCallback(
    (task: ScheduledTaskRecord | null = null, opts?: { focusTimeReason?: string }) => {
      if (readOnly) return;
      if (task && task.status === "running") {
        showToast("定时任务正在执行，请等待本次运行结束后再编辑。", { variant: "warning" });
        return;
      }
      if (!editor.editorOpen && scrollContainerRef.current) {
        savedListScrollTopRef.current = scrollContainerRef.current.scrollTop;
        scrollContainerRef.current.scrollTop = 0;
      }
      void editor.openEditor(task, opts);
    },
    [editor, readOnly],
  );

  const handleOpenThread = useCallback(
    async (threadId: string) => {
      if (!threadId) return;
      if (editor.editorOpen && !(await editor.confirmLeaveEditor())) return;
      if (onOpenThread) await onOpenThread(threadId);
      else if (adapter.openThread) await adapter.openThread(threadId);
    },
    [adapter, editor, onOpenThread],
  );

  const handleRunTask = useCallback(
    async (task: ScheduledTaskRecord) => {
      if (readOnly || task.status === "running" || runningTaskIds.has(task.id)) return;
      setRunningTaskIds(prev => new Set(prev).add(task.id));
      try {
        await adapter.runTask(task.id);
        showToast(`已触发运行「${task.name}」`, { variant: "success" });
        await data.refreshTasks({ background: true });
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error), { variant: "danger" });
        await data.refreshTasks({ background: true });
      } finally {
        if (!data.disposedRef.current) {
          setRunningTaskIds(prev => {
            const next = new Set(prev);
            next.delete(task.id);
            return next;
          });
        }
      }
    },
    [adapter, data, readOnly, runningTaskIds],
  );

  const handleToggleTask = useCallback(
    async (task: ScheduledTaskRecord, nextEnabled: boolean) => {
      if (readOnly || task.status === "running" || togglingTargets.has(task.id)) return;
      if (nextEnabled) {
        // 过期一次性任务禁止直接打开开关启用，提示并引导进入编辑重设未来时间
        const check = canEnableScheduledTask(task, Date.now());
        if (!check.allowed) {
          showToast(check.reason, { variant: "warning" });
          if (check.shouldEdit) handleOpenEditor(task, { focusTimeReason: check.reason });
          return;
        }
      }
      setTogglingTargets(prev => new Map(prev).set(task.id, nextEnabled));
      try {
        await adapter.toggleTask(task.id, nextEnabled);
        await data.refreshTasks({ background: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (nextEnabled && message.includes("执行时间已过")) {
          showToast(message, { variant: "warning" });
          handleOpenEditor(task, { focusTimeReason: message });
        } else {
          showToast(message, { variant: "danger" });
        }
      } finally {
        if (!data.disposedRef.current) {
          setTogglingTargets(prev => {
            const next = new Map(prev);
            next.delete(task.id);
            return next;
          });
        }
      }
    },
    [adapter, data, handleOpenEditor, readOnly, togglingTargets],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await adapter.deleteTask(deleteTarget.id);
      if (data.disposedRef.current) return;
      const { id: deletedId, name: deletedName } = deleteTarget;
      setDeleteTarget(null);
      setExpandedPromptIds(prev => {
        if (!prev.has(deletedId)) return prev;
        const next = new Set(prev);
        next.delete(deletedId);
        return next;
      });
      showToast(`已删除定时任务「${deletedName}」`, { variant: "success" });
      await data.refreshTasks({ background: true });
    } catch (error) {
      if (!data.disposedRef.current) showToast(error instanceof Error ? error.message : String(error), { variant: "danger" });
    } finally {
      if (!data.disposedRef.current) setDeleting(false);
    }
  }, [adapter, data, deleteTarget, deleting]);

  const statusCounts = useMemo(() => countTasksByStatus(data.tasks), [data.tasks]);
  const filterInstanceOptions = useMemo<SelectOption<string>[]>(() => {
    const result: SelectOption<string>[] = [{ value: "", label: "全部实例" }];
    const seen = new Set<string>([""]);
    for (const instance of data.instances) {
      if (!data.availableInstanceIds.has(instance.id) || seen.has(instance.id)) continue;
      seen.add(instance.id);
      result.push({ value: instance.id, label: instance.label, icon: <ScheduledBrandIcon backend={instance.backend} size="1em" /> });
    }
    for (const task of data.tasks) {
      if (!task.instanceId || seen.has(task.instanceId)) continue;
      seen.add(task.instanceId);
      result.push({
        value: task.instanceId,
        label: resolveInstanceLabel(task.instanceId),
        icon: <ScheduledBrandIcon backend={task.backend || extractBackendFromInstanceId(task.instanceId)} size="1em" />,
      });
    }
    return result;
  }, [data.availableInstanceIds, data.instances, data.tasks, resolveInstanceLabel]);

  const visibleTasks = useMemo(
    () => filterScheduledTasks(data.tasks, { statusTab, instanceId: instanceFilter, query: searchQuery }, { resolveInstanceLabel, resolveProjectName }),
    [data.tasks, instanceFilter, resolveInstanceLabel, resolveProjectName, searchQuery, statusTab],
  );

  const timezone = resolveLocalTimezone();
  const summaryText =
    data.tasks.length === 0
      ? `本机时区 ${timezone}`
      : [
          `共 ${statusCounts.all} 项`,
          `${statusCounts.enabled} 项启用中`,
          ...(statusCounts.error > 0 ? [`${statusCounts.error} 项异常`] : []),
          `本机时区 ${timezone}`,
        ].join(" · ");

  if (!isLocalWorkspace) {
    return (
      <div
        data-testid="scheduled-tasks-page"
        className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-bg px-[clamp(20px,4vw,56px)] pt-7 pb-11 text-fg", className)}
      >
        <div className="mx-auto flex w-full max-w-[1000px] min-w-0 flex-1 flex-col">
          <StateStage>
            <StateBlock
              kind="permission"
              title="仅 Elves 本机工作区可用"
              description="定时任务由本机 Harness 按所选实例调度并创建会话，网页、PWA 及移动端暂不开放此页面。"
              className="min-h-[220px]"
            />
          </StateStage>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollContainerRef}
      data-testid="scheduled-tasks-page"
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-bg px-[clamp(20px,4vw,56px)] pt-7 pb-11 text-fg max-md:px-4 max-md:pt-5 max-md:pb-8",
        className,
      )}
    >
      {editor.editorOpen ? (
        <ScheduledTaskEditor
          editingTask={editor.editingTask}
          draft={editor.draft}
          instances={data.instances}
          availableInstanceIds={data.availableInstanceIds}
          models={editor.models}
          loadingModels={editor.loadingModels}
          thinkingDepthOptions={editor.thinkingDepthOptions}
          unavailableThinkingDepthLabel={editor.unavailableThinkingDepthLabel}
          projects={data.projects}
          dateTimePresets={editor.dateTimePresets}
          preview={editor.preview}
          scheduleForPreviewSummary={editor.scheduleForPreview}
          errors={editor.errors}
          focusFieldToken={editor.focusFieldToken}
          statusMessage={editor.statusMessage}
          statusError={editor.statusError}
          saving={editor.saving}
          focusTimeReason={editor.focusTimeReason}
          onPatchDraft={editor.patchDraft}
          onSelectInstance={editor.handleSelectInstance}
          onSelectModel={editor.handleSelectModel}
          onSelectThinkingDepth={editor.handleSelectThinkingDepth}
          onBack={() => void editor.requestCloseEditor()}
          onSave={() => void editor.handleSave()}
          onOpenThread={threadId => void handleOpenThread(threadId)}
        />
      ) : (
        <ScheduledTasksListView
          tasks={data.tasks}
          visibleTasks={visibleTasks}
          tasksLoaded={data.tasksLoaded}
          revalidating={data.revalidating}
          loadError={data.loadError}
          readOnly={readOnly}
          statusTab={statusTab}
          statusCounts={statusCounts}
          instanceFilter={instanceFilter}
          filterInstanceOptions={filterInstanceOptions}
          searchQuery={searchQuery}
          summaryText={summaryText}
          nowMs={data.nowMs}
          expandedPromptIds={expandedPromptIds}
          runningTaskIds={runningTaskIds}
          togglingTargets={togglingTargets}
          resolveInstanceLabel={resolveInstanceLabel}
          resolveProjectName={resolveProjectName}
          onRefresh={() => void (data.instancesLoadedRef.current ? data.refreshTasks() : data.initialize())}
          onRetryInit={() => void data.initialize()}
          onStatusTabChange={setStatusTab}
          onInstanceFilterChange={setInstanceFilter}
          onSearchQueryChange={setSearchQuery}
          onClearFilters={() => {
            setStatusTab("all");
            setInstanceFilter("");
            setSearchQuery("");
          }}
          onCreateTask={() => handleOpenEditor(null)}
          onToggleExpand={taskId =>
            setExpandedPromptIds(prev => {
              const next = new Set(prev);
              if (next.has(taskId)) next.delete(taskId);
              else next.add(taskId);
              return next;
            })
          }
          onOpenThread={threadId => void handleOpenThread(threadId)}
          onRunTask={target => void handleRunTask(target)}
          onToggleTask={(target, enabled) => void handleToggleTask(target, enabled)}
          onEditTask={target => handleOpenEditor(target)}
          onDeleteTask={target => {
            if (target.status !== "running") setDeleteTarget(target);
          }}
        />
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={open => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
        tone="danger"
        title="删除定时任务"
        description={deleteTarget ? `删除「${deleteTarget.name}」？已创建的会话不受影响。` : undefined}
        confirmLabel="删除"
        confirmLoading={deleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
      />

      <ConfirmDialog
        open={editor.leaveConfirmOpen}
        onOpenChange={open => {
          if (!open) editor.resolveLeaveConfirm(false);
        }}
        tone="danger"
        title="放弃未保存的更改？"
        description="当前定时任务表单中的修改尚未保存，离开后将丢失这些改动。"
        confirmLabel="放弃修改"
        onConfirm={() => editor.resolveLeaveConfirm(true)}
        onCancel={() => editor.resolveLeaveConfirm(false)}
      />
    </div>
  );
}
