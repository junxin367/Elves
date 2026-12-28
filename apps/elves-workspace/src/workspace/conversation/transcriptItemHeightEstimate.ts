import type { TranscriptItem } from "./conversationModel";

const FALLBACK_ITEM_HEIGHT_PX = 160;
const ASSISTANT_BASE_HEIGHT_PX = 128;
const ASSISTANT_PX_PER_CHAR = 0.85;
const ASSISTANT_MAX_HEIGHT_PX = 1200;
const USER_BASE_HEIGHT_PX = 96;
const USER_CHARS_PER_LINE = 48;
const USER_LINE_HEIGHT_PX = 24;
const USER_MAX_HEIGHT_PX = 640;

/**
 * 用户要求（冷打开首帧优化）：
 * 主会话正文偏大取向的 O(1) 行高估算器，消除未传 `estimateSize` 回退固定 120px 时多挂 2～3 倍屏外 Markdown 行的问题：
 * - 严格 O(1)，只读取角色、文本长度与数组长度，不扫描正文字符串或运行正则；
 * - 估算偏向真实渲染高度略上方（按实测：收起活动组 57px→64px、用户短气泡 109–132px→120–144px、普通助手回复 351px→~390px、长回复设 1200px 安全上限），
 *   兼顾少挂屏外行与防止单行虚高导致首屏顶部留白；
 * - 若条目自带显式正数 `estimatedHeight` 则优先尊重。
 */
export function estimateMainTranscriptItemHeight(_index: number, item: TranscriptItem): number {
  if (typeof item.estimatedHeight === "number" && Number.isFinite(item.estimatedHeight) && item.estimatedHeight > 0) {
    return item.estimatedHeight;
  }

  const textLen = typeof item.text === "string" ? item.text.length : 0;

  switch (item.role) {
    case "activity": {
      if (item.activityRunning === true) {
        const stepCount = item.activitySteps?.length ?? 0;
        return Math.min(480, 96 + stepCount * 32);
      }
      return 64;
    }
    case "compaction":
    case "system":
      return 56;
    case "user": {
      const textLines = Math.max(1, Math.ceil(textLen / USER_CHARS_PER_LINE));
      const quoteExtra = item.quotes?.length ? 64 : 0;
      const attachExtra = item.attachments?.length || item.media?.length ? 96 : 0;
      return Math.min(USER_MAX_HEIGHT_PX, USER_BASE_HEIGHT_PX + textLines * USER_LINE_HEIGHT_PX + quoteExtra + attachExtra);
    }
    case "assistant": {
      const mediaExtra = item.media?.length || item.remoteImages?.length || item.remoteVideos?.length ? 180 : 0;
      const editedExtra = item.editedFiles?.length ? 120 : 0;
      const base = Math.round(ASSISTANT_BASE_HEIGHT_PX + textLen * ASSISTANT_PX_PER_CHAR);
      return Math.min(ASSISTANT_MAX_HEIGHT_PX, base + mediaExtra + editedExtra);
    }
    case "edited_files":
      return Math.min(420, 88 + (item.editedFiles?.length ?? 1) * 32);
    case "turn_plan":
      return Math.min(420, 88 + (item.turnPlan?.length ?? 1) * 28);
    case "error":
      return Math.min(360, 128 + Math.ceil(textLen / 64) * 22);
    case "tool":
    case "subagent":
      return Math.min(320, 96 + Math.ceil(textLen / 64) * 22);
    default:
      return FALLBACK_ITEM_HEIGHT_PX;
  }
}
