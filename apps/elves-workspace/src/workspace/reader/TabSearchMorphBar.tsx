import { Icon, cn } from "@elves/ui";
import { type KeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import type { TabSearchTick } from "./tabSearchEngine";
import { type TabSearchEntry, type TabSearchToggleOption, sanitizeInitialSearchSelection } from "./tabSearchStore";

/*
 * 方案 D1（无框融合 · Linear / Notion 风）原位替换搜索栏与滚动槽命中刻度条：
 * - 用户要求（2026-12-23）：
 *   1. 采用方案 D（原位替换第 2 层控制栏，正文 0px 遮挡、0px 高度跳动、220ms/165ms 非对称交叉过渡）；
 *   2. 视觉采用 D1 无框融合：彻底去除输入框外框，无缝铺满控制槽位，聚焦/零结果/正则错误通过底部 1.5px 语义细线提示，
 *      开启自定义背景图时自然承接半透阅读纸（--reader-bar-bg）；
 *   3. HTML 预览直接配合真实预览渲染效果检索与高亮，严禁出现“受限 / 切源码”警告状态或沙盒提示条。
 */

export interface TabSearchScopeAction {
  readonly label: string;
  readonly title: string;
  readonly active?: boolean;
  readonly onClick: () => void;
}

function isMacSearchPlatform(): boolean {
  if (typeof document !== "undefined" && document.documentElement?.dataset?.platform === "macos") {
    return true;
  }
  return (
    typeof navigator !== "undefined" &&
    /Mac/i.test((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || "")
  );
}

/**
 * 识别标签页查找匹配选项快捷键（Windows/Linux `Alt+C/W/R`，macOS `⌥C/W/R` 或 `⌘⌥C/W/R`）：
 * macOS 下按 `Option+C/W/R` 时 `event.key` 为 Dead-key 字符（`ç`/`∑`/`®`），必须优先读取物理键码 `event.code`，
 * 并在输入框 `onKeyDown` 中同步 `preventDefault()` 防止把特殊字符误输入查找框。
 */
export function matchTabSearchOptionHotkey(
  event: Pick<globalThis.KeyboardEvent, "key" | "code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">,
  allowMetaOnMac = isMacSearchPlatform(),
): TabSearchToggleOption | null {
  if (!event.altKey || event.ctrlKey || event.shiftKey) return null;
  if (event.metaKey && !allowMetaOnMac) return null;
  const code = typeof event.code === "string" ? event.code : "";
  const keyLower = typeof event.key === "string" ? event.key.toLowerCase() : "";
  if (code === "KeyC" || keyLower === "c") return "caseSensitive";
  if (code === "KeyW" || keyLower === "w") return "wholeWord";
  if (code === "KeyR" || keyLower === "r") return "regex";
  return null;
}

export interface TabSearchD1LayerProps {
  readonly entry: TabSearchEntry;
  readonly total: number;
  readonly error: string | null;
  readonly placeholder?: string;
  readonly scopeAction?: TabSearchScopeAction | null;
  readonly onQueryChange: (query: string) => void;
  readonly onToggleOption: (option: TabSearchToggleOption) => void;
  readonly onStep: (delta: 1 | -1) => void;
  readonly onClose: () => void;
}

export function TabSearchD1Layer({
  entry,
  total,
  error,
  placeholder = "搜索当前内容…",
  scopeAction = null,
  onQueryChange,
  onToggleOption,
  onStep,
  onClose,
}: TabSearchD1LayerProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const lastFocusSeqRef = useRef(0);
  const [inputValue, setInputValue] = useState(entry.query);

  useEffect(() => {
    if (!composingRef.current) {
      setInputValue(entry.query);
    }
  }, [entry.query]);

  useEffect(() => {
    if (!entry.open) return;
    if (entry.focusSeq !== lastFocusSeqRef.current) {
      lastFocusSeqRef.current = entry.focusSeq;
      const el = inputRef.current;
      if (el) {
        el.focus({ preventScroll: true });
        try {
          el.select();
        } catch {}
      }
    }
  }, [entry.focusSeq, entry.open]);

  const isError = Boolean(error);
  const hasQuery = entry.query.length > 0;
  const isZero = !isError && hasQuery && total === 0;
  const displayIndex = total <= 0 ? 0 : Math.min(total - 1, Math.max(0, entry.activeIndex)) + 1;
  const countText = isError ? error : !hasQuery ? "—" : total === 0 ? "0 / 0" : `${displayIndex} / ${total}`;

  const isMac = isMacSearchPlatform();

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || composingRef.current) return;
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      onStep(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const matchedOption = matchTabSearchOptionHotkey(event.nativeEvent, isMac);
    if (matchedOption) {
      event.preventDefault();
      event.stopPropagation();
      onToggleOption(matchedOption);
    }
  };

  return (
    <div
      role="search"
      aria-label="标签页内查找"
      aria-hidden={!entry.open ? "true" : undefined}
      inert={!entry.open}
      data-tab-search-open={entry.open ? "true" : "false"}
      data-tab-search-variant="d1"
      className={cn("elves-tab-search-d1", entry.open && "is-open", isError && "is-error", isZero && "is-zero")}
    >
      <span aria-hidden="true" className="elves-tab-search-lead-icon">
        <Icon name="search" size={13} />
      </span>

      <input
        ref={inputRef}
        type="text"
        data-tab-search-input="true"
        aria-label="查找内容"
        aria-invalid={isError ? "true" : undefined}
        tabIndex={entry.open ? 0 : -1}
        value={inputValue}
        placeholder={placeholder}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={event => {
          composingRef.current = false;
          const next = event.currentTarget.value;
          setInputValue(next);
          onQueryChange(next);
        }}
        onChange={event => {
          const next = event.currentTarget.value;
          setInputValue(next);
          if (composingRef.current) return;
          onQueryChange(next);
        }}
        onKeyDown={handleInputKeyDown}
        className="elves-tab-search-input"
      />

      {scopeAction ? (
        <button
          type="button"
          tabIndex={entry.open ? 0 : -1}
          title={scopeAction.title}
          aria-pressed={scopeAction.active}
          onClick={scopeAction.onClick}
          className={cn("elves-tab-search-scope-btn elves-focus-ring", scopeAction.active && "is-active")}
        >
          {scopeAction.label}
        </button>
      ) : null}

      <div className="elves-tab-search-opts" role="group" aria-label="匹配选项">
        <button
          type="button"
          tabIndex={entry.open ? 0 : -1}
          data-find-opt="caseSensitive"
          aria-label="区分大小写"
          aria-pressed={entry.caseSensitive}
          title={isMac ? "区分大小写 (⌥C)" : "区分大小写 (Alt+C)"}
          onClick={() => onToggleOption("caseSensitive")}
          className="elves-tab-search-opt elves-focus-ring"
        >
          Aa
        </button>
        <button
          type="button"
          tabIndex={entry.open ? 0 : -1}
          data-find-opt="wholeWord"
          aria-label="全字匹配"
          aria-pressed={entry.wholeWord}
          title={isMac ? "全字匹配 (⌥W)" : "全字匹配 (Alt+W)"}
          onClick={() => onToggleOption("wholeWord")}
          className="elves-tab-search-opt elves-focus-ring"
        >
          W
        </button>
        <button
          type="button"
          tabIndex={entry.open ? 0 : -1}
          data-find-opt="regex"
          aria-label="正则表达式"
          aria-pressed={entry.regex}
          title={isMac ? "正则表达式 (⌥R)" : "正则表达式 (Alt+R)"}
          onClick={() => onToggleOption("regex")}
          className="elves-tab-search-opt elves-focus-ring"
        >
          .*
        </button>
      </div>

      <span
        role="status"
        aria-live="polite"
        data-tab-search-count="true"
        className={cn("elves-tab-search-count", (isError || isZero) && "is-zero", !hasQuery && !isError && "is-empty")}
      >
        {countText}
      </span>

      <span aria-hidden="true" className="elves-tab-search-vsep" />

      <div className="elves-tab-search-navs">
        <button
          type="button"
          tabIndex={entry.open ? 0 : -1}
          data-find-nav="prev"
          disabled={total <= 0}
          aria-label="上一处匹配"
          title="上一处 (Shift+Enter / Shift+F3)"
          onClick={() => onStep(-1)}
          className="elves-tab-search-nav-btn elves-focus-ring"
        >
          <Icon name="chevronUp" size={13} />
        </button>
        <button
          type="button"
          tabIndex={entry.open ? 0 : -1}
          data-find-nav="next"
          disabled={total <= 0}
          aria-label="下一处匹配"
          title="下一处 (Enter / F3)"
          onClick={() => onStep(1)}
          className="elves-tab-search-nav-btn elves-focus-ring"
        >
          <Icon name="chevronDown" size={13} />
        </button>
        <button
          type="button"
          tabIndex={entry.open ? 0 : -1}
          data-find-close="true"
          aria-label="关闭查找"
          title="关闭查找 (Esc)"
          onClick={onClose}
          className="elves-tab-search-nav-btn elves-focus-ring"
        >
          <Icon name="close" size={13} />
        </button>
      </div>
    </div>
  );
}

export function MatchTickRail({
  visible,
  ticks,
  activeIndex,
}: {
  readonly visible: boolean;
  readonly ticks: ReadonlyArray<TabSearchTick>;
  readonly activeIndex: number;
}) {
  const show = visible && ticks.length > 0;
  return (
    <div aria-hidden="true" data-tab-search-tick-rail={show ? "visible" : "hidden"} className={cn("elves-match-tick-rail", show && "is-visible")}>
      {show
        ? ticks.map(tick => (
            <span
              key={tick.index}
              style={{ top: `${Math.min(97.5, Math.max(1.5, tick.pct * 100)).toFixed(1)}%` }}
              className={cn("elves-match-tick", tick.index === activeIndex && "is-active")}
            />
          ))
        : null}
    </div>
  );
}

/**
 * 绑定当前标签页容器内的独立搜索快捷键（仅焦点位于该标签容器内时响应，与主会话及其他标签页严格隔离）。
 */
export function useReaderTabSearchHotkeys(params: {
  readonly hostRef: RefObject<HTMLElement | null>;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly enabled: boolean;
  readonly open: boolean;
  readonly onOpen: (selectedText?: string) => void;
  readonly onStep: (delta: 1 | -1) => void;
  readonly onToggleOption: (option: TabSearchToggleOption) => void;
  readonly onClose: () => void;
}): void {
  const latestRef = useRef(params);
  latestRef.current = params;

  useEffect(() => {
    const host = params.hostRef.current;
    if (!host || !params.enabled) return;

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const cur = latestRef.current;
      if (!cur.enabled || event.isComposing || event.defaultPrevented) return;
      const mod = event.ctrlKey || event.metaKey;
      const keyLower = typeof event.key === "string" ? event.key.toLowerCase() : "";

      if (mod && !event.altKey && !event.shiftKey && keyLower === "f") {
        event.preventDefault();
        event.stopPropagation();
        let selection = "";
        if (typeof window !== "undefined" && typeof window.getSelection === "function") {
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) {
            const anchor = sel.anchorNode;
            const rootNode = anchor?.getRootNode?.();
            const inHostShadow = Boolean(rootNode && typeof ShadowRoot !== "undefined" && rootNode instanceof ShadowRoot && host.contains(rootNode.host));
            if (!anchor || host.contains(anchor) || inHostShadow) {
              selection = sanitizeInitialSearchSelection(String(sel));
            }
          }
        }
        cur.onOpen(selection);
        return;
      }

      if (!cur.open) return;

      if (event.key === "F3" || (mod && !event.altKey && keyLower === "g")) {
        event.preventDefault();
        event.stopPropagation();
        cur.onStep(event.shiftKey ? -1 : 1);
        return;
      }

      const matchedOption = matchTabSearchOptionHotkey(event);
      if (matchedOption) {
        event.preventDefault();
        event.stopPropagation();
        cur.onToggleOption(matchedOption);
        return;
      }

      if (event.key === "Escape" && !mod && !event.altKey && !event.shiftKey) {
        if (typeof document !== "undefined" && document.querySelector("dialog[open], [data-elves-menu-open='true']")) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        cur.onClose();
        const focusTarget = cur.returnFocusRef?.current ?? cur.hostRef.current;
        focusTarget?.focus?.({ preventScroll: true });
      }
    };

    host.addEventListener("keydown", onKeyDown);
    return () => host.removeEventListener("keydown", onKeyDown);
  }, [params.enabled, params.hostRef]);
}
