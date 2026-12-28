import { type ClipboardHtml, type ClipboardWritePayload, mintClipboardHtml, writeClipboard } from "@elves/ui/lib/clipboard";

export type WorkspaceCopyNotify = (message: string, isError?: boolean) => void;

export interface WorkspaceCopyCommandOptions {
  readonly silentSuccess?: boolean;
  readonly silentError?: boolean;
}

export interface CreateWorkspaceCopyCommandsOptions {
  readonly notify: WorkspaceCopyNotify;
  readonly copyErrorText?: string;
  readonly copySuccessText?: string;
  readonly emptyMessageText?: string;
}

export interface WorkspaceCopyCommands {
  readonly write: (payload: ClipboardWritePayload, options?: WorkspaceCopyCommandOptions) => Promise<boolean>;
  // 用户要求（UI-038）：第 2 参固定为配置对象而非字符串，从 TypeScript 签名结构上阻断将 copyPlainText 误传给双参 onCopyCode(code, language)。
  readonly copyPlainText: (text: string, options?: WorkspaceCopyCommandOptions) => Promise<boolean>;
  readonly copyCode: (code: string, _language?: string) => Promise<boolean>;
  readonly copyMessage: (text: string, _item?: unknown, richHtml?: ClipboardHtml | null) => Promise<boolean>;
  readonly copySelection: (text: string, richHtml?: ClipboardHtml | null) => Promise<boolean>;
}

const DEFAULT_COPY_ERROR_TEXT = "无法复制，请手动选择内容。";
const DEFAULT_COPY_SUCCESS_TEXT = "已复制";
const DEFAULT_EMPTY_MESSAGE_TEXT = "这条消息没有可复制的文字";

/**
 * 工作区统一剪贴板复制命令契约（UI-038）：
 * - 全表面（主会话、侧边会话、子智能体、阅读器、独立预览窗、侧栏与远程访问页）共用同一套写入与通知语义；
 * - 统一以 `{ silent: true }` 调用 `@elves/ui/lib/clipboard` 的 `writeClipboard`，避免底层默认 Toast 与工作区 `notify` 叠加双弹窗。
 */
export function createWorkspaceCopyCommands(options: CreateWorkspaceCopyCommandsOptions): WorkspaceCopyCommands {
  const {
    notify,
    copyErrorText = DEFAULT_COPY_ERROR_TEXT,
    copySuccessText = DEFAULT_COPY_SUCCESS_TEXT,
    emptyMessageText = DEFAULT_EMPTY_MESSAGE_TEXT,
  } = options;

  const write = async (payload: ClipboardWritePayload, commandOptions?: WorkspaceCopyCommandOptions): Promise<boolean> => {
    if (payload.kind === "plain" && !payload.text) return false;
    if (payload.kind === "elves-rich") {
      const validHtml = mintClipboardHtml(payload.html);
      if (!validHtml && !payload.plain) return false;
    }
    const ok = await writeClipboard(payload, { silent: true }).catch(() => false);
    if (ok) {
      if (!commandOptions?.silentSuccess) notify(copySuccessText, false);
    } else if (!commandOptions?.silentError) {
      notify(copyErrorText, true);
    }
    return ok;
  };

  const copyPlainText = (text: string, commandOptions?: WorkspaceCopyCommandOptions): Promise<boolean> => {
    if (!text) return Promise.resolve(false);
    return write({ kind: "plain", text }, commandOptions);
  };

  // 用户要求（UI-038）：代码块复制严禁写入任何 text/html（显式忽略 _language 参数），避免粘贴进编辑框或富文本软件时退化为语言名字符串。
  const copyCode = (code: string, _language?: string): Promise<boolean> => {
    if (!code) return Promise.resolve(false);
    return write({ kind: "plain", text: code });
  };

  const copyMessage = (text: string, _item?: unknown, richHtml?: ClipboardHtml | null): Promise<boolean> => {
    if (!text || !text.trim()) {
      notify(emptyMessageText, false);
      return Promise.resolve(false);
    }
    const validHtml = richHtml ? mintClipboardHtml(richHtml) : null;
    if (validHtml) {
      return write({ kind: "elves-rich", plain: text, html: validHtml });
    }
    return write({ kind: "plain", text });
  };

  const copySelection = (text: string, richHtml?: ClipboardHtml | null): Promise<boolean> => {
    const validHtml = richHtml ? mintClipboardHtml(richHtml) : null;
    if (validHtml) {
      return write({ kind: "elves-rich", plain: text, html: validHtml });
    }
    if (!text) return Promise.resolve(false);
    return write({ kind: "plain", text });
  };

  return {
    write,
    copyPlainText,
    copyCode,
    copyMessage,
    copySelection,
  };
}
