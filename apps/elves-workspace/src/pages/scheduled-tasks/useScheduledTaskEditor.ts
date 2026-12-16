import { showToast } from "@elves/ui";
import { type Dispatch, type RefObject, type SetStateAction, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ScheduledTaskSavePayload, ScheduledTasksAdapter } from "./scheduledTasksAdapter";
import {
  type ScheduledDateTimePreset,
  type ScheduledInstanceItem,
  type ScheduledModelItem,
  type ScheduledPreviewResult,
  type ScheduledScheduleMode,
  type ScheduledTaskDraft,
  type ScheduledTaskRecord,
  type ScheduledTaskSchedule,
  type ScheduledTaskValidationErrors,
  type ScheduledTaskValidationField,
  type ScheduledThinkingDepthOption,
  buildLocalSchedulePreview,
  buildSchedulePayloadFromDraft,
  buildScheduledTaskPresets,
  createInitialDraft,
  getModelOptionId,
  isScheduledTaskDraftDirty,
  resolveLocalTimezone,
  resolveThinkingDepthSelection,
  validateScheduledTaskDraft,
} from "./scheduledTasksModel";

export interface UseScheduledTaskEditorOptions {
  adapter: ScheduledTasksAdapter;
  instances: ReadonlyArray<ScheduledInstanceItem>;
  availableInstanceIds: ReadonlySet<string>;
  ensureInstancesLoaded: () => Promise<ReadonlyArray<ScheduledInstanceItem>>;
  onSaved: (taskName: string, isEdit: boolean) => Promise<void>;
  onClosed: () => void;
}

export interface PendingLeaveAction {
  promise: Promise<boolean>;
  resolve: (confirmed: boolean) => void;
}

interface PreviewTriggerSnapshot {
  open: boolean;
  taskId: string;
  mode: ScheduledScheduleMode;
  cron: string;
  intervalValue: string;
}

function useSchedulePreview(
  adapter: ScheduledTasksAdapter,
  editorOpen: boolean,
  editingTask: ScheduledTaskRecord | null,
  enabled: boolean,
  mode: ScheduledScheduleMode,
  cronText: string,
  intervalValueText: string,
  schedule: ScheduledTaskSchedule,
): ScheduledPreviewResult {
  const [preview, setPreview] = useState<ScheduledPreviewResult>(() => buildLocalSchedulePreview(schedule, { allowPastOnce: false, count: 3 }));
  const previewEpochRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevTriggerRef = useRef<PreviewTriggerSnapshot | null>(null);

  useEffect(() => {
    if (!editorOpen) {
      prevTriggerRef.current = null;
      return;
    }
    let cancelled = false;
    const allowPastOnce = Boolean(editingTask && !enabled && editingTask.schedule.kind === "once");
    const fallback = buildLocalSchedulePreview(schedule, { allowPastOnce, count: 3 });
    setPreview(fallback);

    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    const prev = prevTriggerRef.current;
    const currentTaskId = editingTask?.id ?? "";
    // 对齐 6072e9be6 scheduled-tasks.js：首次打开编辑页、切换任务、切换触发模式或离散选择时立即发起预览请求，
    // 保证首屏即展示 3 条执行时间预览；仅在同一模式下连续输入 Cron 表达式或间隔数值文本时应用 220ms 防抖。
    const isTextTypingUpdate =
      Boolean(prev && prev.open && prev.taskId === currentTaskId && prev.mode === mode) &&
      ((mode === "cron" && cronText !== prev?.cron) || (mode === "interval" && intervalValueText !== prev?.intervalValue));
    prevTriggerRef.current = { open: true, taskId: currentTaskId, mode, cron: cronText, intervalValue: intervalValueText };

    if (schedule.kind === "once" && !fallback.valid) {
      return;
    }

    const epoch = ++previewEpochRef.current;
    const runPreviewFetch = () => {
      void adapter
        .previewSchedule({
          schedule,
          count: 3,
          ...(editingTask ? { taskId: editingTask.id, enabled } : {}),
        })
        .then(result => {
          if (cancelled || epoch !== previewEpochRef.current) return;
          if (result && typeof result.valid === "boolean") {
            setPreview(result);
          }
        })
        .catch(() => {
          // 预览接口异常时保留本地计算结果，不中断用户编辑。
        });
    };

    if (isTextTypingUpdate) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        runPreviewFetch();
      }, 220);
    } else {
      runPreviewFetch();
    }

    return () => {
      cancelled = true;
      previewEpochRef.current += 1;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [adapter, cronText, editingTask, editorOpen, enabled, intervalValueText, mode, schedule]);

  return preview;
}

interface UseInstanceModelCatalogParams {
  adapter: ScheduledTasksAdapter;
  disposedRef: RefObject<boolean>;
  draftRef: RefObject<ScheduledTaskDraft>;
  touchedTargetFieldsRef: RefObject<Set<"instanceId" | "model" | "effort">>;
  setDraft: Dispatch<SetStateAction<ScheduledTaskDraft>>;
  setInitialDraft: Dispatch<SetStateAction<ScheduledTaskDraft | null>>;
  setStatus: (message: string, isError: boolean) => void;
}

function useInstanceModelCatalog({
  adapter,
  disposedRef,
  draftRef,
  touchedTargetFieldsRef,
  setDraft,
  setInitialDraft,
  setStatus,
}: UseInstanceModelCatalogParams) {
  const [models, setModels] = useState<ReadonlyArray<ScheduledModelItem>>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [ultraEnabled, setUltraEnabled] = useState(true);
  const [thinkingDepthOptions, setThinkingDepthOptions] = useState<ReadonlyArray<ScheduledThinkingDepthOption>>([{ value: "", label: "默认" }]);
  const [unavailableThinkingDepthLabel, setUnavailableThinkingDepthLabel] = useState("");
  const modelEpochRef = useRef(0);

  const resetCatalog = useCallback(() => {
    modelEpochRef.current += 1;
    setLoadingModels(false);
    setModels([]);
    setThinkingDepthOptions([{ value: "", label: "默认" }]);
    setUnavailableThinkingDepthLabel("");
  }, []);

  const applyCatalog = useCallback(
    (
      rows: ReadonlyArray<ScheduledModelItem>,
      opts: {
        nextUltraEnabled: boolean;
        preferredModel: string;
        preferredEffort: string | null;
        preserveSavedEffort: boolean;
        preferCurrent: boolean;
        syncBaseline: boolean;
      },
    ) => {
      const visibleRows = rows.filter(row => row.hiddenByInstance !== true);
      setUltraEnabled(opts.nextUltraEnabled);
      setModels(visibleRows);

      const optionIds = visibleRows.map(getModelOptionId).filter(Boolean);
      const currentModel = opts.preferCurrent ? draftRef.current.model : "";
      const candidateModel = currentModel && optionIds.includes(currentModel) ? currentModel : opts.preferredModel;
      const nextModel = candidateModel && optionIds.includes(candidateModel) ? candidateModel : (optionIds[0] ?? "");
      const matchedRow = visibleRows.find(row => getModelOptionId(row) === nextModel);

      const selection = resolveThinkingDepthSelection(matchedRow, {
        ultraEnabled: opts.nextUltraEnabled,
        preferredEffort: opts.preferCurrent ? draftRef.current.reasoningEffort : opts.preferredEffort,
        preserveSavedEffort: opts.preserveSavedEffort,
      });

      setThinkingDepthOptions(selection.options);
      setUnavailableThinkingDepthLabel(selection.unavailableLabel);

      setDraft(prev => ({
        ...prev,
        model: nextModel,
        reasoningEffort: nextModel ? selection.value : "",
      }));

      if (opts.syncBaseline) {
        setInitialDraft(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            model: touchedTargetFieldsRef.current.has("model") ? prev.model : nextModel,
            reasoningEffort: touchedTargetFieldsRef.current.has("effort") ? prev.reasoningEffort : nextModel ? selection.value : "",
          };
        });
      }

      return optionIds.length;
    },
    [draftRef, setDraft, setInitialDraft, touchedTargetFieldsRef],
  );

  // 用户要求（OPT-001）：已有模型目录优先展示，更新在后台静默完成，不打断选择。
  // 与会话输入区共用同一份按实例保存的目录缓存；有缓存时下拉立即可选（不显示“等待目录…”），随后仍向服务端核对：
  // 回包只替换选项，保留用户此刻选择的模型与思考深度，所选模型已不在目录里才回到原有的回退规则；
  // 没有缓存时保持禁用等待；刷新失败且已有缓存时保留缓存内容，不弹错误。
  const loadModelsForInstance = useCallback(
    async (
      instanceId: string,
      availableSet: ReadonlySet<string>,
      opts: {
        preferredModel?: string;
        preferredEffort?: string | null;
        preserveSavedEffort?: boolean;
        syncBaseline?: boolean;
      } = {},
    ) => {
      const epoch = ++modelEpochRef.current;
      const isAvailable = Boolean(instanceId) && availableSet.has(instanceId);

      setModels([]);
      setThinkingDepthOptions([{ value: "", label: "默认" }]);
      setUnavailableThinkingDepthLabel("");
      setLoadingModels(isAvailable);

      if (!isAvailable) {
        setDraft(prev => ({ ...prev, model: "", reasoningEffort: "" }));
        return;
      }

      setStatus("", false);
      const remoteRequest = adapter.listModels(instanceId);
      remoteRequest.catch(() => {});

      let loadedFromCache = false;
      if (adapter.readCachedModels) {
        try {
          const cached = await adapter.readCachedModels(instanceId);
          if (disposedRef.current || epoch !== modelEpochRef.current || draftRef.current.instanceId !== instanceId) return;
          if (cached && Array.isArray(cached.models) && cached.models.length > 0) {
            loadedFromCache = true;
            setLoadingModels(false);
            applyCatalog(cached.models, {
              nextUltraEnabled: true,
              preferredModel: opts.preferredModel ?? "",
              preferredEffort: opts.preferredEffort ?? null,
              preserveSavedEffort: Boolean(opts.preserveSavedEffort),
              preferCurrent: false,
              syncBaseline: Boolean(opts.syncBaseline),
            });
          }
        } catch {
          // 缓存读取失败时继续等待远端目录
        }
      }

      try {
        const result = await remoteRequest;
        if (disposedRef.current || epoch !== modelEpochRef.current || draftRef.current.instanceId !== instanceId) return;
        setLoadingModels(false);
        const count = applyCatalog(result.models, {
          nextUltraEnabled: result.ultraReasoningEnabled,
          preferredModel: opts.preferredModel ?? "",
          preferredEffort: opts.preferredEffort ?? null,
          preserveSavedEffort: Boolean(opts.preserveSavedEffort),
          preferCurrent: loadedFromCache,
          syncBaseline: Boolean(opts.syncBaseline),
        });
        if (count === 0) {
          setStatus("该实例未返回可用模型", true);
        }
      } catch (error) {
        if (disposedRef.current || epoch !== modelEpochRef.current || draftRef.current.instanceId !== instanceId) return;
        setLoadingModels(false);
        if (loadedFromCache) return;
        setModels([]);
        setDraft(prev => ({ ...prev, model: "", reasoningEffort: "" }));
        setThinkingDepthOptions([{ value: "", label: "默认" }]);
        setStatus(error instanceof Error ? error.message : String(error), true);
      }
    },
    [adapter, applyCatalog, disposedRef, draftRef, setDraft, setStatus],
  );

  const selectModel = useCallback(
    (nextModelId: string) => {
      const matched = models.find(row => getModelOptionId(row) === nextModelId);
      const selection = resolveThinkingDepthSelection(matched, {
        ultraEnabled,
        preferredEffort: draftRef.current.reasoningEffort,
        preserveSavedEffort: false,
      });
      setThinkingDepthOptions(selection.options);
      setUnavailableThinkingDepthLabel(selection.unavailableLabel);
      setDraft(prev => ({
        ...prev,
        model: nextModelId,
        reasoningEffort: selection.value,
      }));
    },
    [draftRef, models, setDraft, ultraEnabled],
  );

  return {
    models,
    loadingModels,
    thinkingDepthOptions,
    unavailableThinkingDepthLabel,
    clearUnavailableThinkingDepth: () => setUnavailableThinkingDepthLabel(""),
    resetCatalog,
    loadModelsForInstance,
    selectModel,
  };
}

/*
 * 定时任务二级双栏表单页状态机：
 * 协调草稿基线、实例→模型→思考深度级联加载、6 模式实时预览、校验与未保存离开二次确认。
 */
export function useScheduledTaskEditor({ adapter, instances, availableInstanceIds, ensureInstancesLoaded, onSaved, onClosed }: UseScheduledTaskEditorOptions) {
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<ScheduledTaskRecord | null>(null);
  const [focusTimeReason, setFocusTimeReason] = useState("");
  const [draft, setDraft] = useState<ScheduledTaskDraft>(() => createInitialDraft(null).draft);
  const [initialDraft, setInitialDraft] = useState<ScheduledTaskDraft | null>(null);
  const [originalDisplayRunAtMs, setOriginalDisplayRunAtMs] = useState<number | null>(null);
  const [dateTimePresets, setDateTimePresets] = useState<ReadonlyArray<ScheduledDateTimePreset>>(() => buildScheduledTaskPresets());
  const [errors, setErrors] = useState<ScheduledTaskValidationErrors>({});
  const [focusFieldToken, setFocusFieldToken] = useState<{ field: ScheduledTaskValidationField; seq: number } | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [statusError, setStatusError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);

  const pendingLeaveRef = useRef<PendingLeaveAction | null>(null);
  const disposedRef = useRef(false);
  const editorOpenRef = useRef(false);
  const savingRef = useRef(false);
  const editorEpochRef = useRef(0);
  const touchedTargetFieldsRef = useRef<Set<"instanceId" | "model" | "effort">>(new Set());
  const draftRef = useRef(draft);
  const initialDraftRef = useRef(initialDraft);
  const focusSeqRef = useRef(0);

  useLayoutEffect(() => {
    draftRef.current = draft;
    initialDraftRef.current = initialDraft;
    editorOpenRef.current = editorOpen;
    savingRef.current = saving;
  }, [draft, initialDraft, editorOpen, saving]);

  const setStatus = useCallback((message: string, isError: boolean) => {
    setStatusMessage(message);
    setStatusError(isError);
  }, []);

  const catalog = useInstanceModelCatalog({
    adapter,
    disposedRef,
    draftRef,
    touchedTargetFieldsRef,
    setDraft,
    setInitialDraft,
    setStatus,
  });

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      editorEpochRef.current += 1;
      if (pendingLeaveRef.current) {
        pendingLeaveRef.current.resolve(false);
        pendingLeaveRef.current = null;
      }
    };
  }, []);

  const isDirty = useMemo(() => editorOpen && isScheduledTaskDraftDirty(initialDraft, draft), [draft, editorOpen, initialDraft]);

  const scheduleForPreview = useMemo(
    () =>
      buildSchedulePayloadFromDraft(draft, {
        timezone: resolveLocalTimezone(),
        originalSchedule: editingTask?.schedule ?? null,
        originalDisplayRunAtMs,
      }),
    [draft, editingTask?.schedule, originalDisplayRunAtMs],
  );

  const preview = useSchedulePreview(
    adapter,
    editorOpen,
    editingTask,
    draft.enabled,
    draft.mode,
    draft.cron,
    String(draft.intervalValue ?? draft.intervalMinutes ?? ""),
    scheduleForPreview,
  );

  const openEditor = useCallback(
    async (task: ScheduledTaskRecord | null = null, options?: { focusTimeReason?: string }) => {
      if (task && task.status === "running") {
        showToast("定时任务正在执行，请等待本次运行结束后再编辑。", { variant: "warning" });
        return;
      }
      const epoch = ++editorEpochRef.current;
      const reason = options?.focusTimeReason ?? "";
      touchedTargetFieldsRef.current.clear();

      const firstEnabledInstance = instances.find(item => availableInstanceIds.has(item.id))?.id ?? "";
      const initial = createInitialDraft(task, {
        focusTimeReason: reason,
        defaultInstanceId: task ? undefined : firstEnabledInstance,
      });

      setDateTimePresets(buildScheduledTaskPresets());
      setEditingTask(task);
      setFocusTimeReason(reason);
      setDraft(initial.draft);
      setInitialDraft(initial.draft);
      setOriginalDisplayRunAtMs(initial.originalDisplayRunAtMs);
      setErrors({});
      setStatus("", false);
      catalog.resetCatalog();
      setEditorOpen(true);

      if (reason) {
        setFocusFieldToken({ field: "runAtMs", seq: ++focusSeqRef.current });
      }

      const latestInstances = await ensureInstancesLoaded();
      if (disposedRef.current || epoch !== editorEpochRef.current) return;

      const latestAvailableIds = new Set(latestInstances.filter(item => item.ready !== false && item.enabled !== false).map(item => item.id));
      const fallbackInstanceId = latestInstances.find(item => latestAvailableIds.has(item.id))?.id ?? "";
      const resolvedInstanceId = touchedTargetFieldsRef.current.has("instanceId")
        ? draftRef.current.instanceId
        : task?.instanceId || draftRef.current.instanceId || fallbackInstanceId;

      if (!touchedTargetFieldsRef.current.has("instanceId")) {
        setDraft(prev => ({ ...prev, instanceId: resolvedInstanceId }));
        setInitialDraft(prev => (prev ? { ...prev, instanceId: resolvedInstanceId } : prev));
      }

      await catalog.loadModelsForInstance(resolvedInstanceId, latestAvailableIds, {
        preferredModel: task?.model ?? "",
        preferredEffort: task ? String(task.reasoningEffort ?? "") : null,
        preserveSavedEffort: Boolean(task) && !touchedTargetFieldsRef.current.has("effort"),
        syncBaseline: true,
      });
    },
    [availableInstanceIds, catalog, ensureInstancesLoaded, instances, setStatus],
  );

  const forceCloseEditor = useCallback(() => {
    editorEpochRef.current += 1;
    touchedTargetFieldsRef.current.clear();
    catalog.resetCatalog();
    setEditorOpen(false);
    setEditingTask(null);
    setFocusTimeReason("");
    setInitialDraft(null);
    setOriginalDisplayRunAtMs(null);
    setErrors({});
    setStatus("", false);
    onClosed();
  }, [catalog, onClosed, setStatus]);

  const confirmLeaveEditor = useCallback((): Promise<boolean> => {
    if (savingRef.current) return Promise.resolve(false);
    if (!editorOpenRef.current || !isScheduledTaskDraftDirty(initialDraftRef.current, draftRef.current)) {
      return Promise.resolve(true);
    }
    if (pendingLeaveRef.current) {
      return pendingLeaveRef.current.promise;
    }
    let resolvePromise!: (confirmed: boolean) => void;
    const promise = new Promise<boolean>(resolve => {
      resolvePromise = resolve;
    });
    pendingLeaveRef.current = { promise, resolve: resolvePromise };
    setLeaveConfirmOpen(true);
    return promise;
  }, []);

  const resolveLeaveConfirm = useCallback((confirmed: boolean) => {
    setLeaveConfirmOpen(false);
    const pending = pendingLeaveRef.current;
    pendingLeaveRef.current = null;
    pending?.resolve(confirmed);
  }, []);

  const requestCloseEditor = useCallback(async (): Promise<boolean> => {
    if (savingRef.current) return false;
    const confirmed = await confirmLeaveEditor();
    if (!confirmed) return false;
    forceCloseEditor();
    return true;
  }, [confirmLeaveEditor, forceCloseEditor]);

  const patchDraft = useCallback((patch: Partial<ScheduledTaskDraft>) => {
    if ("runAtMs" in patch) setFocusTimeReason("");
    setDraft(prev => ({ ...prev, ...patch }));
    setErrors(prev => {
      if (Object.keys(prev).length === 0) return prev;
      const next = { ...prev };
      for (const field of ["name", "prompt", "runAtMs", "intervalMinutes", "weekdays", "cron"] as const) {
        if (field in patch) delete next[field];
      }
      if ("intervalValue" in patch || "intervalUnit" in patch) {
        delete next.intervalMinutes;
      }
      if ("mode" in patch) {
        delete next.runAtMs;
        delete next.intervalMinutes;
        delete next.weekdays;
        delete next.cron;
      }
      return next;
    });
  }, []);

  const handleSelectInstance = useCallback(
    (nextInstanceId: string) => {
      touchedTargetFieldsRef.current.add("instanceId");
      catalog.clearUnavailableThinkingDepth();
      setDraft(prev => ({ ...prev, instanceId: nextInstanceId, model: "", reasoningEffort: "" }));
      setErrors(prev => {
        const next = { ...prev };
        delete next.instanceId;
        delete next.model;
        delete next.reasoningEffort;
        return next;
      });
      void catalog.loadModelsForInstance(nextInstanceId, availableInstanceIds, {
        preferredModel: "",
        preferredEffort: null,
        preserveSavedEffort: false,
        syncBaseline: false,
      });
    },
    [availableInstanceIds, catalog],
  );

  const handleSelectModel = useCallback(
    (nextModelId: string) => {
      touchedTargetFieldsRef.current.add("model");
      catalog.selectModel(nextModelId);
      setErrors(prev => {
        const next = { ...prev };
        delete next.model;
        delete next.reasoningEffort;
        return next;
      });
    },
    [catalog],
  );

  const handleSelectThinkingDepth = useCallback(
    (nextEffort: string) => {
      touchedTargetFieldsRef.current.add("effort");
      catalog.clearUnavailableThinkingDepth();
      setDraft(prev => ({ ...prev, reasoningEffort: nextEffort }));
      setErrors(prev => {
        const next = { ...prev };
        delete next.reasoningEffort;
        return next;
      });
    },
    [catalog],
  );

  const handleSave = useCallback(async () => {
    if (savingRef.current) return;
    const currentDraft = draftRef.current;
    const validation = validateScheduledTaskDraft(currentDraft, {
      nowMs: Date.now(),
      availableInstanceIds,
      unavailableThinkingDepth: Boolean(catalog.unavailableThinkingDepthLabel),
      allowPastOnceWhenPaused: Boolean(editingTask && !currentDraft.enabled),
    });

    if (!validation.valid) {
      setErrors(validation.errors);
      setStatus("请修正表单中标红的字段后再保存。", true);
      if (validation.firstErrorField) {
        setFocusFieldToken({ field: validation.firstErrorField, seq: ++focusSeqRef.current });
      }
      return;
    }

    const schedule = buildSchedulePayloadFromDraft(currentDraft, {
      timezone: resolveLocalTimezone(),
      originalSchedule: editingTask?.schedule ?? null,
      originalDisplayRunAtMs,
    });
    const trimmedName = currentDraft.name.trim();
    const payload: ScheduledTaskSavePayload = {
      ...(editingTask ? { taskId: editingTask.id } : {}),
      name: trimmedName,
      prompt: currentDraft.prompt,
      instanceId: currentDraft.instanceId.trim(),
      model: currentDraft.model.trim(),
      reasoningEffort: currentDraft.reasoningEffort || "",
      projectId: currentDraft.projectId || "",
      schedule,
      enabled: editingTask ? currentDraft.enabled : true,
    };

    setSaving(true);
    setStatus("", false);
    try {
      const isEdit = Boolean(editingTask);
      if (editingTask) await adapter.updateTask(editingTask.id, payload);
      else await adapter.createTask(payload);
      if (disposedRef.current) return;
      setSaving(false);
      forceCloseEditor();
      await onSaved(trimmedName, isEdit);
    } catch (error) {
      if (disposedRef.current) return;
      setStatus(error instanceof Error ? error.message : String(error), true);
      setSaving(false);
    }
  }, [adapter, availableInstanceIds, catalog.unavailableThinkingDepthLabel, editingTask, forceCloseEditor, onSaved, originalDisplayRunAtMs, setStatus]);

  const syncEditingTaskFromServer = useCallback(
    (latestTasks: ReadonlyArray<ScheduledTaskRecord>) => {
      setEditingTask(current => {
        if (!current) return current;
        const matched = latestTasks.find(item => item.id === current.id);
        if (!matched) {
          setStatus("该任务已在后台被删除，继续保存将会失败，请返回列表。", true);
          return current;
        }
        if (matched.status === "running") {
          setStatus("该任务当前正在后台执行，请等待本次运行结束后再保存修改。", true);
        }
        return matched;
      });
    },
    [setStatus],
  );

  return {
    editorOpen,
    editingTask,
    draft,
    isDirty,
    models: catalog.models,
    loadingModels: catalog.loadingModels,
    thinkingDepthOptions: catalog.thinkingDepthOptions,
    unavailableThinkingDepthLabel: catalog.unavailableThinkingDepthLabel,
    dateTimePresets,
    preview,
    scheduleForPreview,
    errors,
    focusFieldToken,
    statusMessage,
    statusError,
    saving,
    focusTimeReason,
    leaveConfirmOpen,
    openEditor,
    requestCloseEditor,
    confirmLeaveEditor,
    resolveLeaveConfirm,
    patchDraft,
    handleSelectInstance,
    handleSelectModel,
    handleSelectThinkingDepth,
    handleSave,
    syncEditingTaskFromServer,
  };
}
