import {
  ActionInput,
  ActionInputButton,
  Badge,
  Button,
  ConfirmDialog,
  Icon,
  Input,
  Segmented,
  SkeletonBox,
  SkeletonLine,
  StateBlock,
  cn,
  showToast,
} from "@elves/ui";
import { type FormEvent, type ReactNode, type RefObject, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { isAbortError, toSettingsApiError } from "../adapter/httpClient";
import type { InstanceSettingsAdapter } from "../adapter/instanceAdapter";
import {
  type ClaudeAuthMode,
  type CodexApiModelRow,
  DEFAULT_INSTANCE_API_CONTEXT_WINDOW,
  type InstanceApiDraft,
  type InstanceApiModelChoice,
  type InstanceApiModelsFetchStatus,
  type InstanceApiValidationErrors,
  MAX_INSTANCE_API_CONTEXT_WINDOW,
  canFetchInstanceApiModels,
  isValidInstanceApiKey,
  isValidInstanceApiUrl,
  moveListItem,
  normalizeClaudeMappings,
  serializeInstanceApiDraft,
  validateInstanceApiDraft,
} from "../model/instanceSettingsModel";
import type { SettingsCapabilities } from "../model/sharedSettingsModel";
import { ApiModelTableShell, ClaudeMappingsTable, ModelRequestCombobox, type SharedApiModelTableProps } from "./ModelVisibilityPicker";

export interface InstanceApiSubpageHandle {
  isDirty: () => boolean;
  requestClose: () => Promise<boolean>;
  handleEscape: () => boolean;
}

export interface InstanceApiSubpageProps {
  instanceId: string;
  instanceLabel: string;
  backend: "codex" | "claude";
  instanceAdapter: InstanceSettingsAdapter;
  capabilities?: SettingsCapabilities;
  readOnly?: boolean;
  onBack: () => void;
  onSaved: (result?: unknown) => void;
  controllerRef?: RefObject<InstanceApiSubpageHandle | null>;
}

const EMPTY_ERRORS: InstanceApiValidationErrors = Object.freeze({ name: "", url: "", key: "", model: "", modelRowIndex: -1, modelField: "" });

const CLAUDE_AUTH_OPTIONS: ReadonlyArray<{ value: ClaudeAuthMode; label: string; title: string }> = [
  { value: "auth_token", label: "Auth Token", title: "写入 env.ANTHROPIC_AUTH_TOKEN（Bearer 头，适用于绝大多数第三方中转/网关）" },
  { value: "api_key", label: "API Key", title: "写入 env.ANTHROPIC_API_KEY（x-api-key 头，适用于官方直连或直通网关）" },
];

const CODEX_TABLE_COLS = [
  { label: "", aria: "排序", className: "w-[38px] px-2 py-2" },
  { label: "菜单显示名", className: "w-[26%] px-2 py-2" },
  { label: "实际请求模型", className: "px-2 py-2" },
  { label: "上下文窗口", className: "w-[128px] px-2 py-2" },
  { label: "", aria: "操作", className: "w-[44px] px-2 py-2" },
] as const;

function GripGlyph() {
  return (
    <svg viewBox="0 0 24 24" width={16} height={16} fill="currentColor" stroke="none" aria-hidden="true" className="block shrink-0 p-0 m-0">
      <circle cx={9} cy={6} r={1.5} />
      <circle cx={15} cy={6} r={1.5} />
      <circle cx={9} cy={12} r={1.5} />
      <circle cx={15} cy={12} r={1.5} />
      <circle cx={9} cy={18} r={1.5} />
      <circle cx={15} cy={18} r={1.5} />
    </svg>
  );
}

function ApiFieldBlock(props: { label: string; htmlFor: string; required?: boolean; labelEnd?: ReactNode; error: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-h-[24px] flex-wrap items-center justify-between gap-2">
        <label htmlFor={props.htmlFor} className="text-[length:var(--control-font-size-sm,12px)] font-medium text-fg">
          {props.label}
          {props.required ? <span className="ml-0.5 text-danger-text">*</span> : null}
        </label>
        {props.labelEnd}
      </div>
      {props.children}
      <p
        role={props.error ? "alert" : undefined}
        className="m-0 min-h-[18px] text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-danger-text"
      >
        {props.error || "\u00a0"}
      </p>
    </div>
  );
}

// 遵循 DESIGN.md 第 28/101/102 条与用户要求：首次读取渲染与表单 1:1 等高的整块纯骨架（含标签与表头，不半实半虚），
// 并在骨架态与锁宽保存态均不在底栏重复显示“正在读取…/正在保存…”文案。
function ApiFormSkeleton({ isClaude }: { isClaude: boolean }) {
  const field = (labelWidth: number) => (
    <div className="flex flex-col gap-1.5">
      <SkeletonLine width={labelWidth} variant="sm" />
      <SkeletonBox width="100%" height={36} rounded="control" />
      <div className="h-[18px]" />
    </div>
  );
  return (
    <div aria-hidden="true" className="flex flex-col gap-4">
      {field(40)}
      {/* API 请求地址与 API Key 同行等宽两列；用户要求去除两列下方描述文字，密钥带眼睛显隐切换；按 v0.1.3 基线 style.css:4058 仅 <=520px 切单列。 */}
      <div className="grid grid-cols-2 gap-4 max-[520px]:grid-cols-1">
        {field(82)}
        {field(56)}
      </div>
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <SkeletonLine width={64} variant="title" />
          <div className="flex items-center gap-2">
            <SkeletonBox width={88} height={36} rounded="control" />
            <SkeletonBox width={88} height={36} rounded="control" />
          </div>
        </div>
        <div className="flex flex-col gap-2 rounded-[10px] border border-line bg-card p-3" data-workspace-surface="card">
          {Array.from({ length: isClaude ? 5 : 4 }, (_, idx) => (
            <div key={idx} className="grid grid-cols-3 gap-3">
              {idx === 0
                ? [66, 76, 62].map(w => <SkeletonLine key={w} width={w} variant="sm" />)
                : [0, 1, 2].map(c => <SkeletonBox key={c} width="100%" height={36} rounded="control" />)}
            </div>
          ))}
        </div>
        <div className="h-[18px]" />
      </div>
    </div>
  );
}

interface CodexModelsTableProps extends SharedApiModelTableProps {
  models: readonly CodexApiModelRow[];
  knownContextMap: ReadonlyMap<string, number>;
  onUpdateRow: (index: number, updater: (row: CodexApiModelRow) => CodexApiModelRow) => void;
  onMoveRow: (fromIndex: number, toIndex: number) => void;
}

function CodexModelsTable(props: CodexModelsTableProps) {
  const {
    models,
    choices,
    choicesLoading,
    choicesError,
    choicesUnconfigured,
    onRetryFetchChoices,
    knownContextMap,
    errors,
    disabled,
    openComboRow,
    onOpenComboRowChange,
    onUpdateRow,
    onMoveRow,
    onRemoveRow,
    setFieldRef,
  } = props;
  const [dragIndex, setDragIndex] = useState(-1);
  const [dropTargetIndex, setDropTargetIndex] = useState(-1);
  const dragHandleRefs = useRef<Array<HTMLButtonElement | null>>([]);

  if (models.length === 0) {
    return <StateBlock kind="empty" density="compact" title="还没有模型" description="点击“手动添加”，然后选择或输入实际请求模型。" />;
  }

  // 用户要求：切换实际请求模型时，仅当原上下文为空、默认 1000000 或等于旧模型已知默认值时自动补填，不覆盖手动值。
  const applyRequestChange = (prev: CodexApiModelRow, nextRequest: string): CodexApiModelRow => {
    const prevKnown = knownContextMap.get(prev.request.trim().toLowerCase());
    const nextKnown = knownContextMap.get(nextRequest.trim().toLowerCase());
    const curCtx = prev.context.trim();
    const untouched = !curCtx || curCtx === String(DEFAULT_INSTANCE_API_CONTEXT_WINDOW) || (prevKnown !== undefined && curCtx === String(prevKnown));
    return { ...prev, request: nextRequest, context: untouched && nextKnown !== undefined ? String(nextKnown) : prev.context };
  };

  return (
    <ApiModelTableShell ariaLabel="API 模型列表" minWidthClass="min-w-[560px]" columns={CODEX_TABLE_COLS}>
      {models.map((row, index) => (
        <tr
          key={index}
          draggable={!disabled}
          onDragStart={event => {
            setDragIndex(index);
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", String(index));
          }}
          onDragOver={event => {
            if (dragIndex >= 0 && dragIndex !== index) {
              event.preventDefault();
              setDropTargetIndex(index);
            }
          }}
          onDragLeave={() => {
            if (dropTargetIndex === index) setDropTargetIndex(-1);
          }}
          onDrop={event => {
            event.preventDefault();
            setDropTargetIndex(-1);
            if (dragIndex >= 0 && dragIndex !== index) onMoveRow(dragIndex, index);
            setDragIndex(-1);
          }}
          onDragEnd={() => {
            setDragIndex(-1);
            setDropTargetIndex(-1);
          }}
          className={cn("border-b border-line last:border-b-0", dropTargetIndex === index && "bg-hover")}
        >
          <td className="px-2 py-2 text-center align-middle">
            <button
              ref={node => {
                dragHandleRefs.current[index] = node;
              }}
              type="button"
              disabled={disabled}
              aria-label="拖动排序（也可聚焦后按 Alt+↑/↓ 调整顺序）"
              title="拖动排序（也可聚焦后按 Alt+↑/↓ 调整顺序）"
              onKeyDown={event => {
                if (!event.altKey) return;
                const nextIdx = event.key === "ArrowUp" ? index - 1 : event.key === "ArrowDown" ? index + 1 : -1;
                if (nextIdx >= 0 && nextIdx < models.length) {
                  event.preventDefault();
                  onMoveRow(index, nextIdx);
                  queueMicrotask(() => dragHandleRefs.current[nextIdx]?.focus());
                }
              }}
              className="elves-focus-ring inline-grid h-8 w-7 place-items-center rounded-[6px] border-0 bg-transparent text-muted cursor-grab hover:not-disabled:bg-hover hover:not-disabled:text-fg disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <GripGlyph />
            </button>
          </td>
          <td className="px-2 py-2 align-middle">
            <Input
              size="sm"
              maxLength={120}
              placeholder="选填，留空显示模型名"
              aria-label={`第 ${index + 1} 行菜单显示名`}
              value={row.alias}
              disabled={disabled}
              onChange={event => onUpdateRow(index, prev => ({ ...prev, alias: event.target.value }))}
            />
          </td>
          <td className="px-2 py-2 align-middle">
            <ModelRequestCombobox
              inputRef={node => setFieldRef(`request-${index}`, node)}
              value={row.request}
              placeholder="选择或输入模型 ID"
              ariaLabel={`第 ${index + 1} 行实际请求模型`}
              invalid={errors.modelRowIndex === index && errors.modelField === "request"}
              disabled={disabled}
              choices={choices}
              loading={choicesLoading}
              loadError={choicesError}
              unconfigured={choicesUnconfigured}
              onRetryFetch={onRetryFetchChoices}
              isOpen={openComboRow === index}
              onOpenChange={open => onOpenComboRowChange(index, open)}
              onInputChange={val => onUpdateRow(index, prev => applyRequestChange(prev, val))}
              onPickModel={modelId => onUpdateRow(index, prev => applyRequestChange(prev, modelId))}
            />
          </td>
          <td className="px-2 py-2 align-middle">
            <Input
              ref={node => setFieldRef(`context-${index}`, node)}
              size="sm"
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_INSTANCE_API_CONTEXT_WINDOW}
              step={1}
              placeholder={String(DEFAULT_INSTANCE_API_CONTEXT_WINDOW)}
              aria-label={`第 ${index + 1} 行上下文窗口`}
              value={row.context}
              invalid={errors.modelRowIndex === index && errors.modelField === "context"}
              disabled={disabled}
              onChange={event => onUpdateRow(index, prev => ({ ...prev, context: event.target.value }))}
              className="tabular-nums"
            />
          </td>
          <td className="px-2 py-2 text-center align-middle">
            <Button variant="ghost" size="sm" iconOnly aria-label={`删除第 ${index + 1} 行模型`} disabled={disabled} onClick={() => onRemoveRow(index)}>
              <Icon name="trash" size={16} />
            </Button>
          </td>
        </tr>
      ))}
    </ApiModelTableShell>
  );
}

function ApiConnectionFields({
  isClaude,
  form,
  busy,
  setFieldRef,
}: {
  isClaude: boolean;
  form: ReturnType<typeof useInstanceApiForm>;
  busy: boolean;
  setFieldRef: (key: string, node: HTMLElement | null) => void;
}) {
  const [keyVisible, setKeyVisible] = useState(false);
  const updateField = (field: "name" | "url" | "key" | "authMode", value: string) => {
    form.setDraft(prev => ({ ...prev, [field]: value }));
    if (field !== "authMode" && form.errors[field]) form.setErrors(prev => ({ ...prev, [field]: "" }));
  };
  return (
    <>
      <ApiFieldBlock label="名称" htmlFor="instance-api-name" error={form.errors.name}>
        <Input
          ref={node => setFieldRef("name", node)}
          id="instance-api-name"
          maxLength={100}
          placeholder="选填，留空时接入方式行显示 API 地址"
          value={form.draft.name}
          invalid={Boolean(form.errors.name)}
          disabled={busy}
          onChange={event => updateField("name", event.target.value)}
        />
      </ApiFieldBlock>
      {/* API 请求地址与 API Key 同行等宽两列；用户要求去除两列下方描述文字，密钥带眼睛显隐切换；按 v0.1.3 基线 style.css:4058 仅 <=520px 切单列。 */}
      <div className="grid grid-cols-2 gap-4 max-[520px]:grid-cols-1">
        <ApiFieldBlock label="API 请求地址" htmlFor="instance-api-url" required error={form.errors.url}>
          <Input
            ref={node => setFieldRef("url", node)}
            id="instance-api-url"
            type="url"
            required
            spellCheck={false}
            placeholder={isClaude ? "https://gateway.example.com 或 https://api.anthropic.com" : "https://api.example.com/v1 或 http://127.0.0.1:45221/v1"}
            value={form.draft.url}
            invalid={Boolean(form.errors.url)}
            disabled={busy}
            onChange={event => updateField("url", event.target.value)}
          />
        </ApiFieldBlock>
        <ApiFieldBlock
          label="API Key"
          htmlFor="instance-api-key"
          required
          error={form.errors.key}
          labelEnd={
            isClaude ? (
              <Segmented<ClaudeAuthMode>
                size="sm"
                ariaLabel="Claude 鉴权字段"
                disabled={busy}
                value={form.draft.authMode}
                onValueChange={mode => updateField("authMode", mode)}
                options={CLAUDE_AUTH_OPTIONS}
              />
            ) : undefined
          }
        >
          <ActionInput
            ref={node => setFieldRef("key", node)}
            id="instance-api-key"
            type={keyVisible ? "text" : "password"}
            required
            autoComplete="new-password"
            spellCheck={false}
            placeholder="输入 API Key"
            value={form.draft.key}
            invalid={Boolean(form.errors.key)}
            disabled={busy}
            onChange={event => updateField("key", event.target.value)}
            actions={
              <ActionInputButton
                label={keyVisible ? "隐藏 API Key" : "显示 API Key"}
                aria-pressed={keyVisible}
                disabled={busy}
                onClick={() => setKeyVisible(v => !v)}
              >
                <Icon name={keyVisible ? "eyeOff" : "eye"} size={16} />
              </ActionInputButton>
            }
          />
        </ApiFieldBlock>
      </div>
    </>
  );
}

interface ApiFormParams {
  instanceId: string;
  backend: "codex" | "claude";
  desktopAllowed: boolean;
  instanceAdapter: InstanceSettingsAdapter;
  onBack: () => void;
  onSaved: (result?: unknown) => void;
  controllerRef?: RefObject<InstanceApiSubpageHandle | null>;
}

function serializeApiCredentialKey(url: string, key: string, backend: "codex" | "claude", authMode: ClaudeAuthMode): string {
  return JSON.stringify([url.trim(), key.trim(), backend === "claude" ? authMode : ""]);
}

interface RemoteModelsState {
  status: InstanceApiModelsFetchStatus;
  choices: InstanceApiModelChoice[];
  error: string;
}

const INITIAL_REMOTE_MODELS: RemoteModelsState = Object.freeze({ status: "idle", choices: [], error: "" });

function useInstanceApiForm({ instanceId, backend, desktopAllowed, instanceAdapter, onBack, onSaved, controllerRef }: ApiFormParams) {
  const [io, setIo] = useState({ loading: true, saving: false, loadError: "", statusMessage: "" });
  const [openComboRow, setOpenComboRow] = useState(-1);
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false);
  const [errors, setErrors] = useState<InstanceApiValidationErrors>(EMPTY_ERRORS);
  // 用户要求（2026-12-30）：请求模型下拉列表严格来自当前 API 请求地址的实时拉取结果，不展示内置静态模型。
  const [remoteModels, setRemoteModels] = useState<RemoteModelsState>(INITIAL_REMOTE_MODELS);
  const [draft, setDraft] = useState<InstanceApiDraft>(() => ({
    name: "",
    url: "",
    key: "",
    authMode: "auth_token",
    models: [],
    mappings: normalizeClaudeMappings([]),
  }));

  const revisionRef = useRef("");
  const prefRevRef = useRef("");
  const snapshotRef = useRef("");
  const loadGenRef = useRef(0);
  const fetchGenRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const credentialKeyRef = useRef("");
  const closeResolverRef = useRef<((closed: boolean) => void) | null>(null);

  const abortRemoteModelsFetch = useCallback(() => {
    fetchGenRef.current += 1;
    fetchAbortRef.current?.abort();
    fetchAbortRef.current = null;
  }, []);

  const fetchRemoteModels = useCallback(
    async (params: { url: string; key: string; authMode: ClaudeAuthMode }, options: { notifyResult?: boolean } = {}): Promise<void> => {
      if (!desktopAllowed) return;
      const trimmedUrl = params.url.trim();
      const trimmedKey = params.key.trim();
      if (!canFetchInstanceApiModels(trimmedUrl, trimmedKey)) return;
      const reqKey = serializeApiCredentialKey(trimmedUrl, trimmedKey, backend, params.authMode);
      abortRemoteModelsFetch();
      const gen = fetchGenRef.current;
      const controller = new AbortController();
      fetchAbortRef.current = controller;
      credentialKeyRef.current = reqKey;
      setRemoteModels(prev => ({ status: "loading", choices: prev.choices, error: "" }));
      try {
        const result = await instanceAdapter.fetchInstanceApiModels(
          {
            instanceId,
            url: trimmedUrl,
            key: trimmedKey,
            ...(backend === "claude" ? { authMode: params.authMode } : {}),
          },
          controller.signal,
        );
        if (gen !== fetchGenRef.current || credentialKeyRef.current !== reqKey) return;
        fetchAbortRef.current = null;
        setRemoteModels({ status: "ready", choices: result.models, error: "" });
        if (options.notifyResult) {
          showToast(result.models.length > 0 ? `已拉取 ${result.models.length} 个模型` : "该 API 地址未返回模型，可手动输入", {
            variant: result.models.length > 0 ? "success" : "info",
          });
        }
      } catch (error) {
        if (gen !== fetchGenRef.current || isAbortError(error) || credentialKeyRef.current !== reqKey) return;
        fetchAbortRef.current = null;
        const message = toSettingsApiError(error, "无法从该 API 地址拉取模型列表").message;
        setRemoteModels({ status: "error", choices: [], error: message });
        if (options.notifyResult) {
          showToast(`拉取模型失败：${message}`, { variant: "error" });
        }
      }
    },
    [abortRemoteModelsFetch, backend, desktopAllowed, instanceAdapter, instanceId],
  );

  const isDirty = useCallback(
    () => !io.loading && !io.loadError && serializeInstanceApiDraft(draft, backend) !== snapshotRef.current,
    [io.loading, io.loadError, draft, backend],
  );

  const loadApiSettings = useCallback(async () => {
    if (!desktopAllowed) return;
    const gen = ++loadGenRef.current;
    abortRemoteModelsFetch();
    credentialKeyRef.current = "";
    setRemoteModels(INITIAL_REMOTE_MODELS);
    setIo({ loading: true, saving: false, loadError: "", statusMessage: "" });
    setErrors(EMPTY_ERRORS);
    setOpenComboRow(-1);
    try {
      const res = await instanceAdapter.readInstanceApiSettings(instanceId);
      if (gen !== loadGenRef.current) return;
      revisionRef.current = res.revision;
      prefRevRef.current = res.preferenceRevision;
      const next: InstanceApiDraft = { name: res.name, url: res.url, key: res.key, authMode: res.authMode, models: res.models, mappings: res.mappings };
      credentialKeyRef.current = serializeApiCredentialKey(next.url, next.key, backend, next.authMode);
      setDraft(next);
      snapshotRef.current = serializeInstanceApiDraft(next, backend);
      setIo(prev => ({ ...prev, loading: false }));
      if (canFetchInstanceApiModels(next.url, next.key)) {
        void fetchRemoteModels({ url: next.url, key: next.key, authMode: next.authMode });
      }
    } catch (error) {
      if (gen !== loadGenRef.current || isAbortError(error)) return;
      setIo(prev => ({ ...prev, loading: false, loadError: toSettingsApiError(error, "无法读取当前实例 API 设置。").message }));
    }
  }, [abortRemoteModelsFetch, desktopAllowed, fetchRemoteModels, instanceAdapter, instanceId, backend]);

  useEffect(() => {
    void loadApiSettings();
    return () => {
      loadGenRef.current += 1;
      abortRemoteModelsFetch();
    };
  }, [abortRemoteModelsFetch, loadApiSettings]);

  // 当用户编辑 API 请求地址、API Key 或 Claude 鉴权方式时，立即清空旧地址对应的模型结果并取消在途请求。
  useEffect(() => {
    if (io.loading) return;
    const nextKey = serializeApiCredentialKey(draft.url, draft.key, backend, draft.authMode);
    if (nextKey === credentialKeyRef.current) return;
    credentialKeyRef.current = nextKey;
    abortRemoteModelsFetch();
    setOpenComboRow(-1);
    setRemoteModels(INITIAL_REMOTE_MODELS);
  }, [abortRemoteModelsFetch, backend, draft.authMode, draft.key, draft.url, io.loading]);

  // 仅当关闭来源仍是当前打开行时才收起，避免快速切换组合框行时旧行 120ms 失焦定时器误关新打开行的下拉。
  const handleOpenComboRowChange = useCallback(
    (rowIndex: number, open: boolean) => {
      if (open) {
        setOpenComboRow(rowIndex);
        if (remoteModels.status === "idle" && canFetchInstanceApiModels(draft.url, draft.key)) {
          void fetchRemoteModels({ url: draft.url, key: draft.key, authMode: draft.authMode });
        }
      } else {
        setOpenComboRow(prev => (prev === rowIndex ? -1 : prev));
      }
    },
    [draft.authMode, draft.key, draft.url, fetchRemoteModels, remoteModels.status],
  );

  const requestRefreshModels = useCallback(
    (focusField: (key: string, options?: FocusOptions) => boolean, notifyResult: boolean) => {
      const urlValid = isValidInstanceApiUrl(draft.url);
      const keyValid = isValidInstanceApiKey(draft.key);
      if (!urlValid || !keyValid) {
        setErrors(prev => ({
          ...prev,
          url: urlValid ? prev.url : "请输入有效的 http 或 https API 请求地址。",
          key: keyValid ? prev.key : "请输入有效的 API Key。",
        }));
        focusField(!urlValid ? "url" : "key");
        return;
      }
      void fetchRemoteModels({ url: draft.url, key: draft.key, authMode: draft.authMode }, { notifyResult });
    },
    [draft.authMode, draft.key, draft.url, fetchRemoteModels],
  );

  const requestClose = useCallback(async (): Promise<boolean> => {
    if (io.saving) return false;
    setOpenComboRow(-1);
    if (isDirty()) {
      return await new Promise<boolean>(resolve => {
        closeResolverRef.current = resolve;
        setDiscardDialogOpen(true);
      });
    }
    onBack();
    return true;
  }, [io.saving, isDirty, onBack]);

  const handleEscape = useCallback((): boolean => {
    if (openComboRow >= 0) {
      setOpenComboRow(-1);
      return true;
    }
    void requestClose();
    return true;
  }, [openComboRow, requestClose]);

  useImperativeHandle(controllerRef, () => ({ isDirty, requestClose, handleEscape }), [isDirty, requestClose, handleEscape]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || discardDialogOpen) return;
      event.preventDefault();
      if (openComboRow >= 0) setOpenComboRow(-1);
      else void requestClose();
    };
    const onNativeBack = (event: Event) => {
      if (event.defaultPrevented || discardDialogOpen) return;
      event.preventDefault();
      void requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("elves-native-back", onNativeBack);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("elves-native-back", onNativeBack);
    };
  }, [discardDialogOpen, openComboRow, requestClose]);

  const saveDraft = useCallback(
    async (focusInvalid: (err: InstanceApiValidationErrors) => void) => {
      if (io.loading || io.saving || io.loadError || !desktopAllowed) return;
      const validation = validateInstanceApiDraft(draft, backend);
      setErrors(validation.errors);
      if (!validation.valid || !validation.payload) {
        focusInvalid(validation.errors);
        return;
      }
      setIo(prev => ({ ...prev, saving: true, statusMessage: "" }));
      setOpenComboRow(-1);
      try {
        const result = await instanceAdapter.saveInstanceApiSettings({
          instanceId,
          expectedRevision: revisionRef.current,
          expectedPreferenceRevision: prefRevRef.current,
          payload: validation.payload,
        });
        showToast("已保存", { variant: "success" });
        onSaved(result);
      } catch (error) {
        if (isAbortError(error)) return;
        const msg = toSettingsApiError(error, "保存 API 设置失败，请核对后重试。").message;
        setIo(prev => ({ ...prev, saving: false, statusMessage: msg }));
        showToast(msg, { variant: "error" });
      }
    },
    [backend, desktopAllowed, draft, instanceAdapter, instanceId, io.loadError, io.loading, io.saving, onSaved],
  );

  const settleDiscard = (confirmed: boolean) => {
    setDiscardDialogOpen(false);
    const resolver = closeResolverRef.current;
    closeResolverRef.current = null;
    if (confirmed) onBack();
    resolver?.(confirmed);
  };

  const closeCombo = useCallback(() => setOpenComboRow(-1), []);

  return {
    ...io,
    openComboRow,
    setOpenComboRow: handleOpenComboRowChange,
    closeCombo,
    discardDialogOpen,
    errors,
    setErrors,
    remoteModels,
    draft,
    setDraft,
    loadApiSettings,
    requestRefreshModels,
    requestClose,
    saveDraft,
    confirmDiscard: () => settleDiscard(true),
    cancelDiscard: () => settleDiscard(false),
  };
}

function ApiModelsSection({
  isClaude,
  busy,
  form,
  focusField,
  setFieldRef,
}: {
  isClaude: boolean;
  busy: boolean;
  form: ReturnType<typeof useInstanceApiForm>;
  focusField: (key: string, options?: FocusOptions) => boolean;
  setFieldRef: (key: string, node: HTMLElement | null) => void;
}) {
  const pendingRemoveFocusKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const key = pendingRemoveFocusKeyRef.current;
    if (!key) return;
    pendingRemoveFocusKeyRef.current = null;
    if (!focusField(key, { preventScroll: true })) {
      focusField("add-model", { preventScroll: true });
    }
  }, [form.draft.mappings.length, focusField]);

  const knownContextMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of form.remoteModels.choices) {
      if (item.model && typeof item.context === "number" && Number.isSafeInteger(item.context)) {
        map.set(item.model.toLowerCase(), item.context);
      }
    }
    return map;
  }, [form.remoteModels.choices]);

  const choicesUnconfigured = !canFetchInstanceApiModels(form.draft.url, form.draft.key);
  const choicesLoading = form.remoteModels.status === "loading";
  const choicesError = form.remoteModels.status === "error" ? form.remoteModels.error : "";
  const handleRetryFetchChoices = useCallback(() => {
    form.requestRefreshModels(focusField, false);
  }, [focusField, form]);

  const clearModelError = () => {
    if (form.errors.model) form.setErrors(prev => ({ ...prev, model: "", modelRowIndex: -1, modelField: "" }));
  };

  const handleAddRow = () => {
    clearModelError();
    const idx = isClaude ? form.draft.mappings.length : form.draft.models.length;
    if (isClaude) {
      form.setDraft(prev => ({ ...prev, mappings: [...prev.mappings, { role: "custom", alias: "", request: "", supports1m: true }] }));
    } else {
      form.setDraft(prev => ({ ...prev, models: [...prev.models, { request: "", alias: "", context: String(DEFAULT_INSTANCE_API_CONTEXT_WINDOW) }] }));
    }
    queueMicrotask(() => focusField(`request-${idx}`));
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* 用户要求去除模型映射标题下方的描述信息，仅保留标题、操作按钮与表格主体；拉取模型按钮与手动添加同行等高（36px）锁宽。 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h4 className="m-0 text-[length:var(--control-font-size-lg,14px)] font-semibold text-fg">{isClaude ? "模型映射" : "模型列表"}</h4>
          <Badge size="sm" variant="neutral">
            {isClaude ? form.draft.mappings.length : form.draft.models.length}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            ref={node => setFieldRef("fetch-models", node)}
            variant="secondary"
            size="md"
            leadingIcon={<Icon name="refresh" size="1em" />}
            loading={choicesLoading}
            disabled={busy}
            onClick={() => form.requestRefreshModels(focusField, true)}
          >
            拉取模型
          </Button>
          <Button
            ref={node => setFieldRef("add-model", node)}
            variant="secondary"
            size="md"
            leadingIcon={<Icon name="plus" size="1em" />}
            disabled={busy}
            onClick={handleAddRow}
          >
            手动添加
          </Button>
        </div>
      </div>
      {isClaude ? (
        <ClaudeMappingsTable
          mappings={form.draft.mappings}
          choices={form.remoteModels.choices}
          choicesLoading={choicesLoading}
          choicesError={choicesError}
          choicesUnconfigured={choicesUnconfigured}
          onRetryFetchChoices={handleRetryFetchChoices}
          errors={form.errors}
          disabled={busy}
          openComboRow={form.openComboRow}
          onOpenComboRowChange={form.setOpenComboRow}
          onUpdateRow={(idx, fn) => {
            form.setDraft(prev => ({ ...prev, mappings: prev.mappings.map((row, i) => (i === idx ? fn(row) : row)) }));
            clearModelError();
          }}
          // 按 6072e9be6 恢复（LP-0698）：旧位置 assets/harness/features/settings/instance-api-settings.js:813-823；
          // 删除 Claude 自定义行时清除 modelError，并将焦点恢复至下一自定义行删除按钮或「手动添加」按钮。
          onRemoveRow={idx => {
            const fixedCount = 4;
            const nextLen = form.draft.mappings.length - 1;
            const remainingCustom = nextLen - fixedCount;
            pendingRemoveFocusKeyRef.current = remainingCustom > 0 ? `remove-${Math.min(idx, nextLen - 1)}` : "add-model";
            form.closeCombo();
            clearModelError();
            form.setDraft(prev => ({ ...prev, mappings: prev.mappings.filter((_, i) => i !== idx) }));
          }}
          setFieldRef={setFieldRef}
        />
      ) : (
        <CodexModelsTable
          models={form.draft.models}
          choices={form.remoteModels.choices}
          choicesLoading={choicesLoading}
          choicesError={choicesError}
          choicesUnconfigured={choicesUnconfigured}
          onRetryFetchChoices={handleRetryFetchChoices}
          knownContextMap={knownContextMap}
          errors={form.errors}
          disabled={busy}
          openComboRow={form.openComboRow}
          onOpenComboRowChange={form.setOpenComboRow}
          onUpdateRow={(idx, fn) => {
            form.setDraft(prev => ({ ...prev, models: prev.models.map((row, i) => (i === idx ? fn(row) : row)) }));
            clearModelError();
          }}
          onMoveRow={(from, to) => {
            form.closeCombo();
            form.setDraft(prev => ({ ...prev, models: moveListItem(prev.models, from, to) }));
          }}
          // 按 6072e9be6 恢复（LP-0699）：旧位置 assets/harness/features/settings/instance-api-settings.js:929-934；
          // 删除 Codex 模型行时同步清除 modelError，避免删除非法行后错误提示残留。
          onRemoveRow={idx => {
            form.closeCombo();
            clearModelError();
            form.setDraft(prev => ({ ...prev, models: prev.models.filter((_, i) => i !== idx) }));
          }}
          setFieldRef={setFieldRef}
        />
      )}
      <p
        role={form.errors.model ? "alert" : undefined}
        className="m-0 min-h-[18px] text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-danger-text"
      >
        {form.errors.model || "\u00a0"}
      </p>
    </div>
  );
}

/** 本机端专属单实例独立 API 设置二级子页（仅 Codex / Claude，严禁 Antigravity，绝不依赖或回写代理管理器）。 */
export function InstanceApiSubpage(props: InstanceApiSubpageProps) {
  const { instanceId, instanceLabel, backend, instanceAdapter, capabilities = {}, readOnly = false, onBack, onSaved, controllerRef } = props;
  const isClaude = backend === "claude";
  const desktopAllowed = capabilities.desktopInstanceApiSettings === true && !readOnly;

  const fieldRefs = useRef<Map<string, HTMLElement | null>>(new Map());
  const setFieldRef = useCallback((key: string, node: HTMLElement | null) => {
    if (node) fieldRefs.current.set(key, node);
    else fieldRefs.current.delete(key);
  }, []);
  const focusField = useCallback((key: string, options?: FocusOptions): boolean => {
    const node = fieldRefs.current.get(key);
    if (!node) return false;
    node.focus(options);
    return true;
  }, []);

  const form = useInstanceApiForm({ instanceId, backend, desktopAllowed, instanceAdapter, onBack, onSaved, controllerRef });

  if (!desktopAllowed) {
    return (
      <StateBlock
        kind="permission"
        density="compact"
        title="仅本机桌面端支持 API 设置"
        description="远程网页、PWA、Android 及只读模式不开放单实例 API 配置。"
        actions={
          <Button variant="secondary" size="sm" onClick={onBack}>
            返回会话实例
          </Button>
        }
      />
    );
  }

  const busy = form.loading || form.saving || Boolean(form.loadError);
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void form.saveDraft(err => {
      if (err.name) focusField("name");
      else if (err.url) focusField("url");
      else if (err.key) focusField("key");
      else if (err.modelRowIndex >= 0 && err.modelField) focusField(`${err.modelField}-${err.modelRowIndex}`);
      // 按 6072e9be6 恢复（LP-0699）：旧位置 assets/harness/features/settings/instance-api-settings.js:1066-1069,1098-1101；
      // Codex 0 模型校验失败（modelRowIndex=-1）时聚焦「手动添加」按钮。
      else if (err.model) focusField("add-model");
    });
  };

  return (
    <section aria-label="API 设置" className="appearance-subpage flex flex-col">
      {/* 用户要求（UIP-0257 / A27 / instance-api-settings.js:141-154, style.css:3967-3971）：API 设置子页仅保留面包屑单处返回入口，使用 16px back（←）图标、padding 4px 0 与页头左对齐、悬停仅变强调色且无底框，面包屑 gap 8px、下距 22px。 */}
      <nav
        aria-label="面包屑"
        className="mb-[22px] flex min-h-7 flex-wrap items-center gap-2 border-b border-line pb-3 text-[length:var(--control-font-size-sm,12px)] text-muted"
      >
        <button
          type="button"
          title="返回会话实例"
          aria-label="返回会话实例"
          disabled={form.saving}
          onClick={() => void form.requestClose()}
          className="elves-focus-ring inline-flex items-center gap-[5px] rounded-[4px] border-0 bg-transparent px-0 py-1 text-[length:var(--control-font-size-sm,12px)] font-normal text-fg cursor-pointer hover:not-disabled:text-accent disabled:opacity-45 disabled:cursor-not-allowed"
        >
          <Icon name="back" size={16} />
          <span>会话实例</span>
        </button>
        <span aria-hidden="true">/</span>
        <span className="max-w-[200px] truncate">{instanceLabel || instanceId}</span>
        <span aria-hidden="true">/</span>
        <span aria-current="page" className="font-normal text-fg">
          API 设置
        </span>
      </nav>

      {form.loadError && !form.loading ? (
        <StateBlock
          kind="error"
          density="compact"
          title="无法读取当前实例 API 设置"
          description={form.loadError}
          actions={
            <>
              <Button variant="primary" size="sm" leadingIcon={<Icon name="refresh" size="1em" />} onClick={() => void form.loadApiSettings()}>
                重试
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void form.requestClose()}>
                返回会话实例
              </Button>
            </>
          }
        />
      ) : (
        <form noValidate autoComplete="off" aria-busy={form.loading || form.saving} onSubmit={handleSubmit} className="flex flex-col gap-4">
          {form.loading ? (
            <ApiFormSkeleton isClaude={isClaude} />
          ) : (
            <>
              <ApiConnectionFields isClaude={isClaude} form={form} busy={busy} setFieldRef={setFieldRef} />
              <ApiModelsSection isClaude={isClaude} busy={busy} form={form} focusField={focusField} setFieldRef={setFieldRef} />
            </>
          )}
          {/* 用户要求“最好是跟随项目统一”，代判按 v0.1.3 基线补回顶部分割线（UIP-0260 / style.css:4047-4049,3731-3732）：底部操作栏保留 border-top 1px solid var(--line) 与 padding-top 16px，桌面左右排布 gap 12px；窄屏（<=760px）沿用 flex-wrap 折行布局，空状态隐藏不占位、有提示时占首行且按钮组靠右对齐。 */}
          <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4 max-[760px]:items-start max-[760px]:gap-x-3 max-[760px]:gap-y-2.5">
            <p
              role="status"
              aria-live="polite"
              className="m-0 min-w-0 flex-1 break-words text-[length:var(--control-font-size-sm,12px)] text-danger-text empty:hidden max-[760px]:basis-full"
            >
              {form.statusMessage}
            </p>
            <div className="ml-auto flex shrink-0 items-center justify-end gap-3">
              <Button variant="secondary" size="md" disabled={form.saving} onClick={() => void form.requestClose()}>
                取消
              </Button>
              <Button variant="primary" size="md" type="submit" loading={form.saving} disabled={busy}>
                保存
              </Button>
            </div>
          </footer>
        </form>
      )}
      <ConfirmDialog
        open={form.discardDialogOpen}
        onOpenChange={open => {
          if (!open) form.cancelDiscard();
        }}
        title="放弃本次修改？"
        description="尚未保存的 API 设置修改会被丢弃。"
        tone="warning"
        confirmLabel="放弃修改"
        cancelLabel="取消"
        onConfirm={form.confirmDiscard}
        onCancel={form.cancelDiscard}
      />
    </section>
  );
}
