// 跨实例统一 Skills 管理弹窗集合：新增/编辑表单、从实例导入、SKILL.md 与目录详情查看。
// 复用 McpModals 的通用表单字段与目标实例原语，遵循 DESIGN.md 禁点遮罩关闭与未保存关闭二次确认规则。

import { Badge, Button, Checkbox, ConfirmDialog, ContainerDialog, Icon, Input, StateBlock, Textarea, cn } from "@elves/ui";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { formatByteSize } from "../../../../../../assets/harness/format.js";
import type { ExtensionMatrixInstanceWithRevision, ImportExtensionItem, SkillDetailResponse } from "../adapter/extensionAdapter";
import { isAbortError } from "../adapter/httpClient";
import {
  type ExtensionMatrixEntry,
  SKILL_BODY_MAX_BYTES,
  type SkillDraftInput,
  formatInstanceDisplayLabel,
  measureSkillUtf8Bytes,
  validateSkillDraft,
} from "../model/extensionMatrixModel";
import { MatrixBrandIcon } from "./ExtensionMatrixShell";
import { InstanceSourceChips, ModalFieldSlot, TargetInstancesField, initialEnabledInstanceSet, serializeDraftSignature } from "./McpModals";

const FS_SM = "text-[length:var(--control-font-size-sm,12px)]";
const FS_XS = "text-[length:var(--menu-description-font-size,11px)]";
const ERR_TEXT = "text-[length:var(--menu-description-font-size,11px)] leading-[1.4] text-danger-text";

/* ---------- 1. Skill 新增 / 编辑弹窗 ---------- */

export interface SkillEditModalProps {
  open: boolean;
  mode: "create" | "edit";
  skill?: ExtensionMatrixEntry | null;
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  existingIds: ReadonlySet<string>;
  fetchDetail: (id: string, signal?: AbortSignal) => Promise<SkillDetailResponse>;
  onSave: (input: { mode: "create" | "edit"; draft: SkillDraftInput }) => Promise<void>;
  onClose: () => void;
}

const EMPTY_SKILL_ERRORS = { id: "", name: "", description: "", body: "", form: "" };

interface SkillEditBodyProps {
  isEdit: boolean;
  id: string;
  name: string;
  description: string;
  body: string;
  bodyBytes: number;
  enabledInstances: ReadonlySet<string>;
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  loadingDetail: boolean;
  detailError: string;
  extraFiles: { count: number; totalBytes: number } | null;
  errors: typeof EMPTY_SKILL_ERRORS;
  saving: boolean;
  inputsDisabled: boolean;
  formBodyRef: RefObject<HTMLDivElement | null>;
  formErrorRef: RefObject<HTMLDivElement | null>;
  idInputRef: RefObject<HTMLInputElement | null>;
  nameInputRef: RefObject<HTMLInputElement | null>;
  onChangeId: (v: string) => void;
  onChangeName: (v: string) => void;
  onChangeDescription: (v: string) => void;
  onChangeBody: (v: string) => void;
  onToggleInstance: (instId: string, checked: boolean) => void;
}

function SkillEditFormBody({
  isEdit,
  id,
  name,
  description,
  body,
  bodyBytes,
  enabledInstances,
  instances,
  loadingDetail,
  detailError,
  extraFiles,
  errors,
  saving,
  inputsDisabled,
  formBodyRef,
  formErrorRef,
  idInputRef,
  nameInputRef,
  onChangeId,
  onChangeName,
  onChangeDescription,
  onChangeBody,
  onToggleInstance,
}: SkillEditBodyProps) {
  return (
    <div ref={formBodyRef} className="flex flex-col gap-3">
      {/* 按 v0.1.3 基线还原（UIP-0269 手机连带）：.skill-modal-meta-grid 在 <=760px 窄屏折为单列，对齐 style.css:4825,4833。 */}
      <div className="grid grid-cols-2 gap-3 max-[760px]:grid-cols-1">
        <ModalFieldSlot label="目录标识（ID）" required hint={isEdit ? "编辑时不可修改" : "同步后的子目录名"} error={errors.id} reserveError>
          <Input
            ref={idInputRef}
            className="font-mono"
            spellCheck={false}
            autoComplete="off"
            disabled={isEdit || inputsDisabled}
            invalid={Boolean(errors.id)}
            placeholder="如 my-review-skill（目录名）"
            aria-label="Skill 目录标识"
            value={id}
            onChange={e => onChangeId(e.target.value)}
          />
        </ModalFieldSlot>
        <ModalFieldSlot label="显示名称" hint="可选，写入 frontmatter name" error={errors.name} reserveError>
          <Input
            ref={nameInputRef}
            autoComplete="off"
            disabled={inputsDisabled}
            invalid={Boolean(errors.name)}
            placeholder="留空则默认使用目录标识"
            aria-label="Skill 显示名称"
            value={name}
            onChange={e => onChangeName(e.target.value)}
          />
        </ModalFieldSlot>
      </div>
      <ModalFieldSlot label="简要说明" hint="在 `/` 菜单与列表中展示" error={errors.description} reserveError>
        <Input
          autoComplete="off"
          disabled={inputsDisabled}
          invalid={Boolean(errors.description)}
          placeholder="简短说明触发场景与职责（写入 YAML frontmatter description）"
          aria-label="Skill 说明"
          value={description}
          onChange={e => onChangeDescription(e.target.value)}
        />
      </ModalFieldSlot>
      {extraFiles ? (
        <div
          className={cn(
            "flex items-start gap-2 rounded-[var(--radius-control,8px)] border border-line bg-control-hover/50 px-3 py-2 leading-[1.45] text-fg-secondary",
            FS_XS,
          )}
        >
          <span className="inline-flex h-[18px] shrink-0 items-center text-info">
            <Icon name="info" size={15} />
          </span>
          <span>
            此 Skill 源目录还包含 {extraFiles.count} 个附带文件（共 {formatByteSize(extraFiles.totalBytes)}），编辑 SKILL.md
            时会自动保留，全部已启用实例即时共享。
          </span>
        </div>
      ) : null}
      {/* 按 6072e9be6 恢复（LP-0723）：旧位置 assets/harness/features/settings/skills-modals.js:201-206 */}
      <ModalFieldSlot
        label="SKILL.md 正文"
        required
        hint={`支持 Markdown，保存时自动维护 YAML frontmatter（${formatByteSize(bodyBytes)} / ${formatByteSize(SKILL_BODY_MAX_BYTES)}）`}
        error={errors.body}
      >
        <Textarea
          mono
          rows={10}
          spellCheck={false}
          disabled={inputsDisabled}
          invalid={Boolean(errors.body)}
          placeholder={loadingDetail ? "正在读取 SKILL.md 正文…" : detailError || "# 技能说明\n\n填写执行步骤、约束与示例…"}
          aria-label="SKILL.md 正文内容"
          value={body}
          onChange={e => onChangeBody(e.target.value)}
          className="min-h-[200px]"
        />
      </ModalFieldSlot>
      {/* 用户要求（2026-12-09）：即使实例直读 ~/.agents/skills/（Codex / Antigravity），新建时也可自由取消勾选，未勾选时后端自动写入对应的 config.toml / skills.json 禁用项。（LP-0723 按 6072e9be6 恢复） */}
      {!isEdit && instances.length > 0 ? (
        <TargetInstancesField
          label="创建后为以下实例启用"
          instances={instances}
          selectedIds={enabledInstances}
          disabled={saving}
          ariaLabelForInstance={inst => `创建后为 ${formatInstanceDisplayLabel(inst)} 启用`}
          onToggle={onToggleInstance}
        />
      ) : null}
      {/* 用户要求：去除 MCP 与 Skill 弹窗底部多余的空错误占位元素（正文校验槽与表单提交错误槽），仅在出错时按需挂载显示，清除后立即移除。 */}
      {errors.form ? (
        <div ref={formErrorRef} role="alert" className={ERR_TEXT}>
          {errors.form}
        </div>
      ) : null}
    </div>
  );
}

export function SkillEditModal({ open, mode, skill = null, instances, existingIds, fetchDetail, onSave, onClose }: SkillEditModalProps) {
  const isEdit = mode === "edit" && Boolean(skill);
  const formBodyRef = useRef<HTMLDivElement | null>(null);
  const formErrorRef = useRef<HTMLDivElement | null>(null);
  const idInputRef = useRef<HTMLInputElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const pendingEditFocusRef = useRef(false);
  const [validationFailSeq, setValidationFailSeq] = useState(0);
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [enabledInstances, setEnabledInstances] = useState<Set<string>>(new Set());
  const [initialSig, setInitialSig] = useState("");
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [extraFiles, setExtraFiles] = useState<{ count: number; totalBytes: number } | null>(null);
  const [errors, setErrors] = useState(EMPTY_SKILL_ERRORS);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  useEffect(() => {
    if (!open) return;
    pendingEditFocusRef.current = false;
    const initId = isEdit ? String(skill?.id || "") : "";
    const initName = isEdit ? String(skill?.name || "") : "";
    const initDesc = isEdit ? String(skill?.description || "") : "";
    const initEnabled = isEdit ? new Set<string>() : initialEnabledInstanceSet(instances);
    setId(initId);
    setName(initName);
    setDescription(initDesc);
    setBody("");
    setEnabledInstances(initEnabled);
    setErrors(EMPTY_SKILL_ERRORS);
    setSaving(false);
    setConfirmDiscard(false);
    setExtraFiles(null);
    setDetailError("");
    setInitialSig(serializeDraftSignature({ id: initId, name: initName, description: initDesc, body: "", enabledInstances: initEnabled }));
    if (!isEdit || !initId) {
      setLoadingDetail(false);
      return;
    }
    const ac = new AbortController();
    setLoadingDetail(true);
    void fetchDetail(initId, ac.signal)
      .then(res => {
        if (ac.signal.aborted) return;
        const loadedName = String(res?.name ?? initName);
        const loadedDesc = String(res?.description ?? initDesc);
        const loadedBody = String(res?.body ?? "");
        setName(loadedName);
        setDescription(loadedDesc);
        setBody(loadedBody);
        setInitialSig(serializeDraftSignature({ id: initId, name: loadedName, description: loadedDesc, body: loadedBody, enabledInstances: initEnabled }));
        const extraCount = Math.max(0, (Number(res?.fileCount) || 1) - 1);
        setExtraFiles(extraCount > 0 ? { count: extraCount, totalBytes: Number(res?.totalBytes) || 0 } : null);
        pendingEditFocusRef.current = true;
      })
      .catch(err => {
        if (ac.signal.aborted || isAbortError(err)) return;
        const msg = err instanceof Error && err.message ? err.message : "无法读取该 Skill 的 SKILL.md 内容";
        setDetailError(msg);
        setErrors(p => ({ ...p, form: msg }));
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoadingDetail(false);
      });
    return () => ac.abort();
  }, [fetchDetail, instances, isEdit, open, skill]);

  const currentSig = useMemo(() => serializeDraftSignature({ id, name, description, body, enabledInstances }), [body, description, enabledInstances, id, name]);
  const dirty = open && !loadingDetail && !detailError && initialSig !== "" && currentSig !== initialSig;
  const bodyBytes = useMemo(() => measureSkillUtf8Bytes(body), [body]);
  const inputsDisabled = saving || (isEdit && (loadingDetail || Boolean(detailError)));

  useEffect(() => {
    if (!open || !isEdit || loadingDetail || detailError || !pendingEditFocusRef.current) return;
    pendingEditFocusRef.current = false;
    const input = nameInputRef.current;
    if (!input || input.disabled) return;
    const dialog = input.closest('[role="dialog"]');
    if (document.activeElement === document.body || dialog?.contains(document.activeElement)) {
      input.focus();
    }
  }, [detailError, isEdit, loadingDetail, open]);

  const requestClose = () => {
    if (saving) return;
    if (dirty) setConfirmDiscard(true);
    else onClose();
  };

  // 按 6072e9be6 恢复（LP-0689）：旧位置 assets/harness/features/settings/extension-modals-common.js:213-244；
  // 校验失败时自动聚焦首个 [aria-invalid="true"] 输入框或将错误节点滚入视口；提交/详情加载报错滚入视口。
  useEffect(() => {
    if (!open || validationFailSeq === 0) return;
    const bodyEl = formBodyRef.current;
    if (!bodyEl) return;
    const firstInvalid = bodyEl.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (firstInvalid) {
      firstInvalid.focus();
      firstInvalid.scrollIntoView?.({ block: "nearest" });
    } else {
      bodyEl.querySelector<HTMLElement>('[role="alert"]')?.scrollIntoView?.({ block: "nearest" });
    }
    if (errors.body) {
      const bodySlot = bodyEl.querySelector<HTMLElement>('textarea[aria-label="SKILL.md 正文内容"]')?.parentElement;
      bodySlot?.querySelector<HTMLElement>('[role="alert"]')?.scrollIntoView?.({ block: "nearest" });
    }
  }, [errors.body, open, validationFailSeq]);

  useEffect(() => {
    if (open && errors.form) formErrorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [errors.form, open]);

  const handleSubmit = async () => {
    if (saving || loadingDetail || detailError) return;
    const draft: SkillDraftInput = {
      id: id.trim(),
      name: name.trim() || id.trim(),
      description: description.trim(),
      body,
      enabledInstances: isEdit ? undefined : [...enabledInstances],
    };
    const check = validateSkillDraft({ ...draft, id }, { mode: isEdit ? "update" : "create", existingIds });
    if (!check.valid) {
      setErrors({ ...check.errors, form: "" });
      setValidationFailSeq(seq => seq + 1);
      return;
    }
    setSaving(true);
    setErrors(EMPTY_SKILL_ERRORS);
    try {
      await onSave({ mode: isEdit ? "edit" : "create", draft });
      onClose();
    } catch (err) {
      // 按 6072e9be6 恢复（LP-0689）：与 McpModals 一致剥离默认请求包装文案，空错误时回落「保存失败，请核对后重试」。
      const msg = err instanceof Error ? err.message.trim() : "";
      setErrors(p => ({ ...p, form: msg && msg !== "请求 /api/settings/skills 失败" ? msg : "保存失败，请核对后重试" }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {/*
       * 用户要求（A27 / UIP-0269）：设置页弹窗表单控件交互须按 v0.1.3 基线对齐（桌面与手机/窄屏共用）。
       * 新建态打开即自动聚焦首个「目录标识（ID）」输入框（显示 1px 内描边与输入光标），
       * 编辑态在详情读取期间先聚焦「取消」按钮并在详情就绪后自动聚焦「显示名称」输入框（对齐 skills-modals.js:340-342,377-379）。
       */}
      <ContainerDialog
        open={open}
        closeOnBackdropClick={false}
        initialFocus={isEdit ? cancelButtonRef : idInputRef}
        className="w-[min(640px,calc(100vw-32px))]"
        title={isEdit ? `编辑 Skill · ${skill?.name || skill?.id || ""}` : "添加 Skill"}
        description={
          isEdit
            ? "保存后将直接更新 ~/.agents/skills/ 唯一源目录中的 SKILL.md（保留原有附带文件），全部已启用实例实时生效。"
            : "在 ~/.agents/skills/ 创建唯一源目录，并按所选会话实例自动启用或写入禁用配置。"
        }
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
            <Button ref={cancelButtonRef} variant="secondary" size="md" disabled={saving} onClick={requestClose}>
              取消
            </Button>
            <Button variant="primary" size="md" loading={saving} disabled={loadingDetail || Boolean(detailError)} onClick={() => void handleSubmit()}>
              {isEdit ? "保存" : "添加 Skill"}
            </Button>
          </>
        }
      >
        <SkillEditFormBody
          isEdit={isEdit}
          id={id}
          name={name}
          description={description}
          body={body}
          bodyBytes={bodyBytes}
          enabledInstances={enabledInstances}
          instances={instances}
          loadingDetail={loadingDetail}
          detailError={detailError}
          extraFiles={extraFiles}
          errors={errors}
          saving={saving}
          inputsDisabled={inputsDisabled}
          formBodyRef={formBodyRef}
          formErrorRef={formErrorRef}
          idInputRef={idInputRef}
          nameInputRef={nameInputRef}
          onChangeId={v => {
            setId(v);
            if (errors.id || errors.form) setErrors(p => ({ ...p, id: "", form: "" }));
          }}
          onChangeName={v => {
            setName(v);
            if (errors.name || errors.form) setErrors(p => ({ ...p, name: "", form: "" }));
          }}
          onChangeDescription={v => {
            setDescription(v);
            if (errors.description || errors.form) setErrors(p => ({ ...p, description: "", form: "" }));
          }}
          onChangeBody={v => {
            setBody(v);
            if (errors.body || errors.form) setErrors(p => ({ ...p, body: "", form: "" }));
          }}
          onToggleInstance={(instId, checked) =>
            setEnabledInstances(prev => {
              const next = new Set(prev);
              if (checked) next.add(instId);
              else next.delete(instId);
              return next;
            })
          }
        />
      </ContainerDialog>
      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        tone="warning"
        title="放弃未保存的修改？"
        description="当前 Skill 编辑内容尚未保存，关闭后修改将丢失。"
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

/* ---------- 2. Skill 从实例导入弹窗 ---------- */

interface DiscoveredSkillItem {
  id: string;
  name: string;
  description: string;
  fileCount: number;
  sourceInstanceId: string;
  sources: string[];
  conflict: boolean;
  conflictNote?: string;
}

function normalizeDiscoveredSkills(rawList: readonly unknown[]): DiscoveredSkillItem[] {
  const out: DiscoveredSkillItem[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;
    const sources = Array.isArray(rec.sources) ? rec.sources.filter((s): s is string => typeof s === "string" && Boolean(s)) : [];
    out.push({
      id,
      name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id,
      description: typeof rec.description === "string" ? rec.description : "",
      fileCount: typeof rec.fileCount === "number" ? rec.fileCount : 1,
      sourceInstanceId: typeof rec.sourceInstanceId === "string" && rec.sourceInstanceId ? rec.sourceInstanceId : (sources[0] ?? ""),
      sources,
      conflict: Boolean(rec.conflict),
      conflictNote: typeof rec.conflictNote === "string" ? rec.conflictNote : undefined,
    });
  }
  return out;
}

export interface SkillImportModalProps {
  open: boolean;
  discovered: readonly unknown[];
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  onImport: (items: ImportExtensionItem[]) => Promise<void>;
  onClose: () => void;
}

export function SkillImportModal({ open, discovered, instances, onImport, onClose }: SkillImportModalProps) {
  const items = useMemo(() => normalizeDiscoveredSkills(discovered), [discovered]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const importErrorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open && error) importErrorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [error, open]);

  useEffect(() => {
    if (!open) return;
    // 冲突副本默认不勾选，避免用户误覆盖 ~/.agents/skills/ 现有源目录。
    setSelectedIds(new Set(items.filter(i => !i.conflict).map(i => i.id)));
    setImporting(false);
    setError("");
  }, [items, open]);

  const handleConfirm = async () => {
    if (importing || !selectedIds.size) return;
    setImporting(true);
    setError("");
    try {
      await onImport(items.filter(i => selectedIds.has(i.id)).map(i => ({ id: i.id, sourceInstanceId: i.sourceInstanceId })));
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "导入失败，请重试");
    } finally {
      setImporting(false);
    }
  };

  return (
    <ContainerDialog
      open={open}
      closeOnBackdropClick={false}
      className="w-[min(640px,calc(100vw-32px))]"
      title="从实例导入 Skill"
      description="扫描全部在线实例中尚未纳入 ~/.agents/skills/（或与源目录存在差异）的独立副本；导入后会汇入 ~/.agents/skills/ 并自动收敛原实例中的独立副本（直读清理副本或切换为软链接）。"
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen) {
          if (importing) details?.cancel?.();
          else onClose();
        }
      }}
      footer={
        <>
          {/* 按 6072e9be6 恢复（LP-0690）：旧位置 assets/harness/features/settings/extension-modals-common.js:300-348 */}
          <Button variant="secondary" size="md" disabled={importing} onClick={onClose}>
            关闭
          </Button>
          <Button variant="primary" size="md" loading={importing} disabled={items.length === 0 || selectedIds.size === 0} onClick={() => void handleConfirm()}>
            {importing ? "正在导入" : selectedIds.size > 0 ? `导入所选（${selectedIds.size}）` : "导入所选"}
          </Button>
        </>
      }
    >
      {items.length === 0 ? (
        <StateBlock
          kind="empty"
          density="compact"
          title="暂无待导入 Skill"
          description="所有在线实例中的 Skill 均已统一至 ~/.agents/skills/ 并完成共享收敛，暂无待导入项。"
        />
      ) : (
        <div className="flex flex-col gap-2">
          {items.map(item => (
            <label
              key={item.id}
              className={cn(
                "flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-control,8px)] border p-3 transition-colors hover:bg-hover/50",
                item.conflict
                  ? "border-[color-mix(in_srgb,var(--warning)_48%,var(--line))] bg-[color-mix(in_srgb,var(--warning)_6%,transparent)]"
                  : "border-line bg-composer/35",
                importing && "pointer-events-none opacity-75",
              )}
            >
              <div className="pt-0.5">
                <Checkbox
                  checked={selectedIds.has(item.id)}
                  disabled={importing}
                  aria-label={`选择导入 ${item.name || item.id}`}
                  onCheckedChange={next =>
                    setSelectedIds(prev => {
                      const copy = new Set(prev);
                      if (next) copy.add(item.id);
                      else copy.delete(item.id);
                      return copy;
                    })
                  }
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-[length:var(--control-font-size-md,13px)] text-fg">{item.name}</span>
                  {item.name !== item.id ? (
                    <Badge variant="neutral" size="sm" className="font-mono" title={item.id}>
                      {item.id}
                    </Badge>
                  ) : null}
                  {item.fileCount > 1 ? (
                    <Badge variant="neutral" size="sm">
                      {item.fileCount} 文件
                    </Badge>
                  ) : null}
                  {item.conflict ? (
                    <Badge variant="warning" size="sm">
                      覆盖源目录并收敛
                    </Badge>
                  ) : null}
                </div>
                {item.description ? <div className={cn("mt-1 text-fg-secondary", FS_XS)}>{item.description}</div> : null}
                {item.conflictNote ? <div className={cn("mt-1 text-warning-text", FS_XS)}>{item.conflictNote}</div> : null}
                <InstanceSourceChips sourceIds={item.sources} instances={instances} />
              </div>
            </label>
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

/* ---------- 3. Skill 完整详情弹窗（源路径 / 每实例同步态 / 附带文件 / SKILL.md 预览） ---------- */

interface SkillTargetPathItem {
  instanceId: string;
  backend: string;
  label?: string;
  state: string;
  path?: string;
  configPath?: string;
}

const TARGET_STATE_META: Record<string, { label: string; variant: "success" | "warning" | "neutral" }> = {
  direct: { label: "直读启用", variant: "success" },
  linked: { label: "已软链", variant: "success" },
  copy: { label: "历史副本", variant: "warning" },
  disabled: { label: "已禁用", variant: "neutral" },
  unlinked: { label: "未链接", variant: "neutral" },
  offline: { label: "离线", variant: "warning" },
};

function normalizeTargetPaths(raw: readonly unknown[] | undefined): SkillTargetPathItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map(item => ({
      instanceId: String(item.instanceId || ""),
      backend: String(item.backend || "codex"),
      label: typeof item.label === "string" ? item.label : undefined,
      state: typeof item.state === "string" ? item.state : "",
      path: typeof item.path === "string" ? item.path : undefined,
      configPath: typeof item.configPath === "string" ? item.configPath : undefined,
    }))
    .filter(item => Boolean(item.instanceId));
}

export interface SkillDetailModalProps {
  open: boolean;
  skill: ExtensionMatrixEntry | null;
  fetchDetail: (id: string, signal?: AbortSignal) => Promise<SkillDetailResponse>;
  onCopy: (text: string) => Promise<void> | void;
  onClose: () => void;
}

export function SkillDetailModal({ open, skill, fetchDetail, onCopy, onClose }: SkillDetailModalProps) {
  const [detail, setDetail] = useState<SkillDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const skillId = skill?.id ?? "";

  useEffect(() => {
    if (!open || !skillId) return;
    const ac = new AbortController();
    setLoading(true);
    setLoadError("");
    setDetail(null);
    void fetchDetail(skillId, ac.signal)
      .then(res => {
        if (!ac.signal.aborted) setDetail(res);
      })
      .catch(err => {
        if (!ac.signal.aborted && !isAbortError(err)) setLoadError(err instanceof Error && err.message ? err.message : "无法读取 Skill 详情");
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [fetchDetail, open, skillId]);

  const targetPaths = useMemo(() => normalizeTargetPaths(detail?.targetPaths), [detail?.targetPaths]);
  const skillMd = detail?.skillMd || "";

  return (
    <ContainerDialog
      open={open}
      className="w-[min(640px,calc(100vw-32px))]"
      title={`Skill 详情 · ${skill?.name || skill?.id || ""}`}
      description="唯一实体数据保存在 ~/.agents/skills/，各实例通过原生直读或软链接共享同一份目录。"
      onOpenChange={nextOpen => {
        if (!nextOpen) onClose();
      }}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button
            variant="secondary"
            size="md"
            leadingIcon={<Icon name="copy" size="1em" />}
            disabled={loading || Boolean(loadError) || !skillMd}
            onClick={() => void onCopy(skillMd)}
          >
            复制 SKILL.md
          </Button>
          <Button variant="primary" size="md" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        {!loading && !loadError && detail?.canonicalPath ? (
          <div className="flex flex-col gap-1.5">
            <div className={cn("font-medium text-fg", FS_SM)}>唯一源目录（~/.agents/skills）</div>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control,8px)] border border-line bg-composer/40 px-3 py-2">
              <span className={cn("inline-flex items-center gap-1.5 font-medium text-fg-secondary", FS_XS)}>
                <span>{detail.isExternalLink ? "源路径（外部链接）" : "源路径"}</span>
                {detail.isExternalLink ? (
                  <Badge variant="info" size="sm">
                    外部链接
                  </Badge>
                ) : null}
              </span>
              <code className={cn("break-all font-mono text-fg select-text", FS_XS)}>{detail.canonicalPath}</code>
            </div>
          </div>
        ) : null}

        {!loading && !loadError && targetPaths.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div className={cn("font-medium text-fg", FS_SM)}>各实例同步与启停状态</div>
            <div className="flex flex-col gap-1.5">
              {targetPaths.map(item => {
                const stateMeta = TARGET_STATE_META[item.state];
                return (
                  <div
                    key={item.instanceId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control,8px)] border border-line bg-composer/35 px-3 py-2"
                  >
                    <span className={cn("inline-flex items-center gap-1.5 text-fg", FS_XS)}>
                      <MatrixBrandIcon backend={item.backend} instanceId={item.instanceId} size={14} />
                      <span className="font-medium">{item.label || item.instanceId}</span>
                      {stateMeta ? (
                        <Badge variant={stateMeta.variant} size="sm">
                          {stateMeta.label}
                        </Badge>
                      ) : null}
                    </span>
                    <code
                      title={item.configPath ? `启停配置文件：${item.configPath}` : undefined}
                      className={cn("break-all font-mono text-muted select-text", FS_XS)}
                    >
                      {item.path || "—"}
                    </code>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {!loading && !loadError && detail?.files?.length ? (
          <div className="flex flex-col gap-1.5">
            <div className={cn("font-medium text-fg", FS_SM)}>
              目录包含文件（{detail.files.length} 个，共 {formatByteSize(detail.totalBytes || 0)}）
            </div>
            <div className="flex flex-wrap gap-1.5">
              {detail.files.map(file => (
                <span key={file.path} className={cn("inline-flex items-center gap-1.5 rounded-[6px] border border-line bg-control-hover/55 px-2 py-1", FS_XS)}>
                  <code className="font-mono text-fg">{file.path}</code>
                  <span className="text-muted tabular-nums">{formatByteSize(file.bytes || 0)}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        <pre
          className={cn(
            "m-0 max-h-[320px] overflow-auto rounded-[var(--radius-control,8px)] border border-line bg-composer/60 p-3 font-mono leading-[1.5] text-fg select-text whitespace-pre-wrap break-all",
            FS_SM,
          )}
        >
          {loading ? "正在读取 SKILL.md 与目录文件清单…" : loadError || skillMd || "（无内容）"}
        </pre>
      </div>
    </ContainerDialog>
  );
}
