// 跨实例统一 MCP 桌面端弹窗集合（新增/编辑、从实例导入、原生映射预览与一键同步）及与 Skills 共用的弹窗表单原语。
// 遵循 DESIGN.md：表单弹窗禁点遮罩关闭、未保存修改关闭触发二次确认；KV 密钥值默认密码掩码配眼睛显隐切换。

import { Badge, Button, Checkbox, ConfirmDialog, ContainerDialog, Icon, Input, Segmented, StateBlock, Tooltip, cn } from "@elves/ui";
import { type Dispatch, type ReactNode, type RefObject, type SetStateAction, useEffect, useMemo, useRef, useState } from "react";
import type { ExtensionMatrixInstanceWithRevision, ImportExtensionItem, McpPreviewResponse } from "../adapter/extensionAdapter";
import { isAbortError } from "../adapter/httpClient";
import {
  type ExtensionMatrixEntry,
  type McpDraftInput,
  type McpInstanceDiff,
  type McpKeyValueRow,
  type McpTransport,
  formatArgsText,
  formatInstanceDisplayLabel,
  validateMcpDraft,
} from "../model/extensionMatrixModel";
import { MatrixBrandIcon, RichTooltipContent } from "./ExtensionMatrixShell";

const FS_SM = "text-[length:var(--control-font-size-sm,12px)]";
const FS_XS = "text-[length:var(--menu-description-font-size,11px)]";
const ERR_TEXT = "text-[length:var(--menu-description-font-size,11px)] leading-[1.4] text-danger-text";

export function initialEnabledInstanceSet(instances: readonly ExtensionMatrixInstanceWithRevision[]): Set<string> {
  // 默认勾选所有在线且非 WSL 的实例，WSL 与离线实例留由用户显式勾选。
  return new Set(instances.filter(i => i.available && !i.isWsl).map(i => i.id));
}

export function serializeDraftSignature(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (v instanceof Set ? [...v].sort() : v));
}

export function ModalFieldSlot({
  label,
  required = false,
  hint,
  error,
  reserveError = false,
  children,
}: {
  label: string;
  required?: boolean;
  hint?: string;
  error?: string;
  reserveError?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className={cn("font-medium text-fg", FS_SM)}>
          {label}
          {required ? <span className="ml-0.5 text-danger-text">*</span> : null}
        </span>
        {hint ? <span className={cn("text-muted", FS_XS)}>{hint}</span> : null}
      </div>
      {children}
      {error || reserveError ? (
        <div role={error ? "alert" : undefined} className={cn(ERR_TEXT, reserveError && "min-h-[18px]")}>
          {error || ""}
        </div>
      ) : null}
    </div>
  );
}

export function InstanceSourceChips({ sourceIds, instances }: { sourceIds: readonly string[]; instances: readonly ExtensionMatrixInstanceWithRevision[] }) {
  const instMap = useMemo(() => new Map(instances.map(i => [i.id, i])), [instances]);
  if (!sourceIds.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {sourceIds.map(id => {
        const inst = instMap.get(id);
        return (
          <span
            key={id}
            className={cn("inline-flex items-center gap-1 rounded-full border border-line bg-control-hover/70 px-2 py-0.5 text-fg-secondary", FS_XS)}
          >
            {inst ? <MatrixBrandIcon backend={inst.backend} isWsl={inst.isWsl} instanceId={inst.id} wslDistribution={inst.distribution} size={12} /> : null}
            <span>{inst ? formatInstanceDisplayLabel(inst) : id}</span>
          </span>
        );
      })}
    </div>
  );
}

export function TargetInstancesField({
  label,
  hint,
  instances,
  selectedIds,
  disabled = false,
  ariaLabelForInstance,
  onToggle,
}: {
  label: string;
  hint?: string;
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  selectedIds: ReadonlySet<string>;
  disabled?: boolean;
  ariaLabelForInstance: (inst: ExtensionMatrixInstanceWithRevision) => string;
  onToggle: (id: string, checked: boolean) => void;
}) {
  if (!instances.length) return null;
  return (
    <ModalFieldSlot label={label} hint={hint}>
      <div className="grid grid-cols-2 gap-2 max-[560px]:grid-cols-1">
        {instances.map(inst => {
          const disp = formatInstanceDisplayLabel(inst);
          const checked = selectedIds.has(inst.id);
          if (!inst.available) {
            return (
              <Tooltip key={inst.id} delay={350} content={<RichTooltipContent title={disp} text={inst.error || "实例离线或配置文件不可访问"} />}>
                <div className="flex items-center justify-between gap-2 rounded-[var(--radius-control,8px)] border border-line/70 bg-control-hover/40 px-2.5 py-2 opacity-65">
                  <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-muted", FS_SM)}>
                    <MatrixBrandIcon backend={inst.backend} isWsl={inst.isWsl} instanceId={inst.id} wslDistribution={inst.distribution} size={14} />
                    <span className="truncate">{disp}</span>
                  </span>
                  <Badge variant="warning" size="sm">
                    离线
                  </Badge>
                </div>
              </Tooltip>
            );
          }
          return (
            <label
              key={inst.id}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-[var(--radius-control,8px)] border px-2.5 py-2 transition-colors",
                checked
                  ? "border-[color-mix(in_srgb,var(--accent-solid)_48%,var(--line))] bg-[color-mix(in_srgb,var(--accent-solid)_8%,transparent)]"
                  : "border-line bg-composer/40 hover:bg-hover/60",
                disabled && "pointer-events-none opacity-60",
              )}
            >
              <Checkbox
                checked={checked}
                disabled={disabled}
                aria-label={ariaLabelForInstance(inst)}
                onCheckedChange={next => onToggle(inst.id, Boolean(next))}
              />
              <MatrixBrandIcon backend={inst.backend} isWsl={inst.isWsl} instanceId={inst.id} wslDistribution={inst.distribution} size={14} />
              <span className={cn("min-w-0 flex-1 truncate text-fg", FS_SM)}>{disp}</span>
            </label>
          );
        })}
      </div>
    </ModalFieldSlot>
  );
}

/* ---------- MCP 跨实例差异说明块与 KV 凭据编辑表 ---------- */

function McpInstanceDiffsCallout({
  diffs,
  instances,
  note,
  action,
}: {
  diffs: readonly McpInstanceDiff[];
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  note?: string;
  action?: ReactNode;
}) {
  const instMap = useMemo(() => new Map(instances.map(i => [i.id, i])), [instances]);
  if (!diffs.length) return null;
  return (
    <div className="flex flex-col gap-2 rounded-[var(--radius-control,8px)] border border-[color-mix(in_srgb,var(--warning)_45%,var(--line))] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className={cn("inline-flex items-center gap-1.5 font-medium text-warning-text", FS_SM)}>
          <Icon name="alertTriangle" size={14} className="shrink-0" />
          <span>有 {diffs.length} 个已开启实例当前配置与统一仓库不一致</span>
        </div>
        {action}
      </div>
      {note ? <div className={cn("leading-[1.45] text-fg-secondary", FS_XS)}>{note}</div> : null}
      <div className="flex flex-col gap-1.5">
        {diffs.map(diff => {
          const inst = instMap.get(diff.instanceId);
          return (
            <div key={diff.instanceId} className="flex flex-col gap-1 rounded-[6px] border border-line/70 bg-bg/70 px-2.5 py-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn("inline-flex items-center gap-1 font-medium text-fg", FS_XS)}>
                  {inst ? (
                    <MatrixBrandIcon backend={inst.backend} isWsl={inst.isWsl} instanceId={inst.id} wslDistribution={inst.distribution} size={12} />
                  ) : null}
                  <span>{inst ? formatInstanceDisplayLabel(inst) : diff.instanceId}</span>
                </span>
                <span className={cn("text-muted", FS_XS)}>{diff.summary?.length ? diff.summary.join("；") : "原生配置与统一仓库不同"}</span>
              </div>
              {diff.targetPreview ? <div className={cn("break-all font-mono text-fg-secondary", FS_XS)}>{diff.targetPreview}</div> : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface KvRowState extends McpKeyValueRow {
  uid: number;
  visible: boolean;
}

function McpKeyValueTable({
  label,
  addLabel,
  keyPlaceholder,
  valuePlaceholder,
  rows,
  error,
  disabled,
  onAdd,
  onUpdate,
  onToggleVis,
  onRemove,
}: {
  label: string;
  addLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  rows: readonly KvRowState[];
  error?: string;
  disabled: boolean;
  onAdd: () => void;
  onUpdate: (uid: number, field: "key" | "value", value: string) => void;
  onToggleVis: (uid: number) => void;
  onRemove: (uid: number) => void;
}) {
  // 按 6072e9be6 恢复（LP-0714）：旧位置 assets/harness/features/settings/mcp-modals.js:344-354,384-394
  const pendingFocusLastRef = useRef(false);
  const keyInputRefs = useRef<Map<number, HTMLInputElement>>(new Map());

  useEffect(() => {
    if (!pendingFocusLastRef.current || rows.length === 0) return;
    pendingFocusLastRef.current = false;
    const lastUid = rows[rows.length - 1]?.uid;
    if (lastUid != null) keyInputRefs.current.get(lastUid)?.focus();
  }, [rows]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className={cn("font-medium text-fg", FS_SM)}>{label}</span>
        <Button
          variant="secondary"
          size="sm"
          leadingIcon={<Icon name="plus" size="1em" />}
          disabled={disabled}
          onClick={() => {
            pendingFocusLastRef.current = true;
            onAdd();
          }}
        >
          {addLabel}
        </Button>
      </div>
      {rows.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {rows.map((row, idx) => (
            <div
              key={row.uid}
              className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_auto_auto] items-center gap-1.5 max-[560px]:grid-cols-[minmax(0,1fr)_auto_auto]"
            >
              <Input
                ref={node => {
                  if (node) keyInputRefs.current.set(row.uid, node);
                  else keyInputRefs.current.delete(row.uid);
                }}
                size="sm"
                className="font-mono"
                spellCheck={false}
                autoComplete="off"
                disabled={disabled}
                placeholder={keyPlaceholder}
                aria-label={`${keyPlaceholder} ${idx + 1}`}
                value={row.key}
                onChange={e => onUpdate(row.uid, "key", e.target.value)}
              />
              <Input
                size="sm"
                type={row.visible ? "text" : "password"}
                spellCheck={false}
                autoComplete="off"
                disabled={disabled}
                placeholder={valuePlaceholder}
                aria-label={`${valuePlaceholder} ${idx + 1}`}
                value={row.value}
                onChange={e => onUpdate(row.uid, "value", e.target.value)}
                className="font-mono max-[560px]:col-span-3"
              />
              <Button
                variant="plain"
                size="sm"
                iconOnly
                disabled={disabled}
                aria-label={row.visible ? "隐藏值" : "显示值"}
                onClick={() => onToggleVis(row.uid)}
                className="text-muted hover:enabled:text-fg"
              >
                <Icon name={row.visible ? "eyeOff" : "eye"} size={16} />
              </Button>
              <Button
                variant="plain"
                size="sm"
                iconOnly
                disabled={disabled}
                aria-label="移除此行"
                onClick={() => onRemove(row.uid)}
                className="text-muted hover:enabled:text-fg"
              >
                <Icon name="trash" size={16} />
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      {/* 用户要求：去除 MCP 与 Skill 弹窗底部多余的空错误占位元素（KV 校验槽与表单提交错误槽），仅在出错时按需挂载显示，清除后立即移除。 */}
      {error ? (
        <div role="alert" className={ERR_TEXT}>
          {error}
        </div>
      ) : null}
    </div>
  );
}

/* ---------- 1. MCP 新增 / 编辑弹窗 ---------- */

export interface McpEditModalProps {
  open: boolean;
  mode: "create" | "edit";
  server?: ExtensionMatrixEntry | null;
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  existingIds: ReadonlySet<string>;
  onSave: (input: { mode: "create" | "edit"; draft: McpDraftInput }) => Promise<void>;
  onClose: () => void;
}

interface McpFormState {
  id: string;
  transport: McpTransport;
  command: string;
  argsText: string;
  cwd: string;
  envRows: KvRowState[];
  url: string;
  headerRows: KvRowState[];
  enabledInstances: Set<string>;
}

const EMPTY_ERRORS = { id: "", command: "", url: "", kv: "", form: "" };

function buildInitialMcpForm(
  isEdit: boolean,
  server: ExtensionMatrixEntry | null,
  instances: readonly ExtensionMatrixInstanceWithRevision[],
  nextUid: () => number,
): McpFormState {
  const toRows = (map?: Readonly<Record<string, string>>) =>
    map ? Object.entries(map).map(([key, value]) => ({ uid: nextUid(), key, value: String(value ?? ""), visible: false })) : [];
  return {
    id: isEdit ? String(server?.id || "") : "",
    transport: isEdit && (server?.transport === "http" || server?.transport === "sse") ? server.transport : "stdio",
    command: isEdit ? String(server?.command || "") : "",
    argsText: isEdit ? formatArgsText(server?.args ?? []) : "",
    cwd: isEdit ? String(server?.cwd || "") : "",
    envRows: isEdit ? toRows(server?.env) : [],
    url: isEdit ? String(server?.url || "") : "",
    headerRows: isEdit ? toRows(server?.headers) : [],
    enabledInstances: isEdit ? new Set<string>() : initialEnabledInstanceSet(instances),
  };
}

function mcpFormSignature(f: McpFormState): string {
  return serializeDraftSignature({
    ...f,
    envRows: f.envRows.map(r => ({ key: r.key, value: r.value })),
    headerRows: f.headerRows.map(r => ({ key: r.key, value: r.value })),
  });
}

function McpTransportFields({
  form,
  setForm,
  errors,
  setErrors,
  saving,
  nextUid,
  cmdInputRef,
  urlInputRef,
}: {
  form: McpFormState;
  setForm: Dispatch<SetStateAction<McpFormState>>;
  errors: typeof EMPTY_ERRORS;
  setErrors: Dispatch<SetStateAction<typeof EMPTY_ERRORS>>;
  saving: boolean;
  nextUid: () => number;
  cmdInputRef: RefObject<HTMLInputElement | null>;
  urlInputRef: RefObject<HTMLInputElement | null>;
}) {
  const mutateKv = (key: "envRows" | "headerRows") => ({
    onAdd: () => setForm(p => ({ ...p, [key]: [...p[key], { uid: nextUid(), key: "", value: "", visible: false }] })),
    onUpdate: (uid: number, field: "key" | "value", value: string) => {
      setForm(p => ({ ...p, [key]: p[key].map(r => (r.uid === uid ? { ...r, [field]: value } : r)) }));
      if (field === "key") setErrors(p => (p.kv || p.form ? { ...p, kv: "", form: "" } : p));
    },
    onToggleVis: (uid: number) => setForm(p => ({ ...p, [key]: p[key].map(r => (r.uid === uid ? { ...r, visible: !r.visible } : r)) })),
    onRemove: (uid: number) => {
      setForm(p => ({ ...p, [key]: p[key].filter(r => r.uid !== uid) }));
      setErrors(p => (p.kv || p.form ? { ...p, kv: "", form: "" } : p));
    },
  });

  if (form.transport === "stdio") {
    return (
      <div className="flex flex-col gap-2.5">
        {/* 用户要求（2026-12-07）：Windows ↔ WSL 跨系统适配由服务端自动处理，不在弹窗中要求用户手动填写 WSL 覆盖命令。 */}
        <ModalFieldSlot label="启动命令" required error={errors.command} reserveError>
          <Input
            ref={cmdInputRef}
            className="font-mono"
            spellCheck={false}
            autoComplete="off"
            disabled={saving}
            invalid={Boolean(errors.command)}
            placeholder="例如 npx、uvx 或可执行文件完整路径"
            aria-label="启动命令"
            value={form.command}
            onChange={e => {
              setForm(p => ({ ...p, command: e.target.value }));
              if (errors.command || errors.form) setErrors(p => ({ ...p, command: "", form: "" }));
            }}
          />
        </ModalFieldSlot>
        <ModalFieldSlot label="启动参数" hint="留空表示无参数">
          <Input
            className="font-mono"
            spellCheck={false}
            autoComplete="off"
            disabled={saving}
            placeholder="例如 -y @upstash/context7-mcp（空格分隔，含空格参数用引号）"
            aria-label="启动参数"
            value={form.argsText}
            onChange={e => setForm(p => ({ ...p, argsText: e.target.value }))}
          />
        </ModalFieldSlot>
        <ModalFieldSlot label="工作目录（可选）">
          <Input
            className="font-mono"
            spellCheck={false}
            autoComplete="off"
            disabled={saving}
            placeholder="留空使用默认工作目录"
            aria-label="工作目录（可选）"
            value={form.cwd}
            onChange={e => setForm(p => ({ ...p, cwd: e.target.value }))}
          />
        </ModalFieldSlot>
        <McpKeyValueTable
          label="环境变量（env）"
          addLabel="添加环境变量"
          keyPlaceholder="变量名（如 API_KEY）"
          valuePlaceholder="变量值"
          rows={form.envRows}
          error={errors.kv}
          disabled={saving}
          {...mutateKv("envRows")}
        />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2.5">
      <ModalFieldSlot label="服务地址（URL）" required error={errors.url} reserveError>
        <Input
          ref={urlInputRef}
          className="font-mono"
          spellCheck={false}
          autoComplete="off"
          disabled={saving}
          invalid={Boolean(errors.url)}
          placeholder="https://mcp.example.com/mcp"
          aria-label="服务 URL 地址"
          value={form.url}
          onChange={e => {
            setForm(p => ({ ...p, url: e.target.value }));
            if (errors.url || errors.form) setErrors(p => ({ ...p, url: "", form: "" }));
          }}
        />
      </ModalFieldSlot>
      <McpKeyValueTable
        label="请求头（headers）"
        addLabel="添加请求头"
        keyPlaceholder="Header 名称（如 Authorization）"
        valuePlaceholder="Header 值"
        rows={form.headerRows}
        error={errors.kv}
        disabled={saving}
        {...mutateKv("headerRows")}
      />
    </div>
  );
}

export function McpEditModal({ open, mode, server = null, instances, existingIds, onSave, onClose }: McpEditModalProps) {
  const isEdit = mode === "edit" && Boolean(server);
  const initialEditTransport: McpTransport = isEdit && (server?.transport === "http" || server?.transport === "sse") ? server.transport : "stdio";
  const idInputRef = useRef<HTMLInputElement | null>(null);
  const cmdInputRef = useRef<HTMLInputElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const formBodyRef = useRef<HTMLDivElement | null>(null);
  const formErrorRef = useRef<HTMLDivElement | null>(null);
  const pendingEditFocusRef = useRef(false);
  const uidRef = useRef(1);
  const nextUid = () => {
    uidRef.current += 1;
    return uidRef.current;
  };
  const [form, setForm] = useState<McpFormState>(() => buildInitialMcpForm(false, null, [], nextUid));
  const [initialSig, setInitialSig] = useState("");
  const [errors, setErrors] = useState(EMPTY_ERRORS);
  const [validationFailSeq, setValidationFailSeq] = useState(0);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  useEffect(() => {
    if (!open) return;
    const init = buildInitialMcpForm(isEdit, server, instances, nextUid);
    pendingEditFocusRef.current = isEdit;
    setForm(init);
    setInitialSig(mcpFormSignature(init));
    setErrors(EMPTY_ERRORS);
    setValidationFailSeq(0);
    setSaving(false);
    setConfirmDiscard(false);
  }, [instances, isEdit, open, server]);

  // 按 6072e9be6 恢复（LP-0689）：旧位置 assets/harness/features/settings/extension-modals-common.js:213-244；
  // 校验失败时自动聚焦首个 [aria-invalid="true"] 输入框；无非法输入框（如仅 env/header 校验失败）时将错误节点滚入视口。
  useEffect(() => {
    if (!open || validationFailSeq === 0) return;
    const bodyEl = formBodyRef.current;
    if (!bodyEl) return;
    const firstInvalid = bodyEl.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (firstInvalid) firstInvalid.focus();
    else bodyEl.querySelector<HTMLElement>('[role="alert"]')?.scrollIntoView?.({ block: "nearest" });
  }, [open, validationFailSeq]);

  useEffect(() => {
    if (open && errors.form) formErrorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [errors.form, open]);

  useEffect(() => {
    if (!open || !isEdit || !pendingEditFocusRef.current) return;
    if (form.transport !== initialEditTransport) return;
    pendingEditFocusRef.current = false;
    const input = form.transport === "stdio" ? cmdInputRef.current : urlInputRef.current;
    if (!input || input.disabled || document.activeElement === input) return;
    const dialog = input.closest('[role="dialog"]');
    if (document.activeElement === document.body || dialog?.contains(document.activeElement)) {
      input.focus();
    }
  }, [form.transport, initialEditTransport, isEdit, open]);

  const dirty = open && initialSig !== "" && mcpFormSignature(form) !== initialSig;
  const requestClose = () => {
    if (saving) return;
    if (dirty) setConfirmDiscard(true);
    else onClose();
  };

  const handleSubmit = async () => {
    if (saving) return;
    const draft: McpDraftInput = {
      id: form.id,
      transport: form.transport,
      command: form.command,
      argsText: form.argsText,
      cwd: form.cwd,
      envRows: form.envRows.map(r => ({ key: r.key, value: r.value })),
      url: form.url,
      headerRows: form.headerRows.map(r => ({ key: r.key, value: r.value })),
      enabledInstances: isEdit ? undefined : [...form.enabledInstances],
    };
    const check = validateMcpDraft(draft, { mode: isEdit ? "update" : "create", existingIds });
    if (!check.valid) {
      setErrors({ ...check.errors, form: "" });
      setValidationFailSeq(seq => seq + 1);
      return;
    }
    setSaving(true);
    setErrors(EMPTY_ERRORS);
    try {
      await onSave({ mode: isEdit ? "edit" : "create", draft });
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message.trim() : "";
      setErrors(p => ({ ...p, form: msg && msg !== "请求 /api/settings/mcp 失败" ? msg : "保存失败，请核对后重试" }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {/*
       * 用户要求（A27 / UIP-0269）：设置页弹窗表单控件交互须按 v0.1.3 基线对齐（桌面与手机/窄屏共用）。
       * 新建态打开即自动聚焦首个「服务名称（ID）」输入框（显示 1px 内描边与输入光标），
       * 编辑态按传输类型聚焦「启动命令」或「服务 URL 地址」输入框（对齐 mcp-modals.js:519-521）。
       */}
      <ContainerDialog
        open={open}
        closeOnBackdropClick={false}
        initialFocus={() => {
          if (!isEdit) return idInputRef.current;
          const target = initialEditTransport === "stdio" ? cmdInputRef.current : urlInputRef.current;
          return target ?? false;
        }}
        className="w-[min(640px,calc(100vw-32px))]"
        title={isEdit ? `编辑 MCP · ${server?.id ?? ""}` : "添加 MCP 服务"}
        description={isEdit ? "保存后将同步更新该服务当前已勾选且在线的实例原生配置。" : "填写统一规范配置，并勾选需要立即同步写入的会话实例。"}
        onOpenChange={(nextOpen, details) => {
          if (nextOpen) return;
          if (saving || dirty) {
            details?.cancel?.();
            if (!saving && dirty) setConfirmDiscard(true);
          } else {
            onClose();
          }
        }}
        footer={
          <>
            <Button variant="secondary" size="md" disabled={saving} onClick={requestClose}>
              取消
            </Button>
            <Button variant="primary" size="md" loading={saving} onClick={() => void handleSubmit()}>
              {isEdit ? "保存并同步" : "添加 MCP"}
            </Button>
          </>
        }
      >
        <div ref={formBodyRef} className="flex flex-col gap-3">
          <ModalFieldSlot label="服务名称（ID）" required hint={isEdit ? "服务名称不可修改" : "仅支持字母、数字及 - _ . @"} error={errors.id} reserveError>
            <Input
              ref={idInputRef}
              className="font-mono"
              spellCheck={false}
              autoComplete="off"
              disabled={isEdit || saving}
              invalid={Boolean(errors.id)}
              placeholder="例如 context7、figma、mcp-server-tapd"
              aria-label="MCP 服务名称"
              value={form.id}
              onChange={e => {
                setForm(p => ({ ...p, id: e.target.value }));
                if (errors.id || errors.form) setErrors(p => ({ ...p, id: "", form: "" }));
              }}
            />
          </ModalFieldSlot>
          {/* 用户要求：所有实例共用同一份 MCP 配置；不在主界面常驻打扰，仅在主动编辑时展示当前差异并随保存同步生效。 */}
          {isEdit && server?.instanceDiffs?.length ? (
            <McpInstanceDiffsCallout
              diffs={server.instanceDiffs}
              instances={instances}
              note="所有实例共用统一配置；点击「保存并同步」将把下方配置同步覆盖全部已开启且在线的实例。"
            />
          ) : null}
          {/*
           * 用户要求（A27 / UIP-0270）：经 v0.1.3 基线截图（S-desktop-SETTINGS-031-dark-main/baseline/element-01-mcp.png，
           * 620px 弹窗内轨道 x=19..585 宽 567px、与上下输入框等宽且右侧留空约 135px）及基线源码
           * （style.css:706,4732 .mcp-form-field > .ui-segmented）核实，传输类型分段控件在纵向 flex-col 槽位内保持默认 100% 拉伸宽度，
           * 不得缩窄为 fit-content / self-start。
           */}
          <ModalFieldSlot label="传输类型">
            <Segmented<McpTransport>
              ariaLabel="MCP 传输方式"
              disabled={saving}
              value={form.transport}
              onValueChange={next => {
                setForm(p => ({ ...p, transport: next }));
                setErrors(p => ({ ...p, command: "", url: "", kv: "", form: "" }));
              }}
              options={[
                { value: "stdio", label: "stdio（本地命令）" },
                { value: "http", label: "http（Streamable HTTP）" },
                { value: "sse", label: "sse（Server-Sent Events）" },
              ]}
            />
          </ModalFieldSlot>
          <McpTransportFields
            form={form}
            setForm={setForm}
            errors={errors}
            setErrors={setErrors}
            saving={saving}
            nextUid={nextUid}
            cmdInputRef={cmdInputRef}
            urlInputRef={urlInputRef}
          />
          {!isEdit && instances.length > 0 ? (
            <TargetInstancesField
              label="创建后立即开启的实例"
              hint="也可留空，稍后在矩阵中勾选"
              instances={instances}
              selectedIds={form.enabledInstances}
              disabled={saving}
              ariaLabelForInstance={inst => `创建后同步到 ${formatInstanceDisplayLabel(inst)}`}
              onToggle={(instId, checked) =>
                setForm(p => {
                  const next = new Set(p.enabledInstances);
                  if (checked) next.add(instId);
                  else next.delete(instId);
                  return { ...p, enabledInstances: next };
                })
              }
            />
          ) : null}
          {errors.form ? (
            <div ref={formErrorRef} role="alert" className={ERR_TEXT}>
              {errors.form}
            </div>
          ) : null}
        </div>
      </ContainerDialog>
      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        tone="warning"
        title="放弃未保存的修改？"
        description="当前表单内容尚未保存，关闭后修改将丢失。"
        confirmLabel="放弃并关闭"
        cancelLabel="继续编辑"
        onConfirm={() => {
          setConfirmDiscard(false);
          onClose();
        }}
      />
    </>
  );
}

/* ---------- 2. MCP 从实例导入弹窗 ---------- */
// 用户要求（2026-12-09）：批量将原生配置中未纳管的 MCP 吸收进统一仓库；
// 当同一 MCP 在多个实例中的凭据或配置不同时，在导入弹窗内单选其中一个实例导入，
// 并由后端同步覆盖其他已开启该 MCP 的在线实例，确保所有实例共用同一份配置。

interface DiscoveredMcpSourceOption {
  instanceId: string;
  transport?: string;
  variantLabel?: string;
  enabled?: boolean;
  targetPreview?: string;
}

interface DiscoveredMcpItem {
  id: string;
  transport: string;
  targetPreview?: string;
  sourceInstanceId: string;
  sources: string[];
  hasSourceDiff: boolean;
  sourceDiffNote?: string;
  sourceOptions: DiscoveredMcpSourceOption[];
}

function normalizeDiscoveredMcp(rawList: readonly unknown[]): DiscoveredMcpItem[] {
  const out: DiscoveredMcpItem[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;
    const sources = Array.isArray(rec.sources) ? rec.sources.filter((s): s is string => typeof s === "string" && Boolean(s)) : [];
    const sourceOptions: DiscoveredMcpSourceOption[] = Array.isArray(rec.sourceOptions)
      ? rec.sourceOptions
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
          .map(o => ({
            instanceId: String(o.instanceId || ""),
            transport: typeof o.transport === "string" ? o.transport : undefined,
            variantLabel: typeof o.variantLabel === "string" ? o.variantLabel : undefined,
            enabled: o.enabled !== false,
            targetPreview: typeof o.targetPreview === "string" ? o.targetPreview : undefined,
          }))
          .filter(o => Boolean(o.instanceId))
      : [];
    out.push({
      id,
      transport: typeof rec.transport === "string" && rec.transport ? rec.transport : "stdio",
      targetPreview: typeof rec.targetPreview === "string" ? rec.targetPreview : undefined,
      sourceInstanceId: typeof rec.sourceInstanceId === "string" && rec.sourceInstanceId ? rec.sourceInstanceId : (sources[0] ?? ""),
      sources,
      hasSourceDiff: Boolean(rec.hasSourceDiff),
      sourceDiffNote: typeof rec.sourceDiffNote === "string" ? rec.sourceDiffNote : undefined,
      sourceOptions,
    });
  }
  return out;
}

function McpImportItemCard({
  item,
  instances,
  instMap,
  checked,
  chosenId,
  importing,
  onToggle,
  onChooseSource,
}: {
  item: DiscoveredMcpItem;
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  instMap: ReadonlyMap<string, ExtensionMatrixInstanceWithRevision>;
  checked: boolean;
  chosenId: string;
  importing: boolean;
  onToggle: (checked: boolean) => void;
  onChooseSource: (instanceId: string) => void;
}) {
  const hasMulti = item.hasSourceDiff && item.sourceOptions.length > 1;
  const activeTransport = item.sourceOptions.find(o => o.instanceId === chosenId)?.transport || item.transport;
  // 存在多实例互斥来源单选时，外层使用 div 避免整卡点击语义冲突，由复选框与单选组各自承担交互。
  const Wrapper = hasMulti ? "div" : "label";
  return (
    <Wrapper
      className={cn(
        "flex items-start gap-2.5 rounded-[var(--radius-control,8px)] border border-line bg-composer/35 p-3",
        !hasMulti && "cursor-pointer hover:bg-hover/50",
        importing && "opacity-75",
      )}
    >
      <div className="pt-0.5">
        <Checkbox checked={checked} disabled={importing} aria-label={`选择导入 ${item.id}`} onCheckedChange={next => onToggle(Boolean(next))} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-[length:var(--control-font-size-md,13px)] text-fg">{item.id}</span>
          <Badge variant="neutral" size="sm" className="font-mono">
            {activeTransport}
          </Badge>
          {hasMulti ? (
            <Badge variant="warning" size="sm">
              多实例存在差异 · 请单选来源
            </Badge>
          ) : null}
        </div>
        {hasMulti ? (
          <div className="mt-1.5 flex flex-col gap-1.5">
            {item.sourceDiffNote ? <div className={cn("text-warning-text", FS_XS)}>{item.sourceDiffNote}</div> : null}
            <div role="radiogroup" aria-label={`选择 ${item.id} 的导入来源实例`} className="flex flex-col gap-1.5">
              {item.sourceOptions.map(opt => {
                const inst = instMap.get(opt.instanceId);
                const isCurrent = chosenId === opt.instanceId;
                return (
                  <label
                    key={opt.instanceId}
                    className={cn(
                      "flex cursor-pointer items-start gap-2 rounded-[6px] border px-2.5 py-2 transition-colors",
                      isCurrent
                        ? "border-[color-mix(in_srgb,var(--accent-solid)_52%,var(--line))] bg-[color-mix(in_srgb,var(--accent-solid)_10%,transparent)]"
                        : "border-line bg-bg/60 hover:bg-hover/40",
                    )}
                  >
                    <input
                      type="radio"
                      name={`mcp-import-src-${item.id}`}
                      value={opt.instanceId}
                      disabled={importing}
                      checked={isCurrent}
                      onChange={() => onChooseSource(opt.instanceId)}
                      className="mt-0.5 accent-[var(--accent-solid)]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {inst ? (
                          <MatrixBrandIcon backend={inst.backend} isWsl={inst.isWsl} instanceId={inst.id} wslDistribution={inst.distribution} size={13} />
                        ) : null}
                        <span className={cn("font-medium text-fg", FS_SM)}>{inst ? formatInstanceDisplayLabel(inst) : opt.instanceId}</span>
                        {opt.variantLabel ? (
                          <Badge variant="info" size="sm">
                            {opt.variantLabel}
                          </Badge>
                        ) : null}
                        {opt.enabled === false ? (
                          <Badge variant="neutral" size="sm">
                            当前已关闭
                          </Badge>
                        ) : null}
                      </div>
                      {opt.targetPreview ? <div className={cn("mt-0.5 break-all font-mono text-muted", FS_XS)}>{opt.targetPreview}</div> : null}
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        ) : (
          <>
            {item.targetPreview ? <div className={cn("mt-1 break-all font-mono text-muted", FS_XS)}>{item.targetPreview}</div> : null}
            <InstanceSourceChips sourceIds={item.sources} instances={instances} />
          </>
        )}
      </div>
    </Wrapper>
  );
}

export interface McpImportModalProps {
  open: boolean;
  discovered: readonly unknown[];
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  onImport: (items: ImportExtensionItem[]) => Promise<void>;
  onClose: () => void;
}

export function McpImportModal({ open, discovered, instances, onImport, onClose }: McpImportModalProps) {
  const items = useMemo(() => normalizeDiscoveredMcp(discovered), [discovered]);
  const instMap = useMemo(() => new Map(instances.map(i => [i.id, i])), [instances]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [chosenSources, setChosenSources] = useState<Record<string, string>>({});
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const importErrorRef = useRef<HTMLDivElement | null>(null);

  // 按 6072e9be6 恢复（LP-0690）：旧位置 assets/harness/features/settings/extension-modals-common.js:325；
  // 导入失败后将错误节点滚入视口。
  useEffect(() => {
    if (open && error) importErrorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [error, open]);

  useEffect(() => {
    if (!open) return;
    setSelectedIds(new Set(items.map(i => i.id)));
    setChosenSources(Object.fromEntries(items.map(item => [item.id, item.sourceInstanceId || item.sources[0] || ""])));
    setImporting(false);
    setError("");
  }, [items, open]);

  const handleConfirm = async () => {
    if (importing || !selectedIds.size) return;
    setImporting(true);
    setError("");
    try {
      await onImport(
        items.filter(item => selectedIds.has(item.id)).map(item => ({ id: item.id, sourceInstanceId: chosenSources[item.id] || item.sourceInstanceId })),
      );
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message.trim() : "";
      setError(msg && msg !== "请求 /api/settings/mcp 失败" ? msg : "导入失败，请重新读取后重试");
    } finally {
      setImporting(false);
    }
  };

  return (
    <ContainerDialog
      open={open}
      closeOnBackdropClick={false}
      className="w-[min(640px,calc(100vw-32px))]"
      title="从实例导入 MCP"
      description="扫描全部已接入且在线实例的未纳管用户级配置；导入后将作为统一配置并同步覆盖其他已开启该 MCP 的在线实例。"
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen) {
          if (importing) details?.cancel?.();
          else onClose();
        }
      }}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className={cn("text-muted tabular-nums", FS_XS)}>{items.length > 0 ? `已选择 ${selectedIds.size} / ${items.length} 项` : ""}</span>
          {/* 按 6072e9be6 恢复（LP-0690）：旧位置 assets/harness/features/settings/extension-modals-common.js:300-348；
              splitFooter 模式下关闭按钮固定为「关闭」，主按钮始终渲染（空列表或 0 选中禁用）且文案保持「导入所选」。 */}
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="md" disabled={importing} onClick={onClose}>
              关闭
            </Button>
            <Button
              variant="primary"
              size="md"
              loading={importing}
              disabled={items.length === 0 || selectedIds.size === 0}
              onClick={() => void handleConfirm()}
            >
              {importing ? "正在导入" : "导入所选"}
            </Button>
          </div>
        </div>
      }
    >
      {items.length === 0 ? (
        <StateBlock kind="empty" density="compact" title="暂无待导入 MCP" description="所有在线实例中的用户级 MCP 服务均已纳入统一列表，暂无待导入项。" />
      ) : (
        <div className="flex flex-col gap-2">
          {items.map(item => (
            <McpImportItemCard
              key={item.id}
              item={item}
              instances={instances}
              instMap={instMap}
              checked={selectedIds.has(item.id)}
              chosenId={chosenSources[item.id] || item.sourceInstanceId}
              importing={importing}
              onToggle={next =>
                setSelectedIds(prev => {
                  const copy = new Set(prev);
                  if (next) copy.add(item.id);
                  else copy.delete(item.id);
                  return copy;
                })
              }
              onChooseSource={instId => setChosenSources(prev => ({ ...prev, [item.id]: instId }))}
            />
          ))}
          {error ? (
            <div ref={importErrorRef} role="alert" className={ERR_TEXT}>
              {error}
            </div>
          ) : null}
        </div>
      )}
    </ContainerDialog>
  );
}

/* ---------- 3. MCP 原生配置映射预览与一键同步弹窗 ---------- */

export interface McpPreviewModalProps {
  open: boolean;
  server: ExtensionMatrixEntry | null;
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  canSync: boolean;
  fetchPreview: (id: string, wsl: boolean, signal?: AbortSignal) => Promise<McpPreviewResponse>;
  onSync?: (server: ExtensionMatrixEntry) => Promise<ExtensionMatrixEntry | null>;
  onCopy: (text: string) => Promise<void> | void;
  onClose: () => void;
}

export function McpPreviewModal({ open, server, instances, canSync, fetchPreview, onSync, onCopy, onClose }: McpPreviewModalProps) {
  const [tab, setTab] = useState<"codex" | "claude" | "antigravity">("codex");
  const [wslMode, setWslMode] = useState(false);
  const [previews, setPreviews] = useState<McpPreviewResponse["previews"]>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [diffs, setDiffs] = useState<readonly McpInstanceDiff[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState("");
  const diffHostRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const syncErrorRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusCloseRef = useRef(false);

  const hasWsl = useMemo(() => instances.some(i => i.isWsl), [instances]);
  const serverId = server?.id ?? "";

  useEffect(() => {
    if (!open || !server) return;
    setTab("codex");
    setWslMode(false);
    setDiffs(server.instanceDiffs ?? []);
    setSyncing(false);
    setSyncError("");
    pendingFocusCloseRef.current = false;
  }, [open, server]);

  useEffect(() => {
    if (!pendingFocusCloseRef.current || syncing || diffs.length > 0) return;
    pendingFocusCloseRef.current = false;
    closeBtnRef.current?.focus();
  }, [syncing, diffs.length]);

  useEffect(() => {
    if (syncError) syncErrorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [syncError]);

  useEffect(() => {
    if (!open || !serverId) return;
    const ac = new AbortController();
    setLoading(true);
    setLoadError("");
    void fetchPreview(serverId, wslMode, ac.signal)
      .then(res => {
        if (!ac.signal.aborted) setPreviews(res?.previews ?? null);
      })
      .catch(err => {
        if (!ac.signal.aborted && !isAbortError(err)) setLoadError(err instanceof Error && err.message ? err.message : "无法生成原生映射预览");
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [fetchPreview, open, serverId, wslMode]);

  const snippet = previews ? (tab === "codex" ? previews.codexToml : tab === "claude" ? previews.claudeJson : previews.antigravityJson) || "" : "";

  // 按 6072e9be6 恢复（LP-0715）：旧位置 assets/harness/features/settings/mcp-modals.js:640-690
  const handleSync = async () => {
    if (!server || !onSync || syncing) return;
    const hadSyncFocus = typeof document !== "undefined" && Boolean(diffHostRef.current?.contains(document.activeElement));
    setSyncing(true);
    setSyncError("");
    try {
      const updated = await onSync(server);
      const nextDiffs = updated?.instanceDiffs ?? [];
      if (nextDiffs.length === 0 && (hadSyncFocus || (typeof document !== "undefined" && Boolean(diffHostRef.current?.contains(document.activeElement))))) {
        pendingFocusCloseRef.current = true;
      }
      setDiffs(nextDiffs);
    } catch (err) {
      const msg = err instanceof Error ? err.message.trim() : "";
      setSyncError(msg && msg !== "请求 /api/settings/mcp 失败" ? msg : "同步失败，请重新读取核对后重试");
    } finally {
      setSyncing(false);
    }
  };

  return (
    <ContainerDialog
      open={open}
      className="w-[min(640px,calc(100vw-32px))]"
      title={`原生配置映射 · ${serverId}`}
      description="以下片段由后端真实写入 Codec 生成，与勾选实例时实际落盘内容完全一致。"
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen) {
          if (syncing) details?.cancel?.();
          else onClose();
        }
      }}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button
            variant="secondary"
            size="md"
            leadingIcon={<Icon name="copy" size="1em" />}
            disabled={loading || Boolean(loadError) || !snippet}
            onClick={() => void onCopy(snippet)}
          >
            复制片段
          </Button>
          <Button ref={closeBtnRef} variant="primary" size="md" disabled={syncing} onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Segmented
            ariaLabel="选择目标后端格式"
            value={tab}
            onValueChange={setTab}
            options={[
              { value: "codex", label: "Codex · config.toml" },
              { value: "claude", label: "Claude · .claude.json" },
              { value: "antigravity", label: "Antigravity · mcp_config.json" },
            ]}
          />
          {hasWsl ? (
            <label className={cn("inline-flex cursor-pointer items-center gap-1.5 text-fg-secondary select-none", FS_SM)}>
              <Checkbox checked={wslMode} aria-label="按 WSL 环境预览投影结果" onCheckedChange={next => setWslMode(Boolean(next))} />
              <span>预览 WSL 投影</span>
            </label>
          ) : null}
        </div>
        <pre
          className={cn(
            "m-0 max-h-[340px] overflow-auto rounded-[var(--radius-control,8px)] border border-line bg-composer/60 p-3 font-mono leading-[1.5] text-fg select-text whitespace-pre-wrap break-all",
            FS_SM,
          )}
        >
          {loading ? "正在生成原生映射预览…" : loadError || snippet || "（无内容）"}
        </pre>
        {/* 按 6072e9be6 恢复（LP-0715）：差异块置于代码预览下方并附统一仓库覆盖说明，同步清空后焦点回收到关闭按钮 */}
        {diffs.length > 0 ? (
          <div ref={diffHostRef}>
            <McpInstanceDiffsCallout
              diffs={diffs}
              instances={instances}
              note="所有实例共用统一仓库配置；同步后将用上方原生映射覆盖上述已开启的在线实例。"
              action={
                canSync && onSync ? (
                  <Button variant="secondary" size="sm" loading={syncing} onClick={() => void handleSync()}>
                    同步到全部已开启实例
                  </Button>
                ) : null
              }
            />
          </div>
        ) : null}
        {syncError ? (
          <div ref={syncErrorRef} role="alert" className={ERR_TEXT}>
            {syncError}
          </div>
        ) : null}
      </div>
    </ContainerDialog>
  );
}
