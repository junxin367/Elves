import { useEffect, useMemo, useState } from "react";
import { type ComputeTarget, workerRuntime } from "../runtime/workerRuntime";
import { type TextIndex, indexText, lineAt } from "./documentModel";

// 普通短文本保持同步，窗口级大文本才启用线程；只处理服务端已返回的内容。
export function useTextIndex(text: string | undefined, target: ComputeTarget, visible: boolean) {
  const [loaded, setLoaded] = useState<{ text: string; index: TextIndex; target: ComputeTarget }>();
  const asyncIndex = text !== undefined && text.length >= 128 * 1024 && typeof Worker === "function";
  const index = useMemo(() => {
    if (text === undefined) return undefined;
    if (!asyncIndex) return indexText(text);
    return loaded?.text === text && loaded.target === target ? loaded.index : undefined;
  }, [text, asyncIndex, loaded, target]);
  useEffect(() => {
    if (!asyncIndex) {
      setLoaded(undefined);
      return;
    }
    if (index || !visible) return;
    const controller = new AbortController();
    void workerRuntime.run<TextIndex>("document", target, 0, { kind: "text", text }, controller.signal).then(
      result => {
        if (!controller.signal.aborted) setLoaded({ text, index: result, target });
      },
      error => {
        if (!controller.signal.aborted && error.name !== "AbortError") setLoaded({ text, index: indexText(text), target });
      },
    );
    return () => controller.abort();
  }, [asyncIndex, index, target, text, visible]);
  // 同一目标静默刷新时保留旧索引和对应原文，避免新索引未到就把虚拟列表高度清零。
  const retained =
    !index &&
    asyncIndex &&
    loaded?.target.authEpoch === target.authEpoch &&
    loaded.target.scopeKey === target.scopeKey &&
    loaded.target.targetId === target.targetId
      ? loaded
      : undefined;
  const displayedIndex = index ?? retained?.index;
  const displayedText = retained?.text ?? text;
  return {
    pending: asyncIndex && !index,
    length: displayedIndex?.offsets.length ?? 0,
    maxLineNumber: displayedIndex?.maxLineNumber ?? displayedIndex?.offsets.length ?? 0,
    get: (row: number) => (displayedIndex && displayedText !== undefined ? lineAt(displayedText, displayedIndex.offsets, row) : ""),
    lineNumber: (row: number) => displayedIndex?.lineNumbers?.[row] ?? row + 1,
    rowForLine: (targetLine: number): number => {
      const nums = displayedIndex?.lineNumbers;
      if (!nums || nums.length === 0) return Math.max(0, targetLine - 1);
      let lo = 0;
      let hi = nums.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((nums[mid] ?? 0) < targetLine) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    },
    widest: displayedIndex?.widest ?? 0,
  };
}
