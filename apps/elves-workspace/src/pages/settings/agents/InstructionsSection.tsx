import { ConfirmDialog, SkeletonBox, Textarea } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type InstructionLineEnding,
  type InstanceInstructionsResult,
  deleteInstructionDraft,
  getInstructionDraft,
  hasInstructionDraft,
  normalizeInstructionText,
  setInstructionDraft,
} from "../adapter/configAdapter";
import { isAbortError, toSettingsApiError } from "../adapter/httpClient";
import { type SettingsInstanceRecord, sortInstancesForSettings } from "../model/instanceSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import type { WorkspaceSettingsAdapters } from "../settingsAdapter";
import { InstanceSelectField } from "../shared/InstanceSelectField";
import { SettingsCard, SettingsPageFooter } from "../shared/SettingRow";

export interface InstructionsSectionProps {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  active?: boolean;
  preferredInstanceId?: string;
}

// 用户要求只选择会话实例，编辑其用户级全局指令；实例身份同时隔离各环境的未保存草稿。
// 用户要求正常读取后不显示“已读取”；检测、读取及撤销编辑恢复原文时显示基线默认说明文案（对齐 dialog.js:647）。
const DEFAULT_DESCRIPTION = "保存至所选实例的用户级全局指令文件，重新加载后生效。";

interface ActiveInstructionRecord {
  instanceId: string;
  fingerprint: string;
  path: string;
  content: string;
  lineEnding: InstructionLineEnding;
  revision: string;
  exists: boolean;
}

function buildInstanceFingerprint(inst: SettingsInstanceRecord | undefined): string {
  if (!inst) return "";
  return JSON.stringify([inst.backend, inst.environmentId ?? "", inst.distribution ?? "", inst.user ?? "", inst.home ?? "", inst.executable ?? ""]);
}

// 遵循 DESIGN.md 第 30/49 条与旧版 features.css:300-307：首读编辑区叠加 0 增高 4 行纯代码骨架覆层（36%/74%/88%/62%，首行 13px / 其余 12px，gap 10px，inset 1px，padding 14px 16px）。
function InstructionCodeSkeletonOverlay() {
  const widths = ["36%", "74%", "88%", "62%"];
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-px z-[2] flex flex-col gap-[10px] overflow-hidden rounded-[calc(var(--radius-control,8px)-1px)] bg-composer px-4 py-[14px]"
    >
      {widths.map((width, idx) => (
        <SkeletonBox key={idx} width={width} height={idx === 0 ? 13 : 12} />
      ))}
    </div>
  );
}

function useInstructionsLifecycleEffects(params: {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  scope: string;
  active: boolean;
  preferredInstanceId?: string;
  refs: {
    mountedRef: React.RefObject<boolean>;
    selectedIdRef: React.RefObject<string>;
    instancesRef: React.RefObject<SettingsInstanceRecord[]>;
    currentRef: React.RefObject<ActiveInstructionRecord | null>;
    editorValueRef: React.RefObject<string>;
    savingRef: React.RefObject<boolean>;
    readingRef: React.RefObject<boolean>;
    refreshPendingRef: React.RefObject<boolean>;
  };
  setters: {
    setEntering: (v: boolean) => void;
    setInstances: (list: SettingsInstanceRecord[]) => void;
    setSelectedId: (id: string) => void;
    setNeedsRead: (v: boolean) => void;
    setStatusMessage: (msg: string) => void;
  };
  isAvailable: (id: string, list?: readonly SettingsInstanceRecord[]) => boolean;
  readForInstance: (id: string, opts?: { discard?: boolean; force?: boolean; listOverride?: readonly SettingsInstanceRecord[] }) => Promise<void>;
}) {
  const { runtimeBridge, adapters, scope, active, preferredInstanceId, refs, setters, isAvailable, readForInstance } = params;

  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      setters.setEntering(true);
      try {
        if (!runtimeBridge.platform.isConnected()) {
          setters.setStatusMessage("连接远程服务后可读取原生指令文件。");
          return;
        }
        const envRes = await adapters.instance.readEnvironments(false);
        if (cancelled || !refs.mountedRef.current) return;
        const sorted = sortInstancesForSettings(envRes.instances);
        setters.setInstances(sorted);
        refs.instancesRef.current = sorted;

        const cur = refs.selectedIdRef.current;
        const curFingerprint = buildInstanceFingerprint(sorted.find(item => item.id === cur));
        // 用户要求按实际实例身份控制（含不同 WSL 用户的 Claude/Codex）；保留用户选中的实例，
        // 不把失败或迟到结果套用到另一个 WSL 用户；离线但持有加载记录或未保存草稿时保留原选中项禁选态以防草稿串台。
        const keepOld = Boolean(
          cur && (isAvailable(cur, sorted) || refs.currentRef.current?.instanceId === cur || hasInstructionDraft(scope, cur, curFingerprint)),
        );
        const validPref = preferredInstanceId && isAvailable(preferredInstanceId, sorted);
        const fallback = sorted.find(item => item.installed && !item.error)?.id ?? "";
        const nextId = (keepOld ? cur : "") || (validPref ? preferredInstanceId! : "") || fallback;
        setters.setSelectedId(nextId);
        refs.selectedIdRef.current = nextId;
        if (nextId) await readForInstance(nextId, { listOverride: sorted });
        else setters.setStatusMessage("请选择可用的会话实例。");
      } catch (error) {
        if (!cancelled && refs.mountedRef.current && !isAbortError(error)) {
          setters.setStatusMessage(toSettingsApiError(error, "读取实例目录失败。").message);
        }
      } finally {
        if (!cancelled && refs.mountedRef.current) setters.setEntering(false);
      }
    };
    void init();
    return () => {
      cancelled = true;
    };
  }, [adapters.instance, isAvailable, preferredInstanceId, readForInstance, refs, runtimeBridge.platform, scope, setters]);

  useEffect(() => {
    return runtimeBridge.sharedSettings.subscribe(change => {
      if (!refs.mountedRef.current || !active || !change.instance) return;
      const curId = refs.selectedIdRef.current;
      if (!curId || (change.instanceId && change.instanceId !== curId)) return;
      if (change.instructionsChanged === false) return;
      adapters.config.invalidateInstance(curId);
      if (refs.savingRef.current || refs.readingRef.current) {
        refs.refreshPendingRef.current = true;
        return;
      }
      const cur = refs.currentRef.current;
      if (cur && normalizeInstructionText(refs.editorValueRef.current) !== cur.content) {
        setters.setNeedsRead(true);
        setters.setStatusMessage("原生指令已在其他客户端更新，未保存的草稿已保留，请重新读取后合并。");
        return;
      }
      void readForInstance(curId);
    });
  }, [active, adapters.config, readForInstance, refs, runtimeBridge.sharedSettings, setters]);
}

function useInstructionsController(runtimeBridge: SettingsRuntimeBridge, adapters: WorkspaceSettingsAdapters, active: boolean, preferredInstanceId?: string) {
  const scope = runtimeBridge.platform.authorizationScope();
  const [instances, setInstances] = useState<SettingsInstanceRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string>(preferredInstanceId || "");
  const [current, setCurrent] = useState<ActiveInstructionRecord | null>(null);
  const [editorValue, setEditorValue] = useState<string>("");
  const [reading, setReading] = useState<boolean>(false);
  const [entering, setEntering] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [needsRead, setNeedsRead] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState<boolean>(false);

  const mountedRef = useRef(true);
  const selectedIdRef = useRef(selectedId);
  const instancesRef = useRef(instances);
  const currentRef = useRef(current);
  const editorValueRef = useRef(editorValue);
  const savingRef = useRef(saving);
  const readingRef = useRef(reading);
  const genRef = useRef(0);
  const refreshPendingRef = useRef(false);

  selectedIdRef.current = selectedId;
  instancesRef.current = instances;
  currentRef.current = current;
  editorValueRef.current = editorValue;
  savingRef.current = saving;
  readingRef.current = reading;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
    };
  }, []);

  const isAvailable = useCallback((id: string, list: readonly SettingsInstanceRecord[] = instancesRef.current) => {
    return list.some(item => item.id === id && item.installed && !item.error);
  }, []);

  const receiveResult = useCallback(
    (res: InstanceInstructionsResult, id: string, fingerprint: string, discard: boolean) => {
      const normalizedContent = normalizeInstructionText(res.content);
      let draft = discard ? null : getInstructionDraft(scope, id, fingerprint);
      if (draft && draft.content === normalizedContent) {
        deleteInstructionDraft(scope, id, fingerprint);
        draft = null;
      }
      const conflict = Boolean(draft && draft.revision !== res.revision);
      const nextText = draft ? draft.content : normalizedContent;
      setCurrent({
        instanceId: id,
        fingerprint,
        path: res.path,
        content: normalizedContent,
        lineEnding: res.lineEnding,
        revision: conflict && draft ? draft.revision : res.revision,
        exists: res.exists,
      });
      setEditorValue(nextText);
      setNeedsRead(conflict);
      if (conflict) setStatusMessage("有未保存的草稿，原文件也已变化。请复制草稿后重新读取并合并。");
      else if (nextText !== normalizedContent) setStatusMessage("未保存的草稿");
      else setStatusMessage(res.exists ? "" : "文件尚不存在，保存时创建。");
    },
    [scope],
  );

  const readForInstance = useCallback(
    async (id: string, options: { discard?: boolean; force?: boolean; listOverride?: readonly SettingsInstanceRecord[] } = {}) => {
      const { discard = false, force = false, listOverride } = options;
      if (!mountedRef.current || savingRef.current) return;
      const list = listOverride ?? instancesRef.current;
      const fingerprint = buildInstanceFingerprint(list.find(item => item.id === id));
      const version = ++genRef.current;

      const cached = adapters.config.peekInstructions(id);
      if (cached) receiveResult(cached.value, id, fingerprint, discard);
      else if (currentRef.current?.instanceId !== id || currentRef.current?.fingerprint !== fingerprint) {
        setCurrent(null);
        setEditorValue("");
      }
      if (!isAvailable(id, list)) {
        setNeedsRead(true);
        setReading(false);
        setStatusMessage("请选择可用的会话实例。");
        return;
      }
      if (!force && cached?.fresh) {
        setReading(false);
        return;
      }

      setNeedsRead(prev => prev || force || Boolean(cached?.blocked));
      if (!currentRef.current) setStatusMessage("");
      setReading(true);
      try {
        const res = await adapters.config.readInstructions(id, { force, background: Boolean(currentRef.current) });
        if (!mountedRef.current || genRef.current !== version || selectedIdRef.current !== id) return;
        receiveResult(res, id, fingerprint, discard);
      } catch (error) {
        if (!mountedRef.current || genRef.current !== version || isAbortError(error)) return;
        setNeedsRead(true);
        setStatusMessage(toSettingsApiError(error, "读取指令文件失败。").message);
      } finally {
        if (mountedRef.current && genRef.current === version) {
          setReading(false);
          if (refreshPendingRef.current) {
            refreshPendingRef.current = false;
            void readForInstance(id);
          }
        }
      }
    },
    [adapters.config, isAvailable, receiveResult],
  );

  const lifecycleRefs = useMemo(() => ({ mountedRef, selectedIdRef, instancesRef, currentRef, editorValueRef, savingRef, readingRef, refreshPendingRef }), []);
  const lifecycleSetters = useMemo(() => ({ setEntering, setInstances, setSelectedId, setNeedsRead, setStatusMessage }), []);
  useInstructionsLifecycleEffects({
    runtimeBridge,
    adapters,
    scope,
    active,
    preferredInstanceId,
    refs: lifecycleRefs,
    setters: lifecycleSetters,
    isAvailable,
    readForInstance,
  });

  const handleSave = async () => {
    const cur = currentRef.current;
    const id = selectedIdRef.current;
    if (!cur || cur.instanceId !== id || savingRef.current || needsRead || !isAvailable(id)) return;
    const normalizedText = normalizeInstructionText(editorValueRef.current);
    genRef.current += 1;
    setReading(false);
    setSaving(true);
    setStatusMessage("");
    try {
      const saved = await adapters.config.saveInstructions({
        instanceId: id,
        content: normalizedText,
        lineEnding: cur.lineEnding,
        expectedRevision: cur.revision,
      });
      if (!mountedRef.current) return;
      const latestDraft = getInstructionDraft(scope, id, cur.fingerprint);
      if (latestDraft && latestDraft.content === normalizedText && latestDraft.revision === cur.revision) deleteInstructionDraft(scope, id, cur.fingerprint);
      setCurrent({ ...cur, path: saved.path, content: normalizedText, lineEnding: saved.lineEnding, revision: saved.revision, exists: true });
      setNeedsRead(adapters.config.peekInstructions(id)?.blocked === true);
      setStatusMessage("已保存至原生指令文件。");
    } catch (error) {
      if (mountedRef.current) {
        setNeedsRead(true);
        setStatusMessage(`${toSettingsApiError(error, "保存指令文件失败。").message} 未自动重复保存，请重新读取核对。`);
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
        if (refreshPendingRef.current) {
          refreshPendingRef.current = false;
          void readForInstance(id);
        }
      }
    }
  };

  return {
    scope,
    instances,
    selectedId,
    setSelectedId,
    current,
    editorValue,
    setEditorValue,
    reading,
    entering,
    saving,
    needsRead,
    statusMessage,
    setStatusMessage,
    reloadConfirmOpen,
    setReloadConfirmOpen,
    isAvailable,
    readForInstance,
    handleSave,
  };
}

/**
 * 「设置 → 智能体 → 自定义指令」独立子页（显式保存 + 重新读取）：
 * - 通过 configAdapter 保持原文件 CRLF/LF 行尾无损保真与跨切页内存草稿持久化；
 * - 首读采用 0 增高代码骨架覆层，外部文件变更时锁定写入并保留未保存草稿。
 */
export function InstructionsSection({ runtimeBridge, adapters, active = true, preferredInstanceId }: InstructionsSectionProps) {
  const ctrl = useInstructionsController(runtimeBridge, adapters, active, preferredInstanceId);
  const connected = runtimeBridge.platform.isConnected();
  const readOnly = runtimeBridge.platform.readOnly();
  const available = useMemo(() => ctrl.isAvailable(ctrl.selectedId, ctrl.instances), [ctrl]);
  const cacheBlocked = ctrl.selectedId ? adapters.config.peekInstructions(ctrl.selectedId)?.blocked === true : false;
  const dirty = Boolean(ctrl.current && normalizeInstructionText(ctrl.editorValue) !== ctrl.current.content);
  const initialReading = Boolean((ctrl.reading || ctrl.entering) && !ctrl.current);

  const saveDisabled =
    ctrl.saving ||
    !ctrl.current ||
    ctrl.current.instanceId !== ctrl.selectedId ||
    !available ||
    ctrl.needsRead ||
    cacheBlocked ||
    !dirty ||
    readOnly ||
    !connected;

  const reloadDisabled = ctrl.saving || ctrl.reading || !available;

  const handleTextareaChange = (nextText: string) => {
    ctrl.setEditorValue(nextText);
    const cur = ctrl.current;
    if (!cur) return;
    const normalized = normalizeInstructionText(nextText);
    if (normalized !== cur.content) {
      setInstructionDraft(ctrl.scope, cur.instanceId, normalized, cur.revision, cur.fingerprint);
      ctrl.setStatusMessage(ctrl.needsRead ? "有未保存的草稿，原文件也已变化。请复制草稿后重新读取并合并。" : "未保存的草稿");
    } else {
      deleteInstructionDraft(ctrl.scope, cur.instanceId, cur.fingerprint);
      ctrl.setStatusMessage(cur.exists ? "" : "文件尚不存在，保存时创建。");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5" data-testid="settings-section-instructions">
      {/* 用户要求只选择实例并编辑用户级全局指令；对齐基线 .instruction-selectors（左侧上方标签+200px Select，右侧紧邻文件路径）与满高编辑区（hover 不变底色）。 */}
      <SettingsCard padded className="flex min-h-[310px] flex-1 flex-col gap-3">
        <InstanceSelectField
          id="instruction-instance"
          label="会话实例"
          layout="stacked-left"
          instances={ctrl.instances}
          value={ctrl.selectedId}
          filePath={ctrl.current?.path}
          allowUninstalled={false}
          allowUnavailable={false}
          ariaLabel="自定义指令的会话实例"
          disabled={ctrl.saving}
          onValueChange={nextId => {
            ctrl.setSelectedId(nextId);
            void ctrl.readForInstance(nextId);
          }}
        />

        {/* 用户明确要求（A27 / UIP-0264）：设置页表单控件按 v0.1.3 基线对齐（桌面与手机紧凑布局同步）；
            自定义指令等宽编辑区行高还原为 1.7（12px 下 20.4px）与 tab-size: 2，局部限定以免改动代理管理器共享 Textarea mono 外观。 */}
        <div className="relative flex min-h-[220px] flex-1">
          <Textarea
            id="instruction-content"
            mono
            spellCheck={false}
            aria-label="全局自定义指令内容"
            placeholder="输入所选实例的全局自定义指令…"
            disabled={ctrl.saving || !ctrl.current || readOnly}
            value={ctrl.editorValue}
            onChange={event => handleTextareaChange(event.target.value)}
            className="h-full min-h-[220px] flex-1 resize-none leading-[1.7] [tab-size:2] hover:enabled:bg-composer"
          />
          {initialReading ? <InstructionCodeSkeletonOverlay /> : null}
        </div>
      </SettingsCard>

      {/* 用户要求全部设置页操作栏统一置于卡片外部底部，与左侧状态提示同行展示；保存按钮统一文案为「保存」。 */}
      <SettingsPageFooter
        status={ctrl.statusMessage || DEFAULT_DESCRIPTION}
        statusTone={ctrl.needsRead ? "warning" : "muted"}
        onReload={() => {
          if (dirty) ctrl.setReloadConfirmOpen(true);
          else void ctrl.readForInstance(ctrl.selectedId, { discard: true, force: true });
        }}
        reloading={ctrl.reading && Boolean(ctrl.current)}
        reloadDisabled={reloadDisabled}
        onSave={() => void ctrl.handleSave()}
        saving={ctrl.saving}
        saveDisabled={saveDisabled}
      />

      <ConfirmDialog
        open={ctrl.reloadConfirmOpen}
        onOpenChange={ctrl.setReloadConfirmOpen}
        title="重新读取指令"
        description="当前未保存的草稿将被文件内容替换。"
        tone="warning"
        confirmLabel="重新读取"
        cancelLabel="取消"
        onConfirm={() => {
          ctrl.setReloadConfirmOpen(false);
          if (ctrl.current) {
            deleteInstructionDraft(ctrl.scope, ctrl.current.instanceId, ctrl.current.fingerprint);
          }
          void ctrl.readForInstance(ctrl.selectedId, { discard: true, force: true });
        }}
      />
    </div>
  );
}
