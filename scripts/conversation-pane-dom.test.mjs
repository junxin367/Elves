// 真实无头 Chromium 浏览器端到端验收：会话正文（Conversation 域）全量组件与视图回归
// 覆盖：
// 1. 用户消息严格四层独立兄弟顺序（图片/视频 → 文件胶囊 → 静态引用条 → 正文气泡）与 MediaLightbox（PC 1280×860 & 手机 390×844）；
// 2. Antigravity 排除 Fork、Codex 启用 Fork、消息底栏（UI-003）与 AGY-011 子智能体 20 套独立几何图形；
// 3. W-28 ElicitationFormCard 零原生 date/datetime-local、统一复用 @elves/ui DateTimePicker 与三实例推荐标记拆分；
// 4. OPT-023 三段式问答卡片（无暂停按钮/手机横滑/自动推进）、ApprovalDock 三态停靠（38px 胶囊）与 T-D6 计算样式全量校验；
// 5. Antigravity 双层运行中引导（pendingSteering 原地晋升）与 MessageEditInline（AGY 回退提示 / /goal+引用互斥 / 纯媒体允许重发）；
// 6. GoalBannerCard 多面板共享单一定时器调度器与 TranscriptEventLine（目标完成/取消/压缩/UI-004/pinnableTooltip 切换）；
// 7. UserMessageNavRail 全部 20 项视图与交互行为（门槛/300ms 钳位/波浪梯度/书签隔离/产出芯片/远端 AbortSignal/503 重试/拖扫防误载/键盘避让）；
// 8. VirtualizedTranscript + ConversationPane 虚拟切片、空态 4:6 舞台、250ms 滚轮保护、DETACHED 抑制已读、压缩横幅与多面板同屏隔离。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { buildVirtualWorkspaceFixtureRoutes } from "./fixtures/logic-parity-test-helpers.mjs";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { DEFAULT_HARNESS_MIME_TYPES, serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import { findAstNodes, findJsxOpenings, getJsxAttr, getMemberPath, parseTsxFile, unwrapTsExpr, walkAst } from "./harness-ast.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets", "harness");
const WORKSPACE_ROOT = path.join(REPO_ROOT, "apps", "elves-workspace");
const UI_SRC_ROOT = path.join(REPO_ROOT, "packages", "elves-ui", "src");

const VIRTUAL_ENTRY_ID = "\0virtual:conversation-pane-dom-entry.tsx";
const VIRTUAL_ENTRY_CODE = `
import "@/styles/workspace-app.css";
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button, DateTimePicker, TooltipProvider } from "@elves/ui";
import { createComposerCatalogController } from "@/workspace/runtime/composerCatalogController";
import { readModelCatalogForInstance } from "@/protocol/composer/model-catalog";
import { dispatchOpenSideSession } from "@/workspace/runtime/sidePresenceManager";
import { resolveComposerReasoningEffortOptions } from "@/workspace/conversation/composerModel";
import { handleDesktopReaderEscape } from "@/workspace/reader/readerInteractionModels";
import { createComposerController } from "@/workspace/runtime/composerController";
import { createApprovalController } from "@/workspace/runtime/approvalController";
import { ConversationPane } from "@/workspace/conversation/ConversationPane";
import { QuoteSelectionToolbar } from "@/workspace/conversation/QuoteSelectionToolbar";
import { MessageActionBar } from "@/workspace/conversation/UserMessageLayers";
import { installQuoteOverflowObserver } from "@/workspace/conversation/quoteOverflowObserver";
import { resolveDockStageActionGuards } from "@/workspace/conversation/ConversationDockStage";
import * as ConvPaneMod from "@/workspace/conversation/ConversationPane";
import { enhanceMessageInlineQuotes, reconcileHtmlBlockPreservingMedia } from "@/engines/markdown/MarkdownView";
import { enhanceInlineQuoteElements } from "@/workspace/conversation/StaticUserQuotesBar";
import { ActivityGroup, readActivityGroupUiCache } from "@/workspace/conversation/ActivityGroup";
import { ACTIVITY_DWELL_MS, nowTimestampMs } from "@/workspace/conversation/activityStreamModel";
import { ApprovalDock } from "@/workspace/conversation/ApprovalDock";
import { ComposerChipsBar } from "@/workspace/conversation/ComposerChipsBar";
import { ElicitationFormCard, splitQuestionOptionDisplay } from "@/workspace/conversation/ElicitationFormCard";
import {
  GoalBannerCard,
  TranscriptEventLine,
  buildTranscriptEventPresentation,
  createGoalLiveTimerScheduler,
} from "@/workspace/conversation/GoalBannerCard";
import { MessageEditInline } from "@/workspace/conversation/MessageEditInline";
import { createProseMirrorPromptEditor } from "@/workspace/conversation/prosemirrorPromptBridge";
import {
  EditedFilesSummaryCard,
  SUBAGENT_VARIANT_COLORS,
  SubagentCard,
  ToolCallDetailCard,
  TurnErrorNotice,
  hashSubagentVariant,
} from "@/workspace/conversation/MessageItemViews";
import { CommandShellBlock, GenericToolOutputBody } from "@/workspace/conversation/ToolOutputViews";
import { SideSessionView } from "@/workspace/reader/SideSessionView";
import { createSidePresenceManager } from "@/workspace/runtime/sidePresenceManager";
import { createReceiptStore, createSidebarStore, createThreadLiveStore } from "@/stores";
import { createEmptyComposerDraft, useComposerDraftStore } from "@/stores/composerDraftStore";
import { UserMessageNavRail, resolveNavScrollBehavior } from "@/workspace/conversation/UserMessageNavRail";
import * as NavRailMod from "@/workspace/conversation/UserMessageNavRail";
import { createConversationPaneIdentity } from "@/workspace/conversation/conversationModel";
import { WorkspaceReader } from "@/workspace/reader/WorkspaceReader";
import { createReaderStore, useReaderStore } from "@/workspace/reader/readerStore";
import { createConversationController } from "@/workspace/runtime/conversationController";
import { createWorkspaceEventsBridge } from "@/workspace/runtime/eventsBridge";
import { workspaceStores } from "@/stores";
import {
  extractClaudeQuestionReplies,
  parseQuestionReplyEntries,
  projectTurnsToTranscript,
} from "@/workspace/workspaceViewProjectors";
import { WorkspaceSidebar } from "@/workspace/shell/WorkspaceSidebar";
import * as WorkspaceRootMod from "@/workspace/WorkspaceRootApp";
import { MarkdownView } from "@/engines/markdown";
import * as GoalStatusMod from "@/protocol/goal/status";
import * as GoalStateMod from "@/protocol/goal/state";
import { SESSION_STORE_SYNCING_ERROR_CODE } from "@/protocol/core/store";
import { VirtualizedTranscript, createTranscriptScrollSnapshotStore } from "@/engines/virtual/VirtualizedTranscript";
import { createPanelPushController } from "@/engines/panel/panelPushController";

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

const BASE_TS = Date.UTC(2026, 11, 15, 10, 30, 0);

function makePane(id: string, kind: "main" | "side" | "subagent", backend: "codex" | "claude" | "antigravity", threadId: string) {
  return createConversationPaneIdentity({
    paneId: id,
    paneKind: kind,
    backend,
    threadId,
    bindingEpoch: 1,
    readOnly: kind === "subagent",
  });
}

function buildTwentyVariantNames(): string[] {
  const names = new Array<string>(20).fill("");
  let found = 0;
  for (let i = 0; i < 800 && found < 20; i++) {
    const candidate = \`agent-probe-\${i}\`;
    const variant = hashSubagentVariant(candidate);
    if (!names[variant]) {
      names[variant] = candidate;
      found += 1;
    }
  }
  return names;
}

const TWENTY_VARIANT_NAMES = buildTwentyVariantNames();

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function SceneMainLayers() {
  const [forkLog, setForkLog] = useState<string[]>([]);
  const [subagentLog, setSubagentLog] = useState<string[]>([]);
  const [openedFiles, setOpenedFiles] = useState<string[]>([]);
  const [backend, setBackend] = useState<"codex" | "antigravity">("antigravity");

  const pane = useMemo(() => makePane("pane-main-1", "main", backend, "thread-main-1"), [backend]);

  const items = useMemo(
    () => [
      {
        id: "u-four-layers",
        turnId: "turn-1",
        role: "user" as const,
        text: "请结合核对四层消息顺序",
        createdAtMs: BASE_TS,
        media: [
          { id: "img-1", kind: "image" as const, url: TINY_PNG, alt: "截图样本", name: "sample.png" },
          { id: "vid-1", kind: "video" as const, url: "", posterUrl: TINY_PNG, name: "demo.mp4" },
        ],
        attachments: [
          { id: "att-1", kind: "file" as const, name: "design.md", path: "docs/design.md" },
        ],
        fileMentions: [
          { path: "src/app.ts", name: "app.ts" },
          { path: "src/extra.ts", name: "extra.ts" },
        ],
        quotes: [
          {
            id: "q-file",
            kind: "workspaceFile" as const,
            sourcePath: "src/app.ts",
            text: "export function boot() {}",
            preview: "export function boot() {}",
          },
          {
            id: "q-msg",
            kind: "message" as const,
            role: "assistant" as const,
            title: "AI 回复 · 上轮结论",
            text: "需要保留四层严格顺序并避免气泡外溢",
            preview: "需要保留四层严格顺序并避免气泡外溢",
          },
        ],
      },
      {
        id: "u-quote-only",
        turnId: "turn-2",
        role: "user" as const,
        text: "   ",
        createdAtMs: BASE_TS + 1000,
        quotes: [
          {
            id: "q-only",
            kind: "message" as const,
            role: "user" as const,
            text: "仅引用无文字正文时不得渲染空气泡",
            preview: "仅引用无文字正文时不得渲染空气泡",
          },
        ],
      },
      {
        id: "a-done",
        turnId: "turn-1",
        role: "assistant" as const,
        text: "已完成核对，支持按实例规则开放分支入口。",
        streaming: false,
        createdAtMs: BASE_TS + 5000,
      },
      {
        id: "a-streaming",
        turnId: "turn-3",
        role: "assistant" as const,
        text: "流式输出进行中，此时不应暴露分支入口。",
        streaming: true,
        createdAtMs: BASE_TS + 8000,
      },
    ],
    [],
  );

  React.useEffect(() => {
    (window as any).__sceneMain = {
      setBackend,
      getForkLog: () => forkLog,
      getSubagentLog: () => subagentLog,
      getOpenedFiles: () => openedFiles,
    };
  }, [forkLog, openedFiles, subagentLog]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div id="main-pane-host" style={{ height: 520, display: "flex", flexDirection: "column" }}>
        <ConversationPane
          pane={pane}
          items={items}
          onForkTurn={turnId => setForkLog(prev => [...prev, turnId])}
          onOpenFileLink={p => setOpenedFiles(prev => [...prev, p])}
        />
      </div>

      <div id="subagents-gallery" style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 8 }}>
        {TWENTY_VARIANT_NAMES.map((agentName, idx) => (
          <SubagentCard
            key={idx}
            subagent={{
              subagentId: \`sub-agent-variant-\${idx}\`,
              name: agentName,
              status: idx === 0 ? "running" : "completed",
            }}
            canOpenInSidePanel
            onOpenSubagent={id => setSubagentLog(prev => [...prev, \`main:\${id}\`])}
          />
        ))}
        <SubagentCard
          subagent={{
            subagentId: "sub-nested-blocked",
            name: "侧边嵌套禁点子智能体",
            status: "completed",
          }}
          canOpenInSidePanel={false}
          onOpenSubagent={id => setSubagentLog(prev => [...prev, \`side:\${id}\`])}
        />
      </div>

      <SceneFilePillAlign pane={pane} />
    </div>
  );
}

function SceneFilePillAlign({ pane }: { readonly pane: ReturnType<typeof makePane> }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!hostRef.current) return;
    return installQuoteOverflowObserver(hostRef.current);
  }, []);
  const wideItems = useMemo(
    () => [
      {
        id: "u-long-file-pill",
        turnId: "turn-pill-1",
        role: "user" as const,
        text: "",
        createdAtMs: BASE_TS,
        attachments: [
          {
            id: "att-long-1",
            kind: "file" as const,
            name: "codex-clipboard-94ab15a1-f00d-44fc-bd7c-c63c29f452a8.png",
            path: "C:/Users/junes/AppData/Local/Temp/codex-clipboard-94ab15a1-f00d-44fc-bd7c-c63c29f452a8.png",
          },
        ],
      },
      {
        id: "u-short-file-pill",
        turnId: "turn-pill-2",
        role: "user" as const,
        text: "短文件",
        createdAtMs: BASE_TS + 1000,
        attachments: [{ id: "att-short-1", kind: "file" as const, name: "short.txt", path: "docs/short.txt" }],
      },
      {
        id: "u-multi-file-overflow",
        turnId: "turn-pill-3",
        role: "user" as const,
        text: "多文件横滑",
        createdAtMs: BASE_TS + 2000,
        attachments: Array.from({ length: 6 }, (_, i) => ({
          id: \`att-multi-\${i}\`,
          kind: "file" as const,
          name: \`very-long-attachment-filename-sample-number-\${i}-abcdefghij.png\`,
          path: \`docs/very-long-attachment-filename-sample-number-\${i}-abcdefghij.png\`,
        })),
      },
    ],
    [],
  );
  const narrowItems = useMemo(
    () => [
      {
        id: "u-narrow-long-pill",
        turnId: "turn-narrow-1",
        role: "user" as const,
        text: "窄栏",
        createdAtMs: BASE_TS,
        attachments: [
          {
            id: "att-narrow-1",
            kind: "file" as const,
            name: "codex-clipboard-94ab15a1-f00d-44fc-bd7c-c63c29f452a8.png",
            path: "docs/codex-clipboard-94ab15a1-f00d-44fc-bd7c-c63c29f452a8.png",
          },
        ],
      },
    ],
    [],
  );
  const highlightItem = useMemo(
    () => ({
      id: "u-long-file-pill-highlight",
      turnId: "turn-pill-hl",
      role: "user" as const,
      text: "",
      createdAtMs: BASE_TS,
      attachments: [
        {
          id: "att-long-hl",
          kind: "file" as const,
          name: "codex-clipboard-94ab15a1-f00d-44fc-bd7c-c63c29f452a8.png",
          path: "C:/Users/junes/AppData/Local/Temp/codex-clipboard-94ab15a1-f00d-44fc-bd7c-c63c29f452a8.png",
        },
      ],
    }),
    [],
  );
  return (
    <div ref={hostRef} id="file-pill-align-host" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div id="file-pill-wide-host" style={{ width: 700, maxWidth: "100%", height: 520, display: "flex", flexDirection: "column" }}>
        <ConversationPane pane={pane} items={wideItems} />
      </div>
      <div id="file-pill-highlight-host" style={{ width: 700, maxWidth: "100%" }}>
        <ConvPaneMod.MessageRow item={highlightItem} pane={pane} isLastItem={false} isRunning={false} isHighlighted />
      </div>
      <div id="file-pill-narrow-host" style={{ width: 240, height: 220, display: "flex", flexDirection: "column" }}>
        <ConversationPane pane={pane} items={narrowItems} />
      </div>
    </div>
  );
}

function SceneApprovalsQuestions() {
  const [dockMode, setDockMode] = useState<"card" | "composer-focus" | "manual-collapse">("card");
  const [isMobile, setIsMobile] = useState(false);
  const [layerMode, setLayerMode] = useState<"multi-question" | "single-question" | "approval">("multi-question");
  const [submitted, setSubmitted] = useState<unknown[]>([]);
  const [cancelled, setCancelled] = useState<string[]>([]);
  const [approved, setApproved] = useState<string[]>([]);
  const [retryCount, setRetryCount] = useState(0);

  const multiQuestion = useMemo(
    () => ({
      id: "q-multi-1",
      title: "待回答：架构方案确认",
      intro: "item/tool/requestUserInput",
      questions: [
        {
          id: "q1",
          header: "构建方案",
          prompt: "选择默认打包工具？",
          required: true,
          options: [
            { id: "vite", label: "(Recommended) Vite 8 — 极速热更新与 Rolldown 引擎" },
            { id: "webpack", label: "Webpack 5 — 传统生态" },
          ],
          allowCustomInput: true,
        },
        {
          id: "q2",
          header: "主题模式",
          prompt: "选择默认主题（多选）",
          multiSelect: true,
          options: [
            { id: "dark", label: "深色主题（推荐）" },
            { id: "light", label: "浅色主题" },
          ],
          allowCustomInput: true,
        },
        {
          id: "q3",
          header: "发版渠道",
          prompt: "目标发布渠道？",
          options: [
            { id: "stable", label: "正式版" },
            { id: "beta", label: "测试版" },
          ],
        },
      ],
    }),
    [],
  );

  const singleQuestion = useMemo(
    () => ({
      id: "q-single-1",
      title: "单一确认题",
      questions: [
        {
          id: "sq1",
          prompt: "是否同步清理旧缓存？",
          options: [
            { id: "yes", label: "清理（推荐）" },
            { id: "no", label: "保留" },
          ],
        },
      ],
    }),
    [],
  );

  const approvalItem = useMemo(
    () => ({
      id: "apr-1",
      kind: "command" as const,
      title: "允许运行此命令？",
      description: "需要审批本次构建与回归测试命令",
      command: "npm run workspace:check -- --strict",
      parameters: [
        { name: "reasoningEffort", value: "xhigh" },
        { name: "cwd", value: "apps/elves-workspace" },
      ],
      allowAlways: true,
    }),
    [],
  );

  const effortDialogItem = useMemo(
    () => ({
      id: "apr-effort",
      kind: "native_dialog" as const,
      title: "切换思考深度",
      nativeDialog: {
        kind: "effort" as const,
        state: "waiting" as const,
        target: "xhigh",
        remoteSupported: true,
      },
    }),
    [],
  );

  React.useEffect(() => {
    (window as any).__sceneApprovals = {
      setDockMode,
      setIsMobile,
      setLayerMode,
      getDockMode: () => dockMode,
      getSubmitted: () => submitted,
      getCancelled: () => cancelled,
      getApproved: () => approved,
      getRetryCount: () => retryCount,
    };
  }, [approved, cancelled, dockMode, retryCount, submitted]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <ApprovalDock
        approvals={layerMode === "approval" ? [approvalItem] : layerMode === "effort-dialog" ? [effortDialogItem] : []}
        questions={layerMode === "multi-question" ? [multiQuestion] : layerMode === "single-question" ? [singleQuestion] : []}
        elicitations={[]}
        mode={dockMode}
        onModeChange={setDockMode}
        isMobileViewport={isMobile}
        onSubmitQuestion={payload => setSubmitted(prev => [...prev, payload])}
        onCancelQuestion={(reqId, kind) => setCancelled(prev => [...prev, \`\${reqId}:\${kind}\`])}
        onApproveDecision={(reqId, dec) => setApproved(prev => [...prev, \`\${reqId}:\${dec}\`])}
      />

      <div id="td6-audit-host" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <ActivityGroup
          groupId="act-1"
          running={false}
          durationMs={2450}
          defaultOpen
          steps={[
            { id: "st-1", kind: "thinking", title: "分析依赖关系", detail: "核对四个模块边界与状态机", status: "completed", durationMs: 1200 },
            { id: "st-2", kind: "command", title: "执行校验脚本", command: "node --test scripts/conversation-pane.test.mjs", detail: "13 passed", status: "completed", durationMs: 1250 },
          ]}
        />
        <ToolCallDetailCard
          itemId="tool-1"
          toolCall={{
            toolName: "run_command",
            title: "执行构建校验",
            status: "completed",
            command: "cargo check -p elves-harness",
            output: "Finished dev profile in 1.2s",
          }}
        />
        <EditedFilesSummaryCard
          files={[
            { path: "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx", additions: 42, deletions: 12 },
            { path: "apps/elves-workspace/src/workspace/conversation/ApprovalDock.tsx", additions: 10, deletions: 2 },
            { path: "apps/elves-workspace/src/workspace/conversation/QuestionDeckCard.tsx", additions: 8, deletions: 4 },
            { path: "apps/elves-workspace/src/workspace/conversation/ElicitationFormCard.tsx", additions: 20, deletions: 6 },
          ]}
        />
        <TurnErrorNotice
          error={{
            message: "已触发请求速率限制，请稍后重试。详情参见 https://status.openai.com/incidents/123",
            statusCode: 429,
            canRetry: true,
            details: ["Upstream 429 Too Many Requests"],
          }}
          backend="codex"
          onRetry={() => setRetryCount(c => c + 1)}
        />
      </div>
    </div>
  );
}

function SceneElicitationW28() {
  const [submitted, setSubmitted] = useState<unknown[]>([]);
  const request = useMemo(
    () => ({
      id: "elic-w28",
      serverName: "schedule-mcp",
      title: "配置发布窗口参数",
      message: "请补全目标发布日期、具体时间与环境偏好",
      requestedSchema: {
        type: "object",
        required: ["releaseDate", "windowAt", "env"],
        properties: {
          releaseDate: { type: "string", format: "date", title: "发布日期" },
          windowAt: { type: "string", format: "date-time", title: "执行时间" },
          env: {
            type: "string",
            title: "目标环境",
            oneOf: [
              { const: "prod", title: "(Recommended) 生产灰度 — 先放量 10%" },
              { const: "staging", title: "预发验证（推荐）" },
            ],
          },
          features: {
            type: "array",
            title: "附加开关",
            items: {
              anyOf: [
                { const: "canary", title: "金丝雀监测" },
                { const: "rollback", title: "自动回滚" },
              ],
            },
          },
          note: { type: "string", title: "备注说明" },
        },
      },
    }),
    [],
  );

  React.useEffect(() => {
    (window as any).__sceneW28 = {
      getSubmitted: () => submitted,
    };
  }, [submitted]);

  return (
    <div id="w28-host" style={{ maxWidth: 680 }}>
      <ElicitationFormCard
        request={request}
        onSubmit={payload => setSubmitted(prev => [...prev, payload])}
      />
    </div>
  );
}

function SceneAgySteeringEdit() {
  const [phase, setPhase] = useState<"steering" | "late-slow-step" | "promoted" | "after-reply">("steering");
  const [editSaveLog, setEditSaveLog] = useState<unknown[]>([]);
  const [editCancelCount, setEditCancelCount] = useState(0);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editProgressStage, setEditProgressStage] = useState("");
  const [editError, setEditError] = useState("");
  const [showAgyEditor, setShowAgyEditor] = useState(true);
  const [editOnboarding, setEditOnboarding] = useState<any>(null);
  const [onboardingDesktop, setOnboardingDesktop] = useState(true);
  const [onboardingLaunchCalls, setOnboardingLaunchCalls] = useState(0);
  const [mainQuotes] = useState(() => [{ id: "main-q-1", kind: "message" as const, text: "主输入框引用预览正文", preview: "主输入框引用预览正文" }]);

  const pane = useMemo(() => makePane("pane-agy-steer", "main", "antigravity", "thread-agy-steer"), []);

  const items = useMemo(() => {
    const base: any[] = [
      { id: "u-0", turnId: "t-0", role: "user", text: "帮我分析全仓构建慢的原因", createdAtMs: BASE_TS },
      { id: "a-0", turnId: "t-0", role: "assistant", text: "先扫描依赖树...", streaming: phase !== "after-reply", createdAtMs: BASE_TS + 1000 },
    ];
    if (phase === "late-slow-step" || phase === "promoted" || phase === "after-reply") {
      base.push({
        id: "a-slow",
        turnId: "t-0",
        role: "assistant",
        text: "慢步骤迟到正文：确认构建耗时主要来自未命中缓存。",
        streaming: phase === "late-slow-step",
        createdAtMs: BASE_TS + 2000,
      });
    }
    base.push({
      id: "u-steer",
      turnId: phase === "promoted" || phase === "after-reply" ? "t-1" : "t-0",
      role: "user",
      text: "顺便只关注 workspace 包的打包时间",
      pendingSteering: phase === "steering" || phase === "late-slow-step",
      createdAtMs: BASE_TS + 3000,
    });
    // 阶段 1 返工 F11：引导原地转正后由新一轮进行中思考占位（同 workspaceViewProjectors buildPendingThinkingActivityItem）无缝接替
    if (phase === "promoted") {
      base.push({
        id: "t-1:pending-thinking",
        role: "activity",
        text: "",
        turnId: "t-1",
        activityKey: "t-1:pending-thinking",
        activityGroupId: "t-1:pending-thinking",
        activitySteps: [],
        activityEntries: [],
        activityRunning: true,
        activityDurationMs: null,
        activityStartedAtMs: null,
        activityCollapsible: false,
        activityShowSummary: false,
        activitySummaryLabel: null,
        activityWorkCount: 0,
        activityDeferWorkingBelow: false,
        createdAtMs: BASE_TS + 3500,
      });
    }
    if (phase === "after-reply") {
      base.push({
        id: "a-steer-reply",
        turnId: "t-1",
        role: "assistant",
        text: "好的，已单独分析 workspace 包：Rolldown 耗时仅 1.1s。",
        streaming: false,
        createdAtMs: BASE_TS + 4000,
      });
    }
    return base;
  }, [phase]);

  const editableQuoteItem = useMemo(
    () => ({
      id: "edit-q-item",
      turnId: "t-edit-1",
      role: "user" as const,
      text: "原始提问",
      quotes: [{ id: "eq-1", kind: "message" as const, text: "待编辑引用内容", preview: "待编辑引用内容" }],
    }),
    [],
  );

  const editableMediaOnlyItem = useMemo(
    () => ({
      id: "edit-media-item",
      turnId: "t-edit-2",
      role: "user" as const,
      text: "",
      media: [{ id: "em-1", kind: "image" as const, url: TINY_PNG, alt: "附件图" }],
    }),
    [],
  );

  const editableRichTagsItem = useMemo(() => {
    const body = "用 $root-cause-analysis 排查 @src/app.ts @E:/projA/README.md 里的 「关键报错行」";
    const qStart = [...body.slice(0, body.indexOf("「关键报错行」"))].length;
    const qEnd = qStart + [..."「关键报错行」"].length;
    return {
      id: "edit-rich-tags-item",
      turnId: "t-edit-rich",
      role: "user" as const,
      text: body,
      quotes: [{ id: "rich-top-q1", kind: "file" as const, sourcePath: "src/config.ts", text: "export const ok = true;" }],
      inlineQuotes: [
        { id: "rich-iq-1", kind: "message" as const, placement: "inline" as const, text: "关键报错行", promptRange: [qStart, qEnd] as const, sourceMessageId: "m-src-1" },
      ],
      fileMentions: [{ path: "src/app.ts" }],
      skills: [{ name: "root-cause-analysis", path: "C:/skills/root-cause-analysis/SKILL.md", displayName: "根因分析" }],
    };
  }, []);

  const [richOpenedFiles, setRichOpenedFiles] = useState<string[]>([]);
  const [richSaveLog, setRichSaveLog] = useState<Array<Record<string, unknown>>>([]);
  const [showRichEditor, setShowRichEditor] = useState(true);

  React.useEffect(() => {
    (window as any).__sceneSteering = {
      setPhase,
      setEditSubmitting,
      setEditProgressStage,
      setEditError,
      setShowAgyEditor,
      setShowRichEditor,
      setEditOnboarding,
      setOnboardingDesktop,
      getEditSaveLog: () => editSaveLog,
      getRichOpenedFiles: () => richOpenedFiles,
      getRichSaveLog: () => richSaveLog,
      getEditCancelCount: () => editCancelCount,
      getOnboardingLaunchCalls: () => onboardingLaunchCalls,
    };
  }, [editSaveLog, richOpenedFiles, richSaveLog, editCancelCount, onboardingLaunchCalls]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div id="steer-pane-host" style={{ height: 520, display: "flex", flexDirection: "column" }}>
        <ConversationPane
          pane={pane}
          items={items}
          isStreaming={phase !== "after-reply"}
          confirmedRunning={phase !== "after-reply"}
        />
      </div>

      <div id="main-composer-quotes-host">
        <ComposerChipsBar
          fileMentions={[]}
          skills={[]}
          inlineQuotes={[]}
          quotes={mainQuotes}
          goalMode={false}
          scheduledAtMs={null}
          disabled={false}
        />
      </div>

      <div id="edit-agy-host">
        {showAgyEditor ? (
          <MessageEditInline
            item={editableQuoteItem}
            backend="antigravity"
            revertsFiles
            supportsHistoryEdit={false}
            submitting={editSubmitting}
            progressStage={editProgressStage}
            statusMessage={editError}
            isErrorStatus={Boolean(editError)}
            onboarding={editOnboarding}
            isDesktopClient={onboardingDesktop}
            supportsAgyOnboardingTerminal={onboardingDesktop}
            onClearError={() => setEditError("")}
            onLaunchOnboardingTerminal={() => setOnboardingLaunchCalls(c => c + 1)}
            onCopyOnboardingCommand={() => false}
            onSave={p => setEditSaveLog(prev => [...prev, { kind: "quote", text: p.text, quotes: p.quotes.length }])}
            onCancel={() => setEditCancelCount(c => c + 1)}
          />
        ) : null}
      </div>

      <div id="edit-media-only-host">
        <MessageEditInline
          item={editableMediaOnlyItem}
          backend="antigravity"
          supportsHistoryEdit
          onSave={p => setEditSaveLog(prev => [...prev, { kind: "media-only", text: p.text }])}
          onCancel={() => {}}
        />
      </div>

      <div id="edit-claude-media-host">
        <MessageEditInline
          item={editableMediaOnlyItem}
          backend="claude"
          supportsHistoryEdit
          selectedModel="claude-opus-5"
          threadModel="claude-sonnet-4"
          supportsMessageEditModelSettings={false}
          onSave={p => setEditSaveLog(prev => [...prev, { kind: "claude-media", text: p.text }])}
          onCancel={() => {}}
        />
      </div>

      <div id="edit-shortcut-host">
        <MessageEditInline
          item={{ id: "edit-shortcut-item", turnId: "t-edit-3", role: "user", text: "第一行" }}
          backend="codex"
          supportsHistoryEdit
          sendShortcut="enter"
          onSave={p => setEditSaveLog(prev => [...prev, { kind: "shortcut-desktop", text: p.text }])}
          onCancel={() => setEditCancelCount(c => c + 1)}
        />
      </div>

      <div id="edit-android-shortcut-host">
        <MessageEditInline
          item={{ id: "edit-android-item", turnId: "t-edit-4", role: "user", text: "安卓行" }}
          backend="codex"
          supportsHistoryEdit
          sendShortcut="enter"
          isAndroidContainer
          onSave={p => setEditSaveLog(prev => [...prev, { kind: "shortcut-android", text: p.text }])}
          onCancel={() => {}}
        />
      </div>

      <div id="edit-rich-tags-host" className="message-turn-item" style={{ contain: "layout style" }}>
        {showRichEditor ? (
          <MessageEditInline
            item={editableRichTagsItem}
            backend="codex"
            threadId="t-rich-codex"
            threadCwd="E:/proj"
            supportsHistoryEdit
            createPromptEditor={createProseMirrorPromptEditor}
            slashItems={[
              {
                id: "skill:root-cause-analysis",
                kind: "skill",
                name: "root-cause-analysis",
                displayName: "根因分析",
                path: "C:/skills/root-cause-analysis/SKILL.md",
                backend: "codex",
              },
              {
                id: "skill:deploy-helper",
                kind: "skill",
                name: "deploy-helper",
                displayName: "部署助手",
                path: "C:/skills/deploy-helper/SKILL.md",
                backend: "codex",
              },
              {
                id: "cmd:compact",
                kind: "command",
                name: "compact",
                displayName: "压缩上下文",
                backend: "codex",
              },
            ]}
            workspaceFiles={[
              { path: "src/app.ts", isDir: false },
              { path: "src/utils", isDir: true },
            ]}
            onOpenFileLink={filePath => setRichOpenedFiles(prev => [...prev, filePath])}
            onSave={p =>
              setRichSaveLog(prev => [
                ...prev,
                {
                  text: p.text,
                  quotes: p.quotes.length,
                  inlineQuotes: p.inlineQuotes.length,
                  skills: p.skills ?? null,
                },
              ])
            }
            onCancel={() => {}}
          />
        ) : null}
      </div>
    </div>
  );
}

function SceneGoalEvents() {
  const [enableTooltip, setEnableTooltip] = useState(true);
  const [codexOnline, setCodexOnline] = useState(true);
  const [tickNowMs, setTickNowMs] = useState(BASE_TS + 12500);
  const [goalActionLog, setGoalActionLog] = useState<string[]>([]);
  const intervalCallbacksRef = useRef<Array<() => void>>([]);
  const nowRef = useRef(tickNowMs);
  nowRef.current = tickNowMs;

  const scheduler = useMemo(
    () =>
      createGoalLiveTimerScheduler({
        nowFn: () => nowRef.current,
        setIntervalFn: (fn: () => void) => {
          intervalCallbacksRef.current.push(fn);
          return intervalCallbacksRef.current.length as unknown as ReturnType<typeof setInterval>;
        },
        clearIntervalFn: () => {
          intervalCallbacksRef.current = [];
        },
      }),
    [],
  );

  React.useEffect(() => {
    (window as any).__sceneGoal = {
      setEnableTooltip,
      setCodexOnline,
      advanceAndSync: (nextMs: number) => {
        nowRef.current = nextMs;
        setTickNowMs(nextMs);
        scheduler.sync(nextMs);
      },
      getIntervalCount: () => scheduler.getActiveIntervalCount(),
      getBindingCount: () => scheduler.getBindingCount(),
      getGoalActionLog: () => goalActionLog,
      buildTranscriptEventPresentation,
    };
  }, [goalActionLog, scheduler]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 720 }}>
      <div id="goal-events-host" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <TranscriptEventLine
          event={{
            id: "ev-goal-done",
            type: "goalCompleted",
            outcome: "completed",
            objective: "完成会话正文全量回归测试",
            completedAtMs: BASE_TS,
            durationMs: 65000,
            durationSource: "native",
            tokensUsed: 12800,
            iterations: 3,
          }}
          enableTooltip={enableTooltip}
        />
        <TranscriptEventLine
          event={{
            id: "ev-goal-cancel",
            type: "goalCompleted",
            outcome: "cancelled",
            reason: "用户手动取消",
          }}
        />
        <TranscriptEventLine
          event={{
            id: "ev-model-effort",
            type: "modelChanged",
            fromModel: "gpt-5.4",
            toModel: "gpt-5.4",
            fromEffort: "high",
            toEffort: "xhigh",
          }}
        />
        <TranscriptEventLine
          event={{
            id: "ev-claude-cmd",
            type: "claudeLocalCommand",
            command: "/status",
            via: "sdk",
          }}
        />
        <TranscriptEventLine
          event={{
            id: "ev-claude-recap",
            type: "claudeNotice",
            noticeKind: "recap",
            text: "已总结前 10 轮进度",
          }}
        />
      </div>

      <div id="goal-banners-host" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <GoalBannerCard
          paneId="pane-agy-goal"
          backend="antigravity"
          online
          scheduler={scheduler}
          goal={{
            status: "active",
            objective: "AGY 只读活跃目标计时",
            startedAtMs: BASE_TS,
            source: "antigravity",
          }}
          onCancel={() => setGoalActionLog(prev => [...prev, "agy-cancel"])}
        />
        <GoalBannerCard
          paneId="pane-codex-goal"
          backend="codex"
          online={codexOnline}
          scheduler={scheduler}
          goal={{
            status: "active",
            objective: "Codex 可控活跃目标计时",
            startedAtMs: BASE_TS,
            timeUsedSeconds: 10,
            updatedAt: BASE_TS,
          }}
          onPause={() => setGoalActionLog(prev => [...prev, "codex-pause"])}
          onCancel={() => setGoalActionLog(prev => [...prev, "codex-cancel"])}
        />
        <GoalBannerCard
          paneId="pane-recovery-only"
          backend="codex"
          online
          scheduler={scheduler}
          goal={null}
          recovery={{
            text: "上次目标提交结果待确认",
            canCheckReceipt: true,
            canReload: true,
          }}
          onCheckReceipt={() => setGoalActionLog(prev => [...prev, "check-receipt"])}
        />
      </div>
    </div>
  );
}

function SceneNavRail() {
  const storage = useMemo(() => createMemoryStorage(), []);
  const [leftGutterPx, setLeftGutterPx] = useState(64);
  const [isDesktopMain, setIsDesktopMain] = useState(true);
  const [ownerScope, setOwnerScope] = useState("scope-A");
  const [threadId, setThreadId] = useState("thread-nav-1");
  const [count, setCount] = useState(6);
  const [jumpMode, setJumpMode] = useState<"ok" | "not_found" | "503" | "hang">("ok");
  const [activeId, setActiveId] = useState<string>("u-3");
  const [virtualComposerMode, setVirtualComposerMode] = useState<"empty" | "multiline" | "queue" | "approval">("empty");
  const [virtualPaneHeight, setVirtualPaneHeight] = useState<number>(340);
  const [logs, setLogs] = useState<{
    beforeScroll: number;
    localJumps: string[];
    remoteJumps: Array<{ id: string; aborted: boolean }>;
    virtualScrolls: string[];
    notices: Array<{ msg: string; isError: boolean }>;
  }>({
    beforeScroll: 0,
    localJumps: [],
    remoteJumps: [],
    virtualScrolls: [],
    notices: [],
  });

  const remoteEntries = useMemo(() => {
    return Array.from({ length: count }, (_, idx) => {
      const ord = idx + 1;
      const isRemote = idx === 0 || idx === 1;
      return {
        id: \`nav-\${ord}\`,
        ordinal: ord,
        messageId: isRemote ? null : \`u-\${ord}\`,
        turnId: \`turn-\${ord}\`,
        turnSeq: ord,
        userPreview: \`第 \${ord} 条用户提问内容\`,
        replyPreview: ord === 3 ? "" : \`第 \${ord} 条助手回复摘要\`,
        loaded: !isRemote,
        mediaThumbs:
          ord === 4
            ? [
                { id: "m-img-1", kind: "image" as const, url: TINY_PNG, alt: "截图 1" },
                { id: "m-vid-2", kind: "video" as const, url: TINY_PNG, alt: "录屏 2" },
                { id: "m-img-3", kind: "image" as const, url: TINY_PNG, alt: "截图 3" },
              ]
            : [],
        artifacts:
          ord === 4
            ? [
                { label: "ConversationPane.tsx", kind: "file" as const },
                { label: "ApprovalDock.tsx", kind: "file" as const },
                { label: "GoalBannerCard.tsx", kind: "file" as const },
              ]
            : [],
        bookmarkKey: \`bm-\${ord}\`,
      };
    });
  }, [count]);

  const virtualPane = useMemo(
    () => createConversationPaneIdentity({ paneId: "nav-virtual-main", paneKind: "main", threadId: "thread-nav-virtual", backend: "codex" }),
    [],
  );
  const virtualItems = useMemo(
    () =>
      Array.from({ length: 60 }, (_, idx) => ({
        id: \`vmsg-\${idx}\`,
        turnId: \`vturn-\${Math.floor(idx / 2)}\`,
        role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: \`虚拟定位消息 #\${idx + 1}：用于验证屏外卸载消息通过左侧刻度与顶栏跳转定位真实滚回并高亮。\`,
        createdAtMs: BASE_TS + idx * 1000,
      })),
    [],
  );

  const abortTrackersRef = useRef<Array<{ id: string; signal: AbortSignal }>>([]);

  React.useEffect(() => {
    (window as any).__sceneNav = {
      setLeftGutterPx,
      setIsDesktopMain,
      setOwnerScope,
      setThreadId,
      setCount,
      setJumpMode,
      setActiveId,
      setVirtualComposerMode,
      setVirtualPaneHeight,
      getLogs: () => logs,
      getAbortStates: () => abortTrackersRef.current.map(item => ({ id: item.id, aborted: item.signal.aborted })),
      resolveNavScrollBehavior,
    };
  }, [logs]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
        <div id="nav-rail-host" style={{ position: "relative", width: 320, height: 420, paddingLeft: 12 }}>
          <UserMessageNavRail
            items={[]}
            remoteEntries={remoteEntries}
            leftGutterPx={leftGutterPx}
            isDesktopMain={isDesktopMain}
            ownerScope={ownerScope}
            threadId={threadId}
            activeMessageId={activeId}
            hoverDelayMs={150}
            storage={storage}
            onBeforeScrollNavigate={() => setLogs(prev => ({ ...prev, beforeScroll: prev.beforeScroll + 1 }))}
            onJumpToMessage={messageId => {
              setActiveId(messageId);
              setLogs(prev => ({ ...prev, localJumps: [...prev.localJumps, messageId] }));
            }}
            onScrollToVirtualTurn={entry => {
              setLogs(prev => ({ ...prev, virtualScrolls: [...prev.virtualScrolls, entry.id] }));
            }}
            onJumpToRemoteTurn={(entry, { signal }) => {
              const record = { id: entry.id, signal };
              abortTrackersRef.current.push(record);
              setLogs(prev => ({ ...prev, remoteJumps: [...prev.remoteJumps, { id: entry.id, aborted: signal.aborted }] }));
              if (jumpMode === "hang") {
                return new Promise(resolve => {
                  signal.addEventListener("abort", () => resolve({ ok: false, reason: "aborted" }), { once: true });
                });
              }
              if (jumpMode === "not_found") {
                return Promise.resolve({ ok: false, reason: "not_found_or_unavailable" });
              }
              if (jumpMode === "503") {
                return Promise.resolve({
                  ok: false,
                  code: 503,
                  errorCode: "sessionStoreSyncing",
                  message: "会话存储正在同步，请稍后重试。",
                });
              }
              return Promise.resolve({ ok: true, turnId: entry.turnId, messageId: \`u-\${entry.ordinal}\` });
            }}
          />
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <input id="nav-block-input" type="text" defaultValue="输入框避让" />
          <div className="workspace-reader">
            <button id="nav-block-reader-btn" type="button">右侧阅读器按钮</button>
          </div>
          <button id="nav-normal-focus-btn" type="button">普通焦点按钮</button>
        </div>
      </div>

      <div id="nav-virtual-pane-host" style={{ width: 1120, height: virtualPaneHeight, display: "flex", border: "1px solid var(--line)" }}>
        <ConversationPane
          pane={virtualPane}
          items={virtualItems}
          windowMode="live_tail"
          connected
          isMobileViewport={false}
          isAndroidContainer={false}
          showUserMessageNavRail
          composerText={
            virtualComposerMode === "empty"
              ? ""
              : Array.from({ length: 10 }, (_, idx) => \`多行输入测试内容第 \${idx + 1} 行，用于验证会话导航位置固定\`).join("\\n")
          }
          queuedMessages={
            virtualComposerMode === "queue" || virtualComposerMode === "approval"
              ? [
                  { id: "q-nav-1", text: "排队消息 1：验证排队栏出现后导航不上移", status: "queued" },
                  { id: "q-nav-2", text: "排队消息 2：验证排队栏增高后导航不上移", status: "queued" },
                ]
              : undefined
          }
          approvals={
            virtualComposerMode === "approval"
              ? [
                  {
                    id: "appr-nav-1",
                    kind: "command",
                    title: "运行检查命令",
                    command: "node --version",
                    cwd: "/tmp/demo",
                  },
                ]
              : undefined
          }
        />
      </div>
    </div>
  );
}

function SceneVirtualMultiPane() {
  const [windowMode, setWindowMode] = useState<"live_tail" | "detached">("live_tail");
  const [isStreaming, setIsStreaming] = useState(true);
  const [showEmpty, setShowEmpty] = useState(true);
  const [compactionState, setCompactionState] = useState<any>({ state: "running" });
  const [markReadLog, setMarkReadLog] = useState<string[]>([]);
  const [returnLatestCount, setReturnLatestCount] = useState(0);
  const [autoFollowLog, setAutoFollowLog] = useState<boolean[]>([]);

  const longItems = useMemo(
    () =>
      Array.from({ length: 120 }, (_, idx) => ({
        id: \`msg-\${idx}\`,
        turnId: \`turn-\${Math.floor(idx / 2)}\`,
        role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: \`第 \${idx + 1} 条会话正文内容，用于验证虚拟列表窗口切片、锚点稳定性与滚轮退出跟底。\`,
        createdAtMs: BASE_TS + idx * 1000,
      })),
    [],
  );

  const mainPane = useMemo(() => makePane("vp-main", "main", "codex", "thread-vp-main"), []);
  const sidePane = useMemo(() => makePane("vp-side", "side", "claude", "thread-vp-side"), []);
  const subPane = useMemo(() => makePane("vp-sub", "subagent", "codex", "thread-vp-sub"), []);

  React.useEffect(() => {
    (window as any).__sceneVirtual = {
      setWindowMode,
      setIsStreaming,
      setShowEmpty,
      setCompactionState,
      getMarkReadLog: () => markReadLog,
      getReturnLatestCount: () => returnLatestCount,
      getAutoFollowLog: () => autoFollowLog,
    };
  }, [autoFollowLog, markReadLog, returnLatestCount]);

  const handleMarkRead = useCallback((tid: string) => {
    setMarkReadLog(prev => [...prev, tid]);
  }, []);
  const handleReturnToLatest = useCallback(() => {
    setReturnLatestCount(c => c + 1);
  }, []);
  const handleAutoFollowChange = useCallback((v: boolean) => {
    setAutoFollowLog(prev => [...prev, v]);
  }, []);

  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 260px 260px", gap: 12, height: 560 }}>
      <div id="vp-main-host" style={{ height: 560, display: "flex", flexDirection: "column", minWidth: 0 }}>
        <ConversationPane
          pane={mainPane}
          items={showEmpty ? [] : longItems}
          windowMode={windowMode}
          isStreaming={isStreaming}
          confirmedRunning={isStreaming}
          compactionState={compactionState}
          onMarkRead={handleMarkRead}
          onReturnToLatest={handleReturnToLatest}
          onAutoFollowChange={handleAutoFollowChange}
        />
      </div>
      <div id="vp-side-host" style={{ height: 560, display: "flex", flexDirection: "column", minWidth: 0 }}>
        <ConversationPane
          pane={sidePane}
          items={[{ id: "side-u1", turnId: "st-1", role: "user", text: "侧边独立会话内容" }]}
        />
      </div>
      <div id="vp-sub-host" style={{ height: 560, display: "flex", flexDirection: "column", minWidth: 0 }}>
        <ConversationPane
          pane={subPane}
          instanceDisplayName="Codex-主实例"
          items={[{ id: "sub-a1", turnId: "sub-t1", role: "assistant", text: "只读子智能体输出内容" }]}
        />
      </div>
    </div>
  );
}

function SceneLpkTranscript02() {
  const [steerState, setSteerState] = useState<{
    turn: any;
    active: boolean;
    compacting: boolean;
    approvals: any[];
    activeFlags: string[];
  }>(() => ({
    turn: {
      id: "turn-1",
      status: "inProgress",
      turnStartedAtMs: Date.now() - 12000,
      items: [
        { id: "u0", type: "userMessage", content: [{ type: "text", text: "原始问题" }] },
        { id: "t1", type: "reasoning", status: "inProgress", content: ["慢步骤长推理"] },
        { id: "turn-1-steer-q1", type: "userMessage", pendingSteering: true, content: [{ type: "text", text: "新会话也要放到前面" }] },
      ],
    },
    active: true,
    compacting: false,
    approvals: [],
    activeFlags: [],
  }));

  const steerPane = useMemo(() => makePane("pane-lp0051", "main", "antigravity", "thread-lp0051"), []);
  const steerItems = useMemo(
    () =>
      projectTurnsToTranscript([steerState.turn], {
        backend: "antigravity",
        threadRunning: steerState.active,
        compacting: steerState.compacting,
        hasPendingRequests: steerState.approvals.length > 0,
        activeFlags: steerState.activeFlags,
      }),
    [steerState],
  );

  // LP-0410 / LP-0635：ToolCallDetailCard 补水并发锁、错误语义与折叠丢弃迟到回包
  const hydrateCallsRef = useRef(0);
  const pendingHydrateResolversRef = useRef<Array<{ resolve: () => void; reject: (err: unknown) => void }>>([]);
  const [hydrateMode, setHydrateMode] = useState<"manual" | "plain-error" | "empty-error" | "sync-error" | "ok">("manual");
  const [toolHydratedOutput, setToolHydratedOutput] = useState<string>("");

  const handleCardHydrate = useCallback(async () => {
    hydrateCallsRef.current += 1;
    if (hydrateMode === "manual") {
      await new Promise<void>((resolve, reject) => {
        pendingHydrateResolversRef.current.push({ resolve, reject });
      });
      return;
    }
    if (hydrateMode === "plain-error") {
      throw new Error("网络断开");
    }
    if (hydrateMode === "empty-error") {
      throw new Error("");
    }
    if (hydrateMode === "sync-error") {
      throw Object.assign(new Error("索引同步中"), { errorCode: SESSION_STORE_SYNCING_ERROR_CODE });
    }
    setToolHydratedOutput("完整输出内容：OK");
  }, [hydrateMode]);

  // LP-0563：turn-end 渲染
  const turnEndPane = useMemo(() => makePane("pane-lp0563", "main", "claude", "thread-lp0563"), []);
  const turnEndItems = useMemo(
    () =>
      projectTurnsToTranscript(
        [
          {
            id: "t-withdrawn",
            status: "completed",
            _nativeEndedWithoutReply: true,
            _nativeWithdrawn: true,
            items: [{ id: "u-w", type: "userMessage", text: "撤回消息" }],
          },
          {
            id: "t-no-reply",
            status: "completed",
            _nativeEndedWithoutReply: true,
            items: [{ id: "u-nr", type: "userMessage", text: "无回复消息" }],
          },
          {
            id: "t-interrupted",
            status: "interrupted",
            nativeInterruption: { source: "claude", id: "ni-99", text: "[Request interrupted by user]" },
            items: [{ id: "u-int", type: "userMessage", text: "被中断消息" }],
          },
        ],
        { backend: "claude", threadRunning: false },
      ),
    [],
  );

  // LP-0617：ActivityGroup 外层折叠恢复 .tool-output 滚动位与 historyLoad 补载
  const historyLoadCallsRef = useRef<Array<{ turnId: string; cursor: string }>>([]);
  const longOutputText = useMemo(() => Array.from({ length: 60 }, (_, idx) => \`输出行 #\${idx + 1} — 用于撑开 .tool-output 滚动高度\`).join("\\n"), []);
  const scrollSteps = useMemo(
    () => [
      {
        id: "step-cmd-scroll",
        kind: "command" as const,
        title: "cat long.log",
        command: "cat long.log",
        status: "completed" as const,
        output: longOutputText,
      },
    ],
    [longOutputText],
  );
  const handleLoadTurnHistory = useCallback((turnId: string, cursor: string) => {
    historyLoadCallsRef.current.push({ turnId, cursor });
  }, []);

  // 活动分组摘要行切换过渡回归夹具（验证无重叠、二次打断、groupId 切换、隐藏容器、历史占位与 reducedMotion 收敛）
  const [crossfadeState, setCrossfadeState] = useState<{
    groupId: string;
    running: boolean;
    steps: any[];
    historyLoad?: { turnId: string; cursor: string } | null;
    hostHidden?: boolean;
  }>({
    groupId: "act-crossfade-1",
    running: true,
    steps: [
      {
        id: "cf-s1",
        kind: "dynamicToolCall",
        tool: "read_file",
        arguments: { path: "apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx" },
        title: "读取文件 · ActivityGroup.tsx",
        status: "running",
        source: "antigravity",
      },
    ],
    historyLoad: null,
    hostHidden: false,
  });
  const crossfadeGroupIdRef = useRef(crossfadeState.groupId);
  crossfadeGroupIdRef.current = crossfadeState.groupId;

  const [mobileHitState, setMobileHitState] = useState<{
    shellMode: "none" | "mobile" | "desktop";
    longTitle: boolean;
    running?: boolean;
  }>({ shellMode: "none", longTitle: false });
  const mobileHitSteps = useMemo(
    () =>
      mobileHitState.longTitle
        ? [
            {
              id: "mh-long",
              kind: "dynamicToolCall" as const,
              tool: "read_file",
              arguments: { path: "apps/elves-workspace/src/workspace/conversation/very-long-directory/sub-module/ActivityGroupSummaryOverflowCheck.tsx" },
              title: "读取文件 · apps/elves-workspace/src/workspace/conversation/very-long-directory/sub-module/ActivityGroupSummaryOverflowCheck.tsx",
              status: "running" as const,
              source: "antigravity",
            },
          ]
        : [
            {
              id: mobileHitState.running ? "mh-short-running" : "mh-short",
              kind: "command" as const,
              title: "git status",
              command: "git status",
              status: mobileHitState.running ? ("running" as const) : ("completed" as const),
            },
          ],
    [mobileHitState.longTitle, mobileHitState.running],
  );

  const chevronAlignSteps = useMemo(
    () => [
      {
        id: "align-generic",
        kind: "dynamicToolCall" as const,
        tool: "read_file",
        arguments: { path: "apps/list_windows.json" },
        title: "读取文件 · list_windows.json",
        status: "completed" as const,
        source: "antigravity",
      },
      {
        id: "align-cmd-mcp",
        kind: "command" as const,
        title: "MCP Tool list_windows",
        command: "MCP Tool list_windows",
        status: "completed" as const,
        output: "ok",
      },
      {
        id: "align-cmd-status",
        kind: "command" as const,
        title: "MCP Tool chk",
        command: "MCP Tool chk",
        status: "failed" as const,
        exitCode: 1,
        output: "err",
      },
      {
        id: "align-cmd-empty",
        kind: "command" as const,
        title: "",
        command: "",
        status: "completed" as const,
        output: "",
      },
      {
        id: "align-cmd-long",
        kind: "command" as const,
        title: "MCP Tool long_command",
        command:
          "MCP Tool execute_very_long_browser_automation_action_with_parameters --target=main-window --selector=very-long-selector-name-for-truncation-verification-0123456789abcdef",
        status: "completed" as const,
        exitCode: 2,
        output: "done",
      },
      {
        id: "align-reasoning",
        kind: "reasoning" as const,
        title: "已完成思考",
        status: "completed" as const,
        detail: "分析过程明细",
      },
    ],
    [],
  );

  React.useEffect(() => {
    (window as any).__sceneLpk02 = {
      setSteerState: (next: any) => setSteerState(next),
      setHydrateMode,
      setMobileHitState: (next: { shellMode?: "none" | "mobile" | "desktop"; longTitle?: boolean; running?: boolean }) =>
        setMobileHitState(prev => ({
          shellMode: next.shellMode ?? prev.shellMode,
          longTitle: next.longTitle ?? prev.longTitle,
          running: next.running,
        })),
      setCrossfadeScenario: (next: {
        groupId?: string;
        running: boolean;
        steps: any[];
        historyLoad?: { turnId: string; cursor: string } | null;
        hostHidden?: boolean;
      }) =>
        setCrossfadeState(prev => ({
          groupId: next.groupId ?? prev.groupId,
          running: next.running,
          steps: next.steps,
          historyLoad: next.historyLoad !== undefined ? next.historyLoad : prev.historyLoad,
          hostHidden: next.hostHidden !== undefined ? next.hostHidden : prev.hostHidden,
        })),
      isCrossfadeIdle: (groupId?: string) => {
        const host = document.querySelector("#lp0617-crossfade");
        if (!host) return false;
        const targetId = groupId || crossfadeGroupIdRef.current;
        const cache = readActivityGroupUiCache(targetId, false);
        if (cache) {
          for (const state of cache.commandGroupStates.values()) {
            if (state.pending) return false;
          }
        }
        if (
          host.querySelector(
            ".command-group-title-unit.is-exiting, .command-group-title-unit.is-entering, .command-group-state > svg.is-exiting, .command-group-state > svg.is-entering",
          )
        ) {
          return false;
        }
        const anims = typeof host.getAnimations === "function" ? host.getAnimations({ subtree: true }) : [];
        return !anims.some(anim => {
          const name = (anim as any).animationName || "";
          return (
            anim.playState === "running" &&
            (name === "command-group-wipe-out" || name === "command-group-wipe-in" || name === "command-group-icon-out" || name === "command-group-icon-in")
          );
        });
      },
      isCrossfadeReady: (groupId?: string) => {
        const host = document.querySelector("#lp0617-crossfade");
        if (!host) return false;
        const targetId = groupId || crossfadeGroupIdRef.current;
        const cache = readActivityGroupUiCache(targetId, false);
        if (!cache || cache.commandGroupStates.size === 0) return false;
        const now = nowTimestampMs();
        for (const state of cache.commandGroupStates.values()) {
          if (state.pending) return false;
          if (now - state.committedAtMs < ACTIVITY_DWELL_MS + 10) return false;
        }
        if (
          host.querySelector(
            ".command-group-title-unit.is-exiting, .command-group-title-unit.is-entering, .command-group-state > svg.is-exiting, .command-group-state > svg.is-entering",
          )
        ) {
          return false;
        }
        const anims = typeof host.getAnimations === "function" ? host.getAnimations({ subtree: true }) : [];
        return !anims.some(anim => {
          const name = (anim as any).animationName || "";
          return (
            anim.playState === "running" &&
            (name === "command-group-wipe-out" || name === "command-group-wipe-in" || name === "command-group-icon-out" || name === "command-group-icon-in")
          );
        });
      },
      syncThemeFromDom: () => workspaceStores.theme.getState().syncFromDom(),
      getHydrateCalls: () => hydrateCallsRef.current,
      resetHydrateCalls: () => {
        hydrateCallsRef.current = 0;
        pendingHydrateResolversRef.current = [];
        setToolHydratedOutput("");
      },
      resolvePendingHydrate: (index = 0) => pendingHydrateResolversRef.current[index]?.resolve(),
      rejectPendingHydrate: (message: string, index = 0) => pendingHydrateResolversRef.current[index]?.reject(new Error(message)),
      getHistoryLoadCalls: () => [...historyLoadCallsRef.current],
      resetHistoryLoadCalls: () => {
        historyLoadCallsRef.current = [];
      },
    };
  }, []);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div id="lp0051-host" style={{ height: 420, display: "flex", flexDirection: "column" }}>
        <ConversationPane
          pane={steerPane}
          items={steerItems}
          isStreaming={steerState.active}
          confirmedRunning={steerState.active}
          compacting={steerState.compacting}
          approvals={steerState.approvals}
        />
      </div>
      <div id="lp0410-0635-host" style={{ width: 640 }}>
        <ToolCallDetailCard
          itemId="tool-defer-1"
          toolCall={{
            toolName: "run_shell",
            title: "延迟输出命令卡",
            command: "cat huge.log",
            status: "completed",
            output: toolHydratedOutput || undefined,
            outputDeferred: !toolHydratedOutput,
            outputPreview: "预览前 3 行...",
            deferredByteLen: 65536,
          }}
          onHydrateToolOutput={handleCardHydrate}
        />
      </div>
      <div id="lp0563-host" style={{ height: 320, display: "flex", flexDirection: "column" }}>
        <ConversationPane pane={turnEndPane} items={turnEndItems} />
      </div>
      <div id="lp0617-host" style={{ width: 640, display: "flex", flexDirection: "column", gap: 12 }}>
        <div id="lp0617-uncollapsible">
          <ActivityGroup groupId="act-uncollapsible" steps={scrollSteps} running={false} collapsible={false} showSummary={true} />
        </div>
        <div id="lp0617-scroll-restore">
          <ActivityGroup groupId="act-scroll-restore" steps={scrollSteps} running={false} collapsible={true} showSummary={true} defaultOpen={false} />
        </div>
        <div id="lp0617-history-load">
          <ActivityGroup
            groupId="act-history-load"
            steps={[]}
            running={false}
            collapsible={true}
            showSummary={true}
            defaultOpen={false}
            historyLoad={{ turnId: "turn-hist-1", cursor: "cursor-older-1" }}
            onLoadTurnHistory={handleLoadTurnHistory}
          />
        </div>
        <div id="lp0617-crossfade" hidden={crossfadeState.hostHidden === true} style={{ maxWidth: 358 }}>
          <ActivityGroup
            groupId={crossfadeState.groupId}
            steps={crossfadeState.steps}
            running={crossfadeState.running}
            historyLoad={crossfadeState.historyLoad ?? null}
            collapsible={true}
            showSummary={true}
            defaultOpen={true}
          />
        </div>
        <div
          id="lp0617-mobile-row-hit"
          data-slot={mobileHitState.shellMode === "none" ? undefined : "elves-workspace-app"}
          data-mobile-nav={mobileHitState.shellMode === "mobile" ? "true" : mobileHitState.shellMode === "desktop" ? "false" : undefined}
          style={{ width: 358, maxWidth: "100%" }}
        >
          <ActivityGroup
            groupId={"act-mobile-hit-" + mobileHitState.shellMode + "-" + (mobileHitState.longTitle ? "long" : mobileHitState.running ? "running" : "short")}
            steps={mobileHitSteps}
            running={mobileHitState.running ?? mobileHitState.longTitle}
            collapsible={false}
            showSummary={false}
            defaultOpen={false}
          />
        </div>
        <div id="lp0617-step-chevron-align" style={{ width: 640, maxWidth: "100%" }}>
          <ActivityGroup groupId="act-step-chevron-align" steps={chevronAlignSteps} running={false} collapsible={false} showSummary={false} defaultOpen={true} />
        </div>
      </div>
    </div>
  );
}

function SceneLpkRootPane02() {
  const [subScene, setSubScene] = useState<string>("idle");

  // LP-0083: UserMessageNavRail 显示门槛与空闲异步调度零首屏阻塞
  const [navMounted, setNavMounted] = useState(false);
  const [navCount, setNavCount] = useState(4);
  const [navGutter, setNavGutter] = useState(80);
  const [navDesktopMain, setNavDesktopMain] = useState(true);
  const navItems = useMemo(
    () =>
      Array.from({ length: navCount }, (_, i) => ({
        id: \`u-nav-\${i}\`,
        turnId: \`t-nav-\${i}\`,
        role: "user" as const,
        text: \`第 \${i + 1} 条用户消息\`,
      })),
    [navCount],
  );

  // LP-0090: 主/侧 × PC/手机 Claude sessionPlan 不回滚 + 缺 threadId 事件零崩溃
  const [parityCfg, setParityCfg] = useState<{
    paneKind: "main" | "side" | "subagent";
    backend: "claude" | "codex";
    threadId: string;
    isMobile: boolean;
  }>({ paneKind: "main", backend: "claude", threadId: "claude-parity-1", isMobile: false });
  const paritySlice = workspaceStores.threadLive(s => s.byThreadId[parityCfg.threadId]);
  const parityPane = useMemo(
    () =>
      createConversationPaneIdentity({
        paneId: \`lp0090-\${parityCfg.paneKind}-\${parityCfg.threadId}\`,
        paneKind: parityCfg.paneKind,
        backend: parityCfg.backend,
        threadId: parityCfg.threadId,
        bindingEpoch: 1,
        capabilityOverrides: { readOnly: parityCfg.paneKind === "subagent" },
      }),
    [parityCfg],
  );
  const parityItems = useMemo(
    () =>
      projectTurnsToTranscript(paritySlice?.turns, {
        backend: parityCfg.backend,
        sessionPlan: paritySlice?.sessionPlan,
      }),
    [parityCfg.backend, paritySlice?.sessionPlan, paritySlice?.turns],
  );

  // LP-0191: 手机全屏文件/变更页留页连续收集 dock 透传 + 子智能体去重 + WorkspaceRootApp 空 previewUrl 回落浏览器打开
  const readerStore = useMemo(() => createReaderStore(), []);
  const [mobileQuoteCount, setMobileQuoteCount] = useState(0);
  const mobileQuoteLogRef = useRef<any[]>([]);
  const mobileReturnCountRef = useRef(0);
  const lp0191RootRequestsRef = useRef<Array<{ path: string; body: any }>>([]);
  const lp0191HostDeps = useMemo(
    () => ({
      initialThreadId: "thread-lp0191-root",
      subscribeEvents: () => () => {},
      platform: {
        isDesktopClient: () => true,
        isAndroidContainer: () => false,
      },
      hostApi: async (reqPath: string, body: any) => {
        lp0191RootRequestsRef.current.push({ path: reqPath, body: body ? JSON.parse(JSON.stringify(body)) : null });
        if (reqPath === "/api/session") {
          return {
            device: { id: "dev-lp0191-root", createdAtMs: 100 },
            serviceConnected: true,
            readOnly: false,
            capabilities: { localFiles: true, workspaceFileCapabilities: true, workspaceHtmlPreview: true },
          };
        }
        if (reqPath === "/api/read/sidebar") {
          return {
            projects: [
              {
                id: "proj-lp0191",
                name: "demo",
                path: "E:/demo-workspace",
                threads: [
                  {
                    id: "thread-lp0191-root",
                    title: "LP-0191 根应用验证",
                    backend: "codex",
                    instanceId: "codex:local",
                    cwd: "E:/demo-workspace",
                    updatedAt: 100,
                  },
                ],
              },
            ],
            standaloneThreads: [],
            instances: [{ id: "codex:local", backend: "codex", label: "Codex", connected: true, enabled: true }],
          };
        }
        if (reqPath === "/api/read/thread") {
          return {
            thread: {
              id: "thread-lp0191-root",
              title: "LP-0191 根应用验证",
              backend: "codex",
              instanceId: "codex:local",
              cwd: "E:/demo-workspace",
              status: { type: "idle" },
            },
            turns: [],
          };
        }
        if (reqPath === "/api/read/history") {
          return { data: [], nextCursor: null, totalTurns: 0 };
        }
        if (reqPath === "/api/workspace/html-preview-session") {
          return { previewUrl: "", html: "" };
        }
        if (reqPath === "/api/workspace/file" || reqPath === "/api/read/workspace-file") {
          return {
            path: body?.path || "src/demo.ts",
            content: "真实 WorkspaceRootApp 文件内容",
            language: "typescript",
            sizeBytes: 32,
            truncated: false,
          };
        }
        return { ok: true };
      },
    }),
    [],
  );

  // LP-0294: 30 轮虚拟化 .is-settled-turn + 编辑/流式 Pin 防卸载
  const [vpEditId, setVpEditId] = useState<string | null>("u-t-0");
  const [vpDeletedT0, setVpDeletedT0] = useState(false);
  const vpPane = useMemo(() => makePane("pane-lp0294", "main", "claude", "claude:thread-win"), []);
  const vpItems = useMemo(() => {
    const out: any[] = [];
    for (let i = 0; i < 30; i += 1) {
      if (vpDeletedT0 && i === 0) continue;
      out.push({
        id: \`u-t-\${i}\`,
        turnId: \`t-\${i}\`,
        role: "user",
        text: \`第 \${i} 轮用户问题\`,
        estimatedHeight: 120,
      });
      out.push({
        id: \`a-t-\${i}\`,
        turnId: \`t-\${i}\`,
        role: "assistant",
        text: \`第 \${i} 轮助手回复内容\`,
        streaming: i === 1,
        estimatedHeight: 120,
      });
    }
    return out;
  }, [vpDeletedT0]);
  const vpApprovals = useMemo(
    () => [
      {
        id: "req-1",
        turnId: "t-25",
        kind: "command",
        title: "审批请求",
        command: "echo ok",
        options: [{ id: "allow", label: "允许", decision: "accept" }],
      },
    ],
    [],
  );

  // LP-0386 & LP-0449: GoalBannerCard recovery 与 onReload
  const [goalState, setGoalState] = useState<{ activeGoal: any; recovery: any }>({
    activeGoal: null,
    recovery: { text: "正在确认目标操作结果。", canCheckReceipt: true, canReload: true, canUnlock: true },
  });
  const goalActionLogRef = useRef<string[]>([]);
  const goalPane = useMemo(() => makePane("pane-lp0386", "main", "codex", "thread-lp0386"), []);

  // LP-0561: forkedFrom + 有消息历史错误重试 + 加载更早按钮与 120px 阈值 + allowFork
  const [histCfg, setHistCfg] = useState<{
    paneKind: "main" | "side" | "subagent";
    allowForkOverride: boolean | undefined;
    forkedFrom: { threadId: string; title?: string | null } | null;
    historyError: string | null;
    historyErrorCode: string | null;
    hasOlderItems: boolean;
    itemCount: number;
  }>({
    paneKind: "main",
    allowForkOverride: undefined,
    forkedFrom: { threadId: "origin-1", title: "很长的源会话标题用于验证折行首行对齐" },
    historyError: "最新记录拉取失败",
    historyErrorCode: null,
    hasOlderItems: true,
    itemCount: 2,
  });
  const histLogRef = useRef<{ forkSelected: string[]; retryCalls: number; olderCalls: number; forkTurnCalls: string[] }>({
    forkSelected: [],
    retryCalls: 0,
    olderCalls: 0,
    forkTurnCalls: [],
  });
  const histPane = useMemo(() => {
    const base = createConversationPaneIdentity({
      paneId: \`pane-lp0561-\${histCfg.paneKind}\`,
      paneKind: histCfg.paneKind,
      backend: "codex",
      threadId: "thread-lp0561",
      bindingEpoch: 1,
      capabilityOverrides: { readOnly: histCfg.paneKind === "subagent" },
    });
    if (histCfg.allowForkOverride === undefined) return base;
    return { ...base, capabilities: { ...base.capabilities, allowFork: histCfg.allowForkOverride } };
  }, [histCfg.allowForkOverride, histCfg.paneKind]);
  const histItems = useMemo(
    () =>
      Array.from({ length: histCfg.itemCount }, (_, idx) => ({
        id: \`h-item-\${idx}\`,
        turnId: \`h-turn-\${Math.floor(idx / 2)}\`,
        role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: \`历史消息 \${idx}：\${"较长正文内容 ".repeat(12)}\`,
        canForkTurn: true,
        estimatedHeight: 120,
      })),
    [histCfg.itemCount],
  );

  React.useEffect(() => {
    (window as any).__lpkRootPane02 = {
      setSubScene,
      mods: { ConvPaneMod, NavRailMod, WorkspaceRootMod },
      lp0083: {
        setNavMounted,
        setNavCount,
        setNavGutter,
        setNavDesktopMain,
      },
      lp0090: {
        setParityCfg,
        workspaceStores,
        createConversationController,
        createWorkspaceEventsBridge,
      },
      lp0191: {
        readerStore,
        useReaderStore,
        useComposerDraftStore,
        createEmptyComposerDraft,
        setMobileQuoteCount,
        getLogs: () => ({ quotes: [...mobileQuoteLogRef.current], returns: mobileReturnCountRef.current }),
        resetLogs: () => {
          mobileQuoteLogRef.current = [];
          mobileReturnCountRef.current = 0;
          setMobileQuoteCount(0);
        },
        getRootRequests: () => [...lp0191RootRequestsRef.current],
        resetRootRequests: () => {
          lp0191RootRequestsRef.current = [];
        },
      },
      lp0564: {
        createConversationController,
        createThreadLiveStore,
        createReceiptStore,
        createSidebarStore,
      },
      lp0294: {
        setVpEditId,
        setVpDeletedT0,
      },
      lp0386: {
        setGoalState,
        getActions: () => [...goalActionLogRef.current],
        resetActions: () => {
          goalActionLogRef.current = [];
        },
      },
      lp0561: {
        setHistCfg,
        getLogs: () => ({
          forkSelected: [...histLogRef.current.forkSelected],
          retryCalls: histLogRef.current.retryCalls,
          olderCalls: histLogRef.current.olderCalls,
          forkTurnCalls: [...histLogRef.current.forkTurnCalls],
        }),
        resetLogs: () => {
          histLogRef.current = { forkSelected: [], retryCalls: 0, olderCalls: 0, forkTurnCalls: [] };
        },
      },
    };
  }, [readerStore]);

  return (
    <div id="lpk-root-pane-02-host" data-sub-scene={subScene}>
      {subScene === "lp0083" ? (
        <div id="lp0083-host" style={{ position: "relative", width: 420, height: 360 }}>
          {navMounted ? (
            <UserMessageNavRail
              items={navItems}
              leftGutterPx={navGutter}
              isDesktopMain={navDesktopMain}
              ownerScope="local"
              threadId="thread-threshold"
              onJumpToMessage={() => {}}
            />
          ) : null}
        </div>
      ) : null}

      {subScene === "lp0090" ? (
        <div id="lp0090-host" style={{ height: 520, display: "flex", flexDirection: "column" }}>
          <ConversationPane
            pane={parityPane}
            items={parityItems}
            isMobileViewport={parityCfg.isMobile}
            showUserMessageNavRail={false}
          />
        </div>
      ) : null}

      {subScene === "lp0191" ? (
        <div id="lp0191-host" style={{ position: "relative", width: 390, height: 760 }}>
          <WorkspaceReader
            store={readerStore}
            sessionScopeKey="thread:t-mob"
            isMobile
            {...({
              collectedQuoteCount: mobileQuoteCount,
              onQuoteSelection: (payload: any) => {
                mobileQuoteLogRef.current.push(payload);
                setMobileQuoteCount(c => c + 1);
              },
              onReturnToConversation: () => {
                mobileReturnCountRef.current += 1;
              },
            } as any)}
            onLoadFile={async (_id, filePath) => ({
              path: filePath,
              content: "第一行移动端可划词文件源码\\n第二行连续收集测试文本",
              language: "typescript",
              sizeBytes: 64,
              truncated: false,
            })}
            renderSubagent={ctx => (
              <div id="lp0191-subagent-inner" style={{ height: "100%", display: "flex", flexDirection: "column" }}>
                <ConversationPane
                  pane={makePane("lp0191-sub", "subagent", "claude", ctx.threadId || "sub-1")}
                  items={[{ id: "sub-m1", turnId: "sub-t1", role: "assistant", text: "子智能体只读正文内容" }]}
                  isMobileViewport
                  inMobileFullScreen
                  collectedQuoteCount={mobileQuoteCount}
                  onReturnToConversationFromMobileScreen={() => {
                    mobileReturnCountRef.current += 1;
                  }}
                  onQuoteMessage={payload => {
                    mobileQuoteLogRef.current.push(payload);
                    setMobileQuoteCount(c => c + 1);
                  }}
                />
              </div>
            )}
          />
        </div>
      ) : null}

      {subScene === "lp0191-root" ? (
        <div id="lp0191-root-host" style={{ position: "relative", width: 390, height: 844 }}>
          <WorkspaceRootMod.WorkspaceRootApp hostDeps={lp0191HostDeps} />
        </div>
      ) : null}

      {subScene === "lp0294" ? (
        <div id="lp0294-host" style={{ height: 400, display: "flex", flexDirection: "column" }}>
          <ConversationPane
            pane={vpPane}
            items={vpItems}
            editingMessageId={vpEditId}
            approvals={vpApprovals as any}
            isStreaming
            confirmedRunning
            showUserMessageNavRail={false}
            onEditAndResend={() => {}}
            onSaveMessageEdit={() => {}}
            onCancelMessageEdit={() => setVpEditId(null)}
          />
        </div>
      ) : null}

      {subScene === "lp0386_0449" ? (
        <div id="lp0386-host" style={{ height: 420, display: "flex", flexDirection: "column" }}>
          <ConversationPane
            pane={goalPane}
            items={[{ id: "g-u1", turnId: "g-t1", role: "user", text: "测试目标恢复" }]}
            activeGoal={goalState.activeGoal}
            {...({
              goalRecovery: goalState.recovery,
              onReloadGoal: () => goalActionLogRef.current.push("reload"),
            } as any)}
            showUserMessageNavRail={false}
          />
        </div>
      ) : null}

      {subScene === "lp0561" ? (
        <div id="lp0561-host" style={{ height: 360, display: "flex", flexDirection: "column" }}>
          <ConversationPane
            pane={histPane}
            items={histItems}
            {...({
              forkedFrom: histCfg.forkedFrom,
              onSelectForkSource: (originId: string) => histLogRef.current.forkSelected.push(originId),
            } as any)}
            historyError={histCfg.historyError}
            historyErrorCode={histCfg.historyErrorCode}
            onRetryHistory={() => {
              histLogRef.current.retryCalls += 1;
            }}
            hasOlderItems={histCfg.hasOlderItems}
            onAtTopLoadOlder={() => {
              histLogRef.current.olderCalls += 1;
            }}
            onForkTurn={turnId => {
              histLogRef.current.forkTurnCalls.push(turnId);
            }}
            showUserMessageNavRail={false}
          />
        </div>
      ) : null}
    </div>
  );
}

function SceneLpkPaneGoal01() {
  const [subScene, setSubScene] = useState<string>("lp0605");

  // LP-0605: 侧边紧凑目标条（goalClear / 停止中… / 回执核对与解除锁定）
  const [sideCfg, setSideCfg] = useState<any>({
    paneKind: "side",
    backend: "codex",
    threadId: "side-goal-t1",
    readOnly: false,
    connected: true,
    goalClear: true,
    activeGoal: {
      source: "codex",
      status: "active",
      objective: "侧边紧凑目标测试",
      createdAt: 1700000000,
      updatedAt: 1700000000,
      timeUsedSeconds: 12,
    },
    pendingRecord: null,
    currentDeviceId: "dev-1",
    hasReceiptRequest: false,
    stopping: false,
    useCustomCallbacks: true,
  });
  const sideActionLogRef = useRef<string[]>([]);

  // LP-0050: ConversationPane 宿主与 UserMessageNavRail 联动（Alt+Arrow 避让 + 点击/拖扫脱附）
  const navPane = useMemo(() => makePane("lp0050-main", "main", "codex", "thread-lp0050"), []);
  const navItems = useMemo(
    () =>
      Array.from({ length: 6 }, (_, i) => [
        { id: \`lp0050-u-\${i}\`, turnId: \`lp0050-turn-\${i}\`, role: "user" as const, text: \`用户提问第 \${i + 1} 条用于导览测试\` },
        { id: \`lp0050-a-\${i}\`, turnId: \`lp0050-turn-\${i}\`, role: "assistant" as const, text: \`助手长回复第 \${i + 1} 条\n\n\${"正文内容占位行 ".repeat(14)}\` },
      ]).flat(),
    [],
  );
  const navOrderRef = useRef<string[]>([]);
  const navAnchorRef = useRef<any>(null);
  const [navAutoFollow, setNavAutoFollow] = useState(true);
  const navAutoFollowRef = useRef(true);
  navAutoFollowRef.current = navAutoFollow;

  // LP-0753: Mermaid 触发器焦点归还、触屏长按复制图片与源码/图表切换
  const mermaidPane = useMemo(() => makePane("lp0753-main", "main", "codex", "thread-lp0753"), []);
  const mermaidMd = useMemo(() => "\`\`\`mermaid\\nflowchart TD\\n  A[开始] --> B[结束]\\n\`\`\`", []);
  const mermaidLogsRef = useRef<{ copyStatus: any[]; modeToggles: number }>({ copyStatus: [], modeToggles: 0 });
  const [mermaidMode, setMermaidMode] = useState<"pane" | "standalone">("pane");

  const sidePane = useMemo(
    () =>
      createConversationPaneIdentity({
        paneId: \`lp0605-\${sideCfg.paneKind}-\${sideCfg.threadId}\`,
        paneKind: sideCfg.paneKind,
        backend: sideCfg.backend,
        threadId: sideCfg.threadId,
        bindingEpoch: 1,
        readOnly: sideCfg.readOnly,
      }),
    [sideCfg.backend, sideCfg.paneKind, sideCfg.readOnly, sideCfg.threadId],
  );

  React.useEffect(() => {
    (window as any).__lpkPaneGoal01 = {
      setSubScene,
      mods: { GoalStatusMod, GoalStateMod },
      lp0605: {
        setSideCfg,
        getActions: () => [...sideActionLogRef.current],
        resetActions: () => {
          sideActionLogRef.current = [];
        },
      },
      lp0050: {
        getOrder: () => [...navOrderRef.current],
        pushOrder: (tag: string) => navOrderRef.current.push(tag),
        resetOrder: () => {
          navOrderRef.current = [];
        },
        getAnchor: () => navAnchorRef.current,
        getAutoFollow: () => navAutoFollowRef.current,
        reengageAutoFollow: () => {
          setNavAutoFollow(true);
          navAutoFollowRef.current = true;
          navAnchorRef.current?.jumpToBottom?.();
        },
      },
      lp0753: {
        setMermaidMode,
        getLogs: () => ({ copyStatus: [...mermaidLogsRef.current.copyStatus], modeToggles: mermaidLogsRef.current.modeToggles }),
        resetLogs: () => {
          mermaidLogsRef.current = { copyStatus: [], modeToggles: 0 };
        },
      },
    };
  }, []);

  return (
    <div id="lpk-pane-goal-01-host" data-sub-scene={subScene}>
      {subScene === "lp0605" ? (
        <div id="lp0605-host" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div id="lp0605-pane-box" style={{ height: 340, display: "flex", flexDirection: "column" }}>
            <ConversationPane
              pane={sidePane}
              items={[{ id: "sg-u1", turnId: "sg-t1", role: "user", text: "侧边紧凑目标会话" }]}
              connected={sideCfg.connected}
              activeGoal={sideCfg.activeGoal}
              threadCapabilities={{ goalClear: sideCfg.goalClear }}
              {...(sideCfg.useCustomCallbacks
                ? {
                    onCancelGoal: () => sideActionLogRef.current.push("cancel"),
                  }
                : {})}
              showUserMessageNavRail={false}
            />
          </div>
          <div id="lp0605-card-box">
            <GoalBannerCard
              paneId="lp0605-direct-compact"
              backend={sideCfg.backend}
              online={sideCfg.connected}
              readOnly={sideCfg.readOnly}
              goal={sideCfg.activeGoal}
              {...({
                compact: true,
                threadCapabilities: { goalClear: sideCfg.goalClear },
                stopping: sideCfg.stopping,
                pendingRecord: sideCfg.pendingRecord,
                currentDeviceId: sideCfg.currentDeviceId,
                hasReceiptRequest: sideCfg.hasReceiptRequest,
              } as any)}
              onCancel={() => sideActionLogRef.current.push("card-cancel")}
            />
          </div>
        </div>
      ) : null}

      {subScene === "lp0050" ? (
        <div id="lp0050-outer" className="workspace-shell" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div id="lp0050-host" style={{ width: 1120, height: 520, flexShrink: 0, display: "flex", flexDirection: "column" }}>
            <ConversationPane
              pane={navPane}
              items={navItems}
              scrollAnchorRef={ctrl => {
                navAnchorRef.current = ctrl;
              }}
              onAutoFollowChange={following => {
                navAutoFollowRef.current = following;
                setNavAutoFollow(following);
                if (!following) navOrderRef.current.push("detachFollow");
              }}
              onJumpToMessage={id => {
                navOrderRef.current.push(\`jump:\${id}\`);
              }}
              showUserMessageNavRail
            />
          </div>
          <div id="lp0050-blocked-fixtures">
            <input id="lp0050-input" />
            <textarea id="lp0050-textarea" />
            <select id="lp0050-select">
              <option value="a">A</option>
            </select>
            <div id="lp0050-ce-true" contentEditable="true">
              <span id="lp0050-ce-true-child">ce</span>
            </div>
            <div id="lp0050-ce-empty" contentEditable="">
              empty
            </div>
            <div id="lp0050-ce-plain" contentEditable="plaintext-only">
              plain
            </div>
            <div id="lp0050-prosemirror" className="ProseMirror">
              <p id="lp0050-prosemirror-child">pm</p>
            </div>
            <aside id="lp0050-reader" className="workspace-reader">
              <div id="lp0050-reader-child">reader</div>
            </aside>
            <button id="lp0050-normal-btn" type="button">
              普通区域
            </button>
          </div>
        </div>
      ) : null}

      {subScene === "lp0753" ? (
        <div id="lp0753-host">
          {mermaidMode === "pane" ? (
            <div id="lp0753-pane-box" style={{ height: 420, display: "flex", flexDirection: "column" }}>
              <ConversationPane
                pane={mermaidPane}
                items={[{ id: "mm-a1", turnId: "mm-t1", role: "assistant", text: mermaidMd }]}
                onCopyImageStatus={res => mermaidLogsRef.current.copyStatus.push(res)}
                showUserMessageNavRail={false}
              />
            </div>
          ) : (
            <div id="lp0753-standalone-box" style={{ height: 320, overflow: "auto" }}>
              <MarkdownView
                text={mermaidMd}
                onCopyImageStatus={res => mermaidLogsRef.current.copyStatus.push(res)}
                onMermaidModeToggle={() => {
                  mermaidLogsRef.current.modeToggles += 1;
                }}
              />
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function SceneLpkQuestionReplyP001() {
  const [subScene, setSubScene] = useState<string>("lp0399");
  const [goalConnected, setGoalConnected] = useState(false);
  const [sidebarOnline, setSidebarOnline] = useState(true);
  const [sidebarPlatform, setSidebarPlatform] = useState<"desktop" | "mobile">("desktop");
  const renameCallsRef = useRef<Array<{ id: string; title: string }>>([]);
  const autoNameCallsRef = useRef<Array<{ id: string; mode: string }>>([]);
  const goalActionsRef = useRef<string[]>([]);

  const goalPaneA = useMemo(() => makePane("lp0399-goal-a", "main", "codex", "lp0399-t-a"), []);
  const goalPaneB = useMemo(() => makePane("lp0399-goal-b", "main", "codex", "lp0399-t-b"), []);
  const claudePane = useMemo(() => makePane("lp0632-claude", "main", "claude", "lp0632-t-cl"), []);
  const agyPane = useMemo(() => makePane("lp0632-agy", "main", "antigravity", "lp0632-t-agy"), []);
  const codexPane = useMemo(() => makePane("lp0631-codex", "main", "codex", "lp0631-t-cx"), []);

  const sidebarGroups = useMemo(
    () => [
      {
        id: "proj-lp0399",
        name: "在线态回归项目",
        path: "E:/code/demo",
        threads: [
          {
            id: "t-lp0399-1",
            title: "离线重命名回归会话",
            backend: "codex" as const,
            projectId: "proj-lp0399",
            updatedAt: BASE_TS,
          },
        ],
      },
    ],
    [],
  );

  const claudeTurns = useMemo(
    () => [
      {
        id: "t-cl-1",
        status: "completed",
        items: [
          { id: "u-cl-real", type: "userMessage", content: [{ type: "text", text: "请帮我评估方案" }] },
          {
            id: "cl-ask-1",
            type: "dynamicToolCall",
            source: "claude",
            tool: "AskUserQuestion",
            status: "completed",
            arguments: {
              questions: [
                { question: "选择方案？", header: "方案" },
                { question: "提交吗？", header: "提交" },
              ],
            },
            questionAnswers: [
              {
                question: "选择方案？",
                answer: "方案一",
                images: [
                  { url: "inline:answer-image" },
                  { url: "inline:unregistered-orphan" },
                  { url: "javascript:alert(1)" },
                ],
              },
              { question: "提交吗？", answer: null, images: [] },
            ],
            remoteImages: [{ source: "inline:answer-image", url: "/api/images/answer-image-12345678901234567890" }],
          },
          {
            id: "cl-ask-rejected",
            type: "dynamicToolCall",
            source: "claude",
            tool: "AskUserQuestion",
            status: "completed",
            arguments: { questions: [{ question: "确认删除？", header: "删除" }] },
            questionAnswers: [{ question: "确认删除？", answer: null, images: [] }],
          },
        ],
      },
    ],
    [],
  );

  const agyTurns = useMemo(
    () => [
      {
        id: "t-agy-1",
        status: "completed",
        items: [
          { id: "u-agy-real", type: "userMessage", content: [{ type: "text", text: "开始构建" }] },
          {
            id: "agy-ask-1",
            type: "dynamicToolCall",
            source: "antigravity",
            tool: "ask_question",
            status: "completed",
            arguments: {
              questions: JSON.stringify([{ question: "选择构建范围？", header: "构建" }, { question: "补充备注？" }]),
            },
            questionAnswers: [
              { question: "选择构建范围？", answer: "仅编译独立客户端 EXE" },
              { question: "补充备注？", answer: null },
            ],
          },
          {
            id: "agy-ask-skipped",
            type: "dynamicToolCall",
            source: "antigravity",
            tool: "ask_question",
            status: "completed",
            arguments: { questions: JSON.stringify([{ question: "跳过题？" }]) },
            questionAnswers: [{ question: "跳过题？", answer: null }],
          },
          {
            id: "agy-ask-running",
            type: "dynamicToolCall",
            source: "antigravity",
            tool: "ask_question",
            status: "inProgress",
            arguments: { questions: JSON.stringify([{ question: "进行中？" }]) },
            questionAnswers: [{ question: "进行中？", answer: "是" }],
          },
        ],
      },
    ],
    [],
  );

  const planATurns = useMemo(
    () => [
      {
        id: "t-plana-1",
        status: "completed",
        items: [
          {
            id: "plana-agy",
            type: "dynamicToolCall",
            source: "antigravity",
            tool: "ask_question",
            status: "completed",
            arguments: {
              questions: JSON.stringify([
                { question: "1. 技术栈基线？", options: ["(Recommended) 原生 ES Module", "React"] },
                {
                  question: "2. 校验范围与长题干折行核对——当手机窄屏下显示超长问题文本时应自然换行不单行截断？",
                  is_multi_select: true,
                  options: ["(Recommended) 保留原 DOM 复用, 避免打断 hover", "启用 320ms 空窗宽限"],
                },
                { question: "3. 额外说明？", options: [] },
              ]),
            },
            questionAnswers: [
              { question: "1. 技术栈基线？", answer: "(Recommended) 原生 ES Module" },
              {
                question: "2. 校验范围与长题干折行核对——当手机窄屏下显示超长问题文本时应自然换行不单行截断？",
                answer: "(Recommended) 保留原 DOM 复用, 避免打断 hover, 启用 320ms 空窗宽限, 补测窄屏",
              },
              { question: "3. 额外说明？", answer: null },
            ],
          },
          {
            id: "plana-claude",
            type: "dynamicToolCall",
            source: "claude",
            tool: "AskUserQuestion",
            status: "completed",
            arguments: {
              questions: [{ header: "交互策略", question: "空窗如何处理？", options: [{ label: "延迟 320ms (Recommended)" }] }],
            },
            questionAnswers: [
              {
                question: "空窗如何处理？",
                answer: "延迟 320ms (Recommended)",
                images: [{ url: "inline:pic1" }, { url: "inline:missing-pic" }],
              },
            ],
            remoteImages: [{ source: "inline:pic1", url: TINY_PNG }],
          },
        ],
      },
    ],
    [],
  );

  const claudeItems = useMemo(() => projectTurnsToTranscript(claudeTurns as any, { backend: "claude" }), [claudeTurns]);
  const agyItems = useMemo(() => projectTurnsToTranscript(agyTurns as any, { backend: "antigravity" }), [agyTurns]);
  const planAItems = useMemo(() => projectTurnsToTranscript(planATurns as any, { backend: "antigravity" }), [planATurns]);
  const codexReplyItems = useMemo(
    () => [
      {
        id: "u-codex-q-mutual",
        turnId: "t-cx-1",
        role: "user" as const,
        text: "不应同时显示的裸原始文本",
        questionReplies: [
          { question: "构建产物范围？", answer: "仅提交源码 — 不执行推送与安装包构建 (Recommended)" },
          { question: "补充要求？", answer: "第一行：保持默认\\n第二行：不要改动 — 保留原有配置" },
        ],
        questionReplySource: "codex" as const,
      },
    ],
    [],
  );

  React.useEffect(() => {
    (window as any).__lpkQuestionReplyP001 = {
      setSubScene,
      setGoalConnected,
      setSidebarOnline,
      setSidebarPlatform,
      mods: { extractClaudeQuestionReplies, parseQuestionReplyEntries, projectTurnsToTranscript },
      getLogs: () => ({
        renameCalls: [...renameCallsRef.current],
        autoNameCalls: [...autoNameCallsRef.current],
        goalActions: [...goalActionsRef.current],
      }),
      resetLogs: () => {
        renameCallsRef.current = [];
        autoNameCallsRef.current = [];
        goalActionsRef.current = [];
      },
    };
  }, []);

  return (
    <div id="lpk-question-reply-host" data-sub-scene={subScene}>
      {subScene === "lp0399" ? (
        <div id="lp0399-host" style={{ display: "flex", gap: 12 }}>
          <div id="lp0399-goal-a-box" style={{ width: 420, height: 280, display: "flex", flexDirection: "column" }}>
            <ConversationPane
              pane={goalPaneA}
              items={[{ id: "g-u1", turnId: "g-t1", role: "user", text: "离线目标面板" }]}
              connected={goalConnected}
              activeGoal={{ source: "codex", status: "active", objective: "持续执行目标 A", startedAtMs: Date.now() - 5000 }}
              onPauseGoal={() => goalActionsRef.current.push("pause")}
              onResumeGoal={() => goalActionsRef.current.push("resume")}
              onEditGoal={() => goalActionsRef.current.push("edit")}
              onCancelGoal={() => goalActionsRef.current.push("cancel")}
              showUserMessageNavRail={false}
            />
          </div>
          <div id="lp0399-goal-b-box" style={{ width: 420, height: 280, display: "flex", flexDirection: "column" }}>
            <ConversationPane
              pane={goalPaneB}
              items={[{ id: "g-u2", turnId: "g-t2", role: "user", text: "在线目标面板" }]}
              connected={true}
              activeGoal={{ source: "codex", status: "active", objective: "持续执行目标 B", startedAtMs: Date.now() - 5000 }}
              onPauseGoal={() => goalActionsRef.current.push("pause-b")}
              showUserMessageNavRail={false}
            />
          </div>
          <div id="lp0399-sidebar-box" style={{ width: 320, height: 420, display: "flex" }}>
            <WorkspaceSidebar
              platform={sidebarPlatform}
              groups={sidebarGroups}
              selectedThreadId="t-lp0399-1"
              anyBackendConnected={sidebarOnline}
              canAutoNameThread={true}
              onSubmitRenameThread={async (thread, nextTitle) => {
                renameCallsRef.current.push({ id: thread.id, title: nextTitle });
              }}
              onAutoNameThread={async (thread, mode) => {
                autoNameCallsRef.current.push({ id: thread.id, mode });
              }}
            />
          </div>
        </div>
      ) : null}

      {subScene === "lp0632" ? (
        <div id="lp0632-host" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div id="lp0632-claude-box" style={{ height: 420, display: "flex", flexDirection: "column" }}>
            <ConversationPane
              pane={claudePane}
              items={claudeItems}
              connected={true}
              onEditAndResend={() => {}}
              showUserMessageNavRail={false}
            />
          </div>
          <div id="lp0632-agy-box" style={{ height: 420, display: "flex", flexDirection: "column" }}>
            <ConversationPane
              pane={agyPane}
              items={agyItems}
              connected={true}
              onEditAndResend={() => {}}
              showUserMessageNavRail={false}
            />
          </div>
        </div>
      ) : null}

      {subScene === "lp0631" ? (
        <div id="lp0631-host" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div id="lp0631-plana-box" style={{ height: 460, display: "flex", flexDirection: "column" }}>
            <ConversationPane pane={agyPane} items={planAItems} connected={true} showUserMessageNavRail={false} />
          </div>
          <div id="lp0631-codex-box" style={{ height: 320, display: "flex", flexDirection: "column" }}>
            <ConversationPane pane={codexPane} items={codexReplyItems} connected={true} showUserMessageNavRail={false} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function SceneLpkConvToolP101() {
  const [subScene, setSubScene] = useState<string>("idle");
  const [transportOn, setTransportOn] = useState(true);
  const [sideMounted, setSideMounted] = useState(false);
  const [rerenderTick, setRerenderTick] = useState(0);
  const [cmdMounted, setCmdMounted] = useState(true);
  const [cardMounted, setCardMounted] = useState(true);
  const [cmdHydrateOn, setCmdHydrateOn] = useState(true);

  const presenceCallsRef = useRef<any[]>([]);
  const readMutatesRef = useRef<any[]>([]);
  const syncStateCallsRef = useRef<any[]>([]);
  const historyRequestedRef = useRef(0);
  const historyResolvedRef = useRef(0);
  const createHistoryGate = () => {
    let resolveFn!: () => void;
    const promise = new Promise<void>(resolve => {
      resolveFn = resolve;
    });
    return { promise, resolve: resolveFn };
  };
  const historyGateRef = useRef<{ promise: Promise<void>; resolve: () => void }>(createHistoryGate());
  const copiedTextsRef = useRef<string[]>([]);
  const hydrateCallsRef = useRef<any[]>([]);
  const pendingHydrateMapRef = useRef<Map<string, { promise: Promise<any>; resolve: (v?: any) => void; reject: (e?: any) => void }>>(new Map());
  const transportOnRef = useRef(true);
  transportOnRef.current = transportOn;

  const sidePresence = useMemo(
    () =>
      createSidePresenceManager({
        getScope: () => "dev-presence-lp0028",
        isSideIdleReleaseEnabled: () => true,
        isBackendOnline: target => {
          if (!transportOnRef.current) return false;
          const b = typeof target === "string" ? (target.startsWith("antigravity-") ? "antigravity" : "codex") : target?.backend;
          return b === "antigravity";
        },
        isMainConnected: () => false,
        isPageLeaving: () => false,
        isDocumentHidden: () => false,
        randomId: () => "view-lp0028-1",
        requestSidePresence: async payload => {
          presenceCallsRef.current.push(payload);
          return { ok: true };
        },
      }),
    [],
  );

  const sideTransport = useMemo(
    () => ({
      request: async (reqPath: string, init?: { body?: any }) => {
        if (reqPath === "/api/action/markRead") {
          readMutatesRef.current.push({ reqPath, body: init?.body });
          return { ok: true };
        }
        if (reqPath === "/api/read/thread") {
          return {
            thread: {
              id: "antigravity-side-9",
              backend: "antigravity",
              viewKind: "side",
              serviceSide: true,
              hasUnreadTurn: true,
              status: { type: "idle" },
            },
          };
        }
        if (reqPath === "/api/read/history") {
          historyRequestedRef.current += 1;
          await historyGateRef.current.promise;
          historyResolvedRef.current += 1;
          return { data: [], hasOlder: false, hasNewer: false };
        }
        return { ok: true };
      },
      subscribeEvents: () => () => {},
      getAuthEpoch: () => 1,
    }),
    [],
  );

  const sideComposer = useMemo(
    () => ({
      loadDraft: async () => null,
      saveDraft: async () => {},
      submitMessage: async () => ({ status: "completed" }),
      stopGeneration: async () => {},
      pollPendingReceipt: async () => {},
      abandonPendingReceipt: async () => {},
      subscribeSubmittedDraftClear: () => () => {},
      tryReleaseSendSync: () => false,
    }),
    [],
  );

  const sideApproval = useMemo(
    () => ({
      getQueuedEditRecoveryState: () => null,
      withdrawQueuedMessageToDraft: async () => ({ status: "failed" }),
      reorderQueuedMessages: async () => ({ status: "completed" }),
      steerQueuedMessage: async () => ({ status: "completed" }),
      pauseQueuedMessage: async () => ({ status: "completed" }),
      resumeQueuedMessage: async () => ({ status: "completed" }),
      removeQueuedMessage: async () => ({ status: "completed" }),
      checkQueuedMessageEdit: async () => {},
      resumePendingQueuedMessageEdit: async () => {},
      dismissQueuedMessageEdit: async () => {},
      manualUnlockQueuedMessageEdit: async () => {},
    }),
    [],
  );

  const sideContext = useMemo(
    () => ({
      scopeKey: "thread:codex-main",
      threadId: "antigravity-side-9",
      visible: true,
      tab: {
        id: "tab-agy-9",
        kind: "side" as const,
        threadId: "antigravity-side-9",
        title: "AGY 侧边会话",
        sideSessionData: { threadId: "antigravity-side-9", title: "AGY 侧边会话", backend: "antigravity", ephemeral: true },
      },
    }),
    [],
  );

  const authState = useMemo(
    () => ({
      phase: "connected" as const,
      authenticated: true,
      readOnly: false,
      authScope: "dev-presence-lp0028",
      deviceId: "dev-presence-lp0028",
      capabilities: { sideIdleRelease: true, antigravitySessions: true, claudeSessions: false },
      sessionSnapshot: {
        device: { id: "dev-presence-lp0028" },
        serviceConnected: false,
        capabilities: { sideIdleRelease: true, antigravitySessions: true, claudeSessions: false },
      },
    }),
    [],
  );

  const liveCtrlRef = useRef<any>(null);
  const liveStoreRef = useRef<any>(null);

  const startPendingHydrate = useCallback((blobId: string, itemId: string) => {
    const existing = pendingHydrateMapRef.current.get(blobId);
    if (existing) return existing.promise;
    hydrateCallsRef.current.push({ blobId, itemId });
    let resolveFn!: (v?: any) => void;
    let rejectFn!: (e?: any) => void;
    const promise = new Promise<any>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const entry = { promise, resolve: resolveFn, reject: rejectFn };
    pendingHydrateMapRef.current.set(blobId, entry);
    promise.finally(() => {
      if (pendingHydrateMapRef.current.get(blobId) === entry) {
        pendingHydrateMapRef.current.delete(blobId);
      }
    }).catch(() => {});
    return promise;
  }, []);

  const cmdHydrateHandler = useMemo(() => {
    if (!cmdHydrateOn) return undefined;
    const fn: any = () => startPendingHydrate("blob-cmd-lp0636", "step-cmd-lp0636");
    fn.getPendingHydration = (blobIds: readonly string[]) => {
      for (const id of blobIds) {
        const hit = pendingHydrateMapRef.current.get(id);
        if (hit) return hit.promise;
      }
      return null;
    };
    return fn;
  }, [cmdHydrateOn, startPendingHydrate]);

  const cardHydrateHandler = useMemo(() => {
    const fn: any = (itemId: string) => startPendingHydrate("blob-card-lp0636", itemId);
    fn.getPendingHydration = (blobIds: readonly string[]) => {
      for (const id of blobIds) {
        const hit = pendingHydrateMapRef.current.get(id);
        if (hit) return hit.promise;
      }
      return null;
    };
    return fn;
  }, [startPendingHydrate]);

  React.useEffect(() => {
    const origClip = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    try {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copiedTextsRef.current.push(text);
          },
        },
      });
    } catch {}

    (window as any).__lpkConvToolP101 = {
      setSubScene,
      mountLp0028: () => {
        presenceCallsRef.current = [];
        readMutatesRef.current = [];
        syncStateCallsRef.current = [];
        historyRequestedRef.current = 0;
        historyResolvedRef.current = 0;
        historyGateRef.current.resolve();
        historyGateRef.current = createHistoryGate();
        workspaceStores.session.getState().syncFromCoreState({ connected: false, readOnly: false, transportConnected: true });
        workspaceStores.threadLive.getState().ingestThreadMeta("antigravity-side-9", {
          id: "antigravity-side-9",
          backend: "antigravity",
          viewKind: "side",
          serviceSide: true,
          hasUnreadTurn: true,
          status: { type: "idle" },
        });
        setTransportOn(true);
        setSideMounted(true);
      },
      releaseLp0028History: () => {
        historyGateRef.current.resolve();
      },
      setTransportOn: (next: boolean) => {
        workspaceStores.session.getState().syncFromCoreState({ transportConnected: next });
        setTransportOn(next);
      },
      getLp0028State: () => ({
        presenceCalls: [...presenceCallsRef.current],
        readMutates: [...readMutatesRef.current],
        syncStateCalls: [...syncStateCallsRef.current],
        historyRequestedCount: historyRequestedRef.current,
        historyResolvedCount: historyResolvedRef.current,
      }),
      runMainPresenceMobileCheck: () => {
        const calls: any[] = [];
        let agyOnline = true;
        const mgr = createSidePresenceManager({
          getScope: () => "dev-mobile-lp0028",
          isSideIdleReleaseEnabled: () => true,
          isMainConnected: () => true,
          isBackendOnline: () => agyOnline,
          isPageLeaving: () => false,
          isDocumentHidden: () => false,
          randomId: () => "view-mob-1",
          requestSidePresence: async payload => {
            calls.push(payload);
            return { ok: true };
          },
        });
        const agyThread = { id: "antigravity-side-mob", backend: "antigravity", serviceSide: true };
        mgr.syncMainSidePresence({ threadId: "antigravity-side-mob", thread: agyThread });
        agyOnline = false;
        mgr.syncMainSidePresence({ threadId: "antigravity-side-mob", thread: agyThread });
        const beforeDispose = [...calls];
        mgr.dispose();
        return beforeDispose;
      },
      runOfflineReloadReadCheck: async () => {
        const mutates: any[] = [];
        const live = createThreadLiveStore();
        const receipt = createReceiptStore();
        const sidebar = createSidebarStore();
        const ctrl = createConversationController({
          transport: {
            requestJson: async (reqPath: string, body?: any) => {
              if (reqPath === "/api/action/markRead") {
                mutates.push({ reqPath, body });
                return { ok: true };
              }
              if (reqPath === "/api/read/thread") {
                return {
                  thread: {
                    id: "antigravity-side-offline",
                    backend: "antigravity",
                    viewKind: "side",
                    hasUnreadTurn: true,
                    status: { type: "idle" },
                  },
                };
              }
              if (reqPath === "/api/read/history") {
                return { data: [], hasOlder: false, hasNewer: false };
              }
              return { ok: true };
            },
          },
          threadLiveStore: live,
          receiptStore: receipt,
          sidebarStore: sidebar,
          paneKind: "side",
          paneId: "pane-agy-offline",
          initialThreadId: "antigravity-side-offline",
          isBackendOnline: () => false,
        } as any);
        let settled = false;
        const pendingReadReports: Promise<any>[] = [];
        const reportResults: any[] = [];
        const origReportThreadRead = (ctrl as any).reportThreadRead;
        if (typeof origReportThreadRead === "function") {
          (ctrl as any).reportThreadRead = (threadId: string, opts?: any) => {
            const p = Promise.resolve(origReportThreadRead(threadId, opts)).then(res => {
              reportResults.push(res);
              return res;
            });
            pendingReadReports.push(p);
            return p;
          };
        }
        await ctrl.reloadThread("antigravity-side-offline", {
          onSettled: () => {
            settled = true;
          },
        });
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
        await Promise.allSettled(pendingReadReports);
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        await Promise.allSettled(pendingReadReports);
        ctrl.dispose();
        return { mutates, settled, reportCount: pendingReadReports.length, reportResults };
      },
      resetLp0636: () => {
        copiedTextsRef.current = [];
        hydrateCallsRef.current = [];
        pendingHydrateMapRef.current.clear();
        setCmdHydrateOn(true);
        setCmdMounted(true);
        setCardMounted(true);
      },
      setCmdHydrateOn,
      setCmdMounted,
      setCardMounted,
      bumpRerender: () => setRerenderTick(v => v + 1),
      getLp0636Logs: () => ({
        copied: [...copiedTextsRef.current],
        hydrateCalls: [...hydrateCallsRef.current],
      }),
      resolvePendingBlob: (blobId: string) => pendingHydrateMapRef.current.get(blobId)?.resolve({ hydrated: true }),
      rejectPendingBlob: (blobId: string, msg: string) => pendingHydrateMapRef.current.get(blobId)?.reject(new Error(msg)),
      runMultiBlobHydrateCheck: async () => {
        const fetchedBlobs: string[] = [];
        const live = createThreadLiveStore();
        const receipt = createReceiptStore();
        const sidebar = createSidebarStore();
        live.getState().ingestThreadMeta("thread-multi-blob", { id: "thread-multi-blob", backend: "codex" });
        live.getState().ingestTurnsPatch("thread-multi-blob", {
          mode: "replace",
          turns: [
            {
              id: "turn-fc-1",
              status: "completed",
              items: [
                {
                  id: "fc-multi-1",
                  type: "fileChange",
                  status: "completed",
                  changes: [
                    { path: "src/a.ts", diff: { deferred: true, blobId: "blob-fc-1", byteLen: 8192, preview: "+const a = 1;" } },
                    { path: "src/b.ts", diff: { deferred: true, blobId: "blob-fc-2", byteLen: 12288, preview: "+const b = 2;" } },
                  ],
                },
              ],
            } as any,
          ],
          updatedAt: Date.now(),
        });
        let releaseFirst!: () => void;
        const holdFirst = new Promise<void>(r => {
          releaseFirst = r;
        });
        const ctrl = createConversationController({
          transport: {
            requestJson: async (reqPath: string, body?: any) => {
              if (reqPath === "/api/read/hydrateOutput") {
                fetchedBlobs.push(body.blobId);
                await holdFirst;
                return { content: body.blobId === "blob-fc-1" ? "@@ a @@\\n+const a = 1;\\n" : "@@ b @@\\n+const b = 2;\\n" };
              }
              return { ok: true };
            },
          },
          threadLiveStore: live,
          receiptStore: receipt,
          sidebarStore: sidebar,
          paneKind: "main",
          paneId: "pane-multi-blob",
          initialThreadId: "thread-multi-blob",
        });
        liveCtrlRef.current = ctrl;
        liveStoreRef.current = live;
        const taskPromise = ctrl.hydrateToolOutput("thread-multi-blob", {
          blobId: "blob-fc-1",
          itemId: "fc-multi-1",
          turnId: "turn-fc-1",
        });
        const pendingByFirst = typeof (ctrl as any).getPendingHydration === "function" ? Boolean((ctrl as any).getPendingHydration("thread-multi-blob", ["blob-fc-1"])) : false;
        const pendingBySecond = typeof (ctrl as any).getPendingHydration === "function" ? Boolean((ctrl as any).getPendingHydration("thread-multi-blob", ["blob-fc-2"])) : false;
        releaseFirst();
        const result = await taskPromise;
        const updatedItem = (live.getState().byThreadId["thread-multi-blob"]?.turns?.[0]?.items?.[0] as any) ?? null;
        ctrl.dispose();
        return {
          fetchedBlobs,
          pendingByFirst,
          pendingBySecond,
          hydrated: result.hydrated,
          hydratedBlobIds: (result as any).hydratedBlobIds ?? null,
          diffA: updatedItem?.changes?.[0]?.diff ?? null,
          diffB: updatedItem?.changes?.[1]?.diff ?? null,
        };
      },
    };
    return () => {
      historyGateRef.current.resolve();
      sidePresence.dispose();
      if (origClip) {
        try {
          Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: origClip } });
        } catch {}
      }
    };
  }, [sidePresence]);

  return (
    <div id="lpk-conv-tool-p1-01-host" data-sub-scene={subScene} data-tick={rerenderTick}>
      {subScene === "lp0028" && sideMounted ? (
        <div id="lp0028-side-box" style={{ width: 460, height: 420, display: "flex", flexDirection: "column" }}>
          <SideSessionView
            context={sideContext as any}
            transport={sideTransport as any}
            composer={sideComposer as any}
            approval={sideApproval as any}
            sidePresence={sidePresence}
            authState={authState as any}
            transportConnected={transportOn}
            fallbackBackend="codex"
            fallbackInstanceId="codex:local"
            fallbackInstanceLabel="Codex"
            fallbackModelId="gpt-5"
            fallbackReasoningEffort="medium"
            models={[]}
            onSyncSideState={(tid, patch, source, scope) => {
              syncStateCallsRef.current.push({ tid, patch, source, scope });
            }}
          />
        </div>
      ) : null}

      {subScene === "lp0636" ? (
        <div id="lp0636-host" style={{ width: 640, display: "flex", flexDirection: "column", gap: 12 }}>
          <div id="lp0636-cmd-box">
            {cmdMounted ? (
              <CommandShellBlock
                commandText="cargo test --lib"
                outputText=""
                outputPreview={"running 120 tests\\ntest ok\\n" + Array.from({ length: 24 }, (_, i) => \`line \${i + 1}\`).join("\\n")}
                outputDeferred={true}
                outputTruncated={false}
                outputSummary="完整输出已延迟存储（64.0 KB），点击加载完整内容"
                resetKey="step-cmd-lp0636"
                deferredBlobIds={["blob-cmd-lp0636"]}
                onHydrate={cmdHydrateHandler}
              />
            ) : null}
          </div>
          <div id="lp0636-generic-box">
            <GenericToolOutputBody
              outputDeferred={true}
              outputPreview="generic deferred preview line 1"
              outputSummary="完整输出已延迟存储（128.0 KB），点击加载完整内容"
              resetKey="step-gen-lp0636"
            />
          </div>
          <div id="lp0636-card-box">
            {cardMounted ? (
              <ToolCallDetailCard
                itemId="card-cmd-lp0636"
                defaultOpen={true}
                toolCall={{
                  toolName: "commandExecution",
                  title: "运行测试",
                  command: "cargo check -p elves-harness",
                  status: "completed",
                  outputDeferred: true,
                  deferredBlobId: "blob-card-lp0636",
                  deferredByteLen: 131072,
                  outputPreview: "Checking elves-harness...\\nFinished dev",
                }}
                onHydrateToolOutput={cardHydrateHandler}
              />
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function SceneLpkP0DomCatalog01() {
  const [sub, setSub] = useState<"opt001" | "datetime" | "side-ui">("opt001");
  const [dtMode, setDtMode] = useState<"datetime" | "date" | "date-range">("datetime");
  const [dtVal, setDtVal] = useState<string | number | null>("2026-12-01T09:30");
  const [dtRange, setDtRange] = useState<{ start: number | null; end: number | null }>({ start: null, end: null });
  const dtChangesRef = useRef<unknown[]>([]);

  const [optBackend, setOptBackend] = useState<"codex" | "claude" | "antigravity">("codex");
  const [optInst, setOptInst] = useState("codex:local");
  const [optModels, setOptModels] = useState<any[]>([]);
  const [optSelected, setOptSelected] = useState("");
  const [optEffort, setOptEffort] = useState("");
  const [optText, setOptText] = useState("");
  const [optTick, setOptTick] = useState(0);
  const optReqsRef = useRef<any[]>([]);
  const optDiskRef = useRef<Map<string, any>>(new Map());
  const optDelayRef = useRef(0);
  const optHydratedEventsRef = useRef<any[]>([]);
  const optCatalogRef = useRef<ReturnType<typeof createComposerCatalogController> | null>(null);

  if (!optCatalogRef.current) {
    const liveStore = createThreadLiveStore();
    const receiptStore = createReceiptStore();
    const sidebarStore = createSidebarStore();
    optCatalogRef.current = createComposerCatalogController({
      transport: {
        requestJson: async (reqPath: string, body?: any) => {
          if (reqPath !== "/api/read/models") return { ok: true };
          optReqsRef.current.push(body);
          if (optDelayRef.current > 0) await new Promise(r => setTimeout(r, optDelayRef.current));
          if (body?.backend === "claude") {
            const isCold = body.instanceId === "claude:wsl:cold";
            const id = isCold ? "claude-sonnet-cold" : "claude-opus-x";
            const name = isCold ? "Claude Sonnet Cold" : "Claude Opus X";
            return {
              ok: true,
              catalogComplete: true,
              ultraReasoningEnabled: true,
              defaultModel: id,
              defaultReasoningEffort: "medium",
              data: [{ id, model: id, displayName: name, supportedReasoningEfforts: [{ reasoningEffort: "medium", label: "Medium" }] }],
            };
          }
          if (body?.backend === "antigravity") {
            return {
              ok: true,
              catalogComplete: true,
              defaultModel: "gemini-4-neon",
              defaultReasoningEffort: "xhigh",
              data: [
                {
                  id: "gemini-4-neon",
                  model: "gemini-4-neon",
                  displayName: "Gemini 4 Neon",
                  supportedReasoningEfforts: [
                    { reasoningEffort: "high", label: "High" },
                    { reasoningEffort: "xhigh", label: "XHigh" },
                  ],
                },
              ],
            };
          }
          return {
            ok: true,
            catalogComplete: true,
            ultraReasoningEnabled: true,
            defaultModel: "gpt-5.4",
            defaultReasoningEffort: "medium",
            data: [
              {
                id: "gpt-5.4",
                model: "gpt-5.4",
                displayName: "GPT-5.4",
                supportedReasoningEfforts: [{ reasoningEffort: "medium", label: "Medium" }],
              },
            ],
          };
        },
        getAuthEpoch: () => 1,
      } as any,
      threadLiveStore: liveStore,
      receiptStore,
      sidebarStore,
      modelCatalogCache: {
        peek: () => null,
        read: async key => optDiskRef.current.get(key) ?? null,
        remember: (key, rec) => {
          optDiskRef.current.set(key, rec);
        },
      },
    });
  }

  const syncOptInstance = useCallback((nextBackend: "codex" | "claude" | "antigravity", nextInst: string) => {
    const ctrl = optCatalogRef.current!;
    setOptBackend(nextBackend);
    setOptInst(nextInst);
    const res = ctrl.syncBackendModels({ backend: nextBackend, instanceId: nextInst, creating: true });
    if (res.snapshot) {
      setOptModels([...res.snapshot.models]);
      setOptSelected(res.snapshot.defaultModel);
      setOptEffort(res.snapshot.defaultReasoningEffort);
    } else {
      setOptModels([]);
      setOptSelected("");
      setOptEffort("");
      void res.promise?.then(snap => {
        if (snap?.models?.length) {
          setOptModels([...snap.models]);
          setOptSelected(snap.defaultModel);
          setOptEffort(snap.defaultReasoningEffort);
        }
        setOptTick(v => v + 1);
      });
    }
    setOptTick(v => v + 1);
  }, []);

  const [sideThreadId, setSideThreadId] = useState("side-persistent-1");
  const [sideEphemeral, setSideEphemeral] = useState(false);
  const [sideMountKey, setSideMountKey] = useState(0);
  const [sideExtraMounted, setSideExtraMounted] = useState(false);
  const [sideConnCount, setSideConnCount] = useState(0);
  const [mobileMode, setMobileMode] = useState(false);
  const [mainThreadId, setMainThreadId] = useState("thread-parent-1");
  const [mainEpoch, setMainEpoch] = useState(1);
  const [readerTabOpen, setReaderTabOpen] = useState(false);
  const sideApiHitsRef = useRef<string[]>([]);
  const sideThreadOverrideRef = useRef<{ status: number; message: string; reason?: string } | null>(null);

  const sideTransport = useMemo(
    () =>
      ({
        request: async (reqPath: string, opts?: any) => {
          sideApiHitsRef.current.push(reqPath);
          const tid = opts?.body?.threadId || sideThreadId;
          if (reqPath === "/api/read/thread") {
            const ov = sideThreadOverrideRef.current;
            if (ov) {
              const err: any = new Error(ov.message);
              err.code = ov.status;
              err.status = ov.status;
              if (ov.reason) err.reason = ov.reason;
              throw err;
            }
            return {
              thread: {
                id: tid,
                title: tid === "side-ephemeral-1" ? "临时侧边测试" : "持久侧边测试",
                viewKind: "side",
                ephemeral: tid === "side-ephemeral-1",
                status: { type: "idle" },
                capabilities: { compact: true, goalComposer: tid !== "side-ephemeral-1" },
                model: "gpt-5.4",
                reasoningEffort: "medium",
              },
            };
          }
          if (reqPath === "/api/read/history") {
            return {
              data: [{ id: "t-side-1", status: "completed", items: [{ id: "a-side-1", type: "agentMessage", text: "侧边初始回复" }] }],
              hasOlder: false,
              hasNewer: false,
            };
          }
          return { ok: true };
        },
        requestJson: async (reqPath: string) => ({ ok: true, path: reqPath }),
        getAuthEpoch: () => 1,
        getAuthScope: () => "lp0085-scope",
      }) as any,
    [sideThreadId],
  );
  const sideComposer = useMemo(() => createComposerController({ transport: sideTransport } as any), [sideTransport]);
  const sideApproval = useMemo(() => createApprovalController({ transport: sideTransport } as any), [sideTransport]);
  const sidePresence = useMemo(
    () =>
      createSidePresenceManager({
        getScope: () => "lp0085-scope",
        isSideIdleReleaseEnabled: () => true,
        isMainConnected: () => true,
        isBackendOnline: () => true,
        isPageLeaving: () => false,
        isDocumentHidden: () => false,
        requestSidePresence: async () => ({ ok: true }),
      }),
    [],
  );

  React.useEffect(() => {
    const ctrl = optCatalogRef.current!;
    const unsub = ctrl.subscribeModelHydrated(ev => {
      optHydratedEventsRef.current.push(ev);
      if (ev.instanceId === optInst) {
        setOptModels([...ev.snapshot.models]);
        setOptSelected(ev.snapshot.defaultModel);
        setOptEffort(ev.snapshot.defaultReasoningEffort);
      }
      setOptTick(v => v + 1);
    });
    return unsub;
  }, [optInst]);

  React.useEffect(() => {
    (window as any).__lpkP0Dom01 = {
      setSub,
      setDtMode: (m: "datetime" | "date" | "date-range") => {
        dtChangesRef.current = [];
        setDtMode(m);
        if (m === "datetime") setDtVal("2026-12-01T09:30");
        else if (m === "date") setDtVal("2026-12-01");
        else setDtRange({ start: null, end: null });
      },
      setDtVal: (v: string | null) => setDtVal(v),
      getDtState: () => ({ val: dtVal, range: dtRange, changes: [...dtChangesRef.current] }),
      syncOptInstance,
      setOptDelay: (ms: number) => {
        optDelayRef.current = ms;
      },
      setOptDiskRecord: (key: string, rec: any) => {
        optDiskRef.current.set(key, rec);
      },
      getOptDiskRecord: (key: string) => optDiskRef.current.get(key) ?? null,
      softInvalidateOpt: () => {
        optCatalogRef.current!.invalidateModelCatalog(null, false);
        setOptTick(v => v + 1);
      },
      resetOptMemoryOnly: () => {
        const oldDisk = new Map(optDiskRef.current);
        optCatalogRef.current!.dispose();
        optCatalogRef.current = null;
        optDiskRef.current = oldDisk;
        setOptModels([]);
        setOptSelected("");
        setOptEffort("");
        setOptTick(v => v + 1);
      },
      getOptState: () => ({
        reqs: [...optReqsRef.current],
        hydrated: [...optHydratedEventsRef.current],
        protoEntry: readModelCatalogForInstance(optInst),
        isLoading: optCatalogRef.current?.isModelsLoading(optInst) ?? false,
        peeked: optCatalogRef.current?.peekCachedModels(optInst, optBackend, { notifyHydrated: false }) ?? null,
        selected: optSelected,
        models: optModels,
      }),
      clearOptLogs: () => {
        optReqsRef.current = [];
        optHydratedEventsRef.current = [];
      },
      mountSide: (tid: string, ephemeral: boolean) => {
        sideThreadOverrideRef.current = null;
        sideApiHitsRef.current = [];
        workspaceStores.threadLive.getState().ingestThreadMeta(tid, {
          id: tid,
          title: ephemeral ? "临时侧边测试" : "持久侧边测试",
          viewKind: "side",
          ephemeral,
          status: { type: "idle" },
          capabilities: { compact: true, goalComposer: !ephemeral },
          sideIdleReleased: false,
          sideThreadExpired: false,
          readOnly: false,
        });
        setMobileMode(false);
        setSideThreadId(tid);
        setSideEphemeral(ephemeral);
      },
      setSideThreadOverride: (ov: { status: number; message: string; reason?: string } | null) => {
        sideThreadOverrideRef.current = ov;
      },
      mountMissingSide: (tid: string, ephemeral: boolean) => {
        sideApiHitsRef.current = [];
        workspaceStores.threadLive.getState().removeThread(tid);
        setMobileMode(false);
        setSideThreadId(tid);
        setSideEphemeral(ephemeral);
        setSideMountKey(k => k + 1);
      },
      readSideMissingDomState: (tid: string) => {
        const host = document.getElementById("lp0085-side-a");
        const paneEl = host?.querySelector('[data-role="conversation-pane"]');
        const missingEl = host?.querySelector('[data-role="conversation-missing-error"]');
        const placeholderTitle = missingEl?.querySelector("strong")?.textContent?.trim() || "";
        const recheckBtn = missingEl?.querySelector("button") as HTMLButtonElement | null;
        const formEl = host?.querySelector('[data-role="prompt-composer"]');
        const expiredBannerEl = host?.querySelector('[data-role="side-expired-banner"]');
        const turnsCount = workspaceStores.threadLive.getState().byThreadId[tid]?.turns?.length ?? 0;
        const domMessageCount = host?.querySelectorAll('[data-role="assistant-body"], [data-role="user-bubble"]').length ?? 0;
        return {
          placeholderTitle,
          turnsCount,
          domMessageCount,
          formHidden: !formEl,
          expiredBannerHidden: !expiredBannerEl,
          isReadOnly: paneEl?.getAttribute("data-readonly") === "true",
          hasRecheckButton: Boolean(recheckBtn),
          checking: Boolean(host?.querySelector('[data-role="ui-state-stage"] [aria-busy="true"]')),
        };
      },
      evaluateSideDockGoalGuards: () => {
        const persistentPane = createConversationPaneIdentity({
          paneId: "side-persistent-guard",
          paneKind: "side",
          backend: "codex",
          threadId: "side-persistent-1",
          capabilityOverrides: { canUseGoalAndSchedule: true },
        });
        const ephemeralPane = createConversationPaneIdentity({
          paneId: "side-ephemeral-guard",
          paneKind: "side",
          backend: "codex",
          threadId: "side-ephemeral-1",
          capabilityOverrides: { canUseGoalAndSchedule: false },
        });
        const persistentGuards = resolveDockStageActionGuards({ pane: persistentPane, connected: true });
        const ephemeralGuards = resolveDockStageActionGuards({ pane: ephemeralPane, connected: true });
        return {
          persistentSupportsGoal: persistentGuards.snapshot.supportsGoal,
          persistentIsTemp: persistentGuards.snapshot.isTemporarySideThread,
          ephemeralSupportsGoal: ephemeralGuards.snapshot.supportsGoal,
          ephemeralIsTemp: ephemeralGuards.snapshot.isTemporarySideThread,
        };
      },
      dispatchSideIdle: (tid: string, ephemeral: boolean) => {
        workspaceStores.threadLive.getState().ingestThreadMeta(tid, {
          ephemeral,
          sideIdleReleased: true,
          ...(ephemeral ? { readOnly: true } : {}),
        });
      },
      setSideExtraMounted,
      spamConnectTrue: () => {
        for (let i = 0; i < 15; i++) setSideConnCount(c => c + 1);
      },
      getSideApiHits: () => [...sideApiHitsRef.current],
      broadcastTitleToLive: (tid: string, title: string) => {
        workspaceStores.threadLive.getState().ingestThreadMeta(tid, { title });
      },
      getLiveLeases: (tid: string) => {
        const owners = workspaceStores.threadLive.getState().sessionLeases?.[tid];
        return owners ? [...owners] : [];
      },
      runDualLeaseCheck: () => {
        const live = createThreadLiveStore();
        const receipt = createReceiptStore();
        const sidebar = createSidebarStore();
        const mockTransport = { requestJson: async () => ({ ok: true }) } as any;
        const paneA = createConversationController({
          transport: mockTransport,
          threadLiveStore: live,
          receiptStore: receipt,
          sidebarStore: sidebar,
          paneKind: "main",
          paneId: "pane-main-shared",
          initialThreadId: "side-persistent-1",
        });
        const paneB = createConversationController({
          transport: mockTransport,
          threadLiveStore: live,
          receiptStore: receipt,
          sidebarStore: sidebar,
          paneKind: "side",
          paneId: "pane-side-shared",
          initialThreadId: "side-persistent-1",
        });
        live.getState().ingestThreadMeta("side-persistent-1", { id: "side-persistent-1", title: "双面板同步标题" });
        const countBefore = live.getState().getSessionLeaseCount("side-persistent-1");
        const titleB = live.getState().byThreadId["side-persistent-1"]?.thread?.title || "";
        paneB.dispose();
        const countAfterB = live.getState().getSessionLeaseCount("side-persistent-1");
        const hasLeaseAfterB = live.getState().hasSessionLease("side-persistent-1");
        paneA.dispose();
        const countAfterA = live.getState().getSessionLeaseCount("side-persistent-1");
        return { countBefore, titleB, countAfterB, hasLeaseAfterB, countAfterA };
      },
      runReaderEscCheck: () => {
        let mainStops = 0;
        let closeReaderCalls = 0;
        let focusToggleCalls = 0;
        let lastOutcome = "";
        const readerBtn = document.getElementById("lp0085-non-pane-tab") as HTMLElement | null;
        const mainBtn = document.getElementById("lp0085-ui003-btn") as HTMLElement | null;
        const readerEl = readerBtn?.closest(".workspace-reader") as HTMLElement | null;
        const hostEl = readerEl?.parentElement ?? document.body;

        const onReaderKeyDown = (event: KeyboardEvent) => {
          lastOutcome = handleDesktopReaderEscape(event, {
            activeScopeKey: "lp0085-scope",
            sessionOpen: true,
            activeTabKind: "changes",
            fileContextMenuOpen: false,
            doc: document,
            closeFileContextMenu: () => {},
            hidePanel: () => {
              closeReaderCalls += 1;
            },
            focusToggle: () => {
              focusToggleCalls += 1;
            },
          });
        };
        const onHostKeyDown = (event: KeyboardEvent) => {
          const target = event.target as HTMLElement | null;
          if (event.key === "Escape" && !event.defaultPrevented && target && !target.closest(".workspace-reader")) {
            mainStops += 1;
          }
        };

        readerEl?.addEventListener("keydown", onReaderKeyDown);
        hostEl.addEventListener("keydown", onHostKeyDown);
        try {
          // 1) 焦点位于右侧 .workspace-reader 非对话标签：由双参 handleDesktopReaderEscape 消费并阻止冒泡，关闭右栏且不触发主会话停止
          readerBtn?.focus();
          const readerEscEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
          readerBtn?.dispatchEvent(readerEscEvent);
          const readerOutcome = lastOutcome;
          const readerDefaultPrevented = readerEscEvent.defaultPrevented;
          const closeReaderAfterReaderEsc = closeReaderCalls;
          const focusToggleAfterReaderEsc = focusToggleCalls;
          const mainStopsAfterReaderEsc = mainStops;

          // 2) 焦点位于主工作区按钮（.workspace-reader 外）：事件冒泡至主工作区停止监听，触发 mainStops 且不误关右栏
          mainBtn?.focus();
          const mainEscEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
          mainBtn?.dispatchEvent(mainEscEvent);
          const mainDefaultPrevented = mainEscEvent.defaultPrevented;
          const closeReaderAfterMainEsc = closeReaderCalls;
          const mainStopsAfterMainEsc = mainStops;

          return {
            handled: readerOutcome,
            readerDefaultPrevented,
            closeReader: closeReaderAfterReaderEsc,
            focusToggle: focusToggleAfterReaderEsc,
            mainStops: mainStopsAfterReaderEsc,
            insideReader: Boolean(readerBtn?.closest(".workspace-reader")),
            mainInsideReader: Boolean(mainBtn?.closest(".workspace-reader")),
            mainDefaultPrevented,
            closeReaderAfterMainEsc,
            mainStopsAfterMainEsc,
          };
        } finally {
          readerEl?.removeEventListener("keydown", onReaderKeyDown);
          hostEl.removeEventListener("keydown", onHostKeyDown);
        }
      },
      runMobileSideFlow: async () => {
        setMobileMode(true);
        setReaderTabOpen(false);
        setMainThreadId("thread-parent-1");
        setMainEpoch(1);
        workspaceStores.threadLive.getState().ingestTurnsPatch("thread-parent-1", {
          mode: "replace",
          turns: [{ id: "pt-1", status: "completed", items: [{ id: "pa-1", type: "agentMessage", text: "父主会话正文 A" }] }],
          updatedAt: Date.now(),
        });
        workspaceStores.threadLive.getState().ingestTurnsPatch("side-shared-1", {
          mode: "replace",
          turns: [{ id: "st-1", status: "completed", items: [{ id: "sa-1", type: "agentMessage", text: "侧边初始回复" }] }],
          updatedAt: Date.now(),
        });
        let epoch = 1;
        const route = await dispatchOpenSideSession(
          { threadId: "side-shared-1", title: "共享侧边" },
          {
            isMobileLayout: true,
            parentThreadId: "thread-parent-1",
            openPanelTab: () => {
              setReaderTabOpen(true);
              return true;
            },
            openMobilePage: async item => {
              epoch += 1;
              setMainThreadId(item.threadId);
              setMainEpoch(epoch);
            },
            markRead: async () => {},
          },
        );
        workspaceStores.threadLive.getState().ingestTurnsPatch("side-shared-1", {
          mode: "upsert",
          turns: [{ id: "side-turn-mobile", status: "completed", items: [{ id: "side-am1", type: "agentMessage", text: "手机端实时更新" }] }],
          updatedAt: Date.now(),
        });
        const sideEpoch = epoch;
        return { route, sideEpoch };
      },
      returnMobileParent: () => {
        setMainThreadId("thread-parent-1");
        setMainEpoch(e => e + 1);
      },
      getUi004Efforts: () =>
        resolveComposerReasoningEffortOptions(
          {
            id: "kimi-k3.1-pro",
            displayName: "Kimi K3.1 Pro",
            supportedReasoningEfforts: [
              { reasoningEffort: "minimal", label: "Minimal" },
              { reasoningEffort: "low", label: "Low" },
              { reasoningEffort: "medium", label: "Medium" },
              { reasoningEffort: "high", label: "High" },
              { reasoningEffort: "xhigh", label: "Xhigh" },
              { reasoningEffort: "max", label: "Max" },
              { reasoningEffort: "ultra", label: "Ultra" },
            ],
          },
          { allowUltra: true },
        ),
    };
  }, [dtRange, dtVal, optBackend, optInst, optModels, optSelected, syncOptInstance]);

  const dtDay = (d: number, h = 0) => new Date(2026, 11, d, h).getTime();
  const mainSlice = workspaceStores.threadLive(s => s.byThreadId[mainThreadId]);
  const mainItems = useMemo(() => projectTurnsToTranscript(mainSlice?.turns, { backend: "codex" }), [mainSlice?.turns]);
  const optPane = useMemo(
    () =>
      createConversationPaneIdentity({
        paneId: "main-pane",
        paneKind: "main",
        backend: optBackend,
        threadId: null,
        bindingEpoch: 1,
      }),
    [optBackend],
  );
  const ui004Models = useMemo(
    () => [
      {
        id: "kimi-k3.1-pro",
        model: "kimi-k3.1-pro",
        displayName: "Kimi K3.1 Pro",
        supportedReasoningEfforts: [
          { reasoningEffort: "minimal", label: "Minimal" },
          { reasoningEffort: "low", label: "Low" },
          { reasoningEffort: "medium", label: "Medium" },
          { reasoningEffort: "high", label: "High" },
          { reasoningEffort: "xhigh", label: "Xhigh" },
          { reasoningEffort: "max", label: "Max" },
          { reasoningEffort: "ultra", label: "Ultra" },
        ],
      },
    ],
    [],
  );

  return (
    <div id="lpk-p0-dom-01-host" data-sub={sub} data-opt-tick={optTick} data-conn-tick={sideConnCount}>
      {sub === "opt001" ? (
        <div id="lp0085-opt001-pane" style={{ height: 420, display: "flex", flexDirection: "column" }}>
          <ConversationPane
            pane={optPane}
            items={[]}
            creating
            selectedInstanceId={optInst}
            models={optModels}
            selectedModelId={optSelected}
            onModelChange={setOptSelected}
            reasoningEffort={optEffort}
            onReasoningEffortChange={setOptEffort}
            composerText={optText}
            onComposerTextChange={setOptText}
            connected
            projects={[{ id: "p-1", name: "TestProj", cwd: "E:/code/test" }]}
            selectedProjectId="p-1"
            onSubmitPrompt={() => {}}
          />
        </div>
      ) : null}

      {sub === "datetime" ? (
        <div id="lp0085-dt-wrap" style={{ width: 320, margin: 24 }}>
          {dtMode === "datetime" ? (
            <DateTimePicker
              id="lp0085-picker"
              label="发送时间"
              mode="datetime"
              triggerMode="icon"
              size="md"
              value={dtVal}
              minMs={dtDay(1, 9)}
              maxMs={dtDay(2, 9)}
              presets={[
                { label: "今天 10:00", resolve: () => dtDay(1, 10) },
                { label: "超范围预设", resolve: () => dtDay(5, 10) },
              ]}
              onChange={(ms, formatted) => {
                setDtVal(ms);
                dtChangesRef.current.push(formatted);
              }}
            />
          ) : dtMode === "date" ? (
            <DateTimePicker
              id="lp0085-picker"
              label="发送时间"
              mode="date"
              triggerMode="trigger"
              size="sm"
              compact
              value={dtVal}
              onChange={(ms, formatted) => {
                setDtVal(ms);
                dtChangesRef.current.push(formatted);
              }}
            />
          ) : (
            <DateTimePicker
              id="lp0085-picker"
              label="发送时间"
              mode="date-range"
              size="lg"
              placeholder="全部时间"
              startMs={dtRange.start}
              endMs={dtRange.end}
              presets={[{ label: "12月5日至12日", resolve: () => ({ start: dtDay(5), end: dtDay(12) }) }]}
              onRangeChange={(s, e) => {
                setDtRange({ start: s, end: e });
                dtChangesRef.current.push([s, e]);
              }}
            />
          )}
        </div>
      ) : null}

      {sub === "side-ui" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div id="lp0085-ui003-bar" style={{ display: "flex", gap: 8 }}>
            <Button id="lp0085-ui003-btn" variant="secondary">
              指针与键盘焦点校验
            </Button>
          </div>
          <div className="workspace-reader" data-open={readerTabOpen ? "true" : "false"}>
            <button id="lp0085-non-pane-tab" type="button" className="workspace-reader-tab-select">
              变更列表
            </button>
          </div>
          <div id="lp0085-main-mobile" style={{ height: 220, display: "flex", flexDirection: "column" }}>
            <ConversationPane
              pane={createConversationPaneIdentity({
                paneId: "main-pane",
                paneKind: "main",
                backend: "codex",
                threadId: mainThreadId,
                bindingEpoch: mainEpoch,
              })}
              items={mainItems}
              models={ui004Models}
              selectedModelId="kimi-k3.1-pro"
              reasoningEffort="xhigh"
              allowUltraEffort
              connected
              onSubmitPrompt={() => {}}
            />
          </div>
          {!mobileMode ? (
            <div style={{ display: "flex", gap: 8 }}>
              <div id="lp0085-side-a" style={{ height: 340, flex: 1, display: "flex", flexDirection: "column" }}>
                <SideSessionView
                  key={\`side-a-\${sideMountKey}\`}
                  context={{
                    tab: {
                      id: "tab-side-a",
                      kind: "side",
                      title: sideEphemeral ? "临时侧边测试" : "持久侧边测试",
                      threadId: sideThreadId,
                      sideSessionData: { threadId: sideThreadId, ephemeral: sideEphemeral },
                    } as any,
                    scopeKey: "lp0085-scope",
                    threadId: sideThreadId,
                    visible: true,
                  }}
                  transport={sideTransport}
                  composer={sideComposer}
                  approval={sideApproval}
                  sidePresence={sidePresence}
                  authState={{ authenticated: true, readOnly: false, authScope: "lp0085-scope", deviceId: "dev-1", sessionSnapshot: { device: { id: "dev-1" }, serviceConnected: true, capabilities: { compact: true, goalComposer: true, sideIdleRelease: true, localFiles: true, images: true } }, capabilities: { compact: true, goalComposer: true, sideIdleRelease: true, localFiles: true, images: true } } as any}
                  transportConnected
                  fallbackBackend="codex"
                  fallbackInstanceId="codex:local"
                  fallbackInstanceLabel="Codex"
                  fallbackModelId="gpt-5.4"
                  fallbackReasoningEffort="medium"
                  models={ui004Models}
                />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SceneAbaCrossWidthRace() {
  const [threadId, setThreadId] = useState<"A" | "B">("A");
  const [streamSeqA, setStreamSeqA] = useState(0);
  const [olderCountA, setOlderCountA] = useState(0);
  const [isRunningA, setIsRunningA] = useState(true);
  const snapshotStore = useMemo(() => createTranscriptScrollSnapshotStore(), []);
  const readerStore = useMemo(() => createReaderStore(), []);
  const pushController = useMemo(
    () => createPanelPushController({ initialRightOpen: true, initialRightWidthPx: 520 }),
    [],
  );
  const [pushState, setPushState] = useState(() => pushController.getState());
  React.useEffect(() => pushController.subscribe(setPushState), [pushController]);
  const committedScopeRef = useRef<string>("A");
  const switchGuardLogRef = useRef<
    Array<{ fromScope: string; toScope: string; staleRightOpen: boolean; openTarget: boolean; rightOpenVisual: boolean }>
  >([]);
  useLayoutEffect(() => {
    committedScopeRef.current = threadId;
    if (readerStore.getState().activeScopeKey !== threadId) {
      readerStore.getState().setActiveSessionScope(threadId);
    }
  }, [readerStore, threadId]);

  useLayoutEffect(() => {
    readerStore.getState().openTab({ kind: "side", threadId: "side-a", title: "侧边A" }, "A");
    readerStore.getState().setPanelOpen(true, "A");
    readerStore.getState().setPanelOpen(false, "B");
  }, [readerStore]);

  const itemsA = useMemo(() => {
    const older = Array.from({ length: olderCountA }, (_, i) => ({
      id: \`older-\${olderCountA - i}\`,
      turnId: \`turn-older-\${olderCountA - i}\`,
      height: 110,
      text: \`历史旧轮次 \${olderCountA - i}：顶部 prepend 稳定性核验段落\`,
    }));
    const base = Array.from({ length: 18 }, (_, i) => ({
      id: \`msg-\${i % 4}\`,
      turnId: \`turn-a-\${i}\`,
      height: i % 3 === 0 ? 180 : 120,
      text: \`会话A 轮次 \${i}：跨列宽与同名 rowId 稳定性核验正文 \${"甲乙丙丁戊".repeat(8)}\`,
    }));
    const tail = {
      id: "stream-tail",
      turnId: "turn-a-live",
      streaming: isRunningA,
      height: 120 + streamSeqA * 22,
      text: Array.from({ length: 2 + streamSeqA }, (_, idx) => \`流式增量第 \${idx + 1} 行：验证切离瞬间零丢贴底\`).join("\\n"),
    };
    return [...older, ...base, tail];
  }, [isRunningA, olderCountA, streamSeqA]);

  const itemsB = useMemo(
    () =>
      Array.from({ length: 14 }, (_, i) => ({
        id: \`b-msg-\${i}\`,
        turnId: \`turn-b-\${i}\`,
        height: 130,
        text: \`宽屏无右栏会话B 第 \${i} 行\`,
      })),
    [],
  );

  React.useEffect(() => {
    (window as any).__abaRace = {
      switchTo: (next: "A" | "B") => setThreadId(next),
      pushStream: (delta = 1) => setStreamSeqA(prev => prev + delta),
      prependOlder: (count = 8) => setOlderCountA(prev => prev + count),
      setRunning: (active: boolean) => setIsRunningA(active),
      getReaderOpen: () => readerStore.getState().sessions[threadId]?.open === true,
      getActiveThread: () => threadId,
      getSwitchGuardLog: () => [...switchGuardLogRef.current],
    };
    return () => {
      delete (window as any).__abaRace;
    };
  }, [readerStore, threadId]);

  const isSwitchingScope = committedScopeRef.current !== threadId;
  const openTarget = threadId === "A";
  const rightPushSnap = pushState.right;
  const settledRightOpen = rightPushSnap.isPreparing ? !rightPushSnap.open : rightPushSnap.open;
  // 与生产 WorkspaceApp 对齐：切会话首帧（isSwitchingScope=true）时 pushState.right 仍为上一会话的旧帧开关态，
  // 错帧守卫立即按目标态 openTarget 瞬切轨道，避免首帧闪现错误列宽；同会话稳态下则按真实 panelPushController 状态驱动。
  const rightOpenVisual = isSwitchingScope ? openTarget : settledRightOpen;
  if (isSwitchingScope) {
    switchGuardLogRef.current.push({
      fromScope: committedScopeRef.current,
      toScope: threadId,
      staleRightOpen: settledRightOpen,
      openTarget,
      rightOpenVisual,
    });
  }
  const activeItems = threadId === "A" ? itemsA : itemsB;
  const readerTrack = rightOpenVisual ? "520px" : "0px";

  return (
    <div
      id="aba-grid-host"
      data-thread-id={threadId}
      style={{
        display: "grid",
        gridTemplateColumns: \`minmax(320px, 1fr) \${readerTrack}\`,
        width: 1120,
        height: 640,
        overflow: "hidden",
      }}
    >
      <div id="aba-main-col" style={{ minWidth: 0, height: 640, display: "flex", flexDirection: "column" }}>
        <VirtualizedTranscript
          key={threadId}
          sessionKey={threadId}
          items={activeItems}
          isRunning={threadId === "A" && isRunningA}
          scrollSnapshotStore={snapshotStore}
          onAtTopLoadOlder={threadId === "A" ? () => setOlderCountA(prev => prev + 6) : undefined}
          renderItem={item => (
            <div style={{ minHeight: item.height, padding: "10px 12px", borderBottom: "1px solid #333", whiteSpace: "pre-wrap" }}>
              {item.text}
            </div>
          )}
        />
      </div>
      <div style={{ minWidth: 0, height: 640, overflow: "hidden" }}>
        <WorkspaceReader
          store={readerStore}
          sessionScopeKey={threadId}
          panelPushController={pushController}
          isMobile={false}
          maxAvailableWidth={520}
          renderSideSession={() => <div style={{ padding: 12 }}>侧边 A 占位</div>}
        />
      </div>
    </div>
  );
}

function SceneC1C2CrossChecks() {
  const [items, setItems] = useState(() =>
    Array.from({ length: 40 }, (_, i) => ({
      id: \`row-\${i}\`,
      turnId: \`turn-\${i}\`,
      height: 140,
      text: \`交叉验证轮次 \${i}：用于检验编辑 Pin、截断骤缩与 DETACHED 回归贴底 \${"甲乙丙丁".repeat(6)}\`,
    })),
  );
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const [isDetached, setIsDetached] = useState(false);
  const [isRunning, setIsRunning] = useState(true);
  const [returnCalls, setReturnCalls] = useState(0);
  const [userSendSignal, setUserSendSignal] = useState(0);
  const snapshotStore = useMemo(() => createTranscriptScrollSnapshotStore(), []);
  const anchorRef = useRef<any>(null);

  React.useEffect(() => {
    (window as any).__c1c2 = {
      setPinnedIds,
      truncateTo: (count: number) => setItems(prev => prev.slice(0, count)),
      appendRows: (count: number) =>
        setItems(prev => [
          ...prev,
          ...Array.from({ length: count }, (_, idx) => ({
            id: \`tail-\${prev.length + idx}\`,
            turnId: \`turn-tail-\${prev.length + idx}\`,
            height: 160,
            text: \`后台追加最新轮次 \${prev.length + idx}\`,
          })),
        ]),
      setIsDetached,
      setIsRunning,
      triggerSend: () => setUserSendSignal(s => s + 1),
      returnToLiveTailWithTail: (tailCount: number) => {
        setReturnCalls(c => c + 1);
        setItems(prev => [
          ...prev,
          ...Array.from({ length: tailCount }, (_, idx) => ({
            id: \`live-tail-\${prev.length + idx}\`,
            turnId: \`turn-live-\${prev.length + idx}\`,
            height: 160,
            text: \`最新尾页轮次 \${prev.length + idx}\`,
          })),
        ]);
        setIsDetached(false);
      },
      getReturnCalls: () => returnCalls,
      getAutoFollow: () => anchorRef.current?.getState?.().autoFollow ?? null,
      getShowJump: () => anchorRef.current?.getState?.().showJumpToBottom ?? null,
    };
    return () => {
      delete (window as any).__c1c2;
    };
  }, [returnCalls]);

  return (
    <div id="c1c2-host" style={{ width: 720, height: 600, display: "flex", flexDirection: "column" }}>
      <VirtualizedTranscript
        sessionKey="c1c2-session"
        items={items}
        pinnedItemIds={pinnedIds}
        isDetached={isDetached}
        isRunning={isRunning}
        userSendSignal={userSendSignal}
        scrollSnapshotStore={snapshotStore}
        scrollAnchorRef={anchorRef}
        onReturnToLatest={() => (window as any).__c1c2?.returnToLiveTailWithTail(3)}
        renderItem={item => (
          <div style={{ minHeight: item.height, padding: "10px 12px", borderBottom: "1px solid #333" }}>{item.text}</div>
        )}
      />
    </div>
  );
}

function SceneUi045DeviceSurface() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [isDesktopClient, setIsDesktopClient] = useState(true);
  const [inMobileFullScreen, setInMobileFullScreen] = useState(false);
  const [showReader, setShowReader] = useState(false);
  const [showUncontrolledPane, setShowUncontrolledPane] = useState(false);
  const [quotedTexts, setQuotedTexts] = useState<string[]>([]);
  const uncontrolledPane = useMemo(() => makePane("ui045-r2-pane", "main", "codex", "th-ui045-r2"), []);
  const uncontrolledItems = useMemo(
    () => [
      {
        id: "ui045-r2-u1",
        turnId: "t-r2-1",
        role: "user" as const,
        text: "未传 isDesktopClient prop 的桌面窄窗右键菜单验证消息",
        media: [
          {
            id: "ui045-r2-img-1",
            kind: "image" as const,
            url: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
            alt: "r2-test.png",
          },
        ],
      },
    ],
    [],
  );
  const readerStore = useMemo(() => {
    const store = createReaderStore();
    store.getState().setActiveSessionScope("ui045-scope");
    store.getState().openTab(
      {
        kind: "file",
        title: "README.md",
        path: "README.md",
        loadState: "ready",
        fileData: { path: "README.md", content: "桌面窄窗全屏阅读器测试正文内容用于划词引用回归验证", size: 64, truncated: false },
      } as any,
      "ui045-scope",
    );
    store.getState().setPanelOpen(true, "ui045-scope");
    return store;
  }, []);

  React.useEffect(() => {
    (window as any).__ui045 = {
      setIsDesktopClient,
      setInMobileFullScreen,
      setShowReader,
      setShowUncontrolledPane,
      clearQuotedTexts: () => setQuotedTexts([]),
      getQuotedTexts: () => quotedTexts,
    };
  }, [quotedTexts]);

  return (
    <div id="ui045-stage" ref={hostRef} className="messages relative flex flex-col gap-4 p-4">
      <div className="message group/msg user" data-message-id="ui045-user-1" data-role="user">
        <div className="user-bubble rounded-[12px] bg-hover px-3 py-2 text-fg">
          <p id="ui045-user-text">这是桌面粗指针主机回归测试的用户提问正文内容</p>
        </div>
        <MessageActionBar
          item={{ id: "ui045-user-1", turnId: "t-ui045", kind: "user", text: "这是桌面粗指针主机回归测试的用户提问正文内容", createdAtMs: BASE_TS } as any}
          isUser
          canCopy
          canEdit
          canFork={false}
          nowMs={BASE_TS + 60_000}
          onCopy={() => {}}
          onEdit={() => {}}
        />
      </div>
      <div className="message group/msg assistant" data-message-id="ui045-asst-1" data-role="assistant">
        <div className="markdown text-fg">
          <p id="ui045-asst-text">这是用于验证桌面粗指针无悬停主机下划词引用浮动条与悬停操作栏的助手回复正文</p>
        </div>
        <MessageActionBar
          item={{ id: "ui045-asst-1", turnId: "t-ui045", kind: "assistant", text: "这是用于验证桌面粗指针无悬停主机下划词引用浮动条与悬停操作栏的助手回复正文", createdAtMs: BASE_TS + 30_000 } as any}
          isUser={false}
          canCopy
          canEdit={false}
          canFork
          nowMs={BASE_TS + 60_000}
          onCopy={() => {}}
          onFork={() => {}}
        />
      </div>
      {showUncontrolledPane ? (
        <div id="ui045-r2-pane-host" style={{ height: 260, display: "flex", flexDirection: "column" }}>
          <ConversationPane pane={uncontrolledPane} items={uncontrolledItems} showUserMessageNavRail={false} />
        </div>
      ) : null}
      {showReader ? (
        <WorkspaceReader
          store={readerStore}
          sessionScopeKey="ui045-scope"
          isDesktopClient={isDesktopClient}
          isAndroidContainer={false}
          collectedQuoteCount={quotedTexts.length}
          onQuoteSelection={payload => {
            setQuotedTexts(prev => [...prev, payload.text]);
          }}
        />
      ) : null}
      <QuoteSelectionToolbar
        containerRef={hostRef}
        sessionKey="ui045-session"
        enabled={!showReader}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={false}
        inMobileFullScreen={inMobileFullScreen}
        collectedQuoteCount={quotedTexts.length}
        onQuoteSelection={payload => {
          setQuotedTexts(prev => [...prev, payload.text]);
          return { ok: true, count: quotedTexts.length + 1 };
        }}
      />
    </div>
  );
}

function ConversationDomFixtureApp() {
  const [scene, setScene] = useState<string>("main-layers");
  const runtimeErrorsRef = useRef<string[]>([]);

  React.useEffect(() => {
    const onError = (ev: ErrorEvent) => runtimeErrorsRef.current.push(ev.message || "error");
    const onRejection = (ev: PromiseRejectionEvent) => runtimeErrorsRef.current.push(String(ev.reason));
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    (window as any).__convDom = {
      setScene,
      getRuntimeErrors: () => [...runtimeErrorsRef.current],
      enhanceMessageInlineQuotes,
      reconcileHtmlBlockPreservingMedia,
      enhanceInlineQuoteElements,
      splitQuestionOptionDisplay,
      hashSubagentVariant,
      SUBAGENT_VARIANT_COLORS,
    };
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  return (
    <TooltipProvider>
      <div id="conv-dom-root" data-scene={scene} style={{ padding: 12 }}>
        {scene === "main-layers" ? <SceneMainLayers /> : null}
        {scene === "approvals-questions" ? <SceneApprovalsQuestions /> : null}
        {scene === "elicitation-w28" ? <SceneElicitationW28 /> : null}
        {scene === "agy-steering-edit" ? <SceneAgySteeringEdit /> : null}
        {scene === "goal-events" ? <SceneGoalEvents /> : null}
        {scene === "nav-rail" ? <SceneNavRail /> : null}
        {scene === "virtual-multi-pane" ? <SceneVirtualMultiPane /> : null}
        {scene === "lpk-transcript-02" ? <SceneLpkTranscript02 /> : null}
        {scene === "lpk-root-pane-02" ? <SceneLpkRootPane02 /> : null}
        {scene === "lpk-pane-goal-01" ? <SceneLpkPaneGoal01 /> : null}
        {scene === "lpk-question-reply-p0-01" ? <SceneLpkQuestionReplyP001 /> : null}
        {scene === "lpk-conv-tool-p1-01" ? <SceneLpkConvToolP101 /> : null}
        {scene === "lpk-p0-dom-catalog-01" ? <SceneLpkP0DomCatalog01 /> : null}
        {scene === "aba-cross-width-race" ? <SceneAbaCrossWidthRace /> : null}
        {scene === "c1-c2-cross-checks" ? <SceneC1C2CrossChecks /> : null}
        {scene === "ui045-device-surface" ? <SceneUi045DeviceSurface /> : null}
      </div>
    </TooltipProvider>
  );
}

const stage = document.getElementById("stage");
if (stage) {
  createRoot(stage).render(<ConversationDomFixtureApp />);
}
`;

async function buildConversationFixtureRoutes() {
  return buildVirtualWorkspaceFixtureRoutes({
    repoRoot: REPO_ROOT,
    pluginName: "virtual-conversation-pane-dom-entry",
    virtualEntryId: VIRTUAL_ENTRY_ID,
    virtualEntryCode: VIRTUAL_ENTRY_CODE,
    entryFileName: "conv-fixture.js",
    cssFileName: "conv-fixture.css",
    htmlRoute: "/__conversation-pane-dom-fixture.html",
    includeStyleCss: true,
    bodyStyle: "margin:0;background:var(--bg,#111);color:var(--fg,#eee);",
    stageId: "stage",
  });
}

async function startFixtureServer(routes) {
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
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

test("真实无头 Chromium DOM 验收：会话正文四层结构、AGY Fork 排除、W-28、T-D6、OPT-023、导览与虚拟化全量回归", async t => {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到 Chromium/Edge，跳过真实浏览器验证");
    return;
  }

  const routes = await buildConversationFixtureRoutes();
  const server = await startFixtureServer(routes);
  let browser = null;
  let cdp = null;

  const setViewport = async (width, height, mobile = false) => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
  };

  const switchScene = async (sceneName, waitSelector) => {
    await cdp.eval(`window.__convDom.setScene(${JSON.stringify(sceneName)})`);
    await waitForPageCondition(
      cdp,
      `document.getElementById("conv-dom-root")?.dataset.scene === ${JSON.stringify(sceneName)} && Boolean(document.querySelector(${JSON.stringify(waitSelector)}))`,
      { timeoutMs: 6000 },
    );
  };

  try {
    browser = await launchHeadlessBrowserProcess({
      executablePath: executable,
      prefix: "elves-conv-pane-dom-",
      windowSize: "1280,860",
    });
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await setViewport(1280, 860, false);
    await cdp.send("Page.navigate", { url: `${server.baseUrl}/__conversation-pane-dom-fixture.html` });
    await waitForPageCondition(cdp, `Boolean(window.__convDom && document.querySelector('[data-message-id="u-four-layers"]'))`, { timeoutMs: 10000 });

    /* ==================== 1. 用户消息四层顺序、文件去重、静态引用、空气泡隐藏与灯箱（PC & 手机） ==================== */
    await t.test("1. 用户消息严格四层独立兄弟顺序、文件胶囊去重、静态引用条与 MediaLightbox（PC 1280×860 & 手机 390×844）", async () => {
      const pc = await cdp.eval(`(() => {
        const msg = document.querySelector('[data-message-id="u-four-layers"]');
        const attachments = msg.querySelector('.user-attachments');
        const files = msg.querySelector('.user-file-attachments');
        const quotes = msg.querySelector('.message-quotes-bar');
        const bubble = msg.querySelector('.user-bubble');
        const order = [attachments, files, quotes, bubble].map(el => Boolean(el));
        const sameParent = Boolean(attachments && files && quotes && bubble && attachments.parentElement === files.parentElement && files.parentElement === quotes.parentElement && quotes.parentElement === bubble.parentElement);
        const siblingIndices = sameParent
          ? [attachments, files, quotes, bubble].map(el => Array.from(el.parentElement.children).indexOf(el))
          : [];
        const strictlyIncreasing = siblingIndices.length === 4 && siblingIndices[0] < siblingIndices[1] && siblingIndices[1] < siblingIndices[2] && siblingIndices[2] < siblingIndices[3];
        const notNestedInBubble = Boolean(bubble && !bubble.contains(attachments) && !bubble.contains(files) && !bubble.contains(quotes));

        const fileChips = Array.from(files.querySelectorAll('[data-role="user-file-capsule"]'));
        const fileTexts = fileChips.map(el => el.textContent.trim());
        const fileIconsCount = files.querySelectorAll('[data-file-icon]').length;
        const filesStyle = getComputedStyle(files);
        const fileChipHeight = fileChips[0]?.getBoundingClientRect().height ?? 0;

        const quoteChips = Array.from(quotes.querySelectorAll('[data-role="static-quote-pill"]'));
        const quoteTexts = quoteChips.map(el => el.textContent.trim());
        const quoteExpandBtns = quotes.querySelectorAll('button[aria-expanded]').length;

        const quoteOnlyMsg = document.querySelector('[data-message-id="u-quote-only"]');
        const quoteOnlyHasBubble = Boolean(quoteOnlyMsg?.querySelector('.user-bubble'));
        const quoteOnlyHasQuotes = Boolean(quoteOnlyMsg?.querySelector('.message-quotes-bar'));

        const firstImgThumb = attachments.querySelector('button[aria-label]');
        firstImgThumb?.click();

        return {
          order,
          sameParent,
          strictlyIncreasing,
          notNestedInBubble,
          fileTexts,
          fileIconsCount,
          filesFlexWrap: filesStyle.flexWrap,
          filesOverflowY: filesStyle.overflowY,
          filesOverscrollX: filesStyle.overscrollBehaviorX,
          fileChipHeight,
          quoteTexts,
          quoteExpandBtns,
          quoteOnlyHasBubble,
          quoteOnlyHasQuotes,
        };
      })()`);

      assert.deepEqual(pc.order, [true, true, true, true], "四层结构必须全部渲染");
      assert.equal(pc.sameParent, true, "四层必须为同级独立兄弟节点");
      assert.equal(pc.strictlyIncreasing, true, "四层 DOM 顺序必须严格为：图片/视频 → 文件胶囊 → 静态引用条 → 正文气泡");
      assert.equal(pc.notNestedInBubble, true, "前三层不得嵌套进 .user-bubble");
      assert.equal(pc.filesFlexWrap, "nowrap", "文件胶囊栏必须单行不折行");
      assert.equal(pc.filesOverflowY, "hidden", "文件胶囊栏不得产生纵向滚动条");
      assert.equal(pc.filesOverscrollX, "contain", "文件胶囊栏横向滑动须隔离滚动穿透");
      assert.ok(pc.fileIconsCount >= 2, "文件胶囊必须复用 @elves/ui FileIcon");
      assert.ok(pc.fileTexts.some(t => t.includes("design.md")) && pc.fileTexts.some(t => t.includes("extra.ts")), "必须包含附件与未被引用覆盖的文件胶囊");
      assert.equal(
        pc.fileTexts.some(t => t === "app.ts"),
        false,
        "已被工作区引用覆盖的 src/app.ts 不得在文件胶囊栏重复渲染",
      );
      assert.ok(pc.fileChipHeight > 0 && pc.fileChipHeight <= 40, `文件胶囊高度不得被 80px 图片撑高，实测 ${pc.fileChipHeight}px`);
      assert.equal(pc.quoteExpandBtns, 0, "静态引用条严禁出现展开按钮");
      assert.equal(
        pc.quoteTexts.some(t => t.includes("AI 回复")),
        false,
        "静态引用条不得保留“AI 回复”等冗余来源前缀",
      );
      assert.equal(pc.quoteOnlyHasQuotes, true, "纯引用消息必须渲染静态引用条");
      assert.equal(pc.quoteOnlyHasBubble, false, "纯引用无文字正文消息不得渲染空气泡 .user-bubble");

      // MediaLightbox 打开与关闭校验
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="media-lightbox"]'))`, { timeoutMs: 3000 });
      const lightboxState = await cdp.eval(`(() => {
        const dlg = document.querySelector('[data-role="media-lightbox"]');
        const closeBtn = dlg.querySelector('[data-role="media-lightbox-close"]');
        const dlgRect = dlg.getBoundingClientRect();
        const btnRect = closeBtn.getBoundingClientRect();
        return {
          hasCloseBtn: Boolean(closeBtn),
          closeTopRight: btnRect.right >= dlgRect.left + dlgRect.width * 0.5 && btnRect.top - dlgRect.top <= 48,
        };
      })()`);
      assert.equal(lightboxState.hasCloseBtn, true);
      assert.equal(lightboxState.closeTopRight, true, "灯箱关闭按钮应叠加于右上角");
      await cdp.eval(`document.querySelector('[data-role="media-lightbox-close"]').click()`);
      await waitForPageCondition(cdp, `!document.querySelector('[data-role="media-lightbox"]')`, { timeoutMs: 3000 });

      // 核验用户消息四层及文件胶囊在 PC 1280×860 下的右对齐、宽度上限、高亮框与多文件左起横向滚动
      const pillPc = await cdp.eval(`(() => {
        const measure = (id) => {
          const msg = document.querySelector(\`[data-message-id="\${id}"]\`);
          if (!msg) return null;
          const art = msg.getBoundingClientRect();
          const strip = msg.querySelector('.user-file-attachments');
          const stripRect = strip?.getBoundingClientRect();
          const pills = Array.from(msg.querySelectorAll('[data-role="user-file-capsule"]'));
          const firstPill = pills[0];
          const firstRect = firstPill?.getBoundingClientRect();
          const firstLabel = firstPill?.querySelector('.user-file-attachment-label');
          const highlightBox = msg.querySelector('[data-role="user-attachment-highlight-box"]')?.getBoundingClientRect();
          return {
            artRight: art.right,
            stripWidth: stripRect?.width ?? 0,
            stripRightGap: stripRect ? art.right - stripRect.right : -1,
            stripScrollW: strip?.scrollWidth ?? 0,
            stripClientW: strip?.clientWidth ?? 0,
            stripScrollLeft: strip?.scrollLeft ?? -1,
            firstPillWidth: firstRect?.width ?? 0,
            firstPillRightGap: firstRect ? art.right - firstRect.right : -1,
            firstPillLeftOffset: firstRect && stripRect ? firstRect.left - stripRect.left : -1,
            firstOverflowAttr: firstLabel?.getAttribute('data-quote-overflow') ?? null,
            highlightWidth: highlightBox?.width ?? 0,
          };
        };
        const fourMsg = document.querySelector('[data-message-id="u-four-layers"]');
        const fourArt = fourMsg.getBoundingClientRect();
        const fourRightGaps = ['.user-attachments', '.user-file-attachments', '.message-quotes-bar', '.user-bubble'].map(sel => {
          const r = fourMsg.querySelector(sel)?.getBoundingClientRect();
          return r ? fourArt.right - r.right : -1;
        });
        return {
          fourRightGaps,
          longPill: measure('u-long-file-pill'),
          highlightPill: measure('u-long-file-pill-highlight'),
          shortPill: measure('u-short-file-pill'),
          multiPill: measure('u-multi-file-overflow'),
          narrowPill: measure('u-narrow-long-pill'),
          narrowHostWidth: document.getElementById('file-pill-narrow-host')?.getBoundingClientRect().width ?? 0,
        };
      })()`);
      for (const [idx, gap] of pillPc.fourRightGaps.entries()) {
        assert.ok(Math.abs(gap) <= 1, `u-four-layers 第 ${idx + 1} 层应右对齐消息列，实测 rightGap=${gap}`);
      }
      assert.ok(pillPc.longPill, "必须渲染 u-long-file-pill");
      assert.ok(
        pillPc.longPill.stripWidth <= 201 && pillPc.longPill.firstPillWidth <= 201,
        `长文件名容器与胶囊均须收敛在 200px，实测 ${JSON.stringify(pillPc.longPill)}`,
      );
      assert.ok(Math.abs(pillPc.longPill.firstPillRightGap) <= 1, `长文件名单胶囊必须贴齐消息右边缘，实测 rightGap=${pillPc.longPill.firstPillRightGap}`);
      assert.ok(Math.abs(pillPc.longPill.stripRightGap) <= 1, `长文件名容器必须贴齐消息右边缘，实测 rightGap=${pillPc.longPill.stripRightGap}`);
      assert.equal(pillPc.longPill.firstOverflowAttr, "true", "长文件名单胶囊溢出时必须保留 data-quote-overflow=true 渐隐");
      assert.ok(
        pillPc.highlightPill.highlightWidth > 0 && pillPc.highlightPill.highlightWidth <= 202,
        `纯文件高亮框须紧贴胶囊宽度，实测 ${pillPc.highlightPill.highlightWidth}`,
      );
      assert.ok(Math.abs(pillPc.highlightPill.firstPillRightGap) <= 1, `纯文件高亮态胶囊须贴齐消息右边缘，实测 ${pillPc.highlightPill.firstPillRightGap}`);
      assert.ok(
        pillPc.shortPill.firstPillWidth < 160 && Math.abs(pillPc.shortPill.firstPillRightGap) <= 1,
        `短文件名胶囊须按内容收缩并右对齐，实测 ${JSON.stringify(pillPc.shortPill)}`,
      );
      assert.equal(pillPc.shortPill.firstOverflowAttr, null, "短文件名胶囊不得误标溢出渐隐");
      assert.ok(pillPc.multiPill.stripScrollW > pillPc.multiPill.stripClientW, "多枚长文件胶囊须触发横向滚动");
      assert.ok(
        pillPc.multiPill.stripScrollLeft === 0 && Math.abs(pillPc.multiPill.firstPillLeftOffset) <= 1,
        `多枚超宽胶囊须保持左起不裁切首枚，实测 ${JSON.stringify(pillPc.multiPill)}`,
      );
      assert.ok(
        pillPc.narrowPill.stripWidth <= pillPc.narrowHostWidth + 1 && Math.abs(pillPc.narrowPill.stripRightGap) <= 1,
        `窄栏容器不得撑破面板且须右对齐，实测 ${JSON.stringify(pillPc.narrowPill)}`,
      );

      // 切换手机断点 390×844 核验紧凑布局
      await setViewport(390, 844, true);
      const mobileCheck = await cdp.eval(`(() => {
        const msg = document.querySelector('[data-message-id="u-four-layers"]');
        const quoteChip = msg.querySelector('[data-role="static-quote-pill"]');
        const quoteMaxW = parseFloat(getComputedStyle(quoteChip).maxWidth);
        const longMsg = document.querySelector('[data-message-id="u-long-file-pill"]');
        const longArt = longMsg.getBoundingClientRect();
        const longStrip = longMsg.querySelector('.user-file-attachments').getBoundingClientRect();
        const longPill = longMsg.querySelector('[data-role="user-file-capsule"]').getBoundingClientRect();
        return {
          quoteMaxW,
          longStripW: longStrip.width,
          longPillW: longPill.width,
          longPillRightGap: longArt.right - longPill.right,
        };
      })()`);
      assert.ok(Number.isFinite(mobileCheck.quoteMaxW) && mobileCheck.quoteMaxW <= 200, `手机断点引用胶囊上限应受控，实测 ${mobileCheck.quoteMaxW}`);
      assert.ok(
        mobileCheck.longStripW <= 169 && mobileCheck.longPillW <= 169,
        `手机断点长文件名胶囊与容器均须收敛在 168px，实测 ${JSON.stringify(mobileCheck)}`,
      );
      assert.ok(Math.abs(mobileCheck.longPillRightGap) <= 1, `手机断点长文件名胶囊须贴齐右边缘，实测 rightGap=${mobileCheck.longPillRightGap}`);
      await setViewport(1280, 860, false);
    });

    /* ==================== 2. Antigravity Fork 排除、Codex Fork、UI-044 message-hover-actions 单层合并与 AGY-011 子智能体 20 图形 ==================== */
    await t.test(
      "2. Antigravity 明确排除 Fork、Codex 主面板启用 Fork、UI-044 message-hover-actions 单层合并与 AGY-011 子智能体 20 套独立几何图形与禁嵌套",
      async () => {
        // 当前后端为 antigravity：验证已完成助手消息不存在 Fork 菜单入口，但存在时间戳时仍由单层 [data-role="message-hover-actions"] 包裹
        const agyForkCheck = await cdp.eval(`(() => {
        const doneMsg = document.querySelector('[data-message-id="a-done"]');
        const hoverWraps = doneMsg.querySelectorAll('[data-role="message-hover-actions"]');
        const hoverWrap = hoverWraps[0] || null;
        const moreBtn = doneMsg.querySelector('[data-role="message-more-button"]');
        const timeEl = doneMsg.querySelector('time.message-time');
        return {
          hasMoreBtn: Boolean(moreBtn),
          hoverWrapCount: hoverWraps.length,
          wrapsTimeOnly: Boolean(hoverWrap && timeEl && hoverWrap.contains(timeEl)),
          timeClassName: timeEl ? timeEl.className : "",
        };
      })()`);
        assert.equal(agyForkCheck.hasMoreBtn, false, "Antigravity 会话必须彻底排除 Fork 菜单入口");
        assert.equal(agyForkCheck.hoverWrapCount, 1, "UI-044：助手回复仅含时间戳时也必须渲染单一 [data-role=message-hover-actions] 容器");
        assert.equal(agyForkCheck.wrapsTimeOnly, true, "UI-044：单层 [data-role=message-hover-actions] 必须包裹 time.message-time");
        assert.equal(
          agyForkCheck.timeClassName.includes("transition-[opacity]") || agyForkCheck.timeClassName.includes("opacity-0"),
          false,
          "UI-044：内层 time.message-time 不得再携带 transition-[opacity] 或 opacity-0 悬停类",
        );

        // 切到 Codex 后端：验证已完成助手消息单层 [data-role="message-hover-actions"] 同时包裹 [data-role="message-more-button"] 与 time.message-time
        await cdp.eval(`window.__sceneMain.setBackend("codex")`);
        await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-message-id="a-done"] [data-role="message-more-button"]'))`, { timeoutMs: 3000 });
        const hoverLayerAudit = await cdp.eval(`(() => {
        const doneMsg = document.querySelector('[data-message-id="a-done"]');
        const streamMsg = document.querySelector('[data-message-id="a-streaming"]');
        const hoverWraps = doneMsg.querySelectorAll('[data-role="message-hover-actions"]');
        const hoverWrap = hoverWraps[0] || null;
        const moreBtn = doneMsg.querySelector('[data-role="message-more-button"]');
        const timeEl = doneMsg.querySelector('time.message-time');
        return {
          doneHasMore: Boolean(moreBtn),
          streamHasMore: Boolean(streamMsg.querySelector('[data-role="message-more-button"]')),
          hoverWrapCount: hoverWraps.length,
          wrapsMore: Boolean(hoverWrap && moreBtn && hoverWrap.contains(moreBtn)),
          wrapsTime: Boolean(hoverWrap && timeEl && hoverWrap.contains(timeEl)),
          outerClass: hoverWrap ? hoverWrap.className : "",
          moreClass: moreBtn ? moreBtn.className : "",
          timeClass: timeEl ? timeEl.className : "",
          moreAriaLabel: moreBtn ? moreBtn.getAttribute("aria-label") : null,
        };
      })()`);
        assert.equal(hoverLayerAudit.doneHasMore, true, "Codex 主面板已完成助手回复应显示更多操作菜单");
        assert.equal(hoverLayerAudit.streamHasMore, false, "流式输出中的助手回复不得提供 Fork");
        assert.equal(hoverLayerAudit.hoverWrapCount, 1, "UI-044：助手回复必须渲染单一 [data-role=message-hover-actions] 容器");
        assert.equal(
          hoverLayerAudit.wrapsMore && hoverLayerAudit.wrapsTime,
          true,
          "UI-044：单层容器必须同时包裹 [data-role=message-more-button] 与 time.message-time",
        );
        assert.equal(hoverLayerAudit.moreAriaLabel, "更多操作", "更多按钮须保留 aria-label=更多操作");
        assert.equal(
          hoverLayerAudit.outerClass.includes("transition-[opacity]"),
          true,
          "UI-044：外层 [data-role=message-hover-actions] 必须持有 transition-[opacity]",
        );
        assert.equal(
          hoverLayerAudit.outerClass.includes("opacity-0") &&
            hoverLayerAudit.outerClass.includes("has-[:focus-visible]:opacity-100") &&
            hoverLayerAudit.outerClass.includes("surface-desktop:group-hover/msg:opacity-100") &&
            hoverLayerAudit.outerClass.includes("surface-mobile:opacity-100"),
          true,
          `UI-044：外层容器必须包含单源悬停、has-[:focus-visible]:opacity-100 与 surface-mobile:opacity-100 类，实际=${hoverLayerAudit.outerClass}`,
        );
        assert.equal(
          hoverLayerAudit.moreClass.includes("transition-[opacity]") || hoverLayerAudit.moreClass.includes("opacity-0"),
          false,
          `UI-044：内层 [data-role=message-more-button] 不得再带 transition-[opacity] 或 opacity-0，实际=${hoverLayerAudit.moreClass}`,
        );
        assert.equal(
          hoverLayerAudit.timeClass.includes("transition-[opacity]") || hoverLayerAudit.timeClass.includes("opacity-0"),
          false,
          `UI-044：内层 time.message-time 不得再带 transition-[opacity] 或 opacity-0，实际=${hoverLayerAudit.timeClass}`,
        );

        // 验证键盘 :focus-visible 聚焦内层按钮与 surface-mobile 下外层容器均保持可见
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await cdp.eval(`document.querySelector('[data-message-id="a-done"] [data-role="message-more-button"]')?.focus()`);
        await waitForPageCondition(
          cdp,
          `(() => {
          const wrap = document.querySelector('[data-message-id="a-done"] [data-role="message-hover-actions"]');
          const btn = document.querySelector('[data-message-id="a-done"] [data-role="message-more-button"]');
          return Boolean(wrap && btn && btn.matches(':focus-visible') && parseFloat(getComputedStyle(wrap).opacity) >= 0.95);
        })()`,
          { timeoutMs: 2000 },
        );
        await cdp.eval(`(() => {
        const btn = document.querySelector('[data-message-id="a-done"] [data-role="message-more-button"]');
        btn?.blur();
      })()`);
        const prevSurface = await cdp.eval(`(() => {
        const prev = document.documentElement.dataset.uiSurface ?? "";
        document.documentElement.dataset.uiSurface = "mobile";
        return prev;
      })()`);
        try {
          await waitForPageCondition(
            cdp,
            `parseFloat(getComputedStyle(document.querySelector('[data-message-id="a-done"] [data-role="message-hover-actions"]')).opacity) >= 0.95`,
            { timeoutMs: 2000 },
          );
        } finally {
          await cdp.eval(`(() => {
          if (${JSON.stringify(prevSurface)}) document.documentElement.dataset.uiSurface = ${JSON.stringify(prevSurface)};
          else delete document.documentElement.dataset.uiSurface;
        })()`);
        }

        // 点击展开菜单（menuOpen === true）：外层容器切换 opacity-100 保持常显，弹层宽度保持 180px
        await cdp.eval(`document.querySelector('[data-message-id="a-done"] [data-role="message-more-button"]').click()`);
        await waitForPageCondition(cdp, `Array.from(document.querySelectorAll('[role="menuitem"]')).some(el => el.textContent.includes("分支到新聊天"))`, {
          timeoutMs: 3000,
        });
        await waitForPageCondition(
          cdp,
          `(() => { const w = document.querySelector('[data-message-id="a-done"] [data-role="message-hover-actions"]'); return Boolean(w && parseFloat(getComputedStyle(w).opacity) >= 0.99); })()`,
          { timeoutMs: 1000 },
        );
        const openMenuCheck = await cdp.eval(`(() => {
        const wrap = document.querySelector('[data-message-id="a-done"] [data-role="message-hover-actions"]');
        const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent.includes("分支到新聊天"));
        const popup = item?.closest('.elves-menu-popup');
        return {
          menuWidth: popup ? Math.round(popup.getBoundingClientRect().width) : 0,
          wrapHasOpacity100: Boolean(wrap && wrap.className.includes('opacity-100') && !wrap.className.includes('opacity-0')),
          wrapOpacity: wrap ? parseFloat(getComputedStyle(wrap).opacity) : 0,
        };
      })()`);
        assert.equal(openMenuCheck.menuWidth, 180, "「分支到新聊天」弹层菜单外框宽度应为 180px");
        assert.equal(openMenuCheck.wrapHasOpacity100, true, "UI-044：菜单展开（menuOpen=true）时外层 [data-role=message-hover-actions] 必须切换为 opacity-100");
        assert.ok(openMenuCheck.wrapOpacity >= 0.95, `菜单展开时外层容器计算透明度应可见，实测 ${openMenuCheck.wrapOpacity}`);
        await cdp.eval(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent.includes("分支到新聊天")).click()`);
        const forkLog = await cdp.eval(`window.__sceneMain.getForkLog()`);
        assert.deepEqual(forkLog, ["turn-1"], "点击「分支到新聊天」必须精准触发 onForkTurn");

        // AGY-011 子智能体卡片 20 套独立 SVG 几何图形、运行态自旋无波纹、主面板可点击、侧边禁嵌套、无原生 title
        const subagentCheck = await cdp.eval(`(() => {
        const cards = Array.from(document.querySelectorAll('#subagents-gallery [data-role="subagent-card"]'));
        const mainCards = cards.slice(0, 20);
        const sideCard = cards[20];
        const svgSignatures = mainCards.map(card => card.querySelector('svg')?.innerHTML.trim() || '');
        const uniqueSvgCount = new Set(svgSignatures).size;
        const anyNativeTitle = cards.some(card => card.hasAttribute('title'));
        const runningSvg = mainCards[0].querySelector('svg');
        const runningHasSpin = Boolean(runningSvg && runningSvg.getAttribute('class')?.includes('animate-'));
        const runningHasPulseRing = Boolean(mainCards[0].querySelector('.animate-ping'));
        mainCards[1].click();
        mainCards[2].click();
        sideCard.click();
        return {
          totalMain: mainCards.length,
          uniqueSvgCount,
          anyNativeTitle,
          runningHasSpin,
          runningHasPulseRing,
          sideDisabled: sideCard.disabled,
        };
      })()`);
        assert.equal(subagentCheck.totalMain, 20);
        assert.equal(subagentCheck.uniqueSvgCount, 20, "子智能体卡片必须具备 20 套互不相同的几何图形 SVG");
        assert.equal(subagentCheck.anyNativeTitle, false, "子智能体卡片不得挂载冗余原生 title 属性");
        assert.equal(subagentCheck.runningHasSpin, true, "运行中子智能体几何图形应保留自旋动效");
        assert.equal(subagentCheck.runningHasPulseRing, false, "运行中子智能体不得保留旧脉冲外扩圆环");
        assert.equal(subagentCheck.sideDisabled, true, "非主面板子智能体卡片应禁用点击防止嵌套打开");
        await waitForPageCondition(cdp, `window.__sceneMain.getSubagentLog().length === 2`, { timeoutMs: 2000 });
        const subagentLog = await cdp.eval(`window.__sceneMain.getSubagentLog()`);
        assert.deepEqual(subagentLog, ["main:sub-agent-variant-1", "main:sub-agent-variant-2"]);
      },
    );

    /* ==================== 3. W-28 ElicitationFormCard 全面使用 DateTimePicker ==================== */
    await t.test("3. W-28 ElicitationFormCard 零原生 date/datetime-local，DateTimePicker 选值提交与前后置推荐标记", async () => {
      await switchScene("elicitation-w28", '[data-role="approval-dock-card"][data-dock-layer="elicitation"]');
      const initial = await cdp.eval(`(() => {
        const card = document.querySelector('[data-role="approval-dock-card"][data-dock-layer="elicitation"]');
        const nativeDateInputs = card.querySelectorAll('input[type="date"], input[type="datetime-local"]').length;
        const pickers = Array.from(card.querySelectorAll('[data-trigger-mode="trigger"], [data-trigger-mode="icon"]'));
        const recBadges = Array.from(card.querySelectorAll('[data-role="question-rec-badge"]')).map(el => ({
          pos: el.getAttribute('data-rec-position'),
          text: el.textContent.trim(),
        }));
        const footerBtns = Array.from(card.querySelectorAll('footer button')).map(b => b.textContent.trim());
        return { nativeDateInputs, pickerCount: pickers.length, recBadges, footerBtns };
      })()`);

      assert.equal(initial.nativeDateInputs, 0, "W-28 硬规则：严禁出现任何原生 <input type='date'> 或 <input type='datetime-local'>");
      assert.equal(initial.pickerCount, 2, "date 与 date-time 两个字段必须均渲染 @elves/ui DateTimePicker");
      assert.deepEqual(
        initial.recBadges,
        [
          { pos: "prefix", text: "推荐" },
          { pos: "suffix", text: "推荐" },
        ],
        "前置与后置推荐标记必须保持对应实例原始位置",
      );
      assert.deepEqual(initial.footerBtns, ["取消问答", "拒绝回答", "提交回答"]);

      // 选中环境选项 + 通过 DateTimePicker 弹出选择日期与日期时间并提交
      await cdp.eval(`(() => {
        const card = document.querySelector('[data-role="approval-dock-card"][data-dock-layer="elicitation"]');
        const prodBtn = Array.from(card.querySelectorAll('button')).find(b => b.textContent.includes('生产灰度'));
        prodBtn.click();
        const pickerBtns = card.querySelectorAll('[data-trigger-mode] button[aria-haspopup="dialog"], button[data-trigger-mode="trigger"]');
        pickerBtns[0].click();
      })()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[role="dialog"].elves-menu-popup button[data-date]:not([disabled])'))`, {
        timeoutMs: 3000,
      });
      await cdp.eval(`document.querySelector('[role="dialog"].elves-menu-popup button[data-date]:not([disabled])').click()`);
      await waitForPageCondition(cdp, `!document.querySelector('[role="dialog"].elves-menu-popup')`, { timeoutMs: 3000 });

      await cdp.eval(`(() => {
        const card = document.querySelector('[data-role="approval-dock-card"][data-dock-layer="elicitation"]');
        const pickerBtns = card.querySelectorAll('[data-trigger-mode] button[aria-haspopup="dialog"], button[data-trigger-mode="trigger"]');
        pickerBtns[1].click();
      })()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[role="dialog"].elves-menu-popup button[data-date]:not([disabled])'))`, {
        timeoutMs: 3000,
      });
      await cdp.eval(`(() => {
        const popup = document.querySelector('[role="dialog"].elves-menu-popup');
        popup.querySelector('button[data-date]:not([disabled])').click();
        const confirmBtn = Array.from(popup.querySelectorAll('button')).find(b => b.textContent.trim() === '确定');
        if (confirmBtn) confirmBtn.click();
      })()`);
      await waitForPageCondition(cdp, `!document.querySelector('[role="dialog"].elves-menu-popup')`, { timeoutMs: 3000 });

      await cdp.eval(`(() => {
        const card = document.querySelector('[data-role="approval-dock-card"][data-dock-layer="elicitation"]');
        const submitBtn = Array.from(card.querySelectorAll('footer button')).find(b => b.textContent.trim() === '提交回答');
        submitBtn.click();
      })()`);
      await waitForPageCondition(cdp, `window.__sceneW28.getSubmitted().length === 1`, { timeoutMs: 3000 });
      const submitted = await cdp.eval(`window.__sceneW28.getSubmitted()[0]`);
      assert.equal(submitted.action, "accept");
      assert.match(String(submitted.content.releaseDate), /^\d{4}-\d{2}-\d{2}$/, "date 模式提交值应为 YYYY-MM-DD");
      assert.match(String(submitted.content.windowAt), /^\d{4}-\d{2}-\d{2}T/, "datetime 模式提交值应为合法 ISO 字符串");
      assert.equal(submitted.content.env, "prod");
    });

    /* ==================== 4. OPT-023 三段式问答、ApprovalDock 三态停靠与 T-D6 计算样式 ==================== */
    await t.test("4. OPT-023 三段式问答（无暂停按钮/手机横滑/自动推进）、38px 胶囊与 T-D6 计算样式全量核验", async () => {
      await switchScene("approvals-questions", '[data-role="approval-dock-card"][data-dock-layer="question"]');

      const qState = await cdp.eval(`(() => {
        const card = document.querySelector('[data-role="approval-dock-card"]');
        const segs = card.querySelectorAll('[data-role="question-progress-segments"] button[role="tab"]');
        const hasRawIntro = card.textContent.includes('item/tool/requestUserInput');
        const firstOption = card.querySelector('button.question-option');
        firstOption.click();
        return { segCount: segs.length, hasRawIntro };
      })()`);
      assert.equal(qState.segCount, 3);
      assert.equal(qState.hasRawIntro, false, "必须过滤裸协议方法名 item/tool/requestUserInput");

      await waitForPageCondition(
        cdp,
        `Array.from(document.querySelectorAll('[data-role="approval-dock-card"] footer button')).some(b => b.textContent.includes('下一题 ('))`,
        { timeoutMs: 3000 },
      );
      const autoAdvanceCheck = await cdp.eval(`(() => {
        const card = document.querySelector('[data-role="approval-dock-card"]');
        const pauseBtn = card.querySelector('[data-role="cancel-auto-advance"]') || Array.from(card.querySelectorAll('button')).find(b => b.textContent.includes('暂停'));
        const nextBtn = Array.from(card.querySelectorAll('footer button')).find(b => b.textContent.includes('下一题'));
        const progressBar = card.querySelector('[data-role="auto-advance-progress"]');
        const customToggle = Array.from(card.querySelectorAll('button')).find(b => b.textContent.includes('输入其他回答'));
        customToggle.click();
        return {
          hasPauseBtn: Boolean(pauseBtn),
          nextBtnText: nextBtn?.textContent.trim() || '',
          hasProgressBar: Boolean(progressBar),
        };
      })()`);
      assert.equal(autoAdvanceCheck.hasPauseBtn, false, "OPT-023 严禁渲染独立「取消自动推进/暂停」按钮");
      assert.match(autoAdvanceCheck.nextBtnText, /下一题 \(\d+s\)/, "主按钮须展示倒计时「下一题 (Ns)」");
      assert.equal(autoAdvanceCheck.hasProgressBar, true, "主按钮底边须展示自动推进进度条");

      // 等 rAF 自动聚焦完成后验证自动推进取消；空值失焦 120ms 自动收合
      await waitForPageCondition(cdp, `document.activeElement === document.querySelector('textarea.question-other-input')`, { timeoutMs: 2000 });
      await waitForPageCondition(cdp, `!document.querySelector('[data-role="auto-advance-progress"]')`, { timeoutMs: 2000 });
      await cdp.eval(`document.querySelector('textarea.question-other-input').blur()`);
      await waitForPageCondition(cdp, `!document.querySelector('textarea.question-other-input')`, { timeoutMs: 2000 });

      // 手机 390×844 横滑切换至第 2 题
      await setViewport(390, 844, true);
      await cdp.eval(`window.__sceneApprovals.setIsMobile(true)`);
      await waitForPageCondition(cdp, `document.querySelector('[data-role="approval-dock-card"]')?.dataset.mobile === "true"`, { timeoutMs: 2000 });
      await cdp.eval(`(() => {
        const body = document.querySelector('[data-role="question-field-scroll"]');
        const mkTouch = (x, y) => new Touch({ identifier: 1, target: body, clientX: x, clientY: y, pageX: x, pageY: y });
        body.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [mkTouch(260, 200)], changedTouches: [mkTouch(260, 200)] }));
        body.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [mkTouch(150, 204)] }));
      })()`);
      await waitForPageCondition(cdp, `document.querySelector('[data-role="approval-dock-card"]')?.textContent.includes('选择默认主题（多选）')`, {
        timeoutMs: 3000,
      });

      // 收起胶囊态 38px + 去冗余「待回答：」前缀 + 已答 1/3
      await setViewport(1280, 860, false);
      await cdp.eval(`window.__sceneApprovals.setIsMobile(false); window.__sceneApprovals.setDockMode("manual-collapse")`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="approval-dock-capsule"]'))`, { timeoutMs: 2000 });
      const capsuleState = await cdp.eval(`(() => {
        const cap = document.querySelector('[data-role="approval-dock-capsule"]');
        const rect = cap.getBoundingClientRect();
        return {
          height: Math.round(rect.height),
          text: cap.textContent.trim(),
          userSelect: getComputedStyle(cap).userSelect,
        };
      })()`);
      assert.equal(capsuleState.height, 38, "收起态胶囊高度必须固定为 38px");
      assert.equal(capsuleState.text.includes("待回答："), false, "收起胶囊必须去除冗余「待回答：」前缀");
      assert.ok(capsuleState.text.includes("已答 1/3"), `收起胶囊应实时显示已答进度，实测：${capsuleState.text}`);
      assert.equal(capsuleState.userSelect, "none", "T-D6：收起态折叠胶囊入口必须禁选");

      // 单题进度条校验（1 段 disabled 且宽 56px）
      await cdp.eval(`window.__sceneApprovals.setLayerMode("single-question"); window.__sceneApprovals.setDockMode("card")`);
      await waitForPageCondition(cdp, `document.querySelectorAll('[data-role="question-progress-segments"] button[role="tab"]').length === 1`, {
        timeoutMs: 2000,
      });
      const singleSeg = await cdp.eval(`(() => {
        const seg = document.querySelector('[data-role="question-progress-segments"] button[role="tab"]');
        return { disabled: seg.disabled, width: Math.round(seg.getBoundingClientRect().width) };
      })()`);
      assert.equal(singleSeg.disabled, true, "单题进度条段必须禁用点击");
      assert.equal(singleSeg.width, 56, "单题进度条宽度应保持 56px");

      // 切换审批卡 + T-D6 全量计算样式验证（标题禁选 none，正文/命令摘要/错误原文可选 text）
      await cdp.eval(`window.__sceneApprovals.setLayerMode("approval")`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('.approval-command-code'))`, { timeoutMs: 2000 });
      // 点开 ToolCallDetailCard 以便测量展开后 tool-call-body 的 userSelect
      await cdp.eval(`document.querySelector('[data-role="tool-call-detail-card"] > button').click()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="tool-call-body"]'))`, { timeoutMs: 2000 });

      const td6 = await cdp.eval(`(() => {
        const approvalCmd = document.querySelector('.approval-command-code');
        const approvalText = document.querySelector('[data-role="approval-dock-card"]')?.textContent || '';
        const actToggle = document.querySelector('#td6-audit-host [data-role="activity-group-panel"]')?.previousElementSibling;
        const actBody = document.querySelector('#td6-audit-host [data-role="activity-group-panel"]');
        const toolToggle = document.querySelector('[data-role="tool-call-detail-card"] > button');
        const toolBody = document.querySelector('[data-role="tool-call-body"]');
        const editedToggle = document.querySelector('[data-role="edited-files-summary-card"] button');
        const turnErrorEl = document.querySelector('[data-role="transcript-error-item"]');
        const retryBtn = document.querySelector('[data-role="turn-error-retry-button"]');
        retryBtn?.click();
        return {
          hasToolParamsDetails: Boolean(document.querySelector('.approval-tool-details')),
          hasDenySplit: Boolean(document.querySelector('[data-role="approval-deny-split-button"]')),
          hasAllowSplit: Boolean(document.querySelector('[data-role="approval-split-button"]')),
          approvalCmdSelect: getComputedStyle(approvalCmd).userSelect,
          actToggleSelect: actToggle ? getComputedStyle(actToggle).userSelect : null,
          actBodySelect: getComputedStyle(actBody).userSelect,
          toolToggleSelect: getComputedStyle(toolToggle).userSelect,
          toolBodySelect: getComputedStyle(toolBody).userSelect,
          editedToggleSelect: editedToggle ? getComputedStyle(editedToggle).userSelect : null,
          turnErrorSelect: getComputedStyle(turnErrorEl).userSelect,
        };
      })()`);
      assert.equal(td6.hasToolParamsDetails, false, "OPT-020：普通审批卡不得渲染「查看工具参数」区");
      assert.equal(td6.hasDenySplit, true, "OPT-020：PC 端存在取消本轮时须渲染左侧「拒绝 ▾」拆分按钮");
      assert.equal(td6.hasAllowSplit, true, "OPT-020：PC 端存在会话扩展项时须渲染右侧「允许一次 ▾」拆分按钮");
      assert.equal(td6.actToggleSelect, "none", "T-D6：ActivityGroup 折叠标题必须禁选");
      assert.equal(td6.toolToggleSelect, "none", "T-D6：ToolCallDetailCard 折叠标题必须禁选");
      assert.equal(td6.editedToggleSelect, "none", "T-D6：EditedFilesSummaryCard 展开/收起按钮必须禁选");
      assert.equal(td6.approvalCmdSelect, "text", "T-D6：审批命令摘要必须保持可选");
      assert.equal(td6.actBodySelect, "text", "T-D6：ActivityGroup 展开正文必须保持可选");
      assert.equal(td6.toolBodySelect, "text", "T-D6：工具输出正文必须保持可选");
      assert.equal(td6.turnErrorSelect, "text", "T-D6：错误原文必须保持可选");

      // UI-004：思考深度切换确认卡（native_dialog kind=effort）仍须将 xhigh 映射为中文「极高」
      await cdp.eval(`window.__sceneApprovals.setLayerMode("effort-dialog")`);
      await waitForPageCondition(cdp, `document.querySelector('[data-role="approval-dock-card"]')?.textContent?.includes('极高')`, {
        timeoutMs: 2000,
      });
      await waitForPageCondition(cdp, `window.__sceneApprovals.getRetryCount() === 1`, { timeoutMs: 2000 });
    });

    /* ==================== 5. Antigravity 双层运行中引导与 MessageEditInline ==================== */
    await t.test("5. Antigravity 双层运行中引导（pendingSteering 原地晋升）与 MessageEditInline（AGY 回退提示/互斥/纯媒体）", async () => {
      await switchScene("agy-steering-edit", '[data-message-id="u-steer"]');

      const steer1 = await cdp.eval(`(() => {
        const bubble = document.querySelector('[data-message-id="u-steer"]');
        const indicators = document.querySelectorAll('[data-role="pending-steering-indicator"]');
        return {
          pendingAttr: bubble.getAttribute('data-pending-steering'),
          hasPulse: Boolean(bubble.querySelector('.animate-pulse, .animate-ping')),
          indicatorCount: indicators.length,
        };
      })()`);
      assert.equal(steer1.pendingAttr, "true");
      assert.equal(steer1.hasPulse, false, "待生效引导气泡不得带脉冲动效");
      assert.equal(steer1.indicatorCount, 1, "待生效引导气泡下方必须承接唯一运行指示条");

      // 慢步骤迟到正文插入引导气泡上方，等虚拟测量稳定一帧后再原地晋升去掉 pendingSteering
      await cdp.eval(`window.__sceneSteering.setPhase("late-slow-step")`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-message-id="a-slow"]'))`, { timeoutMs: 2000 });
      await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const beforePromote = await cdp.eval(`(() => {
        const slow = document.querySelector('[data-message-id="a-slow"]');
        const steer = document.querySelector('[data-message-id="u-steer"]');
        const orderOk = Boolean(slow.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING);
        return { orderOk, top: steer.getBoundingClientRect().top };
      })()`);
      assert.equal(beforePromote.orderOk, true, "慢步骤迟到正文必须插在引导气泡上方");

      await cdp.eval(`window.__sceneSteering.setPhase("promoted")`);
      await waitForPageCondition(cdp, `document.querySelector('[data-message-id="u-steer"]')?.getAttribute('data-pending-steering') === null`, {
        timeoutMs: 2000,
      });
      await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const afterPromote = await cdp.eval(`(() => {
        const sc = document.querySelector('#steer-pane-host [role="log"]');
        const steer = document.querySelector('[data-message-id="u-steer"]');
        const shrinkBuf = parseFloat(sc?.style.getPropertyValue('--messages-shrink-buffer') || '0') || 0;
        return {
          top: steer.getBoundingClientRect().top,
          shrinkBuf,
          indicatorCount: document.querySelectorAll('[data-role="pending-steering-indicator"]').length,
        };
      })()`);
      assert.equal(afterPromote.indicatorCount, 0, "转正后必须移除底部待引导承接指示条");
      assert.equal(afterPromote.shrinkBuf, 0, "思考提示移除后不得吸收进底部收缩缓冲");
      assert.ok(Math.abs(afterPromote.top - beforePromote.top) <= 4, `原地晋升纵向位移应 <= 4px，实测 ${Math.abs(afterPromote.top - beforePromote.top)}px`);

      await cdp.eval(`window.__sceneSteering.setPhase("after-reply")`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-message-id="a-steer-reply"]'))`, { timeoutMs: 2000 });
      const replyBelow = await cdp.eval(`(() => {
        const steer = document.querySelector('[data-message-id="u-steer"]');
        const reply = document.querySelector('[data-message-id="a-steer-reply"]');
        return Boolean(steer.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING);
      })()`);
      assert.equal(replyBelow, true, "针对引导的新助手回复必须渲染在气泡下方");

      // MessageEditInline：LP-0012 引用预览 Popover 与隔离销毁、LP-0627 AGY 回退提示 / /goal+引用互斥 / 纯媒体按后端分流 / 模型能力 / 引导框、LP-0629 标签/表单/键盘快捷键
      const editCheck = await cdp.eval(`(() => {
        const agyHost = document.getElementById('edit-agy-host');
        const form = agyHost.querySelector('form.message-editor');
        const revertHint = agyHost.querySelector('[data-role="message-editor-revert-hint"]');
        const hasRevertHint = Boolean(revertHint && revertHint.textContent.includes('回退本轮已修改的文件'));
        const hasHintIcon = Boolean(agyHost.querySelector('.message-editor-hint-icon'));
        const ta = agyHost.querySelector('textarea');
        const sendBtn = agyHost.querySelector('button.message-editor-send');
        const cancelBtn = agyHost.querySelector('button.message-editor-cancel');
        const agyDescribedByHint = Boolean(revertHint?.id && ta.getAttribute('aria-describedby') === revertHint.id && sendBtn.getAttribute('aria-describedby') === revertHint.id);
        const agyTaLabel = ta.getAttribute('aria-label');
        const mediaHost = document.getElementById('edit-media-only-host');
        const mediaTaLabel = mediaHost.querySelector('textarea')?.getAttribute('aria-label');
        const mediaSaveBtn = mediaHost.querySelector('button.message-editor-send');
        const mediaSaveDisabled = mediaSaveBtn.disabled;
        mediaSaveBtn.click();

        const claudeHost = document.getElementById('edit-claude-media-host');
        const claudeSendBtn = claudeHost.querySelector('button.message-editor-send');
        const claudeStatus = claudeHost.querySelector('[data-role="message-editor-status"]')?.textContent || '';

        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, '/goal 重写全部模块');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return {
          isForm: Boolean(form),
          hasRevertHint,
          hasHintIcon,
          agyDescribedByHint,
          agyTaLabel,
          mediaTaLabel,
          cancelAria: cancelBtn?.getAttribute('aria-label'),
          sendAria: sendBtn?.getAttribute('aria-label'),
          sendType: sendBtn?.getAttribute('type'),
          sendText: sendBtn?.textContent?.trim(),
          mediaSaveDisabled,
          claudeSendDisabled: claudeSendBtn?.disabled,
          claudeStatus,
        };
      })()`);
      assert.equal(editCheck.isForm, true, "LP-0629：行内编辑器外层必须为 <form class='message-editor'>");
      assert.equal(editCheck.hasRevertHint, true, "Antigravity 行内编辑必须展示回退工作区文件提示");
      assert.equal(editCheck.hasHintIcon, true, "回退提示必须使用独立首行等高容器 .message-editor-hint-icon");
      assert.equal(editCheck.agyDescribedByHint, true, "LP-0627：textarea 与发送按钮 aria-describedby 必须指向当前可见回退提示");
      assert.equal(editCheck.agyTaLabel, "编辑最后一条消息", "LP-0629：非 messageEditHistory 会话 textarea aria-label 必须为「编辑最后一条消息」");
      assert.equal(editCheck.mediaTaLabel, "编辑历史消息", "LP-0629：支持 messageEditHistory 会话 textarea aria-label 必须为「编辑历史消息」");
      assert.equal(editCheck.cancelAria, "取消编辑消息");
      assert.equal(editCheck.sendAria, "发送修改后的消息");
      assert.equal(editCheck.sendType, "submit");
      assert.equal(editCheck.sendText, "发送");
      assert.equal(editCheck.mediaSaveDisabled, false, "AGY 纯媒体附件无文字正文消息在行内编辑时必须允许直接重发");
      assert.equal(editCheck.claudeSendDisabled, true, "LP-0627：Claude 纯图片无文件附件且切换不支持的模型时必须禁用发送");
      assert.match(editCheck.claudeStatus, /当前服务版本不支持编辑消息时切换模型或思考深度/);

      await waitForPageCondition(
        cdp,
        `document.getElementById('edit-agy-host').textContent.includes('目标模式暂不支持附带引用，请先移除引用或取消目标前缀。')`,
        { timeoutMs: 2000 },
      );
      const conflictCheck = await cdp.eval(`(() => {
        const agyHost = document.getElementById('edit-agy-host');
        const sendBtn = agyHost.querySelector('button.message-editor-send');
        const statusEl = agyHost.querySelector('[data-role="message-editor-status"]');
        const ta = agyHost.querySelector('textarea');
        return {
          disabled: sendBtn.disabled,
          describedByStatus: Boolean(statusEl?.id && ta.getAttribute('aria-describedby') === statusEl.id),
        };
      })()`);
      assert.equal(conflictCheck.disabled, true, "/goal + 引用组合必须禁用发送按钮");
      assert.equal(conflictCheck.describedByStatus, true, "LP-0627：状态错误出现时 aria-describedby 必须切换到状态节点");

      // LP-0627：submitting 态验证（form aria-busy、input readOnly、busyLabel、星轨彗星、分阶段进度与 Escape 禁止取消）
      await cdp.eval(`window.__sceneSteering.setEditProgressStage('rewinding'); window.__sceneSteering.setEditSubmitting(true);`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#edit-agy-host [data-icon="sessionActive"]'))`, { timeoutMs: 2000 });
      const busyCheck = await cdp.eval(`(() => {
        const agyHost = document.getElementById('edit-agy-host');
        const form = agyHost.querySelector('form.message-editor');
        const ta = agyHost.querySelector('textarea');
        const sendBtn = agyHost.querySelector('button.message-editor-send');
        const cancelBtn = agyHost.querySelector('button.message-editor-cancel');
        const statusEl = agyHost.querySelector('[data-role="message-editor-status"]');
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return {
          formAriaBusy: form.getAttribute('aria-busy'),
          inputReadOnly: ta.readOnly,
          sendAriaLabel: sendBtn.getAttribute('aria-label'),
          cancelDisabled: cancelBtn.disabled,
          statusText: statusEl?.textContent,
          hasErrorClass: statusEl?.classList.contains('error-text'),
          cancelCount: window.__sceneSteering.getEditCancelCount(),
        };
      })()`);
      assert.equal(busyCheck.formAriaBusy, "true");
      assert.equal(busyCheck.inputReadOnly, true);
      assert.equal(busyCheck.sendAriaLabel, "正在提交修改后的消息");
      assert.equal(busyCheck.cancelDisabled, true);
      assert.equal(busyCheck.statusText, "正在回退本轮，请勿重复发送。");
      assert.equal(busyCheck.hasErrorClass, false);
      assert.equal(busyCheck.cancelCount, 0, "LP-0629：提交中按 Escape 不得取消编辑");

      await cdp.eval(`window.__sceneSteering.setEditSubmitting(false); window.__sceneSteering.setEditProgressStage('');`);
      await waitForPageCondition(cdp, `document.querySelector('#edit-agy-host form.message-editor')?.getAttribute('aria-busy') === 'false'`, {
        timeoutMs: 2000,
      });

      // LP-0627：AGY 首次引导框（本机桌面端打开终端 + 复制失败展开命令块，以及远程端屏蔽本机终端按钮）
      await cdp.eval(`window.__sceneSteering.setEditOnboarding({ command: 'agy --login', instanceLabel: '本机 AGY' })`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#edit-agy-host [data-role="message-editor-onboarding"]'))`, { timeoutMs: 2000 });
      const onboardingDesktopCheck = await cdp.eval(`(() => {
        const box = document.querySelector('#edit-agy-host [data-role="message-editor-onboarding"]');
        const openBtn = box.querySelector('button.message-editor-onboarding-open');
        const copyBtn = box.querySelector('button.message-editor-onboarding-copy');
        const cmdBefore = Boolean(box.querySelector('[data-role="message-editor-onboarding-cmd"]'));
        openBtn.click();
        copyBtn.click();
        return { hasOpen: Boolean(openBtn), hasCopy: Boolean(copyBtn), cmdBefore };
      })()`);
      assert.equal(onboardingDesktopCheck.hasOpen, true);
      assert.equal(onboardingDesktopCheck.hasCopy, true);
      assert.equal(onboardingDesktopCheck.cmdBefore, false, "本机桌面端默认不展开命令块");
      await waitForPageCondition(cdp, `document.querySelector('#edit-agy-host [data-role="message-editor-onboarding-cmd"]')?.textContent === 'agy --login'`, {
        timeoutMs: 2000,
      });
      const launchCalls = await cdp.eval(`window.__sceneSteering.getOnboardingLaunchCalls()`);
      assert.equal(launchCalls, 1, "点击「打开终端完成引导」必须触发回调");

      await cdp.eval(`window.__sceneSteering.setOnboardingDesktop(false)`);
      await waitForPageCondition(cdp, `!document.querySelector('#edit-agy-host button.message-editor-onboarding-open')`, { timeoutMs: 2000 });
      await cdp.eval(`window.__sceneSteering.setEditOnboarding(null)`);

      // LP-0012：行内编辑顶部引用点击预览 Popover，退出编辑（卸载）仅关闭所属预览、绝不误关同页主输入区预览 Popover
      await cdp.eval(`(() => {
        document.querySelector('#main-composer-quotes-host button.quote-pill-main')?.click();
        document.querySelector('#edit-agy-host button.quote-pill-main')?.click();
      })()`);
      await waitForPageCondition(
        cdp,
        `(() => {
          const pops = Array.from(document.querySelectorAll('[data-role="quote-preview-popover"]')).map(el => el.textContent || '');
          return pops.some(t => t.includes('待编辑引用内容')) && pops.some(t => t.includes('主输入框引用预览正文'));
        })()`,
        { timeoutMs: 2000 },
      );
      await cdp.eval(`window.__sceneSteering.setShowAgyEditor(false)`);
      await waitForPageCondition(
        cdp,
        `(() => {
          const pops = Array.from(document.querySelectorAll('[data-role="quote-preview-popover"]')).map(el => el.textContent || '');
          return !pops.some(t => t.includes('待编辑引用内容')) && pops.some(t => t.includes('主输入框引用预览正文'));
        })()`,
        { timeoutMs: 2000 },
      );

      // LP-0629：Enter 模式下桌面 Ctrl+Enter 手动插换行不提交；Android 容器 Enter 换行不误发；空闲 Escape 取消
      const shortcutCheck = await cdp.eval(`(() => {
        const deskTa = document.querySelector('#edit-shortcut-host textarea');
        deskTa.focus();
        deskTa.setSelectionRange(deskTa.value.length, deskTa.value.length);
        deskTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
        const androidTa = document.querySelector('#edit-android-shortcut-host textarea');
        androidTa.focus();
        androidTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        deskTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return { deskValue: deskTa.value };
      })()`);
      assert.equal(shortcutCheck.deskValue, "第一行\n", "LP-0629：Enter 模式下 Ctrl+Enter 必须在选区处手动插入换行");
      await waitForPageCondition(cdp, `window.__sceneSteering.getEditCancelCount() === 1`, { timeoutMs: 2000 });

      const saveLog = await cdp.eval(`window.__sceneSteering.getEditSaveLog()`);
      assert.deepEqual(saveLog, [{ kind: "media-only", text: "" }], "桌面 Ctrl+Enter 与 Android Enter 均不得误触发提交");

      // 真实浏览器 ProseMirror 富标签渲染与交互验收：行内引用 / 相对与跨项目绝对文件 / Skill 标签完整呈现并支持点击与移除提交
      await waitForPageCondition(
        cdp,
        `(() => {
          const host = document.getElementById('edit-rich-tags-host');
          return Boolean(
            host?.querySelector('.inline-skill') &&
            host?.querySelectorAll('.inline-file').length === 2 &&
            host?.querySelector('.inline-quote') &&
            host?.querySelector('.quote-pill')
          );
        })()`,
        { timeoutMs: 4000 },
      );
      const richCheck = await cdp.eval(`(() => {
        const host = document.getElementById('edit-rich-tags-host');
        const skillChip = host.querySelector('.inline-skill');
        const fileChips = Array.from(host.querySelectorAll('.inline-file'));
        const quoteChip = host.querySelector('.inline-quote');
        const topQuote = host.querySelector('.quote-pill');
        skillChip.click();
        fileChips[0].click();
        fileChips[1].click();
        quoteChip.click();
        return {
          skillName: skillChip?.textContent?.trim(),
          fileLabels: fileChips.map(el => el.textContent?.trim()),
          filePaths: fileChips.map(el => el.dataset.fileMentionPath),
          quoteText: quoteChip?.textContent?.trim(),
          topQuoteText: topQuote?.textContent?.trim(),
        };
      })()`);
      assert.equal(richCheck.skillName, "根因分析", "编辑态须显示 Skill 芯片展示名");
      assert.deepEqual(richCheck.fileLabels, ["app.ts", "README.md"], "编辑态须显示工作区相对路径与跨项目绝对路径文件芯片");
      assert.deepEqual(richCheck.filePaths, ["src/app.ts", "E:/projA/README.md"]);
      assert.equal(richCheck.quoteText, "关键报错行", "编辑态须显示行内引用会话芯片");
      assert.ok(richCheck.topQuoteText.includes("config.ts"), "编辑态顶部引用条须保留");

      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="inline-quote-preview-popover"]')?.textContent?.includes('关键报错行'))`, {
        timeoutMs: 2000,
      });
      // 边界回归：验证预览浮层经 Portal 挂载到 document.body 逃离 .message-turn-item 的 contain: layout style，
      // 验证 ProseMirror 宿主已挂载右键粘贴处理器，并验证行内编辑补全菜单经 Portal 渲染至 document.body 且样式正确覆盖。
      const richEdgeCheck = await cdp.eval(`(() => {
        const host = document.getElementById('edit-rich-tags-host');
        const pmHost = host.querySelector('[data-role="prosemirror-host"]');
        const editable = pmHost?.querySelector('[contenteditable="true"]') || pmHost;
        const popover = document.querySelector('[data-role="inline-quote-preview-popover"]');
        const popoverParentIsBody = popover?.parentElement === document.body;
        const popoverOutsideHost = Boolean(popover && !host.contains(popover));
        const hasContextMenuPaste = typeof pmHost?.handleContextMenuPaste === 'function' || typeof editable?.handleContextMenuPaste === 'function';
        return { popoverParentIsBody, popoverOutsideHost, hasContextMenuPaste };
      })()`);
      assert.equal(richEdgeCheck.popoverParentIsBody, true, "行内引用预览浮层必须经 Portal 挂在 document.body，逃离 .message-turn-item 的 contain: layout");
      assert.equal(richEdgeCheck.popoverOutsideHost, true, "行内引用预览浮层不得被包在 .message-turn-item 内");
      assert.equal(richEdgeCheck.hasContextMenuPaste, true, "行内富文本编辑宿主必须挂载 handleContextMenuPaste 供右键粘贴还原富标签");

      const openedFiles = await cdp.eval(`window.__sceneSteering.getRichOpenedFiles()`);
      assert.deepEqual(
        openedFiles,
        ["C:/skills/root-cause-analysis/SKILL.md", "src/app.ts", "E:/projA/README.md"],
        "编辑态点击 Skill 与文件标签必须触发对应路径预览打开",
      );

      // 点击行内引用预览浮层「移除此引用」，验证芯片从 ProseMirror 移除且提交载荷精确同步
      await cdp.eval(`document.querySelector('[data-role="inline-quote-preview-popover"] button[aria-label="移除此引用"]')?.click()`);
      await waitForPageCondition(cdp, `!document.querySelector('#edit-rich-tags-host .inline-quote')`, { timeoutMs: 2000 });

      // 边界回归：在编辑框内输入 '/' 触发仅 Skill 补全菜单，验证 Portal 挂在 document.body、排除 /compact 控制命令、且样式 position: static 生效
      await cdp.eval(`(() => {
        const host = document.getElementById('edit-rich-tags-host');
        const editable = host.querySelector('.ProseMirror') || host.querySelector('[contenteditable="true"]');
        editable.focus();
        document.execCommand('insertText', false, ' /');
      })()`);
      await waitForPageCondition(
        cdp,
        `Boolean(document.querySelector('[data-role="message-editor-autocomplete-portal"] [data-role="composer-autocomplete-menu"]'))`,
        { timeoutMs: 2500 },
      );
      const portalMenuCheck = await cdp.eval(`(() => {
        const portal = document.querySelector('[data-role="message-editor-autocomplete-portal"]');
        const menu = portal?.querySelector('[data-role="composer-autocomplete-menu"]');
        const host = document.getElementById('edit-rich-tags-host');
        return {
          parentIsBody: portal?.parentElement === document.body,
          outsideHost: Boolean(portal && !host.contains(portal)),
          menuPosition: menu ? getComputedStyle(menu).position : '',
          portalText: menu?.textContent || '',
        };
      })()`);
      assert.equal(portalMenuCheck.parentIsBody, true, "行内编辑补全菜单 Portal 必须直接挂在 document.body");
      assert.equal(portalMenuCheck.outsideHost, true, "行内编辑补全菜单必须脱离 .message-turn-item 包含块");
      assert.equal(portalMenuCheck.menuPosition, "static", "Portal 内补全菜单必须由 twMerge 覆盖为 position: static，不得退回 absolute 偏移");
      assert.ok(portalMenuCheck.portalText.includes("部署助手"), "行内编辑 '/' 补全菜单须展示未选 Skill 条目");
      assert.equal(portalMenuCheck.portalText.includes("压缩上下文"), false, "行内编辑 '/' 补全菜单须过滤 /compact 等会话控制命令");
      // 撤销刚输入的 ' /'，确保后续提交断言保持原样
      await cdp.eval(`(() => {
        const host = document.getElementById('edit-rich-tags-host');
        const editable = host.querySelector('.ProseMirror') || host.querySelector('[contenteditable="true"]');
        editable.focus();
        document.execCommand('delete', false);
        document.execCommand('delete', false);
      })()`);
      await waitForPageCondition(cdp, `!document.querySelector('[data-role="message-editor-autocomplete-portal"]')`, { timeoutMs: 2000 });

      await cdp.eval(`document.querySelector('#edit-rich-tags-host button.message-editor-send')?.click()`);
      await waitForPageCondition(cdp, `window.__sceneSteering.getRichSaveLog().length === 1`, { timeoutMs: 2000 });
      const richSaves = await cdp.eval(`window.__sceneSteering.getRichSaveLog()`);
      assert.equal(richSaves[0].quotes, 1);
      assert.equal(richSaves[0].inlineQuotes, 0, "移除行内短引用后提交载荷不得再包含该行内引用");
      assert.equal(
        richSaves[0].text,
        "用 $root-cause-analysis 排查 @src/app.ts @E:/projA/README.md 里的",
        "移除行内短引用后须保留 Skill 与相对/跨项目文件提及的精确序列化文本",
      );
      assert.deepEqual(richSaves[0].skills, [{ name: "root-cause-analysis", path: "C:/skills/root-cause-analysis/SKILL.md" }]);
    });

    /* ==================== 6. GoalBannerCard 共享调度器与 TranscriptEventLine ==================== */
    await t.test("6. GoalBannerCard 共享单一定时器（AGY 只读/独立离线不互杀/<details> 保持）与 TranscriptEventLine 气泡切换", async () => {
      await switchScene("goal-events", '[data-role="goal-banner-card"]');

      const eventsCheck = await cdp.eval(`(() => {
        const host = document.getElementById('goal-events-host');
        const text = host.textContent;
        const doneRow = host.querySelector('.goal-event--completed');
        const cancelRow = host.querySelector('.goal-event--cancelled');
        const infoBtn = doneRow.querySelector('button[aria-expanded]');
        infoBtn.click();
        return {
          hasDoneLabel: doneRow?.textContent.includes('目标已完成'),
          hasCancelLabel: cancelRow?.textContent.includes('目标已取消'),
          hasEffortZh: text.includes('高') && text.includes('极高'),
          hasSdkCmd: text.includes('执行了') && !text.includes('终端执行了'),
          hasRecap: text.includes('※ recap:'),
        };
      })()`);
      assert.equal(eventsCheck.hasDoneLabel, true);
      assert.equal(eventsCheck.hasCancelLabel, true);
      assert.equal(eventsCheck.hasEffortZh, true, "UI-004：仅改思考深度也应展示中文映射「高 / 极高」");
      assert.equal(eventsCheck.hasSdkCmd, true, "via='sdk' 本地命令应写「执行了」而非「终端执行了」");
      assert.equal(eventsCheck.hasRecap, true, "回顾通知应沿用 Claude CLI 原生「※ recap:」前缀");
      await waitForPageCondition(
        cdp,
        `document.querySelector('#goal-events-host .goal-event--completed button[aria-expanded]')?.getAttribute('aria-expanded') === 'true' && Boolean(document.querySelector('#goal-events-host .goal-event--completed [role="tooltip"]'))`,
        { timeoutMs: 2000 },
      );

      // 切换 enableTooltip=false：原位移除 aria-expanded 并关闭残留气泡
      await cdp.eval(`window.__sceneGoal.setEnableTooltip(false)`);
      await waitForPageCondition(cdp, `!document.querySelector('#goal-events-host .goal-event--completed button[aria-expanded]')`, { timeoutMs: 2000 });
      const tooltipClosed = await cdp.eval(`!document.querySelector('#goal-events-host .goal-event--completed [role="tooltip"]')`);
      assert.equal(tooltipClosed, true, "切换 enableTooltip=false 后必须立即关闭残留详情气泡");

      // 双 GoalBannerCard 共享单一定时器、AGY 无 .goal-controls、仅 Codex 离线禁用按钮不停 AGY、<details open> 保持、恢复行保留
      const goalBannerCheck = await cdp.eval(`(() => {
        const agyCard = document.querySelector('[data-pane-id="pane-agy-goal"]');
        const codexCard = document.querySelector('[data-pane-id="pane-codex-goal"]');
        const recoveryRow = document.querySelector('[data-pane-id="pane-recovery-only"] [data-role="goal-recovery-row"]');
        codexCard.querySelector('details').open = true;
        return {
          intervalCount: window.__sceneGoal.getIntervalCount(),
          agyHasControls: Boolean(agyCard.querySelector('[data-role="goal-controls"]')),
          codexHasControls: Boolean(codexCard.querySelector('[data-role="goal-controls"]')),
          hasRecoveryRow: Boolean(recoveryRow),
        };
      })()`);
      assert.equal(goalBannerCheck.intervalCount, 1, "AGY + Codex 双目标卡片必须共享唯一 1 个 1s 定时器");
      assert.equal(goalBannerCheck.agyHasControls, false, "AGY 只读目标条必须隐藏 .goal-controls");
      assert.equal(goalBannerCheck.codexHasControls, true, "Codex 在线目标条必须展示控制按钮");
      assert.equal(goalBannerCheck.hasRecoveryRow, true, "空目标待核对回执必须保留 .goal-recovery-row");

      // 仅令 Codex 离线并推进时间：Codex 按钮禁用但 AGY 计时仍继续更新，且 Codex <details open> 不丢失
      await cdp.eval(`window.__sceneGoal.setCodexOnline(false)`);
      await waitForPageCondition(cdp, `document.querySelector('[data-pane-id="pane-codex-goal"] [data-role="goal-controls"] button')?.disabled === true`, {
        timeoutMs: 2000,
      });
      await cdp.eval(`window.__sceneGoal.advanceAndSync(${Date.UTC(2026, 11, 15, 10, 31, 5)})`);
      await waitForPageCondition(cdp, `document.querySelector('[data-pane-id="pane-agy-goal"] [data-role="goal-duration"]')?.textContent.trim() === '1m5s'`, {
        timeoutMs: 2000,
      });
      const afterOfflineTick = await cdp.eval(`(() => ({
        intervalCount: window.__sceneGoal.getIntervalCount(),
        codexDetailsStillOpen: document.querySelector('[data-pane-id="pane-codex-goal"] details').open,
      }))()`);
      assert.equal(afterOfflineTick.intervalCount, 1, "仅 Codex 离线不得误停 AGY 的共享计时器");
      assert.equal(afterOfflineTick.codexDetailsStillOpen, true, "重渲染与状态变化不得折叠用户已展开的 <details>");
    });

    /* ==================== 7. UserMessageNavRail 全量视图与 OPT-035 交互行为 ==================== */
    await t.test("7. UserMessageNavRail 门槛、300ms 钳位、20px 单行缩略图+芯片、书签保色、虚拟屏外定位与静默中止", async () => {
      await switchScene("nav-rail", '#nav-rail-host [data-role="user-message-nav-rail"]');

      // 门槛：3 条隐藏、47px 隐藏、非桌面隐藏
      await cdp.eval(`window.__sceneNav.setCount(3)`);
      await waitForPageCondition(cdp, `!document.querySelector('#nav-rail-host [data-role="user-message-nav-rail"]')`, { timeoutMs: 2000 });
      await cdp.eval(`window.__sceneNav.setCount(6); window.__sceneNav.setLeftGutterPx(47)`);
      await waitForPageCondition(cdp, `!document.querySelector('#nav-rail-host [data-role="user-message-nav-rail"]')`, { timeoutMs: 2000 });
      await cdp.eval(`window.__sceneNav.setLeftGutterPx(64); window.__sceneNav.setIsDesktopMain(false)`);
      await waitForPageCondition(cdp, `!document.querySelector('#nav-rail-host [data-role="user-message-nav-rail"]')`, { timeoutMs: 2000 });
      await cdp.eval(`window.__sceneNav.setIsDesktopMain(true)`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#nav-rail-host [data-role="user-message-nav-rail"]'))`, { timeoutMs: 2000 });

      // 强制 >=300ms 延迟（尽管传入 hoverDelayMs=150）+ 邻项波浪梯度 0/1/2/3 + 图文文件混排单行 20×20 缩略图与 20px 文件芯片
      await cdp.eval(`(() => {
        const tick3 = document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[3];
        tick3.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      })()`);
      const waveImmediate = await cdp.eval(`(() => {
        const ticks = Array.from(document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]'));
        return {
          proximities: ticks.map(t => t.getAttribute('data-proximity')),
          previewEarly: Boolean(document.querySelector('#nav-rail-host [data-role="user-msg-nav-preview"]')),
        };
      })()`);
      assert.deepEqual(waveImmediate.proximities, ["3", "2", "1", "0", "1", "2"], "移入刻度 3 必须立即呈现邻项波浪梯度 0/1/2/3");
      assert.equal(waveImmediate.previewEarly, false, "悬停刚进入时不得提前弹出预览卡");

      await new Promise(r => setTimeout(r, 180));
      const stillClosedAt180 = await cdp.eval(`!document.querySelector('#nav-rail-host [data-role="user-msg-nav-preview"]')`);
      assert.equal(stillClosedAt180, true, "即便传入 hoverDelayMs=150，180ms 内仍必须钳位至 >=300ms 禁止提前弹出");

      await waitForPageCondition(cdp, `Boolean(document.querySelector('#nav-rail-host [data-role="user-msg-nav-preview"]'))`, { timeoutMs: 1000 });
      const previewCheck = await cdp.eval(`(() => {
        const card = document.querySelector('#nav-rail-host [data-role="user-msg-nav-preview"]');
        const row = card.querySelector('[data-role="user-msg-nav-artifacts"]');
        const thumbs = Array.from(card.querySelectorAll('[data-role="user-msg-nav-thumb"]'));
        const chips = Array.from(card.querySelectorAll('.user-msg-nav-artifact-chip'));
        const overflow = card.querySelector('[data-role="user-msg-nav-artifacts-overflow"]');
        const allItems = [...thumbs, ...chips, ...(overflow ? [overflow] : [])];
        const rects = allItems.map(el => {
          const r = el.getBoundingClientRect();
          return { w: el.offsetWidth, h: el.offsetHeight, top: Math.round(r.top) };
        });
        const jumpText = card.querySelector('button')?.textContent?.trim() || '';
        const hasReplySection = Boolean(card.querySelector('[data-role="user-msg-nav-reply"]'));
        const hasVideoBadge = Boolean(card.querySelector('[data-role="user-msg-nav-video-badge"]'));
        const tick2 = document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[2];
        tick2.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        return {
          jumpText,
          hasReplySection,
          hasVideoBadge,
          thumbCount: thumbs.length,
          chipCount: chips.length,
          overflowText: overflow?.textContent?.trim() || '',
          rowWrap: row ? getComputedStyle(row).flexWrap : '',
          rects,
        };
      })()`);
      assert.match(previewCheck.jumpText, /#4\s*跳转定位/, "顶栏按钮文案必须为 #4 跳转定位");
      assert.equal(previewCheck.hasReplySection, false, "OPT-035：预览卡不得渲染底部 AI 回复区");
      assert.equal(previewCheck.hasVideoBadge, true, "视频缩略图必须带右下角播放角标");
      assert.equal(previewCheck.thumbCount, 2, "混排模式最多展示 2 张缩略图");
      assert.equal(previewCheck.chipCount, 1, "混排模式最多展示 1 个文件芯片");
      assert.equal(previewCheck.overflowText, "+3", "混排剩余（1 图 + 2 文件）必须合并为 +3");
      assert.equal(previewCheck.rowWrap, "nowrap", "附件栏必须严格单行 flex-nowrap");
      assert.equal(previewCheck.rects[0].w, 20, "缩略图计算宽度必须为 20px");
      assert.equal(previewCheck.rects[0].h, 20, "缩略图计算高度必须为 20px");
      assert.equal(previewCheck.rects[2].h, 20, "文件芯片计算高度必须为 20px");
      const firstTop = previewCheck.rects[0].top;
      assert.ok(
        previewCheck.rects.every(r => Math.abs(r.top - firstTop) <= 2),
        "缩略图、文件芯片与 +N 必须严格同行不折行",
      );

      // 0ms 连续切项到 #3：同样无底部 AI 回复与「暂无回复」
      await waitForPageCondition(
        cdp,
        `document.querySelector('#nav-rail-host [data-role="user-msg-nav-preview"]')?.getAttribute('data-entry-id') === 'nav-3'`,
        { timeoutMs: 500 },
      );
      const card3Text = await cdp.eval(`document.querySelector('#nav-rail-host [data-role="user-msg-nav-preview"]')?.textContent || ''`);
      assert.equal(card3Text.includes("暂无回复"), false, "OPT-035：不得再显示「暂无回复」");

      // 书签：点击不冒泡不触发跳转、悬停/邻近全阶梯保持主题蓝且宽 >=16px、持久化、切会话隔离、切回恢复
      await cdp.eval(`document.querySelector('#nav-rail-host [data-role="user-msg-nav-bookmark-toggle"]').click()`);
      const bmAfterClick = await cdp.eval(`(async () => {
        const tick2 = document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[2];
        const bar2 = tick2.querySelector('span');
        // 等待 150ms 背景色过渡结束后再采样稳态色，避免并发负载下取到过渡插值帧
        await Promise.all(bar2.getAnimations().map(a => a.finished.catch(() => {})));
        return {
          pressed: document.querySelector('#nav-rail-host [data-role="user-msg-nav-bookmark-toggle"]')?.getAttribute('aria-pressed'),
          tickMarked: tick2.getAttribute('data-bookmarked'),
          localJumps: window.__sceneNav.getLogs().localJumps.length,
          p0Bg: getComputedStyle(bar2).backgroundColor,
          p0HasAccentClass: bar2.className.includes('bg-accent-solid'),
          p0Width: Math.round(bar2.getBoundingClientRect().width),
        };
      })()`);
      assert.equal(bmAfterClick.pressed, "true");
      assert.equal(bmAfterClick.tickMarked, "true");
      assert.equal(bmAfterClick.localJumps, 0, "点击书签按钮必须阻断冒泡、不得误触发消息跳转");
      assert.equal(bmAfterClick.p0HasAccentClass, true, "OPT-035：已加书签刻度在焦点悬停态(p0)必须保持 bg-accent-solid");

      // 移到邻近刻度 #2(p1) 和 #1(p2)：书签刻度 #3 仍保持主题蓝且不窄于 16px
      const bmProximityCheck = await cdp.eval(`(() => {
        const ticks = document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]');
        const bar2 = ticks[2].querySelector('span');
        ticks[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        return { p1Class: bar2.className, p1Bg: getComputedStyle(bar2).backgroundColor };
      })()`);
      await waitForPageCondition(
        cdp,
        `document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[2]?.getAttribute('data-proximity') === '1'`,
        { timeoutMs: 500 },
      );
      const bmP1After = await cdp.eval(`(async () => {
        const bar2 = document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[2].querySelector('span');
        await Promise.all(bar2.getAnimations().map(a => a.finished.catch(() => {})));
        return { cls: bar2.className, bg: getComputedStyle(bar2).backgroundColor, hasAccent: bar2.className.includes('bg-accent-solid') };
      })()`);
      assert.equal(bmP1After.hasAccent, true, "OPT-035：已加书签刻度在邻近态(p1)必须保持 bg-accent-solid");
      assert.equal(bmP1After.bg, bmAfterClick.p0Bg, "OPT-035：书签刻度在 p0 与 p1 计算背景色必须完全一致");
      assert.ok(bmProximityCheck.p1Bg.length > 0);

      await cdp.eval(`window.__sceneNav.setThreadId("thread-nav-other")`);
      await waitForPageCondition(
        cdp,
        `document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[2]?.getAttribute('data-bookmarked') === 'false'`,
        {
          timeoutMs: 2000,
        },
      );
      await cdp.eval(`window.__sceneNav.setThreadId("thread-nav-1")`);
      await waitForPageCondition(
        cdp,
        `document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[2]?.getAttribute('data-bookmarked') === 'true'`,
        {
          timeoutMs: 2000,
        },
      );

      // 远端补载 AbortSignal 抢占 + not_found 完全静默中止（无红字、无重试按钮、不弹 Toast、无同步警告卡）
      await cdp.eval(`window.__sceneNav.setJumpMode("hang")`);
      await cdp.eval(`(() => {
        const ticks = document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]');
        ticks[0].click();
        ticks[1].click();
      })()`);
      await waitForPageCondition(cdp, `window.__sceneNav.getAbortStates().length >= 2`, { timeoutMs: 2000 });
      const abortStates = await cdp.eval(`window.__sceneNav.getAbortStates()`);
      assert.equal(abortStates[0].aborted, true, "连续点击新远端项必须立即 abort 前一个在途请求");
      assert.equal(abortStates[1].aborted, false);

      await cdp.eval(`window.__sceneNav.setJumpMode("not_found")`);
      await cdp.eval(`(() => {
        const tick0 = document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[0];
        tick0.focus();
        tick0.click();
      })()`);
      await waitForPageCondition(cdp, `!document.querySelector('#nav-rail-host [data-role="user-msg-nav-loading"]')`, { timeoutMs: 2000 });
      const silentCheck = await cdp.eval(`(() => ({
        hasErrorEl: Boolean(document.querySelector('#nav-rail-host .is-error, #nav-rail-host [data-role="user-msg-nav-retry-jump"]')),
        hasSyncNotice: Boolean(document.querySelector('#nav-rail-host [data-role="user-msg-nav-sync-notice"], #nav-rail-host [data-sync-error="true"]')),
        noticeCount: window.__sceneNav.getLogs().notices.length,
        previewJumpText: document.querySelector('#nav-rail-host [data-role="user-msg-nav-preview"] button')?.textContent?.trim() || '',
      }))()`);
      assert.equal(silentCheck.hasErrorEl, false, "OPT-035：远端补载失败必须完全静默中止，不得渲染错误区或重试按钮");
      assert.equal(silentCheck.hasSyncNotice, false, "OPT-035：不得渲染轨道下方同步警告卡");
      assert.equal(silentCheck.noticeCount, 0, "OPT-035：远端补载失败不得弹报错 Toast");
      assert.match(silentCheck.previewJumpText, /#1\s*跳转定位/, "未加载远端条目顶栏文案同样统一为 #1 跳转定位");

      // 缺陷 1 实机级 DOM 验收：在真实虚拟化 ConversationPane 中滚到底部卸载 #1，点击左侧 #1 刻度及顶栏「跳转定位」均能真实滚回并高亮
      await waitForPageCondition(cdp, `document.querySelectorAll('#nav-virtual-pane-host [data-role="user-msg-nav-tick"]').length === 30`, { timeoutMs: 3000 });
      await cdp.eval(`(() => {
        const log = document.querySelector('#nav-virtual-pane-host [role="log"]');
        log.scrollTop = log.scrollHeight;
        log.dispatchEvent(new Event('scroll'));
      })()`);
      await waitForPageCondition(cdp, `!document.querySelector('#nav-virtual-pane-host [role="log"] [data-message-id="vmsg-0"]')`, { timeoutMs: 2000 });
      // 模拟真实鼠标点按左侧 #1 刻度（pointerdown + pointerup）
      await cdp.eval(`(() => {
        const tick0 = document.querySelectorAll('#nav-virtual-pane-host [data-role="user-msg-nav-tick"]')[0];
        const rect = tick0.getBoundingClientRect();
        const opts = { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: rect.left + 8, clientY: rect.top + 6 };
        tick0.dispatchEvent(new PointerEvent('pointerdown', opts));
        tick0.dispatchEvent(new PointerEvent('pointerup', opts));
      })()`);
      await waitForPageCondition(
        cdp,
        `(() => {
          const row = document.querySelector('#nav-virtual-pane-host [role="log"] [data-message-id="vmsg-0"]');
          return Boolean(row && !row.classList.contains('user-msg-nav-flash') && row.querySelector('.user-bubble.user-msg-nav-flash'));
        })()`,
        { timeoutMs: 2000 },
      );

      // 再次滚到底部卸载 #3（vmsg-4），再通过预览卡顶栏「#3 跳转定位」按钮滚回并高亮
      await cdp.eval(`(() => {
        const log = document.querySelector('#nav-virtual-pane-host [role="log"]');
        log.scrollTop = log.scrollHeight;
        log.dispatchEvent(new Event('scroll'));
      })()`);
      await waitForPageCondition(cdp, `!document.querySelector('#nav-virtual-pane-host [role="log"] [data-message-id="vmsg-4"]')`, { timeoutMs: 2000 });
      await cdp.eval(`document.querySelectorAll('#nav-virtual-pane-host [data-role="user-msg-nav-tick"]')[2].focus()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#nav-virtual-pane-host [data-role="user-msg-nav-preview"] button'))`, {
        timeoutMs: 2000,
      });
      await cdp.eval(`document.querySelector('#nav-virtual-pane-host [data-role="user-msg-nav-preview"] button').click()`);
      await waitForPageCondition(
        cdp,
        `(() => {
          const row = document.querySelector('#nav-virtual-pane-host [role="log"] [data-message-id="vmsg-4"]');
          return Boolean(row && !row.classList.contains('user-msg-nav-flash') && row.querySelector('.user-bubble.user-msg-nav-flash'));
        })()`,
        { timeoutMs: 2000 },
      );

      // 键盘避让（input / .workspace-reader 不消费 Alt+ArrowDown；普通区域先调 onBeforeScrollNavigate 再导航）
      const beforeNavLogs = await cdp.eval(`window.__sceneNav.getLogs()`);
      await cdp.eval(`(() => {
        const inp = document.getElementById('nav-block-input');
        inp.focus();
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
        const readerBtn = document.getElementById('nav-block-reader-btn');
        readerBtn.focus();
        readerBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
      })()`);
      const afterBlockedLogs = await cdp.eval(`window.__sceneNav.getLogs()`);
      assert.equal(afterBlockedLogs.localJumps.length, beforeNavLogs.localJumps.length, "焦点位于输入框或 .workspace-reader 时 Alt+ArrowDown 必须完全避让");

      await cdp.eval(`(() => {
        const btn = document.getElementById('nav-normal-focus-btn');
        btn.focus();
        btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
      })()`);
      await waitForPageCondition(cdp, `window.__sceneNav.getLogs().localJumps.length > ${beforeNavLogs.localJumps.length}`, { timeoutMs: 2000 });
      const afterAllowed = await cdp.eval(`window.__sceneNav.getLogs()`);
      assert.ok(afterAllowed.beforeScroll > beforeNavLogs.beforeScroll, "Alt+ArrowDown 导航前必须先调用 onBeforeScrollNavigate");

      // 键盘刻度聚焦 → 等待预览卡挂载 → ArrowRight 移焦书签 → Escape 关闭并回焦刻度
      await cdp.eval(`document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[3].focus()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#nav-rail-host [data-role="user-msg-nav-bookmark-toggle"]'))`, { timeoutMs: 2000 });
      await cdp.eval(
        `document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[3].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))`,
      );
      const focusedBookmark = await cdp.eval(`document.activeElement?.getAttribute('data-role') === 'user-msg-nav-bookmark-toggle'`);
      assert.equal(focusedBookmark, true, "刻度按 ArrowRight 应将焦点移入预览卡书签按钮");
      await cdp.eval(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
      await waitForPageCondition(cdp, `!document.querySelector('#nav-rail-host [data-role="user-msg-nav-preview"]')`, { timeoutMs: 2000 });
      const returnedToTick = await cdp.eval(`document.activeElement === document.querySelectorAll('#nav-rail-host [data-role="user-msg-nav-tick"]')[3]`);
      assert.equal(returnedToTick, true, "按 Escape 关闭预览卡应将焦点退回原刻度按钮");

      // 用户要求（2026-12-24）：验证桌面主会话导航挂载在 .conversation-pane 下且不随编辑区高度变化（多行输入、排队栏）而上移
      const standaloneCheck = await cdp.eval(`(() => {
        const host = document.getElementById('nav-rail-host');
        const rail = host.querySelector('[data-role="user-message-nav-rail"]');
        const hr = host.getBoundingClientRect();
        const rr = rail.getBoundingClientRect();
        return { bottomGap: Math.round(hr.bottom - rr.bottom), topGap: Math.round(rr.top - hr.top) };
      })()`);
      assert.equal(standaloneCheck.topGap, 16, "独立挂载 UserMessageNavRail 应保持 top-4 (16px)");
      assert.equal(standaloneCheck.bottomGap, 16, "独立挂载 UserMessageNavRail 应保持 bottom-4 (16px)");

      await cdp.eval(`window.__sceneNav.setVirtualPaneHeight(760); window.__sceneNav.setVirtualComposerMode('empty')`);
      await waitForPageCondition(cdp, `Math.round(document.getElementById('nav-virtual-pane-host').getBoundingClientRect().height) === 760`, {
        timeoutMs: 2000,
      });
      const readNavGeom = () =>
        cdp.eval(`(() => {
          const pane = document.querySelector('#nav-virtual-pane-host [data-role="conversation-pane"]');
          const rail = pane.querySelector('[data-role="user-message-nav-rail"]');
          const track = rail.querySelector('[data-role="user-msg-nav-track"]');
          const tick0 = track.querySelector('[data-role="user-msg-nav-tick"]');
          const dock = pane.querySelector('[data-role="composer-dock-stage"]');
          const composerArea = pane.querySelector('[data-role="composer-area"]');
          const messages = pane.querySelector('.messages');
          const rr = rail.getBoundingClientRect();
          const tr = track.getBoundingClientRect();
          const t0 = tick0.getBoundingClientRect();
          const dr = dock.getBoundingClientRect();
          const ar = composerArea.getBoundingClientRect();
          const mr = messages.getBoundingClientRect();
          const pr = pane.getBoundingClientRect();
          const reserveRaw = getComputedStyle(rail).getPropertyValue('--user-msg-nav-dock-reserve').trim();
          return {
            parentIsPane: rail.parentElement === pane,
            insideMessages: Boolean(rail.closest('.messages')),
            dockOverlay: pane.dataset.dockOverlay ?? "",
            scrollCollapse: pane.dataset.scrollCollapse ?? "",
            reserveRaw,
            paneHeight: Math.round(pr.height),
            dockHeight: Math.round(dr.height),
            composerAreaHeight: Math.round(ar.height),
            messagesHeight: Math.round(mr.height),
            railTop: Math.round(rr.top - pr.top),
            railBottom: Math.round(rr.bottom - pr.top),
            railCenter: Math.round((rr.top + rr.bottom) / 2 - pr.top),
            trackTop: Math.round(tr.top - pr.top),
            trackCenter: Math.round((tr.top + tr.bottom) / 2 - pr.top),
            tick0Top: Math.round(t0.top - pr.top),
          };
        })()`);
      const waitFrames = () => cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      await waitFrames();
      const geomEmpty = await readNavGeom();
      assert.equal(geomEmpty.parentIsPane, true, "会话导航必须直接挂载在 .conversation-pane 下");
      assert.equal(geomEmpty.insideMessages, false, "会话导航不得再挂载在随编辑区伸缩的 .messages 内");
      assert.equal(geomEmpty.dockOverlay, "true", "OPT-042：电脑主会话单输入卡片应启用叠层布局");
      assert.equal(geomEmpty.scrollCollapse, "locked", "OPT-042：电脑主会话滚动收放必须锁定");
      assert.equal(
        geomEmpty.dockHeight,
        Number.parseFloat(geomEmpty.reserveRaw),
        `--user-msg-nav-dock-reserve (${geomEmpty.reserveRaw}) 应与桌面单行空编辑区实测高 (${geomEmpty.dockHeight}px) 一致`,
      );

      await cdp.eval(`window.__sceneNav.setVirtualComposerMode('multiline')`);
      await waitForPageCondition(
        cdp,
        `(() => {
          const dock = document.querySelector('#nav-virtual-pane-host [data-role="composer-dock-stage"]');
          return dock && Math.round(dock.getBoundingClientRect().height) > ${geomEmpty.dockHeight + 60};
        })()`,
        { timeoutMs: 2000 },
      );
      await waitFrames();
      const geomMultiline = await readNavGeom();
      assert.equal(geomMultiline.dockOverlay, "true", "OPT-042：电脑主会话多行输入应保持叠层布局");
      assert.equal(geomMultiline.scrollCollapse, "locked", "OPT-042：电脑主会话多行输入滚动收放必须锁定");
      assert.ok(
        Math.abs(geomMultiline.messagesHeight - geomEmpty.messagesHeight) <= 1,
        `OPT-042：叠层模式下多行输入 .messages 高度应保持不变（empty=${geomEmpty.messagesHeight}, multiline=${geomMultiline.messagesHeight}）`,
      );
      assert.equal(geomMultiline.railTop, geomEmpty.railTop, "多行输入后导航 railTop 必须保持 0px 位移");
      assert.equal(geomMultiline.railBottom, geomEmpty.railBottom, "多行输入后导航 railBottom 必须保持 0px 位移");
      assert.equal(geomMultiline.railCenter, geomEmpty.railCenter, "多行输入后导航 railCenter 必须保持 0px 位移");
      assert.equal(geomMultiline.trackTop, geomEmpty.trackTop, "多行输入后刻度轨道 trackTop 必须保持 0px 位移");
      assert.equal(geomMultiline.trackCenter, geomEmpty.trackCenter, "多行输入后刻度轨道 trackCenter 必须保持 0px 位移");
      assert.equal(geomMultiline.tick0Top, geomEmpty.tick0Top, "多行输入后首条刻度 tick0Top 必须保持 0px 位移");

      await cdp.eval(`window.__sceneNav.setVirtualComposerMode('queue')`);
      await waitForPageCondition(
        cdp,
        `(() => {
          const dock = document.querySelector('#nav-virtual-pane-host [data-role="composer-dock-stage"]');
          return dock && Math.round(dock.getBoundingClientRect().height) > ${geomMultiline.dockHeight + 30};
        })()`,
        { timeoutMs: 2000 },
      );
      await waitFrames();
      const geomQueue = await readNavGeom();
      assert.equal(geomQueue.dockOverlay, "false", "OPT-042 5.6：电脑主会话出现排队附属条时应切回上下排列");
      assert.ok(geomQueue.messagesHeight < geomEmpty.messagesHeight - 60, "切回上下排列后 .messages 高度应相应收缩");
      assert.equal(geomQueue.railTop, geomEmpty.railTop, "叠加排队消息后导航 railTop 必须保持 0px 位移");
      assert.equal(geomQueue.railBottom, geomEmpty.railBottom, "叠加排队消息后导航 railBottom 必须保持 0px 位移");
      assert.equal(geomQueue.trackCenter, geomEmpty.trackCenter, "叠加排队消息后刻度轨道 trackCenter 必须保持 0px 位移");
      assert.equal(geomQueue.tick0Top, geomEmpty.tick0Top, "叠加排队消息后首条刻度 tick0Top 必须保持 0px 位移");

      await cdp.eval(`window.__sceneNav.setVirtualComposerMode('approval')`);
      await waitForPageCondition(
        cdp,
        `(() => {
          const dock = document.querySelector('#nav-virtual-pane-host [data-role="composer-dock-stage"]');
          return dock && Math.round(dock.getBoundingClientRect().height) > ${geomQueue.dockHeight + 20};
        })()`,
        { timeoutMs: 2000 },
      );
      await waitFrames();
      const geomApproval = await readNavGeom();
      assert.equal(geomApproval.dockOverlay, "false", "OPT-042 5.6：审批停靠期间应保持上下排列");
      assert.equal(geomApproval.railTop, geomEmpty.railTop, "叠加审批弹窗后导航 railTop 必须保持 0px 位移");
      assert.equal(geomApproval.railBottom, geomEmpty.railBottom, "叠加审批弹窗后导航 railBottom 必须保持 0px 位移");
      assert.equal(geomApproval.trackCenter, geomEmpty.trackCenter, "叠加审批弹窗后刻度轨道 trackCenter 必须保持 0px 位移");
      assert.equal(geomApproval.tick0Top, geomEmpty.tick0Top, "叠加审批弹窗后首条刻度 tick0Top 必须保持 0px 位移");

      const prevTheme = await cdp.eval(`document.documentElement.getAttribute('data-theme')`);
      await cdp.eval(`document.documentElement.setAttribute('data-theme', 'light')`);
      await waitFrames();
      const geomLight = await readNavGeom();
      assert.equal(geomLight.railCenter, geomEmpty.railCenter, "浅色主题下导航位置必须保持 0px 位移");
      await cdp.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
      await waitFrames();
      const geomDark = await readNavGeom();
      assert.equal(geomDark.railCenter, geomEmpty.railCenter, "深色主题下导航位置必须保持 0px 位移");
      if (prevTheme === null) await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);
      else await cdp.eval(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(prevTheme)})`);
    });

    /* ==================== 8. VirtualizedTranscript + 空态 4:6 + DETACHED + 压缩横幅 + 多面板隔离 ==================== */
    await t.test("8. 空态 4:6 舞台、120 轮虚拟化、滚轮退出跟底、DETACHED 浮条、压缩横幅与三面板隔离", async () => {
      await switchScene("virtual-multi-pane", "#vp-main-host .ui-state-stage");

      // 1) 空态 4:6 视觉重心 + 正常压缩 running 不弹横幅 + 三面板同屏隔离（Subagent 无输入区且带 36px 元信息条）
      const emptyAndMulti = await cdp.eval(`(() => {
        const stage = document.querySelector('#vp-main-host .ui-state-stage');
        const stateBlock = stage?.querySelector('[data-kind="empty"]') || stage?.children[1];
        const stageRect = stage.getBoundingClientRect();
        const innerRect = stateBlock.getBoundingClientRect();
        const centerRatio = ((innerRect.top + innerRect.height / 2) - stageRect.top) / stageRect.height;

        const compactionVisibleWhenRunning = Boolean(document.querySelector('#vp-main-host [data-role="compaction-status-banner"]'));
        const subHost = document.getElementById('vp-sub-host');
        const subMeta = subHost.querySelector('.conversation-pane-meta');
        const subHasForm = Boolean(subHost.querySelector('textarea, [data-role="prompt-composer"]'));
        const sideText = document.getElementById('vp-side-host').textContent;
        const subText = subHost.textContent;
        return {
          centerRatio,
          compactionVisibleWhenRunning,
          subMetaHeight: Math.round(subMeta?.getBoundingClientRect().height ?? 0),
          subMetaText: subMeta?.textContent ?? "",
          subMetaHasReadonlyBadge: Boolean(subMeta?.querySelector('.related-session-readonly-badge')),
          subHasForm,
          sideIsolated: sideText.includes('侧边独立会话内容') && !sideText.includes('只读子智能体输出内容'),
          subIsolated: subText.includes('只读子智能体输出内容') && !subText.includes('侧边独立会话内容'),
        };
      })()`);
      assert.ok(
        emptyAndMulti.centerRatio >= 0.3 && emptyAndMulti.centerRatio <= 0.48,
        `空态舞台应位于 4:6 视觉重心附近，实测 ratio=${emptyAndMulti.centerRatio.toFixed(3)}`,
      );
      assert.equal(emptyAndMulti.compactionVisibleWhenRunning, false, "正常压缩执行中不得弹出 CompactionStatusBanner 横幅");
      assert.equal(emptyAndMulti.subHasForm, false, "只读子智能体面板不得渲染输入表单");
      assert.ok(
        emptyAndMulti.subMetaHeight >= 32 && emptyAndMulti.subMetaHeight <= 40,
        `只读子智能体元信息条应保持约 36px，实测 ${emptyAndMulti.subMetaHeight}px`,
      );
      assert.equal(emptyAndMulti.subMetaHasReadonlyBadge, false, "子智能体元信息条双端不得再渲染只读子智能体徽章");
      assert.equal(emptyAndMulti.subMetaText.includes("只读子智能体"), false, "子智能体元信息条双端不得再显示「只读子智能体」文案");
      assert.equal(emptyAndMulti.sideIsolated, true);
      assert.equal(emptyAndMulti.subIsolated, true);

      // 2) 压缩状态切为 unknown → 必须显示恢复横幅并切回上下排列（OPT-042 5.6）
      const overlayBeforeBanner = await cdp.eval(`document.querySelector('#vp-main-host [data-role="conversation-pane"]')?.dataset.dockOverlay ?? ""`);
      assert.equal(overlayBeforeBanner, "true", "OPT-042：无可见横幅时主会话应为叠层布局");
      await cdp.eval(`window.__sceneVirtual.setCompactionState({ state: "unknown", reason: "连接中断，请核对压缩结果" })`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#vp-main-host [data-role="compaction-status-banner"]'))`, { timeoutMs: 2000 });
      const overlayWithBanner = await cdp.eval(`document.querySelector('#vp-main-host [data-role="conversation-pane"]')?.dataset.dockOverlay ?? ""`);
      assert.equal(overlayWithBanner, "false", "OPT-042 5.6：出现压缩恢复临时横幅时必须切回上下排列");

      // 3) 载入 120 条消息 → 验证虚拟切片远小于 120 且滚轮上滑退出跟底并显示回底按钮（执行态含三圆点，且按 OPT-042 5.7 挂载到停靠区上方 12px）
      await cdp.eval(`window.__sceneVirtual.setShowEmpty(false)`);
      await waitForPageCondition(cdp, `document.querySelectorAll('#vp-main-host [data-message-id]').length > 0`, { timeoutMs: 3000 });
      const virtualizedStats = await cdp.eval(`(() => {
        const list = document.querySelector('#vp-main-host [data-role="virtual-transcript-list"]');
        const scroller = list.closest('[role="log"]') ?? list.parentElement;
        const renderedCount = list.querySelectorAll('[data-message-id]').length;
        scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight - 420);
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
        scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
        return { renderedCount, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight };
      })()`);
      assert.ok(virtualizedStats.renderedCount < 80, `120 条消息必须开启虚拟化切片，当前挂载 ${virtualizedStats.renderedCount} 条`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#vp-main-host [data-role="scroll-to-bottom"]'))`, { timeoutMs: 3000 });
      const jumpBottomCheck = await cdp.eval(`(() => {
        const btn = document.querySelector('#vp-main-host [data-role="scroll-to-bottom"]');
        const area = document.querySelector('#vp-main-host [data-role="composer-area"]');
        const br = btn.getBoundingClientRect();
        const ar = area.getBoundingClientRect();
        return {
          hasStreamingDots: Boolean(btn.querySelector('.scroll-working-dots')),
          inDockStage: Boolean(btn.closest('[data-role="composer-dock-stage"]')),
          insideMessages: Boolean(btn.closest('.messages')),
          gapAboveDock: Math.round((ar.top - br.bottom) * 10) / 10,
        };
      })()`);
      assert.equal(jumpBottomCheck.hasStreamingDots, true, "流式执行中脱离底部时回底按钮必须展示三圆点");
      assert.equal(jumpBottomCheck.inDockStage, true, "OPT-042 5.7：回到底部按钮必须挂载在 [data-role=composer-dock-stage] 内");
      assert.equal(jumpBottomCheck.insideMessages, false, "OPT-042 5.7：非子智能体回到底部按钮不再位于 .messages 内");
      assert.ok(
        Math.abs(jumpBottomCheck.gapAboveDock - 12) <= 2,
        `OPT-042 5.7：电脑端回到底部按钮应位于停靠区上方 12px，实测 ${jumpBottomCheck.gapAboveDock}px`,
      );

      // 4) DETACHED 模式：展示「返回最新消息」浮条（按 OPT-042 5.7 挂到停靠区上方 12px）、切入后严格抑制新的自动已读上报，点击触发 onReturnToLatest
      const markReadBeforeDetached = await cdp.eval(`window.__sceneVirtual.getMarkReadLog().length`);
      await cdp.eval(`window.__sceneVirtual.setWindowMode("detached")`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#vp-main-host [data-role="detached-return-latest-bar"]'))`, { timeoutMs: 2000 });
      const detachedBarGeom = await cdp.eval(`(() => {
        const bar = document.querySelector('#vp-main-host [data-role="detached-return-latest-bar"]');
        const btn = bar.querySelector('button');
        const area = document.querySelector('#vp-main-host [data-role="composer-area"]');
        return {
          inDockStage: Boolean(bar.closest('[data-role="composer-dock-stage"]')),
          insideMessages: Boolean(bar.closest('.messages')),
          gapAboveDock: Math.round((area.getBoundingClientRect().top - btn.getBoundingClientRect().bottom) * 10) / 10,
        };
      })()`);
      assert.equal(detachedBarGeom.inDockStage, true, "OPT-042 5.7：返回最新消息浮条必须挂载在 [data-role=composer-dock-stage] 内");
      assert.equal(detachedBarGeom.insideMessages, false, "OPT-042 5.7：返回最新消息浮条不再位于 .messages 内");
      assert.ok(Math.abs(detachedBarGeom.gapAboveDock - 12) <= 2, `OPT-042 5.7：返回最新消息浮条应位于停靠区上方 12px，实测 ${detachedBarGeom.gapAboveDock}px`);
      await cdp.eval(`window.__sceneVirtual.setIsStreaming(false)`);
      await cdp.eval(`document.querySelector('#vp-main-host [data-role="detached-return-latest-bar"] button').click()`);
      await waitForPageCondition(cdp, `window.__sceneVirtual.getReturnLatestCount() === 1`, { timeoutMs: 2000 });
      const detachedCheck = await cdp.eval(`(() => ({
        returnLatestCount: window.__sceneVirtual.getReturnLatestCount(),
        markReadCount: window.__sceneVirtual.getMarkReadLog().length,
      }))()`);
      assert.equal(detachedCheck.returnLatestCount, 1);
      assert.equal(detachedCheck.markReadCount, markReadBeforeDetached, "DETACHED 模式下必须显式抑制任何新增自动已读上报");
    });

    /* ==================== 9. LPK-transcript-02：LP-0051 / LP-0410 / LP-0635 / LP-0563 / LP-0617 DOM 验收 ==================== */
    // 原旧用例：scripts/antigravity-pending-steering.test.mjs:181
    await t.test(
      "9a. LP-0051: 双层引导完整阶段（deferWorkingBelow / 并行命令+思考 / itemsNextCursor 键隔离 / 原地晋升复用 pending-thinking / 审批压缩抑制）",
      async () => {
        await switchScene("lpk-transcript-02", "#lp0051-host");
        const userOrigin = { id: "u0", type: "userMessage", content: [{ type: "text", text: "原始问题" }] };
        const steerBubble = pending => ({
          id: "turn-1-steer-q1",
          type: "userMessage",
          pendingSteering: pending,
          content: [{ type: "text", text: "新会话也要放到前面" }],
        });
        const renderPhase = async ({
          startedAgoMs,
          items,
          status = "inProgress",
          active = true,
          extra = {},
          compacting = false,
          approvals = [],
          activeFlags = [],
        }) => {
          const now = Date.now();
          const turn = {
            id: "turn-1",
            status,
            turnStartedAtMs: now - startedAgoMs,
            ...(status === "completed" ? { turnCompletedAtMs: now } : {}),
            ...extra,
            items,
          };
          await cdp.eval(`window.__sceneLpk02.setSteerState(${JSON.stringify({ turn, active, compacting, approvals, activeFlags })})`);
          await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          return cdp.eval(`(() => {
          const host = document.getElementById('lp0051-host');
          const workingLabels = [...host.querySelectorAll('.working-label')].map(el => ({
            className: el.className,
            text: (el.textContent || '').trim(),
            top: Math.round(el.getBoundingClientRect().top),
          }));
          const steerEl = host.querySelector('[data-message-id="turn-1-steer-q1"]');
          const steerStyle = steerEl ? {
            pendingSteering: steerEl.getAttribute('data-pending-steering') || '',
            hasPulse: Boolean(steerEl.querySelector('.animate-pulse, .animate-ping, [data-testid="pending-bubble-pulse"], .pending-badge, .steering-badge')),
            bubbleText: (steerEl.querySelector('.user-bubble')?.textContent || '').trim(),
            top: Math.round(steerEl.getBoundingClientRect().top),
            bottom: Math.round(steerEl.getBoundingClientRect().bottom),
          } : null;
          const tailThinkEl = host.querySelector('[data-activity-key="turn-1:pending-thinking"]');
          const histLoadEl = host.querySelector('[data-activity-key="turn-1:history-load-pending"]');
          const oldReplyEl = host.querySelector('[data-message-id="m1"]');
          const newReplyEl = host.querySelector('[data-message-id="m2"]');
          return {
            workingLabels,
            steerStyle,
            tailThinkRect: tailThinkEl ? { top: Math.round(tailThinkEl.getBoundingClientRect().top), bottom: Math.round(tailThinkEl.getBoundingClientRect().bottom) } : null,
            hasHistLoadKey: Boolean(histLoadEl),
            oldReplyRect: oldReplyEl ? { top: Math.round(oldReplyEl.getBoundingClientRect().top), bottom: Math.round(oldReplyEl.getBoundingClientRect().bottom) } : null,
            newReplyRect: newReplyEl ? { top: Math.round(newReplyEl.getBoundingClientRect().top), bottom: Math.round(newReplyEl.getBoundingClientRect().bottom) } : null,
          };
        })()`);
        };

        // 阶段 1：慢步骤思考中 + 已接单 pendingSteering
        const phase1 = await renderPhase({
          startedAgoMs: 12000,
          items: [userOrigin, { id: "t1", type: "reasoning", status: "inProgress", content: ["慢步骤长推理"] }, steerBubble(true)],
        });
        assert.equal(phase1.steerStyle?.bubbleText, "新会话也要放到前面");
        assert.equal(phase1.steerStyle?.hasPulse, false, "运行中待生效引导无脉冲动画或状态徽章");
        assert.ok(phase1.tailThinkRect, "底部待生效气泡下方必须挂载 turn-1:pending-thinking 节点");
        assert.equal(phase1.workingLabels.length, 1, `上下不得重复出现两个“正在思考”流光：${JSON.stringify(phase1.workingLabels)}`);
        assert.equal(phase1.workingLabels[0].text, "正在思考");
        assert.ok(phase1.workingLabels[0].top >= phase1.steerStyle.bottom - 4, "唯一“正在思考”应位于待生效气泡下方");

        // 阶段 1b：上方存在进行中命令工具时保留“正在运行命令”，底部保留“正在思考”
        const phase1b = await renderPhase({
          startedAgoMs: 20000,
          items: [userOrigin, { id: "c1", type: "commandExecution", status: "inProgress", command: "cargo test" }, steerBubble(true)],
        });
        assert.ok(
          phase1b.workingLabels.some(item => item.text.includes("正在运行命令")),
          `上方存在真实进行中命令时应继续显示真实工具进度：${JSON.stringify(phase1b.workingLabels)}`,
        );
        assert.ok(
          phase1b.workingLabels.some(item => item.text === "正在思考" && item.top >= phase1b.steerStyle.bottom - 4),
          `底部待生效气泡下方仍应显示“正在思考”承接：${JSON.stringify(phase1b.workingLabels)}`,
        );

        // 阶段 1c：并行命令 + 末尾 reasoning 时上方保留“正在运行命令”且上下仅 1 个“正在思考”
        const phase1c = await renderPhase({
          startedAgoMs: 25000,
          items: [
            userOrigin,
            { id: "c1", type: "commandExecution", status: "inProgress", command: "cargo test" },
            { id: "t2", type: "reasoning", status: "inProgress", content: ["等待命令输出"] },
            steerBubble(true),
          ],
        });
        const thinking1c = phase1c.workingLabels.filter(item => item.text === "正在思考");
        assert.equal(thinking1c.length, 1, `并行工具伴随末尾思考时上下只能有一个“正在思考”：${JSON.stringify(phase1c.workingLabels)}`);
        assert.ok(thinking1c[0].top >= phase1c.steerStyle.bottom - 4);
        assert.ok(phase1c.workingLabels.some(item => item.text.includes("正在运行命令")));

        // 阶段 1d：带 itemsNextCursor 且无工作项时与底部 pending-thinking 键隔离且仅 1 个“正在思考”
        const phase1d = await renderPhase({
          startedAgoMs: 30000,
          extra: { itemsNextCursor: "older-cursor-1" },
          items: [userOrigin, steerBubble(true)],
        });
        assert.equal(phase1d.hasHistLoadKey, true, "带 itemsNextCursor 的空占位应使用独立键 turn-1:history-load-pending");
        assert.ok(phase1d.tailThinkRect, "底部待生效引导下方仍应保留独立的 turn-1:pending-thinking 节点");
        const thinking1d = phase1d.workingLabels.filter(item => item.text === "正在思考");
        assert.equal(thinking1d.length, 1, `带 historyLoad 的空占位内部不得渲染第二个“正在思考”：${JSON.stringify(phase1d.workingLabels)}`);
        assert.ok(thinking1d[0].top >= phase1d.steerStyle.bottom - 4);

        // 阶段 2 & 3：迟到正文在气泡上方，转正后清除 data-pending-steering 且纵向位移 <= 4px，复用同一 pending-thinking 节点
        const doneReasoning = { id: "t1", type: "reasoning", status: "completed", content: ["慢步骤长推理"] };
        const phase2 = await renderPhase({
          startedAgoMs: 45000,
          items: [userOrigin, doneReasoning, { id: "m1", type: "agentMessage", status: "inProgress", text: "旧慢步骤迟到的长回复正文" }, steerBubble(true)],
        });
        assert.ok(phase2.oldReplyRect && phase2.steerStyle && phase2.tailThinkRect);
        assert.ok(phase2.oldReplyRect.bottom <= phase2.steerStyle.top + 4, "旧慢步骤回复必须在引导气泡上方");
        assert.ok(phase2.tailThinkRect.top >= phase2.steerStyle.bottom - 4);

        const doneOldReply = { id: "m1", type: "agentMessage", status: "completed", text: "旧慢步骤迟到的长回复正文" };
        const phase3 = await renderPhase({
          startedAgoMs: 66000,
          items: [userOrigin, doneReasoning, doneOldReply, steerBubble(false)],
        });
        assert.equal(phase3.steerStyle?.pendingSteering, "", "晋升后清除 data-pending-steering");
        // 阶段 2 & 3：波次 0 封口（折叠 -38.39px + 操作栏 +28px）且 --messages-shrink-buffer 暂托 scrollTop，
        // 原地晋升真正的零跳动不变量是：steerBubble 自身高度与下方 pending-thinking 高度完全同构（0px 变化）且间距不变、紧邻 m1 无跳插。
        const steerH2 = phase2.steerStyle.bottom - phase2.steerStyle.top;
        const steerH3 = phase3.steerStyle.bottom - phase3.steerStyle.top;
        const tailH2 = phase2.tailThinkRect.bottom - phase2.tailThinkRect.top;
        const tailH3 = phase3.tailThinkRect.bottom - phase3.tailThinkRect.top;
        assert.ok(Math.abs(steerH3 - steerH2) <= 1, `原地晋升引导气泡高度应保持不变：before=${steerH2}, after=${steerH3}`);
        assert.ok(Math.abs(tailH3 - tailH2) <= 1, `原地晋升底部 pending-thinking 高度应完全同构（无摘要头突弹）：before=${tailH2}, after=${tailH3}`);
        assert.ok(
          Math.abs(phase3.tailThinkRect.top - phase3.steerStyle.bottom - (phase2.tailThinkRect.top - phase2.steerStyle.bottom)) <= 4,
          `原地晋升气泡与 pending-thinking 相对间距位移应 <= 4px`,
        );
        assert.ok(phase3.oldReplyRect && phase3.oldReplyRect.bottom <= phase3.steerStyle.top + 4, "晋升后前序回复仍须紧邻引导气泡上方无跳插");
        assert.ok(phase3.tailThinkRect && phase3.tailThinkRect.top >= phase3.steerStyle.bottom - 4, "晋升后同一 pending-thinking 节点继续在气泡下方平滑承接");

        // 阶段 3b：压缩或审批激活时隐藏底部承接节点
        const phaseSuppressed = await renderPhase({
          startedAgoMs: 68000,
          compacting: true,
          items: [userOrigin, doneReasoning, doneOldReply, steerBubble(true)],
        });
        assert.equal(phaseSuppressed.tailThinkRect, null, "压缩锁定时必须隐藏底部 pending-thinking 承接节点");

        // 阶段 4：新回复严格出现在已转正引导气泡下方
        const phase4 = await renderPhase({
          startedAgoMs: 75000,
          status: "completed",
          active: false,
          items: [
            userOrigin,
            doneReasoning,
            doneOldReply,
            steerBubble(false),
            { id: "m2", type: "agentMessage", status: "completed", text: "明白，已将新会话排到前面" },
          ],
        });
        assert.ok(phase4.newReplyRect && phase4.steerStyle && phase4.newReplyRect.top >= phase4.steerStyle.bottom - 4, "新回复必须出现在已转正引导气泡下方");
      },
    );

    await t.test("9b. LP-0410 / LP-0635: ToolCallDetailCard 并发锁、同步/普通失败语义与折叠丢弃迟到回包", async () => {
      await switchScene("lpk-transcript-02", "#lp0410-0635-host");
      // 展开卡片
      await cdp.eval(`document.querySelector('#lp0410-0635-host [data-role="tool-call-detail-card"] > button').click()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0410-0635-host [data-role="tool-call-deferred-stub"]'))`, { timeoutMs: 2000 });

      // 1) 并发锁：连续触发两次点击，仅发 1 次请求；loading 态挂 .tool-hydrate-loading、禁用且文案与 aria-label 为“正在加载完整输出...”
      await cdp.eval(`(() => {
        window.__sceneLpk02.resetHydrateCalls();
        window.__sceneLpk02.setHydrateMode("manual");
      })()`);
      await cdp.eval(`(() => {
        const btn = document.querySelector('#lp0410-0635-host [data-role="tool-call-deferred-stub"] button');
        btn.click();
        btn.click();
      })()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0410-0635-host .tool-hydrate-loading'))`, { timeoutMs: 2000 });
      const loadingState = await cdp.eval(`(() => {
        const card = document.querySelector('#lp0410-0635-host [data-role="tool-call-detail-card"]');
        const btn = card.querySelector('[data-role="tool-call-deferred-stub"] button');
        return {
          calls: window.__sceneLpk02.getHydrateCalls(),
          hasLoadingClass: card.classList.contains('tool-hydrate-loading'),
          disabled: btn.disabled,
          text: btn.textContent.trim(),
          ariaLabel: btn.getAttribute('aria-label'),
        };
      })()`);
      assert.equal(loadingState.calls, 1, "补水期间并发锁必须阻止重复请求");
      assert.equal(loadingState.hasLoadingClass, true);
      assert.equal(loadingState.disabled, true);
      assert.equal(loadingState.text, "正在加载完整输出...");
      assert.equal(loadingState.ariaLabel, "正在加载完整输出...");

      // 2) 折叠卡片置 disposed：收起后清除 .tool-hydrate-loading，迟到拒绝回包必须被丢弃，再次展开不残留旧错误
      await cdp.eval(`document.querySelector('#lp0410-0635-host [data-role="tool-call-detail-card"] > button').click()`);
      await waitForPageCondition(cdp, `!document.querySelector('#lp0410-0635-host [data-role="tool-call-body"]')`, { timeoutMs: 2000 });
      const collapsedLoading = await cdp.eval(
        `document.querySelector('#lp0410-0635-host [data-role="tool-call-detail-card"]').classList.contains('tool-hydrate-loading')`,
      );
      assert.equal(collapsedLoading, false, "卡片折叠时必须清除 .tool-hydrate-loading");
      await cdp.eval(`window.__sceneLpk02.rejectPendingHydrate("迟到失败不应渲染", 0)`);
      await cdp.eval(`new Promise(r => setTimeout(r, 40))`);
      await cdp.eval(`document.querySelector('#lp0410-0635-host [data-role="tool-call-detail-card"] > button').click()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0410-0635-host [data-role="tool-call-deferred-stub"]'))`, { timeoutMs: 2000 });
      const afterLateReject = await cdp.eval(`(() => {
        const stub = document.querySelector('#lp0410-0635-host [data-role="tool-call-deferred-stub"]');
        return {
          errorText: stub.querySelector('.tool-hydrate-error')?.textContent?.trim() || '',
          buttonText: stub.querySelector('button')?.textContent?.trim() || '',
        };
      })()`);
      assert.equal(afterLateReject.errorText, "", "折叠期间迟到的回包错误必须被 disposed 守卫丢弃");
      assert.equal(afterLateReject.buttonText, "加载完整输出");

      // 3) 普通错误：加“加载完整输出失败：”前缀，按钮恢复原文案“加载完整输出”
      await cdp.eval(`window.__sceneLpk02.setHydrateMode("plain-error")`);
      await cdp.eval(`document.querySelector('#lp0410-0635-host [data-role="tool-call-deferred-stub"] button').click()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0410-0635-host .tool-hydrate-error'))`, { timeoutMs: 2000 });
      const plainErr = await cdp.eval(`(() => {
        const stub = document.querySelector('#lp0410-0635-host [data-role="tool-call-deferred-stub"]');
        return {
          errorText: stub.querySelector('.tool-hydrate-error')?.textContent?.trim() || '',
          buttonText: stub.querySelector('button')?.textContent?.trim() || '',
        };
      })()`);
      assert.equal(plainErr.errorText, "加载完整输出失败：网络断开");
      assert.equal(plainErr.buttonText, "加载完整输出", "普通失败后按钮必须恢复原文案“加载完整输出”");

      // 4) 空错误：兜底带句号“加载完整输出失败，请重试。”
      await cdp.eval(`window.__sceneLpk02.setHydrateMode("empty-error")`);
      await cdp.eval(`document.querySelector('#lp0410-0635-host [data-role="tool-call-deferred-stub"] button').click()`);
      await waitForPageCondition(cdp, `document.querySelector('#lp0410-0635-host .tool-hydrate-error')?.textContent?.includes('请重试。')`, {
        timeoutMs: 2000,
      });

      // 5) SESSION_STORE_SYNCING 错误：按钮切换“重试加载完整输出”
      await cdp.eval(`window.__sceneLpk02.setHydrateMode("sync-error")`);
      await cdp.eval(`document.querySelector('#lp0410-0635-host [data-role="tool-call-deferred-stub"] button').click()`);
      await waitForPageCondition(
        cdp,
        `document.querySelector('#lp0410-0635-host [data-role="tool-call-deferred-stub"] button')?.textContent?.trim() === '重试加载完整输出'`,
        { timeoutMs: 2000 },
      );
    });

    await t.test("9c. LP-0563: DOM 渲染 turn-end.muted（撤回提示、未回复与中断「已停止」+ 原生中断悬浮说明）", async () => {
      await switchScene("lpk-transcript-02", "#lp0563-host");
      const notes = await cdp.eval(`(() => {
        return [...document.querySelectorAll('#lp0563-host small.turn-end.muted')].map(el => ({
          text: el.textContent.trim(),
          nativeId: el.dataset.nativeInterruption || '',
          title: el.getAttribute('title') || '',
          textAlign: getComputedStyle(el).textAlign,
        }));
      })()`);
      assert.equal(notes.length, 3, `应渲染 3 条 turn-end.muted，实测：${JSON.stringify(notes)}`);
      assert.equal(notes[0].text, "已撤回：Claude 在开始回复前停止，原文已放回原版终端输入框，不会进入对话");
      assert.equal(notes[1].text, "本轮已结束，未生成回复");
      assert.equal(notes[2].text, "已停止");
      assert.equal(notes[2].nativeId, "ni-99");
      assert.equal(notes[2].title, "Claude 原生中断记录：[Request interrupted by user]");
      assert.equal(notes[2].textAlign, "right", "轮次结束/已停止标记应按基线右对齐");
    });

    await t.test("9d. LP-0617: ActivityGroup 不可折叠守卫、摘要行无底边框且等高、折叠恢复内部 .tool-output 滚动位与展开触发 historyLoad 补载", async () => {
      await switchScene("lpk-transcript-02", "#lp0617-host");
      // 0) 用户要求（2026-12-25）：仅去除活动摘要行（如「用时 54秒 >」）下方底边框横线，且不可折叠占位与可折叠态保持等高。
      const summaryBorderAndHeight = await cdp.eval(`(() => {
        const read = selector => {
          const el = document.querySelector(selector);
          const cs = getComputedStyle(el);
          return {
            borderBottomWidth: cs.borderBottomWidth,
            borderBottomStyle: cs.borderBottomStyle,
            height: Math.round(el.getBoundingClientRect().height * 100) / 100,
          };
        };
        return {
          uncollapsible: read('#lp0617-uncollapsible summary.activity-summary'),
          collapsible: read('#lp0617-scroll-restore summary.activity-summary'),
        };
      })()`);
      assert.equal(summaryBorderAndHeight.uncollapsible.borderBottomWidth, "0px", "不可折叠活动摘要不得保留底边框宽度");
      assert.equal(summaryBorderAndHeight.collapsible.borderBottomWidth, "0px", "可折叠活动摘要不得保留底边框宽度");
      assert.equal(summaryBorderAndHeight.collapsible.borderBottomStyle, "none", "可折叠活动摘要不得绘制底边框横线");
      assert.ok(
        Math.abs(summaryBorderAndHeight.uncollapsible.height - summaryBorderAndHeight.collapsible.height) <= 0.1,
        `不可折叠与可折叠活动摘要高度必须一致：${JSON.stringify(summaryBorderAndHeight)}`,
      );

      // 1) !collapsible 时点击 summary 阻止折叠保持展开
      await cdp.eval(`document.querySelector('#lp0617-uncollapsible summary.activity-summary').click()`);
      const uncollapsibleOpen = await cdp.eval(`document.querySelector('#lp0617-uncollapsible details.activity-group').open`);
      assert.equal(uncollapsibleOpen, true, "不可折叠活动组点击摘要不得折叠");

      // 2a) LP-0617：直接设置 scrollTop 不派发 scroll 事件，收起再展开第 2 层 CommandGroupBlock 后 .tool-output 滚动位仍必须恢复
      await cdp.eval(`document.querySelector('#lp0617-scroll-restore summary.activity-summary').click()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0617-scroll-restore summary.command-group-summary'))`, { timeoutMs: 2000 });
      await cdp.eval(`document.querySelector('#lp0617-scroll-restore summary.command-group-summary').click()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0617-scroll-restore details.tool-item > summary'))`, { timeoutMs: 2000 });
      await cdp.eval(`document.querySelector('#lp0617-scroll-restore details.tool-item > summary').click()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0617-scroll-restore .tool-output'))`, { timeoutMs: 2000 });

      const scrolledCmdBefore = await cdp.eval(`(() => {
        const out = document.querySelector('#lp0617-scroll-restore .tool-output');
        out.scrollTop = 180;
        return { scrollTop: Math.round(out.scrollTop), scrollHeight: out.scrollHeight, clientHeight: out.clientHeight };
      })()`);
      assert.ok(scrolledCmdBefore.scrollTop >= 120, `测试前提：.tool-output 应可滚动，实测 ${JSON.stringify(scrolledCmdBefore)}`);

      await cdp.eval(`document.querySelector('#lp0617-scroll-restore summary.command-group-summary').click()`);
      await waitForPageCondition(cdp, `!document.querySelector('#lp0617-scroll-restore details.command-group').open`, { timeoutMs: 2000 });
      await cdp.eval(`document.querySelector('#lp0617-scroll-restore summary.command-group-summary').click()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0617-scroll-restore .tool-output'))`, { timeoutMs: 2000 });
      await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const restoredCmdTop = await cdp.eval(`Math.round(document.querySelector('#lp0617-scroll-restore .tool-output').scrollTop)`);
      assert.ok(
        Math.abs(restoredCmdTop - scrolledCmdBefore.scrollTop) <= 4,
        `第 2 层命令组收起再展开后 .tool-output 滚动位置必须恢复：before=${scrolledCmdBefore.scrollTop}, after=${restoredCmdTop}`,
      );

      // 2b) 收起外层活动组再重新展开
      const scrolledBefore = await cdp.eval(`(() => {
        const out = document.querySelector('#lp0617-scroll-restore .tool-output');
        out.scrollTop = 120;
        out.dispatchEvent(new Event('scroll', { bubbles: false }));
        return { scrollTop: Math.round(out.scrollTop), scrollHeight: out.scrollHeight, clientHeight: out.clientHeight };
      })()`);
      assert.ok(scrolledBefore.scrollTop >= 80, `测试前提：.tool-output 应可滚动，实测 ${JSON.stringify(scrolledBefore)}`);

      await cdp.eval(`document.querySelector('#lp0617-scroll-restore summary.activity-summary').click()`);
      await waitForPageCondition(cdp, `!document.querySelector('#lp0617-scroll-restore details.activity-group').open`, { timeoutMs: 2000 });
      await cdp.eval(`document.querySelector('#lp0617-scroll-restore summary.activity-summary').click()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0617-scroll-restore .tool-output'))`, { timeoutMs: 2000 });
      await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const restoredTop = await cdp.eval(`Math.round(document.querySelector('#lp0617-scroll-restore .tool-output').scrollTop)`);
      assert.ok(
        Math.abs(restoredTop - scrolledBefore.scrollTop) <= 4,
        `外层活动组收起再展开后 .tool-output 滚动位置必须恢复：before=${scrolledBefore.scrollTop}, after=${restoredTop}`,
      );

      // 3) 携带 historyLoad：默认收起不触发，展开外层自动触发补载，且空步骤展示「较早的过程记录」与加载按钮
      await cdp.eval(`window.__sceneLpk02.resetHistoryLoadCalls()`);
      assert.deepEqual(await cdp.eval(`window.__sceneLpk02.getHistoryLoadCalls()`), [], "收起态不得提前触发 historyLoad");
      await cdp.eval(`document.querySelector('#lp0617-history-load summary.activity-summary').click()`);
      await waitForPageCondition(cdp, `window.__sceneLpk02.getHistoryLoadCalls().length >= 1`, { timeoutMs: 2000 });
      const histState = await cdp.eval(`(() => ({
        calls: window.__sceneLpk02.getHistoryLoadCalls(),
        summaryText: document.querySelector('#lp0617-history-load .command-group-title')?.textContent?.trim() || '',
      }))()`);
      assert.deepEqual(histState.calls[0], { turnId: "turn-hist-1", cursor: "cursor-older-1" });
      assert.equal(histState.summaryText, "较早的过程记录");
    });

    await t.test("9e. ActivityGroup 摘要行切换纯 @keyframes 错峰淡换零重叠、二次打断零反向淡入与 groupId 切换零残影（手机深色 & PC 浅色）", async () => {
      await switchScene("lpk-transcript-02", "#lp0617-crossfade");

      const waitCrossfadeReady = (groupId, timeoutMs = 4500) =>
        waitForPageCondition(cdp, `window.__sceneLpk02.isCrossfadeReady(${JSON.stringify(groupId)})`, { timeoutMs });

      const sampleCrossfade = async (
        triggerJs,
        { groupId, expectedText = null, minFrames = 4, maxWaitMs = 5000, onFrameJs = "", requireTrigger = false } = {},
      ) =>
        cdp.eval(`(async () => {
          const samples = [];
          const t0 = performance.now();
          const ctx = { triggered: false, triggerWipeP: null, triggerAnimMs: null };
          let idleStreak = 0;
          ${triggerJs};
          return await new Promise(resolve => {
            function tick() {
              const dt = Math.round((performance.now() - t0) * 10) / 10;
              const host = document.querySelector('#lp0617-crossfade');
              const stage = host?.querySelector('.command-group-title-stage');
              const exitingUnit = host?.querySelector('.command-group-title-unit.is-exiting');
              const exiting = exitingUnit?.querySelector('.command-group-title') || null;
              const activeUnit = host?.querySelector('.command-group-title-unit:not(.is-exiting)');
              const active = activeUnit?.querySelector('.command-group-title[role="status"]') || host?.querySelector('.command-group-title[role="status"]');
              const chevron = activeUnit?.querySelector('.command-group-chevron') || host?.querySelector('.command-group-chevron');
              const exUnitCs = exitingUnit ? getComputedStyle(exitingUnit) : null;
              const acUnitCs = activeUnit ? getComputedStyle(activeUnit) : null;
              const acCs = active ? getComputedStyle(active) : null;
              ${onFrameJs}
              samples.push({
                dt,
                stageRight: stage ? Math.round(stage.getBoundingClientRect().right) : null,
                chevronLeft: chevron ? Math.round(chevron.getBoundingClientRect().left) : null,
                exiting: exitingUnit
                  ? {
                      seq: Number(exitingUnit.getAttribute('data-exiting-seq') || 0),
                      from: Number(exitingUnit.getAttribute('data-exiting-from') || 1),
                      text: exiting?.textContent || '',
                      opacity: Number(exUnitCs.opacity),
                      wipeAnim: exUnitCs.animationName,
                      right: Math.round(exitingUnit.getBoundingClientRect().right),
                    }
                  : null,
                exitingIconCount: host?.querySelectorAll('.command-group-state > svg.is-exiting').length || 0,
                active: active
                  ? {
                      text: active.textContent || '',
                      entering: Boolean(activeUnit?.classList.contains('is-entering')),
                      opacity: Number(acCs.opacity),
                      wipeAnim: acUnitCs?.animationName || '',
                      anim: acCs.animationName,
                    }
                  : null,
              });
              const expectedOk = ${JSON.stringify(expectedText)} === null || (active?.textContent || '') === ${JSON.stringify(expectedText)};
              const triggerOk = !${Boolean(requireTrigger)} || ctx.triggered;
              const idleNow = triggerOk && expectedOk && samples.length >= ${minFrames} && window.__sceneLpk02.isCrossfadeIdle(${JSON.stringify(groupId || "")});
              idleStreak = idleNow ? idleStreak + 1 : 0;
              if (idleStreak >= 2 || dt >= ${maxWaitMs}) {
                resolve({ samples, ctx, timedOut: idleStreak < 2 });
              } else {
                requestAnimationFrame(tick);
              }
            }
            requestAnimationFrame(tick);
          });
        })()`);

      const assertWipeTransition = (samples, label) => {
        const sawExiting = samples.some(f => f.exiting && String(f.exiting.wipeAnim).includes("command-group-wipe-out"));
        const sawEntering = samples.some(f => f.active?.entering && String(f.active.wipeAnim).includes("command-group-wipe-in"));
        assert.equal(sawExiting, true, `${label}: 常规切换应触发柔边退场扫换 command-group-wipe-out`);
        assert.equal(sawEntering, true, `${label}: 常规切换应触发柔边入场扫换 command-group-wipe-in`);
        const tail = samples.at(-1);
        assert.equal(tail?.exiting, null, `${label}: 过渡结束后 .command-group-title-unit.is-exiting 必须彻底卸载`);
        assert.equal(tail?.active?.entering, false, `${label}: 过渡结束后 .is-entering 应移除`);
        assert.ok((tail?.active?.opacity ?? 0) >= 0.99, `${label}: 过渡结束后新标题应完全显现`);
      };

      try {
        // 1) 手机 390×844 深色主题：长工具标题 -> 短命令标题 -> 终态汇总（N1-D 840ms 档：840ms 锁定 / 560ms 退 / 120ms+680ms 入）
        await setViewport(390, 844, true);
        await cdp.eval(`(() => {
          document.documentElement.dataset.theme = 'dark';
          document.documentElement.classList.add('dark');
          window.__sceneLpk02.syncThemeFromDom();
        })()`);
        await waitCrossfadeReady("act-crossfade-1");

        const r1 = await sampleCrossfade(
          `window.__sceneLpk02.setCrossfadeScenario({
            running: true,
            steps: [
              { id: 'cf-s1', kind: 'dynamicToolCall', tool: 'read_file', arguments: { path: 'apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx' }, title: '读取文件 · ActivityGroup.tsx', status: 'completed', source: 'antigravity' },
              { id: 'cf-s2', kind: 'command', title: '运行命令', command: 'npm test', status: 'running' },
            ],
          })`,
          { groupId: "act-crossfade-1", expectedText: "正在运行命令" },
        );
        assert.equal(r1.timedOut, false, "手机深色-长工具切短命令等待动画完成超时");
        assertWipeTransition(r1.samples, "手机深色-长工具切短命令");
        assert.ok(
          r1.samples.some(
            f => f.active?.entering && String(f.active.anim).includes("working-shimmer") && String(f.active.wipeAnim).includes("command-group-wipe-in"),
          ),
          "运行态标题入场必须同步保留内层 working-shimmer 与外层 command-group-wipe-in 解耦动画",
        );

        await waitCrossfadeReady("act-crossfade-1");
        const r2 = await sampleCrossfade(
          `window.__sceneLpk02.setCrossfadeScenario({
            running: false,
            steps: [
              { id: 'cf-s1', kind: 'dynamicToolCall', tool: 'read_file', arguments: { path: 'apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx' }, title: '读取文件 · ActivityGroup.tsx', status: 'completed', source: 'antigravity' },
              { id: 'cf-s2', kind: 'command', title: '运行命令', command: 'npm test', status: 'completed' },
            ],
          })`,
          { groupId: "act-crossfade-1", expectedText: "浏览了文件运行了命令" },
        );
        assert.equal(r2.timedOut, false, "手机深色-运行命令切终态汇总等待动画完成超时");
        assertWipeTransition(r2.samples, "手机深色-运行命令切终态汇总");
        assert.equal(r2.samples.at(-1)?.active?.text, "浏览了文件运行了命令");

        // 2a) PC 1280×860 浅色主题：入场延迟 120ms 隐身段内早打断（不得闪现虚假残影）
        await setViewport(1280, 860, false);
        await cdp.eval(`(() => {
          document.documentElement.dataset.theme = 'light';
          document.documentElement.classList.remove('dark');
          window.__sceneLpk02.syncThemeFromDom();
          window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-crossfade-pc-early',
            running: true,
            historyLoad: null,
            hostHidden: false,
            steps: [{ id: 'cf-r1', kind: 'reasoning', title: '正在分析第一阶段问题', status: 'running' }],
          });
        })()`);
        await waitCrossfadeReady("act-crossfade-pc-early");

        const r3Early = await sampleCrossfade(
          `window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-crossfade-pc-early',
            running: true,
            steps: [
              { id: 'cf-r1', kind: 'reasoning', title: '正在分析第一阶段问题', status: 'completed' },
              { id: 'cf-c1', kind: 'command', title: '执行测试', status: 'running' },
            ],
          });`,
          {
            groupId: "act-crossfade-pc-early",
            expectedText: "运行了命令",
            requireTrigger: true,
            onFrameJs: `
              if (!ctx.triggered && activeUnit?.classList.contains('is-entering')) {
                const wipeRaw = acUnitCs?.getPropertyValue('--command-group-wipe-p')?.trim() || '';
                const wipeP = wipeRaw ? Number.parseFloat(wipeRaw) : Number.NaN;
                ctx.triggered = true;
                ctx.triggerWipeP = wipeP;
                window.__sceneLpk02.setCrossfadeScenario({
                  groupId: 'act-crossfade-pc-early',
                  running: false,
                  steps: [
                    { id: 'cf-r1', kind: 'reasoning', title: '正在分析第一阶段问题', status: 'completed' },
                    { id: 'cf-c1', kind: 'command', title: '执行测试', status: 'completed' },
                  ],
                });
              }
            `,
          },
        );
        assert.equal(r3Early.timedOut, false, "入场延迟段早打断等待动画收敛超时");
        assert.equal(r3Early.ctx.triggered, true, "必须在首帧 .is-entering 命中入场延迟段触发早打断");
        assert.ok(
          Number.isFinite(r3Early.ctx.triggerWipeP) && r3Early.ctx.triggerWipeP <= -44,
          `早打断必须命中 120ms 隐身段（--command-group-wipe-p <= -44），实测 ${r3Early.ctx.triggerWipeP}`,
        );
        assert.equal(
          r3Early.samples.some(f => f.exiting && f.exiting.text === "正在运行命令"),
          false,
          "120ms 入场延迟内未曾显现的中间步骤被打断时不得闪现虚假残影",
        );
        assert.equal(r3Early.samples.at(-1)?.exiting, null);
        assert.equal(r3Early.samples.at(-1)?.active?.text, "运行了命令");

        // 2b) PC 1280×860 浅色主题：扫换中段打断（收尾必须卸载全部残影与图标残影）
        await cdp.eval(`window.__sceneLpk02.setCrossfadeScenario({
          groupId: 'act-crossfade-pc-mid',
          running: true,
          steps: [{ id: 'cf-m1', kind: 'reasoning', title: '正在分析第二阶段边界', status: 'running' }],
        })`);
        await waitCrossfadeReady("act-crossfade-pc-mid");

        const r3Mid = await sampleCrossfade(
          `window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-crossfade-pc-mid',
            running: true,
            steps: [
              { id: 'cf-m1', kind: 'reasoning', title: '正在分析第二阶段边界', status: 'completed' },
              { id: 'cf-m2', kind: 'command', title: '执行测试', status: 'running' },
            ],
          });`,
          {
            groupId: "act-crossfade-pc-mid",
            expectedText: "运行了命令",
            requireTrigger: true,
            onFrameJs: `
              if (!ctx.triggered && activeUnit?.classList.contains('is-entering')) {
                const wipeAnim = (activeUnit.getAnimations?.() || []).find(a => a.animationName === 'command-group-wipe-in');
                const animMs = typeof wipeAnim?.currentTime === 'number' ? wipeAnim.currentTime : dt;
                if (animMs >= 220) {
                  ctx.triggered = true;
                  ctx.triggerAnimMs = Math.round(animMs);
                  window.__sceneLpk02.setCrossfadeScenario({
                    groupId: 'act-crossfade-pc-mid',
                    running: false,
                    steps: [
                      { id: 'cf-m1', kind: 'reasoning', title: '正在分析第二阶段边界', status: 'completed' },
                      { id: 'cf-m2', kind: 'command', title: '执行测试', status: 'completed' },
                    ],
                  });
                }
              }
            `,
          },
        );
        assert.equal(r3Mid.timedOut, false, "扫换中段打断等待动画收敛超时");
        assert.equal(r3Mid.ctx.triggered, true, "必须在扫换中段（currentTime >= 220ms）触发二次打断");
        assert.equal(r3Mid.samples.at(-1)?.exiting, null, "中段打断结束后不得残留离场标题单元");
        assert.equal(r3Mid.samples.at(-1)?.exitingIconCount, 0, "过渡结束后左侧图标不得滞留 .is-exiting SVG");
        assert.equal(r3Mid.samples.at(-1)?.active?.text, "运行了命令");

        // 3) 同条思考流式追加：保持 DOM 节点复用且零残影
        await cdp.eval(`window.__sceneLpk02.setCrossfadeScenario({
          groupId: 'act-crossfade-inline',
          running: true,
          steps: [{ id: 'cf-r-inline', kind: 'reasoning', title: '分析首段', status: 'running' }],
        })`);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-crossfade .command-group-title[role="status"]')?.textContent === '分析首段'`, {
          timeoutMs: 2000,
        });
        const inlineReuse = await cdp.eval(`(async () => {
          const beforeNode = document.querySelector('#lp0617-crossfade .command-group-title[role="status"]');
          window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-crossfade-inline',
            running: true,
            steps: [{ id: 'cf-r-inline', kind: 'reasoning', title: '分析首段并继续追加', status: 'running' }],
          });
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const afterNode = document.querySelector('#lp0617-crossfade .command-group-title[role="status"]');
          const ghost = document.querySelector('#lp0617-crossfade .command-group-title-unit.is-exiting');
          return { sameNode: beforeNode === afterNode, text: afterNode?.textContent || '', hasGhost: Boolean(ghost) };
        })()`);
        assert.equal(inlineReuse.sameNode, true, "同条思考流式追加必须复用同一 DOM 节点保护流光相位");
        assert.equal(inlineReuse.text, "分析首段并继续追加");
        assert.equal(inlineReuse.hasGhost, false, "同条思考流式追加不得创建离场残影");

        // 4) groupId 在过渡中切换：立即清零残影，绝不滞留孤儿 .is-exiting
        await cdp.eval(`window.__sceneLpk02.setCrossfadeScenario({
          groupId: 'act-scope-a',
          running: true,
          steps: [{ id: 'cf-sa1', kind: 'reasoning', title: '分组A思考中', status: 'running' }],
        })`);
        await waitCrossfadeReady("act-scope-a");
        const rScopeSwitch = await sampleCrossfade(
          `window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-scope-a',
            running: true,
            steps: [
              { id: 'cf-sa1', kind: 'reasoning', title: '分组A思考中', status: 'completed' },
              { id: 'cf-sa2', kind: 'command', title: '运行命令', status: 'running' },
            ],
          });`,
          {
            groupId: "act-scope-b",
            expectedText: "正在运行命令",
            minFrames: 6,
            requireTrigger: true,
            onFrameJs: `
              if (!ctx.triggered && exitingUnit) {
                ctx.triggered = true;
                window.__sceneLpk02.setCrossfadeScenario({
                  groupId: 'act-scope-b',
                  running: true,
                  steps: [
                    { id: 'cf-sa1', kind: 'reasoning', title: '分组A思考中', status: 'completed' },
                    { id: 'cf-sa2', kind: 'command', title: '运行命令', status: 'running' },
                  ],
                });
              }
            `,
          },
        );
        assert.equal(rScopeSwitch.timedOut, false, "groupId 过渡中切换等待收敛超时");
        assert.equal(rScopeSwitch.ctx.triggered, true, "必须在观测到 .is-exiting 过渡态时触发 groupId 切换");
        assert.equal(rScopeSwitch.samples.at(-1)?.exiting, null, "groupId 切换后不得遗留孤儿 .is-exiting 节点");
        assert.equal(rScopeSwitch.samples.at(-1)?.exitingIconCount, 0, "groupId 切换后不得触发跨组图标残影");
        assert.equal(rScopeSwitch.samples.at(-1)?.active?.text, "正在运行命令");

        // 5) 桌面托盘隐藏态 data-page-hidden="true"：切换零残影且在途残影立即清零
        await cdp.eval(`(() => {
          document.documentElement.setAttribute('data-page-hidden', 'true');
          window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-tray-hidden',
            running: true,
            steps: [{ id: 'cf-th1', kind: 'reasoning', title: '托盘隐藏前思考', status: 'running' }],
          });
        })()`);
        await waitCrossfadeReady("act-tray-hidden");
        const rTrayHidden = await sampleCrossfade(
          `window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-tray-hidden',
            running: true,
            steps: [
              { id: 'cf-th1', kind: 'reasoning', title: '托盘隐藏前思考', status: 'completed' },
              { id: 'cf-th2', kind: 'command', title: '运行命令', status: 'running' },
            ],
          })`,
          { groupId: "act-tray-hidden", expectedText: "正在运行命令", minFrames: 6 },
        );
        assert.equal(rTrayHidden.timedOut, false, "托盘隐藏态切换等待收敛超时");
        assert.equal(
          rTrayHidden.samples.some(f => f.exiting !== null || f.exitingIconCount > 0),
          false,
          "data-page-hidden=true 后台托盘隐藏期间不得挂载标题或图标残影",
        );
        assert.equal(rTrayHidden.samples.at(-1)?.active?.text, "正在运行命令");
        await cdp.eval(`document.documentElement.removeAttribute('data-page-hidden')`);

        // 6) 祖先容器 hidden（如切离设置页/隐藏侧边标签）：隐藏期切换不挂载残影，恢复显示直接呈现稳态新标题
        await cdp.eval(`window.__sceneLpk02.setCrossfadeScenario({
          groupId: 'act-ancestor-hidden',
          running: true,
          hostHidden: true,
          steps: [{ id: 'cf-ah1', kind: 'reasoning', title: '隐藏前思考', status: 'running' }],
        })`);
        await waitCrossfadeReady("act-ancestor-hidden");
        const ancestorHiddenRes = await cdp.eval(`(async () => {
          window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-ancestor-hidden',
            running: false,
            hostHidden: true,
            steps: [
              { id: 'cf-ah1', kind: 'reasoning', title: '隐藏前思考', status: 'completed' },
              { id: 'cf-ah2', kind: 'command', title: '运行命令', status: 'completed' },
            ],
          });
          await new Promise(r => requestAnimationFrame(r));
          window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-ancestor-hidden',
            running: false,
            hostHidden: false,
            steps: [
              { id: 'cf-ah1', kind: 'reasoning', title: '隐藏前思考', status: 'completed' },
              { id: 'cf-ah2', kind: 'command', title: '运行命令', status: 'completed' },
            ],
          });
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const host = document.querySelector('#lp0617-crossfade');
          return {
            hasGhost: Boolean(host?.querySelector('.command-group-title-unit.is-exiting')),
            text: host?.querySelector('.command-group-title[role="status"]')?.textContent || '',
          };
        })()`);
        assert.equal(ancestorHiddenRes.hasGhost, false, "祖先 hidden 期间完成的切换切回显示后不得重播旧残影");
        assert.equal(ancestorHiddenRes.text, "运行了命令");

        // 7) isHistoryOnly（「较早的过程记录」）加载出真实步骤：不得闪现内部占位“已完成操作”残影
        await cdp.eval(`window.__sceneLpk02.setCrossfadeScenario({
          groupId: 'act-history-to-steps',
          running: false,
          hostHidden: false,
          historyLoad: { turnId: 'turn-h2s', cursor: 'cur-1' },
          steps: [],
        })`);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-crossfade .command-group-title[role="status"]')?.textContent === '较早的过程记录'`, {
          timeoutMs: 2000,
        });
        const rHistToSteps = await sampleCrossfade(
          `window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-history-to-steps',
            running: false,
            historyLoad: null,
            steps: [{ id: 'cf-hs1', kind: 'command', title: 'git status', status: 'completed' }],
          })`,
          { groupId: "act-history-to-steps", expectedText: "运行了命令", minFrames: 6 },
        );
        assert.equal(rHistToSteps.timedOut, false, "历史占位切真实步骤等待收敛超时");
        assert.equal(
          rHistToSteps.samples.some(f => f.exiting !== null),
          false,
          "从「较早的过程记录」切到真实步骤不得闪现“已完成操作”虚假残影",
        );
        assert.equal(rHistToSteps.samples.at(-1)?.active?.text, "运行了命令");

        // 8) prefers-reduced-motion: reduce 下零延迟直接切换、无残影
        await cdp.send("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-reduced-motion", value: "reduce" }],
        });
        await cdp.eval(`window.__sceneLpk02.syncThemeFromDom()`);
        await waitForPageCondition(
          cdp,
          `document.querySelector('#lp0617-crossfade details.command-group')?.getAttribute('data-reduced-motion') === 'true' && window.__sceneLpk02.isCrossfadeIdle('act-history-to-steps')`,
          { timeoutMs: 2500 },
        );
        const rReduced = await sampleCrossfade(
          `window.__sceneLpk02.setCrossfadeScenario({
            groupId: 'act-history-to-steps',
            running: true,
            steps: [
              { id: 'cf-hs1', kind: 'command', title: 'git status', status: 'completed' },
              { id: 'cf-hs2', kind: 'fileChange', title: '编辑文件', paths: ['a.ts'], status: 'running' },
            ],
          })`,
          { groupId: "act-history-to-steps", expectedText: "正在修改文件", minFrames: 6 },
        );
        assert.equal(rReduced.timedOut, false, "prefers-reduced-motion 切换等待收敛超时");
        assert.equal(
          rReduced.samples.some(f => f.exiting !== null || f.exitingIconCount > 0),
          false,
          "prefers-reduced-motion: reduce 下不得挂载标题或图标残影",
        );
        assert.equal(rReduced.samples.at(-1)?.active?.text, "正在修改文件");
      } finally {
        await cdp.send("Emulation.setEmulatedMedia", { features: [] }).catch(() => {});
        await cdp
          .eval(`(() => {
          document.documentElement.removeAttribute('data-page-hidden');
          document.documentElement.dataset.theme = 'light';
          document.documentElement.classList.remove('dark');
          window.__sceneLpk02?.syncThemeFromDom?.();
        })()`)
          .catch(() => {});
        await setViewport(1280, 860, false).catch(() => {});
      }
    });

    await t.test("9f. 手机端过程分组同行整行空白区域可点击展开/收起，PC 与桌面窄窗保持 fit-content（浅/深色 & 横竖屏）", async () => {
      await switchScene("lpk-transcript-02", "#lp0617-mobile-row-hit");

      const clickAt = async (x, y) => {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      };

      const measureRow = async () =>
        cdp.eval(`(() => {
          const host = document.querySelector('#lp0617-mobile-row-hit');
          host?.scrollIntoView({ block: 'center', inline: 'nearest' });
          const details = host?.querySelector('details.command-group');
          const summary = host?.querySelector('summary.command-group-summary');
          const title = host?.querySelector('.command-group-title[role="status"]');
          const chevron = host?.querySelector('.command-group-chevron');
          if (!details || !summary || !title || !chevron) return null;
          const gr = details.getBoundingClientRect();
          const sr = summary.getBoundingClientRect();
          const tr = title.getBoundingClientRect();
          const cr = chevron.getBoundingClientRect();
          const blankX = Math.round(gr.right - 12);
          const centerY = Math.round(sr.top + sr.height / 2);
          const textX = Math.round(tr.left + Math.min(24, tr.width / 2));
          const blankHit = document.elementFromPoint(blankX, centerY);
          return {
            open: details.open,
            groupW: Math.round(gr.width),
            groupRight: Math.round(gr.right),
            summaryW: Math.round(sr.width),
            summaryH: Math.round(sr.height),
            summaryRight: Math.round(sr.right),
            titleRight: Math.round(tr.right),
            chevronLeft: Math.round(cr.left),
            chevronRight: Math.round(cr.right),
            blankX,
            textX,
            centerY,
            blankHitsSummary: Boolean(blankHit && summary.contains(blankHit)),
          };
        })()`);

      try {
        // 1) 手机竖屏 390×844 深色主题：短标题整行铺满、箭头紧随文字、点击最右侧空白可展开与收起
        await setViewport(390, 844, true);
        await cdp.eval(`(() => {
          document.documentElement.dataset.theme = 'dark';
          document.documentElement.classList.add('dark');
          window.__sceneLpk02.setMobileHitState({ shellMode: 'mobile', longTitle: false });
        })()`);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit')?.getAttribute('data-mobile-nav') === 'true'`, {
          timeoutMs: 2000,
        });
        const mShort = await measureRow();
        assert.ok(mShort, "手机竖屏过程分组节点必须存在");
        assert.ok(Math.abs(mShort.summaryW - mShort.groupW) <= 1, `手机端 summary 应铺满整行：summaryW=${mShort.summaryW}, groupW=${mShort.groupW}`);
        assert.ok(mShort.chevronLeft - mShort.titleRight <= 10, `手机端短标题箭头应紧随文字右侧：gap=${mShort.chevronLeft - mShort.titleRight}`);
        assert.ok(mShort.chevronRight < mShort.summaryRight - 80, "短标题右侧应存在充足的整行空白热区");
        assert.equal(mShort.blankHitsSummary, true, "手机端点击同行最右侧空白应命中 command-group-summary");
        assert.equal(mShort.open, false);

        await clickAt(mShort.blankX, mShort.centerY);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit details.command-group')?.open === true`, { timeoutMs: 2000 });
        await clickAt(mShort.blankX, mShort.centerY);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit details.command-group')?.open === false`, { timeoutMs: 2000 });

        // 2) 手机竖屏超长标题：自动省略不溢出整行宽度
        await cdp.eval(`window.__sceneLpk02.setMobileHitState({ shellMode: 'mobile', longTitle: true })`);
        await waitForPageCondition(
          cdp,
          `document.querySelector('#lp0617-mobile-row-hit .command-group-title[role="status"]')?.textContent?.includes('ActivityGroupSummaryOverflowCheck')`,
          { timeoutMs: 2000 },
        );
        const mLong = await measureRow();
        assert.ok(mLong && mLong.chevronRight <= mLong.summaryRight + 1, `手机端超长标题箭头不得溢出：${JSON.stringify(mLong)}`);
        assert.ok(mLong.summaryW <= mLong.groupW + 1, `手机端超长标题 summary 不得撑破容器：${JSON.stringify(mLong)}`);

        // 3) Android 横屏 844×390（>760px 且 data-mobile-nav="true"）浅色主题：仍整行可点击
        await setViewport(844, 390, true);
        await cdp.eval(`(() => {
          document.documentElement.dataset.theme = 'light';
          document.documentElement.classList.remove('dark');
          window.__sceneLpk02.setMobileHitState({ shellMode: 'mobile', longTitle: false });
        })()`);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit .command-group-title[role="status"]')?.textContent === '运行了命令'`, {
          timeoutMs: 2000,
        });
        const mLandscape = await measureRow();
        assert.ok(Math.abs(mLandscape.summaryW - mLandscape.groupW) <= 1, `Android 横屏（>760px）仍应整行铺满：${JSON.stringify(mLandscape)}`);
        assert.ok(mLandscape.summaryH >= 32, `Android 横屏（>760px）应保证至少 32px 触控行高：${JSON.stringify(mLandscape)}`);
        assert.equal(mLandscape.blankHitsSummary, true, "Android 横屏点击同行最右侧空白应命中 summary");
        await clickAt(mLandscape.blankX, mLandscape.centerY);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit details.command-group')?.open === true`, { timeoutMs: 2000 });

        // 3b) 独立挂载移动视口 390×844（无壳层属性兜底）：同样整行可点击
        await setViewport(390, 844, true);
        await cdp.eval(`window.__sceneLpk02.setMobileHitState({ shellMode: 'none', longTitle: false })`);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit')?.getAttribute('data-mobile-nav') === null`, {
          timeoutMs: 2000,
        });
        const mStandalone = await measureRow();
        assert.ok(Math.abs(mStandalone.summaryW - mStandalone.groupW) <= 1, `独立移动视口应整行铺满：${JSON.stringify(mStandalone)}`);
        assert.equal(mStandalone.blankHitsSummary, true, "独立移动视口点击同行最右侧空白应命中 summary");

        // 4) PC 宽屏 1280×860 与 Windows 桌面窄窗 600×800（data-mobile-nav="false"）：严格保持 fit-content，右侧空白不触发
        for (const [label, width, height] of [
          ["PC宽屏", 1280, 860],
          ["桌面窄窗", 600, 800],
        ]) {
          await setViewport(width, height, false);
          await cdp.eval(`window.__sceneLpk02.setMobileHitState({ shellMode: 'desktop', longTitle: false })`);
          await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit')?.getAttribute('data-mobile-nav') === 'false'`, { timeoutMs: 2000 });
          const pcRow = await measureRow();
          assert.ok(pcRow.summaryW < pcRow.groupW - 80, `${label} summary 必须保持紧凑 fit-content：${JSON.stringify(pcRow)}`);
          assert.equal(pcRow.blankHitsSummary, false, `${label} 点击同行右侧空白不得命中 command-group-summary`);
          assert.equal(pcRow.open, false);

          await clickAt(pcRow.blankX, pcRow.centerY);
          await new Promise(r => setTimeout(r, 80));
          const openAfterBlank = await cdp.eval(`document.querySelector('#lp0617-mobile-row-hit details.command-group')?.open`);
          assert.equal(openAfterBlank, false, `${label} 点击同行右侧空白不得触发展开`);

          await clickAt(pcRow.textX, pcRow.centerY);
          await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit details.command-group')?.open === true`, { timeoutMs: 2000 });
          await clickAt(pcRow.textX, pcRow.centerY);
          await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit details.command-group')?.open === false`, { timeoutMs: 2000 });
        }
      } finally {
        await cdp
          .eval(`(() => {
          document.documentElement.dataset.theme = 'light';
          document.documentElement.classList.remove('dark');
          window.__sceneLpk02?.setMobileHitState?.({ shellMode: 'none', longTitle: false });
        })()`)
          .catch(() => {});
        await setViewport(1280, 860, false).catch(() => {});
      }
    });

    await t.test("9g. 过程分组摘要行悬停与按压不叠加高亮、降透或指针焦点框，避免点击闪烁（浅/深色、桌面/手机、运行/完成态）", async () => {
      await switchScene("lpk-transcript-02", "#lp0617-mobile-row-hit");

      const readSummaryVisual = async () =>
        cdp.eval(`(() => {
          const host = document.querySelector('#lp0617-mobile-row-hit');
          host?.scrollIntoView({ block: 'center', inline: 'nearest' });
          const details = host?.querySelector('details.command-group');
          const summary = host?.querySelector('summary.command-group-summary');
          const title = host?.querySelector('.command-group-title[role="status"]');
          const stateIcon = host?.querySelector('.command-group-state');
          const chevron = host?.querySelector('.command-group-chevron');
          if (!details || !summary || !title || !stateIcon || !chevron) return null;
          const cs = getComputedStyle(summary);
          const ts = getComputedStyle(title);
          const is = getComputedStyle(stateIcon);
          const chs = getComputedStyle(chevron);
          const tr = title.getBoundingClientRect();
          return {
            open: details.open,
            titleText: title.textContent?.trim() || '',
            opacity: cs.opacity,
            color: cs.color,
            backgroundColor: cs.backgroundColor,
            outlineStyle: cs.outlineStyle,
            outlineWidth: cs.outlineWidth,
            boxShadow: cs.boxShadow,
            filter: cs.filter,
            transform: cs.transform,
            cursor: cs.cursor,
            tapHighlight: cs.webkitTapHighlightColor,
            iconColor: is.color,
            chevronColor: chs.color,
            titleOpacity: ts.opacity,
            x: Math.round(tr.left + Math.min(24, tr.width / 2)),
            y: Math.round(tr.top + tr.height / 2),
          };
        })()`);

      const assertNoFlashDiff = (base, next, phaseLabel) => {
        assert.equal(next.opacity, base.opacity, `${phaseLabel} opacity 不得变化：base=${base.opacity}, next=${next.opacity}`);
        assert.equal(next.color, base.color, `${phaseLabel} color 不得高亮变化：base=${base.color}, next=${next.color}`);
        assert.equal(next.backgroundColor, base.backgroundColor, `${phaseLabel} backgroundColor 不得变化`);
        assert.equal(next.outlineStyle, "none", `${phaseLabel} 指针模式下不得显示焦点框：outlineStyle=${next.outlineStyle}`);
        assert.equal(next.boxShadow, base.boxShadow, `${phaseLabel} boxShadow 不得变化`);
        assert.equal(next.filter, base.filter, `${phaseLabel} filter 不得变化`);
        assert.equal(next.transform, base.transform, `${phaseLabel} transform 不得变化`);
        assert.equal(next.iconColor, base.iconColor, `${phaseLabel} 图标颜色不得高亮变化`);
        assert.equal(next.chevronColor, base.chevronColor, `${phaseLabel} 折叠箭头颜色不得高亮变化`);
        assert.equal(next.tapHighlight, "rgba(0, 0, 0, 0)", `${phaseLabel} 触控点击高亮色必须透明`);
      };

      const prevModality = await cdp.eval(`document.documentElement.dataset.inputModality || ''`);
      try {
        await cdp.eval(`document.documentElement.dataset.inputModality = 'pointer'`);
        const cases = [
          { label: "PC深色-运行中", width: 1280, height: 860, mobile: false, theme: "dark", shellMode: "desktop", running: true, title: "正在运行命令" },
          { label: "PC深色-已完成", width: 1280, height: 860, mobile: false, theme: "dark", shellMode: "desktop", running: false, title: "运行了命令" },
          { label: "PC浅色-运行中", width: 1280, height: 860, mobile: false, theme: "light", shellMode: "desktop", running: true, title: "正在运行命令" },
          { label: "手机深色-运行中", width: 390, height: 844, mobile: true, theme: "dark", shellMode: "mobile", running: true, title: "正在运行命令" },
        ];
        for (const c of cases) {
          await setViewport(c.width, c.height, c.mobile);
          await cdp.eval(`(() => {
            document.documentElement.dataset.theme = ${JSON.stringify(c.theme)};
            document.documentElement.classList.toggle('dark', ${c.theme === "dark"});
            window.__sceneLpk02.setMobileHitState({ shellMode: ${JSON.stringify(c.shellMode)}, longTitle: false, running: ${c.running} });
          })()`);
          await waitForPageCondition(
            cdp,
            `document.querySelector('#lp0617-mobile-row-hit .command-group-title[role="status"]')?.textContent?.trim() === ${JSON.stringify(c.title)}`,
            { timeoutMs: 2000 },
          );
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10, button: "none" });
          await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          const base = await readSummaryVisual();
          assert.ok(base, `${c.label} summary 必须存在`);
          assert.equal(base.cursor, "pointer", `${c.label} 必须保留手型光标`);
          assert.equal(base.opacity, "1", `${c.label} 静止 opacity 应为 1`);

          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: base.x, y: base.y, button: "none" });
          await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          const hovered = await readSummaryVisual();
          assertNoFlashDiff(base, hovered, `${c.label}-hover`);

          await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: base.x, y: base.y, button: "left", clickCount: 1 });
          await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          const pressed = await readSummaryVisual();
          assertNoFlashDiff(base, pressed, `${c.label}-active`);

          await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: base.x, y: base.y, button: "left", clickCount: 1 });
          await waitForPageCondition(cdp, `document.querySelector('#lp0617-mobile-row-hit details.command-group')?.open === ${!base.open}`, {
            timeoutMs: 2000,
          });
          await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
          const released = await readSummaryVisual();
          assertNoFlashDiff(base, released, `${c.label}-released`);
        }

        // 键盘模式仍保留 1px 内描边（elves-focus-ring）
        await setViewport(1280, 860, false);
        await cdp.eval(`(() => {
          document.documentElement.dataset.inputModality = 'keyboard';
          const summary = document.querySelector('#lp0617-mobile-row-hit summary.command-group-summary');
          summary?.focus();
        })()`);
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await cdp.eval(`(() => {
          const summary = document.querySelector('#lp0617-mobile-row-hit summary.command-group-summary');
          summary?.focus();
        })()`);
        const kbFocus = await cdp.eval(`(() => {
          const summary = document.querySelector('#lp0617-mobile-row-hit summary.command-group-summary');
          if (!summary) return null;
          const cs = getComputedStyle(summary);
          return { focused: document.activeElement === summary, focusVisible: summary.matches(':focus-visible'), outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineOffset: cs.outlineOffset };
        })()`);
        assert.equal(kbFocus?.focused, true, "键盘聚焦必须落到 summary");
        assert.equal(kbFocus?.focusVisible, true, "键盘 Tab 后聚焦 summary 应命中 :focus-visible");
        assert.equal(kbFocus?.outlineStyle, "solid", `键盘焦点应保留 solid 内描边：${JSON.stringify(kbFocus)}`);
        assert.equal(kbFocus?.outlineWidth, "1px", `键盘焦点描边宽度应为 1px：${JSON.stringify(kbFocus)}`);
        assert.equal(kbFocus?.outlineOffset, "-1px", `键盘焦点应为内描边 -1px：${JSON.stringify(kbFocus)}`);
      } finally {
        await cdp
          .eval(`(() => {
          if (${JSON.stringify(prevModality)}) document.documentElement.dataset.inputModality = ${JSON.stringify(prevModality)};
          else delete document.documentElement.dataset.inputModality;
          document.documentElement.dataset.theme = 'light';
          document.documentElement.classList.remove('dark');
          window.__sceneLpk02?.setMobileHitState?.({ shellMode: 'none', longTitle: false, running: false });
        })()`)
          .catch(() => {});
        await setViewport(1280, 860, false).catch(() => {});
      }
    });

    await t.test("9h. 第 3 层 command / MCP 执行行折叠箭头紧随文字右侧，与 genericTool / reasoning 对齐（桌面 & 手机、浅/深色）", async () => {
      await switchScene("lpk-transcript-02", "#lp0617-step-chevron-align");
      try {
        const cases = [
          { label: "PC-浅色", width: 1280, height: 860, mobile: false, theme: "light", hostWidth: 640 },
          { label: "PC-深色", width: 1280, height: 860, mobile: false, theme: "dark", hostWidth: 640 },
          { label: "手机-浅色", width: 390, height: 844, mobile: true, theme: "light", hostWidth: 340 },
          { label: "手机-深色", width: 390, height: 844, mobile: true, theme: "dark", hostWidth: 340 },
        ];
        for (const c of cases) {
          await setViewport(c.width, c.height, c.mobile);
          await cdp.eval(`(() => {
            document.documentElement.dataset.theme = ${JSON.stringify(c.theme)};
            document.documentElement.classList.toggle('dark', ${JSON.stringify(c.theme === "dark")});
            const host = document.querySelector('#lp0617-step-chevron-align');
            if (host) host.style.width = '${c.hostWidth}px';
            window.__sceneLpk02?.syncThemeFromDom?.();
          })()`);
          await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

          const rows = await cdp.eval(`(() => {
            const host = document.querySelector('#lp0617-step-chevron-align');
            const ids = ['align-generic', 'align-cmd-mcp', 'align-cmd-status', 'align-cmd-empty', 'align-cmd-long', 'align-reasoning'];
            return ids.map(id => {
              const details = host?.querySelector(\`details[data-step-id="\${id}"]\`);
              const summary = details?.querySelector(':scope > summary');
              const chevron = summary?.querySelector(':scope > .tool-chevron, :scope > .command-chevron');
              const desc = summary?.querySelector('.tool-description');
              const status = summary?.querySelector('.tool-status-label');
              if (!details || !summary || !chevron) return { id, missing: true };
              const dr = details.getBoundingClientRect();
              const sr = summary.getBoundingClientRect();
              const cr = chevron.getBoundingClientRect();
              const prev = chevron.previousElementSibling;
              const pr = prev ? prev.getBoundingClientRect() : null;
              return {
                id,
                open: details.open,
                detailsWidth: Math.round(dr.width),
                detailsRight: Math.round(dr.right),
                summaryWidth: Math.round(sr.width),
                summaryRight: Math.round(sr.right),
                chevronLeft: Math.round(cr.left),
                chevronRight: Math.round(cr.right),
                gapToPrev: pr ? cr.left - pr.right : null,
                descTruncated: desc ? desc.scrollWidth > desc.clientWidth + 1 : false,
                statusVisible: status ? status.getBoundingClientRect().width > 0 : null,
                statusRight: status ? Math.round(status.getBoundingClientRect().right) : null,
                overflowX: sr.right > dr.right + 1 || cr.right > dr.right + 1,
              };
            });
          })()`);

          for (const row of rows) {
            assert.equal(Boolean(row.missing), false, `${c.label} ${row.id} 必须渲染完整折叠行与箭头`);
            assert.equal(row.overflowX, false, `${c.label} ${row.id} 不得横向溢出父容器：${JSON.stringify(row)}`);
            assert.ok(
              row.gapToPrev !== null && Math.abs(row.gapToPrev - 6) <= 1.2,
              `${c.label} ${row.id} 折叠箭头须紧跟前一个可见元素右侧 6px：${JSON.stringify(row)}`,
            );
            if (row.id !== "align-cmd-long") {
              assert.ok(
                row.summaryRight < row.detailsRight - 20,
                `${c.label} ${row.id} 折叠摘要应保持 fit-content，不得把箭头推到最右侧：${JSON.stringify(row)}`,
              );
            } else {
              assert.equal(row.descTruncated, true, `${c.label} 超长 command 文本必须单行省略：${JSON.stringify(row)}`);
              assert.equal(row.statusVisible, true, `${c.label} 超长 command 状态标签必须保持可见：${JSON.stringify(row)}`);
              assert.ok(row.chevronLeft >= (row.statusRight ?? 0), `${c.label} 超长 command 箭头不得被文字或状态标签挤压重叠：${JSON.stringify(row)}`);
            }
          }
        }

        // 点击展开/收起交互核验
        await cdp.eval(`document.querySelector('#lp0617-step-chevron-align details[data-step-id="align-cmd-mcp"] > summary').click()`);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-step-chevron-align details[data-step-id="align-cmd-mcp"]')?.open === true`, {
          timeoutMs: 2000,
        });
        await cdp.eval(`document.querySelector('#lp0617-step-chevron-align details[data-step-id="align-cmd-mcp"] > summary').click()`);
        await waitForPageCondition(cdp, `document.querySelector('#lp0617-step-chevron-align details[data-step-id="align-cmd-mcp"]')?.open === false`, {
          timeoutMs: 2000,
        });
      } finally {
        await cdp
          .eval(`(() => {
            document.documentElement.dataset.theme = 'light';
            document.documentElement.classList.remove('dark');
            const host = document.querySelector('#lp0617-step-chevron-align');
            if (host) host.style.width = '640px';
            window.__sceneLpk02?.syncThemeFromDom?.();
          })()`)
          .catch(() => {});
        await setViewport(1280, 860, false).catch(() => {});
      }
    });

    // 全局零未捕获运行时异常校验
    const runtimeErrors = await cdp.eval(`window.__convDom.getRuntimeErrors()`);
    assert.deepEqual(runtimeErrors, [], "全流程真实浏览器渲染与交互必须零未捕获异常");
    assert.deepEqual(cdp.exceptions, [], `页面运行期不得出现未捕获异常: ${cdp.exceptions.join("; ")}`);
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

describe("LPK-root-pane-02: 逻辑对齐行为测试", () => {
  let server = null;
  let browser = null;
  let cdp = null;

  const setViewport = async (width, height, mobile = false) => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
  };

  const openSubScene = async subScene => {
    await cdp.eval(`window.__convDom.setScene("lpk-root-pane-02")`);
    await waitForPageCondition(cdp, `Boolean(window.__lpkRootPane02)`, { timeoutMs: 6000 });
    await cdp.eval(`window.__lpkRootPane02.setSubScene(${JSON.stringify(subScene)})`);
    await waitForPageCondition(cdp, `document.getElementById("lpk-root-pane-02-host")?.dataset.subScene === ${JSON.stringify(subScene)}`, { timeoutMs: 4000 });
  };

  before(async () => {
    const executable = await findHeadlessBrowserExecutable();
    if (!executable) {
      throw new Error("本机未检测到 Chromium/Edge，无法运行 LPK-root-pane-02 真实浏览器验证");
    }
    const routes = await buildConversationFixtureRoutes();
    server = await startFixtureServer(routes);
    browser = await launchHeadlessBrowserProcess({
      executablePath: executable,
      prefix: "elves-lpk-root-pane-02-",
      windowSize: "1280,860",
    });
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await setViewport(1280, 860, false);
    await cdp.send("Page.navigate", { url: `${server.baseUrl}/__conversation-pane-dom-fixture.html` });
    await waitForPageCondition(cdp, `Boolean(window.__convDom)`, { timeoutMs: 10000 });
  });

  after(async () => {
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
    if (server) {
      try {
        await server.close();
      } catch {}
    }
  });

  // 源自旧用例：scripts/user-message-nav.test.mjs:719
  // "user-message-nav: 显示门槛（0/1/3/4 条、桌面主会话、<48px vs >=48px）与空闲异步调度零首屏阻塞"
  test("LP-0083: UserMessageNavRail 空闲异步调度零首屏阻塞与显示门槛（0/1/3/4 条、47px vs 48px、桌面主会话）", async () => {
    await setViewport(1280, 860, false);
    await openSubScene("lp0083");

    // 拦截 requestIdleCallback / cancelIdleCallback 构造显式空闲队列，还原旧用例同步挂载断言
    const mountCheck = await cdp.eval(`(() => {
      const origRIC = window.requestIdleCallback;
      const origCIC = window.cancelIdleCallback;
      const idleQueue = [];
      let nextToken = 1;
      window.__lp0083OrigRIC = origRIC;
      window.__lp0083OrigCIC = origCIC;
      window.__lp0083IdleQueue = idleQueue;
      window.requestIdleCallback = (cb, opts) => {
        const id = nextToken++;
        idleQueue.push({ id, cb, opts, cancelled: false });
        return id;
      };
      window.cancelIdleCallback = id => {
        const entry = idleQueue.find(item => item.id === id);
        if (entry) entry.cancelled = true;
      };
      window.__lp0083FlushIdle = () => {
        let ran = 0;
        while (idleQueue.length) {
          const item = idleQueue.shift();
          if (!item.cancelled) {
            ran += 1;
            item.cb({ didTimeout: false, timeRemaining: () => 50 });
          }
        }
        return ran;
      };
      window.__lpkRootPane02.lp0083.setNavCount(4);
      window.__lpkRootPane02.lp0083.setNavGutter(80);
      window.__lpkRootPane02.lp0083.setNavDesktopMain(true);
      window.__lpkRootPane02.lp0083.setNavMounted(true);
      return true;
    })()`);
    assert.equal(mountCheck, true);
    await new Promise(r => setTimeout(r, 30));

    try {
      // 1) 首屏零阻塞：空闲队列未 flush 前，必须已入队 >=1 且同步阶段不渲染刻度
      const beforeIdle = await cdp.eval(`(() => ({
        queueLen: window.__lp0083IdleQueue.length,
        hasRail: Boolean(document.querySelector('#lp0083-host [data-role="user-message-nav-rail"]')),
        tickCount: document.querySelectorAll('#lp0083-host [data-role="user-msg-nav-tick"]').length,
        hasScheduleHelper: typeof window.__lpkRootPane02.mods.NavRailMod.scheduleNavIdleTask === "function",
      }))()`);
      assert.equal(beforeIdle.hasScheduleHelper, true, "UserMessageNavRail 必须导出 scheduleNavIdleTask 空闲调度原语");
      assert.ok(beforeIdle.queueLen >= 1, `挂载同步阶段必须通过 requestIdleCallback 入队空闲调度，实得 queueLen=${beforeIdle.queueLen}`);
      assert.equal(beforeIdle.hasRail, false, "首屏空闲回调执行前不得同步渲染导览刻度栏");
      assert.equal(beforeIdle.tickCount, 0, "首屏空闲回调执行前不得同步渲染刻度节点");

      // 2) flush 空闲队列后 4 条 + 80px 显示
      await cdp.eval(`window.__lp0083FlushIdle()`);
      await waitForPageCondition(cdp, `document.querySelectorAll('#lp0083-host [data-role="user-msg-nav-tick"]').length === 4`, { timeoutMs: 2000 });

      // 3) 0 / 1 / 3 条均隐藏
      for (const count of [0, 1, 3]) {
        await cdp.eval(`window.__lpkRootPane02.lp0083.setNavCount(${count})`);
        await waitForPageCondition(cdp, `!document.querySelector('#lp0083-host [data-role="user-message-nav-rail"]')`, { timeoutMs: 2000 });
      }

      // 4) 4 条且左留白 47px（< 48px）隐藏；刚好 48px（>= 48px）显示
      await cdp.eval(`window.__lpkRootPane02.lp0083.setNavCount(4); window.__lpkRootPane02.lp0083.setNavGutter(47)`);
      await new Promise(r => setTimeout(r, 30));
      assert.equal(await cdp.eval(`Boolean(document.querySelector('#lp0083-host [data-role="user-message-nav-rail"]'))`), false, "47px 左留白应隐藏");

      await cdp.eval(`window.__lpkRootPane02.lp0083.setNavGutter(48)`);
      await waitForPageCondition(cdp, `document.querySelectorAll('#lp0083-host [data-role="user-msg-nav-tick"]').length === 4`, { timeoutMs: 2000 });
      assert.equal(await cdp.eval(`document.querySelector('#lp0083-host [data-role="user-message-nav-rail"]')?.getAttribute('data-entry-count')`), "4");

      // 5) 非桌面主会话立即隐藏
      await cdp.eval(`window.__lpkRootPane02.lp0083.setNavDesktopMain(false)`);
      await waitForPageCondition(cdp, `!document.querySelector('#lp0083-host [data-role="user-message-nav-rail"]')`, { timeoutMs: 2000 });

      // 6) scheduleNavIdleTask 取消语义：取消后 readTurnIndex 回调绝不执行
      const readIndexCancelCheck = await cdp.eval(`(() => {
        let readIndexCalls = 0;
        const cancel = window.__lpkRootPane02.mods.NavRailMod.scheduleNavIdleTask(() => {
          readIndexCalls += 1;
        });
        const queuedBeforeCancel = window.__lp0083IdleQueue.length;
        cancel();
        window.__lp0083FlushIdle();
        return { queuedBeforeCancel, readIndexCalls };
      })()`);
      assert.ok(readIndexCancelCheck.queuedBeforeCancel >= 1, "scheduleNavIdleTask 须将 readTurnIndex 放入空闲队列");
      assert.equal(readIndexCancelCheck.readIndexCalls, 0, "取消空闲任务后 readTurnIndex 不得执行");

      // 7) 核对 WorkspaceRootApp 使用 scheduleNavIdleTask 调度 readTurnIndex
      const rootAppSrc = readFileSync(path.join(WORKSPACE_ROOT, "src", "workspace", "WorkspaceRootApp.tsx"), "utf8");
      assert.match(rootAppSrc, /scheduleNavIdleTask\(/, "WorkspaceRootApp 必须经 scheduleNavIdleTask 空闲调度 /api/read/turnIndex");
    } finally {
      await cdp.eval(`(() => {
        window.__lpkRootPane02.lp0083.setNavMounted(false);
        if (window.__lp0083OrigRIC) window.requestIdleCallback = window.__lp0083OrigRIC;
        if (window.__lp0083OrigCIC) window.cancelIdleCallback = window.__lp0083OrigCIC;
      })()`);
    }
  });

  // 源自旧用例：scripts/conversation-pane-parity-streaming.test.mjs:21,134
  // [P0-1][R1-BUG1] & [P0-2][R2-BUG01]（主/侧 × PC/手机）
  test("LP-0090: Claude sessionPlan 在后续轮次与 /api/read/thread 同步后保持可见不回滚 + 缺 threadId 事件零崩溃（主/侧 × PC/手机）", async () => {
    await openSubScene("lp0090");
    const matrix = [
      { label: "PC主面板", paneKind: "main", width: 1280, height: 860, isMobile: false, claudeTid: "claude-parity-pc-main", codexTid: "codex-parity-pc-main" },
      {
        label: "PC侧边面板",
        paneKind: "side",
        width: 1280,
        height: 860,
        isMobile: false,
        claudeTid: "claude-parity-pc-side",
        codexTid: "codex-parity-pc-side",
      },
      {
        label: "手机主面板",
        paneKind: "main",
        width: 390,
        height: 844,
        isMobile: true,
        claudeTid: "claude-parity-mob-main",
        codexTid: "codex-parity-mob-main",
      },
      {
        label: "手机关联整页",
        paneKind: "subagent",
        width: 390,
        height: 844,
        isMobile: true,
        claudeTid: "claude-subagent-mob-side",
        codexTid: "codex-parity-mob-side",
      },
    ];

    for (const target of matrix) {
      await setViewport(target.width, target.height, target.isMobile);

      // [P0-1][R1-BUG1]: Claude 会话级计划不回滚
      const p01Result = await cdp.eval(`(async () => {
        const { setParityCfg, workspaceStores, createConversationController, createWorkspaceEventsBridge } = window.__lpkRootPane02.lp0090;
        const tid = ${JSON.stringify(target.claudeTid)};
        workspaceStores.threadLive.getState().removeThread(tid);
        const serverTurns = [
          { id: "cl-turn-1", status: "completed", items: [{ id: "cl-a1", type: "agentMessage", status: "completed", text: "Claude 初始回复" }] },
        ];
        let readThreadCalls = 0;
        const controller = createConversationController({
          paneKind: ${JSON.stringify(target.paneKind)},
          paneId: "lp0090-" + tid,
          initialThreadId: tid,
          transport: {
            requestJson: async (reqPath, body) => {
              if (reqPath === "/api/read/thread") {
                readThreadCalls += 1;
                return {
                  thread: { id: tid, backend: "claude", status: { type: "idle" } },
                  turns: JSON.parse(JSON.stringify(serverTurns)),
                };
              }
              return {};
            },
            isReadOnly: () => ${JSON.stringify(target.paneKind === "subagent")},
          },
        });
        const bridge = createWorkspaceEventsBridge({
          sessionStore: workspaceStores.session,
          sidebarStore: workspaceStores.sidebar,
          threadLiveStore: workspaceStores.threadLive,
          receiptStore: workspaceStores.receipt,
          streamPacerStore: workspaceStores.streamPacer,
          getSelectedThreadId: () => tid,
        });
        await controller.reloadThread(tid);
        setParityCfg({ paneKind: ${JSON.stringify(target.paneKind)}, backend: "claude", threadId: tid, isMobile: ${JSON.stringify(target.isMobile)} });

        // 1) 首轮推送 turn/plan/updated 写入会话级 sessionPlan
        bridge.receive({
          method: "turn/plan/updated",
          params: { threadId: tid, turnId: "cl-turn-1", plan: [{ step: "步骤P0：单源计划不回滚", status: "inProgress" }] },
        });
        // 2) 启动二轮 cl-turn-2（无 plan）+ 触发 reloadThread 单源同步（服务端不返回 sessionPlan）
        serverTurns.push({ id: "cl-turn-2", status: "inProgress", items: [{ id: "cl-a2", type: "agentMessage", status: "inProgress", text: "" }] });
        bridge.receive({
          method: "turn/started",
          params: { threadId: tid, turn: { id: "cl-turn-2", status: "inProgress", items: [] } },
        });
        bridge.receive({ method: "thread/status/changed", params: { threadId: tid, status: { type: "idle" } } });
        await controller.reloadThread(tid);

        // 3) 推送二轮流式正文与完成事件
        bridge.receive({
          method: "item/started",
          params: { threadId: tid, turnId: "cl-turn-2", item: { id: "cl-a2", type: "agentMessage", status: "inProgress", text: "" } },
        });
        bridge.receive({
          method: "item/agentMessage/delta",
          params: { threadId: tid, turnId: "cl-turn-2", itemId: "cl-a2", delta: "二轮跟进回复" },
        });
        bridge.receive({
          method: "item/completed",
          params: { threadId: tid, turnId: "cl-turn-2", item: { id: "cl-a2", type: "agentMessage", status: "completed", text: "二轮跟进回复" } },
        });
        bridge.receive({ method: "turn/completed", params: { threadId: tid, turn: { id: "cl-turn-2", status: "completed" } } });
        controller.dispose();
        return { readThreadCalls, sessionPlan: workspaceStores.threadLive.getState().byThreadId[tid]?.sessionPlan ?? null };
      })()`);
      assert.ok(p01Result.readThreadCalls >= 2, `[${target.label}] 须触发 /api/read/thread 重读`);
      assert.ok(Array.isArray(p01Result.sessionPlan) && p01Result.sessionPlan.length === 1, `[${target.label}] sessionPlan 不得被回滚清空`);
      await waitForPageCondition(
        cdp,
        `(() => {
          const text = document.querySelector('#lp0090-host')?.textContent || '';
          const planText = document.querySelector('#lp0090-host .turn-plan')?.textContent || '';
          return text.includes('二轮跟进回复') && planText.includes('步骤P0：单源计划不回滚');
        })()`,
        { timeoutMs: 3000 },
      );

      // [P0-2][R2-BUG01]: 缺 threadId 的 turn/started（含仅 conversationId 与双缺孤儿）零崩溃且后续流正常
      const p02Result = await cdp.eval(`(() => {
        const { setParityCfg, workspaceStores, createWorkspaceEventsBridge } = window.__lpkRootPane02.lp0090;
        const tid = ${JSON.stringify(target.codexTid)};
        workspaceStores.threadLive.getState().removeThread(tid);
        workspaceStores.threadLive.getState().ingestTurnsPatch(tid, {
          mode: "replace",
          turns: [{ id: "base-t1", status: "completed", items: [{ id: "base-a1", type: "agentMessage", status: "completed", text: "保留基底消息" }] }],
        });
        const bridge = createWorkspaceEventsBridge({
          sessionStore: workspaceStores.session,
          sidebarStore: workspaceStores.sidebar,
          threadLiveStore: workspaceStores.threadLive,
          receiptStore: workspaceStores.receipt,
          streamPacerStore: workspaceStores.streamPacer,
          getSelectedThreadId: () => tid,
        });
        setParityCfg({ paneKind: ${JSON.stringify(target.paneKind)}, backend: "codex", threadId: tid, isMobile: ${JSON.stringify(target.isMobile)} });
        let threw = null;
        try {
          bridge.receive({
            method: "turn/started",
            params: {
              conversationId: tid,
              turn: { id: "p02-conv-turn", status: "inProgress", items: [{ id: "p02-conv-a1", type: "agentMessage", status: "completed", text: "无threadId有conversationId正文" }] },
            },
          });
          bridge.receive({
            method: "turn/started",
            params: { turn: { id: "orphan-no-tid", status: "inProgress", items: [] } },
          });
          bridge.receive({
            method: "turn/started",
            params: { threadId: tid, turn: { id: "p02-turn", status: "inProgress", items: [] } },
          });
          bridge.receive({
            method: "item/started",
            params: { threadId: tid, turnId: "p02-turn", item: { id: "p02-a1", type: "agentMessage", status: "inProgress", text: "" } },
          });
          bridge.receive({
            method: "item/agentMessage/delta",
            params: { threadId: tid, turnId: "p02-turn", itemId: "p02-a1", delta: "崩溃免疫流式正文" },
          });
        } catch (err) {
          threw = String(err);
        }
        return { threw };
      })()`);
      assert.equal(p02Result.threw, null, `[${target.label}] 缺失 threadId 的 turn/started 绝不得抛异常`);
      await waitForPageCondition(
        cdp,
        `(() => {
          const text = document.querySelector('#lp0090-host')?.textContent || '';
          return text.includes('无threadId有conversationId正文') && text.includes('崩溃免疫流式正文');
        })()`,
        { timeoutMs: 3000 },
      );
    }
    const rootSrc = readFileSync(path.join(WORKSPACE_ROOT, "src", "workspace", "WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /renderSideSession:\s*ctx\s*=>\s*\(\s*<SideSessionView/, "WorkspaceRootApp 必须接入真实 SideSessionView");
  });

  // 源自旧用例：scripts/quote-references.test.mjs:2441 + LP-0191 tailFixNote
  test("LP-0191: 手机全屏文件/变更页留页连续收集 dock 透传 + 子智能体不重复挂载 + onOpenExternalHtml 空 URL 回落浏览器打开", async () => {
    await setViewport(390, 844, true);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    try {
      await openSubScene("lp0191");

      // 1) 在手机全屏文件详情页设置已有收集引用计数，验证 .quote-mobile-dock 展示「已引用 N 处」与「返回会话」
      await cdp.eval(`(() => {
        const { readerStore, resetLogs, setMobileQuoteCount } = window.__lpkRootPane02.lp0191;
        resetLogs();
        const store = readerStore.getState();
        store.setActiveSessionScope("thread:t-mob");
        store.openTab({ kind: "file", path: "src/demo.ts", title: "demo.ts" }, "thread:t-mob");
        store.setPanelOpen(true, "thread:t-mob");
        setMobileQuoteCount(2);
      })()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="quote-mobile-dock"]'))`, { timeoutMs: 2000 });
      const dockCheck = await cdp.eval(`(() => {
        const dock = document.querySelector('[data-role="quote-mobile-dock"]');
        const returnBtn = dock?.querySelector('button');
        const text = dock?.textContent || '';
        returnBtn?.click();
        return { text, logs: window.__lpkRootPane02.lp0191.getLogs() };
      })()`);
      assert.match(dockCheck.text, /已引用\s*2\s*处/, `手机全屏文件页 .quote-mobile-dock 须展示已引用计数，实测：${dockCheck.text}`);
      assert.match(dockCheck.text, /返回会话/, "手机全屏文件页 .quote-mobile-dock 须提供「返回会话」按钮");
      assert.equal(dockCheck.logs.returns, 1, "点击「返回会话」必须触发 onReturnToConversation 回调");

      // 2) 切到手机全屏子智能体详情页：由内部 ConversationPane 承载单一 .quote-mobile-dock，外层 MobileReaderOverlay 不重复挂载第二个 dock
      await cdp.eval(`(() => {
        const { readerStore } = window.__lpkRootPane02.lp0191;
        const store = readerStore.getState();
        store.openTab({ kind: "subagent", threadId: "sub-1", title: "子智能体" }, "thread:t-mob");
        store.setPanelOpen(true, "thread:t-mob");
      })()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0191-subagent-inner'))`, { timeoutMs: 2000 });
      const subagentDockCount = await cdp.eval(`document.querySelectorAll('[data-role="quote-mobile-dock"]').length`);
      assert.equal(subagentDockCount, 1, `手机全屏子智能体页只允许挂载 1 个 quote-mobile-dock，实测：${subagentDockCount}`);

      // 3) 真实挂载 WorkspaceRootApp：验证向 WorkspaceReader 透传手机留页连续收集 props，且 onOpenExternalHtml 空 previewUrl 真实回落 /api/workspace/open-browser
      await openSubScene("lp0191-root");
      try {
        await waitForPageCondition(cdp, `window.__lpkRootPane02?.lp0191?.useReaderStore?.getState?.()?.activeScopeKey === "thread:thread-lp0191-root"`, {
          timeoutMs: 4000,
        });
        // 3a) 通过真实全局 composerDraftStore + readerStore 验证 WorkspaceRootApp 透传 collectedQuoteCount 与 onReturnToConversation
        await cdp.eval(`(() => {
          const { useReaderStore, useComposerDraftStore, createEmptyComposerDraft, resetRootRequests } = window.__lpkRootPane02.lp0191;
          resetRootRequests();
          useComposerDraftStore.getState().setDraft({
            ...createEmptyComposerDraft(),
            quotes: [
              { id: "q-root-1", kind: "file", text: "片段1", sourcePath: "src/demo.ts" },
              { id: "q-root-2", kind: "file", text: "片段2", sourcePath: "src/demo.ts" },
            ],
          });
          const rs = useReaderStore.getState();
          const scopeKey = rs.activeScopeKey || "thread:thread-lp0191-root";
          rs.setActiveSessionScope(scopeKey);
          rs.openTab({ kind: "file", path: "src/demo.ts", title: "demo.ts" }, scopeKey);
          rs.setPanelOpen(true, scopeKey);
        })()`);
        await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="quote-mobile-dock"]'))`, { timeoutMs: 3000 });
        const rootDockRes = await cdp.eval(`(() => {
          const dock = document.querySelector('[data-role="quote-mobile-dock"]');
          const text = dock?.textContent || '';
          dock?.querySelector('button')?.click();
          return { text };
        })()`);
        assert.match(rootDockRes.text, /已引用\s*2\s*处/, `真实 WorkspaceRootApp 须向 WorkspaceReader 透传 mainCollectedQuoteCount，实测：${rootDockRes.text}`);
        await waitForPageCondition(
          cdp,
          `(() => {
            const rs = window.__lpkRootPane02.lp0191.useReaderStore.getState();
            const scopeKey = rs.activeScopeKey || "thread:thread-lp0191-root";
            return rs.sessions[scopeKey]?.open === false;
          })()`,
          { timeoutMs: 3000 },
        );

        // 3b) 打开空 previewUrl 的 html-preview 标签，真实点击降级卡片「浏览器打开」，验证回落 localFileMenu.openBrowser -> /api/workspace/open-browser
        await cdp.eval(`(() => {
          const { useReaderStore, resetRootRequests } = window.__lpkRootPane02.lp0191;
          resetRootRequests();
          window.__lp0191WindowOpenCalls = [];
          window.__lp0191OrigOpen = window.open;
          window.open = (...args) => {
            window.__lp0191WindowOpenCalls.push(args);
            return null;
          };
          const rs = useReaderStore.getState();
          const scopeKey = rs.activeScopeKey || "thread:thread-lp0191-root";
          const opened = rs.openTab(
            { kind: "file", path: "docs/preview.html", title: "preview.html", viewMode: "preview", defaultViewMode: "preview" },
            scopeKey,
          );
          if (opened?.tab?.id) {
            rs.updateTab(opened.tab.id, { loadState: "ready", htmlPreviewData: { previewUrl: "", html: "" } }, scopeKey);
          }
          rs.setPanelOpen(true, scopeKey);
        })()`);
        await waitForPageCondition(cdp, `Boolean(document.querySelector('button[aria-label="在系统默认浏览器中打开当前 HTML 文件"]'))`, { timeoutMs: 3000 });
        await cdp.eval(`document.querySelector('button[aria-label="在系统默认浏览器中打开当前 HTML 文件"]')?.click()`);
        await waitForPageCondition(cdp, `window.__lpkRootPane02.lp0191.getRootRequests().some(r => r.path === "/api/workspace/open-browser")`, {
          timeoutMs: 3000,
        });
        const openBrowserCheck = await cdp.eval(`(() => ({
          openBrowserReqs: window.__lpkRootPane02.lp0191.getRootRequests().filter(r => r.path === "/api/workspace/open-browser"),
          windowOpenCalls: window.__lp0191WindowOpenCalls || [],
        }))()`);
        assert.equal(openBrowserCheck.openBrowserReqs.length, 1, "onOpenExternalHtml 在 previewUrl 为空时必须回落调用 /api/workspace/open-browser");
        assert.equal(openBrowserCheck.openBrowserReqs[0].body?.threadId, "thread-lp0191-root");
        assert.match(String(openBrowserCheck.openBrowserReqs[0].body?.path || ""), /docs\/preview\.html$/);
        assert.equal(openBrowserCheck.windowOpenCalls.length, 0, "previewUrl 为空回落本地浏览器打开时不得误调 window.open");
      } finally {
        await cdp.eval(`(() => {
          if (typeof window.__lp0191OrigOpen === "function") {
            window.open = window.__lp0191OrigOpen;
            delete window.__lp0191OrigOpen;
          }
          delete window.__lp0191WindowOpenCalls;
          const { useReaderStore, useComposerDraftStore } = window.__lpkRootPane02.lp0191;
          useComposerDraftStore.getState().resetDraft();
          useReaderStore.getState().resetAllSessions();
        })()`);
        await openSubScene("lp0191");
      }
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    }
  });

  // 源自旧用例：scripts/windowed-transcript.test.mjs:1981
  // "生产集成：.is-settled-turn 精准标注 + 流式/行内编辑 Pin 防卸载 + 离屏绝不误触发 abortIdleMessageEdit"
  test("LP-0294: .is-settled-turn 精准标注 + 流式/行内编辑 Pin 防卸载 + 离屏绝不误触发中断", async () => {
    await setViewport(1280, 860, false);
    await openSubScene("lp0294");
    await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0294-host [role="log"]'))`, { timeoutMs: 3000 });

    // 先滚轮上滑退出自动贴底，再定位到 t-22..t-25 区域（t-0 编辑中与 t-1 流式远在视口上方）
    await cdp.eval(`(() => {
      const log = document.querySelector('#lp0294-host [role="log"]');
      log.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
      log.scrollTop = Math.round((log.scrollHeight - log.clientHeight) * 0.78);
      log.dispatchEvent(new Event('scroll'));
    })()`);
    await waitForPageCondition(
      cdp,
      `Boolean(document.querySelector('#lp0294-host .message-turn-item[data-row-id="a-t-22"]')) && Boolean(document.querySelector('#lp0294-host .message-turn-item[data-row-id="a-t-25"]'))`,
      { timeoutMs: 2000 },
    );

    const snap = await cdp.eval(`(() => {
      const findRow = id => document.querySelector(\`#lp0294-host .message-turn-item[data-row-id="\${id}"]\`);
      const editRow = findRow('u-t-0');
      const streamRow = findRow('a-t-1');
      const settledRow = findRow('a-t-22');
      const approvalRow = findRow('a-t-25');
      return {
        hasEditRow: Boolean(editRow),
        hasStreamRow: Boolean(streamRow),
        editSettled: editRow?.classList.contains('is-settled-turn') ?? null,
        streamSettled: streamRow?.classList.contains('is-settled-turn') ?? null,
        hasSettledRow: Boolean(settledRow),
        settledFlag: settledRow?.classList.contains('is-settled-turn') ?? null,
        hasApprovalRow: Boolean(approvalRow),
        approvalSettled: approvalRow?.classList.contains('is-settled-turn') ?? null,
      };
    })()`);
    assert.equal(snap.hasEditRow, true, "行内编辑中的轮次 t-0 必须被 Pin 保留在 DOM 中");
    assert.equal(snap.hasStreamRow, true, "流式活跃轮次 t-1 必须被 Pin 保留在 DOM 中");
    assert.equal(snap.editSettled, false, "编辑中轮次绝不得获 .is-settled-turn");
    assert.equal(snap.streamSettled, false, "流式活跃轮次绝不得获 .is-settled-turn");
    assert.equal(snap.hasSettledRow, true, "视口内历史终态轮次 t-22 应在 DOM 中");
    assert.equal(snap.settledFlag, true, "历史终态无审批轮次必须获 .is-settled-turn");
    assert.equal(snap.hasApprovalRow, true, "含活跃审批轮次 t-25 应在 DOM 中");
    assert.equal(snap.approvalSettled, false, "含活跃审批轮次绝不得获 .is-settled-turn");
  });

  // 源自旧代码：assets/harness/features/conversation/history-view.js:1013-1033
  test("LP-0564: 正在编辑的历史消息从完整记录移除时以精准文案退出并保留草稿，离屏或提交在途绝不误退", async () => {
    await openSubScene("lp0294");
    const result = await cdp.eval(`(() => {
      const fn = window.__lpkRootPane02.mods.WorkspaceRootMod.shouldAbortMissingInlineEdit;
      if (typeof fn !== "function") return { missingFn: true };
      const fullTurnsWithT0 = [{ id: "t-0", items: [{ id: "u-t-0", type: "userMessage" }] }, { id: "t-1", items: [{ id: "u-t-1", type: "userMessage" }] }];
      const fullTurnsWithoutT0 = [{ id: "t-1", items: [{ id: "u-t-1", type: "userMessage" }] }];
      return {
        missingFn: false,
        // 1) 虚拟列表离屏卸载但仍存在于 fullTurns -> 绝不误中断
        offscreenStillInTurns: fn({
          editingMessageId: "u-t-0",
          editingTurnId: "t-0",
          editingThreadId: "th-1",
          selectedThreadId: "th-1",
          editBusy: false,
          hasInFlightEditPending: false,
          historyInitialized: true,
          fullTurns: fullTurnsWithT0,
          transcriptItems: [],
        }),
        // 2) 本地提交在途（editBusy 或 pending editMessage）-> 绝不误中断
        inFlightPending: fn({
          editingMessageId: "u-t-0",
          editingTurnId: "t-0",
          editingThreadId: "th-1",
          selectedThreadId: "th-1",
          editBusy: false,
          hasInFlightEditPending: true,
          historyInitialized: true,
          fullTurns: fullTurnsWithoutT0,
          transcriptItems: [{ id: "u-t-1" }],
        }),
        // 3) 历史未初始化完成 -> 不误中断
        notInitialized: fn({
          editingMessageId: "u-t-0",
          editingTurnId: "t-0",
          editingThreadId: "th-1",
          selectedThreadId: "th-1",
          editBusy: false,
          hasInFlightEditPending: false,
          historyInitialized: false,
          fullTurns: [],
          transcriptItems: [],
        }),
        // 4) 目标消息真正从完整记录移除（仍有其他消息）-> 触发自动退出
        removedWithOthers: fn({
          editingMessageId: "u-t-0",
          editingTurnId: "t-0",
          editingThreadId: "th-1",
          selectedThreadId: "th-1",
          editBusy: false,
          hasInFlightEditPending: false,
          historyInitialized: true,
          fullTurns: fullTurnsWithoutT0,
          transcriptItems: [{ id: "u-t-1" }],
        }),
        // 5) 唯一消息被删除导致完整记录变空 -> 同样触发自动退出
        removedBecameEmpty: fn({
          editingMessageId: "u-t-0",
          editingTurnId: "t-0",
          editingThreadId: "th-1",
          selectedThreadId: "th-1",
          editBusy: false,
          hasInFlightEditPending: false,
          historyInitialized: true,
          fullTurns: [],
          transcriptItems: [],
        }),
      };
    })()`);
    assert.equal(result.missingFn, false, "WorkspaceRootApp 必须导出 shouldAbortMissingInlineEdit 判定函数");
    assert.equal(result.offscreenStillInTurns, false, "被编辑消息仍在完整 turns 中（仅虚拟离屏）绝不得触发中断");
    assert.equal(result.inFlightPending, false, "本地编辑提交在途绝不得触发中断");
    assert.equal(result.notInitialized, false, "历史未初始化前不得误触发中断");
    assert.equal(result.removedWithOthers, true, "目标消息从完整 turns 移除后须触发自动退出");
    assert.equal(result.removedBecameEmpty, true, "唯一轮次被删除后（fullTurns=[]）仍须触发自动退出");

    // 6) 真实驱动 conversationController.reloadThread -> commitLiveTailHistory，验证自动退出原因文案与在途/仍存在守卫
    const ctrlCheck = await cdp.eval(`(async () => {
      const { createConversationController, createThreadLiveStore, createReceiptStore, createSidebarStore } = window.__lpkRootPane02.lp0564;
      const tid = "th-lp0564";
      const liveStore = createThreadLiveStore();
      const receiptStore = createReceiptStore();
      const sidebarStore = createSidebarStore();
      let serverTurns = [
        { id: "t-0", status: "completed", items: [{ id: "u-t-0", type: "userMessage", text: "待编辑原消息" }] },
        { id: "t-1", status: "completed", items: [{ id: "u-t-1", type: "userMessage", text: "后续消息" }] },
      ];
      let activeEdit = { threadId: tid, turnId: "t-0", messageId: "u-t-0", submitting: false };
      const abortCalls = [];
      const controller = createConversationController({
        paneKind: "main",
        paneId: "pane-lp0564",
        initialThreadId: tid,
        threadLiveStore: liveStore,
        receiptStore,
        sidebarStore,
        getActiveMessageEdit: () => activeEdit,
        onAbortIdleMessageEdit: (threadId, opts) => {
          abortCalls.push({ threadId, reason: opts?.reason ?? "" });
        },
        transport: {
          requestJson: async reqPath => {
            if (reqPath === "/api/read/thread") {
              return {
                thread: { id: tid, backend: "codex", status: { type: "idle" } },
                turns: JSON.parse(JSON.stringify(serverTurns)),
              };
            }
            if (reqPath === "/api/read/history") {
              return { data: JSON.parse(JSON.stringify(serverTurns)), nextCursor: null, totalTurns: serverTurns.length };
            }
            return {};
          },
          isReadOnly: () => false,
        },
      });
      try {
        // 6a) 消息仍在完整记录中 -> 不触发自动退出
        await controller.reloadThread(tid);
        const afterStillPresent = [...abortCalls];

        // 6b) 消息从完整记录移除但处于提交在途（editMessage pending）-> 绝不误触发自动退出
        serverTurns = [{ id: "t-1", status: "completed", items: [{ id: "u-t-1", type: "userMessage", text: "后续消息" }] }];
        receiptStore.getState().setPending("main", {
          clientMessageId: "cmid-lp0564-edit",
          state: "sending",
          action: "editMessage",
          threadId: tid,
          editPayload: { turnId: "t-0", messageId: "u-t-0", clientUserMessageId: "cmid-lp0564-edit" },
        });
        await controller.reloadThread(tid);
        const afterInFlightPending = [...abortCalls];

        // 6c) 清除提交在途后，空闲编辑目标已从完整记录移除 -> 必须以精确 reason 触发 onAbortIdleMessageEdit
        receiptStore.getState().clearPending("main", "cmid-lp0564-edit");
        await controller.reloadThread(tid);
        const afterRemovedIdle = [...abortCalls];

        return { afterStillPresent, afterInFlightPending, afterRemovedIdle };
      } finally {
        controller.dispose();
      }
    })()`);
    assert.deepEqual(ctrlCheck.afterStillPresent, [], "目标消息仍在完整历史中时 conversationController 不得误退行内编辑");
    assert.deepEqual(ctrlCheck.afterInFlightPending, [], "存在 editMessage 提交在途回执时 conversationController 不得误退行内编辑");
    assert.deepEqual(
      ctrlCheck.afterRemovedIdle,
      [{ threadId: "th-lp0564", reason: "正在编辑的历史消息已不在当前记录中" }],
      "LP-0564：空闲行内编辑目标从完整记录移除后，conversationController 必须以精确文案回调 onAbortIdleMessageEdit",
    );
  });

  // 源自旧代码：assets/harness/features/goal/status.js:716-749,883-907（按 UI-040 更新：移除恢复行查回执/人工解锁按钮，保留状态提示与重新读取）
  test("LP-0386: 无活跃目标时 GoalBannerCard 仍渲染 .goal-recovery-row，按 UI-040 移除查回执/人工解锁并保留重新读取与 recovery 构造", async () => {
    await setViewport(1280, 860, false);
    await openSubScene("lp0386_0449");

    // 1) 无 activeGoal 但存在 goalRecovery 时，ConversationPane 必须渲染 GoalBannerCard 与 .goal-recovery-row，且仅保留状态文案与「重新读取」
    await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0386-host [data-role="goal-recovery-row"]'))`, { timeoutMs: 2000 });
    const rowCheck = await cdp.eval(`(() => {
      window.__lpkRootPane02.lp0386.resetActions();
      const row = document.querySelector('#lp0386-host [data-role="goal-recovery-row"]');
      const buttons = Array.from(row.querySelectorAll('button'));
      const checkBtn = buttons.find(b => b.textContent?.includes('查回执'));
      const unlockBtn = buttons.find(b => b.textContent?.includes('已人工确认') || b.textContent?.includes('解除锁定'));
      const reloadBtn = buttons.find(b => b.textContent?.includes('重新读取'));
      reloadBtn?.click();
      return {
        text: row.textContent || '',
        hasCheck: Boolean(checkBtn),
        hasUnlock: Boolean(unlockBtn),
        hasReload: Boolean(reloadBtn),
        actions: window.__lpkRootPane02.lp0386.getActions(),
      };
    })()`);
    assert.match(rowCheck.text, /正在确认目标操作结果/);
    assert.equal(rowCheck.hasCheck, false, "UI-040：恢复行不得再渲染「查回执」按钮");
    assert.equal(rowCheck.hasUnlock, false, "UI-040：恢复行不得再渲染「已人工确认 / 解除锁定」按钮");
    assert.equal(rowCheck.hasReload, true, "恢复行必须保留「重新读取」按钮");
    assert.deepEqual(rowCheck.actions, ["reload"]);

    // 2) 校验 buildActiveGoalRecoveryNotice 分支（unknown 同设备 / 旧设备 / 普通在途 / goalComposerRecoveries）
    const noticeCheck = await cdp.eval(`(() => {
      const fn = window.__lpkRootPane02.mods.WorkspaceRootMod.buildActiveGoalRecoveryNotice;
      if (typeof fn !== "function") return { missingFn: true };
      return {
        missingFn: false,
        sameDeviceUnknown: fn({
          pendingRecord: { id: "g1", deviceId: "dev-1", state: "unknown" },
          composerRecovery: null,
          currentDeviceId: "dev-1",
          online: true,
          hasReceiptRequest: false,
        }),
        oldDevice: fn({
          pendingRecord: { id: "g2", deviceId: "dev-old", state: "pending" },
          composerRecovery: null,
          currentDeviceId: "dev-1",
          online: true,
          hasReceiptRequest: false,
        }),
        normalPending: fn({
          pendingRecord: { id: "g3", deviceId: "dev-1", state: "pending" },
          composerRecovery: null,
          currentDeviceId: "dev-1",
          online: true,
          hasReceiptRequest: false,
        }),
        composerOnly: fn({
          pendingRecord: null,
          composerRecovery: { id: "gc1", deviceId: "dev-1", state: "unknown", reason: "创建目标待核对回执" },
          currentDeviceId: "dev-1",
          online: true,
          hasReceiptRequest: false,
        }),
      };
    })()`);
    assert.equal(noticeCheck.missingFn, false, "WorkspaceRootApp 必须导出 buildActiveGoalRecoveryNotice");
    assert.equal(noticeCheck.sameDeviceUnknown?.canCheckReceipt, false);
    assert.equal(noticeCheck.sameDeviceUnknown?.canUnlock, false);
    assert.equal(noticeCheck.sameDeviceUnknown?.canReload, true);
    assert.equal(noticeCheck.oldDevice?.canCheckReceipt, false);
    assert.equal(noticeCheck.oldDevice?.canUnlock, false);
    assert.equal(noticeCheck.oldDevice?.canReload, true);
    assert.match(noticeCheck.oldDevice?.text ?? "", /旧设备/);
    assert.equal(noticeCheck.normalPending, null, "普通在途未就绪回执不得提前展示恢复行");
    assert.equal(noticeCheck.composerOnly?.text, "创建目标待核对回执");
  });

  // 源自旧代码：assets/harness/features/approval-requests.js:228 & features/goal/status.js
  test("LP-0449: GoalBannerCard 恢复行透传 onReload 并在点击「重新读取」时刷新权威状态", async () => {
    await setViewport(1280, 860, false);
    await openSubScene("lp0386_0449");
    await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0386-host [data-role="goal-recovery-row"]'))`, { timeoutMs: 2000 });
    const reloadCheck = await cdp.eval(`(() => {
      window.__lpkRootPane02.lp0386.resetActions();
      const row = document.querySelector('#lp0386-host [data-role="goal-recovery-row"]');
      const reloadBtn = Array.from(row.querySelectorAll('button')).find(b => b.textContent?.includes('重新读取'));
      reloadBtn?.click();
      return { hasReload: Boolean(reloadBtn), actions: window.__lpkRootPane02.lp0386.getActions() };
    })()`);
    assert.equal(reloadCheck.hasReload, true, "恢复行必须渲染「重新读取」按钮（GoalBannerCardProps.onReload）");
    assert.deepEqual(reloadCheck.actions, ["reload"], "点击「重新读取」必须触发 onReloadGoal 回调");

    const rootSrc = readFileSync(path.join(WORKSPACE_ROOT, "src", "workspace", "WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /onReloadGoal:/, "WorkspaceRootApp 必须向 ConversationPane 透传 onReloadGoal");
  });

  // 源自旧用例：12-instances-ui-components.case.mjs:3675-3815 & history-view.js:363,398-413,534-544
  test("LP-0561: forkedFrom 来源横幅与点击跳转 + 有消息历史错误重试条（区分同步中）+ 加载更早按钮与 120px 阈值 + allowFork 门控", async () => {
    await setViewport(1280, 860, false);
    await openSubScene("lp0561");
    await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0561-host [role="log"]'))`, { timeoutMs: 2000 });

    // 1) forkedFrom 顶部横幅与点击跳转（逐项对应 12-instances-ui-components.case.mjs:3801-3814）
    await waitForPageCondition(cdp, `Boolean(document.querySelector('#lp0561-host button.fork-source'))`, { timeoutMs: 2000 });
    const forkBanner = await cdp.eval(`(() => {
      window.__lpkRootPane02.lp0561.resetLogs();
      const btn = document.querySelector('#lp0561-host button.fork-source');
      const iconSlot = btn?.querySelector(':scope > .fork-source-icon');
      const label = btn?.querySelector(':scope > .fork-source-label');
      btn?.click();
      return {
        type: btn?.type,
        hasIconSlot: Boolean(iconSlot),
        iconAriaHidden: iconSlot?.getAttribute('aria-hidden'),
        iconChildCount: iconSlot?.children.length ?? 0,
        labelText: label?.textContent || '',
        forkSelected: window.__lpkRootPane02.lp0561.getLogs().forkSelected,
      };
    })()`);
    assert.equal(forkBanner.type, "button");
    assert.equal(forkBanner.hasIconSlot, true, ".fork-source 左侧图标应由独立 .fork-source-icon 槽位包裹");
    assert.equal(forkBanner.iconAriaHidden, "true");
    assert.equal(forkBanner.iconChildCount, 1);
    assert.equal(forkBanner.labelText, "继续自聊天：很长的源会话标题用于验证折行首行对齐");
    assert.deepEqual(forkBanner.forkSelected, ["origin-1"], "点击继续自聊天按钮应跳转到原会话");

    // 1b) 无标题时回退「继续自聊天：原会话」；侧边面板不渲染 .fork-source
    await cdp.eval(`window.__lpkRootPane02.lp0561.setHistCfg(prev => ({ ...prev, forkedFrom: { threadId: "origin-2", title: "" } }))`);
    await waitForPageCondition(cdp, `document.querySelector('#lp0561-host .fork-source-label')?.textContent === '继续自聊天：原会话'`, { timeoutMs: 2000 });

    // 2) 已有消息时历史加载失败重试条：普通失败显示「最新记录加载失败，重试」，同步中显示「<msg> · 重试」
    const plainRetryText = await cdp.eval(`(() => {
      const btn = document.querySelector('#lp0561-host [data-role="history-load-retry"]');
      btn?.click();
      return { text: btn?.textContent?.trim() || '', retries: window.__lpkRootPane02.lp0561.getLogs().retryCalls };
    })()`);
    assert.equal(plainRetryText.text, "最新记录加载失败，重试");
    assert.equal(plainRetryText.retries, 1);

    await cdp.eval(`window.__lpkRootPane02.lp0561.setHistCfg(prev => ({ ...prev, historyError: "会话索引同步中", historyErrorCode: "sessionStoreSyncing" }))`);
    await waitForPageCondition(
      cdp,
      `document.querySelector('#lp0561-host [data-role="history-load-retry"]')?.textContent?.trim() === '会话索引同步中 · 重试'`,
      { timeoutMs: 2000 },
    );

    // 3) 顶部「加载更早的消息」按钮（内容不满一屏也可点）+ 滚动至顶部 120px 内自动触发（scrollTop=100 必须触发）
    const olderBtnCheck = await cdp.eval(`(() => {
      window.__lpkRootPane02.lp0561.resetLogs();
      const btn = document.querySelector('#lp0561-host [data-history-page="older"]');
      btn?.click();
      return { text: btn?.textContent?.trim() || '', calls: window.__lpkRootPane02.lp0561.getLogs().olderCalls };
    })()`);
    assert.equal(olderBtnCheck.text, "加载更早的消息");
    assert.equal(olderBtnCheck.calls, 1);

    await cdp.eval(`window.__lpkRootPane02.lp0561.setHistCfg(prev => ({ ...prev, itemCount: 20, historyError: null }))`);
    await waitForPageCondition(cdp, `document.querySelector('#lp0561-host [role="log"]').scrollHeight > 600`, { timeoutMs: 2000 });
    await cdp.eval(`(() => {
      window.__lpkRootPane02.lp0561.resetLogs();
      const log = document.querySelector('#lp0561-host [role="log"]');
      log.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
      log.scrollTop = 300;
      log.dispatchEvent(new Event('scroll'));
      log.scrollTop = 100;
      log.dispatchEvent(new Event('scroll'));
    })()`);
    await waitForPageCondition(cdp, `window.__lpkRootPane02.lp0561.getLogs().olderCalls >= 1`, { timeoutMs: 2000 });

    // 4) pane.capabilities.allowFork 统一门控分支入口
    await cdp.eval(`window.__lpkRootPane02.lp0561.setHistCfg(prev => ({ ...prev, itemCount: 2, allowForkOverride: false }))`);
    await new Promise(r => setTimeout(r, 50));
    const forkWhenDisabled = await cdp.eval(`document.querySelectorAll('#lp0561-host [aria-label="分支到新聊天"]').length`);
    assert.equal(forkWhenDisabled, 0, "pane.capabilities.allowFork=false 时必须屏蔽助手回复的「分支到新聊天」入口");

    // LP-0561：经 AST 校验 WorkspaceRootApp 传递 historyError 时不以 transcriptItems.length === 0 屏蔽错误透传
    const rootAst = parseTsxFile(path.join(WORKSPACE_ROOT, "src", "workspace", "WorkspaceRootApp.tsx"));
    const mainHistoryErrorProps = [];
    walkAst(rootAst.program, node => {
      if (node.type !== "Property" || node.computed || node.key?.type !== "Identifier" || node.key.name !== "historyError") return;
      const val = unwrapTsExpr(node.value);
      if (val?.type === "ConditionalExpression") mainHistoryErrorProps.push(val);
    });
    assert.ok(mainHistoryErrorProps.length >= 1, "WorkspaceRootApp 必须存在条件透传 historyError 的主面板属性");
    for (const cond of mainHistoryErrorProps) {
      const gatesOnEmptyTranscript = Boolean(
        findAstNodes(
          cond.test,
          n =>
            n.type === "BinaryExpression" &&
            n.operator === "===" &&
            getMemberPath(n.left)?.endsWith("transcriptItems.length") &&
            n.right?.type === "Literal" &&
            n.right.value === 0,
        ).length ||
          findAstNodes(
            cond.test,
            n =>
              n.type === "BinaryExpression" &&
              n.operator === "===" &&
              getMemberPath(n.right)?.endsWith("transcriptItems.length") &&
              n.left?.type === "Literal" &&
              n.left.value === 0,
          ).length,
      );
      assert.equal(gatesOnEmptyTranscript, false, "WorkspaceRootApp 已有消息时不得以 transcriptItems.length === 0 屏蔽 historyError 透传");
      const hasErrorSource = Boolean(
        findAstNodes(cond.consequent, n => {
          const p = getMemberPath(n);
          return Boolean(p && (p.endsWith(".message") || p.endsWith(".historyError")));
        }).length,
      );
      assert.equal(hasErrorSource, true, "WorkspaceRootApp historyError 分支必须透传错误消息或 threadSlice.historyError");
    }
  });
});

async function launchDomSuiteSession(prefix) {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    throw new Error(`本机未检测到 Chromium/Edge，无法运行 ${prefix} 真实浏览器验证`);
  }
  const routes = await buildConversationFixtureRoutes();
  const server = await startFixtureServer(routes);
  const browser = await launchHeadlessBrowserProcess({ executablePath: executable, prefix, windowSize: "1280,860" });
  const cdp = new CdpClient(browser.pageWsUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  const setViewport = (width, height, mobile = false) => cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await setViewport(1280, 860, false);
  await cdp.send("Page.navigate", { url: `${server.baseUrl}/__conversation-pane-dom-fixture.html` });
  await waitForPageCondition(cdp, `Boolean(window.__convDom)`, { timeoutMs: 10000 });
  return {
    cdp,
    setViewport,
    async close() {
      for (const target of [cdp, browser, server]) {
        try {
          await target?.close?.();
        } catch {}
      }
    },
  };
}

describe("LPK-pane-goal-01", () => {
  let session = null;

  const openSubScene = async subScene => {
    await session.cdp.eval(`window.__convDom.setScene("lpk-pane-goal-01")`);
    await waitForPageCondition(session.cdp, `Boolean(window.__lpkPaneGoal01)`, { timeoutMs: 6000 });
    await session.cdp.eval(`window.__lpkPaneGoal01.setSubScene(${JSON.stringify(subScene)})`);
    await waitForPageCondition(session.cdp, `document.getElementById("lpk-pane-goal-01-host")?.dataset.subScene === ${JSON.stringify(subScene)}`, {
      timeoutMs: 4000,
    });
  };

  before(async () => {
    session = await launchDomSuiteSession("elves-lpk-pane-goal-01-");
  });

  after(async () => {
    await session?.close?.();
  });

  // 源自旧位置：assets/harness/features/goal/status.js:511-534,609-684,716-809 & scripts/goal-completed-event.test.mjs:393（按 UI-040 更新：移除查回执/解除锁定按钮，保留同行提示与停止禁用态）
  test("LP-0605: 目标编辑弹窗状态提示、侧边紧凑目标条 goalClear/停止目标事务与待确认回执（按 UI-040 移除查回执/解除锁定）", async () => {
    await session.setViewport(1280, 860, false);
    await openSubScene("lp0605");

    // 1) 目标编辑弹窗 sync 状态提示全 4 分支 + evaluateCompactGoalState + deleteCompactGoal 事务分支
    const protoCheck = await session.cdp.eval(`(async () => {
      const { GoalStatusMod, GoalStateMod } = window.__lpkPaneGoal01.mods;
      const baseGoal = { source: "codex", status: "active", objective: "旧目标", createdAt: 1700000000 };
      const baseline = { objective: "旧目标", status: "active", createdAt: 1700000000 };
      const oldDevPending = { id: "r-old", deviceId: "dev-other", state: "unknown", time: Date.now() - 10_000, payload: { threadId: "t1", operation: "edit", objective: "新目标", expectedCreatedAt: 1700000000, expectedObjective: "旧目标", expectedStatus: "active" } };
      const readyPending = { ...oldDevPending, id: "r-ready", deviceId: "dev-1", state: "unknown" };
      const busyPending = { ...oldDevPending, id: "r-busy", deviceId: "dev-1", state: "submitting", time: Date.now() };
      const sOldDev = GoalStatusMod.evaluateGoalEditorState({ value: "新目标", baseline, currentGoal: baseGoal, isClaude: false, online: true, readOnly: false, pendingRecord: oldDevPending, currentDeviceId: "dev-1", hasReceiptRequest: false });
      const sReady = GoalStatusMod.evaluateGoalEditorState({ value: "新目标", baseline, currentGoal: baseGoal, isClaude: false, online: true, readOnly: false, pendingRecord: readyPending, currentDeviceId: "dev-1", hasReceiptRequest: false });
      const sBusy = GoalStatusMod.evaluateGoalEditorState({ value: "新目标", baseline, currentGoal: baseGoal, isClaude: false, online: true, readOnly: false, pendingRecord: busyPending, currentDeviceId: "dev-1", hasReceiptRequest: false });
      const sChanged = GoalStatusMod.evaluateGoalEditorState({ value: "新目标", baseline, currentGoal: { ...baseGoal, objective: "外部已改" }, isClaude: false, online: true, readOnly: false, pendingRecord: null, currentDeviceId: "dev-1", hasReceiptRequest: false });

      const hasDeleteCompact = typeof GoalStatusMod.deleteCompactGoal === "function";
      const hasEvaluateCompact = typeof GoalStatusMod.evaluateCompactGoalState === "function";
      if (!hasDeleteCompact || !hasEvaluateCompact) {
        return { sOldDev, sReady, sBusy, sChanged, hasDeleteCompact, hasEvaluateCompact };
      }

      // 缺失有效基线提示「当前目标状态不可更新，请重新读取会话」
      const notices = [];
      const noBaselineRes = await GoalStatusMod.deleteCompactGoal("t-nobase", { source: "codex", status: "active", objective: "缺基线" }, {
        getDeviceId: () => "dev-1",
        isOnline: () => true,
        isReadOnly: () => false,
        onNotice: (msg, isErr) => notices.push({ msg, isErr }),
        confirm: async () => true,
        requestApi: async () => { throw new Error("should not call api"); },
      });

      // goalClear=false 时阻止删除
      let apiCalledForClearFalse = 0;
      const clearFalseRes = await GoalStatusMod.deleteCompactGoal("t-clear-false", baseGoal, {
        getDeviceId: () => "dev-1",
        isOnline: () => true,
        isReadOnly: () => false,
        threadCapabilities: { goalClear: false },
        confirm: async () => true,
        requestApi: async () => { apiCalledForClearFalse += 1; return {}; },
      });

      // 确认弹窗期间基线变化提示「目标已发生变化，请确认当前状态后再操作」
      let liveGoal = baseGoal;
      const changedDuringConfirmRes = await GoalStatusMod.deleteCompactGoal("t-changed", baseGoal, {
        getDeviceId: () => "dev-1",
        isOnline: () => true,
        isReadOnly: () => false,
        getThread: () => ({ id: "t-changed", goal: liveGoal }),
        confirm: async () => {
          liveGoal = { ...baseGoal, objective: "刚变了" };
          return true;
        },
        onNotice: (msg, isErr) => notices.push({ msg, isErr }),
        requestApi: async () => { throw new Error("should not submit after baseline drift"); },
      });

      // 完整删除事务：忙态切换 -> submitGoalUpdate -> 重载会话
      const busyTrace = [];
      const confirmArgs = [];
      const apiCalls = [];
      let reloadedId = "";
      GoalStateMod.clearAllGoalEditState();
      const okRes = await GoalStatusMod.deleteCompactGoal("t-ok", baseGoal, {
        getDeviceId: () => "dev-1",
        randomId: () => "req-compact-del-1",
        isOnline: () => true,
        isReadOnly: () => false,
        getThread: () => ({ id: "t-ok", goal: baseGoal }),
        confirm: async (title, msg, okLabel, danger) => {
          confirmArgs.push({ title, msg, okLabel, danger });
          return true;
        },
        onBusyChange: b => busyTrace.push(b),
        requestApi: async (url, payload, key) => {
          apiCalls.push({ url, payload, key });
          return { state: "completed", result: { threadId: "t-ok", goal: null } };
        },
        reloadThread: async tid => {
          reloadedId = tid;
        },
      });
      GoalStateMod.clearAllGoalEditState();

      return {
        sOldDev, sReady, sBusy, sChanged,
        hasDeleteCompact, hasEvaluateCompact,
        notices, noBaselineRes, clearFalseRes, apiCalledForClearFalse,
        changedDuringConfirmRes, okRes, busyTrace, confirmArgs, apiCalls, reloadedId,
      };
    })()`);

    assert.equal(protoCheck.sOldDev.statusText, "目标操作待确认，请稍后刷新状态。");
    assert.equal(protoCheck.sOldDev.inputDisabled, true);
    assert.equal(protoCheck.sOldDev.saveDisabled, true);
    assert.equal(protoCheck.sOldDev.checkHidden, true);
    assert.equal(protoCheck.sOldDev.unlockHidden, true);
    assert.equal(protoCheck.sReady.statusText, "正在确认目标操作结果。");
    assert.equal(protoCheck.sReady.checkHidden, true);
    assert.equal(protoCheck.sReady.unlockHidden, true);
    assert.equal(protoCheck.sBusy.statusText, "正在处理目标操作…");
    assert.equal(protoCheck.sChanged.statusText, "原生目标已发生变化，当前草稿未丢失；请取消后重新打开编辑。");
    assert.equal(protoCheck.sChanged.saveDisabled, true);

    assert.equal(protoCheck.hasDeleteCompact, true, "protocol/goal/status.ts 必须导出 deleteCompactGoal");
    assert.equal(protoCheck.hasEvaluateCompact, true, "protocol/goal/status.ts 必须导出 evaluateCompactGoalState");
    assert.equal(protoCheck.noBaselineRes, false);
    assert.equal(protoCheck.notices[0]?.msg, "当前目标状态不可更新，请重新读取会话");
    assert.equal(protoCheck.clearFalseRes, false);
    assert.equal(protoCheck.apiCalledForClearFalse, 0, "goalClear=false 必须阻断删除提交");
    assert.equal(protoCheck.changedDuringConfirmRes, false);
    assert.equal(protoCheck.notices[1]?.msg, "目标已发生变化，请确认当前状态后再操作");
    assert.equal(protoCheck.okRes, true);
    assert.deepEqual(protoCheck.busyTrace, [true, false], "删除提交期间必须置忙态并在结束后释放");
    assert.equal(protoCheck.confirmArgs[0]?.title, "删除目标");
    // LP-0605：经 AST 校验 SideSessionView 向 SideConversationPane 透传 activeGoal / threadCapabilities / onReloadGoal
    const sideViewAst = parseTsxFile(path.join(WORKSPACE_ROOT, "src", "workspace", "reader", "SideSessionView.tsx"));
    const sidePaneOpening = findJsxOpenings(sideViewAst.program, "SideConversationPane")[0];
    assert.ok(sidePaneOpening, "LP-0605：SideSessionView 必须渲染 SideConversationPane");
    for (const propName of ["activeGoal", "threadCapabilities", "onReloadGoal"]) {
      const attr = getJsxAttr(sidePaneOpening, propName);
      assert.ok(attr?.value?.type === "JSXExpressionContainer", `LP-0605：SideSessionView 必须向 SideConversationPane 透传 ${propName}`);
    }
    assert.equal(protoCheck.confirmArgs[0]?.msg, "删除当前目标？会话消息会保留。");
    assert.equal(protoCheck.apiCalls[0]?.url, "/api/action/updateGoal");
    assert.equal(protoCheck.apiCalls[0]?.payload?.operation, "delete");
    assert.equal(protoCheck.reloadedId, "t-ok", "紧凑删除成功且无挂起回执时必须重载会话");

    // 2) DOM 验证（桌面 1280×860 & 手机 390×844）：停止目标按钮、停止中…、goalClear=false 隐藏、空目标与有目标回执行「查回执 / 解除锁定」
    for (const vp of [
      { label: "桌面", width: 1280, height: 860, mobile: false },
      { label: "手机", width: 390, height: 844, mobile: true },
    ]) {
      await session.setViewport(vp.width, vp.height, vp.mobile);
      await session.cdp.eval(`window.__lpkPaneGoal01.lp0605.setSideCfg(prev => ({
        ...prev,
        backend: "codex",
        connected: true,
        readOnly: false,
        goalClear: true,
        stopping: false,
        pendingRecord: null,
        activeGoal: { source: "codex", status: "active", objective: "侧边紧凑目标测试", createdAt: 1700000000, updatedAt: 1700000000, timeUsedSeconds: 12 },
      }))`);
      await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0605-pane-box [aria-label="停止当前目标模式"]'))`, { timeoutMs: 2500 });
      const activeDom = await session.cdp.eval(`(() => {
        const stopBtn = document.querySelector('#lp0605-pane-box [aria-label="停止当前目标模式"]');
        return { text: stopBtn?.textContent?.trim() || '', disabled: stopBtn?.disabled };
      })()`);
      assert.equal(activeDom.text, "停止目标", `${vp.label}侧边紧凑目标条按钮文案应为「停止目标」`);
      assert.equal(activeDom.disabled, false);

      // 忙态切为「停止中…」并禁用
      await session.cdp.eval(`window.__lpkPaneGoal01.lp0605.setSideCfg(prev => ({ ...prev, stopping: true }))`);
      await waitForPageCondition(session.cdp, `document.querySelector('#lp0605-card-box [aria-label="停止当前目标模式"]')?.textContent?.trim() === "停止中…"`, {
        timeoutMs: 2000,
      });
      const busyDisabled = await session.cdp.eval(`document.querySelector('#lp0605-card-box [aria-label="停止当前目标模式"]')?.disabled`);
      assert.equal(busyDisabled, true, "忙态停止按钮必须禁用");

      // goalClear=false 时隐藏停止按钮
      await session.cdp.eval(`window.__lpkPaneGoal01.lp0605.setSideCfg(prev => ({ ...prev, stopping: false, goalClear: false }))`);
      await waitForPageCondition(session.cdp, `!document.querySelector('#lp0605-pane-box [aria-label="停止当前目标模式"]')`, { timeoutMs: 2000 });

      // 有目标 + 同设备就绪待核对回执：按 UI-040 不再渲染「查回执」和「解除锁定」，保持停止按钮禁用
      await session.cdp.eval(`window.__lpkPaneGoal01.lp0605.setSideCfg(prev => ({
        ...prev,
        goalClear: true,
        pendingRecord: { id: "rec-same", deviceId: "dev-1", state: "unknown", time: Date.now() - 10_000, payload: { threadId: "side-goal-t1", operation: "delete", objective: "侧边紧凑目标测试", expectedCreatedAt: 1700000000, expectedObjective: "侧边紧凑目标测试", expectedStatus: "active" } },
      }))`);
      await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0605-card-box [aria-label="停止当前目标模式"]')?.disabled)`, {
        timeoutMs: 2000,
      });
      const withPending = await session.cdp.eval(`(() => {
        const btns = Array.from(document.querySelectorAll('#lp0605-card-box button')).map(b => ({ text: b.textContent?.trim(), label: b.getAttribute('aria-label'), disabled: b.disabled }));
        return { btns };
      })()`);
      assert.equal(
        withPending.btns.some(b => b.text === "查回执"),
        false,
        "UI-040：同设备待核对回执不得再渲染「查回执」",
      );
      assert.equal(
        withPending.btns.some(b => b.text === "解除锁定"),
        false,
        "UI-040：紧凑条不得再渲染「解除锁定」",
      );
      assert.ok(
        withPending.btns.some(b => b.text === "停止目标" && b.disabled),
        "存在待核对回执锁时必须禁用停止按钮",
      );

      // 空目标 + 旧设备待核对回执：渲染 .goal-recovery-row，保留状态提示，不再渲染「解除锁定」或「查回执」
      await session.cdp.eval(`(() => {
        const { GoalStateMod } = window.__lpkPaneGoal01.mods;
        GoalStateMod.setGoalEditPendingFor("side-goal-t1", { id: "rec-old-dev", deviceId: "dev-other", state: "unknown", time: Date.now() - 10_000, payload: { threadId: "side-goal-t1", operation: "delete", objective: "旧目标", expectedCreatedAt: 1700000000, expectedObjective: "旧目标", expectedStatus: "active" } });
        window.__lpkPaneGoal01.lp0605.setSideCfg(prev => ({
          ...prev,
          activeGoal: null,
          pendingRecord: { id: "rec-old-dev", deviceId: "dev-other", state: "unknown", time: Date.now() - 10_000, payload: { threadId: "side-goal-t1", operation: "delete", objective: "旧目标", expectedCreatedAt: 1700000000, expectedObjective: "旧目标", expectedStatus: "active" } },
        }));
      })()`);
      await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0605-card-box [data-role="goal-recovery-row"]'))`, { timeoutMs: 2000 });
      const oldDevDom = await session.cdp.eval(`(() => {
        const row = document.querySelector('#lp0605-card-box [data-role="goal-recovery-row"]');
        const paneRow = document.querySelector('#lp0605-pane-box [data-role="goal-recovery-row"]');
        const texts = Array.from(row?.querySelectorAll('button') || []).map(b => b.textContent?.trim());
        return { text: row?.textContent || '', texts, hasPaneRow: Boolean(paneRow) };
      })()`);
      assert.match(oldDevDom.text, /目标操作回执属于旧设备授权。/);
      assert.deepEqual(oldDevDom.texts, [], "UI-040：侧边旧设备授权恢复行不得再渲染「解除锁定」或「查回执」");
      assert.equal(oldDevDom.hasPaneRow, true, "ConversationPane 侧边面板空目标存在待核对回执时不得被 activeGoal 短路，必须渲染 .goal-recovery-row");

      await session.cdp.eval(`window.__lpkPaneGoal01.mods.GoalStateMod.clearAllGoalEditState()`);
    }
  });

  // 源自旧用例：scripts/user-message-nav.test.mjs:1608
  // 回归 [P1-3]：Alt+ArrowUp/Down 完整避让各类输入/下拉/富文本/模态框/右侧栏/隐藏容器，且本地点击与拖扫严格先调 onBeforeScrollNavigate
  test("LP-0050: 回归 [P1-3] Alt+ArrowUp/Down 全量避让与 ConversationPane 宿主点击/拖扫先调 onBeforeScrollNavigate 解除跟底", async () => {
    await session.setViewport(1280, 860, false);
    await openSubScene("lp0050");
    await waitForPageCondition(session.cdp, `document.querySelectorAll('#lp0050-host [data-role="user-msg-nav-tick"]').length === 6`, { timeoutMs: 4000 });

    const p13 = await session.cdp.eval(`(async () => {
      const api = window.__lpkPaneGoal01.lp0050;
      const hostEl = document.getElementById('lp0050-host');
      const outerWrapper = document.getElementById('lp0050-outer');
      const dispatchAltDown = target => {
        const evt = new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true });
        target.dispatchEvent(evt);
        return evt.defaultPrevented;
      };

      const blockedPairs = [
        ['<input>', document.getElementById('lp0050-input')],
        ['<textarea>', document.getElementById('lp0050-textarea')],
        ['<select>', document.getElementById('lp0050-select')],
        ['[contenteditable=true]', document.getElementById('lp0050-ce-true')],
        ['[contenteditable=true] child', document.getElementById('lp0050-ce-true-child')],
        ['[contenteditable=""]', document.getElementById('lp0050-ce-empty')],
        ['[contenteditable=plaintext-only]', document.getElementById('lp0050-ce-plain')],
        ['.ProseMirror', document.getElementById('lp0050-prosemirror')],
        ['.ProseMirror child', document.getElementById('lp0050-prosemirror-child')],
        ['.workspace-reader', document.getElementById('lp0050-reader')],
        ['.workspace-reader child', document.getElementById('lp0050-reader-child')],
      ];
      api.resetOrder();
      const blockedResults = [];
      for (const [label, el] of blockedPairs) {
        const prevented = dispatchAltDown(el);
        blockedResults.push({ label, prevented, orderLen: api.getOrder().length });
      }

      // activeElement 为 <input> 时 document 目标同样避让
      document.getElementById('lp0050-input').focus();
      const activeInputPrevented = dispatchAltDown(document);
      document.getElementById('lp0050-input').blur();

      // dialog[open] 避让
      const openDialog = document.createElement('dialog');
      openDialog.setAttribute('open', '');
      document.body.appendChild(openDialog);
      const dialogPrevented = dispatchAltDown(document.getElementById('lp0050-normal-btn'));
      openDialog.remove();

      // hidden / inert / 祖先 hidden / display:none 避让
      hostEl.hidden = true;
      const hostHiddenPrevented = dispatchAltDown(document.getElementById('lp0050-normal-btn'));
      hostEl.hidden = false;

      hostEl.setAttribute('inert', '');
      const hostInertPrevented = dispatchAltDown(document.getElementById('lp0050-normal-btn'));
      hostEl.removeAttribute('inert');

      outerWrapper.hidden = true;
      const ancestorHiddenPrevented = dispatchAltDown(document.getElementById('lp0050-normal-btn'));
      outerWrapper.hidden = false;

      hostEl.style.display = 'none';
      const displayNonePrevented = dispatchAltDown(document.getElementById('lp0050-normal-btn'));
      hostEl.style.display = '';

      // 正常状态 Alt+ArrowDown 先解除自动跟底（onBeforeScrollNavigate）再触发导航
      api.reengageAutoFollow();
      api.resetOrder();
      const allowedPrevented = dispatchAltDown(document.getElementById('lp0050-normal-btn'));
      const altOrder = api.getOrder();
      const altAutoFollow = api.getAutoFollow();

      // 本地点击刻痕严格先解除自动跟底再跳转
      const ticks = Array.from(document.querySelectorAll('#lp0050-host [data-role="user-msg-nav-tick"]'));
      api.reengageAutoFollow();
      api.resetOrder();
      ticks[3].click();
      const clickOrder = api.getOrder();
      const clickAutoFollow = api.getAutoFollow();

      // 准备拖扫：回到贴底自动跟底状态并返回轨道坐标，由 CDP 派发真实指针拖扫
      const track = document.querySelector('#lp0050-host [data-role="user-msg-nav-track"]');
      const rect = track.getBoundingClientRect();
      api.reengageAutoFollow();
      api.resetOrder();
      const logEl = document.querySelector('#lp0050-host [role="log"]');
      const origScrollTo = logEl.scrollTo?.bind(logEl);
      logEl.scrollTo = (...args) => {
        api.pushOrder('scroll');
        return origScrollTo?.(...args);
      };

      return {
        blockedResults,
        activeInputPrevented,
        dialogPrevented,
        hostHiddenPrevented,
        hostInertPrevented,
        ancestorHiddenPrevented,
        displayNonePrevented,
        allowedPrevented,
        altOrder,
        altAutoFollow,
        clickOrder,
        clickAutoFollow,
        trackRect: { x: rect.left + rect.width / 2, y1: rect.top + rect.height * 0.2, y2: rect.top + rect.height * 0.85 },
      };
    })()`);

    // 真实 CDP 指针拖扫（mousePressed -> mouseMoved -> mouseReleased）
    await session.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: p13.trackRect.x, y: p13.trackRect.y1, button: "left", clickCount: 1 });
    await new Promise(r => setTimeout(r, 30));
    await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p13.trackRect.x, y: p13.trackRect.y2, buttons: 1 });
    await new Promise(r => setTimeout(r, 30));
    await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: p13.trackRect.x, y: p13.trackRect.y2, button: "left", clickCount: 1 });
    const scrubResult = await session.cdp.eval(
      `({ scrubOrder: window.__lpkPaneGoal01.lp0050.getOrder(), scrubAutoFollow: window.__lpkPaneGoal01.lp0050.getAutoFollow() })`,
    );

    for (const item of p13.blockedResults) {
      assert.equal(item.prevented, false, `${item.label} 必须避让 Alt+ArrowDown 不得 preventDefault`);
      assert.equal(item.orderLen, 0, `${item.label} 不得触发导航或滚动`);
    }
    assert.equal(p13.activeInputPrevented, false, "activeElement 为 <input> 时必须避让");
    assert.equal(p13.dialogPrevented, false, "存在 dialog[open] 时必须避让");
    assert.equal(p13.hostHiddenPrevented, false, "hostEl.hidden 时必须避让");
    assert.equal(p13.hostInertPrevented, false, "hostEl.inert 时必须避让");
    assert.equal(p13.ancestorHiddenPrevented, false, "祖先容器 hidden 时必须避让");
    assert.equal(p13.displayNonePrevented, false, "hostEl display:none 时必须避让");
    assert.equal(p13.allowedPrevented, true, "正常状态下 Alt+ArrowDown 应被消费");
    assert.equal(p13.altOrder[0], "detachFollow", "Alt+ArrowDown 须严格先经 onBeforeScrollNavigate 解除自动跟底");
    assert.ok(
      p13.altOrder.some(x => x.startsWith("jump:")),
      "Alt+ArrowDown 须触发跳转",
    );
    assert.equal(p13.altAutoFollow, false);
    assert.equal(p13.clickOrder[0], "detachFollow", "本地点击刻痕须严格先解除自动跟底");
    assert.equal(p13.clickAutoFollow, false);
    assert.equal(scrubResult.scrubOrder[0], "detachFollow", "拖扫定位须严格先解除自动跟底");
    assert.equal(scrubResult.scrubAutoFollow, false);
  });

  // 源自旧用例：16-ws-binary-media-collapsed.case.mjs:1330 & markdown-renderer.js:1273-1317 & workspace-preview.js:299-301
  test("LP-0753: Mermaid 触发器放大关闭焦点归还、触屏长按复制图片、源码/图表切换与 MediaLightboxProps.isDiagram 收敛", async () => {
    await session.setViewport(1280, 860, false);
    await openSubScene("lp0753");

    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#fff"/><text x="10" y="30">A</text></svg>')}`;

    // 1) ConversationPane 内：点击已就绪 Mermaid 触发器打开灯箱（isDiagram 生效），关闭后即使点击前焦点在 body 也归还至 .mermaid-diagram-trigger
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0753-pane-box .mermaid-diagram-trigger'))`, { timeoutMs: 4000 });
    await session.cdp.eval(`(() => {
      const block = document.querySelector('#lp0753-pane-box .mermaid-block');
      const trigger = block.querySelector('.mermaid-diagram-trigger');
      const img = trigger.querySelector('.mermaid-diagram');
      const pre = block.querySelector('pre');
      const toggle = block.querySelector('.mermaid-source-toggle');
      img.src = ${JSON.stringify(svgDataUrl)};
      img.originalImageSource = ${JSON.stringify(svgDataUrl)};
      img.hidden = false;
      trigger.hidden = false;
      pre.hidden = true;
      toggle.hidden = false;
      block.classList.add('mermaid-ready');

      // 故意让焦点停在 body，模拟指针点击或未预聚焦触发
      document.body.focus?.();
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    })()`);
    await waitForPageCondition(session.cdp, `Boolean(document.getElementById('image-preview-dialog'))`, { timeoutMs: 2500 });
    const paneOpened = await session.cdp.eval(`(() => {
      const dialog = document.getElementById('image-preview-dialog');
      const isDiagramClass = Boolean(dialog?.querySelector('.image-preview-diagram'));
      dialog?.querySelector('[data-role="media-lightbox-close"]')?.click();
      return { opened: Boolean(dialog), isDiagramClass };
    })()`);
    await waitForPageCondition(
      session.cdp,
      `!document.getElementById('image-preview-dialog') && document.activeElement === document.querySelector('#lp0753-pane-box .mermaid-diagram-trigger')`,
      { timeoutMs: 2500 },
    );
    const paneFocusCheck = await session.cdp.eval(`(() => {
      const trigger = document.querySelector('#lp0753-pane-box .mermaid-diagram-trigger');
      return {
        closed: !document.getElementById('image-preview-dialog'),
        focusedBackToTrigger: document.activeElement === trigger,
        activeTag: document.activeElement?.tagName || '',
        activeClass: document.activeElement?.className || '',
      };
    })()`);
    assert.equal(paneOpened.opened, true, "点击已就绪 Mermaid 触发器必须打开共享灯箱");
    assert.equal(paneOpened.isDiagramClass, true, "Mermaid 流程图灯箱必须带 .image-preview-diagram");
    assert.equal(paneFocusCheck.closed, true, "点击关闭按钮必须关闭灯箱");
    assert.equal(
      paneFocusCheck.focusedBackToTrigger,
      true,
      `关闭灯箱后必须归还焦点给 .mermaid-diagram-trigger（实际：${paneFocusCheck.activeTag}.${paneFocusCheck.activeClass}）`,
    );

    // 2) 手机端（390×844）触屏长按 .mermaid-diagram-trigger 弹出「复制图片」菜单并抑制紧随的合成 click（不误开灯箱）
    await session.setViewport(390, 844, true);
    const longPressPoint = await session.cdp.eval(`(() => {
      const trigger = document.querySelector('#lp0753-pane-box .mermaid-diagram-trigger');
      const rect = trigger.getBoundingClientRect();
      const x = Math.round(rect.left + 20);
      const y = Math.round(rect.top + 20);
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 21, pointerType: 'touch', clientX: x, clientY: y }));
      return { x, y };
    })()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[role="menu"] [role="menuitem"]'))`, { timeoutMs: 2500 });
    const touchLongPressCheck = await session.cdp.eval(`(async () => {
      const trigger = document.querySelector('#lp0753-pane-box .mermaid-diagram-trigger');
      const menuAfterHold = Boolean(document.querySelector('[role="menu"] [role="menuitem"]'));
      const menuLabel = document.querySelector('[role="menu"] [role="menuitem"]')?.textContent?.trim() || '';
      trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 21, pointerType: 'touch', clientX: ${longPressPoint.x}, clientY: ${longPressPoint.y} }));
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const lightboxOpenedBySyntheticClick = Boolean(document.getElementById('image-preview-dialog'));
      return { menuAfterHold, menuLabel, lightboxOpenedBySyntheticClick };
    })()`);
    assert.equal(touchLongPressCheck.menuAfterHold, true, "手机端触屏长按 Mermaid 触发器必须弹出右键菜单");
    assert.equal(touchLongPressCheck.menuLabel, "复制图片");
    assert.equal(touchLongPressCheck.lightboxOpenedBySyntheticClick, false, "长按释放后的合成 click 不得误打开放大灯箱");

    // 3) 独立 MarkdownView（未传 onPreviewMedia）：关闭灯箱归还焦点 + 源码/图表切换
    await session.setViewport(1280, 860, false);
    await session.cdp.eval(`window.__lpkPaneGoal01.lp0753.setMermaidMode("standalone")`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0753-standalone-box .mermaid-diagram-trigger'))`, { timeoutMs: 4000 });
    await session.cdp.eval(`(() => {
      const block = document.querySelector('#lp0753-standalone-box .mermaid-block');
      const trigger = block.querySelector('.mermaid-diagram-trigger');
      const img = trigger.querySelector('.mermaid-diagram');
      const pre = block.querySelector('pre');
      const toggle = block.querySelector('.mermaid-source-toggle');
      img.src = ${JSON.stringify(svgDataUrl)};
      img.originalImageSource = ${JSON.stringify(svgDataUrl)};
      img.hidden = false;
      trigger.hidden = false;
      pre.hidden = true;
      toggle.hidden = false;
      block.classList.add('mermaid-ready');

      document.body.focus?.();
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    })()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#image-preview-dialog [data-role="media-lightbox-close"]'))`, { timeoutMs: 2500 });
    await session.cdp.eval(`document.querySelector('#image-preview-dialog [data-role="media-lightbox-close"]')?.click()`);
    await waitForPageCondition(
      session.cdp,
      `!document.getElementById('image-preview-dialog') && document.activeElement === document.querySelector('#lp0753-standalone-box .mermaid-diagram-trigger')`,
      { timeoutMs: 2500 },
    );
    const standaloneCheck = await session.cdp.eval(`(() => {
      const block = document.querySelector('#lp0753-standalone-box .mermaid-block');
      const trigger = block.querySelector('.mermaid-diagram-trigger');
      const pre = block.querySelector('pre');
      const toggle = block.querySelector('.mermaid-source-toggle');
      const focusedBack = document.activeElement === trigger;

      window.__lpkPaneGoal01.lp0753.resetLogs();
      toggle.click();
      const sourceState = { preHidden: pre.hidden, triggerHidden: trigger.hidden, text: toggle.textContent, label: toggle.getAttribute('aria-label') };
      toggle.click();
      const chartState = { preHidden: pre.hidden, triggerHidden: trigger.hidden, text: toggle.textContent, label: toggle.getAttribute('aria-label') };
      const modeToggles = window.__lpkPaneGoal01.lp0753.getLogs().modeToggles;
      return { focusedBack, sourceState, chartState, modeToggles };
    })()`);
    assert.equal(standaloneCheck.focusedBack, true, "独立 MarkdownView 关闭 Mermaid 灯箱后也必须归还焦点至触发器");
    assert.equal(standaloneCheck.sourceState.preHidden, false);
    assert.equal(standaloneCheck.sourceState.triggerHidden, true);
    assert.equal(standaloneCheck.sourceState.text, "图表");
    assert.equal(standaloneCheck.chartState.preHidden, true);
    assert.equal(standaloneCheck.chartState.triggerHidden, false);
    assert.equal(standaloneCheck.chartState.text, "源码");
    assert.equal(standaloneCheck.modeToggles, 2);

    // 4) C1b-0067: 经 AST 校验 MediaLightboxProps 收敛为单字段 isDiagram（移除冗余 isFlowchart）
    const lightboxAst = parseTsxFile(path.join(WORKSPACE_ROOT, "src", "workspace", "conversation", "MediaLightbox.tsx"));
    const paneAst = parseTsxFile(path.join(WORKSPACE_ROOT, "src", "workspace", "conversation", "ConversationPane.tsx"));
    const lightboxHasFlowchart = findAstNodes(lightboxAst.program, n => n.type === "Identifier" && n.name === "isFlowchart");
    assert.equal(lightboxHasFlowchart.length, 0, "MediaLightbox.tsx 应移除冗余 isFlowchart，统一使用 isDiagram");
    const mediaLightboxOpening = findJsxOpenings(paneAst.program, "MediaLightbox")[0];
    assert.ok(mediaLightboxOpening, "ConversationPane.tsx 必须渲染 MediaLightbox");
    assert.equal(getJsxAttr(mediaLightboxOpening, "isFlowchart"), null, "ConversationPane.tsx 不得再向 MediaLightbox 传递冗余 isFlowchart");
    const isDiagramAttr = getJsxAttr(mediaLightboxOpening, "isDiagram");
    assert.ok(isDiagramAttr?.value?.type === "JSXExpressionContainer", "ConversationPane.tsx 必须向 MediaLightbox 传入 isDiagram");
    const isDiagramPath = getMemberPath(isDiagramAttr.value.expression);
    assert.ok(
      isDiagramPath && (isDiagramPath.endsWith(".isFlowchart") || isDiagramPath.endsWith(".isDiagram")),
      `ConversationPane.tsx isDiagram 属性应透传灯箱流程图标记（实测：${isDiagramPath || isDiagramAttr.value.expression.type}）`,
    );
  });
});

describe("LPK-question-reply-p0-01", () => {
  let session = null;

  const openSubScene = async subScene => {
    await session.cdp.eval(`window.__convDom.setScene("lpk-question-reply-p0-01")`);
    await waitForPageCondition(session.cdp, `Boolean(window.__lpkQuestionReplyP001)`, { timeoutMs: 6000 });
    await session.cdp.eval(`window.__lpkQuestionReplyP001.setSubScene(${JSON.stringify(subScene)})`);
    await waitForPageCondition(session.cdp, `document.getElementById("lpk-question-reply-host")?.dataset.subScene === ${JSON.stringify(subScene)}`, {
      timeoutMs: 4000,
    });
  };

  before(async () => {
    session = await launchDomSuiteSession("elves-lpk-question-reply-p0-01-");
  });

  after(async () => {
    await session?.close?.();
  });

  // 源自旧位置：assets/harness/channels.js:532 & features/goal/status.js:718-972 & features/sidebar/actions.js:679,738-741,748
  test("LP-0399: GoalBannerCard 与 SidebarRenameDialog 透传 online，离线时目标禁控、重命名不禁用控件但提交表单内报错且不发请求（桌面 & 手机）", async () => {
    await session.setViewport(1280, 860, false);
    await openSubScene("lp0399");
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0399-goal-a-box .goal-controls button'))`, { timeoutMs: 3000 });

    // 1) ConversationPane connected=false 时 GoalBannerCard 禁用操作按钮，同时不误停另一在线面板
    const goalOffline = await session.cdp.eval(`(() => {
      const aBtns = Array.from(document.querySelectorAll('#lp0399-goal-a-box .goal-controls button'));
      const bBtns = Array.from(document.querySelectorAll('#lp0399-goal-b-box .goal-controls button'));
      return {
        aCount: aBtns.length,
        aAllDisabled: aBtns.length > 0 && aBtns.every(b => b.disabled),
        bEnabledCount: bBtns.filter(b => !b.disabled).length,
      };
    })()`);
    assert.ok(goalOffline.aCount > 0, "离线面板应渲染目标控制按钮");
    assert.equal(goalOffline.aAllDisabled, true, "connected=false 时 GoalBannerCard 操作按钮须全部禁用");
    assert.ok(goalOffline.bEnabledCount > 0, "同屏在线面板的 GoalBannerCard 按钮须保持可用");

    await session.cdp.eval(`window.__lpkQuestionReplyP001.setGoalConnected(true)`);
    await waitForPageCondition(session.cdp, `Array.from(document.querySelectorAll('#lp0399-goal-a-box .goal-controls button')).some(b => !b.disabled)`, {
      timeoutMs: 2000,
    });

    // 2) WorkspaceSidebar 桌面与手机端：打开 SidebarRenameDialog 后断线（anyBackendConnected=false），禁用输入框、保存与自动命名按钮
    for (const vp of [
      { platform: "desktop", width: 1280, height: 860, mobile: false },
      { platform: "mobile", width: 390, height: 844, mobile: true },
    ]) {
      await session.setViewport(vp.width, vp.height, vp.mobile);
      await session.cdp.eval(`(() => {
        window.__lpkQuestionReplyP001.resetLogs();
        window.__lpkQuestionReplyP001.setSidebarPlatform(${JSON.stringify(vp.platform)});
        window.__lpkQuestionReplyP001.setSidebarOnline(true);
      })()`);
      await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0399-sidebar-box [data-thread-id="t-lp0399-1"]'))`, { timeoutMs: 3000 });

      // 通过右键菜单打开重命名弹窗（onContextMenu 绑定在行内容容器上，向内部标题 span 派发冒泡事件）
      await session.cdp.eval(`(() => {
        const row = document.querySelector('#lp0399-sidebar-box [data-thread-id="t-lp0399-1"]');
        const target = row?.querySelector('span') || row?.firstElementChild || row;
        target?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
      })()`);
      await waitForPageCondition(session.cdp, `Array.from(document.querySelectorAll('[role="menuitem"]')).some(el => el.textContent?.includes('重命名'))`, {
        timeoutMs: 2000,
      });
      await session.cdp.eval(`(() => {
        const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent?.includes('重命名'));
        item.click();
      })()`);
      await waitForPageCondition(session.cdp, `Array.from(document.querySelectorAll('[role="dialog"]')).some(el => el.textContent?.includes('重命名会话'))`, {
        timeoutMs: 2000,
      });

      // 切换为离线：按 6072e9be6 actions.js:679,738-741,748，输入框与按钮仅在保存中禁用，离线提交在表单内显示连接错误且不发请求
      await session.cdp.eval(`window.__lpkQuestionReplyP001.setSidebarOnline(false)`);
      await new Promise(r => setTimeout(r, 80));
      const renameOffline = await session.cdp.eval(`(async () => {
        const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find(el => el.textContent?.includes('重命名会话'));
        const buttons = Array.from(dialog?.querySelectorAll('button') || []);
        const saveBtn = buttons.find(b => b.textContent?.trim() === '保存');
        const regenBtn = buttons.find(b => b.textContent?.trim() === '重新生成标题');
        const resumeBtn = buttons.find(b => b.textContent?.trim() === '恢复自动命名');
        const form = dialog?.querySelector('form');
        const input = dialog?.querySelector('input');
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          setter?.call(input, '离线尝试改名');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        }
        await new Promise(r => setTimeout(r, 80));
        const errText = dialog?.querySelector('[role="alert"]')?.textContent?.trim() || '';
        return {
          inputDisabled: Boolean(input?.disabled),
          saveDisabled: Boolean(saveBtn?.disabled),
          regenDisabled: Boolean(regenBtn?.disabled),
          resumeDisabled: Boolean(resumeBtn?.disabled),
          errText,
          logs: window.__lpkQuestionReplyP001.getLogs(),
        };
      })()`);
      assert.equal(renameOffline.inputDisabled, false, `${vp.platform} 离线未保存时重命名输入框不得禁用`);
      assert.equal(renameOffline.saveDisabled, false, `${vp.platform} 离线未保存时重命名保存按钮不得禁用`);
      assert.equal(renameOffline.regenDisabled, false, `${vp.platform} 离线未保存时「重新生成标题」按钮不得禁用`);
      assert.equal(renameOffline.resumeDisabled, false, `${vp.platform} 离线未保存时「恢复自动命名」按钮不得禁用`);
      assert.equal(renameOffline.errText, "当前无法修改此会话名称，请检查连接和授权后重试。", `${vp.platform} 离线提交须展示离线错误提示`);
      assert.equal(renameOffline.logs.renameCalls.length, 0, `${vp.platform} 离线提交不得触发 onSubmitRenameThread`);

      // 重新上线后按钮恢复可用并关闭弹窗
      await session.cdp.eval(`window.__lpkQuestionReplyP001.setSidebarOnline(true)`);
      await waitForPageCondition(
        session.cdp,
        `(() => {
          const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find(el => el.textContent?.includes('重命名会话'));
          const saveBtn = Array.from(dialog?.querySelectorAll('button') || []).find(b => b.textContent?.trim() === '保存');
          return Boolean(saveBtn && !saveBtn.disabled);
        })()`,
        { timeoutMs: 2000 },
      );
      await session.cdp.eval(`(() => {
        const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find(el => el.textContent?.includes('重命名会话'));
        const cancelBtn = Array.from(dialog?.querySelectorAll('button') || []).find(b => b.textContent?.trim() === '取消');
        cancelBtn?.click();
      })()`);
      await waitForPageCondition(session.cdp, `!Array.from(document.querySelectorAll('[role="dialog"]')).some(el => el.textContent?.includes('重命名会话'))`, {
        timeoutMs: 2000,
      });
    }
  });

  // 源自旧用例：09-claude-codex-history-models.case.mjs:4044, 4660 & assets/harness/features/messages/question-reply.js:84-103
  test("LP-0632: Claude 与 Antigravity 已回答提问渲染独立用户气泡、无障碍标签、受鉴权截图与拒答回退工具卡片", async () => {
    await session.setViewport(1280, 860, false);
    await openSubScene("lp0632");
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0632-claude-box [data-message-id="cl-ask-1"]'))`, { timeoutMs: 3000 });

    const check = await session.cdp.eval(`(() => {
      const { extractClaudeQuestionReplies } = window.__lpkQuestionReplyP001.mods;
      const clArticle = document.querySelector('#lp0632-claude-box [data-message-id="cl-ask-1"]');
      const clImgs = Array.from(clArticle?.querySelectorAll('.user-attachments img') || []).map(img => img.getAttribute('src'));
      const clUnanswered = clArticle?.querySelector('.user-reply-answer.unanswered')?.textContent?.trim() || '';
      const clHasActionBar = Boolean(clArticle?.querySelector('.message-actions'));
      const clRealUserHasEdit = Boolean(
        document.querySelector('#lp0632-claude-box [data-message-id="u-cl-real"] button[aria-label*="编辑"]'),
      );
      const clRejectedAsUser = Boolean(document.querySelector('#lp0632-claude-box [data-message-id="cl-ask-rejected"]'));

      const agyArticle = document.querySelector('#lp0632-agy-box [data-message-id="agy-ask-1"]');
      const agyHeader = agyArticle?.querySelector('.user-reply-header-tag')?.textContent?.trim() || '';
      const agyUnanswered = agyArticle?.querySelector('.user-reply-answer.unanswered')?.textContent?.trim() || '';
      const agyHasActionBar = Boolean(agyArticle?.querySelector('.message-actions'));
      const agySkippedAsUser = Boolean(document.querySelector('#lp0632-agy-box [data-message-id="agy-ask-skipped"]'));
      const agyRunningAsUser = Boolean(document.querySelector('#lp0632-agy-box [data-message-id="agy-ask-running"]'));

      const claudeExtracted = extractClaudeQuestionReplies({
        id: 'cl-ask-1',
        type: 'dynamicToolCall',
        source: 'claude',
        tool: 'AskUserQuestion',
        status: 'completed',
        arguments: {
          questions: [
            { question: '选择方案？', header: '方案' },
            { question: '提交吗？', header: '提交' },
          ],
        },
        questionAnswers: [
          {
            question: '选择方案？',
            answer: '方案一',
            images: [{ url: 'inline:answer-image' }, { url: 'inline:unregistered-orphan' }, { url: 'javascript:alert(1)' }],
          },
          { question: '提交吗？', answer: null, images: [] },
        ],
        remoteImages: [{ source: 'inline:answer-image', url: '/api/images/answer-image-12345678901234567890' }],
      });
      const rejectedResult = extractClaudeQuestionReplies({
        type: 'dynamicToolCall',
        source: 'claude',
        tool: 'AskUserQuestion',
        status: 'completed',
        questionAnswers: [{ question: '选择方案？', answer: null, images: [] }],
      });
      const inProgressResult = extractClaudeQuestionReplies({
        type: 'dynamicToolCall',
        source: 'antigravity',
        tool: 'ask_question',
        status: 'inProgress',
        questionAnswers: [{ question: '选择构建范围？', answer: '仅编译独立客户端 EXE' }],
      });

      return {
        clClasses: clArticle?.className || '',
        clAriaLabel: clArticle?.getAttribute('aria-label') || '',
        clDataItemId: clArticle?.getAttribute('data-item-id') || '',
        clImgs,
        clUnanswered,
        clHasActionBar,
        clRealUserHasEdit,
        clRejectedAsUser,
        agyClasses: agyArticle?.className || '',
        agyAriaLabel: agyArticle?.getAttribute('aria-label') || '',
        agyDataItemId: agyArticle?.getAttribute('data-item-id') || '',
        agyHeader,
        agyUnanswered,
        agyHasActionBar,
        agySkippedAsUser,
        agyRunningAsUser,
        claudeExtracted,
        rejectedResult,
        inProgressResult,
      };
    })()`);

    // Claude 提问回答气泡断言（对应 09-claude-codex-history-models.case.mjs:4044 & question-reply.js:86-89）
    assert.equal(check.claudeExtracted?.[0]?.answer, "方案一");
    assert.equal(check.claudeExtracted?.[0]?.images?.length, 1, "未注册 inline: 与不安全 URL 必须在投影层过滤");
    assert.equal(check.claudeExtracted?.[0]?.images?.[0]?.source, "inline:answer-image");
    assert.equal(check.claudeExtracted?.[0]?.images?.[0]?.url, "/api/images/answer-image-12345678901234567890");
    assert.equal(check.claudeExtracted?.[1]?.answer, null);
    assert.equal(check.clClasses.split(/\s+/).includes("user-message"), true);
    assert.equal(check.clClasses.split(/\s+/).includes("claude-question-reply"), true, "Claude 提问回答气泡须带 .claude-question-reply 类名");
    assert.equal(check.clAriaLabel, "你对 Claude 提问的回答", "Claude 提问回答气泡须设置 aria-label");
    assert.equal(check.clDataItemId, "cl-ask-1", "Claude 提问回答气泡须设置 data-item-id 锚点");
    assert.deepEqual(check.clImgs, ["/api/images/answer-image-12345678901234567890/thumbnail"], "仅渲染受鉴权注册截图缩略图，过滤未注册 inline: 与不安全 URL");
    assert.equal(check.clUnanswered, "未回答", "未回答题目须保留并显示「未回答」");
    assert.equal(check.clHasActionBar, false, "Claude 提问工具回答气泡不得渲染普通 userMessage 的操作栏/编辑按钮");
    assert.equal(check.clRealUserHasEdit, true, "前置真实用户消息须保留 isLastUserMessage 编辑能力不被问答气泡抢占");
    assert.equal(check.clRejectedAsUser, false, "拒答时必须回退原工具卡片而非独立用户气泡");
    assert.equal(check.rejectedResult, null, "拒答或没有结构化答案时返回 null 保留原生工具卡片");

    // Antigravity 提问回答气泡断言（对应 09-claude-codex-history-models.case.mjs:4660 & question-reply.js:86-89）
    assert.equal(check.agyClasses.split(/\s+/).includes("user-message"), true);
    assert.equal(check.agyClasses.split(/\s+/).includes("antigravity-question-reply"), true, "Antigravity 提问回答气泡须带 .antigravity-question-reply 类名");
    assert.equal(check.agyAriaLabel, "你对 Antigravity 提问的回答", "Antigravity 提问回答气泡须设置 aria-label");
    assert.equal(check.agyDataItemId, "agy-ask-1", "Antigravity 提问回答气泡须设置 data-item-id 锚点");
    assert.equal(check.agyHeader, "构建");
    assert.equal(check.agyUnanswered, "未回答");
    assert.equal(check.agyHasActionBar, false, "Antigravity 提问工具回答气泡不得渲染普通 userMessage 的操作栏/编辑按钮");
    assert.equal(check.agySkippedAsUser, false, "全部跳过时必须回退工具卡片");
    assert.equal(check.agyRunningAsUser, false, "未完成时必须回退工具卡片");
    assert.equal(check.inProgressResult, null);
  });

  // 源自旧用例：16-ws-binary-media-collapsed.case.mjs:3016 & assets/harness/features/messages/question-reply.js:9-227
  test("LP-0631: 三实例问答已回答气泡方案 A 完整解析、未注册内联截图安全过滤、与 Markdown 互斥及移动端折行", async () => {
    for (const vp of [
      { label: "桌面", width: 1280, height: 860, mobile: false },
      { label: "手机", width: 390, height: 844, mobile: true },
    ]) {
      await session.setViewport(vp.width, vp.height, vp.mobile);
      await openSubScene("lp0631");
      await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0631-plana-box [data-message-id="plana-agy"]'))`, { timeoutMs: 3000 });

      const domCheck = await session.cdp.eval(`(() => {
        const agy = document.querySelector('#lp0631-plana-box [data-message-id="plana-agy"]');
        const agyPairs = Array.from(agy?.querySelectorAll('.user-question-reply') || []);
        const q1Style = agyPairs[1]?.querySelector('.user-reply-question') ? getComputedStyle(agyPairs[1].querySelector('.user-reply-question')) : null;
        const p1Entries = Array.from(agyPairs[1]?.querySelectorAll('.user-reply-entry') || []);

        const cl = document.querySelector('#lp0631-plana-box [data-message-id="plana-claude"]');
        const clImgs = Array.from(cl?.querySelectorAll('.user-attachments img') || []).map(img => img.getAttribute('src'));

        const cx = document.querySelector('#lp0631-codex-box [data-message-id="u-codex-q-mutual"]');
        const cxBubbleText = cx?.querySelector('.user-bubble')?.textContent || '';
        const cxDescs = Array.from(cx?.querySelectorAll('.user-reply-desc') || []).map(el => el.textContent?.trim());
        const cxHasTitleAttr = Array.from(cx?.querySelectorAll('.user-reply-question') || []).some(el => el.hasAttribute('title'));

        return {
          agyPairCount: agyPairs.length,
          p0PrefixBadge: agyPairs[0]?.querySelector('.question-rec-badge--prefix')?.textContent?.trim() || '',
          p0Label: agyPairs[0]?.querySelector('.question-option-label-text')?.textContent?.trim() || '',
          p1WhiteSpace: q1Style?.whiteSpace || '',
          p1EntryCount: p1Entries.length,
          p1FirstHasDot: Boolean(p1Entries[0]?.querySelector('.user-reply-multi-dot')),
          p1FirstLabel: p1Entries[0]?.querySelector('.question-option-label-text')?.textContent?.trim() || '',
          p1SecondLabel: p1Entries[1]?.querySelector('.question-option-label-text')?.textContent?.trim() || '',
          p1NoteTag: p1Entries[2]?.querySelector('.user-reply-note-tag')?.textContent?.trim() || '',
          p1NoteText: p1Entries[2]?.querySelector('.question-option-label-text')?.textContent?.trim() || '',
          p2Unanswered: agyPairs[2]?.querySelector('.user-reply-answer.unanswered')?.textContent?.trim() || '',
          clHeaderTag: cl?.querySelector('.user-reply-header-tag')?.textContent?.trim() || '',
          clQuestionText: cl?.querySelector('.user-reply-question-text')?.textContent?.trim() || '',
          clImgCount: clImgs.length,
          clImgHasInline: clImgs.some(s => String(s || '').startsWith('inline:')),
          cxHasRawText: cxBubbleText.includes('不应同时显示的裸原始文本'),
          cxDescs,
          cxHasTitleAttr,
        };
      })()`);

      assert.equal(domCheck.agyPairCount, 3, `${vp.label} AGY 应渲染 3 题`);
      assert.equal(domCheck.p0PrefixBadge, "推荐", `${vp.label} 前置推荐徽标须存在`);
      assert.equal(domCheck.p0Label, "原生 ES Module");
      assert.notEqual(domCheck.p1WhiteSpace, "nowrap", `${vp.label} 方案 A 长题干必须自然折行`);
      assert.equal(domCheck.p1EntryCount, 3, `${vp.label} 含内部逗号的多选 + 自由补充须拆为 3 项`);
      assert.equal(domCheck.p1FirstHasDot, true);
      assert.equal(domCheck.p1FirstLabel, "保留原 DOM 复用, 避免打断 hover", "选项内逗号不得误拆");
      assert.equal(domCheck.p1SecondLabel, "启用 320ms 空窗宽限");
      assert.equal(domCheck.p1NoteTag, "补充");
      assert.equal(domCheck.p1NoteText, "补测窄屏");
      assert.equal(domCheck.p2Unanswered, "未回答");
      assert.equal(domCheck.clHeaderTag, "交互策略");
      assert.equal(domCheck.clQuestionText, "空窗如何处理？");
      assert.equal(domCheck.clImgCount, 1, `${vp.label} 未注册的 inline:missing-pic 截图必须被过滤不生成破图`);
      assert.equal(domCheck.clImgHasInline, false, `${vp.label} 不得向 <img> 透传未解析的 inline: 协议`);
      assert.equal(domCheck.cxHasRawText, false, `${vp.label} 存在 questionReplies 时必须与 Markdown 正文互斥`);
      assert.deepEqual(domCheck.cxDescs, ["不执行推送与安装包构建"], "仅单行选项拆出 .user-reply-desc，多行自由输入不误拆");
      assert.equal(domCheck.cxHasTitleAttr, false, "题干不得设置冗余原生 title");
    }
  });
});

describe("LPK-conv-tool-p1-01", () => {
  let session = null;

  const openSubScene = async subScene => {
    await session.cdp.eval(`window.__convDom.setScene("lpk-conv-tool-p1-01")`);
    await waitForPageCondition(session.cdp, `Boolean(window.__lpkConvToolP101)`, { timeoutMs: 6000 });
    await session.cdp.eval(`window.__lpkConvToolP101.setSubScene(${JSON.stringify(subScene)})`);
    await waitForPageCondition(session.cdp, `document.getElementById("lpk-conv-tool-p1-01-host")?.dataset.subScene === ${JSON.stringify(subScene)}`, {
      timeoutMs: 4000,
    });
  };

  before(async () => {
    session = await launchDomSuiteSession("elves-lpk-conv-tool-p1-01-");
  });

  after(async () => {
    await session?.close();
  });

  // 源自旧用例：scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:4023 & :4181
  test("LP-0028: 主面板 Codex 离线但传输与 AGY 在线时 SideSessionView 无崩溃续租与立即上报已读，断线释放租约并拦截已读，手机整页按自身后端判活", async () => {
    await openSubScene("lp0028");
    try {
      await session.cdp.eval(`window.__lpkConvToolP101.mountLp0028()`);
      // 在 /api/read/history 仍受控挂起在途（transcriptChecking=true）期间，显式打开含未读的 AGY 侧边必须已立即提交 markRead
      await waitForPageCondition(
        session.cdp,
        `(() => {
          const s = window.__lpkConvToolP101.getLp0028State();
          return (
            s.presenceCalls.length >= 1 &&
            s.historyRequestedCount >= 1 &&
            s.readMutates.length >= 1 &&
            s.syncStateCalls.some(c => c.tid === "antigravity-side-9" && c.patch?.unread === false && c.patch?.hasUnreadTurn === false)
          );
        })()`,
        { timeoutMs: 3000 },
      );
      const duringLoad = await session.cdp.eval(`({
        state: window.__lpkConvToolP101.getLp0028State(),
        runtimeErrors: window.__convDom.getRuntimeErrors(),
      })`);
      assert.deepEqual(duringLoad.runtimeErrors, [], "挂载 SideSessionView（内联 onSyncSideState）不得触发 React #185 或运行时异常");
      assert.equal(duringLoad.state.historyRequestedCount >= 1, true, "/api/read/history 必须已发起");
      assert.equal(duringLoad.state.historyResolvedCount, 0, "在途断言期间 /api/read/history 必须仍处于挂起未返回状态");
      assert.equal(duringLoad.state.presenceCalls.length, 1, "主面板 Codex 离线但传输与 AGY 在线时，AGY 侧边面板必须正常续租");
      assert.equal(duringLoad.state.presenceCalls[0].visible, true);
      assert.equal(duringLoad.state.presenceCalls[0].threadId, "antigravity-side-9");
      assert.equal(duringLoad.state.readMutates.length, 1, "主面板 Codex 离线但传输与 AGY 在线时，显式打开未读 AGY 侧边应立即上报 markRead");
      assert.equal(duringLoad.state.readMutates[0].reqPath, "/api/action/markRead");
      assert.equal(duringLoad.state.readMutates[0].body.threadId, "antigravity-side-9");
      assert.ok(
        duringLoad.state.syncStateCalls.some(c => c.tid === "antigravity-side-9" && c.patch?.unread === false && c.patch?.hasUnreadTurn === false),
        "markRead 成功后必须回调 onSyncSideState 同步清除侧边标签未读态",
      );

      // 放行受控 /api/read/history 门闩
      await session.cdp.eval(`window.__lpkConvToolP101.releaseLp0028History()`);
      await waitForPageCondition(session.cdp, `window.__lpkConvToolP101.getLp0028State().historyResolvedCount >= 1`, { timeoutMs: 3000 });

      // 传输层断线：立即释放租约（visible: false）
      await session.cdp.eval(`window.__lpkConvToolP101.setTransportOn(false)`);
      await waitForPageCondition(session.cdp, `window.__lpkConvToolP101.getLp0028State().presenceCalls.length >= 2`, { timeoutMs: 3000 });
      const afterDisconnect = await session.cdp.eval(`window.__lpkConvToolP101.getLp0028State()`);
      assert.equal(afterDisconnect.presenceCalls.length, 2, "传输层真正断线时，AGY 侧边面板应立即释放租约");
      assert.equal(afterDisconnect.presenceCalls[1].visible, false);

      // 手机/Android 整页侧边会话（syncMainSidePresence）：主连接在线但目标后端离线时必须释放租约
      const mobileCalls = await session.cdp.eval(`window.__lpkConvToolP101.runMainPresenceMobileCheck()`);
      assert.equal(mobileCalls.length, 2, "手机整页侧边在自身后端由在线转离线时应先后发出 visible:true 与 visible:false");
      assert.equal(mobileCalls[0].visible, true);
      assert.equal(mobileCalls[1].visible, false, "目标侧边自身后端离线时不得因主连接在线而维持租约");

      // 后端离线时 reloadThread 内部自动触发 reportThreadRead 必须被拦截
      const offlineCheck = await session.cdp.eval(`window.__lpkConvToolP101.runOfflineReloadReadCheck()`);
      assert.equal(offlineCheck.settled, true, "离线 reloadThread 必须完成 onSettled 结算");
      assert.ok(offlineCheck.reportCount >= 1, "离线 reloadThread 必须实际触发 reportThreadRead 守卫检查");
      assert.equal(
        offlineCheck.reportResults.every(res => res?.reported === false && res?.suppressed === true),
        true,
        "离线 reportThreadRead 必须显式返回 suppressed=true",
      );
      assert.equal(offlineCheck.mutates.length, 0, "侧边面板自身后端离线时，reloadThread 不得误发 /api/action/markRead");
    } finally {
      await session.cdp.eval(`window.__lpkConvToolP101?.releaseLp0028History?.()`).catch(() => {});
    }
  });

  // 源自旧用例：object-capabilities.test.mjs:980,1046,1240 & 15-streaming-scheduler-worker.case.mjs:189 & tool-output.js:215-348
  test("LP-0636: 延迟输出命令卡/通用卡预览与复制文案、无 onHydrate 连续重绘保滚动位、多 blob 补水与虚拟滚动重挂恢复在途 loading 禁用态", async () => {
    for (const vp of [
      { label: "桌面", width: 1280, height: 860, mobile: false },
      { label: "手机", width: 390, height: 844, mobile: true },
    ]) {
      await session.setViewport(vp.width, vp.height, vp.mobile);
      await openSubScene("lp0636");
      await session.cdp.eval(`window.__lpkConvToolP101.resetLp0636()`);
      await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0636-cmd-box .command-shell'))`, { timeoutMs: 3000 });

      // 1) CommandShellBlock 延迟态（outputTruncated=false）：标题、复制按钮 aria-label、复制正文、<pre> 展示 previewText 与 summaryText
      const copyAria = await session.cdp.eval(`(() => {
        const copyBtn = document.querySelector('#lp0636-cmd-box .command-shell .command-shell-copy');
        const label = copyBtn?.getAttribute('aria-label') || '';
        copyBtn?.click();
        return label;
      })()`);
      await waitForPageCondition(session.cdp, `window.__lpkConvToolP101.getLp0636Logs().copied.length >= 1`, { timeoutMs: 2500 });
      const cmdCheck = await session.cdp.eval(`(() => {
        const box = document.querySelector('#lp0636-cmd-box .command-shell');
        const title = box.querySelector('.command-shell-title span')?.textContent?.trim() || '';
        const preText = box.querySelector('pre.command-output')?.textContent || '';
        const summaryText = box.querySelector('.tool-result-empty')?.textContent?.trim() || '';
        const genBox = document.querySelector('#lp0636-generic-box .generic-tool-body');
        const genMode = genBox?.getAttribute('data-output-mode') || '';
        const genPreText = genBox?.querySelector('pre.tool-output')?.textContent || '';
        const genSummary = genBox?.querySelector('.tool-result-empty')?.textContent?.trim() || '';
        const genBtnCount = genBox?.querySelectorAll('button').length || 0;
        return {
          mode: box.getAttribute('data-output-mode') || '',
          title,
          copyAria: ${JSON.stringify(copyAria)},
          copied: window.__lpkConvToolP101.getLp0636Logs().copied,
          preText,
          summaryText,
          genMode,
          genPreText,
          genSummary,
          genBtnCount,
        };
      })()`);
      assert.equal(cmdCheck.mode, "deferred", `${vp.label}: 命令延迟卡必须标 data-output-mode="deferred"`);
      assert.equal(cmdCheck.title, "Shell · 输出已截取", `${vp.label}: 命令延迟态顶栏必须显示“Shell · 输出已截取”`);
      assert.equal(cmdCheck.copyAria, "复制已显示的命令输出", `${vp.label}: 延迟态即使 outputTruncated=false 复制按钮也必须是“复制已显示的命令输出”`);
      assert.match(cmdCheck.copied[0] || "", /^\$ cargo test --lib\nrunning 120 tests\ntest ok/, `${vp.label}: 点击复制必须复制 "$ cmd\\npreviewText"`);
      assert.match(cmdCheck.preText, /\$ cargo test --lib/, `${vp.label}: <pre> 必须展示命令提示符`);
      assert.match(cmdCheck.preText, /running 120 tests\ntest ok/, `${vp.label}: <pre> 必须展示 previewText`);
      assert.match(cmdCheck.summaryText, /64\.0 KB/, `${vp.label}: 下方必须展示 summaryText`);
      assert.equal(cmdCheck.genMode, "deferred", `${vp.label}: 通用工具无 onHydrate 延迟态也必须标 deferred`);
      assert.match(cmdCheck.genPreText, /generic deferred preview line 1/, `${vp.label}: 通用工具延迟态 <pre> 必须展示 previewText`);
      assert.equal(cmdCheck.genSummary, "完整输出已延迟存储（128.0 KB）", `${vp.label}: 无 onHydrate 时摘要不得含“点击加载完整内容”`);
      assert.equal(cmdCheck.genBtnCount, 0, `${vp.label}: 无 onHydrate 时不得渲染补水按钮`);

      // 2) C8-0034：无 onHydrate 连续重绘保持同一 <pre> 节点与 scrollTop，且不展示误导文案与按钮
      await session.cdp.eval(`window.__lpkConvToolP101.setCmdHydrateOn(false)`);
      await waitForPageCondition(session.cdp, `!document.querySelector('#lp0636-cmd-box .command-shell button:not(.command-shell-copy)')`, { timeoutMs: 2000 });
      const reuseBase = await session.cdp.eval(`(() => {
        const pre = document.querySelector('#lp0636-cmd-box pre.command-output');
        window.__lp0636PreRef = pre;
        pre.scrollTop = 40;
        const tick = Number(document.getElementById('lpk-conv-tool-p1-01-host')?.dataset.tick || 0);
        return { topBefore: pre.scrollTop, tick };
      })()`);
      await session.cdp.eval(`window.__lpkConvToolP101.bumpRerender()`);
      await waitForPageCondition(session.cdp, `Number(document.getElementById('lpk-conv-tool-p1-01-host')?.dataset.tick || 0) >= ${reuseBase.tick + 1}`, {
        timeoutMs: 2000,
      });
      await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      await session.cdp.eval(`window.__lpkConvToolP101.bumpRerender()`);
      await waitForPageCondition(session.cdp, `Number(document.getElementById('lpk-conv-tool-p1-01-host')?.dataset.tick || 0) >= ${reuseBase.tick + 2}`, {
        timeoutMs: 2000,
      });
      await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const reuseCheck = await session.cdp.eval(`(() => {
        const preAfter = document.querySelector('#lp0636-cmd-box pre.command-output');
        const summary = document.querySelector('#lp0636-cmd-box .tool-result-empty')?.textContent?.trim() || '';
        return {
          sameNode: preAfter === window.__lp0636PreRef,
          topBefore: ${reuseBase.topBefore},
          topAfter: preAfter?.scrollTop ?? -1,
          summary,
        };
      })()`);
      assert.equal(reuseCheck.sameNode, true, `${vp.label}: 无 onHydrate 连续重绘必须复用同一 <pre>`);
      assert.equal(reuseCheck.topAfter, reuseCheck.topBefore, `${vp.label}: 无 onHydrate 连续重绘不得重置滚动位置`);
      assert.equal(reuseCheck.summary, "完整输出已延迟存储（64.0 KB）", `${vp.label}: 无 onHydrate 时命令延迟摘要不得含“点击加载完整内容”`);

      // 3) 虚拟列表卸载重挂：CommandShellBlock 与 ToolCallDetailCard 均通过 pendingHydrationLookup 自动恢复“正在加载完整输出...”禁用态并防重复请求
      await session.cdp.eval(`window.__lpkConvToolP101.setCmdHydrateOn(true)`);
      await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0636-cmd-box .command-shell button:not(.command-shell-copy)'))`, {
        timeoutMs: 2000,
      });
      await session.cdp.eval(`(() => {
        const cmdBtn = document.querySelector('#lp0636-cmd-box .command-shell button:not(.command-shell-copy)');
        const cardBtn = document.querySelector('#lp0636-card-box [data-role="tool-call-deferred-stub"] button');
        cmdBtn.click();
        cardBtn.click();
      })()`);
      await waitForPageCondition(
        session.cdp,
        `window.__lpkConvToolP101.getLp0636Logs().hydrateCalls.length === 2 &&
         Boolean(document.querySelector('#lp0636-cmd-box .command-shell')?.classList.contains('tool-hydrate-loading')) &&
         Boolean(document.querySelector('#lp0636-card-box [data-role="tool-call-detail-card"]')?.classList.contains('tool-hydrate-loading'))`,
        { timeoutMs: 2500 },
      );
      // 模拟虚拟列表滑出卸载后再滑回重挂
      await session.cdp.eval(`(() => {
        window.__lpkConvToolP101.setCmdMounted(false);
        window.__lpkConvToolP101.setCardMounted(false);
      })()`);
      await waitForPageCondition(
        session.cdp,
        `!document.querySelector('#lp0636-cmd-box .command-shell') && !document.querySelector('#lp0636-card-box [data-role="tool-call-detail-card"]')`,
        { timeoutMs: 2500 },
      );
      await session.cdp.eval(`(() => {
        window.__lpkConvToolP101.setCmdMounted(true);
        window.__lpkConvToolP101.setCardMounted(true);
      })()`);
      await waitForPageCondition(
        session.cdp,
        `Boolean(document.querySelector('#lp0636-cmd-box .command-shell')) && Boolean(document.querySelector('#lp0636-card-box [data-role="tool-call-detail-card"]'))`,
        { timeoutMs: 2500 },
      );
      const remountMid = await session.cdp.eval(`(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const cmdShell = document.querySelector('#lp0636-cmd-box .command-shell');
        const cmdBtn2 = cmdShell?.querySelector('button:not(.command-shell-copy)');
        const cardEl = document.querySelector('#lp0636-card-box [data-role="tool-call-detail-card"]');
        const cardBtn2 = cardEl?.querySelector('[data-role="tool-call-deferred-stub"] button');
        const cardPreCount = cardEl?.querySelectorAll('pre').length || 0;
        const cmdLoading = cmdShell?.classList.contains('tool-hydrate-loading') || false;
        const cmdDisabled = cmdBtn2?.disabled || false;
        const cmdText = cmdBtn2?.textContent?.trim() || '';
        const cardLoading = cardEl?.classList.contains('tool-hydrate-loading') || false;
        const cardDisabled = cardBtn2?.disabled || false;
        const cardText = cardBtn2?.textContent?.trim() || '';
        cmdBtn2?.click();
        cardBtn2?.click();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const callsAfterRemountClick = window.__lpkConvToolP101.getLp0636Logs().hydrateCalls.length;
        window.__lpkConvToolP101.resolvePendingBlob("blob-cmd-lp0636");
        window.__lpkConvToolP101.rejectPendingBlob("blob-card-lp0636", "重挂后错误透传");
        return {
          cmdLoading,
          cmdDisabled,
          cmdText,
          cardLoading,
          cardDisabled,
          cardText,
          cardPreCount,
          callsAfterRemountClick,
        };
      })()`);
      await waitForPageCondition(
        session.cdp,
        `!document.querySelector('#lp0636-cmd-box .command-shell')?.classList.contains('tool-hydrate-loading') &&
         Boolean(document.querySelector('#lp0636-card-box .tool-hydrate-error')?.textContent?.trim())`,
        { timeoutMs: 2500 },
      );
      const remountFinal = await session.cdp.eval(`(() => ({
        cmdLoadingAfterResolve: document.querySelector('#lp0636-cmd-box .command-shell')?.classList.contains('tool-hydrate-loading') || false,
        cardErrAfterReject: document.querySelector('#lp0636-card-box .tool-hydrate-error')?.textContent?.trim() || '',
      }))()`);
      const remountCheck = { ...remountMid, ...remountFinal };
      assert.equal(remountCheck.cmdLoading, true, `${vp.label}: CommandShellBlock 重挂后必须恢复 .tool-hydrate-loading`);
      assert.equal(remountCheck.cmdDisabled, true, `${vp.label}: CommandShellBlock 重挂后按钮必须禁用`);
      assert.equal(remountCheck.cmdText, "正在加载完整输出...", `${vp.label}: CommandShellBlock 重挂后按钮文案必须恢复`);
      assert.equal(remountCheck.cardLoading, true, `${vp.label}: ToolCallDetailCard 重挂后必须恢复 .tool-hydrate-loading`);
      assert.equal(remountCheck.cardDisabled, true, `${vp.label}: ToolCallDetailCard 重挂后按钮必须禁用`);
      assert.equal(remountCheck.cardText, "正在加载完整输出...", `${vp.label}: ToolCallDetailCard 重挂后按钮文案必须恢复`);
      assert.equal(remountCheck.cardPreCount, 1, `${vp.label}: 命令类 ToolCallDetailCard 延迟态只应渲染 1 个 <pre>，不得重复渲染预览`);
      assert.equal(remountCheck.callsAfterRemountClick, 2, `${vp.label}: 重挂后点击不得触发重复并发补水请求`);
      assert.equal(remountCheck.cmdLoadingAfterResolve, false, `${vp.label}: 在途请求 resolve 后重挂组件必须解除 loading`);
      assert.equal(remountCheck.cardErrAfterReject, "加载完整输出失败：重挂后错误透传", `${vp.label}: 在途请求 reject 后重挂组件必须呈现错误提示`);
    }

    // 4) conversationController 多 blob 补水与 getPendingHydration 查询
    const multiBlob = await session.cdp.eval(`window.__lpkConvToolP101.runMultiBlobHydrateCheck()`);
    assert.deepEqual(multiBlob.fetchedBlobs.sort(), ["blob-fc-1", "blob-fc-2"], "多 blob fileChange 存根必须经 describeToolOutputPipeline 全部补水");
    assert.equal(multiBlob.pendingByFirst, true, "在途补水期间 getPendingHydration 必须命中首 blob");
    assert.equal(multiBlob.pendingBySecond, true, "在途补水期间 getPendingHydration 必须命中其余同批 blob");
    assert.equal(multiBlob.hydrated, true);
    assert.deepEqual([...(multiBlob.hydratedBlobIds || [])].sort(), ["blob-fc-1", "blob-fc-2"]);
    assert.equal(multiBlob.diffA, "@@ a @@\n+const a = 1;\n");
    assert.equal(multiBlob.diffB, "@@ b @@\n+const b = 2;\n");
  });
});

describe("LPK-p0-dom-catalog-01", () => {
  let session = null;

  const openSub = async sub => {
    await session.cdp.eval(`window.__convDom.setScene("lpk-p0-dom-catalog-01")`);
    await waitForPageCondition(session.cdp, `Boolean(window.__lpkP0Dom01)`, { timeoutMs: 8000 });
    await session.cdp.eval(`window.__lpkP0Dom01.setSub(${JSON.stringify(sub)})`);
    await waitForPageCondition(session.cdp, `document.getElementById("lpk-p0-dom-01-host")?.dataset.sub === ${JSON.stringify(sub)}`, {
      timeoutMs: 4000,
    });
  };

  before(async () => {
    session = await launchDomSuiteSession("elves-lpk-p0-dom-catalog-01-");
  });

  after(async () => {
    await session?.close();
  });

  // 源自旧用例：scripts/conversation-pane-dom.test.mjs:3885 (C2-0016) & :3992 (C2-0017)
  test("LP-0085 (OPT-001): 切实例秒显已有目录且 Claude 可发；软失效保留缓存、58分钟磁盘缓存后台静默刷新、冷实例全程显示“正在读取模型…”绝不出现“模型信息暂不可用”", async () => {
    await openSub("opt001");
    await session.cdp.eval(`window.__lpkP0Dom01.clearOptLogs(); window.__lpkP0Dom01.setOptDelay(0);`);

    // 1) 首次切入 Claude 加载并落盘，切 Codex 再切回 Claude（网络慢 3s）须 <1500ms 秒显、零多余请求、可发送
    await session.cdp.eval(`window.__lpkP0Dom01.syncOptInstance("claude", "claude:wsl:test")`);
    await waitForPageCondition(
      session.cdp,
      `(document.querySelector('#lp0085-opt001-pane button[aria-haspopup="menu"][aria-label*="模型"], #lp0085-opt001-pane .composer-model-btn')?.textContent || '').includes('Claude Opus X')`,
      { timeoutMs: 4000 },
    );
    await session.cdp.eval(`window.__lpkP0Dom01.syncOptInstance("codex", "codex:local")`);
    await waitForPageCondition(
      session.cdp,
      `(document.querySelector('#lp0085-opt001-pane button[aria-haspopup="menu"][aria-label*="模型"], #lp0085-opt001-pane .composer-model-btn')?.textContent || '').includes('GPT-5.4')`,
      { timeoutMs: 4000 },
    );

    const claudeBefore = await session.cdp.eval(`window.__lpkP0Dom01.getOptState().reqs.filter(r => r.backend === "claude").length`);
    await session.cdp.eval(`window.__lpkP0Dom01.setOptDelay(3000)`);
    const t0 = Date.now();
    await session.cdp.eval(`window.__lpkP0Dom01.syncOptInstance("claude", "claude:wsl:test")`);
    await waitForPageCondition(
      session.cdp,
      `(document.querySelector('#lp0085-opt001-pane button[aria-haspopup="menu"][aria-label*="模型"], #lp0085-opt001-pane .composer-model-btn')?.textContent || '').includes('Claude Opus X')`,
      { timeoutMs: 1500 },
    );
    assert.ok(Date.now() - t0 < 1500, "切回已缓存 Claude 实例应 <1500ms 秒显已有模型");
    const claudeAfter = await session.cdp.eval(`window.__lpkP0Dom01.getOptState().reqs.filter(r => r.backend === "claude").length`);
    assert.equal(claudeAfter, claudeBefore, "已有新鲜目录时切回实例不得重复请求模型目录");

    // 1b) C2-0016: 已有目录期间模型菜单直接列出模型且无加载占位；Claude 新会话输入后立即可发送
    await session.cdp.eval(
      `document.querySelector('#lp0085-opt001-pane button[aria-haspopup="menu"][aria-label*="模型"], #lp0085-opt001-pane .composer-model-btn')?.click()`,
    );
    await waitForPageCondition(
      session.cdp,
      `Boolean(document.querySelector('[role="menu"], .elves-menu-popup')) && (document.querySelector('[role="menu"], .elves-menu-popup')?.textContent || '').includes('Claude Opus X')`,
      { timeoutMs: 2500 },
    );
    const optMenu = await session.cdp.eval(`(() => {
      const m = document.querySelector('[role="menu"], .elves-menu-popup');
      return { text: m?.textContent || '', hasLoadingPlaceholder: (m?.textContent || '').includes('正在读取可用模型') };
    })()`);
    assert.equal(optMenu.hasLoadingPlaceholder, false, "C2-0016: 已有目录时菜单不得显示加载占位");
    await session.cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await session.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await session.cdp.eval(`(() => {
      const ta = document.querySelector('#lp0085-opt001-pane textarea');
      if (ta) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(ta, 'OPT-001 验收消息');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`);
    await waitForPageCondition(session.cdp, `document.querySelector('#lp0085-opt001-pane button.send-button')?.disabled === false`, { timeoutMs: 1500 });

    // 2) 服务换代软失效 invalidateModelCatalog(null, false) 必须保留内存缓存并仅标 needsRevalidate=true，不得清空缓存
    await session.cdp.eval(`window.__lpkP0Dom01.softInvalidateOpt()`);
    const afterSoft = await session.cdp.eval(`window.__lpkP0Dom01.getOptState()`);
    assert.ok(afterSoft.peeked && afterSoft.peeked.models.length > 0, "软失效(hard=false)必须保留已有模型目录供界面立即可用");
    assert.equal(afterSoft.peeked.needsRevalidate, true, "软失效(hard=false)应仅标记 needsRevalidate=true 等待后台静默核对");

    // 3) 模拟重启后冷内存 + 58 分钟（>55 分钟仍在 7 天兜底期）Antigravity 磁盘缓存：立即水合展示并后台静默刷新，绝不闪“模型信息暂不可用”
    await session.cdp.eval(`(() => {
      window.__lpkP0Dom01.setOptDelay(350);
      window.__lpkP0Dom01.setOptDiskRecord("antigravity:local", {
        version: 8,
        loadedAt: Date.now() - 58 * 60 * 1000,
        models: [{ id: "gemini-4-neon", model: "gemini-4-neon", displayName: "Gemini 4 Neon", supportedReasoningEfforts: [{ reasoningEffort: "high", label: "High" }, { reasoningEffort: "xhigh", label: "XHigh" }] }],
        defaults: { model: "gemini-4-neon", reasoningEffort: "xhigh" }
      });
      window.__lpkP0Dom01.resetOptMemoryOnly();
      window.__lpkP0Dom01.clearOptLogs();
    })()`);
    await waitForPageCondition(session.cdp, `window.__lpkP0Dom01.getOptState().models.length === 0`, { timeoutMs: 2000 });
    await session.cdp.eval(`(() => {
      window.__optLabels = [];
      const host = document.getElementById("lp0085-opt001-pane");
      window.__optMo = new MutationObserver(() => {
        const btn = host?.querySelector('button[aria-haspopup="menu"][aria-label*="模型"], .composer-model-btn');
        if (btn) window.__optLabels.push((btn.textContent || "").trim());
      });
      if (host) window.__optMo.observe(host, { childList: true, subtree: true, characterData: true });
    })()`);
    const staleT0 = Date.now();
    await session.cdp.eval(`window.__lpkP0Dom01.syncOptInstance("antigravity", "antigravity:local")`);
    await waitForPageCondition(
      session.cdp,
      `(document.querySelector('#lp0085-opt001-pane button[aria-haspopup="menu"][aria-label*="模型"], #lp0085-opt001-pane .composer-model-btn')?.textContent || '').includes('Gemini 4 Neon')`,
      { timeoutMs: 1000 },
    );
    assert.ok(Date.now() - staleT0 < 1000, "58 分钟历史磁盘缓存应立即水合展示，不得等待后台刷新");
    await waitForPageCondition(session.cdp, `window.__lpkP0Dom01.getOptState().reqs.some(r => r.backend === "antigravity")`, { timeoutMs: 2500 });
    const staleLabels = await session.cdp.eval(`window.__optLabels.slice()`);
    assert.ok(
      !staleLabels.some(t => t.includes("模型信息暂不可用")),
      `58 分钟缓存重启恢复期间绝不得出现“模型信息暂不可用”，实际：${JSON.stringify(staleLabels)}`,
    );

    // 4) 切到从未缓存过的冷实例（350ms 延迟）：同步在途期间 readModelCatalogForInstance.promise 非空且按钮显示“正在读取模型…”，绝不出现“模型信息暂不可用”
    await session.cdp.eval(`(() => { window.__optLabels = []; window.__lpkP0Dom01.setOptDelay(450); })()`);
    await session.cdp.eval(`window.__lpkP0Dom01.syncOptInstance("claude", "claude:wsl:cold")`);
    const midFlight = await session.cdp.eval(`(() => {
      const st = window.__lpkP0Dom01.getOptState();
      const btn = document.querySelector('#lp0085-opt001-pane button[aria-haspopup="menu"][aria-label*="模型"], #lp0085-opt001-pane .composer-model-btn');
      return {
        hasProtoPromise: Boolean(st.protoEntry?.promise),
        btnText: (btn?.textContent || "").trim(),
      };
    })()`);
    assert.equal(midFlight.hasProtoPromise, true, "冷实例加载在途期间 protocol options-state entry.promise 必须同步非空，供 PromptComposer 感知 modelsLoading");
    assert.match(midFlight.btnText, /正在读取模型/, `冷实例首次加载在途期间按钮应显示“正在读取模型…”，实际：${midFlight.btnText}`);
    await waitForPageCondition(
      session.cdp,
      `(document.querySelector('#lp0085-opt001-pane button[aria-haspopup="menu"][aria-label*="模型"], #lp0085-opt001-pane .composer-model-btn')?.textContent || '').includes('Claude Sonnet Cold')`,
      { timeoutMs: 3000 },
    );
    const coldLabels = await session.cdp.eval(`(() => { window.__optMo?.disconnect(); return window.__optLabels.slice(); })()`);
    assert.ok(!coldLabels.some(t => t.includes("模型信息暂不可用")), `冷实例加载全程绝不得出现“模型信息暂不可用”，实际：${JSON.stringify(coldLabels)}`);
  });

  // 源自旧用例：scripts/conversation-pane-dom.test.mjs:5357,5390,5408,5417,5430 (C2-0023 ~ C2-0027)
  test("LP-0085 (DateTimePicker): 预设上下限与列排布、快捷项/时分实时更新+Esc 撤销回焦、确认保留回焦、仅日期 32px 选日即确认、日期范围 40px 反选排序与 Esc 恢复", async () => {
    const pressEsc = async () => {
      await session.cdp.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      });
      await session.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    };

    await openSub("datetime");
    // C2-0023：预设遵守上下限、根与图标同步 aria-expanded="true"、时间与确定位于日历列内且无原生 <select>/冗余文案
    await session.cdp.eval(`document.querySelector('#lp0085-picker button[aria-haspopup="dialog"]')?.click()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[role="dialog"][aria-label="选择日期与时间"]'))`, { timeoutMs: 3000 });
    const layout = await session.cdp.eval(`(() => {
      const root = document.getElementById("lp0085-picker");
      const iconBtn = root?.querySelector('button[aria-haspopup="dialog"]');
      const dlg = document.querySelector('[role="dialog"][aria-label="选择日期与时间"]');
      const presets = dlg?.querySelector('[data-datetime-presets="true"]');
      const calCol = presets?.nextElementSibling;
      const calGrid = calCol?.firstElementChild;
      const footer = calCol?.lastElementChild;
      const confirmBtn = footer?.querySelector('button[aria-label="确定选择的时间"]');
      const hourTrigger = footer?.querySelector('button[aria-label="选择小时"]');
      const minTrigger = footer?.querySelector('button[aria-label="选择分钟"]');
      return {
        expanded: [root?.getAttribute("aria-expanded"), iconBtn?.getAttribute("aria-expanded")],
        inside: Boolean(
          presets && calGrid && footer && confirmBtn &&
          presets.getBoundingClientRect().right <= calGrid.getBoundingClientRect().left + 1 &&
          Math.abs(footer.offsetWidth - calGrid.offsetWidth) <= 1 &&
          footer.contains(confirmBtn)
        ),
        extra: Boolean(dlg?.querySelector("select")) || /快捷选择|可选范围|UTC\\+/.test(dlg?.textContent || ""),
        presetDisabled: [...(presets?.querySelectorAll("button") || [])].map(b => b.disabled),
        hasTimeControls: Boolean(hourTrigger && minTrigger),
        confirmText: confirmBtn?.textContent?.trim() || "",
      };
    })()`);
    assert.deepEqual(layout.expanded, ["true", "true"], "C2-0023: icon 模式根容器与日历图标按钮展开时均须设置 aria-expanded=true");
    assert.equal(layout.inside, true, "C2-0023: 快捷列应在日历左侧，底栏与日历等宽且包含确定按钮");
    assert.equal(layout.extra, false, "C2-0023: 不得含原生 <select> 或快捷选择/可选范围/UTC+ 冗余文案");
    assert.deepEqual(layout.presetDisabled, [false, true], "C2-0023: 合法预设启用，超范围预设必须禁用");
    assert.equal(layout.hasTimeControls, true);
    assert.equal(layout.confirmText, "确定");

    // 用户要求（2026-12-22）与 DESIGN.md 第 43.1 条：日期格彼此紧挨，悬停须用底色标出当前指向的日期；已选、禁用日期不响应悬停
    // 运行环境可能没有鼠标设备（悬停样式包在 @media (hover: hover) 内），按实际能力断言：支持悬停则必须有底色，不支持则不得出现
    const supportsHover = await session.cdp.eval(`matchMedia("(hover: hover)").matches`);
    const readDayBackground = async (date, hovered) => {
      const point = await session.cdp.eval(`(() => {
        const r = document.querySelector('[role="dialog"] button[data-date="${date}"]').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...(hovered ? point : { x: 1, y: 1 }), button: "none" });
      return session.cdp.eval(`(async () => {
        const el = document.querySelector('[role="dialog"] button[data-date="${date}"]');
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        await Promise.all(el.getAnimations().map(a => a.finished.catch(() => {})));
        return getComputedStyle(el).backgroundColor;
      })()`);
    };
    const dayHover = {};
    for (const [key, date] of Object.entries({ selected: "2026-12-01", available: "2026-12-02", disabled: "2026-12-03" })) {
      dayHover[key] = [await readDayBackground(date, false), await readDayBackground(date, true)];
    }
    assert.equal(dayHover.available[0], "rgba(0, 0, 0, 0)", "未选日期静止时不应有底色");
    assert.equal(dayHover.available[1] !== dayHover.available[0], supportsHover, "未选且可选的日期悬停时必须用底色标出（无悬停能力的设备不显示）");
    assert.equal(dayHover.selected[1], dayHover.selected[0], "已选日期悬停时必须保持选中底色");
    assert.equal(dayHover.disabled[1], dayHover.disabled[0], "禁用日期不得响应悬停");
    await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, button: "none" });

    // C2-0024：快捷项和时分下拉实时更新，Esc 撤销并回焦图标按钮
    await pressEsc();
    await waitForPageCondition(session.cdp, `!document.querySelector('[role="dialog"][aria-label="选择日期与时间"]')`, { timeoutMs: 2000 });
    await session.cdp.eval(`window.__lpkP0Dom01.setDtVal("2026-12-01T09:45")`);
    await session.cdp.eval(`document.querySelector('#lp0085-picker button[aria-haspopup="dialog"]')?.click()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[role="dialog"][aria-label="选择日期与时间"]'))`, { timeoutMs: 2000 });
    await session.cdp.eval(`document.querySelector('[data-datetime-presets="true"] button')?.click()`);
    await waitForPageCondition(session.cdp, `document.querySelector('#lp0085-picker input')?.value === "2026-12-01 10:00"`, { timeoutMs: 2000 });
    await session.cdp.eval(`document.querySelector('[role="dialog"] button[aria-label="选择小时"]')?.click()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[data-datetime-time-popup="true"]'))`, { timeoutMs: 2000 });
    const popupWidth = await session.cdp.eval(`Math.round(document.querySelector('[data-datetime-time-popup="true"]')?.getBoundingClientRect().width || 0)`);
    assert.equal(popupWidth, 96, "C2-0023: 时分下拉弹层宽度应为 96px");
    await session.cdp.eval(`(() => {
      const opt = [...document.querySelectorAll('[data-datetime-time-popup="true"] [role="option"]')].find(n => (n.textContent || "").includes("14 时"));
      opt?.click();
    })()`);
    await waitForPageCondition(session.cdp, `document.querySelector('#lp0085-picker input')?.value === "2026-12-01 14:00"`, { timeoutMs: 2000 });
    await pressEsc();
    await waitForPageCondition(session.cdp, `!document.querySelector('[role="dialog"][aria-label="选择日期与时间"]')`, { timeoutMs: 2000 });
    const afterEsc = await session.cdp.eval(`(() => ({
      inputVal: document.querySelector('#lp0085-picker input')?.value || "",
      focusedIcon: document.activeElement === document.querySelector('#lp0085-picker button[aria-haspopup="dialog"]'),
    }))()`);
    assert.equal(afterEsc.inputVal, "2026-12-01 09:45", "C2-0024: 按 Esc 必须撤销未确认修改并恢复打开前原值");
    assert.equal(afterEsc.focusedIcon, true, "C2-0024: 按 Esc 关闭后必须回焦日历图标按钮");

    // C2-0025：确认保留已选时间并回焦图标
    await session.cdp.eval(`document.querySelector('#lp0085-picker button[aria-haspopup="dialog"]')?.click()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[role="dialog"][aria-label="选择日期与时间"]'))`, { timeoutMs: 2000 });
    await session.cdp.eval(`document.querySelector('[role="dialog"] button[aria-label="选择小时"]')?.click()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[data-datetime-time-popup="true"]'))`, { timeoutMs: 2000 });
    await session.cdp.eval(`(() => {
      const opt = [...document.querySelectorAll('[data-datetime-time-popup="true"] [role="option"]')].find(n => (n.textContent || "").includes("11 时"));
      opt?.click();
    })()`);
    await waitForPageCondition(session.cdp, `document.querySelector('#lp0085-picker input')?.value === "2026-12-01 11:45"`, { timeoutMs: 2000 });
    await session.cdp.eval(`document.querySelector('[role="dialog"] button[aria-label="确定选择的时间"]')?.click()`);
    await waitForPageCondition(session.cdp, `!document.querySelector('[role="dialog"][aria-label="选择日期与时间"]')`, { timeoutMs: 2000 });
    const afterConfirm = await session.cdp.eval(`(() => ({
      inputVal: document.querySelector('#lp0085-picker input')?.value || "",
      focusedIcon: document.activeElement === document.querySelector('#lp0085-picker button[aria-haspopup="dialog"]'),
    }))()`);
    assert.equal(afterConfirm.inputVal, "2026-12-01 11:45", "C2-0025: 点击确定后必须保留已选时间");
    assert.equal(afterConfirm.focusedIcon, true, "C2-0025: 点击确定关闭后必须回焦图标按钮");

    // C2-0026：仅日期时整块打开（32px），无快捷栏和时间底栏，选日即确认并关闭回焦
    await session.cdp.eval(`window.__lpkP0Dom01.setDtMode("date")`);
    await waitForPageCondition(session.cdp, `document.getElementById("lp0085-picker")?.dataset.triggerMode === "trigger"`, { timeoutMs: 2000 });
    const dateTriggerInfo = await session.cdp.eval(`(() => {
      const el = document.getElementById("lp0085-picker");
      return { tag: el?.tagName, height: el?.offsetHeight, mode: el?.dataset.triggerMode, hasInput: Boolean(el?.querySelector("input")) };
    })()`);
    assert.deepEqual(dateTriggerInfo, { tag: "BUTTON", height: 32, mode: "trigger", hasInput: false }, "C2-0026: 仅日期紧凑 sm 触发器应为 32px 整块按钮");
    await session.cdp.eval(`document.getElementById("lp0085-picker")?.click()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[role="dialog"][aria-label="选择日期"]'))`, { timeoutMs: 2000 });
    const dateNoExtra = await session.cdp.eval(`(() => {
      const dlg = document.querySelector('[role="dialog"][aria-label="选择日期"]');
      return !dlg?.querySelector('[data-datetime-presets="true"]') && !dlg?.querySelector('button[aria-label="确定选择的时间"]');
    })()`);
    assert.equal(dateNoExtra, true, "C2-0026: 仅日期无预设时不得渲染快捷栏与时间底栏");
    await session.cdp.eval(`document.querySelector('[role="dialog"] button[data-date="2026-12-15"]')?.click()`);
    await waitForPageCondition(session.cdp, `!document.querySelector('[role="dialog"][aria-label="选择日期"]')`, { timeoutMs: 2000 });
    const afterDatePick = await session.cdp.eval(`(() => ({
      text: document.getElementById("lp0085-picker")?.textContent?.trim() || "",
      focused: document.activeElement === document.getElementById("lp0085-picker"),
    }))()`);
    assert.equal(afterDatePick.text, "2026-12-15", "C2-0026: 仅日期选日即确认");
    assert.equal(afterDatePick.focused, true, "C2-0026: 仅日期选日关闭后必须回焦触发器");

    // C2-0027：日期范围（40px）预设高亮，反选自动排序，Esc 恢复空范围并回焦
    await session.cdp.eval(`window.__lpkP0Dom01.setDtMode("date-range")`);
    await waitForPageCondition(session.cdp, `document.getElementById("lp0085-picker")?.offsetHeight === 40`, { timeoutMs: 2000 });
    await session.cdp.eval(`document.getElementById("lp0085-picker")?.click()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[role="dialog"][aria-label="选择日期范围"]'))`, { timeoutMs: 2000 });
    await session.cdp.eval(`document.querySelector('[data-datetime-presets="true"] button')?.click()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[role="dialog"] button[data-in-range="true"]'))`, { timeoutMs: 2000 });
    const [dec5, dec8, dec10, dec12] = await session.cdp.eval(`[5, 8, 10, 12].map(d => new Date(2026, 11, d).getTime())`);
    const afterPreset = await session.cdp.eval(`window.__lpkP0Dom01.getDtState().range`);
    assert.deepEqual(afterPreset, { start: dec5, end: dec12 }, "C2-0027: 点击范围预设应立即同步范围并高亮区间");
    const inRangeRest = await readDayBackground("2026-12-08", false);
    assert.notEqual(inRangeRest, "rgba(0, 0, 0, 0)", "区间内日期静止时应有区间底色");
    assert.equal(await readDayBackground("2026-12-08", true), inRangeRest, "区间内日期自带底色，悬停时必须保持，不得变浅");
    await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, button: "none" });
    await session.cdp.eval(`document.querySelector('[role="dialog"] button[data-date="2026-12-10"]')?.click()`);
    await waitForPageCondition(session.cdp, `window.__lpkP0Dom01.getDtState().range.end === null`, { timeoutMs: 2000 });
    assert.deepEqual(await session.cdp.eval(`window.__lpkP0Dom01.getDtState().range`), { start: dec10, end: null });
    await session.cdp.eval(`document.querySelector('[role="dialog"] button[data-date="2026-12-08"]')?.click()`);
    await waitForPageCondition(session.cdp, `window.__lpkP0Dom01.getDtState().range.end !== null`, { timeoutMs: 2000 });
    assert.deepEqual(
      await session.cdp.eval(`window.__lpkP0Dom01.getDtState().range`),
      { start: dec8, end: dec10 },
      "C2-0027: 反选日期应自动排序为 [dec8, dec10]",
    );
    await pressEsc();
    await waitForPageCondition(session.cdp, `!document.querySelector('[role="dialog"][aria-label="选择日期范围"]')`, { timeoutMs: 2000 });
    const afterRangeEsc = await session.cdp.eval(`(() => ({
      range: window.__lpkP0Dom01.getDtState().range,
      focused: document.activeElement === document.getElementById("lp0085-picker"),
    }))()`);
    assert.deepEqual(afterRangeEsc.range, { start: null, end: null }, "C2-0027: 按 Esc 必须恢复打开前空范围");
    assert.equal(afterRangeEsc.focused, true, "C2-0027: 按 Esc 关闭后必须回焦触发器");
  });

  // 源自旧用例：scripts/conversation-pane-dom.test.mjs:539,732,785,1335,1762,3712,4333 (C2-0035,0005,0007,0036,0012,0015,0019)
  test("LP-0085 (侧边 DOM/连接去重/租约共享/手机整页返回/UI-004/UI-003): 多端回归与焦点治理", async () => {
    await session.setViewport(1280, 860, false);
    await openSub("side-ui");
    await session.cdp.eval(`window.__lpkP0Dom01.mountSide("side-persistent-1", false)`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0085-side-a textarea, #lp0085-side-a [contenteditable="true"]'))`, {
      timeoutMs: 4000,
    });

    // C2-0035: 持久侧边 + 弹层点击展开、图标为非空 SVG，再次点击 + 收起弹层（注：持久侧边目标模式菜单项受 PromptComposer.tsx:327 租约外阻塞，已记 needLease）
    await session.cdp.eval(`document.querySelector('#lp0085-side-a .composer-add-button')?.click()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('.composer-add-popup'))`, { timeoutMs: 2500 });
    const sideAddOpened = await session.cdp.eval(`(() => {
      const menu = document.querySelector('.composer-add-popup');
      const items = [...(menu?.querySelectorAll('button, [role="menuitem"]') || [])];
      return {
        itemCount: items.length,
        hasSvgIcon: items.some(n => Boolean(n.querySelector('svg path, svg circle, svg rect, svg line, svg polyline'))),
      };
    })()`);
    assert.ok(sideAddOpened.itemCount >= 1, "C2-0035: 点击侧边 + 按钮必须展开菜单并渲染操作项");
    assert.equal(sideAddOpened.hasSvgIcon, true, "C2-0035: 侧边 + 菜单项图标必须是非空 SVG");
    await session.cdp.eval(`document.querySelector('#lp0085-side-a .composer-add-button')?.click()`);
    await waitForPageCondition(session.cdp, `!document.querySelector('.composer-add-popup')`, { timeoutMs: 2000 });

    // C2-0035: 持久侧边收到 sideIdleReleased 不得过期，临时侧边必须切入只读过期横幅
    await session.cdp.eval(`window.__lpkP0Dom01.dispatchSideIdle("side-persistent-1", false)`);
    const persistAfterIdle = await session.cdp.eval(`(() => ({
      hasEditor: Boolean(document.querySelector('#lp0085-side-a textarea, #lp0085-side-a [contenteditable="true"]')),
      hasExpiredBanner: (document.getElementById('lp0085-side-a')?.textContent || '').includes('已闲置退订'),
    }))()`);
    assert.equal(persistAfterIdle.hasEditor, true, "C2-0035: 持久侧边收到 sideIdleReleased 必须保持可写");
    assert.equal(persistAfterIdle.hasExpiredBanner, false, "C2-0035: 持久侧边不得展示临时侧边已闲置退订横幅");

    // C2-0005 [R15]: 重复连接态通知不得触发额外 /api/read/thread 风暴
    const hitsBefore = await session.cdp.eval(`window.__lpkP0Dom01.getSideApiHits().filter(p => p === "/api/read/thread").length`);
    await session.cdp.eval(`window.__lpkP0Dom01.spamConnectTrue()`);
    await new Promise(r => setTimeout(r, 120));
    const hitsAfter = await session.cdp.eval(`window.__lpkP0Dom01.getSideApiHits().filter(p => p === "/api/read/thread").length`);
    assert.equal(hitsAfter, hitsBefore, "C2-0005: 重复连接态通知不得触发任何额外 /api/read/thread 请求");

    // C2-0035: 右侧非对话标签按 Esc 由双参 handleDesktopReaderEscape 消费关栏且不穿透主会话；主工作区按 Esc 真实触发主会话停止
    const escRes = await session.cdp.eval(`window.__lpkP0Dom01.runReaderEscCheck()`);
    assert.equal(escRes.insideReader, true, "非对话标签按钮必须位于 .workspace-reader 容器内");
    assert.equal(escRes.handled, "hide-panel", "焦点在右侧非对话标签按 Esc 必须由 handleDesktopReaderEscape 返回 hide-panel");
    assert.equal(escRes.readerDefaultPrevented, true, "非对话标签按 Esc 必须调用 preventDefault 消费按键");
    assert.equal(escRes.closeReader, 1, "非对话标签按 Esc 必须调用 hidePanel 关闭右栏 1 次");
    assert.equal(escRes.focusToggle, 1, "非对话标签按 Esc 必须调用 focusToggle 归还焦点 1 次");
    assert.equal(escRes.mainStops, 0, "C2-0035: 焦点在右侧非对话标签按 Esc 绝不得触发主会话停止");
    assert.equal(escRes.mainInsideReader, false, "主工作区按钮必须位于 .workspace-reader 之外");
    assert.equal(escRes.mainDefaultPrevented, false, "主工作区按 Esc 不得被右栏拦截消费");
    assert.equal(escRes.closeReaderAfterMainEsc, 1, "主工作区按 Esc 不得重复关闭右栏");
    assert.equal(escRes.mainStopsAfterMainEsc, 1, "焦点在主工作区按 Esc 必须真实触发主会话停止计数");

    // 临时侧边收到 sideIdleReleased 必须转为只读并展示过期横幅、隐藏输入框
    await session.cdp.eval(`window.__lpkP0Dom01.mountSide("side-ephemeral-1", true)`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0085-side-a'))`, { timeoutMs: 2000 });
    await session.cdp.eval(`window.__lpkP0Dom01.dispatchSideIdle("side-ephemeral-1", true)`);
    await waitForPageCondition(session.cdp, `!document.querySelector('#lp0085-side-a textarea, #lp0085-side-a [contenteditable="true"]')`, { timeoutMs: 3000 });

    // C2-0007 [Step 1]: 同会话双面板共享 threadLiveStore，事件同步且单面板卸载只释放自身租约
    const dualLease = await session.cdp.eval(`window.__lpkP0Dom01.runDualLeaseCheck()`);
    assert.equal(dualLease.countBefore, 2, "C2-0007: 同会话双面板应各自持有独立租约");
    assert.equal(dualLease.titleB, "双面板同步标题", "C2-0007: 会话标题更新须经共享 store 广播同步给同会话另一面板");
    assert.equal(dualLease.countAfterB, 1, "C2-0007: 关闭 paneB 后必须只释放 paneB 租约并保留 paneA 租约");
    assert.equal(dualLease.hasLeaseAfterB, true);
    assert.equal(dualLease.countAfterA, 0, "C2-0007: 关闭最后一个面板后应归零租约");

    // C2-0015 (UI-004，定时任务属 W1 已删): 同模型会话输入区 6 档中文 + Max/Ultra（过滤 minimal）
    const ui004 = await session.cdp.eval(`window.__lpkP0Dom01.getUi004Efforts()`);
    assert.deepEqual(
      ui004.map(o => o.label),
      ["轻度", "中", "高", "极高", "Max", "Ultra"],
      "C2-0015: 会话输入区思考深度必须统一显示中文与 Max/Ultra（过滤 minimal）",
    );
    assert.equal(ui004.find(o => o.label === "极高")?.value, "xhigh", "C2-0015: 底层提交协议值须保持原始英文 xhigh");

    // C2-0019 (UI-003): 指针态不误亮蓝框，键盘态展示统一 1px -1px 内描边
    await session.cdp.eval(`(() => {
      const btn = document.getElementById("lp0085-ui003-btn");
      document.documentElement.setAttribute("data-input-modality", "pointer");
      btn.focus();
    })()`);
    const ui003Pointer = await session.cdp.eval(`getComputedStyle(document.getElementById("lp0085-ui003-btn")).outlineStyle`);
    await session.cdp.eval(`(() => {
      const btn = document.getElementById("lp0085-ui003-btn");
      document.documentElement.setAttribute("data-input-modality", "keyboard");
      btn.blur();
    })()`);
    // 并发启动多无头 Chromium 时先置顶并启用焦点模拟，防止页面未获焦导致 :focus-visible 偶发抖动。
    await session.cdp.send("Page.bringToFront");
    await session.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    let ui003;
    try {
      await session.cdp.eval(`window.focus()`);
      await session.cdp.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Shift",
        code: "ShiftLeft",
        windowsVirtualKeyCode: 16,
        nativeVirtualKeyCode: 16,
      });
      await session.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 });
      ui003 = await session.cdp.eval(`(() => {
        const btn = document.getElementById("lp0085-ui003-btn");
        btn.focus();
        const cs = getComputedStyle(btn);
        return {
          pointerOutline: ${JSON.stringify(ui003Pointer)},
          hasFocusRingClass: btn.classList.contains("elves-focus-ring"),
          focusVisible: btn.matches(":focus-visible"),
          keyboardOutlineStyle: cs.outlineStyle,
          keyboardOutlineWidth: cs.outlineWidth,
          keyboardOutlineOffset: cs.outlineOffset,
        };
      })()`);
    } finally {
      await session.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
    }
    assert.equal(ui003.pointerOutline, "none", "C2-0019: 指针态点击按钮不得误亮焦点框");
    assert.equal(ui003.hasFocusRingClass, true, "C2-0019: 公共交互控件须统一挂接 .elves-focus-ring 1px 内描边");
    assert.equal(ui003.focusVisible, true, "C2-0019: 键盘态聚焦后必须命中 :focus-visible");
    assert.equal(ui003.keyboardOutlineStyle, "solid", "C2-0019: 键盘态 computed outlineStyle 必须为 solid");
    assert.equal(ui003.keyboardOutlineWidth, "1px", "C2-0019: 键盘态 computed outlineWidth 必须为 1px");
    assert.equal(ui003.keyboardOutlineOffset, "-1px", "C2-0019: 键盘态 computed outlineOffset 必须为 -1px");

    // C2-0036 + C2-0012: 手机宽度 390×844 不启右侧分栏、整页切入侧边递增 bindingEpoch、实时更新后返回父会话递增 epoch 且不残留侧边消息
    await session.setViewport(390, 844, true);
    const mobileFlow = await session.cdp.eval(`window.__lpkP0Dom01.runMobileSideFlow()`);
    assert.equal(mobileFlow.route, "mobile-page", "C2-0012: 手机宽度打开侧边必须走整页导航而非右侧分栏");
    await waitForPageCondition(session.cdp, `(document.getElementById("lp0085-main-mobile")?.textContent || "").includes("手机端实时更新")`, {
      timeoutMs: 3000,
    });
    const mobileSideDom = await session.cdp.eval(`(() => {
      const pane = document.querySelector("#lp0085-main-mobile [data-binding-epoch]");
      const readerOpen = document.querySelector(".workspace-reader")?.getAttribute("data-open");
      return { epoch: Number(pane?.getAttribute("data-binding-epoch") || "0"), readerOpen };
    })()`);
    assert.equal(mobileSideDom.readerOpen, "false", "C2-0012: 手机宽度下不得启用 PC 右侧分栏");
    assert.ok(mobileSideDom.epoch >= 2, "C2-0012: 手机端整页切入侧边必须递增 bindingEpoch");

    await session.cdp.eval(`window.__lpkP0Dom01.returnMobileParent()`);
    await waitForPageCondition(
      session.cdp,
      `(document.querySelector('#lp0085-main-mobile [data-keepalive-active="true"] [role="log"]')?.textContent || "").includes("父主会话正文 A")`,
      { timeoutMs: 3000 },
    );
    const mobileBackDom = await session.cdp.eval(`(() => {
      const pane = document.querySelector("#lp0085-main-mobile [data-binding-epoch]");
      const activeLogs = document.querySelectorAll('#lp0085-main-mobile [role="log"]');
      const text = activeLogs[0]?.textContent || "";
      return { epoch: Number(pane?.getAttribute("data-binding-epoch") || "0"), activeLogCount: activeLogs.length, text };
    })()`);
    assert.ok(mobileBackDom.epoch > mobileSideDom.epoch, "C2-0012: 手机端返回父主会话必须再次递增 bindingEpoch");
    assert.equal(mobileBackDom.activeLogCount, 1, "C2-0012: K=4 保活池下手机端容器必须保持唯一激活 role=log");
    assert.ok(!mobileBackDom.text.includes("手机端实时更新"), "C2-0012: 返回父主会话后前台正文不得残留侧边实时消息");
    assert.deepEqual(await session.cdp.eval(`window.__convDom.getRuntimeErrors()`), [], "LP-0085 全程不得产生未捕获运行时异常");
  });

  // 源自旧用例：scripts/conversation-pane-dom.test.mjs:745 (C2-0006) & :539 (C2-0035 持久侧边目标模式门控)
  test("LP-0085 (C2-0006/C2-0035): 缺失态重查 404→500→410 全链路（不误进过期、串行防 500 写 turns、410 展示过期横幅）与持久侧边目标模式放行", async () => {
    await session.setViewport(1280, 860, false);
    await openSub("side-ui");

    // 1) 未加载临时侧边首读 404 unknown thread -> 必须展示缺失错误占位且锁定只读，绝不误进 SIDE_EXPIRED
    await session.cdp.eval(`(() => {
      window.__lpkP0Dom01.setSideThreadOverride({ status: 404, message: "unknown thread: side-ephemeral-1" });
      window.__lpkP0Dom01.mountMissingSide("side-ephemeral-1", true);
    })()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0085-side-a [data-role="conversation-missing-error"] button'))`, {
      timeoutMs: 4000,
    });
    const missingState = await session.cdp.eval(`window.__lpkP0Dom01.readSideMissingDomState("side-ephemeral-1")`);
    assert.match(missingState.placeholderTitle, /不存在|关闭/, "404 后应展示缺失错误占位");
    assert.equal(missingState.isReadOnly, true, "404 缺失占位态必须锁定只读");
    assert.equal(missingState.expiredBannerHidden, true, "未加载 404 不得误进 SIDE_EXPIRED 横幅");

    // 2) 重查返回 500 时串行先读 /api/read/thread，绝不并行发起 /api/read/history 或写入 turns，且必须保留缺失错误占位
    await session.cdp.eval(`window.__lpkP0Dom01.setSideThreadOverride({ status: 500, message: "gateway 500" })`);
    const hitsBefore500 = await session.cdp.eval(`(() => {
      const hits = window.__lpkP0Dom01.getSideApiHits();
      return {
        thread: hits.filter(p => p === "/api/read/thread").length,
        history: hits.filter(p => p === "/api/read/history").length,
      };
    })()`);
    await session.cdp.eval(`document.querySelector('#lp0085-side-a [data-role="conversation-missing-error"] button')?.click()`);
    await waitForPageCondition(session.cdp, `window.__lpkP0Dom01.getSideApiHits().filter(p => p === "/api/read/thread").length > ${hitsBefore500.thread}`, {
      timeoutMs: 4000,
    });
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('#lp0085-side-a [data-role="conversation-missing-error"] button'))`, {
      timeoutMs: 4000,
    });
    const hitsAfter500 = await session.cdp.eval(`(() => {
      const hits = window.__lpkP0Dom01.getSideApiHits();
      return {
        thread: hits.filter(p => p === "/api/read/thread").length,
        history: hits.filter(p => p === "/api/read/history").length,
      };
    })()`);
    assert.equal(hitsAfter500.history, hitsBefore500.history, "缺失重查 500 期间绝不能并行发起 /api/read/history");
    const after500 = await session.cdp.eval(`window.__lpkP0Dom01.readSideMissingDomState("side-ephemeral-1")`);
    assert.equal(after500.turnsCount, 0, "重查 500 后绝不能被并行 history 写入 turns");
    assert.match(after500.placeholderTitle, /不存在|关闭/, "重查 500 后必须保留缺失错误占位");
    assert.equal(after500.isReadOnly, true, "重查 500 后必须保持只读");

    // 3) 再次点击重新检查返回 410（临时侧边过期）-> 必须清空缺失态、写入 sideThreadExpired 并展示过期横幅、隐藏表单
    await session.cdp.eval(`window.__lpkP0Dom01.setSideThreadOverride({ status: 410, message: "side expired", reason: "side_thread_expired" })`);
    await session.cdp.eval(`document.querySelector('#lp0085-side-a [data-role="conversation-missing-error"] button')?.click()`);
    await waitForPageCondition(
      session.cdp,
      `(() => {
        const s = window.__lpkP0Dom01.readSideMissingDomState("side-ephemeral-1");
        return s.expiredBannerHidden === false && s.formHidden === true;
      })()`,
      { timeoutMs: 4000 },
    );
    const after410 = await session.cdp.eval(`window.__lpkP0Dom01.readSideMissingDomState("side-ephemeral-1")`);
    assert.equal(after410.formHidden, true, "缺失重查转 410 过期后输入框必须隐藏");
    assert.equal(after410.expiredBannerHidden, false, "缺失重查转 410 过期后必须显示侧边过期横幅");
    assert.equal(after410.isReadOnly, true, "缺失重查转 410 过期后必须保持只读");
    await session.cdp.eval(`window.__lpkP0Dom01.setSideThreadOverride(null)`);

    // 4) C2-0035 配合门控：ConversationDockStage 对持久侧边放行 supportsGoal，仅对临时侧边屏蔽
    const dockGoalGuards = await session.cdp.eval(`window.__lpkP0Dom01.evaluateSideDockGoalGuards()`);
    assert.equal(dockGoalGuards.persistentIsTemp, false, "持久侧边不得被识别为临时侧边");
    assert.equal(dockGoalGuards.persistentSupportsGoal, true, "C2-0035: ConversationDockStage 必须对持久侧边放行目标模式");
    assert.equal(dockGoalGuards.ephemeralIsTemp, true, "临时侧边必须标记为 isTemporarySideThread");
    assert.equal(dockGoalGuards.ephemeralSupportsGoal, false, "临时侧边必须屏蔽目标模式");
    assert.deepEqual(await session.cdp.eval(`window.__convDom.getRuntimeErrors()`), [], "LP-0085 C2-0006 全程不得产生未捕获运行时异常");
  });
});

describe("ABA-cross-width-stream-race: 流式跨列宽切回贴底/离底与划词 prepend 回归", () => {
  let session = null;

  before(async () => {
    session = await launchDomSuiteSession("elves-aba-cross-width-");
  });

  after(async () => {
    await session?.close();
  });

  test("A(开右栏窄列) 流式执行中往返 B(关右栏宽屏) 贴底不丢、离底不误吸底且划词顶部 prepend 保活选区行", async () => {
    await session.setViewport(1280, 860, false);
    await session.cdp.eval(`window.__convDom.setScene("aba-cross-width-race")`);
    await waitForPageCondition(
      session.cdp,
      `(() => {
        const host = document.querySelector("#aba-grid-host");
        const el = document.querySelector("#aba-main-col [data-role=virtual-transcript-list]")?.closest('[role="log"]');
        if (!window.__abaRace || host?.dataset.threadId !== "A" || !el) return false;
        const dist = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
        return el.clientWidth >= 580 && el.clientWidth <= 600 && el.scrollHeight > el.clientHeight && dist <= 2;
      })()`,
      { timeoutMs: 6000 },
    );
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const abaPageHelpers = `
      const getScroller = () => document.querySelector("#aba-main-col [data-role=virtual-transcript-list]")?.closest('[role="log"]') || null;
      const getDist = el => (el ? Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop) : -1);
      const flushFrames = (count = 2) =>
        new Promise(resolve => {
          let left = count;
          const step = () => {
            if (--left <= 0) resolve();
            else requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        });
      const waitUntil = (pred, label, timeoutMs = 3000) =>
        new Promise((resolve, reject) => {
          const deadline = performance.now() + timeoutMs;
          const tick = () => {
            if (pred()) {
              resolve();
              return;
            }
            if (performance.now() >= deadline) {
              reject(new Error("ABA 条件等待超时: " + label));
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
      const waitLayoutStable = (stableFrames = 3, timeoutMs = 3000) =>
        new Promise((resolve, reject) => {
          const deadline = performance.now() + timeoutMs;
          let lastKey = "";
          let streak = 0;
          const tick = () => {
            const el = getScroller();
            const host = document.querySelector("#aba-grid-host");
            const jumpBtn = document.querySelector("#aba-main-col .scroll-to-bottom");
            const key = el
              ? [
                  host?.dataset.threadId || "",
                  el.clientWidth,
                  el.clientHeight,
                  el.scrollHeight,
                  Math.round(el.scrollTop),
                  el.querySelectorAll("[data-index]").length,
                  Boolean(jumpBtn && jumpBtn.getBoundingClientRect().width > 0),
                ].join("|")
              : "none";
            if (key !== "none" && key === lastKey) streak += 1;
            else {
              lastKey = key;
              streak = 1;
            }
            if (streak >= stableFrames) {
              resolve();
              return;
            }
            if (performance.now() >= deadline) {
              reject(new Error("ABA 布局稳定等待超时: " + key));
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
    `;

    // 1) 贴底流式态：确认 A 为窄列 600px 且紧贴底部；注入增量后同 tick 切 B，后台继续增高再切回 A（连跑 5 轮）
    const baseWidthA = await session.cdp.eval(
      `document.querySelector("#aba-main-col [data-role=virtual-transcript-list]").closest('[role="log"]').clientWidth`,
    );
    assert.ok(baseWidthA >= 580 && baseWidthA <= 600, `A 开右栏 520px 时主列应为 ~590px（扣除滚动条），实际 ${baseWidthA}`);
    for (let round = 1; round <= 5; round++) {
      const roundSnap = await session.cdp.eval(`(async () => {
        ${abaPageHelpers}
        window.__abaRace.pushStream(2);
        window.__abaRace.switchTo("B");
        await waitUntil(() => {
          const host = document.querySelector("#aba-grid-host");
          const el = getScroller();
          return host?.dataset.threadId === "B" && Boolean(el) && el.clientWidth > ${baseWidthA + 200};
        }, "切至宽屏 B 就绪");
        await flushFrames(2);
        window.__abaRace.pushStream(2);
        await flushFrames(2);
        window.__abaRace.switchTo("A");
        const firstW = await new Promise((resolve, reject) => {
          const startedAt = performance.now();
          let frames = 0;
          const check = () => {
            frames += 1;
            const host = document.querySelector("#aba-grid-host");
            if (host?.dataset.threadId === "A") {
              const el = getScroller();
              resolve(el ? el.clientWidth : -1);
              return;
            }
            if (frames >= 120 || performance.now() - startedAt >= 3000) {
              reject(new Error("ABA 切回 A 首帧检测超时（当前 threadId=" + (host?.dataset.threadId ?? "null") + "）"));
              return;
            }
            requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        });
        await waitUntil(() => {
          const el = getScroller();
          return Boolean(el) && el.clientWidth === ${baseWidthA};
        }, "切回 A 窄列宽稳定");
        await waitLayoutStable(3);
        const el = getScroller();
        const dist = getDist(el);
        const jumpBtn = document.querySelector("#aba-main-col .scroll-to-bottom");
        const jumpVisible = Boolean(jumpBtn && jumpBtn.getBoundingClientRect().width > 0);
        return { firstW, cw: el?.clientWidth ?? -1, dist, jumpVisible };
      })()`);
      assert.equal(roundSnap.firstW, baseWidthA, `第 ${round} 轮切回 A 首帧列宽必须保持窄列 600px，不得闪现宽屏`);
      assert.ok(roundSnap.dist <= 2, `第 ${round} 轮切回 A 稳态距底应 <=2px，实际 ${roundSnap.dist}`);
      assert.equal(roundSnap.jumpVisible, false, `第 ${round} 轮贴底切回 A 不得误弹回到底部按钮`);
    }
    const switchGuardLog = await session.cdp.eval(`window.__abaRace.getSwitchGuardLog()`);
    assert.ok(
      switchGuardLog.some(e => e.fromScope === "A" && e.toScope === "B" && e.staleRightOpen === true && e.openTarget === false && e.rightOpenVisual === false),
      `A->B 切换瞬间必须经过旧帧(true) vs 目标态(false) 差异态并由错帧守卫瞬切为 false，实测：${JSON.stringify(switchGuardLog)}`,
    );
    assert.ok(
      switchGuardLog.some(e => e.fromScope === "B" && e.toScope === "A" && e.staleRightOpen === false && e.openTarget === true && e.rightOpenVisual === true),
      `B->A 切换瞬间必须经过旧帧(false) vs 目标态(true) 差异态并由错帧守卫瞬切为 true，实测：${JSON.stringify(switchGuardLog)}`,
    );

    // 2) 离底阅读态跨列宽保护：上滑离底 -> 切 B（后台 A 继续增高）-> 切回 A 不误吸底、原锚点行稳留视口且回到底部按钮显现
    const detachedSnap = await session.cdp.eval(`(async () => {
      ${abaPageHelpers}
      const el = getScroller();
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 520);
      await waitUntil(() => getDist(getScroller()) > 100 && Boolean(document.querySelector("#aba-main-col .scroll-to-bottom")?.getBoundingClientRect().width > 0), "离底状态与回底按钮稳定");
      await waitLayoutStable(3);
      const er = el.getBoundingClientRect();
      const rows = Array.from(el.querySelectorAll("[data-index]")).map(node => ({
        key: node.getAttribute("data-row-key"),
        top: node.getBoundingClientRect().top - er.top,
        bot: node.getBoundingClientRect().bottom - er.top,
      })).sort((a, b) => a.top - b.top);
      const anchor = rows.find(r => r.bot > 20 && r.top < er.height) || rows[0];
      window.__abaRace.switchTo("B");
      await waitUntil(() => {
        const host = document.querySelector("#aba-grid-host");
        const sc = getScroller();
        return host?.dataset.threadId === "B" && Boolean(sc) && sc.clientWidth > ${baseWidthA + 200};
      }, "离底态切至 B 就绪");
      await flushFrames(2);
      window.__abaRace.pushStream(4);
      await flushFrames(2);
      window.__abaRace.switchTo("A");
      await waitUntil(() => {
        const host = document.querySelector("#aba-grid-host");
        const sc = getScroller();
        return host?.dataset.threadId === "A" && Boolean(sc) && sc.clientWidth === ${baseWidthA};
      }, "离底态切回 A 就绪");
      await waitLayoutStable(3);
      const el2 = getScroller();
      const er2 = el2.getBoundingClientRect();
      const anchorAfter = Array.from(el2.querySelectorAll("[data-index]")).find(node => node.getAttribute("data-row-key") === anchor.key);
      const jumpBtn = document.querySelector("#aba-main-col .scroll-to-bottom");
      return {
        distAfter: getDist(el2),
        driftPx: anchorAfter ? Math.abs(anchorAfter.getBoundingClientRect().top - er2.top - anchor.top) : 999,
        jumpVisible: Boolean(jumpBtn && jumpBtn.getBoundingClientRect().width > 0),
      };
    })()`);
    assert.ok(detachedSnap.distAfter > 100, `离底态切回 A 不得误吸底，实际 dist=${detachedSnap.distAfter}`);
    assert.ok(detachedSnap.driftPx <= 2, `离底态切回 A 锚点位移应 <=2px，实际 ${detachedSnap.driftPx}`);
    assert.equal(detachedSnap.jumpVisible, true, "离底态切回 A 必须显现回到底部按钮");

    // 3) 跨行划词选区 + 顶部 prepend 加载更早历史仍保活选区行键不丢失
    const pinAfterPrepend = await session.cdp.eval(`(async () => {
      ${abaPageHelpers}
      const el = getScroller();
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.65);
      await waitUntil(() => {
        const sc = getScroller();
        if (!sc) return false;
        const top = sc.getBoundingClientRect().top;
        return Array.from(sc.querySelectorAll("[data-index]")).filter(node => node.getBoundingClientRect().height > 60 && node.getBoundingClientRect().top > top).length >= 2;
      }, "中段滚动待划词行就绪");
      await waitLayoutStable(2);
      const rows = Array.from(el.querySelectorAll("[data-index]")).filter(node => node.getBoundingClientRect().height > 60 && node.getBoundingClientRect().top > el.getBoundingClientRect().top);
      const r0 = rows[0];
      const r1 = rows[1];
      const key0 = r0?.getAttribute("data-row-key");
      const key1 = r1?.getAttribute("data-row-key");
      const range = document.createRange();
      range.setStart(r0.firstChild, 0);
      range.setEnd(r1.firstChild, 1);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      await waitUntil(() => (window.getSelection()?.toString() || "").length > 0, "划词选区就绪");
      await flushFrames(3);
      const selBefore = (sel.toString() || "").length;
      const shBeforePrepend = el.scrollHeight;
      window.__abaRace.prependOlder(10);
      await waitUntil(() => (getScroller()?.scrollHeight ?? 0) > shBeforePrepend + 500, "顶部 prepend 增高提交");
      await waitLayoutStable(2);
      el.scrollTop = 0;
      await waitUntil(() => {
        const sc = getScroller();
        return Boolean(sc) && sc.scrollTop <= 2 && Boolean(sc.querySelector('[data-index="0"]'));
      }, "滚至顶部后首行挂载稳定");
      await waitLayoutStable(3);
      const mountedKeys = Array.from(el.querySelectorAll("[data-index]")).map(node => node.getAttribute("data-row-key"));
      const selAfter = (window.getSelection()?.toString() || "").length;
      window.getSelection()?.removeAllRanges();
      return { selBefore, selAfter, hasKey0: mountedKeys.includes(key0), hasKey1: mountedKeys.includes(key1) };
    })()`);
    assert.ok(pinAfterPrepend.selBefore > 0, "划词前置选区必须非空");
    assert.equal(pinAfterPrepend.hasKey0, true, "顶部 prepend 后滚离视口仍须保留选区首行 DOM");
    assert.equal(pinAfterPrepend.hasKey1, true, "顶部 prepend 后滚离视口仍须保留选区末行 DOM");
    assert.equal(pinAfterPrepend.selAfter, pinAfterPrepend.selBefore, "顶部 prepend 后滚离视口选区文本长度不得归零丢失");

    // 4) S8 回归：离底态因内容缩矮（如 Mermaid 图表切源码）被浏览器物理钳制触底（dist=0, 按钮隐藏, autoFollow 仍为 false）后，
    //    再由非 scroll 引发内容撑高（切回图表）必须立刻重新显现回底按钮且不强拉底部
    const s8JumpSync = await session.cdp.eval(`(async () => {
      ${abaPageHelpers}
      const el = getScroller();
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      await waitUntil(() => getDist(el) <= 2, "S8 归底就绪");
      await flushFrames(2);
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 400);
      await waitUntil(() => getDist(el) > 100, "S8 离底就绪");
      await waitLayoutStable(2);
      const rows = Array.from(el.querySelectorAll("[data-index]"));
      const lastRow = rows[rows.length - 1];
      const shBeforeAppend = el.scrollHeight;
      const box = document.createElement("div");
      box.style.cssText = "display:block;width:100%;flex-shrink:0;height:800px;";
      lastRow.appendChild(box);
      await waitUntil(() => el.scrollHeight >= shBeforeAppend + 400, "S8 注入 800px 节点完成重测");
      await waitLayoutStable(2);
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 400);
      await waitUntil(() => getDist(el) >= 200, "S8 离底 400px 定位稳定");
      await waitLayoutStable(2);
      // 模拟 Mermaid 图表切源码：高度骤降 800px 触发浏览器物理钳制 scrollTop 到新底部（非主动下滑）
      const shBeforeShrink = el.scrollHeight;
      box.style.height = "0px";
      await waitUntil(() => el.scrollHeight <= shBeforeShrink - 400 && getDist(el) <= 2, "S8 缩矮触发物理触底稳定");
      await waitLayoutStable(3);
      const jumpBefore = Boolean(document.querySelector("#aba-main-col .scroll-to-bottom")?.getBoundingClientRect().width > 0);
      const stBefore = el.scrollTop;
      const shBefore = el.scrollHeight;
      // 模拟 Mermaid 源码切回图表：非 scroll 撑高 +800px
      box.style.height = "800px";
      await waitUntil(() => el.scrollHeight >= shBefore + 400, "S8 撑高 +800px 重测完成");
      await waitLayoutStable(3);
      const jumpAfter = Boolean(document.querySelector("#aba-main-col .scroll-to-bottom")?.getBoundingClientRect().width > 0);
      const res = {
        jumpBefore,
        jumpAfter,
        stDelta: Math.abs(el.scrollTop - stBefore),
        shDelta: el.scrollHeight - shBefore,
        distAfter: getDist(el),
      };
      box.remove();
      return res;
    })()`);
    assert.equal(s8JumpSync.jumpBefore, false, "离底物理触底时回底按钮应隐藏");
    assert.ok(s8JumpSync.shDelta > 100, `流式撑高增量应 >100px，实际 ${s8JumpSync.shDelta}`);
    assert.ok(s8JumpSync.distAfter > 100, `离底态撑高后不应强拉到底，实际 dist=${s8JumpSync.distAfter}`);
    assert.equal(s8JumpSync.jumpAfter, true, "离底态无 scroll 撑高超 100px 后回底按钮必须立刻显现");
    assert.deepEqual(await session.cdp.eval(`window.__convDom.getRuntimeErrors()`), [], "ABA 跨列宽回归全程零运行时异常");
  });

  test("C1 行内编辑 Pin 保活/释放不跳变与分支截断骤缩收敛 + C2 DETACHED 回归 LIVE_TAIL 自动贴底收起按钮", async () => {
    await session.setViewport(1280, 860, false);
    await session.cdp.eval(`window.__convDom.setScene("c1-c2-cross-checks")`);
    await waitForPageCondition(session.cdp, `Boolean(window.__c1c2 && document.querySelector("#c1c2-host [data-role=virtual-transcript-list]"))`, {
      timeoutMs: 6000,
    });
    await new Promise(r => setTimeout(r, 200));

    // C1a: Pin 第 5 轮（row-5）模拟进入行内编辑 -> 滚至底部离屏 -> 编辑行 DOM 仍保活 -> 取消释放 Pin -> 视口不跳变且编辑行被回收
    const c1a = await session.cdp.eval(`(async () => {
      const el = document.querySelector("#c1c2-host [data-role=virtual-transcript-list]").closest('[role="log"]');
      el.scrollTop = 0;
      await new Promise(r => setTimeout(r, 150));
      window.__c1c2.setPinnedIds(["row-5"]);
      await new Promise(r => setTimeout(r, 120));
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      await new Promise(r => setTimeout(r, 220));
      const pinnedWhileOffscreen = Boolean(el.querySelector('[data-row-id="row-5"]'));
      const stBeforeRelease = el.scrollTop;
      const anchorBefore = Array.from(el.querySelectorAll("[data-index]")).find(n => n.getBoundingClientRect().bottom > el.getBoundingClientRect().top + 20);
      const anchorId = anchorBefore?.getAttribute("data-row-key");
      const anchorTopBefore = anchorBefore?.getBoundingClientRect().top ?? 0;
      window.__c1c2.setPinnedIds([]);
      await new Promise(r => setTimeout(r, 220));
      const mountedAfterRelease = Boolean(el.querySelector('[data-row-id="row-5"]'));
      const anchorAfter = anchorId ? Array.from(el.querySelectorAll("[data-index]")).find(n => n.getAttribute("data-row-key") === anchorId) : null;
      const driftPx = anchorAfter ? Math.abs(anchorAfter.getBoundingClientRect().top - anchorTopBefore) : -1;
      return {
        pinnedWhileOffscreen,
        mountedAfterRelease,
        stDelta: Math.abs(el.scrollTop - stBeforeRelease),
        anchorId,
        anchorFound: Boolean(anchorAfter),
        driftPx,
      };
    })()`);
    assert.equal(c1a.pinnedWhileOffscreen, true, `C1a: 编辑行离屏期间必须 Pin 保活: ${JSON.stringify(c1a)}`);
    assert.equal(c1a.mountedAfterRelease, false, `C1a: 取消编辑释放 Pin 后离屏行应被虚拟回收: ${JSON.stringify(c1a)}`);
    assert.ok(c1a.anchorId && c1a.anchorFound, `C1a: 释放 Pin 后视口锚点必须仍存在，不得因锚点丢失回落 -1 误过: ${JSON.stringify(c1a)}`);
    assert.ok(c1a.stDelta <= 2 && c1a.driftPx >= 0 && c1a.driftPx <= 2, `C1a: 释放 Pin 后视口不得跳变: ${JSON.stringify(c1a)}`);

    // C1b: 模拟编辑提交回退截断后续多轮（40 -> 8），校验 scrollTop 收敛、无白屏空洞且可正常贴底
    const c1b = await session.cdp.eval(`(async () => {
      const el = document.querySelector("#c1c2-host [data-role=virtual-transcript-list]").closest('[role="log"]');
      // 先离开底部模拟离底状态下回退截断
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 400);
      await new Promise(r => setTimeout(r, 150));
      const shBefore = el.scrollHeight;
      window.__c1c2.truncateTo(8);
      window.__c1c2.triggerSend();
      await new Promise(r => setTimeout(r, 260));
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const mountedCount = el.querySelectorAll("[data-index]").length;
      const lastRow = Array.from(el.querySelectorAll("[data-index]")).at(-1);
      const lastRowBottomGap = lastRow ? Math.abs(lastRow.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom) : 999;
      return { shBefore, shAfter: el.scrollHeight, st: el.scrollTop, maxTop, dist: Math.max(0, maxTop - el.scrollTop), mountedCount, lastRowBottomGap, autoFollow: window.__c1c2.getAutoFollow(), showJump: window.__c1c2.getShowJump() };
    })()`);
    assert.ok(c1b.shAfter < c1b.shBefore / 2, `C1b: 截断后 scrollHeight 应大幅骤缩: ${JSON.stringify(c1b)}`);
    assert.ok(c1b.dist <= 2, `C1b: 截断提交后应贴底收敛: ${JSON.stringify(c1b)}`);
    assert.ok(c1b.mountedCount >= 4, `C1b: 截断后不得出现白屏空洞: ${JSON.stringify(c1b)}`);
    assert.equal(c1b.autoFollow, true, `C1b: 截断提交后 autoFollow 应恢复 true: ${JSON.stringify(c1b)}`);
    assert.equal(c1b.showJump, false, `C1b: 截断提交后回底按钮应隐藏: ${JSON.stringify(c1b)}`);

    // C2: DETACHED 历史分离窗口（上滑至顶部 scrollTop=0, autoFollow=false）+ 后台持续增长 -> 点击悬浮 .scroll-to-bottom 触发 returnToLiveTail
    const c2 = await session.cdp.eval(`(async () => {
      const el = document.querySelector("#c1c2-host [data-role=virtual-transcript-list]").closest('[role="log"]');
      window.__c1c2.appendRows(25);
      await new Promise(r => setTimeout(r, 180));
      window.__c1c2.setIsDetached(true);
      await new Promise(r => setTimeout(r, 120));
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true, cancelable: true }));
      el.scrollTop = 0;
      await new Promise(r => setTimeout(r, 200));
      const before = { st: el.scrollTop, sh: el.scrollHeight, dist: Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop), autoFollow: window.__c1c2.getAutoFollow(), showJump: window.__c1c2.getShowJump() };
      const jumpBtn = document.querySelector('#c1c2-host [data-role="scroll-to-bottom"]');
      jumpBtn?.click();
      await new Promise(r => setTimeout(r, 280));
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const jumpBtnAfter = Boolean(document.querySelector('#c1c2-host [data-role="scroll-to-bottom"]')?.getBoundingClientRect().width > 0);
      return {
        before,
        after: { st: el.scrollTop, sh: el.scrollHeight, dist: Math.max(0, maxTop - el.scrollTop), autoFollow: window.__c1c2.getAutoFollow(), showJump: window.__c1c2.getShowJump(), jumpBtnAfter, returnCalls: window.__c1c2.getReturnCalls() }
      };
    })()`);
    assert.equal(c2.after.returnCalls, 1, `C2: 必须触发 returnToLiveTail: ${JSON.stringify(c2)}`);
    assert.ok(c2.after.dist <= 2, `C2: DETACHED 切回 LIVE_TAIL 后必须贴底 <=2px: ${JSON.stringify(c2)}`);
    assert.equal(c2.after.autoFollow, true, `C2: 切回 LIVE_TAIL 后 autoFollow 必须恢复 true: ${JSON.stringify(c2)}`);
    assert.equal(c2.after.jumpBtnAfter, false, `C2: 切回 LIVE_TAIL 贴底后悬浮回底按钮必须收起: ${JSON.stringify(c2)}`);
    assert.deepEqual(await session.cdp.eval(`window.__convDom.getRuntimeErrors()`), [], "C1/C2 交叉验证全程零运行时异常");
  });

  test("2026-12-23 迁入真实 Chromium：单源 1.6 芯片图标与流式块内媒体原位对账（零 jsdom 依赖）", async () => {
    const res = await session.cdp.eval(`(() => {
      const bubble = document.createElement("div");
      bubble.innerHTML =
        '<p><span class="inline-quote message-inline-quote" data-inline-quote-index="0"><span class="inline-quote-label">引文</span></span>' +
        '<span class="inline-quote message-inline-quote" data-inline-quote-index="1"><span class="inline-quote-label is-mono">fn()</span></span></p>';
      const quotes = [
        { id: "q-msg", kind: "message", role: "assistant", text: "引文", sourceMessageId: "m-1" },
        { id: "q-code", kind: "code", role: "assistant", text: "fn()", sourceMessageId: "m-2", language: "rs" },
      ];
      window.__convDom.enhanceMessageInlineQuotes(bubble, quotes);
      window.__convDom.enhanceInlineQuoteElements(bubble, quotes);
      const icons = [...bubble.querySelectorAll(".inline-quote-icon")];

      const target = document.createElement("div");
      target.innerHTML =
        '<ol><li><a class="message-image-link" href="/api/images/img1">' +
        '<img class="message-image" data-remote-media="/api/images/img1" alt="截图"></a> 说明前段</li>' +
        '<li><button class="message-video-preview" type="button"><span class="message-video-cover">' +
        '<img class="message-video-poster" data-remote-media="/api/videos/v1/poster" alt=""></span>' +
        '<span class="message-video-name">demo.mp4</span></button> 视频</li></ol>';
      const origLink = target.querySelector("a.message-image-link");
      const origImg = target.querySelector("img.message-image");
      const origVideoBtn = target.querySelector("button.message-video-preview");
      origLink.setAttribute("aria-label", "预览图片：截图");

      const source = document.createElement("div");
      source.innerHTML =
        '<ol><li><a class="message-image-link" href="/api/images/img1">' +
        '<img class="message-image" data-remote-media="/api/images/img1" alt="截图"></a> 说明前段，继续流式追加新文本</li>' +
        '<li><button class="message-video-preview" type="button"><span class="message-video-cover">' +
        '<img class="message-video-poster" data-remote-media="/api/videos/v1/poster" alt=""></span>' +
        '<span class="message-video-name">demo.mp4</span></button> 视频流式说明</li>' +
        '<li>新增第三项纯文本</li></ol>';
      window.__convDom.reconcileHtmlBlockPreservingMedia(target, source, 0);
      return {
        iconCount: icons.length,
        firstTag: icons[0]?.tagName,
        firstSpec: icons[0]?.dataset?.chipIconSpec,
        firstStroke: icons[0]?.querySelector("svg")?.getAttribute("stroke-width"),
        firstHtml: icons[0]?.innerHTML || "",
        secondHtml: icons[1]?.innerHTML || "",
        sameLink: target.querySelector("a.message-image-link") === origLink,
        sameImg: target.querySelector("img.message-image") === origImg,
        sameVideoBtn: target.querySelector("button.message-video-preview") === origVideoBtn,
        ariaLabel: origLink.getAttribute("aria-label"),
        text: target.textContent || "",
      };
    })()`);
    assert.equal(res.iconCount, 2, "每个行内短引用仅应存在单个 .inline-quote-icon 包装节点");
    assert.equal(res.firstTag, "SPAN");
    assert.equal(res.firstSpec, "1.6");
    assert.equal(res.firstStroke, "1.6");
    assert.match(res.firstHtml, /M5 5h14a2 2 0 0 1 2 2v8/, "普通引用必须渲染 OPT-011 方案 F 对话气泡双引号图标");
    assert.match(res.secondHtml, /m8 7-5 5 5 5m8-10 5 5-5 5m-3-12-2 14/, "代码引用必须渲染带斜杠 </> 图标");
    assert.equal(res.sameLink, true, "流式追加同块文本时必须原位保留原图片链接节点实例");
    assert.equal(res.sameImg, true, "流式追加同块文本时必须原位保留原 <img> 节点实例，禁止销毁重载");
    assert.equal(res.ariaLabel, "预览图片：截图", "已绑定的媒体无障碍属性不得被流式重绘洗掉");
    assert.equal(res.sameVideoBtn, true, "流式追加同块文本时必须原位保留视频封面按钮实例");
    assert.match(res.text, /继续流式追加新文本[\s\S]*视频流式说明[\s\S]*新增第三项纯文本/, "周边新增流式文本与新列表项必须同步更新");
  });
});

describe("[UI-045] 桌面粗指针无悬停主机单源表面形态 DOM 回归", () => {
  let session = null;

  before(async () => {
    session = await launchDomSuiteSession("elves-ui045-surface-");
  });

  after(async () => {
    await session?.close();
  });

  test("UI-045：桌面客户端粗指针无悬停下未悬停操作栏隐藏、悬停显现、划词弹 PC 浮动条；桌面网页缩窄 390px 回退手机态", async () => {
    await session.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await session.cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    const coarseMatched = await session.cdp.eval(`window.matchMedia("(hover: none) and (pointer: coarse)").matches`);
    assert.equal(coarseMatched, true, "前置条件：CDP 注入后浏览器必须命中 (hover: none) and (pointer: coarse)");

    await session.cdp.eval(`window.__convDom.setScene("ui045-device-surface")`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector("#ui045-asst-text") && window.__ui045)`, { timeoutMs: 6000 });
    await waitForPageCondition(session.cdp, `document.documentElement.dataset.uiSurface === "desktop"`, { timeoutMs: 4000 });
    await session.cdp.eval(`(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      return 1;
    })()`);
    const desktopRootAttrs = await session.cdp.eval(
      `({ host: document.documentElement.dataset.hostPlatform, surface: document.documentElement.dataset.uiSurface })`,
    );
    assert.deepEqual(desktopRootAttrs, { host: "desktop-app", surface: "desktop" }, "组件 useDeviceSurface 必须自动将 :root 同步为 desktop-app / desktop");
    await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, button: "none" });
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const desktopIdle = await session.cdp.eval(`(() => {
      const effectiveOpacity = el => {
        if (!el) return -1;
        let op = 1;
        let cur = el;
        while (cur && cur.nodeType === 1) {
          op *= parseFloat(getComputedStyle(cur).opacity);
          cur = cur.parentElement;
        }
        return op;
      };
      const userBar = document.querySelector('[data-message-id="ui045-user-1"] [data-role="message-actions"]');
      const asstHoverWrap = document.querySelector('[data-message-id="ui045-asst-1"] [data-role="message-hover-actions"]');
      const asstMore = document.querySelector('[data-message-id="ui045-asst-1"] [data-role="message-more-button"]');
      return {
        hasAsstHoverWrap: Boolean(asstHoverWrap && asstMore && asstHoverWrap.contains(asstMore)),
        userBarOpacity: effectiveOpacity(userBar),
        asstMoreOpacity: effectiveOpacity(asstMore),
      };
    })()`);
    assert.equal(desktopIdle.hasAsstHoverWrap, true, "UI-044 + UI-045：助手更多按钮须由单层 [data-role=message-hover-actions] 容器承载透明度显隐");
    assert.ok(desktopIdle.userBarOpacity <= 0.05, `桌面粗指针主机未悬停时用户消息操作栏必须隐藏，实际 opacity=${desktopIdle.userBarOpacity}`);
    assert.ok(desktopIdle.asstMoreOpacity <= 0.05, `桌面粗指针主机未悬停时助手更多按钮必须隐藏，实际 opacity=${desktopIdle.asstMoreOpacity}`);

    // 悬停到用户消息上：操作栏必须显现
    const userPt = await session.cdp.eval(`(() => {
      const r = document.querySelector('#ui045-user-text').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: userPt.x, y: userPt.y, button: "none" });
    await session.cdp.eval(`new Promise(r => setTimeout(r, 220))`);
    const desktopHovered = await session.cdp.eval(`(() => {
      const userBar = document.querySelector('[data-message-id="ui045-user-1"] [data-role="message-actions"]');
      return userBar ? parseFloat(getComputedStyle(userBar).opacity) : -1;
    })()`);
    assert.ok(desktopHovered >= 0.95, `桌面粗指针主机悬停消息后操作栏必须显现，实际 opacity=${desktopHovered}`);

    const selectAsstAndReadBars = async (start, end, mode, waitMs = 320) => {
      await session.cdp.eval(`(() => {
        window.getSelection()?.removeAllRanges();
        document.dispatchEvent(new Event("selectionchange"));
        const p = document.querySelector('#ui045-asst-text');
        if (${JSON.stringify(mode)} === "touch-drag") {
          p.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "touch" }));
        }
        const range = document.createRange();
        range.setStart(p.firstChild, ${start});
        range.setEnd(p.firstChild, ${end});
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        if (${JSON.stringify(mode)} === "mouse") {
          p.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
        } else if (${JSON.stringify(mode)} === "touch-up") {
          p.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "touch" }));
        }
        return sel.toString();
      })()`);
      await session.cdp.eval(`new Promise(r => setTimeout(r, ${waitMs}))`);
      return session.cdp.eval(`(() => ({
        pcBar: document.querySelectorAll('[data-role="quote-selection-toolbar"]').length,
        mobileBar: document.querySelectorAll('[data-role="quote-mobile-bar"]').length,
      }))()`);
    };

    // 划选助手正文：应弹 PC 浮动条，且绝不弹手机吸底条
    const desktopQuote = await selectAsstAndReadBars(2, 16, "mouse");
    assert.equal(desktopQuote.mobileBar, 0, "桌面客户端粗指针主机划词绝不得弹出手机吸底条");
    assert.equal(desktopQuote.pcBar, 1, "桌面客户端粗指针主机划词必须弹出 PC 浮动划词条");

    // MUST-1（第 1 轮返工）：桌面表面触屏划选（含 pointerdown(touch)+selectionchange 拖选区手柄无新 pointerup，及 selectionchange+pointerup(touch)）均须走 220ms 防抖弹出 PC 浮动条且绝不弹手机吸底条
    const desktopTouchDragQuote = await selectAsstAndReadBars(4, 18, "touch-drag");
    assert.equal(desktopTouchDragQuote.pcBar, 1, "MUST-1：桌面表面触屏选字（pointerdown(touch)+selectionchange 无新 pointerup）220ms 后必须弹出 PC 浮动划词条");
    assert.equal(desktopTouchDragQuote.mobileBar, 0, "MUST-1：桌面表面触屏选字绝不得弹出手机吸底条");

    const desktopTouchUpQuote = await selectAsstAndReadBars(6, 20, "touch-up");
    assert.equal(desktopTouchUpQuote.pcBar, 1, "MUST-1：桌面表面触屏划选（selectionchange + pointerup(touch)）220ms 后必须弹出 PC 浮动划词条");
    assert.equal(desktopTouchUpQuote.mobileBar, 0, "MUST-1：桌面表面触屏划选绝不得弹出手机吸底条");

    // MUST-2（第 1 轮返工）：桌面客户端窄窗 640×900（uiSurface="desktop", inMobileFullScreen=true）收集引用后须渲染 [data-role="quote-mobile-dock"]
    await session.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 640,
      height: 900,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await session.cdp.eval(`(() => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
      window.__ui045.clearQuotedTexts();
      window.__ui045.setInMobileFullScreen(true);
      return 1;
    })()`);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await selectAsstAndReadBars(2, 16, "mouse", 200);
    await session.cdp.eval(`(() => {
      const btn = document.querySelector('[data-role="quote-selection-quote-btn"]');
      btn?.click();
      return Boolean(btn);
    })()`);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const narrowDesktopDock = await session.cdp.eval(`(() => {
      const dock = document.querySelector('[data-role="quote-mobile-dock"]');
      return {
        surface: document.documentElement.dataset.uiSurface,
        dockCount: document.querySelectorAll('[data-role="quote-mobile-dock"]').length,
        dockText: dock ? (dock.textContent || "").trim() : "",
      };
    })()`);
    assert.equal(narrowDesktopDock.surface, "desktop", "MUST-2：桌面客户端 640×900 窄窗交互表面仍须锁定 desktop");
    assert.equal(narrowDesktopDock.dockCount, 1, "MUST-2：桌面客户端窄窗全屏留页收集引用后必须渲染 [data-role=quote-mobile-dock]");
    assert.match(narrowDesktopDock.dockText, /已引用\s*1\s*处.*返回会话/, "MUST-2：底部 Dock 必须展示已引用计数与返回会话按钮");

    // MUST-3（第 1 轮返工）：无全局 __ELVES_CLIENT__ 时挂载受控 <WorkspaceReader isDesktopClient={true} /> 于 640×900 窄窗并触发 resize，:root 必须保持 desktop-app / desktop 零篡改
    await session.cdp.eval(`(() => {
      delete window.__ELVES_CLIENT__;
      window.__ui045.setInMobileFullScreen(false);
      window.__ui045.setShowReader(true);
      return 1;
    })()`);
    await session.cdp.eval(`new Promise(r => setTimeout(r, 150))`);
    await session.cdp.eval(`(() => {
      window.dispatchEvent(new Event("resize"));
      return 1;
    })()`);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const controlledReaderRoot = await session.cdp.eval(`({
      host: document.documentElement.dataset.hostPlatform,
      surface: document.documentElement.dataset.uiSurface,
    })`);
    assert.deepEqual(
      controlledReaderRoot,
      { host: "desktop-app", surface: "desktop" },
      "MUST-3：受控 isDesktopClient=true（无全局 __ELVES_CLIENT__）挂载 WorkspaceReader 窄窗并触发 resize 后，:root 绝不得被反向篡改为 desktop-web / mobile",
    );
    await session.cdp.eval(`(() => {
      window.__ui045.setShowReader(false);
      return 1;
    })()`);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    // MUST-R2-3（第 2 轮返工）：未显式传 isDesktopClient prop 的 <ConversationPane />（仅挂全局 window.__ELVES_CLIENT__）在 640×900 桌面窄窗下鼠标右键消息气泡必须弹出上下文菜单，绝不得被 buildMessageRowProps 的 === true 强转为 false 吞掉右键
    await session.cdp.eval(`(() => {
      window.__ELVES_CLIENT__ = { open: () => {} };
      window.__ui045.setShowUncontrolledPane(true);
      return 1;
    })()`);
    await waitForPageCondition(session.cdp, `Boolean(document.querySelector('[data-message-id="ui045-r2-u1"] .user-bubble'))`, { timeoutMs: 4000 });
    const r2ContextMenu = await session.cdp.eval(`(() => {
      const bubble = document.querySelector('[data-message-id="ui045-r2-u1"] .user-bubble');
      const r = bubble.getBoundingClientRect();
      bubble.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2, pointerType: "mouse", clientX: Math.round(r.left + 20), clientY: Math.round(r.top + 12) }));
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: Math.round(r.left + 20), clientY: Math.round(r.top + 12) });
      bubble.dispatchEvent(ev);
      return { defaultPrevented: ev.defaultPrevented };
    })()`);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const r2MenuCount = await session.cdp.eval(`document.querySelectorAll('[role="menu"]').length`);
    assert.equal(
      r2ContextMenu.defaultPrevented,
      true,
      "MUST-R2-3：640×900 桌面桥环境下未显式传 isDesktopClient 的 ConversationPane 鼠标右键必须接管上下文菜单",
    );
    assert.equal(r2MenuCount, 1, "MUST-R2-3：640×900 桌面桥环境下未显式传 isDesktopClient 的 ConversationPane 右键消息气泡必须弹出上下文菜单");

    // Carbon #3：同场景右键消息内图片缩略图（经过 MessageMediaStrip -> useImageContextMenu -> ContextMenu），也不得因默认 = false 短路桌面桥吞掉「复制图片」菜单
    await session.cdp.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const r2ImageCtxMenu = await session.cdp.eval(`(() => {
      const imgBtn = document.querySelector('[data-message-id="ui045-r2-u1"] .user-attachments button, [data-message-id="ui045-r2-u1"] img');
      if (!imgBtn) return { found: false, defaultPrevented: false };
      const r = imgBtn.getBoundingClientRect();
      imgBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2, pointerType: "mouse", clientX: Math.round(r.left + 8), clientY: Math.round(r.top + 8) }));
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: Math.round(r.left + 8), clientY: Math.round(r.top + 8) });
      imgBtn.dispatchEvent(ev);
      return { found: true, defaultPrevented: ev.defaultPrevented };
    })()`);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const r2ImgMenuText = await session.cdp.eval(`Array.from(document.querySelectorAll('[role="menu"]')).map(el => el.textContent || "").join("|")`);
    assert.equal(r2ImageCtxMenu.found, true, "Carbon #3 前置：用户消息图片附件缩略图应渲染");
    assert.equal(r2ImageCtxMenu.defaultPrevented, true, "Carbon #3：未显式传 isDesktopClient 时 640×900 桌面桥右键图片缩略图必须接管菜单");
    assert.match(r2ImgMenuText, /复制图片/, "Carbon #3：未显式传 isDesktopClient 时 640×900 桌面桥右键图片缩略图必须弹出「复制图片」菜单");

    await session.cdp.eval(`(() => {
      window.__ui045.setShowUncontrolledPane(false);
      delete window.__ELVES_CLIENT__;
      return 1;
    })()`);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    // 切到桌面网页窄屏 390×844：由组件 useDeviceSurface 自动驱动 :root 回退到手机端表面（操作栏常显 + 划词出手机吸底条）
    await session.cdp.eval(`(() => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
      window.__ui045.setIsDesktopClient(false);
      return 1;
    })()`);
    await session.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await waitForPageCondition(session.cdp, `document.documentElement.dataset.uiSurface === "mobile"`, { timeoutMs: 4000 });
    const mobileRootAttrs = await session.cdp.eval(
      `({ host: document.documentElement.dataset.hostPlatform, surface: document.documentElement.dataset.uiSurface })`,
    );
    assert.deepEqual(
      mobileRootAttrs,
      { host: "desktop-web", surface: "mobile" },
      "切桌面网页窄屏后组件 useDeviceSurface 必须自动将 :root 切为 desktop-web / mobile",
    );
    await session.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, button: "none" });
    await session.cdp.eval(`new Promise(r => setTimeout(r, 200))`);
    const mobileIdle = await session.cdp.eval(`(() => {
      const userBar = document.querySelector('[data-message-id="ui045-user-1"] [data-role="message-actions"]');
      return userBar ? parseFloat(getComputedStyle(userBar).opacity) : -1;
    })()`);
    assert.ok(mobileIdle >= 0.95, `窄屏手机表面未悬停时消息操作栏应常显，实际 opacity=${mobileIdle}`);

    const mobileQuote = await selectAsstAndReadBars(2, 16, "none");
    assert.equal(mobileQuote.mobileBar, 1, "窄屏手机表面划词必须弹出手机吸底条");
    assert.equal(mobileQuote.pcBar, 0, "窄屏手机表面划词不得同时弹出 PC 浮动条");

    // 恢复默认视口
    await session.cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await session.cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  });
});
