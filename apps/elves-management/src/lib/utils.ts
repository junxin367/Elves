import { copyText } from "@elves/ui/lib/clipboard";
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export async function copyToClipboard(text: string): Promise<void> {
  if (!text) return;
  // 管理功能迁入网页后也需兼容 HTTP 公网入口，统一委托 @elves/ui/lib/clipboard（支持安全上下文与 execCommand 降级）。
  const ok = await copyText(text, { silent: true });
  if (!ok) throw new Error("复制失败，请手动选择文本复制。");
}
