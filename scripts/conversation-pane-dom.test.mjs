// 真实无头 Chromium 浏览器端到端验收：会话正文（Conversation 域）全量组件与视图回归
// 覆盖：
// 1. 用户消息严格四层独立兄弟顺序（图片/视频 → 文件胶囊 → 静态引用条 → 正文气泡）与 MediaLightbox（PC 1280×860 & 手机 390×844）；
// 2. Antigravity 排除 Fork、Codex 启用 Fork、消息底栏（UI-003）与 AGY-011 子智能体 12 套独立几何图形；
// 3. W-28 ElicitationFormCard 零原生 date/datetime-local、统一复用 @elves/ui DateTimePicker 与三实例推荐标记拆分；
// 4. OPT-023 三段式问答卡片（无暂停按钮/手机横滑/自动推进）、ApprovalDock 三态停靠（38px 胶囊）与 T-D6 计算样式全量校验；
// 5. Antigravity 双层运行中引导（pendingSteering 原地晋升）与 MessageEditInline（AGY 回退提示 / /goal+引用互斥 / 纯媒体允许重发）；
// 6. GoalBannerCard 多面板共享单一定时器调度器与 TranscriptEventLine（目标完成/取消/压缩/UI-004/pinnableTooltip 切换）；
// 7. UserMessageNavRail 全部 20 项视图与交互行为（门槛/300ms 钳位/波浪梯度/书签隔离/产出芯片/远端 AbortSignal/503 重试/拖扫防误载/键盘避让）；
// 8. VirtualizedTranscript + ConversationPane 虚拟切片、空态 4:6 舞台、250ms 滚轮保护、DETACHED 抑制已读、压缩横幅与多面板同屏隔离。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { DEFAULT_HARNESS_MIME_TYPES, serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets", "harness");
const WORKSPACE_ROOT = path.join(REPO_ROOT, "apps", "elves-workspace");
const UI_SRC_ROOT = path.join(REPO_ROOT, "packages", "elves-ui", "src");

const VIRTUAL_ENTRY_ID = "\0virtual:conversation-pane-dom-entry.tsx";
const VIRTUAL_ENTRY_CODE = `
import "@/styles/workspace-app.css";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@elves/ui";
import { ConversationPane } from "@/workspace/conversation/ConversationPane";
import { ActivityGroup } from "@/workspace/conversation/ActivityGroup";
import { ApprovalDock } from "@/workspace/conversation/ApprovalDock";
import { ElicitationFormCard, splitQuestionOptionDisplay } from "@/workspace/conversation/ElicitationFormCard";
import {
  GoalBannerCard,
  TranscriptEventLine,
  buildTranscriptEventPresentation,
  createGoalLiveTimerScheduler,
} from "@/workspace/conversation/GoalBannerCard";
import { MessageEditInline } from "@/workspace/conversation/MessageEditInline";
import {
  EditedFilesSummaryCard,
  SUBAGENT_VARIANT_COLORS,
  SubagentCard,
  ToolCallDetailCard,
  TurnErrorNotice,
  hashSubagentVariant,
} from "@/workspace/conversation/MessageItemViews";
import { UserMessageNavRail, resolveNavScrollBehavior } from "@/workspace/conversation/UserMessageNavRail";
import { createConversationPaneIdentity } from "@/workspace/conversation/conversationModel";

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

function buildTwelveVariantNames(): string[] {
  const names = new Array<string>(12).fill("");
  let found = 0;
  for (let i = 0; i < 500 && found < 12; i++) {
    const candidate = \`agent-probe-\${i}\`;
    const variant = hashSubagentVariant(candidate);
    if (!names[variant]) {
      names[variant] = candidate;
      found += 1;
    }
  }
  return names;
}

const TWELVE_VARIANT_NAMES = buildTwelveVariantNames();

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
        {TWELVE_VARIANT_NAMES.map((agentName, idx) => (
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
      kind: "plan" as const,
      title: "执行构建计划审批",
      description: "需要审批本次命令与计划文档",
      command: "npm run workspace:check -- --strict",
      planMarkdown: "## 变更计划\\n\\n- 校验组件类型\\n- 运行回归测试",
      parameters: [
        { name: "reasoningEffort", value: "xhigh" },
        { name: "cwd", value: "apps/elves-workspace" },
      ],
      allowAlways: true,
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
        approvals={layerMode === "approval" ? [approvalItem] : []}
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
  const [editSubmitting, setEditSubmitting] = useState(false);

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
      turnId: "t-0",
      role: "user",
      text: "顺便只关注 workspace 包的打包时间",
      pendingSteering: phase === "steering" || phase === "late-slow-step",
      createdAtMs: BASE_TS + 3000,
    });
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

  React.useEffect(() => {
    (window as any).__sceneSteering = {
      setPhase,
      setEditSubmitting,
      getEditSaveLog: () => editSaveLog,
    };
  }, [editSaveLog]);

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

      <div id="edit-agy-host">
        <MessageEditInline
          item={editableQuoteItem}
          revertsFiles
          submitting={editSubmitting}
          onSave={p => setEditSaveLog(prev => [...prev, { kind: "quote", text: p.text, quotes: p.quotes.length }])}
          onCancel={() => {}}
        />
      </div>

      <div id="edit-media-only-host">
        <MessageEditInline
          item={editableMediaOnlyItem}
          onSave={p => setEditSaveLog(prev => [...prev, { kind: "media-only", text: p.text }])}
          onCancel={() => {}}
        />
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
  const [syncError, setSyncError] = useState<string | null>(null);
  const [jumpMode, setJumpMode] = useState<"ok" | "not_found" | "503" | "hang">("ok");
  const [activeId, setActiveId] = useState<string>("u-3");
  const [logs, setLogs] = useState<{
    beforeScroll: number;
    localJumps: string[];
    remoteJumps: Array<{ id: string; aborted: boolean }>;
    virtualScrolls: string[];
    notices: Array<{ msg: string; isError: boolean }>;
    retries: number;
  }>({
    beforeScroll: 0,
    localJumps: [],
    remoteJumps: [],
    virtualScrolls: [],
    notices: [],
    retries: 0,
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
        artifacts:
          ord === 4
            ? [
                { label: "ConversationPane.tsx", kind: "file" as const },
                { label: "ApprovalDock.tsx", kind: "file" as const },
                { label: "GoalBannerCard.tsx", kind: "file" as const },
                { label: "MediaLightbox.tsx", kind: "file" as const },
              ]
            : [],
        bookmarkKey: \`bm-\${ord}\`,
      };
    });
  }, [count]);

  const abortTrackersRef = useRef<Array<{ id: string; signal: AbortSignal }>>([]);

  React.useEffect(() => {
    (window as any).__sceneNav = {
      setLeftGutterPx,
      setIsDesktopMain,
      setOwnerScope,
      setThreadId,
      setCount,
      setSyncError,
      setJumpMode,
      setActiveId,
      getLogs: () => logs,
      getAbortStates: () => abortTrackersRef.current.map(item => ({ id: item.id, aborted: item.signal.aborted })),
      resolveNavScrollBehavior,
    };
  }, [logs]);

  return (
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
          syncErrorMessage={syncError}
          onRetrySync={() => setLogs(prev => ({ ...prev, retries: prev.retries + 1 }))}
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
          onNotice={(msg, isError) => {
            setLogs(prev => ({ ...prev, notices: [...prev.notices, { msg, isError: Boolean(isError) }] }));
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
  const result = await build({
    root: WORKSPACE_ROOT,
    configFile: false,
    logLevel: "error",
    plugins: [
      {
        name: "virtual-conversation-pane-dom-entry",
        resolveId(id) {
          if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_ID;
          return null;
        },
        load(id) {
          if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_CODE;
          return null;
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: [
        { find: "@", replacement: path.join(WORKSPACE_ROOT, "src") },
        { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.join(UI_SRC_ROOT, "styles")}/$1` },
        { find: "@elves/ui", replacement: path.join(UI_SRC_ROOT, "index.ts") },
      ],
    },
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: {
      write: false,
      minify: false,
      cssCodeSplit: false,
      rolldownOptions: {
        input: VIRTUAL_ENTRY_ID,
        output: {
          format: "es",
          entryFileNames: "conv-fixture.js",
          assetFileNames: assetInfo => (assetInfo.names?.some(name => name.endsWith(".css")) ? "conv-fixture.css" : "assets/[name]-[hash][extname]"),
        },
      },
    },
  });

  const outputs = Array.isArray(result) ? result.flatMap(item => item.output) : result.output;
  const routes = Object.create(null);
  let hasCss = false;
  for (const file of outputs) {
    if (file.fileName === "conv-fixture.css") hasCss = true;
    const contentType = DEFAULT_HARNESS_MIME_TYPES[path.extname(file.fileName)] ?? "application/octet-stream";
    routes[`/${file.fileName}`] = { contentType, body: file.type === "chunk" ? file.code : file.source };
  }
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/style.css">
  ${hasCss ? '<link rel="stylesheet" href="/conv-fixture.css">' : ""}
</head>
<body style="margin:0;background:var(--bg,#111);color:var(--fg,#eee);">
  <div id="stage"></div>
  <script type="module" src="/conv-fixture.js"></script>
</body>
</html>`;
  routes["/__conversation-pane-dom-fixture.html"] = { contentType: "text/html; charset=utf-8", body: html };
  return routes;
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

      // 切换手机断点 390×844 核验紧凑布局
      await setViewport(390, 844, true);
      const mobileCheck = await cdp.eval(`(() => {
        const msg = document.querySelector('[data-message-id="u-four-layers"]');
        const quoteChip = msg.querySelector('[data-role="static-quote-pill"]');
        const quoteMaxW = parseFloat(getComputedStyle(quoteChip).maxWidth);
        return { quoteMaxW };
      })()`);
      assert.ok(Number.isFinite(mobileCheck.quoteMaxW) && mobileCheck.quoteMaxW <= 200, `手机断点引用胶囊上限应受控，实测 ${mobileCheck.quoteMaxW}`);
      await setViewport(1280, 860, false);
    });

    /* ==================== 2. Antigravity Fork 排除、Codex Fork 与 AGY-011 子智能体 12 图形 ==================== */
    await t.test("2. Antigravity 明确排除 Fork、Codex 主面板启用 Fork、AGY-011 子智能体 12 套独立几何图形与禁嵌套", async () => {
      // 当前后端为 antigravity：验证已完成助手消息不存在 Fork 菜单入口
      const agyForkCheck = await cdp.eval(`(() => {
        const doneMsg = document.querySelector('[data-message-id="a-done"]');
        const moreBtn = doneMsg.querySelector('[data-role="message-more-button"]');
        return { hasMoreBtn: Boolean(moreBtn) };
      })()`);
      assert.equal(agyForkCheck.hasMoreBtn, false, "Antigravity 会话必须彻底排除 Fork 菜单入口");

      // 切到 Codex 后端：验证已完成助手消息有 Fork 入口，流式消息无 Fork 入口，点击后触发 onForkTurn
      await cdp.eval(`window.__sceneMain.setBackend("codex")`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-message-id="a-done"] [data-role="message-more-button"]'))`, { timeoutMs: 3000 });
      const codexCheck = await cdp.eval(`(() => {
        const doneMsg = document.querySelector('[data-message-id="a-done"]');
        const streamMsg = document.querySelector('[data-message-id="a-streaming"]');
        const moreBtn = doneMsg.querySelector('[data-role="message-more-button"]');
        moreBtn.click();
        return {
          doneHasMore: Boolean(moreBtn),
          streamHasMore: Boolean(streamMsg.querySelector('[data-role="message-more-button"]')),
        };
      })()`);
      assert.equal(codexCheck.doneHasMore, true, "Codex 主面板已完成助手回复应显示更多操作菜单");
      assert.equal(codexCheck.streamHasMore, false, "流式输出中的助手回复不得提供 Fork");
      await waitForPageCondition(cdp, `Array.from(document.querySelectorAll('[role="menuitem"]')).some(el => el.textContent.includes("分支到新聊天"))`, {
        timeoutMs: 3000,
      });
      await cdp.eval(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => el.textContent.includes("分支到新聊天")).click()`);
      const forkLog = await cdp.eval(`window.__sceneMain.getForkLog()`);
      assert.deepEqual(forkLog, ["turn-1"], "点击「分支到新聊天」必须精准触发 onForkTurn");

      // AGY-011 子智能体卡片 12 套独立 SVG 几何图形、运行态自旋无波纹、主面板可点击、侧边禁嵌套、无原生 title
      const subagentCheck = await cdp.eval(`(() => {
        const cards = Array.from(document.querySelectorAll('#subagents-gallery [data-role="subagent-card"]'));
        const mainCards = cards.slice(0, 12);
        const sideCard = cards[12];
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
      assert.equal(subagentCheck.totalMain, 12);
      assert.equal(subagentCheck.uniqueSvgCount, 12, "子智能体卡片必须具备 12 套互不相同的几何图形 SVG");
      assert.equal(subagentCheck.anyNativeTitle, false, "子智能体卡片不得挂载冗余原生 title 属性");
      assert.equal(subagentCheck.runningHasSpin, true, "运行中子智能体几何图形应保留自旋动效");
      assert.equal(subagentCheck.runningHasPulseRing, false, "运行中子智能体不得保留旧脉冲外扩圆环");
      assert.equal(subagentCheck.sideDisabled, true, "非主面板子智能体卡片应禁用点击防止嵌套打开");
      await waitForPageCondition(cdp, `window.__sceneMain.getSubagentLog().length === 2`, { timeoutMs: 2000 });
      const subagentLog = await cdp.eval(`window.__sceneMain.getSubagentLog()`);
      assert.deepEqual(subagentLog, ["main:sub-agent-variant-1", "main:sub-agent-variant-2"]);
    });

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
          hasEffortZh: approvalText.includes('极高'),
          approvalCmdSelect: getComputedStyle(approvalCmd).userSelect,
          actToggleSelect: actToggle ? getComputedStyle(actToggle).userSelect : null,
          actBodySelect: getComputedStyle(actBody).userSelect,
          toolToggleSelect: getComputedStyle(toolToggle).userSelect,
          toolBodySelect: getComputedStyle(toolBody).userSelect,
          editedToggleSelect: editedToggle ? getComputedStyle(editedToggle).userSelect : null,
          turnErrorSelect: getComputedStyle(turnErrorEl).userSelect,
        };
      })()`);
      assert.equal(td6.hasEffortZh, true, "UI-004：审批卡片思考深度参数必须映射为中文「极高」");
      assert.equal(td6.actToggleSelect, "none", "T-D6：ActivityGroup 折叠标题必须禁选");
      assert.equal(td6.toolToggleSelect, "none", "T-D6：ToolCallDetailCard 折叠标题必须禁选");
      assert.equal(td6.editedToggleSelect, "none", "T-D6：EditedFilesSummaryCard 展开/收起按钮必须禁选");
      assert.equal(td6.approvalCmdSelect, "text", "T-D6：审批命令摘要必须保持可选");
      assert.equal(td6.actBodySelect, "text", "T-D6：ActivityGroup 展开正文必须保持可选");
      assert.equal(td6.toolBodySelect, "text", "T-D6：工具输出正文必须保持可选");
      assert.equal(td6.turnErrorSelect, "text", "T-D6：错误原文必须保持可选");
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
        const steer = document.querySelector('[data-message-id="u-steer"]');
        return {
          top: steer.getBoundingClientRect().top,
          indicatorCount: document.querySelectorAll('[data-role="pending-steering-indicator"]').length,
        };
      })()`);
      assert.equal(afterPromote.indicatorCount, 0, "转正后必须移除底部待引导承接指示条");
      assert.ok(Math.abs(afterPromote.top - beforePromote.top) <= 4, `原地晋升纵向位移应 <= 4px，实测 ${Math.abs(afterPromote.top - beforePromote.top)}px`);

      await cdp.eval(`window.__sceneSteering.setPhase("after-reply")`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-message-id="a-steer-reply"]'))`, { timeoutMs: 2000 });
      const replyBelow = await cdp.eval(`(() => {
        const steer = document.querySelector('[data-message-id="u-steer"]');
        const reply = document.querySelector('[data-message-id="a-steer-reply"]');
        return Boolean(steer.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING);
      })()`);
      assert.equal(replyBelow, true, "针对引导的新助手回复必须渲染在气泡下方");

      // MessageEditInline：AGY 回退提示、/goal + 引用互斥拦截、纯媒体允许提交、提交中星轨彗星锁宽
      const editCheck = await cdp.eval(`(() => {
        const agyHost = document.getElementById('edit-agy-host');
        const revertHint = agyHost.querySelector('[data-role="message-editor-revert-hint"]');
        const hasRevertHint = Boolean(revertHint && revertHint.textContent.includes('回退本轮已修改的文件'));
        const hasHintIcon = Boolean(agyHost.querySelector('.message-editor-hint-icon'));
        const ta = agyHost.querySelector('textarea');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, '/goal 重写全部模块');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        const mediaHost = document.getElementById('edit-media-only-host');
        const mediaSaveBtn = Array.from(mediaHost.querySelectorAll('button')).find(b => b.textContent.includes('保存'));
        const mediaSaveDisabled = mediaSaveBtn.disabled;
        mediaSaveBtn.click();
        return { hasRevertHint, hasHintIcon, mediaSaveDisabled };
      })()`);
      assert.equal(editCheck.hasRevertHint, true, "Antigravity 行内编辑必须展示回退工作区文件提示");
      assert.equal(editCheck.hasHintIcon, true, "回退提示必须使用独立首行等高容器 .message-editor-hint-icon");
      assert.equal(editCheck.mediaSaveDisabled, false, "纯媒体附件无文字正文消息在行内编辑时必须允许直接重发");

      await waitForPageCondition(cdp, `document.getElementById('edit-agy-host').textContent.includes('目标模式（/goal）不能同时附带引用')`, {
        timeoutMs: 2000,
      });
      const conflictDisabled = await cdp.eval(
        `Array.from(document.getElementById('edit-agy-host').querySelectorAll('button')).find(b => b.textContent.includes('保存')).disabled`,
      );
      assert.equal(conflictDisabled, true, "/goal + 引用组合必须禁用保存按钮");

      await cdp.eval(`window.__sceneSteering.setEditSubmitting(true)`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#edit-agy-host [data-icon="sessionActive"]'))`, { timeoutMs: 2000 });
      const saveLog = await cdp.eval(`window.__sceneSteering.getEditSaveLog()`);
      assert.deepEqual(saveLog, [{ kind: "media-only", text: "" }]);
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

    /* ==================== 7. UserMessageNavRail 全量 20 项视图与交互行为 ==================== */
    await t.test("7. UserMessageNavRail 门槛、300ms 钳位波浪、书签隔离、产出芯片、远端 AbortSignal/503 重试、拖扫与键盘避让", async () => {
      await switchScene("nav-rail", '[data-role="user-message-nav-rail"]');

      // 门槛：3 条隐藏、47px 隐藏、非桌面隐藏
      await cdp.eval(`window.__sceneNav.setCount(3)`);
      await waitForPageCondition(cdp, `!document.querySelector('[data-role="user-message-nav-rail"]')`, { timeoutMs: 2000 });
      await cdp.eval(`window.__sceneNav.setCount(6); window.__sceneNav.setLeftGutterPx(47)`);
      await waitForPageCondition(cdp, `!document.querySelector('[data-role="user-message-nav-rail"]')`, { timeoutMs: 2000 });
      await cdp.eval(`window.__sceneNav.setLeftGutterPx(64); window.__sceneNav.setIsDesktopMain(false)`);
      await waitForPageCondition(cdp, `!document.querySelector('[data-role="user-message-nav-rail"]')`, { timeoutMs: 2000 });
      await cdp.eval(`window.__sceneNav.setIsDesktopMain(true)`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="user-message-nav-rail"]'))`, { timeoutMs: 2000 });

      // 强制 >=300ms 延迟（尽管传入 hoverDelayMs=150）+ 邻项波浪梯度 0/1/2/3 + 产出芯片 2 枚 + +2 + 0ms 连续切项
      await cdp.eval(`(() => {
        const tick3 = document.querySelectorAll('[data-role="user-msg-nav-tick"]')[3];
        tick3.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      })()`);
      const waveImmediate = await cdp.eval(`(() => {
        const ticks = Array.from(document.querySelectorAll('[data-role="user-msg-nav-tick"]'));
        return {
          proximities: ticks.map(t => t.getAttribute('data-proximity')),
          previewEarly: Boolean(document.querySelector('[data-role="user-msg-nav-preview"]')),
        };
      })()`);
      assert.deepEqual(waveImmediate.proximities, ["3", "2", "1", "0", "1", "2"], "移入刻度 3 必须立即呈现邻项波浪梯度 0/1/2/3");
      assert.equal(waveImmediate.previewEarly, false, "悬停刚进入时不得提前弹出预览卡");

      await new Promise(r => setTimeout(r, 180));
      const stillClosedAt180 = await cdp.eval(`!document.querySelector('[data-role="user-msg-nav-preview"]')`);
      assert.equal(stillClosedAt180, true, "即便传入 hoverDelayMs=150，180ms 内仍必须钳位至 >=300ms 禁止提前弹出");

      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="user-msg-nav-preview"]'))`, { timeoutMs: 1000 });
      const previewCheck = await cdp.eval(`(() => {
        const card = document.querySelector('[data-role="user-msg-nav-preview"]');
        const chips = Array.from(card.querySelectorAll('.user-msg-nav-artifact-chip')).map(el => el.textContent.trim());
        const overflow = card.querySelector('[data-role="user-msg-nav-artifacts-overflow"]')?.textContent.trim() || '';
        const tick2 = document.querySelectorAll('[data-role="user-msg-nav-tick"]')[2];
        tick2.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        return { chips, overflow };
      })()`);
      assert.equal(previewCheck.chips.length, 2, "预览卡产出芯片最多显示 2 枚");
      assert.equal(previewCheck.overflow, "+2", "超出 2 枚的产出必须折叠为 +2");
      await waitForPageCondition(cdp, `document.querySelector('[data-role="user-msg-nav-preview"]')?.textContent.includes('暂无回复')`, { timeoutMs: 500 });

      // 书签：点击不冒泡不触发跳转、持久化、切会话隔离、切回自动恢复
      await cdp.eval(`document.querySelector('[data-role="user-msg-nav-bookmark-toggle"]').click()`);
      const bmAfterClick = await cdp.eval(`(() => ({
        pressed: document.querySelector('[data-role="user-msg-nav-bookmark-toggle"]')?.getAttribute('aria-pressed'),
        tickMarked: document.querySelectorAll('[data-role="user-msg-nav-tick"]')[2]?.getAttribute('data-bookmarked'),
        localJumps: window.__sceneNav.getLogs().localJumps.length,
      }))()`);
      assert.equal(bmAfterClick.pressed, "true");
      assert.equal(bmAfterClick.tickMarked, "true");
      assert.equal(bmAfterClick.localJumps, 0, "点击书签按钮必须阻断冒泡、不得误触发消息跳转");

      await cdp.eval(`window.__sceneNav.setThreadId("thread-nav-other")`);
      await waitForPageCondition(cdp, `document.querySelectorAll('[data-role="user-msg-nav-tick"]')[2]?.getAttribute('data-bookmarked') === 'false'`, {
        timeoutMs: 2000,
      });
      await cdp.eval(`window.__sceneNav.setThreadId("thread-nav-1")`);
      await waitForPageCondition(cdp, `document.querySelectorAll('[data-role="user-msg-nav-tick"]')[2]?.getAttribute('data-bookmarked') === 'true'`, {
        timeoutMs: 2000,
      });

      // 远端补载 AbortSignal 抢占 + 内部码转译不暴露 + 503 同步重试条
      await cdp.eval(`window.__sceneNav.setJumpMode("hang")`);
      await cdp.eval(`(() => {
        const ticks = document.querySelectorAll('[data-role="user-msg-nav-tick"]');
        ticks[0].click();
        ticks[1].click();
      })()`);
      await waitForPageCondition(cdp, `window.__sceneNav.getAbortStates().length >= 2`, { timeoutMs: 2000 });
      const abortStates = await cdp.eval(`window.__sceneNav.getAbortStates()`);
      assert.equal(abortStates[0].aborted, true, "连续点击新远端项必须立即 abort 前一个在途请求");
      assert.equal(abortStates[1].aborted, false);

      await cdp.eval(`window.__sceneNav.setJumpMode("not_found")`);
      await cdp.eval(`(() => {
        const tick0 = document.querySelectorAll('[data-role="user-msg-nav-tick"]')[0];
        tick0.focus();
        tick0.click();
      })()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="user-msg-nav-preview"] .is-error'))`, { timeoutMs: 2000 });
      const errorText = await cdp.eval(`document.querySelector('[data-role="user-msg-nav-preview"] .is-error').textContent`);
      assert.equal(errorText.includes("not_found_or_unavailable"), false, "ARCH-R02：绝不得向用户暴露 not_found_or_unavailable 等内部错误码");

      await cdp.eval(`window.__sceneNav.setSyncError("会话索引正在同步，请稍后重试。")`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="user-message-nav-rail"][data-sync-error="true"] button'))`, {
        timeoutMs: 2000,
      });
      await cdp.eval(`document.querySelector('[data-role="user-message-nav-rail"][data-sync-error="true"] button').click()`);
      const retryCount = await cdp.eval(`window.__sceneNav.getLogs().retries`);
      assert.equal(retryCount, 1);

      // 恢复目录并验证键盘避让（input / .workspace-reader 不消费 Alt+ArrowDown；普通区域先调 onBeforeScrollNavigate 再导航）
      await cdp.eval(`window.__sceneNav.setSyncError(null)`);
      await waitForPageCondition(cdp, `document.querySelectorAll('[data-role="user-msg-nav-tick"]').length === 6`, { timeoutMs: 2000 });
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
      await cdp.eval(`document.querySelectorAll('[data-role="user-msg-nav-tick"]')[3].focus()`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-role="user-msg-nav-bookmark-toggle"]'))`, { timeoutMs: 2000 });
      await cdp.eval(
        `document.querySelectorAll('[data-role="user-msg-nav-tick"]')[3].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))`,
      );
      const focusedBookmark = await cdp.eval(`document.activeElement?.getAttribute('data-role') === 'user-msg-nav-bookmark-toggle'`);
      assert.equal(focusedBookmark, true, "刻度按 ArrowRight 应将焦点移入预览卡书签按钮");
      await cdp.eval(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
      await waitForPageCondition(cdp, `!document.querySelector('[data-role="user-msg-nav-preview"]')`, { timeoutMs: 2000 });
      const returnedToTick = await cdp.eval(`document.activeElement === document.querySelectorAll('[data-role="user-msg-nav-tick"]')[3]`);
      assert.equal(returnedToTick, true, "按 Escape 关闭预览卡应将焦点退回原刻度按钮");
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
      assert.equal(emptyAndMulti.sideIsolated, true);
      assert.equal(emptyAndMulti.subIsolated, true);

      // 2) 压缩状态切为 unknown → 必须显示恢复横幅
      await cdp.eval(`window.__sceneVirtual.setCompactionState({ state: "unknown", reason: "连接中断，请核对压缩结果" })`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#vp-main-host [data-role="compaction-status-banner"]'))`, { timeoutMs: 2000 });

      // 3) 载入 120 条消息 → 验证虚拟切片远小于 120 且滚轮上滑退出跟底并显示回底按钮（执行态含三圆点）
      await cdp.eval(`window.__sceneVirtual.setShowEmpty(false)`);
      await waitForPageCondition(cdp, `document.querySelectorAll('#vp-main-host [data-message-id]').length > 0`, { timeoutMs: 3000 });
      const virtualizedStats = await cdp.eval(`(() => {
        const list = document.querySelector('#vp-main-host [data-role="virtual-transcript-list"]');
        const scroller = list.parentElement;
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
        return {
          hasStreamingDots: Boolean(btn.querySelector('.scroll-working-dots')),
        };
      })()`);
      assert.equal(jumpBottomCheck.hasStreamingDots, true, "流式执行中脱离底部时回底按钮必须展示三圆点");

      // 4) DETACHED 模式：展示「返回最新消息」浮条、切入后严格抑制新的自动已读上报，点击触发 onReturnToLatest
      const markReadBeforeDetached = await cdp.eval(`window.__sceneVirtual.getMarkReadLog().length`);
      await cdp.eval(`window.__sceneVirtual.setWindowMode("detached")`);
      await waitForPageCondition(cdp, `Boolean(document.querySelector('#vp-main-host [data-role="detached-return-latest-bar"]'))`, { timeoutMs: 2000 });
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
