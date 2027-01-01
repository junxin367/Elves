// 真实无头 Chromium 长期回归测试（UI-021 / T1）：
// 验证主会话正文排版（正常文档流 + 上下占位块）与滚动锚定执行器在推栏、卡片切换、图片加载、流式增长、前插与宽度跳变下的核心不变式：
// 1. 相邻已挂载行间距（下一行.top - 上一行.bottom）绝对值始终 <= 0.5px（既不重叠也不出现空隙）；
// 2. 阅读锚点漂移 < 2px；跟随模式离底距离 <= 1px；
// 3. 每个动画场景在 prefers-reduced-motion: no-preference + 4x CPU 节流下至少采集 5 帧，S1(rAF) 与 S2(最后创建的 ResizeObserver) 双采样。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { buildVirtualWorkspaceFixtureRoutes } from "./fixtures/logic-parity-test-helpers.mjs";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { DEFAULT_HARNESS_MIME_TYPES, serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets", "harness");
const WORKSPACE_ROOT = path.join(REPO_ROOT, "apps", "elves-workspace");
const UI_SRC_ROOT = path.join(REPO_ROOT, "packages", "elves-ui", "src");

// 1x1 透明 PNG，配合 HTML/CSS 固定内在宽高 320x180 使用
const ONE_BY_ONE_PNG_BUF = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=", "base64");

const VIRTUAL_ENTRY_ID = "\0virtual:transcript-layout-invariants-entry.tsx";
const VIRTUAL_ENTRY_CODE = `
import "@/styles/workspace-app.css";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@elves/ui";
import { ConversationPane } from "@/workspace/conversation/ConversationPane";
import { createConversationPaneIdentity } from "@/workspace/conversation/conversationModel";
import { createPanelMotionAnchorOrchestrator } from "@/engines/panel/panelMotionAnchorOrchestrator";

const BASE_TS = Date.UTC(2026, 11, 18, 10, 0, 0);

function buildWideTableMarkdown(sectionIndex: number): string {
  return [
    \`### 第 \${sectionIndex} 轮架构排查与多列宽表汇总\`,
    "",
    "当右侧标签面板展开并进入主列收窄阶段（主列宽低于 998px）时，这段长文本与下方的五列宽表格会重新换行并显著增高。在旧实现中，已挂载消息通过绝对定位与 translateY 排布，导致本条消息当帧变高后直接压住紧邻的已编辑文件卡片或下一条消息，形成肉眼可见的错位与闪烁。",
    "",
    "| 模块路径与职责 | 变更触发条件说明 | 当前观测指标与误差口径 | 锚定与滚动修正策略 | 验收门禁与回归覆盖范围 |",
    "| --- | --- | --- | --- | --- |",
    "| \`apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx\` | 右侧标签栏 220ms 展开 / 165ms 收起 / 拖拽调宽 | 相邻已挂载行间距 \`next.top - prev.bottom\` 绝对值 <= 0.5px | 上下占位块夹持正常文档流，浏览器当帧直接决定上下相对位置 | 无头 Chromium 双采样 S1/S2 与 Debug 实机矩阵 |",
    "| \`apps/elves-workspace/src/engines/virtual/transcriptAnchorExecutor.ts\` | 滚动容器、列表或已挂载行触发 ResizeObserver 回调 | 中段阅读锚点漂移 < 2px；跟随模式离底距离 <= 1px | 仅在 ResizeObserver 回调与推栏起止同步回写 scrollTop | 零时间窗口、零 rAF 追帧、零 setTimeout 补丁 |",
    "| \`apps/elves-workspace/src/engines/panel/offscreenFreeze.ts\` | 推栏开始冻结视口外卡片、结束或打断时幂等解冻 | 冻结锁高保留实测浮点值，解冻后 0 残留冻结类 | 视口正中心文本或块纵比对齐，兼容贴顶与贴底边界 | 500 项列表 O(log N) 二分查找 <= 10 步 |",
    "| \`apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx\` | 展开/收起活动分组、已编辑文件卡片、Mermaid 切换 | 非吸收信号触发后底部收缩缓冲立即清零不残留 | 与流式高度回缩吸收逻辑解耦，单帧按原因精确判定 | 覆盖桌面 1920/1280、侧边面板与手机 390x844 |",
    "| \`apps/elves-workspace/src/styles/workspace-app.css\` | 左侧栏 280px 与右侧标签栏真实 Grid 轨道推栏 | 保持 OPT-025 中线与对称外边线公式 0px 误差 | 行上禁止 position:absolute 与纵向 transform/margin | 严格保持 1px 分隔线与原生滚动条紧贴移动 |",
    "",
    "补充说明：以上每一行在宽屏 950px 下占 2～3 行，在窄列 650px 下会扩增至 5～7 行，单条消息高度变化可达 180px 以上，足以稳定检验浏览器当帧排版与滚动锚定同步精度。",
  ].join("\\n");
}

function buildEditedFiles(prefix: string) {
  return Array.from({ length: 6 }, (_, i) => ({
    path: \`apps/elves-workspace/src/engines/virtual/\${prefix}-module-\${i + 1}.ts\`,
    displayPath: \`apps/elves-workspace/src/engines/virtual/\${prefix}-module-\${i + 1}.ts\`,
    additions: 24 + i * 7,
    deletions: 8 + i * 3,
    diff: \`@@ -1,4 +1,6 @@\\n-const legacy = true;\\n+const normalFlow = true;\\n+export const moduleIndex = \${i + 1};\`,
  }));
}

function buildActivitySteps(prefix: string) {
  return Array.from({ length: 5 }, (_, i) => ({
    id: \`\${prefix}-step-\${i + 1}\`,
    kind: i % 2 === 0 ? ("command" as const) : ("thinking" as const),
    title: \`执行检查步骤 \${i + 1}：核对排版不变式与锚点状态\`,
    status: "completed" as const,
    command: \`node --test scripts/transcript-layout-invariants.test.mjs --step=\${i + 1}\`,
    output: \`[ok] step \${i + 1} completed: maxAbsGap=0.00px, drift=0.00px, bottomDist=0.00px\\n详细诊断输出行 A\\n详细诊断输出行 B\\n详细诊断输出行 C\`,
    durationMs: 120 + i * 35,
  }));
}

function buildInitialFixtureItems() {
  const items: any[] = [];
  for (let i = 0; i < 44; i += 1) {
    const turnId = \`turn-\${Math.floor(i / 2) + 1}\`;
    const ts = BASE_TS + i * 4000;
    if (i === 17 || i === 23 || i === 39) {
      items.push({
        id: \`msg-wide-table-\${i}\`,
        turnId,
        role: "assistant",
        text: buildWideTableMarkdown(i),
        createdAtMs: ts,
      });
      continue;
    }
    if (i === 18 || i === 40) {
      items.push({
        id: \`msg-edited-files-\${i}\`,
        turnId,
        role: "edited_files",
        kind: "editedFilesSummary",
        text: "",
        editedFiles: buildEditedFiles(\`card-\${i}\`),
        createdAtMs: ts,
      });
      continue;
    }
    if (i === 19 || i === 41) {
      items.push({
        id: \`msg-activity-\${i}\`,
        turnId,
        role: "activity",
        text: "",
        activityGroupId: \`act-grp-\${i}\`,
        activitySteps: buildActivitySteps(\`act-\${i}\`),
        activityRunning: false,
        activityCollapsible: true,
        activityShowSummary: true,
        activitySummaryLabel: \`已完成 5 项核查（分组 \${i}）\`,
        activityDurationMs: 1450,
        createdAtMs: ts,
      });
      continue;
    }
    if (i === 15) {
      items.push({
        id: "msg-image-instant-15",
        turnId: "turn-img-15",
        role: "user",
        text: "附带即时图片（声明固定内在尺寸 320x180）：",
        createdAtMs: ts,
        media: [
          {
            id: "fixture-img-instant",
            kind: "image",
            url: "/__instant-fixture-image.png",
            alt: "即时图片样本",
            name: "instant.png",
            width: 320,
            height: 180,
          },
        ],
      });
      continue;
    }
    if (i === 21) {
      items.push({
        id: "msg-image-delayed-21",
        turnId: "turn-img-21",
        role: "user",
        text: "附带延迟 300ms 图片（声明固定内在尺寸 320x180）：",
        createdAtMs: ts,
        media: [
          {
            id: "fixture-img-delayed",
            kind: "image",
            url: "/__delayed-fixture-image.png?slot=init",
            alt: "延迟图片样本",
            name: "delayed.png",
            width: 320,
            height: 180,
          },
        ],
      });
      continue;
    }
    if (i % 2 === 0) {
      items.push({
        id: \`msg-user-\${i}\`,
        turnId,
        role: "user",
        text: \`第 \${i + 1} 条用户提问：请核对展开右侧标签栏、切换卡片与滚动定位时的正文连续性。\`,
        createdAtMs: ts,
      });
    } else {
      items.push({
        id: \`msg-assistant-\${i}\`,
        turnId,
        role: "assistant",
        text: \`第 \${i + 1} 条助手回复：在宽度连续变化期间，所有已挂载消息由浏览器正常文档流排定位置，避免因 JS 测高与 React 异步渲染错拍产生覆盖或空隙。这段文字用于保证普通消息在不同列宽下也能产生自然的折行变化，检验上下消息的紧密衔接与滚动锚点稳定。\`,
        createdAtMs: ts,
      });
    }
  }
  return items;
}

function TranscriptInvariantsApp() {
  const [items, setItems] = useState(() => buildInitialFixtureItems());
  const [isStreaming, setIsStreaming] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);
  const [readerEntering, setReaderEntering] = useState(false);
  const [readerClosing, setReaderClosing] = useState(false);
  const [readerWidth, setReaderWidth] = useState(880);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarEntering, setSidebarEntering] = useState(false);
  const [sidebarClosing, setSidebarClosing] = useState(false);
  const [readerResizing, setReaderResizing] = useState(false);
  const [paneKind, setPaneKind] = useState<"main" | "side">("main");
  const [mobileShell, setMobileShell] = useState(false);
  const [sideWidth, setSideWidth] = useState(260);
  const [composerText, setComposerText] = useState<string | undefined>(undefined);
  const [dockExtra, setDockExtra] = useState<Record<string, any>>({});

  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const scrollAnchorRef = useRef<any>(null);
  const transitionTimerRef = useRef<number | null>(null);
  const transitionCleanupRef = useRef<(() => void) | null>(null);
  const motionPendingRef = useRef<boolean>(false);
  const runtimeErrorsRef = useRef<string[]>([]);
  const motionTokenRef = useRef<number>(0);
  const orchestratorRef = useRef<ReturnType<typeof createPanelMotionAnchorOrchestrator> | null>(null);

  if (!orchestratorRef.current) {
    orchestratorRef.current = createPanelMotionAnchorOrchestrator({
      workspaceStageRef: workspaceRef,
      conversationScrollAnchorRef: scrollAnchorRef,
    });
  }

  const pane = useMemo(
    () =>
      createConversationPaneIdentity({
        paneId: paneKind === "side" ? "t1-side-pane" : "t1-main-pane",
        paneKind,
        backend: "codex",
        threadId: paneKind === "side" ? "t1-thread-side" : "t1-thread-main",
        bindingEpoch: 1,
        readOnly: false,
      }),
    [paneKind],
  );

  const clearTransitionTimer = useCallback(() => {
    if (transitionCleanupRef.current) {
      transitionCleanupRef.current();
      transitionCleanupRef.current = null;
    }
    if (transitionTimerRef.current !== null) {
      window.clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }
    motionPendingRef.current = false;
  }, []);

  const waitTrackTransitionEnd = useCallback(
    (propertyName: string, fallbackMs: number, onDone: () => void, isSettled?: () => boolean) => {
      const ws = workspaceRef.current;
      let finished = false;
      motionPendingRef.current = true;
      const cleanup = () => {
        if (ws) ws.removeEventListener("transitionend", onEnd);
        if (transitionTimerRef.current !== null) {
          window.clearTimeout(transitionTimerRef.current);
          transitionTimerRef.current = null;
        }
      };
      const finish = () => {
        if (finished) return;
        finished = true;
        cleanup();
        transitionCleanupRef.current = null;
        motionPendingRef.current = false;
        onDone();
      };
      const onEnd = (ev: TransitionEvent) => {
        if (ev.target === ws && ev.propertyName === propertyName) {
          // 忽略上一段过渡残留派发的陈旧 transitionend，待目标轨道真实收敛后再解锁锚点。
          if (isSettled && !isSettled()) return;
          finish();
        }
      };
      transitionCleanupRef.current = () => {
        finished = true;
        cleanup();
      };
      if (ws) ws.addEventListener("transitionend", onEnd);
      // 8 槽高并发 + 4x CPU 节流下兜底定时器可能早于 CSS 轨道过渡完成，若目标仍未收敛则按 120ms 步长最多顺延 10 次。
      let retries = 0;
      const onFallback = () => {
        if (finished) return;
        if (isSettled && !isSettled() && retries < 10) {
          retries += 1;
          transitionTimerRef.current = window.setTimeout(onFallback, 120);
          return;
        }
        finish();
      };
      transitionTimerRef.current = window.setTimeout(onFallback, fallbackMs);
    },
    [],
  );

  const readTrackPx = useCallback((propertyName: string) => {
    const raw = workspaceRef.current ? window.getComputedStyle(workspaceRef.current).getPropertyValue(propertyName) : "";
    return parseFloat(raw) || 0;
  }, []);

  const openReaderAnimated = useCallback(
    (widthPx: number) => {
      clearTransitionTimer();
      motionPendingRef.current = true;
      setReaderWidth(widthPx);
      setReaderClosing(false);
      setReaderEntering(true);
      setReaderOpen(false);
      requestAnimationFrame(() => {
        // 强制应用初始 0px 状态再启动 220ms 真实轨道过渡
        void workspaceRef.current?.offsetWidth;
        setReaderOpen(true);
        waitTrackTransitionEnd(
          "--workspace-reader-track",
          320,
          () => {
            setReaderEntering(false);
          },
          () => Math.abs(readTrackPx("--workspace-reader-track") - widthPx) <= 1,
        );
      });
    },
    [clearTransitionTimer, readTrackPx, waitTrackTransitionEnd],
  );

  const closeReaderAnimated = useCallback(() => {
    clearTransitionTimer();
    motionPendingRef.current = true;
    setReaderEntering(false);
    setReaderClosing(true);
    waitTrackTransitionEnd(
      "--workspace-reader-track",
      260,
      () => {
        setReaderOpen(false);
        setReaderClosing(false);
      },
      () => readTrackPx("--workspace-reader-track") <= 0.5,
    );
  }, [clearTransitionTimer, readTrackPx, waitTrackTransitionEnd]);

  const setReaderImmediate = useCallback(
    (open: boolean, widthPx?: number) => {
      clearTransitionTimer();
      if (typeof widthPx === "number") setReaderWidth(widthPx);
      setReaderEntering(false);
      setReaderClosing(false);
      setReaderOpen(open);
    },
    [clearTransitionTimer],
  );

  const openReaderWithOrchestrator = useCallback(
    (widthPx: number) => {
      clearTransitionTimer();
      const token = ++motionTokenRef.current;
      motionPendingRef.current = true;
      orchestratorRef.current?.onLockAnchor(token);
      setReaderWidth(widthPx);
      setReaderClosing(false);
      setReaderEntering(true);
      setReaderOpen(false);
      requestAnimationFrame(() => {
        void workspaceRef.current?.offsetWidth;
        setReaderOpen(true);
        waitTrackTransitionEnd(
          "--workspace-reader-track",
          560,
          () => {
            setReaderEntering(false);
            orchestratorRef.current?.onUnlockAnchor(token);
          },
          () => Math.abs(readTrackPx("--workspace-reader-track") - widthPx) <= 1,
        );
      });
    },
    [clearTransitionTimer, readTrackPx, waitTrackTransitionEnd],
  );

  const closeReaderWithOrchestrator = useCallback(() => {
    clearTransitionTimer();
    const token = ++motionTokenRef.current;
    motionPendingRef.current = true;
    orchestratorRef.current?.onLockAnchor(token);
    setReaderEntering(false);
    setReaderClosing(true);
    waitTrackTransitionEnd(
      "--workspace-reader-track",
      520,
      () => {
        setReaderOpen(false);
        setReaderClosing(false);
        orchestratorRef.current?.onUnlockAnchor(token);
      },
      () => readTrackPx("--workspace-reader-track") <= 0.5,
    );
  }, [clearTransitionTimer, readTrackPx, waitTrackTransitionEnd]);

  const interruptOpenThenCloseWithOrchestrator = useCallback(
    (widthPx: number) => {
      clearTransitionTimer();
      const token = ++motionTokenRef.current;
      motionPendingRef.current = true;
      orchestratorRef.current?.onLockAnchor(token);
      setReaderWidth(widthPx);
      setReaderClosing(false);
      setReaderEntering(true);
      setReaderOpen(false);
      requestAnimationFrame(() => {
        void workspaceRef.current?.offsetWidth;
        setReaderOpen(true);
        // 展开 80ms 后立即打断并收起
        transitionTimerRef.current = window.setTimeout(() => {
          setReaderEntering(false);
          setReaderClosing(true);
          waitTrackTransitionEnd(
            "--workspace-reader-track",
            520,
            () => {
              setReaderOpen(false);
              setReaderClosing(false);
              orchestratorRef.current?.onUnlockAnchor(token);
            },
            () => readTrackPx("--workspace-reader-track") <= 0.5,
          );
        }, 80);
      });
    },
    [clearTransitionTimer, readTrackPx, waitTrackTransitionEnd],
  );

  const toggleSidebarWithOrchestrator = useCallback(
    (collapse: boolean) => {
      clearTransitionTimer();
      const token = ++motionTokenRef.current;
      motionPendingRef.current = true;
      orchestratorRef.current?.onLockAnchor(token);
      if (collapse) {
        setSidebarEntering(false);
        setSidebarClosing(true);
        requestAnimationFrame(() => {
          void workspaceRef.current?.offsetWidth;
          setSidebarCollapsed(true);
          waitTrackTransitionEnd(
            "--sidebar-layout-width",
            520,
            () => {
              setSidebarClosing(false);
              orchestratorRef.current?.onUnlockAnchor(token);
            },
            () => readTrackPx("--sidebar-layout-width") <= 0.5,
          );
        });
      } else {
        setSidebarClosing(false);
        setSidebarEntering(true);
        requestAnimationFrame(() => {
          void workspaceRef.current?.offsetWidth;
          setSidebarCollapsed(false);
          waitTrackTransitionEnd(
            "--sidebar-layout-width",
            560,
            () => {
              setSidebarEntering(false);
              orchestratorRef.current?.onUnlockAnchor(token);
            },
            () => Math.abs(readTrackPx("--sidebar-layout-width") - 280) <= 1,
          );
        });
      }
    },
    [clearTransitionTimer, readTrackPx, waitTrackTransitionEnd],
  );

  const dragResizeWithOrchestrator = useCallback(
    (widths: readonly number[]) => {
      clearTransitionTimer();
      const token = ++motionTokenRef.current;
      orchestratorRef.current?.onLockAnchor(token);
      setReaderEntering(false);
      setReaderClosing(false);
      setReaderOpen(true);
      setReaderResizing(true);
      return new Promise<void>(resolve => {
        let idx = 0;
        const step = () => {
          if (idx >= widths.length) {
            // 等最后一步 width 提交并完成排版后再解锁
            requestAnimationFrame(() => {
              setReaderResizing(false);
              orchestratorRef.current?.onUnlockAnchor(token);
              resolve();
            });
            return;
          }
          setReaderWidth(widths[idx]!);
          idx += 1;
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
    },
    [clearTransitionTimer],
  );

  const prependOlderItems = useCallback((count: number) => {
    setItems(prev => {
      const older = Array.from({ length: count }, (_, i) => ({
        id: \`msg-older-\${Date.now()}-\${i}\`,
        turnId: \`turn-older-\${Date.now()}-\${i}\`,
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: \`前插更早历史消息 #\${i + 1}：用于验证中段阅读时顶部前插 10 条历史由阅读锚点自动保持视口不动，无需估算高度差补偿。\`,
        createdAtMs: BASE_TS - (count - i) * 60000,
      }));
      return [...older, ...prev];
    });
  }, []);

  const appendStreamingChunk = useCallback((chunkText: string) => {
    setItems(prev => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1]!;
      const updated = {
        ...last,
        streaming: true,
        text: \`\${last.text || ""}\${chunkText}\`,
      };
      return [...prev.slice(0, -1), updated];
    });
  }, []);

  const triggerDelayedImageSwap = useCallback((slotTag: string) => {
    setItems(prev =>
      prev.map(item =>
        item.id === "msg-image-delayed-21"
          ? {
              ...item,
              media: [
                {
                  id: \`fixture-img-delayed-\${slotTag}\`,
                  kind: "image",
                  url: \`/__delayed-fixture-image.png?slot=\${slotTag}\`,
                  alt: "延迟图片样本",
                  name: "delayed.png",
                  width: 320,
                  height: 180,
                },
              ],
            }
          : item,
      ),
    );
  }, []);

  useEffect(() => {
    const onError = (ev: ErrorEvent) => {
      const msg = ev.message || "error";
      if (msg.includes("ResizeObserver loop")) return;
      runtimeErrorsRef.current.push(msg);
    };
    const onRejection = (ev: PromiseRejectionEvent) => runtimeErrorsRef.current.push(String(ev.reason));
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);

    (window as any).__t1 = {
      openReaderAnimated,
      closeReaderAnimated,
      openReaderWithOrchestrator,
      closeReaderWithOrchestrator,
      interruptOpenThenCloseWithOrchestrator,
      toggleSidebarWithOrchestrator,
      dragResizeWithOrchestrator,
      prependOlderItems,
      appendStreamingChunk,
      triggerDelayedImageSwap,
      setReaderImmediate,
      setReaderWidth,
      setReaderResizing,
      setSidebarCollapsed,
      setSidebarEntering,
      setSidebarClosing,
      setItems,
      setIsStreaming,
      setPaneKind,
      setMobileShell,
      setSideWidth,
      setComposerText,
      setDockExtra,
      resetFixture: () => {
        setIsStreaming(false);
        setSidebarCollapsed(false);
        setSidebarEntering(false);
        setSidebarClosing(false);
        setReaderResizing(false);
        setPaneKind("main");
        setMobileShell(false);
        setSideWidth(260);
        setComposerText(undefined);
        setDockExtra({});
        setItems(buildInitialFixtureItems());
      },
      getScrollAnchor: () => scrollAnchorRef.current,
      isMotionPending: () => motionPendingRef.current,
      getRuntimeErrors: () => [...runtimeErrorsRef.current],
    };
    return () => {
      clearTransitionTimer();
      orchestratorRef.current?.dispose();
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, [
    appendStreamingChunk,
    clearTransitionTimer,
    closeReaderAnimated,
    closeReaderWithOrchestrator,
    dragResizeWithOrchestrator,
    interruptOpenThenCloseWithOrchestrator,
    openReaderAnimated,
    openReaderWithOrchestrator,
    prependOlderItems,
    setReaderImmediate,
    toggleSidebarWithOrchestrator,
    triggerDelayedImageSwap,
  ]);

  const workspaceClassName = [
    "workspace workspace-desktop-grid relative min-h-0 min-w-0 flex-1 overflow-hidden flex",
    sidebarCollapsed ? "sidebar-collapsed" : "",
    sidebarEntering ? "sidebar-entering" : "",
    sidebarClosing ? "sidebar-closing" : "",
    readerOpen ? "workspace-reader-open" : "",
    readerEntering ? "workspace-reader-entering" : "",
    readerClosing ? "workspace-reader-closing" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const paneNode = (
    <ConversationPane
      pane={pane}
      items={items}
      isStreaming={isStreaming}
      confirmedRunning={isStreaming}
      {...(composerText !== undefined ? { composerText } : {})}
      {...dockExtra}
      scrollAnchorRef={ctrl => {
        scrollAnchorRef.current = ctrl;
      }}
      className="min-h-0 min-w-0 flex-1"
    />
  );

  if (mobileShell || paneKind === "side") {
    return (
      <TooltipProvider>
        <div
          id="t1-shell"
          style={
            {
              width: paneKind === "side" ? \`\${sideWidth}px\` : "100vw",
              height: "100vh",
              display: "flex",
              overflow: "hidden",
              "--main-nav-width": "0px",
            } as React.CSSProperties
          }
        >
          {paneNode}
        </div>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider>
      <div
        id="t1-shell"
        style={
          {
            width: "100vw",
            height: "100vh",
            display: "flex",
            overflow: "hidden",
            "--main-nav-width": "52px",
            "--workspace-viewport-width": "100vw",
          } as React.CSSProperties
        }
      >
        <nav
          data-slot="main-nav"
          style={{ width: 52, flexShrink: 0, borderRight: "1px solid var(--line, #2a2a2a)", background: "var(--side, #181818)" }}
        />
        <div
          ref={workspaceRef}
          className={workspaceClassName}
          data-reader-resizing={readerResizing ? "true" : undefined}
          style={
            {
              "--workspace-reader-width": \`\${readerWidth}px\`,
              "--sidebar-expanded-width": "280px",
            } as React.CSSProperties
          }
        >
          <aside
            data-slot="desktop-sidebar-column"
            style={{
              minWidth: 0,
              overflow: "hidden",
              borderRight: "1px solid var(--line, #2a2a2a)",
              background: "var(--side, #181818)",
            }}
          />
          <main className="conversation flex min-h-0 min-w-0 flex-col overflow-hidden">{paneNode}</main>
          <section
            className="workspace-reader min-w-0"
            style={{
              borderLeft: "1px solid var(--line, #2a2a2a)",
              background: "var(--side, #181818)",
              overflow: "hidden",
            }}
          >
            <div className="workspace-reader-toolbar" style={{ padding: 12, fontSize: 13 }}>
              右侧标签面板
            </div>
          </section>
        </div>
      </div>
    </TooltipProvider>
  );
}

const stage = document.getElementById("stage");
if (stage) {
  createRoot(stage).render(<TranscriptInvariantsApp />);
}
`;

async function buildTranscriptFixtureRoutes() {
  return buildVirtualWorkspaceFixtureRoutes({
    repoRoot: REPO_ROOT,
    pluginName: "virtual-transcript-layout-invariants-entry",
    virtualEntryId: VIRTUAL_ENTRY_ID,
    virtualEntryCode: VIRTUAL_ENTRY_CODE,
    entryFileName: "t1-fixture.js",
    cssFileName: "t1-fixture.css",
    htmlRoute: "/__t1-transcript-layout.html",
    includeStyleCss: true,
    bodyStyle: "margin:0;overflow:hidden;background:var(--bg,#111);color:var(--fg,#eee);",
    stageId: "stage",
  });
}

async function startFixtureServer(routes) {
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/__instant-fixture-image.png") {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      res.end(ONE_BY_ONE_PNG_BUF);
      return;
    }
    if (urlPath === "/__delayed-fixture-image.png") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        res.end(ONE_BY_ONE_PNG_BUF);
      }, 300);
      return;
    }
    const entry = routes[urlPath];
    if (entry) {
      res.writeHead(200, { "content-type": entry.contentType });
      res.end(entry.body);
      return;
    }
    await serveHarnessStaticAsset(res, urlPath, { assetRoot: HARNESS_ROOT });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

// 注入页面内双采样探针：S1（每帧 rAF）与 S2（在正文挂载后创建的最后 ResizeObserver）
const INSTALL_PROBE_EXPR = `(() => {
  if (window.__t1Probe) return true;
  window.__t1Probe = {
    active: false,
    rafId: 0,
    ro: null,
    mode: "follow",
    useCenterAnchor: false,
    anchorRowId: null,
    anchorInitialTopOffset: 0,
    centerNode: null,
    centerOffset: 0,
    centerInitialY: 0,
    stats: null,
    getScrollEl() {
      return document.querySelector(".conversation-messages-scroller--main");
    },
    getListEl() {
      return document.querySelector('[data-role="virtual-transcript-list"]');
    },
    captureCenterTextNode() {
      const scroller = this.getScrollEl();
      const list = this.getListEl();
      if (!scroller || !list) return null;
      const sr = scroller.getBoundingClientRect();
      const lr = list.getBoundingClientRect();
      const cy = sr.top + sr.height / 2;
      for (const dy of [0, -10, 10, -24, 24, -44, 44]) {
        const y = Math.min(sr.bottom - 4, Math.max(sr.top + 4, cy + dy));
        for (const xr of [0.5, 0.35, 0.65, 0.2, 0.8, 0.1]) {
          const x = lr.left + lr.width * xr;
          let node = null;
          let offset = 0;
          if (typeof document.caretPositionFromPoint === "function") {
            const pos = document.caretPositionFromPoint(x, y);
            if (pos && pos.offsetNode) { node = pos.offsetNode; offset = pos.offset; }
          } else if (typeof document.caretRangeFromPoint === "function") {
            const rng = document.caretRangeFromPoint(x, y);
            if (rng && rng.startContainer) { node = rng.startContainer; offset = rng.startOffset; }
          }
          if (node && node.nodeType === 3 && list.contains(node) && node.textContent && node.textContent.trim()) {
            const range = document.createRange();
            const start = Math.min(Math.max(0, offset), Math.max(0, node.length - 1));
            range.setStart(node, start);
            range.setEnd(node, Math.min(start + 1, node.length));
            const r = range.getBoundingClientRect();
            if (r && r.height > 0 && r.bottom > sr.top && r.top < sr.bottom) {
              return { node, offset: start, initialY: (r.top + r.bottom) / 2 - sr.top };
            }
          }
        }
      }
      return null;
    },
    captureReadingRowAnchor() {
      const scroller = this.getScrollEl();
      const list = this.getListEl();
      if (!scroller || !list) return null;
      const sr = scroller.getBoundingClientRect();
      const rows = Array.from(list.querySelectorAll(":scope > [data-index]"))
        .map(el => ({ el, idx: Number(el.getAttribute("data-index")), rect: el.getBoundingClientRect() }))
        .sort((a, b) => a.idx - b.idx);
      for (const row of rows) {
        if (row.rect.bottom > sr.top + 0.5) {
          return {
            rowId: row.el.getAttribute("data-row-id"),
            topOffset: row.rect.top - sr.top,
          };
        }
      }
      return null;
    },
    sample(source) {
      if (!this.active || !this.stats) return;
      const scroller = this.getScrollEl();
      const list = this.getListEl();
      if (!scroller || !list) return;
      const sr = scroller.getBoundingClientRect();
      const rows = Array.from(list.querySelectorAll(":scope > [data-index]"))
        .map(el => ({
          el,
          idx: Number(el.getAttribute("data-index")),
          rowId: el.getAttribute("data-row-id"),
          rect: el.getBoundingClientRect(),
        }))
        .sort((a, b) => a.idx - b.idx);

      const viewTop = sr.top - 200;
      const viewBottom = sr.bottom + 200;
      const intersects = r => r.bottom >= viewTop && r.top <= viewBottom;

      for (let i = 0; i < rows.length - 1; i += 1) {
        const prev = rows[i];
        const next = rows[i + 1];
        if (next.idx !== prev.idx + 1) continue;
        if (!intersects(prev.rect) && !intersects(next.rect)) continue;
        const signedGap = next.rect.top - prev.rect.bottom;
        const absGap = Math.abs(signedGap);
        if (absGap > this.stats.maxAbsGap) {
          this.stats.maxAbsGap = absGap;
          this.stats.worstGap = {
            source,
            signedGap: Number(signedGap.toFixed(2)),
            prevIdx: prev.idx,
            nextIdx: next.idx,
            prevRowId: prev.rowId,
            nextRowId: next.rowId,
            scrollerWidth: Math.round(sr.width),
          };
        }
      }

      if (this.mode === "reading") {
        let drift = null;
        if (this.useCenterAnchor && this.centerNode && this.centerNode.isConnected) {
          const range = document.createRange();
          const start = Math.min(this.centerOffset, Math.max(0, this.centerNode.length - 1));
          range.setStart(this.centerNode, start);
          range.setEnd(this.centerNode, Math.min(start + 1, this.centerNode.length));
          const r = range.getBoundingClientRect();
          if (r && r.height > 0) {
            const curY = (r.top + r.bottom) / 2 - sr.top;
            drift = Math.abs(curY - this.centerInitialY);
          }
        } else if (this.anchorRowId) {
          const anchorEl = list.querySelector(':scope > [data-row-id="' + this.anchorRowId + '"]');
          if (anchorEl) {
            drift = Math.abs((anchorEl.getBoundingClientRect().top - sr.top) - this.anchorInitialTopOffset);
          }
        }
        if (drift !== null) {
          this.stats.anchorSamples += 1;
          // S2（最后创建的 ResizeObserver）位于执行器 RO 之后、浏览器绘制之前，代表实际绘制到屏幕上的锚点误差；
          // S1（rAF）位于 CSS 过渡推进之后、ResizeObserver 之前，此处单独记录预 RO 参考值。
          if (source === "ro") {
            if (drift > this.stats.maxAnchorDrift) {
              this.stats.maxAnchorDrift = Number(drift.toFixed(2));
            }
          } else if (drift > this.stats.s1PreRoAnchorDrift) {
            this.stats.s1PreRoAnchorDrift = Number(drift.toFixed(2));
          }
        }
      }

      if (this.mode === "follow") {
        const dist = Math.max(0, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
        if (source === "ro") {
          if (dist > this.stats.maxBottomDist) {
            this.stats.maxBottomDist = Number(dist.toFixed(2));
          }
        } else if (dist > this.stats.s1PreRoBottomDist) {
          this.stats.s1PreRoBottomDist = Number(dist.toFixed(2));
        }
      }

      if (source === "raf") {
        this.stats.rafFrames += 1;
        this.stats.widthsSeen.add(Math.round(sr.width));
      } else {
        this.stats.roSamples += 1;
      }
    },
    start(options) {
      this.stop();
      this.mode = options.mode;
      this.useCenterAnchor = Boolean(options.useCenterAnchor);
      this.stats = {
        rafFrames: 0,
        roSamples: 0,
        anchorSamples: 0,
        anchorCaptured: false,
        maxAbsGap: 0,
        worstGap: null,
        maxAnchorDrift: 0,
        s1PreRoAnchorDrift: 0,
        maxBottomDist: 0,
        s1PreRoBottomDist: 0,
        widthsSeen: new Set(),
      };
      this.anchorRowId = null;
      this.anchorInitialTopOffset = 0;
      this.centerNode = null;
      this.centerOffset = 0;
      this.centerInitialY = 0;
      if (this.mode === "reading") {
        if (this.useCenterAnchor) {
          const capCenter = this.captureCenterTextNode();
          if (capCenter) {
            this.centerNode = capCenter.node;
            this.centerOffset = capCenter.offset;
            this.centerInitialY = capCenter.initialY;
            this.stats.anchorCaptured = true;
          }
        }
        const cap = this.captureReadingRowAnchor();
        this.anchorRowId = cap ? cap.rowId : null;
        this.anchorInitialTopOffset = cap ? cap.topOffset : 0;
        if (!this.useCenterAnchor && this.anchorRowId) {
          this.stats.anchorCaptured = true;
        }
      }
      const scroller = this.getScrollEl();
      const list = this.getListEl();
      this.active = true;
      // S2：在正文挂载之后创建的最后 ResizeObserver
      this.ro = new ResizeObserver(() => {
        this.sample("ro");
      });
      if (list) this.ro.observe(list);
      if (scroller) this.ro.observe(scroller);
      const tick = () => {
        if (!this.active) return;
        this.sample("raf");
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    },
    stop() {
      this.active = false;
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      if (this.ro) {
        this.ro.disconnect();
        this.ro = null;
      }
      const scroller = this.getScrollEl();
      const list = this.getListEl();
      const finalBottomDist = scroller
        ? Number(Math.max(0, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toFixed(2))
        : 0;
      let finalAnchorDrift = 0;
      if (this.mode === "reading" && scroller && list) {
        const sr = scroller.getBoundingClientRect();
        if (this.useCenterAnchor && this.centerNode && this.centerNode.isConnected) {
          const range = document.createRange();
          const start = Math.min(this.centerOffset, Math.max(0, this.centerNode.length - 1));
          range.setStart(this.centerNode, start);
          range.setEnd(this.centerNode, Math.min(start + 1, this.centerNode.length));
          const r = range.getBoundingClientRect();
          if (r && r.height > 0) {
            finalAnchorDrift = Number(Math.abs((r.top + r.bottom) / 2 - sr.top - this.centerInitialY).toFixed(2));
          }
        } else if (this.anchorRowId) {
          const anchorEl = list.querySelector(':scope > [data-row-id="' + this.anchorRowId + '"]');
          if (anchorEl) {
            finalAnchorDrift = Number(Math.abs((anchorEl.getBoundingClientRect().top - sr.top) - this.anchorInitialTopOffset).toFixed(2));
          }
        }
      }
      const residualFrozen = document.querySelectorAll(
        ".layout-motion-freeze-offscreen, .layout-motion-visible, [data-layout-motion-frozen]"
      ).length;
      if (!this.stats) return null;
      const out = {
        rafFrames: this.stats.rafFrames,
        roSamples: this.stats.roSamples,
        anchorCaptured: this.stats.anchorCaptured,
        anchorSamples: this.stats.anchorSamples,
        finalAnchorMatched: this.mode !== "reading" ? true : false,
        maxAbsGap: Number(this.stats.maxAbsGap.toFixed(2)),
        worstGap: this.stats.worstGap,
        maxAnchorDrift: Number(Math.max(this.stats.maxAnchorDrift, finalAnchorDrift).toFixed(2)),
        finalAnchorDrift,
        s1PreRoAnchorDrift: this.stats.s1PreRoAnchorDrift,
        maxBottomDist: Number(Math.max(this.stats.maxBottomDist, finalBottomDist).toFixed(2)),
        finalBottomDist,
        s1PreRoBottomDist: this.stats.s1PreRoBottomDist,
        distinctWidths: this.stats.widthsSeen.size,
        residualFrozen,
      };
      if (this.mode === "reading" && scroller && list) {
        if (this.useCenterAnchor && this.centerNode && this.centerNode.isConnected) {
          out.finalAnchorMatched = true;
        } else if (!this.useCenterAnchor && this.anchorRowId && list.querySelector(':scope > [data-row-id="' + this.anchorRowId + '"]')) {
          out.finalAnchorMatched = true;
        }
      }
      this.stats = null;
      return out;
    },
  };
  return true;
})()`;

test("T1 长期浏览器不变式验证：主会话正常流排版与滚动锚定全场景（A～K）", async t => {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到 Chromium/Edge，跳过 T1 浏览器验证");
    return;
  }

  const routes = await buildTranscriptFixtureRoutes();
  const server = await startFixtureServer(routes);
  let browser = null;
  let cdp = null;
  const consoleErrors = [];

  try {
    browser = await launchHeadlessBrowserProcess({
      executablePath: executable,
      prefix: "elves-t1-layout-",
      windowSize: "1920,960",
    });
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    cdp.on("Runtime.consoleAPICalled", params => {
      if (params.type === "error") {
        const text = (params.args || []).map(a => a.value ?? a.description ?? "").join(" ");
        consoleErrors.push(text);
      }
    });

    const waitFrames = async count => {
      await cdp.eval(
        `new Promise(resolve => { let n = ${count}; const step = () => { if (--n <= 0) resolve(true); else requestAnimationFrame(step); }; requestAnimationFrame(step); })`,
      );
    };

    await cdp.navigateAndWaitLoad(`${server.baseUrl}/__t1-transcript-layout.html`);
    await waitForPageCondition(cdp, `document.querySelectorAll('[data-role="virtual-transcript-list"] > [data-index]').length >= 6`, { timeoutMs: 8000 });
    // 等待已挂载首屏图片加载完成，确保进入场景前首屏处于稳态
    await waitForPageCondition(
      cdp,
      `Array.from(document.querySelectorAll('[data-role="virtual-transcript-list"] img')).every(img => img.complete && img.naturalWidth > 0)`,
      { timeoutMs: 8000 },
    );
    await waitFrames(2);
    await cdp.eval(INSTALL_PROBE_EXPR);

    const setViewport = async (width, height) => {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await waitForPageCondition(cdp, `window.innerWidth === ${width} && window.innerHeight === ${height}`, { timeoutMs: 4000 });
      await waitFrames(2);
    };

    const prepareMode = async mode => {
      if (mode === "follow") {
        await cdp.eval(`(() => {
          const s = document.querySelector(".conversation-messages-scroller--main");
          if (s) {
            s.scrollTop = s.scrollHeight;
            s.dispatchEvent(new Event("scroll", { bubbles: false }));
          }
          const ctrl = window.__t1.getScrollAnchor();
          if (ctrl && typeof ctrl.jumpToBottom === "function") {
            ctrl.jumpToBottom();
          }
        })()`);
        await waitFrames(4);
      } else {
        // 中段阅读：使用多步逼近滚到第 18 条（已编辑文件卡片）位于视口中段，
        // 确保第 17 条（5 列宽表格长回复）、第 18 条（已编辑文件卡片）和第 19 条（活动分组）全部在视口内。
        await cdp.eval(`(async () => {
          const s = document.querySelector(".conversation-messages-scroller--main");
          if (!s) return;
          const wait = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          s.scrollTop = Math.round(s.scrollHeight * 0.42);
          s.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
          s.dispatchEvent(new Event("scroll", { bubbles: false }));
          await wait();
          for (let attempt = 0; attempt < 6; attempt += 1) {
            const target = document.querySelector('[data-row-id="msg-edited-files-18"]');
            if (target) {
              const sr = s.getBoundingClientRect();
              const tr = target.getBoundingClientRect();
              const delta = (tr.top - sr.top) - 260;
              if (Math.abs(delta) <= 4) break;
              s.scrollTop = Math.max(0, s.scrollTop + delta);
              s.dispatchEvent(new Event("scroll", { bubbles: false }));
              await wait();
            } else {
              const rows = Array.from(document.querySelectorAll('[data-role="virtual-transcript-list"] > [data-index]'))
                .map(el => Number(el.getAttribute("data-index")))
                .filter(Number.isFinite);
              const mid = rows.length ? rows[Math.floor(rows.length / 2)] : 0;
              s.scrollTop = Math.max(0, s.scrollTop + (mid < 18 ? 600 : -600));
              s.dispatchEvent(new Event("scroll", { bubbles: false }));
              await wait();
            }
          }
          // 等待布局稳态后再发一次非程序滚动，确保执行器与探针在完全相同的稳态帧捕获同一个首可见行
          await wait();
          s.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true, cancelable: true }));
          s.dispatchEvent(new Event("scroll", { bubbles: false }));
        })()`);
        await waitFrames(2);
      }
    };

    const assertMotionMetrics = (label, mode, report, requireFrames = true, { expectWidthChange = false, requireRoSamples = true } = {}) => {
      console.log(`[T1] ${label}: ${JSON.stringify(report)}`);
      if (requireFrames) {
        assert.ok(report.rafFrames >= 5, `${label} 动画至少需采到 5 帧，实测 ${report.rafFrames}`);
      }
      if (requireRoSamples) {
        assert.ok(report.roSamples > 0, `${label} ResizeObserver 采样数必须 > 0，实测 ${report.roSamples}`);
      }
      if (expectWidthChange) {
        assert.ok(report.distinctWidths > 1, `${label} 容器宽度变化场景必须观察到多个宽度，实测 ${report.distinctWidths}`);
      }
      assert.equal(report.residualFrozen, 0, `${label} 结束后不得残留冻结类`);
      assert.ok(report.maxAbsGap <= 0.5, `${label} 相邻行间距绝对值必须 <= 0.5px，实测 ${report.maxAbsGap}px (${JSON.stringify(report.worstGap)})`);
      if (mode === "reading") {
        assert.equal(report.anchorCaptured, true, `${label} 阅读模式必须成功捕获初始锚点`);
        assert.equal(report.finalAnchorMatched, true, `${label} 结束时阅读锚点必须仍命中，不得因断连伪造 0 漂移`);
        assert.ok(report.anchorSamples > 0, `${label} 阅读模式必须采到至少 1 次锚点样本`);
        assert.ok(report.maxAnchorDrift < 2, `${label} 阅读锚点漂移必须 < 2px，实测 ${report.maxAnchorDrift}px`);
      } else {
        assert.ok(report.maxBottomDist <= 1, `${label} 跟随模式离底距离必须 <= 1px，实测 ${report.maxBottomDist}px`);
      }
    };

    const runAnimationScenario = async ({ label, viewportWidth, panelWidth, action, mode, orchestrated = false }) => {
      await setViewport(viewportWidth, 960);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      await cdp.eval(`window.__t1.setReaderImmediate(${action === "close"}, ${panelWidth})`);
      await waitFrames(4);
      await prepareMode(mode);

      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await cdp.eval(`window.__t1Probe.start(${JSON.stringify({ mode, useCenterAnchor: orchestrated && mode === "reading" })})`);
      if (orchestrated) {
        const waitMs = action === "open" ? 680 : action === "close" ? 620 : 760;
        const call =
          action === "open"
            ? `window.__t1.openReaderWithOrchestrator(${panelWidth})`
            : action === "close"
              ? `window.__t1.closeReaderWithOrchestrator()`
              : `window.__t1.interruptOpenThenCloseWithOrchestrator(${panelWidth})`;
        await cdp.eval(call);
        await new Promise(resolve => setTimeout(resolve, waitMs));
        await waitForPageCondition(cdp, `!window.__t1.isMotionPending()`, { timeoutMs: 4000 });
      } else {
        await cdp.eval(action === "open" ? `window.__t1.openReaderAnimated(${panelWidth})` : `window.__t1.closeReaderAnimated()`);
        await waitForPageCondition(cdp, `!window.__t1.isMotionPending()`, { timeoutMs: 4000, intervalMs: 60 });
      }
      await waitFrames(4);
      const report = await cdp.eval(`window.__t1Probe.stop()`);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      assertMotionMetrics(label, mode, report, true, { expectWidthChange: true, requireRoSamples: true });
    };

    await t.test("场景 A（1920/880，跟随）：展开标签栏", async () => {
      await runAnimationScenario({ label: "A-1920-follow", viewportWidth: 1920, panelWidth: 880, action: "open", mode: "follow" });
    });

    await t.test("场景 A（1280/480，跟随）：展开标签栏", async () => {
      await runAnimationScenario({ label: "A-1280-follow", viewportWidth: 1280, panelWidth: 480, action: "open", mode: "follow" });
    });

    await t.test("场景 B（1920/880，中段阅读）：展开标签栏", async () => {
      await runAnimationScenario({ label: "B-1920-reading", viewportWidth: 1920, panelWidth: 880, action: "open", mode: "reading" });
    });

    await t.test("场景 B（1280/480，中段阅读）：展开标签栏", async () => {
      await runAnimationScenario({ label: "B-1280-reading", viewportWidth: 1280, panelWidth: 480, action: "open", mode: "reading" });
    });

    await t.test("场景 C（1920/880，跟随）：收起标签栏", async () => {
      await runAnimationScenario({ label: "C-1920-follow", viewportWidth: 1920, panelWidth: 880, action: "close", mode: "follow" });
    });

    await t.test("场景 C（1920/880，中段阅读）：收起标签栏", async () => {
      await runAnimationScenario({ label: "C-1920-reading", viewportWidth: 1920, panelWidth: 880, action: "close", mode: "reading" });
    });

    await t.test("场景 C（1280/480，跟随）：收起标签栏", async () => {
      await runAnimationScenario({ label: "C-1280-follow", viewportWidth: 1280, panelWidth: 480, action: "close", mode: "follow" });
    });

    await t.test("场景 C（1280/480，中段阅读）：收起标签栏", async () => {
      await runAnimationScenario({ label: "C-1280-reading", viewportWidth: 1280, panelWidth: 480, action: "close", mode: "reading" });
    });

    for (const mode of ["follow", "reading"]) {
      await t.test(`场景 G（${mode === "follow" ? "跟随" : "中段阅读"}）：可见行展开/收起活动分组与已编辑文件卡片`, async () => {
        await setViewport(1280, 960);
        await cdp.eval(`window.__t1.setReaderImmediate(false, 480)`);
        await waitFrames(4);
        await prepareMode(mode);
        const clickTogglePair = async selector =>
          cdp.eval(`(async () => {
            const wait = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const scroller = document.querySelector(".conversation-messages-scroller--main");
            const sr = scroller.getBoundingClientRect();
            const target = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(el => {
              const r = el.getBoundingClientRect();
              return r.height > 0 && r.bottom >= sr.top && r.top <= sr.bottom;
            }) || null;
            if (!target) return { found: false, states: [], maxTopShift: null };
            const readState = el => el.closest("details") && el.matches(".activity-summary") ? el.closest("details").open : (el.getAttribute("aria-expanded") ?? el.textContent?.trim() ?? "");
            const beforeTop = target.getBoundingClientRect().top;
            const states = [readState(target)];
            target.click();
            await wait();
            const expandTopShift = Math.abs(target.getBoundingClientRect().top - beforeTop);
            states.push(readState(target));
            target.click();
            await wait();
            states.push(readState(target));
            return { found: true, states, expandTopShift };
          })()`);

        if (mode === "follow") {
          // 1) UI-050（4.1-2）对照不变式：inline-toggle（已编辑文件卡片）在跟随态下展开/收起仍须保持贴底 <= 1px
          await cdp.eval(`window.__t1Probe.start(${JSON.stringify({ mode })})`);
          const edited = await clickTogglePair('[data-role="edited-files-toggle-more"]');
          await waitFrames(3);
          const editedReport = await cdp.eval(`window.__t1Probe.stop()`);
          console.log(`[T1] G-follow-edited: ${JSON.stringify({ edited, ...editedReport })}`);
          assert.equal(edited.found, true, "G-follow 视口内应能点击已编辑文件展开/收起");
          assert.notEqual(edited.states[1], edited.states[0], "G-follow 已编辑文件卡片首次点击必须实际切换展开/收起态");
          assert.equal(edited.states[2], edited.states[0], "G-follow 已编辑文件卡片二次点击必须恢复原展开/收起态");
          assert.equal(editedReport.residualFrozen, 0, "G-follow 已编辑文件结束后不得残留冻结类");
          assert.ok(editedReport.maxAbsGap <= 0.5, `G-follow 相邻行间距绝对值必须 <= 0.5px，实测 ${editedReport.maxAbsGap}px`);
          assert.ok(editedReport.maxBottomDist <= 1, `G-follow 已编辑文件（inline-toggle）跟随离底距离必须 <= 1px，实测 ${editedReport.maxBottomDist}px`);

          // 2) UI-050（4.1-2）新行为：静态历史会话手动点击第 1 层 ActivityGroup（outer-group）展开须原地锚定（<= 2px）不被拉回底部，且收起恢复稳定
          await cdp.eval(`window.__t1Probe.start(${JSON.stringify({ mode: "reading" })})`);
          const activity = await clickTogglePair(".activity-summary");
          await waitFrames(3);
          const activityReport = await cdp.eval(`window.__t1Probe.stop()`);
          console.log(`[T1] G-follow-activity: ${JSON.stringify({ activity, ...activityReport })}`);
          assert.equal(activity.found, true, "G-follow 视口内应能点击活动分组");
          assert.equal(activity.states[0], false, "G-follow 活动分组点击前应处于折叠态");
          assert.equal(activity.states[1], true, "G-follow 活动分组首次点击必须展开");
          assert.equal(activity.states[2], false, "G-follow 活动分组二次点击必须恢复折叠态");
          assert.equal(activityReport.residualFrozen, 0, "G-follow 活动分组结束后不得残留冻结类");
          assert.ok(activityReport.maxAbsGap <= 0.5, `G-follow 活动分组相邻行间距绝对值必须 <= 0.5px，实测 ${activityReport.maxAbsGap}px`);
          assert.equal(activityReport.anchorCaptured, true, "G-follow 活动分组展开期必须捕获阅读锚点");
          assert.equal(activityReport.finalAnchorMatched, true, "G-follow 活动分组结束时锚点必须仍命中");
          assert.ok(activityReport.maxAnchorDrift < 2, `G-follow 活动分组往返阅读锚点漂移必须 < 2px，实测 ${activityReport.maxAnchorDrift}px`);
          assert.ok(
            activity.expandTopShift <= 2,
            `G-follow 历史第 1 层活动组（outer-group）手动展开摘要位移必须 <= 2px（防吸底拉回），实测 ${activity.expandTopShift}px`,
          );
          return;
        }

        await cdp.eval(`window.__t1Probe.start(${JSON.stringify({ mode })})`);
        const activity = await clickTogglePair(".activity-summary");
        const edited = await clickTogglePair('[data-role="edited-files-toggle-more"]');
        const clicked = { activity: activity.found, edited: edited.found, activityStates: activity.states, editedStates: edited.states };
        await waitFrames(3);
        const report = await cdp.eval(`window.__t1Probe.stop()`);
        console.log(`[T1] G-${mode}: ${JSON.stringify({ clicked, ...report })}`);
        assert.equal(clicked.activity, true, `G-${mode} 视口内应能点击活动分组`);
        assert.equal(clicked.edited, true, `G-${mode} 视口内应能点击已编辑文件展开/收起`);
        assert.notEqual(clicked.activityStates[1], clicked.activityStates[0], `G-${mode} 活动分组首次点击必须实际切换展开/收起态`);
        assert.equal(clicked.activityStates[2], clicked.activityStates[0], `G-${mode} 活动分组二次点击必须恢复原展开/收起态`);
        assert.notEqual(clicked.editedStates[1], clicked.editedStates[0], `G-${mode} 已编辑文件卡片首次点击必须实际切换展开/收起态`);
        assert.equal(clicked.editedStates[2], clicked.editedStates[0], `G-${mode} 已编辑文件卡片二次点击必须恢复原展开/收起态`);
        assert.equal(report.residualFrozen, 0, `G-${mode} 结束后不得残留冻结类`);
        assert.ok(report.maxAbsGap <= 0.5, `G-${mode} 相邻行间距绝对值必须 <= 0.5px，实测 ${report.maxAbsGap}px (${JSON.stringify(report.worstGap)})`);
        assert.equal(report.anchorCaptured, true, `G-${mode} 阅读模式必须捕获锚点`);
        assert.equal(report.finalAnchorMatched, true, `G-${mode} 结束时锚点必须仍命中`);
        assert.ok(report.maxAnchorDrift < 2, `G-${mode} 阅读锚点漂移必须 < 2px，实测 ${report.maxAnchorDrift}px`);
      });
    }

    await t.test("场景 A2（经协调器，1920/880 与 1280/480，跟随）：展开标签栏", async () => {
      await runAnimationScenario({ label: "A2-1920-follow", viewportWidth: 1920, panelWidth: 880, action: "open", mode: "follow", orchestrated: true });
      await runAnimationScenario({ label: "A2-1280-follow", viewportWidth: 1280, panelWidth: 480, action: "open", mode: "follow", orchestrated: true });
    });

    await t.test("场景 B2（经协调器，1920/880 与 1280/480，中段阅读）：展开标签栏", async () => {
      await runAnimationScenario({ label: "B2-1920-reading", viewportWidth: 1920, panelWidth: 880, action: "open", mode: "reading", orchestrated: true });
      await runAnimationScenario({ label: "B2-1280-reading", viewportWidth: 1280, panelWidth: 480, action: "open", mode: "reading", orchestrated: true });
    });

    await t.test("场景 C2（经协调器，1920/880 与 1280/480，跟随与中段阅读各一次）：收起标签栏", async () => {
      await runAnimationScenario({ label: "C2-1920-follow", viewportWidth: 1920, panelWidth: 880, action: "close", mode: "follow", orchestrated: true });
      await runAnimationScenario({ label: "C2-1920-reading", viewportWidth: 1920, panelWidth: 880, action: "close", mode: "reading", orchestrated: true });
      await runAnimationScenario({ label: "C2-1280-follow", viewportWidth: 1280, panelWidth: 480, action: "close", mode: "follow", orchestrated: true });
      await runAnimationScenario({ label: "C2-1280-reading", viewportWidth: 1280, panelWidth: 480, action: "close", mode: "reading", orchestrated: true });
    });

    await t.test("场景 D（经协调器，中段阅读）：展开 80ms 后立即收起", async () => {
      await runAnimationScenario({ label: "D-1920-interrupt", viewportWidth: 1920, panelWidth: 880, action: "interrupt", mode: "reading", orchestrated: true });
    });

    await t.test("场景 E（经协调器，中段阅读）：拖拽调宽逐帧 20 步无过渡", async () => {
      await setViewport(1920, 960);
      await cdp.eval(`window.__t1.setReaderImmediate(true, 480)`);
      await waitFrames(4);
      await prepareMode("reading");
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await cdp.eval(`window.__t1Probe.start({ mode: "reading", useCenterAnchor: true })`);
      const steps = Array.from({ length: 20 }, (_, i) => 480 + (i + 1) * 20);
      await cdp.eval(`window.__t1.dragResizeWithOrchestrator(${JSON.stringify(steps)})`);
      await waitFrames(4);
      const report = await cdp.eval(`window.__t1Probe.stop()`);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      console.log(`[T1] E-drag-20steps: ${JSON.stringify(report)}`);
      assert.ok(report.rafFrames >= 5, `E 拖拽至少需采到 5 帧，实测 ${report.rafFrames}`);
      assert.equal(report.residualFrozen, 0, "E 结束后不得残留冻结类");
      assert.ok(report.maxAbsGap <= 0.5, `E 相邻行间距绝对值必须 <= 0.5px，实测 ${report.maxAbsGap}px (${JSON.stringify(report.worstGap)})`);
      assert.ok(report.maxAnchorDrift < 2, `E 中心阅读锚点漂移必须 < 2px，实测 ${report.maxAnchorDrift}px`);
    });

    await t.test("场景 F（经协调器，中段阅读）：左侧栏收起后再展开", async () => {
      await setViewport(1280, 960);
      await cdp.eval(`window.__t1.setReaderImmediate(true, 420)`);
      await waitFrames(4);
      await prepareMode("reading");
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await cdp.eval(`window.__t1Probe.start({ mode: "reading", useCenterAnchor: true })`);
      await cdp.eval(`window.__t1.toggleSidebarWithOrchestrator(true)`);
      await new Promise(resolve => setTimeout(resolve, 460));
      await waitForPageCondition(cdp, `!window.__t1.isMotionPending()`, { timeoutMs: 4000 });
      await cdp.eval(`window.__t1.toggleSidebarWithOrchestrator(false)`);
      await new Promise(resolve => setTimeout(resolve, 560));
      await waitForPageCondition(cdp, `!window.__t1.isMotionPending()`, { timeoutMs: 4000 });
      await waitFrames(4);
      const report = await cdp.eval(`window.__t1Probe.stop()`);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      console.log(`[T1] F-sidebar-toggle: ${JSON.stringify(report)}`);
      assert.ok(report.rafFrames >= 5, `F 左侧栏推栏至少需采到 5 帧，实测 ${report.rafFrames}`);
      assert.equal(report.residualFrozen, 0, "F 结束后不得残留冻结类");
      assert.ok(report.maxAbsGap <= 0.5, `F 相邻行间距绝对值必须 <= 0.5px，实测 ${report.maxAbsGap}px (${JSON.stringify(report.worstGap)})`);
      assert.ok(report.maxAnchorDrift < 2, `F 中心阅读锚点漂移必须 < 2px，实测 ${report.maxAnchorDrift}px`);
    });

    await t.test("场景 H（中段阅读）：可见行里的图片延迟 300ms 加载完成", async () => {
      await setViewport(1280, 960);
      await cdp.eval(`window.__t1.setReaderImmediate(false, 480)`);
      await waitFrames(3);
      // 滚到第 21 条延迟图片行可见
      await cdp.eval(`(async () => {
        const s = document.querySelector(".conversation-messages-scroller--main");
        const wait = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        s.scrollTop = Math.round(s.scrollHeight * 0.45);
        s.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
        s.dispatchEvent(new Event("scroll", { bubbles: false }));
        await wait();
        for (let attempt = 0; attempt < 6; attempt += 1) {
          const target = document.querySelector('[data-row-id="msg-image-delayed-21"]');
          if (target) {
            const sr = s.getBoundingClientRect();
            const tr = target.getBoundingClientRect();
            const delta = (tr.top - sr.top) - 320;
            if (Math.abs(delta) <= 4) break;
            s.scrollTop = Math.max(0, s.scrollTop + delta);
            s.dispatchEvent(new Event("scroll", { bubbles: false }));
            await wait();
          } else {
            s.scrollTop = Math.max(0, s.scrollTop + 400);
            s.dispatchEvent(new Event("scroll", { bubbles: false }));
            await wait();
          }
        }
        await wait();
        s.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true, cancelable: true }));
        s.dispatchEvent(new Event("scroll", { bubbles: false }));
      })()`);
      await waitFrames(2);
      await cdp.eval(`window.__t1Probe.start({ mode: "reading" })`);
      await cdp.eval(`window.__t1.triggerDelayedImageSwap("sceneH")`);
      await waitForPageCondition(
        cdp,
        `(() => { const img = document.querySelector('[data-row-id="msg-image-delayed-21"] img'); return Boolean(img && img.src.includes("sceneH") && img.complete && img.naturalWidth > 0); })()`,
        { timeoutMs: 3000 },
      );
      await waitFrames(4);
      const report = await cdp.eval(`window.__t1Probe.stop()`);
      console.log(`[T1] H-delayed-image: ${JSON.stringify(report)}`);
      assert.equal(report.residualFrozen, 0, "H 结束后不得残留冻结类");
      assert.ok(report.maxAbsGap <= 0.5, `H 相邻行间距绝对值必须 <= 0.5px，实测 ${report.maxAbsGap}px (${JSON.stringify(report.worstGap)})`);
      assert.ok(report.maxAnchorDrift < 2, `H 阅读锚点漂移必须 < 2px，实测 ${report.maxAnchorDrift}px`);
    });

    await t.test("场景 I（跟随）：最后一条消息流式增长 20 次", async () => {
      await setViewport(1280, 960);
      await cdp.eval(`window.__t1.setReaderImmediate(false, 480)`);
      await cdp.eval(`window.__t1.setIsStreaming(true)`);
      await waitFrames(3);
      await prepareMode("follow");
      await cdp.eval(`window.__t1Probe.start({ mode: "follow" })`);
      await cdp.eval(`(async () => {
        const wait = () => new Promise(r => requestAnimationFrame(r));
        for (let i = 1; i <= 20; i += 1) {
          window.__t1.appendStreamingChunk("\\n流式增量段落 #" + i + "：验证正常文档流下尾行持续增高时，仅由 ResizeObserver 同步贴底。");
          await wait();
        }
      })()`);
      await waitFrames(4);
      const report = await cdp.eval(`window.__t1Probe.stop()`);
      await cdp.eval(`window.__t1.setIsStreaming(false)`);
      console.log(`[T1] I-streaming-20: ${JSON.stringify(report)}`);
      assert.equal(report.residualFrozen, 0, "I 结束后不得残留冻结类");
      assert.ok(report.maxAbsGap <= 0.5, `I 相邻行间距绝对值必须 <= 0.5px，实测 ${report.maxAbsGap}px (${JSON.stringify(report.worstGap)})`);
      assert.ok(report.maxBottomDist <= 1, `I 跟随离底距离必须 <= 1px，实测 ${report.maxBottomDist}px`);
    });

    await t.test("场景 J（中段阅读）：前插 10 条更早的消息", async () => {
      await setViewport(1280, 960);
      await cdp.eval(`window.__t1.setReaderImmediate(false, 480)`);
      await waitFrames(3);
      await prepareMode("reading");
      await cdp.eval(`window.__t1Probe.start({ mode: "reading" })`);
      await cdp.eval(`window.__t1.prependOlderItems(10)`);
      await waitFrames(6);
      const report = await cdp.eval(`window.__t1Probe.stop()`);
      console.log(`[T1] J-prepend-10: ${JSON.stringify(report)}`);
      assert.equal(report.residualFrozen, 0, "J 结束后不得残留冻结类");
      assert.ok(report.maxAbsGap <= 0.5, `J 相邻行间距绝对值必须 <= 0.5px，实测 ${report.maxAbsGap}px (${JSON.stringify(report.worstGap)})`);
      assert.ok(report.maxAnchorDrift < 2, `J 前插 10 条后阅读锚点漂移必须 < 2px，实测 ${report.maxAnchorDrift}px`);
    });

    await t.test("场景 K（跟随且流式输出中）：容器宽度一次跳变 1920 -> 1280 -> 1920 且收缩缓冲清零", async () => {
      await cdp.eval(`window.__t1.resetFixture()`);
      await waitFrames(4);
      await setViewport(1920, 960);
      await cdp.eval(`window.__t1.setReaderImmediate(false, 480)`);
      await cdp.eval(`window.__t1.setIsStreaming(true)`);
      await waitFrames(3);
      await prepareMode("follow");
      await cdp.eval(`window.__t1Probe.start({ mode: "follow" })`);
      await setViewport(1280, 960);
      await waitFrames(4);
      await setViewport(1920, 960);
      await waitFrames(5);
      const report = await cdp.eval(`window.__t1Probe.stop()`);
      const shrinkBufferState = await cdp.eval(`(() => {
        const s = document.querySelector(".conversation-messages-scroller--main");
        const cssVar = s ? s.style.getPropertyValue("--messages-shrink-buffer").trim() : "";
        const spacer = document.querySelector('[data-role="response-spacer"]');
        const spacerHeight = spacer ? spacer.getBoundingClientRect().height : 0;
        const ctrlState = window.__t1.getScrollAnchor()?.getState();
        return { cssVar, spacerHeight, shrinkBufferPx: ctrlState?.shrinkBufferPx ?? -1 };
      })()`);
      await cdp.eval(`window.__t1.setIsStreaming(false)`);
      console.log(`[T1] K-width-jump: ${JSON.stringify({ ...report, shrinkBufferState })}`);
      assert.equal(report.residualFrozen, 0, "K 结束后不得残留冻结类");
      assert.ok(report.maxAbsGap <= 0.5, `K 相邻行间距绝对值必须 <= 0.5px，实测 ${report.maxAbsGap}px (${JSON.stringify(report.worstGap)})`);
      assert.ok(report.maxBottomDist <= 1, `K 跟随离底距离必须 <= 1px，实测 ${report.maxBottomDist}px`);
      assert.equal(shrinkBufferState.shrinkBufferPx, 0, `K 结束后收缩缓冲必须为 0，实测 ${JSON.stringify(shrinkBufferState)}`);
      assert.equal(shrinkBufferState.spacerHeight, 0, `K 结束后 response-spacer 高度必须为 0，实测 ${shrinkBufferState.spacerHeight}px`);
    });

    // OPT-042 长期回归场景（方案第九章新增 A9、A10、A11、A12）
    const opt042Lines = Array.from({ length: 8 }, (_, k) => `第 ${k + 1} 行多行草稿内容`).join("\n");
    const opt042Queued = [
      { id: "opt042-q1", text: "排队消息 1：验证叠层与留白", clientUserMessageId: "opt042-q1", status: "queued" },
      { id: "opt042-q2", text: "排队消息 2：验证叠层与留白", clientUserMessageId: "opt042-q2", status: "queued" },
    ];
    const opt042Scheduled = [
      { id: "opt042-s1", prompt: "明天上午继续处理", scheduledAtMs: Date.UTC(2026, 11, 26, 1), status: "pending", canEdit: true, canCancel: true },
    ];
    const opt042Goal = { id: "opt042-g1", title: "输入区叠层", objective: "验证附属条零露字", status: "active", startedAtMs: Date.now() - 60000 };
    const opt042Approval = [
      { id: "opt042-ap1", kind: "command", title: "执行命令", description: "需要确认后执行。", command: "npm run build", cwd: "/tmp/demo" },
    ];
    const opt042Metrics = {
      turnCount: 12,
      steps: 36,
      turnTokens: 46912,
      inputTokens: 123456,
      outputTokens: 23456,
      cachedInputTokens: 100000,
      totalTokens: 146912,
      reasoningOutputTokens: 1200,
      tokensPerSecond: 45.6,
      firstTokenMs: 1200,
      durationMs: 65000,
    };

    const setDevice = async ({ width, height, mobile = false }) => {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await cdp.send("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 1 } : { enabled: false });
      await waitForPageCondition(cdp, `window.innerWidth === ${width} && window.innerHeight === ${height}`, { timeoutMs: 4000 });
      await waitFrames(2);
    };

    const setupOpt042Surface = async ({ mobile = false, paneKind = "main", sideWidth = 260, streaming = false } = {}) => {
      await cdp.eval(`window.__t1.resetFixture()`);
      await cdp.eval(`document.documentElement.style.removeProperty("--safe-area-bottom")`);
      await setDevice(mobile ? { width: 390, height: 844, mobile: true } : { width: 1280, height: 960, mobile: false });
      await cdp.eval(
        `window.__t1.setPaneKind(${JSON.stringify(paneKind)}); window.__t1.setMobileShell(${JSON.stringify(mobile)}); window.__t1.setSideWidth(${sideWidth}); window.__t1.setIsStreaming(${JSON.stringify(streaming)}); window.__t1.setComposerText(""); window.__t1.setDockExtra({})`,
      );
      await waitForPageCondition(
        cdp,
        `Boolean(document.querySelector('.conversation-pane [role="log"] [data-index]') && document.querySelector('[data-role="composer-area"]'))`,
        {
          timeoutMs: 6000,
        },
      );
      await waitFrames(4);
    };

    const runDockPhases = async ({ mode, mobile, streaming }) => {
      await setupOpt042Surface({ mobile, streaming });
      if (streaming) {
        for (let k = 0; k < 3; k += 1) {
          await cdp.eval(`window.__t1.appendStreamingChunk(${JSON.stringify(`\n执行中流式增量 ${k + 1}。`)})`);
          await new Promise(r => setTimeout(r, 70));
        }
        await waitFrames(4);
      }
      if (mode === "reading") {
        await cdp.eval(`(() => {
          const s = document.querySelector('.conversation-pane [role="log"]');
          const ctrl = window.__t1.getScrollAnchor();
          ctrl?.onUserScrollIntent?.("up");
          s.scrollTop = Math.max(0, s.scrollHeight - s.clientHeight - 1200);
          s.dispatchEvent(new Event("scroll", { bubbles: false }));
        })()`);
        await waitFrames(4);
      } else {
        await cdp.eval(`(() => {
          const s = document.querySelector('.conversation-pane [role="log"]');
          s.scrollTop = s.scrollHeight;
          s.dispatchEvent(new Event("scroll", { bubbles: false }));
          window.__t1.getScrollAnchor()?.jumpToBottom?.();
        })()`);
        await waitFrames(4);
      }
      const readingIndex =
        mode === "reading"
          ? await cdp.eval(`(() => {
              const s = document.querySelector('.conversation-pane [role="log"]'), sr = s.getBoundingClientRect();
              const hit = [...s.querySelectorAll("[data-index]")].find(e => e.getBoundingClientRect().bottom > sr.top + 1);
              return hit ? hit.dataset.index : null;
            })()`)
          : null;

      const baselineState = await cdp.eval(`(() => {
        const pane = document.querySelector(".conversation-pane");
        const messages = pane.querySelector(":scope > .messages");
        return { overlay: pane.dataset.dockOverlay ?? "", messagesHeight: Math.round(messages.getBoundingClientRect().height) };
      })()`);
      assert.equal(baselineState.overlay, "true", `OPT-042 ${mode}/${mobile ? "mobile" : "pc"} 初始单卡片态必须为叠层`);

      await cdp.eval(`(() => {
        const pane = document.querySelector(".conversation-pane");
        window.__opt042Mutated = false;
        window.__opt042Observer?.disconnect();
        window.__opt042Observer = new MutationObserver(() => { window.__opt042Mutated = true; });
        window.__opt042Observer.observe(pane, { childList: true, characterData: true, subtree: true });
        const measure = () => {
          const s = pane.querySelector('[role="log"]');
          if (${JSON.stringify(readingIndex)} !== null) {
            const row = s.querySelector('[data-index="${readingIndex}"]');
            return row ? row.getBoundingClientRect().top - s.getBoundingClientRect().top : NaN;
          }
          const rows = [...s.querySelectorAll("[data-index]")];
          const last = rows.reduce((m, e) => (Number(e.dataset.index) > Number(m.dataset.index) ? e : m));
          return pane.querySelector('[data-role="composer-area"]').getBoundingClientRect().top - last.getBoundingClientRect().bottom;
        };
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          if (!window.__opt042Samples || window.__opt042Mutated) return;
          window.__opt042Samples.push(Math.round(measure() * 10) / 10);
        };
        window.__opt042Running = true;
        const loop = () => {
          if (!window.__opt042Running) return;
          window.__opt042Mutated = false;
          ch.port2.postMessage(0);
          requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
      })()`);

      const phaseDefs = [
        [
          "换行8行再清空",
          [
            [`window.__t1.setComposerText("第 1 行")`, "true", true],
            [`window.__t1.setComposerText(${JSON.stringify(opt042Lines)})`, "true", true],
            [`window.__t1.setComposerText("")`, "true", true],
          ],
        ],
        [
          "排队出现再清空",
          [
            [`window.__t1.setDockExtra({ queuedMessages: ${JSON.stringify(opt042Queued)} })`, mobile ? "true" : "false", false],
            [`window.__t1.setDockExtra({})`, "true", false],
          ],
        ],
        [
          "审批弹出再处理",
          [
            [`window.__t1.setDockExtra({ approvals: ${JSON.stringify(opt042Approval)} })`, "false", false],
            [`window.__t1.setDockExtra({})`, "true", false],
          ],
        ],
      ];

      const summary = {};
      try {
        for (const [phaseName, steps] of phaseDefs) {
          await cdp.eval(`window.__opt042Samples = []`);
          for (let round = 0; round < 2; round += 1) {
            for (const [expr, expectedOverlay, checkMessagesHeight] of steps) {
              await cdp.eval(expr);
              await new Promise(r => setTimeout(r, 240));
              const snap = await cdp.eval(`(() => {
              const pane = document.querySelector(".conversation-pane");
              const messages = pane.querySelector(":scope > .messages");
              return {
                overlay: pane.dataset.dockOverlay ?? "",
                messagesHeight: Math.round(messages.getBoundingClientRect().height),
                autoFollow: window.__t1.getScrollAnchor()?.getState?.().autoFollow ?? null,
                shrinkBufferPx: window.__t1.getScrollAnchor()?.getState?.().shrinkBufferPx ?? -1,
              };
            })()`);
              assert.equal(snap.overlay, expectedOverlay, `${phaseName} data-dock-overlay 应为 ${expectedOverlay}，实测 ${snap.overlay}`);
              if (checkMessagesHeight) {
                assert.ok(
                  Math.abs(snap.messagesHeight - baselineState.messagesHeight) <= 1,
                  `${phaseName} 叠层输入换行期间 .messages 高度不得变化（${baselineState.messagesHeight} vs ${snap.messagesHeight}）`,
                );
              }
              if (mode === "follow") {
                assert.equal(snap.autoFollow, true, `${phaseName} 贴底态必须保持 autoFollow=true`);
                assert.equal(snap.shrinkBufferPx, 0, `${phaseName} 贴底态不得残留收缩缓冲`);
              }
            }
          }
          const samples = await cdp.eval(`(() => { const out = window.__opt042Samples; window.__opt042Samples = null; return out; })()`);
          const span = Number((Math.max(...samples) - Math.min(...samples)).toFixed(2));
          summary[phaseName] = { frames: samples.length, span };
          assert.ok(samples.length >= 10, `${phaseName} 采样帧数不足: ${samples.length}`);
          assert.ok(samples.every(Number.isFinite) && span <= 1.5, `${phaseName} 逐帧位置变化超过 1.5px: ${JSON.stringify(summary[phaseName])}`);
        }
      } finally {
        await cdp.eval(`window.__opt042Running = false; window.__opt042Samples = null; window.__opt042Observer?.disconnect()`);
      }
      return summary;
    };

    await t.test("场景 A9（OPT-042 贴底逐帧不变式）：电脑与手机竖屏停底换行/排队/审批每帧间距变化 <= 1.5px 且零多余空白", async () => {
      const pcIdle = await runDockPhases({ mode: "follow", mobile: false, streaming: false });
      const pcStreaming = await runDockPhases({ mode: "follow", mobile: false, streaming: true });
      const mobileStreaming = await runDockPhases({ mode: "follow", mobile: true, streaming: true });
      console.log(`[T1] A9-opt042-follow: ${JSON.stringify({ pcIdle, pcStreaming, mobileStreaming })}`);
    });

    await t.test("场景 A10（OPT-042 翻历史逐帧不变式）：电脑与手机竖屏翻历史换行/排队/审批阅读行位移 <= 1.5px", async () => {
      const pcReading = await runDockPhases({ mode: "reading", mobile: false, streaming: false });
      const mobileReading = await runDockPhases({ mode: "reading", mobile: true, streaming: false });
      console.log(`[T1] A10-opt042-reading: ${JSON.stringify({ pcReading, mobileReading })}`);
    });

    await t.test("场景 A11（OPT-042 裁切线与安全区不变式）：安全区 0/20/34px 与侧边统计栏下正文底边恒距输入卡片底边 24px", async () => {
      const readCutline = () =>
        cdp.eval(`(() => {
          const pane = document.querySelector(".conversation-pane");
          const s = pane.querySelector('[role="log"]');
          const f = pane.querySelector("form.composer");
          const a = pane.querySelector('[data-role="composer-area"]');
          const rows = [...s.querySelectorAll("[data-index]")];
          const last = rows.reduce((m, e) => (Number(e.dataset.index) > Number(m.dataset.index) ? e : m));
          return {
            overlay: pane.dataset.dockOverlay ?? "",
            cutPx: Math.round(f.getBoundingClientRect().bottom - s.getBoundingClientRect().bottom),
            gap: Math.round((a.getBoundingClientRect().top - last.getBoundingClientRect().bottom) * 10) / 10,
            autoFollow: window.__t1.getScrollAnchor()?.getState?.().autoFollow ?? null,
          };
        })()`);

      for (const mobile of [true, false]) {
        await setupOpt042Surface({ mobile });
        await cdp.eval(`(() => {
          const s = document.querySelector('.conversation-pane [role="log"]');
          s.scrollTop = s.scrollHeight;
          s.dispatchEvent(new Event("scroll", { bubbles: false }));
          window.__t1.getScrollAnchor()?.jumpToBottom?.();
        })()`);
        await waitFrames(4);
        const snapshots = [];
        for (const safeArea of ["34px", "0px", "20px", "0px"]) {
          await cdp.eval(`document.documentElement.style.setProperty("--safe-area-bottom", ${JSON.stringify(safeArea)})`);
          await new Promise(r => setTimeout(r, 240));
          const snap = await readCutline();
          snapshots.push({ safeArea, ...snap });
          assert.equal(snap.overlay, "true", `A11 ${mobile ? "mobile" : "pc"} safeArea=${safeArea} 必须为叠层`);
          assert.ok(Math.abs(snap.cutPx - 24) <= 1, `A11 ${mobile ? "mobile" : "pc"} safeArea=${safeArea} 裁切线应距卡片底边 24px，实测 ${snap.cutPx}px`);
          assert.equal(snap.autoFollow, true, `A11 safeArea=${safeArea} 必须维持跟底`);
        }
        const gaps = snapshots.map(s => s.gap);
        assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 1.5, `A11 安全区变化前后末行间距不得抖动: ${JSON.stringify(snapshots)}`);
      }

      // 侧边会话统计栏 + 多行草稿裁切线校验
      await setupOpt042Surface({ mobile: false, paneKind: "side", sideWidth: 240 });
      await cdp.eval(`window.__t1.setDockExtra({ composerMetrics: ${JSON.stringify(opt042Metrics)} })`);
      await new Promise(r => setTimeout(r, 240));
      const sideWithMetrics = await readCutline();
      await cdp.eval(`window.__t1.setComposerText(${JSON.stringify(opt042Lines)})`);
      await new Promise(r => setTimeout(r, 240));
      const sideMultiline = await readCutline();
      assert.equal(sideWithMetrics.overlay, "true");
      assert.ok(Math.abs(sideWithMetrics.cutPx - 24) <= 1, `A11 侧边有统计栏裁切线应为 24px，实测 ${sideWithMetrics.cutPx}px`);
      assert.ok(Math.abs(sideMultiline.cutPx - 24) <= 1, `A11 侧边多行草稿裁切线应为 24px，实测 ${sideMultiline.cutPx}px`);
      assert.ok(Math.abs(sideWithMetrics.gap - sideMultiline.gap) <= 1.5, "A11 侧边多行草稿不得引起末行间距跳动");
      console.log(`[T1] A11-opt042-cutline: ${JSON.stringify({ sideWithMetrics, sideMultiline })}`);
    });

    await t.test("场景 A12（OPT-042 手机竖屏附属条叠层与零露字不变式）：排队/定时/目标卡左右齐正文且底部垫入卡片防圆角露字", async () => {
      await setupOpt042Surface({ mobile: true });
      const cases = [
        ["只有排队", { queuedMessages: opt042Queued }],
        ["只有定时", { scheduledMessages: opt042Scheduled }],
        ["只有目标", { activeGoal: opt042Goal }],
        ["排队+定时+目标", { queuedMessages: opt042Queued, scheduledMessages: opt042Scheduled, activeGoal: opt042Goal }],
      ];
      const out = [];
      try {
        for (const [label, extra] of cases) {
          await cdp.eval(`window.__t1.setDockExtra(${JSON.stringify(extra)})`);
          await new Promise(r => setTimeout(r, 260));
          const geom = await cdp.eval(`(() => {
            const pane = document.querySelector(".conversation-pane");
            const form = pane.querySelector("form.composer");
            const scroller = pane.querySelector('[role="log"]');
            const ctx = pane.querySelector('[data-role="composer-area"] .composer-context');
            // 阶段 3.6（UI-040）：已移除独立 .goal-dock-slot，主会话目标卡融合进单层 .composer-context 内。
            const legacyGoalSlot = pane.querySelector(".goal-dock-slot");
            const goalRegion = ctx?.querySelector('[role="region"][aria-label="会话目标"]') ?? null;
            const goalCard = ctx?.querySelector('[data-role="goal-banner-card"]') ?? null;
            const prevBar = goalRegion?.previousElementSibling ?? null;
            const pr = pane.getBoundingClientRect();
            const fr = form.getBoundingClientRect();
            const sStyle = getComputedStyle(scroller);
            const bodyLeft = pr.left + (parseFloat(sStyle.paddingLeft) || 18);
            const bodyRight = pr.right - (parseFloat(sStyle.paddingRight) || 18);
            const ctxRect = ctx ? ctx.getBoundingClientRect() : null;
            const goalStyle = goalCard ? getComputedStyle(goalCard) : null;
            return {
              overlay: pane.dataset.dockOverlay ?? "",
              collapse: pane.dataset.scrollCollapse ?? "",
              hasLegacyGoalSlot: Boolean(legacyGoalSlot),
              hasGoalCardInContext: Boolean(goalCard),
              bodyLeft: Math.round(bodyLeft),
              bodyRight: Math.round(bodyRight),
              maxLeft: ctxRect ? Math.round(ctxRect.left) : 9999,
              minRight: ctxRect ? Math.round(ctxRect.right) : 0,
              overlapIntoCardPx: ctxRect ? Math.round((ctxRect.bottom - fr.top) * 10) / 10 : -999,
              seamGapPx:
                prevBar && goalRegion
                  ? Math.round((goalRegion.getBoundingClientRect().top - prevBar.getBoundingClientRect().bottom) * 10) / 10
                  : 0,
              goalTopRadius: goalStyle ? [goalStyle.borderTopLeftRadius, goalStyle.borderTopRightRadius] : null,
            };
          })()`);
          out.push({ label, ...geom });
          assert.equal(geom.overlay, "true", `A12 手机竖屏主会话 [${label}] 必须保持叠层`);
          assert.equal(geom.collapse, "enabled", `A12 手机竖屏主会话 [${label}] 必须保持可收放`);
          assert.equal(geom.hasLegacyGoalSlot, false, `A12 [${label}] UI-040 后不得再渲染已移除的 .goal-dock-slot`);
          if (label.includes("目标")) {
            assert.equal(geom.hasGoalCardInContext, true, `A12 [${label}] 目标卡必须融合进单层 .composer-context`);
          }
          assert.ok(geom.maxLeft <= geom.bodyLeft + 0.5, `A12 [${label}] 附属条左缘 (${geom.maxLeft}) 必须覆盖正文左缘 (${geom.bodyLeft})`);
          assert.ok(geom.minRight >= geom.bodyRight - 0.5, `A12 [${label}] 附属条右缘 (${geom.minRight}) 必须覆盖正文右缘 (${geom.bodyRight})`);
          assert.ok(geom.overlapIntoCardPx >= 4, `A12 [${label}] 附属条底边须伸入输入卡片后方 >=4px 填平圆角缝隙，实测 ${geom.overlapIntoCardPx}px`);
          if (label === "排队+定时+目标") {
            assert.ok(geom.seamGapPx <= 1, `A12 排队/定时条与单层融合目标卡之间不得留缝隙，实测 ${geom.seamGapPx}px`);
            assert.deepEqual(geom.goalTopRadius, ["0px", "0px"], "A12 单层融合目标卡上两角必须保持直角无缝衔接");
          }
        }
        console.log(`[T1] A12-opt042-mobile-aux: ${JSON.stringify(out)}`);
      } finally {
        await setupOpt042Surface({ mobile: false });
      }
    });

    const runtimeErrors = await cdp.eval(`window.__t1.getRuntimeErrors()`);
    assert.deepEqual(runtimeErrors, [], `页面运行期不得出现未捕获异常: ${runtimeErrors.join("; ")}`);
    assert.deepEqual(consoleErrors, [], `控制台不得出现错误: ${consoleErrors.join("; ")}`);
    assert.deepEqual(cdp.exceptions, [], `CDP 未捕获异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    if (cdp) {
      try {
        await cdp.close();
      } catch {}
    }
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
    try {
      await server.close();
    } catch {}
  }
});
