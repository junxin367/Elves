import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { buildFlattenedAutocompleteEntries, getAutocompleteOptionId } from "./ComposerAutocompleteMenu";
import { captureDropAttachmentsSync, foldPastedTextToAttachment } from "./composerAttachments";
import {
  type ActiveTriggerQuery,
  type EscapedMenuSuppressionEntry,
  type SlashAutocompleteItem,
  type WorkspaceFileCandidate,
  applyInlineTriggerReplacement,
  buildEscapedMenuSuppressionEntry,
  evaluateEscapedMenuSuppression,
  readAtQuery,
  readSlashQuery,
} from "./composerAutocompleteModel";
import { formatFileMentionToken } from "./composerFileMentions";
import type { ComposerAttachmentRef, ConversationBackend, FileMentionChip, SkillChip } from "./conversationCoreModel";
import { buildAttachmentsFromBrowserFiles, getDesktopLocalInputsBridge, pickDesktopLocalInputs, validatePastedImages } from "./localInputsBridge";

export interface UsePromptComposerHandlersOptions {
  readonly paneId?: string;
  readonly backend: ConversationBackend;
  readonly text: string;
  readonly onTextChange: (nextText: string) => void;
  readonly isDisabled: boolean;
  readonly canManageAttachments: boolean;
  readonly unifiedStagedInputs?: boolean;
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  readonly slashItems: readonly SlashAutocompleteItem[];
  readonly workspaceFiles: readonly WorkspaceFileCandidate[];
  readonly onSearchWorkspaceFiles?: (query: string) => void;
  readonly onExecuteSlashCommand?: (item: SlashAutocompleteItem) => void;
  readonly onSelectSkillItem?: (skill: SkillChip) => void;
  readonly onSelectFileMentionItem?: (mention: FileMentionChip) => void;
  readonly sendShortcut: "enter" | "ctrl_enter";
  readonly onSubmit: () => void;
  readonly onRecallLastQueuedMessage?: () => void;
  /** 编辑排队消息态且回退至取回基线时按 Ctrl+Z 归还原队列位置 */
  readonly editingQueued?: boolean;
  readonly onUndoQueuedEdit?: () => void;
  /** 是否无可见草稿内容（含芯片、引用、附件等），用于决定空框 ArrowUp 是否可撤回队尾 */
  readonly isComposerEmpty?: boolean;
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
}

/**
 * 剪贴板粘贴处理（对齐 composer-editor-bindings.js:285,305 与 session-send-controller.js:1789）：
 * - 用户要求图片、文件、目录可粘贴；独立客户端补读 CF_HDROP，网页只读取本次剪贴板授予的对象；
 * - 用户要求浏览器也能发送拖入/粘贴的文件；只检查服务能力，不再要求本机路径读取桥；
 * - 用户要求超长粘贴文本自动折叠为文件附件；仅未触发折叠（如被条件跳过）且会话与编辑模式均未变化时回退插入，
 *   期间若用户继续打字则按最新光标位置插入，避免过期选区覆写正文。
 */
function handleAttachmentClipboardPaste(
  event: ClipboardEvent<HTMLElement>,
  attachments: readonly ComposerAttachmentRef[],
  unifiedStagedInputs: boolean,
  onAddAttachments: (next: readonly ComposerAttachmentRef[], notice?: string) => void,
): void {
  const files = Array.from(event.clipboardData?.files ?? []);
  if (files.length > 0) {
    const existingImages = attachments.filter(a => a.kind === "image" || a.kind === "staged-image").length;
    const validation = validatePastedImages(files, existingImages);
    if (validation.acceptedIndices.length > 0) {
      event.preventDefault();
      const acceptedFiles = validation.acceptedIndices.map(i => files[i]).filter((f): f is File => Boolean(f));
      const built = buildAttachmentsFromBrowserFiles(acceptedFiles, { existingCount: attachments.length });
      onAddAttachments(built.attachments, [...validation.rejectedReasons, ...built.errors].join("；") || undefined);
    } else if (validation.rejectedReasons.length > 0) {
      event.preventDefault();
      onAddAttachments([], validation.rejectedReasons.join("；"));
    }
    return;
  }

  const plainText = event.clipboardData?.getData("text/plain") ?? "";
  if (!plainText) return;
  const folded = foldPastedTextToAttachment(plainText, {
    allowFileInputs: true,
    existingAttachments: attachments,
    unifiedStagedInputs,
  });
  if (folded.handled) {
    event.preventDefault();
    if (folded.attachment) {
      onAddAttachments([folded.attachment], folded.notice);
    } else if (folded.error) {
      onAddAttachments([], folded.error);
    }
  }
}

/**
 * 补全菜单键盘与抑制控制（对齐 session-menu-controller.js:163,215,1900 与 composer-editor-bindings.js:402）：
 * - 用户要求对齐 Codex App 的 Slash 抑制机制并防 Claude/Antigravity 原位插入 `/command ` 后复弹：
 *   按面板隔离维护复合抑制容器，同步核对 composer-rules.js 的 evaluateSlashSuppression / recordSlashSuppression；
 * - 用户要求（UI-006）：中文输入法组合字母时实时显示 `/` 与 `@` 查询，临时组合预览不能改写 Esc/已插入命令的抑制，
 *   确认键仍由 ProseMirror 的 IME 保护交给输入法；恢复焦点后 `/query` 与 `@query` 无需补空格就能显示。
 */
type KeyEventLike = Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "preventDefault"> & {
  readonly isComposing?: boolean;
  readonly nativeEvent?: { readonly isComposing?: boolean };
};

function handleAutocompleteMenuKey(
  event: KeyEventLike,
  params: {
    readonly activeTriggerQuery: ActiveTriggerQuery;
    readonly flatEntries: ReturnType<typeof buildFlattenedAutocompleteEntries>["flat"];
    readonly autocompleteIndex: number;
    readonly text: string;
    readonly backend: ConversationBackend;
    readonly setAutocompleteIndex: React.Dispatch<React.SetStateAction<number>>;
    readonly onSelectSlashItem: (item: SlashAutocompleteItem, query: ActiveTriggerQuery) => void;
    readonly onSelectFileMention: (file: WorkspaceFileCandidate, query: ActiveTriggerQuery) => void;
    readonly onEscapeTrigger: (entry: EscapedMenuSuppressionEntry | null, trigger: "/" | "@") => void;
  },
): boolean {
  const { activeTriggerQuery, flatEntries, autocompleteIndex } = params;
  if (event.key === "Escape") {
    event.preventDefault();
    params.onEscapeTrigger(buildEscapedMenuSuppressionEntry(activeTriggerQuery, params.text, params.backend), activeTriggerQuery.trigger);
    return true;
  }
  if (flatEntries.length === 0) return false;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    params.setAutocompleteIndex(prev => (prev + 1) % flatEntries.length);
    return true;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    params.setAutocompleteIndex(prev => (prev - 1 + flatEntries.length) % flatEntries.length);
    return true;
  }
  if (event.key === "Enter" || event.key === "Tab") {
    const chosen = flatEntries[autocompleteIndex];
    if (!chosen) return false;
    event.preventDefault();
    if (chosen.slashItem) params.onSelectSlashItem(chosen.slashItem, activeTriggerQuery);
    else if (chosen.fileItem) params.onSelectFileMention(chosen.fileItem, activeTriggerQuery);
    return true;
  }
  return false;
}

/**
 * 封装 PromptComposer 的交互控制器与状态协作约定：
 * - `/` 与 `@` 实时补全查询、↑/↓/Enter/Tab 键盘导航、Esc 防复弹抑制及 W-30 `aria-activedescendant` ID 计算；
 * - 桌面 `__ELVES_LOCAL_INPUTS__` 桥接（pickStaged → pickAny → pick(false)）、浏览器同步拖放捕获与 16 KiB 超长文本粘贴折叠；
 * - 同步遵循输入区全链路用户约定（对齐原 composer-editor-bindings.js:103,597 / warm.js:1 / drafts.js:82 / draft-restore.js:258,575 /
 *   session-composer.js:39 / prompt-optimization-state.js:1 / prompt-optimization.js:31,61,113,745,771 / scheduled-message.js:157,160,264,318,668 /
 *   session-send-controller.js:467,577,1030,1128,1193,1208,1517,1591,1611,1658,2254）：
 *   1) 滚动与预热：用户要求末尾输入仍保持光标可见，撤销/重做沿用已恢复的滚动位置不当作新输入跟随；开始输入时提前启动 Claude CLI（warm.js）以缩短首条消息 6–29 秒冷启动等待；
 *   2) 业务只读与断网隔离：用户要求手机端 Wi-Fi 切换和断线波动不能直接踢焦收起软键盘或将断线误显示为“当前会话仅支持只读查看”，发送/停止/审批仍由联机状态保护；用户要求未启用类型不可发起新输入；打开旧深链仍可查看历史，不会因此停止原生正在执行的任务；
 *   3) 单草稿槽与模型回执：用户要求新建会话使用全局单一草稿 `$new`（优先读 `$new` 并将旧 `$new:*` 同步占位迁移清理），切换项目或实例不清空正文与附件；拒绝原生模型切换后显示原模型，送达后交给原生设置状态展示，菜单新选择带独立版本防迟到回执覆盖；用户要求新建沿用有效的模型和深度；目录未就绪时不能把已记住的模型误判为失效；用户要求新建会话恢复三项记忆，已有可用模型目录（含超过 55 分钟但在 7 天回退期内快照）直接复用并后台静默刷新，发送不等待网络刷新；
 *   4) 发送计时与停止语义：用户要求按阶段统计不同实例发送耗时（仅采集结构化耗时与元数据不记录正文）；用户要求 AGY 停止只按真实回执提示：取消通知写入仅表示已请求，不能提前显示“已停止”，Claude 沿用既有强制结束及清理回执，AGY 的轮次结束等待原生事件；
 *   5) Fast 开关与提示词优化：用户要求选择不支持 Fast 的模型时隐藏按钮、切回支持模型恢复原偏好；用户要求编辑消息或队列草稿时也可选择 Fast；只锁实际保存、提交待确认及不可写状态，不以编辑标记禁用；用户要求 Fast 保持现有即时切换流程，不得套用模型/思考深度等待任务结束的规则，只展示会话开关状态；用户要求提示词优化仅开放 Codex 与 Claude 实例（默认 codex:local）；用户要求 Codex 优化沿用模型目录返回的思考深度并遵循实例 Ultra 开关防御，Claude 仍受 Claude 支持集合约束；提示词优化按 [ownerScope, draftKey, queuedEditId] 追踪，用户要求触发提示词优化后，切换会话、新建会话、切换侧边标签或导航页等操作不能中断优化，且优化结果必须可靠写回原会话草稿（含前景面板、后台草稿与排队编辑草稿），同时不得覆盖其他会话草稿；用户要求仅 PC 网页和 Windows 客户端打开设置弹窗，手机/Android 保持原行为；用户要求模型输入同时支持搜索与手填名称，不能在目录很少或为空时隐藏搜索框；用户要求跨整行开关行使用非交互 div，点击标题与说明文字不误触右侧开关；用户要求：首次未手动选择模型时直接打开设置弹窗让用户选择实例与模型，不改动当前输入草稿；
 *   6) 定时发送交互：用户要求触发器顶部的标题不触发日期时间组件（不通过 `<label>` 转发点击或聚焦），无障碍名称由 trigger 的 aria-label 提供；用户要求替换原生 datetime-local 为统一公共日期时间组件 ui/datetime.js（左侧无标题快捷栏 + 右侧日历 + 底部双自定义 Select 与确定同行）；用户要求空输入时光标在定时标签后，有内容时标签置顶且保留原编辑位置；用户要求撤回到统一编辑框：先读取并可靠备份完整数据，再原子撤回，不再打开内容编辑弹窗；用户要求与排队消息一致：更多图标展开“编辑 / 删除”，不再把删除作为单击入口。
 */
export function usePromptComposerHandlers({
  paneId,
  backend,
  text,
  onTextChange,
  isDisabled,
  canManageAttachments,
  unifiedStagedInputs = true,
  attachments,
  onAddAttachments,
  slashItems,
  workspaceFiles,
  onSearchWorkspaceFiles,
  onExecuteSlashCommand,
  onSelectSkillItem,
  onSelectFileMentionItem,
  sendShortcut,
  onSubmit,
  onRecallLastQueuedMessage,
  editingQueued = false,
  onUndoQueuedEdit,
  isComposerEmpty,
  fileInputRef,
}: UsePromptComposerHandlersOptions) {
  const reactUid = useId();
  const autocompleteMenuId = useMemo(() => `composer-autocomplete-${(paneId || reactUid).replace(/[^A-Za-z0-9_-]/g, "_")}`, [paneId, reactUid]);
  const [caretPos, setCaretPos] = useState(text.length);
  const [autocompleteIndex, setAutocompleteIndex] = useState(0);
  const [escapedSlash, setEscapedSlash] = useState<EscapedMenuSuppressionEntry | null>(null);
  const [escapedAt, setEscapedAt] = useState<EscapedMenuSuppressionEntry | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const isComposingRef = useRef(false);
  const queuedEditBaselineRef = useRef<string | null>(null);

  useEffect(() => {
    if (editingQueued) {
      if (queuedEditBaselineRef.current === null) {
        queuedEditBaselineRef.current = text;
      }
    } else {
      queuedEditBaselineRef.current = null;
    }
  }, [editingQueued, text]);

  const rawSlashQuery = useMemo(() => (slashItems.length > 0 ? readSlashQuery(text, caretPos, caretPos) : null), [caretPos, slashItems.length, text]);
  const rawAtQuery = useMemo(
    () => (workspaceFiles.length > 0 || onSearchWorkspaceFiles ? readAtQuery(text, caretPos, caretPos) : null),
    [caretPos, onSearchWorkspaceFiles, text, workspaceFiles.length],
  );

  const activeTriggerQuery = useMemo<ActiveTriggerQuery | null>(() => {
    if (isDisabled) return null;
    if (rawSlashQuery) {
      if (!evaluateEscapedMenuSuppression(escapedSlash, "/", rawSlashQuery, text, backend).blocked) return rawSlashQuery;
    }
    if (rawAtQuery) {
      if (!evaluateEscapedMenuSuppression(escapedAt, "@", rawAtQuery, text, backend).blocked) return rawAtQuery;
    }
    return null;
  }, [backend, escapedAt, escapedSlash, isDisabled, rawAtQuery, rawSlashQuery, text]);

  const autocompleteEntries = useMemo(
    () => buildFlattenedAutocompleteEntries(activeTriggerQuery, slashItems, workspaceFiles),
    [activeTriggerQuery, slashItems, workspaceFiles],
  );

  const activeAutocompleteOptionId = useMemo(() => {
    if (!activeTriggerQuery || autocompleteEntries.flat.length === 0) return null;
    const clampedIdx = Math.max(0, Math.min(autocompleteIndex, autocompleteEntries.flat.length - 1));
    const entry = autocompleteEntries.flat[clampedIdx];
    return entry ? getAutocompleteOptionId(autocompleteMenuId, entry.id) : null;
  }, [activeTriggerQuery, autocompleteEntries.flat, autocompleteIndex, autocompleteMenuId]);

  useEffect(() => {
    if (activeTriggerQuery?.trigger === "@") onSearchWorkspaceFiles?.(activeTriggerQuery.query);
  }, [activeTriggerQuery, onSearchWorkspaceFiles]);

  const handleSelectSlashItem = useCallback(
    (item: SlashAutocompleteItem, query: ActiveTriggerQuery) => {
      if (item.kind === "command") {
        const { nextText, nextCaret } = applyInlineTriggerReplacement(text, query, "");
        onTextChange(nextText);
        setCaretPos(nextCaret);
        onExecuteSlashCommand?.(item);
        return;
      }
      const { nextText, nextCaret } = applyInlineTriggerReplacement(text, query, `/${item.name} `);
      onTextChange(nextText);
      setCaretPos(nextCaret);
      if (item.path) {
        onSelectSkillItem?.({ name: item.name, path: item.path, displayName: item.displayName, backend: item.backend });
      }
    },
    [onExecuteSlashCommand, onSelectSkillItem, onTextChange, text],
  );

  const handleSelectFileMention = useCallback(
    (file: WorkspaceFileCandidate, query: ActiveTriggerQuery) => {
      // 直接复用 assets/harness/features/composer/file-mentions.js::formatFileMentionToken 单一真源
      const token = `${formatFileMentionToken(file.path, Boolean(file.isDir))} `;
      const { nextText, nextCaret } = applyInlineTriggerReplacement(text, query, token);
      onTextChange(nextText);
      setCaretPos(nextCaret);
      onSelectFileMentionItem?.({ path: file.path, isDir: file.isDir, projectId: file.projectId, projectName: file.projectName });
    },
    [onSelectFileMentionItem, onTextChange, text],
  );

  const handleTriggerAttach = useCallback(async () => {
    if (isDisabled || !canManageAttachments || !onAddAttachments) return;
    const bridge = getDesktopLocalInputsBridge();
    if (bridge) {
      const picked = await pickDesktopLocalInputs(bridge);
      if (picked.attachments.length > 0 || picked.notice) {
        onAddAttachments(picked.attachments, picked.notice);
      }
      return;
    }
    fileInputRef.current?.click();
  }, [canManageAttachments, fileInputRef, isDisabled, onAddAttachments]);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLElement>) => {
      if (isDisabled || !canManageAttachments || !onAddAttachments) return;
      handleAttachmentClipboardPaste(event, attachments, unifiedStagedInputs, onAddAttachments);
    },
    [attachments, canManageAttachments, isDisabled, onAddAttachments, unifiedStagedInputs],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      setDragOver(false);
      if (isDisabled || !canManageAttachments || !onAddAttachments) return;
      const captured = captureDropAttachmentsSync(event.dataTransfer);
      if (!captured.hasFiles || captured.files.length === 0) return;
      const built = buildAttachmentsFromBrowserFiles(captured.files, { existingCount: attachments.length });
      if (built.attachments.length > 0 || built.errors.length > 0) {
        onAddAttachments(built.attachments, built.errors.join("；") || undefined);
      }
    },
    [attachments.length, canManageAttachments, isDisabled, onAddAttachments],
  );

  const handleSelectionChanged = useCallback((info: { readonly caretOffset: number; readonly empty: boolean; readonly composing: boolean }) => {
    setCaretPos(info.caretOffset);
  }, []);

  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
  }, []);

  const handleUndoAtEmptyHistory = useCallback(() => {
    if (editingQueued && onUndoQueuedEdit) {
      onUndoQueuedEdit();
    }
  }, [editingQueued, onUndoQueuedEdit]);

  /**
   * 统一编辑器键盘拦截（C-09）：
   * ProseMirror `onKeydown` 与 `<textarea>` `onKeyDown` 共用同一套 `/`、`@` 导航、空框 `ArrowUp` 队列撤回与编辑队列 `Ctrl+Z` 归还规则。
   */
  const handleSharedKeyDown = useCallback(
    (event: KeyEventLike, source: "prosemirror" | "textarea"): boolean => {
      const composing = Boolean(isComposingRef.current || event.isComposing || event.nativeEvent?.isComposing);
      if (composing || isDisabled) return false;

      if (activeTriggerQuery) {
        const handled = handleAutocompleteMenuKey(event, {
          activeTriggerQuery,
          flatEntries: autocompleteEntries.flat,
          autocompleteIndex,
          text,
          backend,
          setAutocompleteIndex,
          onSelectSlashItem: handleSelectSlashItem,
          onSelectFileMention: handleSelectFileMention,
          onEscapeTrigger: (entry, trigger) => {
            if (trigger === "/") setEscapedSlash(entry);
            else setEscapedAt(entry);
          },
        });
        if (handled) return true;
      }

      // 用户要求参考 Codex App：空输入框且无弹出菜单打开时，按上方向键快捷取回最后一条可编辑的排队消息；
      // 同步约定：输入历史已回到取回基线时，再按 Ctrl+Z 自动将当前排队编辑放回原队列位置。
      const composerEmptyNow = isComposerEmpty !== undefined ? isComposerEmpty : !text;
      if (event.key === "ArrowUp" && composerEmptyNow && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && onRecallLastQueuedMessage) {
        event.preventDefault();
        onRecallLastQueuedMessage();
        return true;
      }

      if (
        source === "textarea" &&
        editingQueued &&
        onUndoQueuedEdit &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "z" &&
        queuedEditBaselineRef.current !== null &&
        text === queuedEditBaselineRef.current
      ) {
        event.preventDefault();
        onUndoQueuedEdit();
        return true;
      }

      // 用户要求（2026-12-08）：发送按钮处于禁用态时按 state.blockedBy 与 state.quoteConflictReason 分工处理快捷键：
      // 1) 引用冲突（quotes-conflict，或 goal 态同时存在 quoteConflictReason）直接弹出提示并阻断，绝不穿透提交；
      // 2) 纯锁定态（SILENT_KEY_BLOCKED_STATES，及非队列编辑下的 empty）静默阻断；
      // 3) 其余前置校验提示态（goal / project-required / images-loading / fast-saving / permissions-saving / pending-receipt / compaction-* / images-unsupported / files-unsupported / claude-running 及队列编辑下的 empty）放行执行提交前置校验弹 notice(...) 且不穿透后端。
      //
      // 草稿/锚点与发送切会话隔离约束（对齐 draft-restore.js:258,575 / drafts.js:41 / session-send-controller.js:1903,2283,2392）：
      // - 用户要求新建会话采用全局单一草稿 `$new`（对齐 Codex App）：优先读取新键 `$new`；若本地尚未迁移，则将首条非空旧 `$new:*` 记录同步占位到内存 `$new`，再异步落盘并清理全部历史旧 `$new:*` 孤儿键，避免异步 await 期间被并发恢复或用户输入竞态覆盖；
      // - 用户要求拒绝原生模型切换后显示原模型；送达后交给原生设置状态展示，不保留已提交的本地覆盖值；菜单后来做出的新选择有独立版本，迟到回执不能清掉新草稿的模型或等级，复用 composer-rules 单一权威判定函数并传递 allowModelReset: false 避免重复清理；
      // - 用户要求（2026-12-10）：排队消息取回为普通草稿时记录原队列位置锚点（后续消息 ID 列表），仅在草稿保持可见内容且普通发送重新进入队列时按锚点插回原队列位置，不影响空闲直发、目标模式、定时发送或新建会话，清空草稿后自动清除；
      // - 用户要求（AGY-003）：点击停止后的最后一条消息必须仍可编辑，停止收尾解除 stopping 门禁后须立即触发消息重渲染避免停留在无编辑按钮的旧 DOM；
      // - 用户要求（2026-12-08）：A 会话在发送中时，切换到其他已有会话或新建会话不得显示“发送中”或无法使用；切会话/重绑时立即清除旧会话遗留在主面板上的局部发送、停止与压缩提交展示态，切回原会话时由按归属隔离的 receipt-context 活动表自动恢复状态与防重保护。
      if (source === "textarea" && event.key === "Enter") {
        const shouldSend =
          sendShortcut === "enter" ? !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey : (event.ctrlKey || event.metaKey) && !event.altKey;
        if (shouldSend) {
          event.preventDefault();
          onSubmit();
          return true;
        }
      }
      return false;
    },
    [
      activeTriggerQuery,
      autocompleteEntries.flat,
      autocompleteIndex,
      backend,
      editingQueued,
      handleSelectFileMention,
      handleSelectSlashItem,
      isComposerEmpty,
      isDisabled,
      onRecallLastQueuedMessage,
      onSubmit,
      onUndoQueuedEdit,
      sendShortcut,
      text,
    ],
  );

  const handleProseMirrorKeyDown = useCallback((event: KeyboardEvent) => handleSharedKeyDown(event, "prosemirror"), [handleSharedKeyDown]);

  const handleTextareaKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      handleSharedKeyDown(event, "textarea");
    },
    [handleSharedKeyDown],
  );

  return {
    caretPos,
    setCaretPos,
    autocompleteMenuId,
    activeAutocompleteOptionId,
    autocompleteIndex,
    setAutocompleteIndex,
    activeTriggerQuery,
    dragOver,
    setDragOver,
    handleSelectSlashItem,
    handleSelectFileMention,
    handleTriggerAttach,
    handlePaste,
    handleDrop,
    handleTextareaKeyDown,
    handleProseMirrorKeyDown,
    handleSelectionChanged,
    handleCompositionStart,
    handleCompositionEnd,
    handleUndoAtEmptyHistory,
  };
}
