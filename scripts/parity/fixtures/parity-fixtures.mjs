/**
 * 视觉对拍统一只读夹具（6072e9be6 旧版与新版共用同一套确定性数据）。
 *
 * 约定：
 * 1. 所有时间戳相对固定冻结时刻 FROZEN_NOW_MS 生成，不含当前系统时钟或随机项；
 * 2. 离线背景图与消息附图均由确定性纯 JS PNG 编码器生成，零外部网络请求、零额外 npm 依赖；
 * 3. 覆盖第 5.2 节全部 14 组场景（工作区 1～13 组与独立代理管理器第 14 组）。
 */

import { deflateSync } from "node:zlib";

// 固定基准时刻：2026-12-16 12:00:00 +08:00（UTC 04:00:00），保证相对时间与定时任务快捷项稳定一致。
export const FROZEN_NOW_MS = Date.UTC(2026, 11, 16, 4, 0, 0);
export const FROZEN_NOW_SEC = Math.floor(FROZEN_NOW_MS / 1000);
export const DETERMINISTIC_SEED = 0x5eed2026;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPngBuffer(width, height, fillPixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = fillPixel(x, y, width, height);
      const offset = rowStart + 1 + x * 4;
      raw[offset] = r & 0xff;
      raw[offset + 1] = g & 0xff;
      raw[offset + 2] = b & 0xff;
      raw[offset + 3] = a & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeRgbaPngDataUrl(width, height, fillPixel) {
  return `data:image/png;base64,${encodeRgbaPngBuffer(width, height, fillPixel).toString("base64")}`;
}

// 固定离线自定义背景图（320×180 柔和青蓝与暖沙斜向渐变波纹，用于验证第 1、8、12、13 组自定义背景图主题）。
export const PARITY_CUSTOM_BG_PNG_DATA_URL = encodeRgbaPngDataUrl(320, 180, (x, y, w, h) => {
  const u = x / (w - 1);
  const v = y / (h - 1);
  const wave = Math.sin(u * Math.PI * 2.5 + v * 1.8) * 14;
  const r = Math.max(0, Math.min(255, Math.round(210 - u * 72 + v * 32 + wave)));
  const g = Math.max(0, Math.min(255, Math.round(226 - u * 44 - v * 28 + wave * 0.6)));
  const b = Math.max(0, Math.min(255, Math.round(244 - v * 36 + u * 8)));
  return [r, g, b, 255];
});

// 固定离线消息附图（240×140 清晰架构卡片图，用于验证用户消息 4 层附件、图片预览与图片右键菜单）。
export const PARITY_MESSAGE_IMAGE_PNG_BUFFER = encodeRgbaPngBuffer(240, 140, (x, y, w, h) => {
  const border = x < 3 || y < 3 || x >= w - 3 || y >= h - 3;
  if (border) return [59, 130, 246, 255];
  if (y < 32) return [30, 64, 175, 255];
  const bar1 = x >= 24 && x <= 104 && y >= 50 && y <= 116;
  const bar2 = x >= 124 && x <= 216 && y >= 68 && y <= 116;
  if (bar1) return [16, 185, 129, 255];
  if (bar2) return [99, 102, 241, 255];
  return [241, 245, 249, 255];
});
export const PARITY_MESSAGE_IMAGE_PNG_DATA_URL = `data:image/png;base64,${PARITY_MESSAGE_IMAGE_PNG_BUFFER.toString("base64")}`;
// 满足 media.js:messageImage 的 /^\/api\/images\/[A-Za-z0-9_-]{20,128}$/ 安全路径格式
export const PARITY_MESSAGE_IMAGE_API_URL = "/api/images/parity_msg_img_0000000001";

export const PARITY_ACCESS_KEY = "Elves-Parity-Key-2026!";

export const WORKSPACE_ROOT_ALPHA = "E:/code/elves-alpha";
export const WORKSPACE_ROOT_BETA = "E:/code/elves-beta";

export const PARITY_HEX_REV_FILES = "1".repeat(64);
export const PARITY_HEX_REV_FILE = "2".repeat(64);
export const PARITY_HEX_REV_CHANGES = "3".repeat(64);
export const PARITY_HEX_REV_CHANGE = "4".repeat(64);

export const PARITY_SESSION_TYPES = Object.freeze([
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude" },
  { id: "antigravity", label: "Antigravity" },
]);

export const PARITY_ENVIRONMENTS = Object.freeze([
  {
    id: "local",
    label: "Windows 本机",
    kind: "local",
    user: "dev",
    isWsl: false,
    distribution: "",
    executables: {
      codex: "C:\\Users\\dev\\.local\\bin\\codex.exe",
      claude: "C:\\Users\\dev\\.local\\bin\\claude.exe",
      antigravity: "C:\\Users\\dev\\.local\\bin\\agy.exe",
    },
  },
]);

export const PARITY_INSTANCES = Object.freeze([
  {
    id: "codex:local",
    backend: "codex",
    name: "Codex 本机",
    label: "Codex 本机",
    environmentId: "local",
    user: "dev",
    installed: true,
    enabled: true,
    connected: true,
    ready: true,
    displayed: true,
    wsl: false,
    isWsl: false,
    distribution: "",
    executable: "C:\\Users\\dev\\.local\\bin\\codex.exe",
    status: "已连接",
  },
  {
    id: "claude:local",
    backend: "claude",
    name: "Claude 本机",
    label: "Claude 本机",
    environmentId: "local",
    user: "dev",
    installed: true,
    enabled: true,
    connected: true,
    ready: true,
    displayed: true,
    wsl: false,
    isWsl: false,
    distribution: "",
    executable: "C:\\Users\\dev\\.local\\bin\\claude.exe",
    status: "已连接",
  },
  {
    id: "antigravity:local",
    backend: "antigravity",
    name: "Antigravity 本机",
    label: "Antigravity 本机",
    environmentId: "local",
    user: "dev",
    installed: true,
    enabled: true,
    connected: true,
    ready: true,
    displayed: true,
    wsl: false,
    isWsl: false,
    distribution: "",
    executable: "C:\\Users\\dev\\.local\\bin\\agy.exe",
    status: "已连接",
  },
]);

export const SHORT_MODELS = Object.freeze([
  {
    model: "gpt-5.4",
    displayName: "GPT-5.4",
    description: "通用工程与多步推理主力模型",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-5.4-mini",
    displayName: "GPT-5.4 Mini",
    description: "轻量快速响应模型",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "medium",
  },
  {
    model: "o3-pro",
    displayName: "o3-pro",
    description: "深度架构分析与验证模型",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "high",
  },
  {
    model: "gpt-4.1",
    displayName: "GPT-4.1",
    description: "稳定长上下文兼容模型",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
    defaultReasoningEffort: "medium",
  },
]);

export const LONG_MODELS = Object.freeze([
  ...SHORT_MODELS,
  {
    model: "gpt-5.4-nano",
    displayName: "GPT-5.4 Nano",
    description: "极速短文本与路由模型",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
    defaultReasoningEffort: "low",
  },
  {
    model: "gpt-5.3-codex",
    displayName: "GPT-5.3 Codex",
    description: "代码重构与终端自动化专用模型",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "high",
  },
  {
    model: "gpt-5.2",
    displayName: "GPT-5.2",
    description: "上一代均衡推理模型",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-5.1-codex",
    displayName: "GPT-5.1 Codex",
    description: "代码生成与单测修复模型",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "medium",
  },
  {
    model: "o4-mini",
    displayName: "o4-mini",
    description: "高性价比快速推理模型",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "medium",
  },
  {
    model: "o3",
    displayName: "o3",
    description: "复杂算法与缺陷定位模型",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-4.1-mini",
    displayName: "GPT-4.1 Mini",
    description: "常规对话与摘要模型",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
    defaultReasoningEffort: "medium",
  },
  {
    model: "gpt-4o",
    displayName: "GPT-4o",
    description: "多模态文档理解模型",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
    defaultReasoningEffort: "medium",
  },
]);

// 用于第 3 组「流式长代码块」的 72 行真实 TypeScript 语料，分别切片为开始、进行中、结束三个时刻。
export const STREAMING_CODE_LINES = Object.freeze([
  "export interface ParityStreamChunk {",
  "  readonly seq: number;",
  "  readonly channel: 'stdout' | 'stderr' | 'delta';",
  "  readonly payload: string;",
  "  readonly timestampMs: number;",
  "}",
  "",
  "export interface ParityFrameStats {",
  "  readonly totalChunks: number;",
  "  readonly totalBytes: number;",
  "  readonly maxChunkBytes: number;",
  "  readonly closedCleanly: boolean;",
  "}",
  "",
  "export class DeterministicStreamAssembler {",
  "  private readonly chunks: ParityStreamChunk[] = [];",
  "  private totalBytes = 0;",
  "  private maxChunkBytes = 0;",
  "  private closed = false;",
  "",
  "  public push(chunk: ParityStreamChunk): void {",
  "    if (this.closed) {",
  "      throw new Error(`Stream already closed at seq=${chunk.seq}`);",
  "    }",
  "    const size = new TextEncoder().encode(chunk.payload).byteLength;",
  "    this.chunks.push(chunk);",
  "    this.totalBytes += size;",
  "    if (size > this.maxChunkBytes) {",
  "      this.maxChunkBytes = size;",
  "    }",
  "  }",
  "",
  "  public renderLines(): string[] {",
  "    const merged = this.chunks",
  "      .slice()",
  "      .sort((left, right) => left.seq - right.seq)",
  "      .map(item => item.payload)",
  "      .join('');",
  "    return merged.replace(/\\r\\n/g, '\\n').split('\\n');",
  "  }",
  "",
  "  public snapshotLines(limit: number): string {",
  "    const safeLimit = Math.max(1, Math.min(limit, 500));",
  "    return this.renderLines().slice(0, safeLimit).join('\\n');",
  "  }",
  "",
  "  public close(): ParityFrameStats {",
  "    this.closed = true;",
  "    return {",
  "      totalChunks: this.chunks.length,",
  "      totalBytes: this.totalBytes,",
  "      maxChunkBytes: this.maxChunkBytes,",
  "      closedCleanly: true,",
  "    };",
  "  }",
  "}",
  "",
  "export function verifyParityBatch(input: readonly ParityStreamChunk[]): ParityFrameStats {",
  "  const assembler = new DeterministicStreamAssembler();",
  "  for (const chunk of input) {",
  "    if (!chunk.payload) continue;",
  "    assembler.push(chunk);",
  "  }",
  "  const lines = assembler.renderLines();",
  "  if (lines.length === 0) {",
  "    throw new Error('Parity batch produced zero lines');",
  "  }",
  "  return assembler.close();",
  "}",
]);

export function buildStreamingMarkdownByPhase(phase) {
  const header = "下面按增量分块协议生成 `DeterministicStreamAssembler` 完整实现：\n\n```ts\n";
  if (phase === "start") {
    return header + STREAMING_CODE_LINES.slice(0, 12).join("\n");
  }
  if (phase === "mid") {
    return header + STREAMING_CODE_LINES.slice(0, 42).join("\n");
  }
  return `${header + STREAMING_CODE_LINES.join("\n")}\n\`\`\`\n\n已完成全部 ${STREAMING_CODE_LINES.length} 行代码块输出，可用于校验增量分段与最终收束状态。`;
}

export function buildThreadsFixture() {
  return {
    "th-conv-rich": {
      id: "th-conv-rich",
      nativeId: "codex-native-conv-rich",
      title: "多轮会话与折叠卡全量验证",
      backend: "codex",
      instanceId: "codex:local",
      projectId: "proj-alpha",
      cwd: WORKSPACE_ROOT_ALPHA,
      updatedAt: FROZEN_NOW_SEC - 120,
      status: { type: "idle" },
      model: "gpt-5.4",
      reasoningEffort: "medium",
      hasUnreadTurn: false,
      capabilities: { remoteQueue: true, sideThreads: true, fork: true },
    },
    "th-stream-code": {
      id: "th-stream-code",
      nativeId: "codex-native-stream",
      title: "流式长代码块实时输出验证",
      backend: "codex",
      instanceId: "codex:local",
      projectId: "proj-alpha",
      cwd: WORKSPACE_ROOT_ALPHA,
      updatedAt: FROZEN_NOW_SEC - 240,
      status: { type: "idle" },
      model: "gpt-5.4",
      reasoningEffort: "medium",
      hasUnreadTurn: false,
      capabilities: { remoteQueue: true },
    },
    "th-tools": {
      id: "th-tools",
      nativeId: "codex-native-tools",
      title: "工具调用折叠与展开验收",
      backend: "codex",
      instanceId: "codex:local",
      projectId: "proj-alpha",
      cwd: WORKSPACE_ROOT_ALPHA,
      updatedAt: FROZEN_NOW_SEC - 360,
      status: { type: "idle" },
      model: "gpt-5.4",
      reasoningEffort: "high",
      hasUnreadTurn: false,
      capabilities: { remoteQueue: true },
    },
    "th-approvals": {
      id: "th-approvals",
      nativeId: "codex-native-approvals",
      title: "问答三段式卡片与审批确认",
      backend: "codex",
      instanceId: "codex:local",
      projectId: "proj-alpha",
      cwd: WORKSPACE_ROOT_ALPHA,
      updatedAt: FROZEN_NOW_SEC - 480,
      status: { type: "active", activeFlags: ["waitingOnApproval"] },
      model: "gpt-5.4",
      reasoningEffort: "medium",
      hasUnreadTurn: false,
      capabilities: { remoteQueue: true },
    },
    "th-queued": {
      id: "th-queued",
      nativeId: "codex-native-queued",
      title: "执行中排队消息与队列菜单",
      backend: "codex",
      instanceId: "codex:local",
      projectId: "proj-alpha",
      cwd: WORKSPACE_ROOT_ALPHA,
      updatedAt: FROZEN_NOW_SEC - 600,
      status: { type: "active", activeFlags: [] },
      model: "gpt-5.4",
      reasoningEffort: "medium",
      hasUnreadTurn: false,
      capabilities: { remoteQueue: true },
    },
    "th-empty": {
      id: "th-empty",
      nativeId: "codex-native-empty",
      title: "空白缺省态验证会话",
      backend: "codex",
      instanceId: "codex:local",
      projectId: "proj-alpha",
      cwd: WORKSPACE_ROOT_ALPHA,
      updatedAt: FROZEN_NOW_SEC - 900,
      status: { type: "idle" },
      model: "gpt-5.4",
      reasoningEffort: "medium",
      hasUnreadTurn: false,
      capabilities: { remoteQueue: true },
    },
    "th-error": {
      id: "th-error",
      nativeId: "codex-native-error",
      title: "历史加载失败缺省态验证",
      backend: "codex",
      instanceId: "codex:local",
      projectId: "proj-alpha",
      cwd: WORKSPACE_ROOT_ALPHA,
      updatedAt: FROZEN_NOW_SEC - 1200,
      status: { type: "idle" },
      model: "gpt-5.4",
      reasoningEffort: "medium",
      hasUnreadTurn: false,
      capabilities: { remoteQueue: true },
    },
    "th-beta-1": {
      id: "th-beta-1",
      nativeId: "claude-native-beta-1",
      title: "Claude 安全边界核对",
      backend: "claude",
      instanceId: "claude:local",
      projectId: "proj-beta",
      cwd: WORKSPACE_ROOT_BETA,
      updatedAt: FROZEN_NOW_SEC - 1800,
      status: { type: "idle" },
      model: "claude-sonnet-4-5",
      reasoningEffort: "medium",
      hasUnreadTurn: true,
      capabilities: { remoteQueue: true },
    },
  };
}

export function buildHistoryFixture() {
  return {
    "th-conv-rich": [
      {
        id: "turn-rich-1",
        status: "completed",
        items: [
          {
            id: "msg-u-rich-1",
            type: "userMessage",
            text: "请结合附图、规格文档和引用的启动函数，检查 [src/app.ts](src/app.ts) 的初始化流程并给出完整报告。",
            content: [
              { type: "image", url: "inline:parity-user-img-1" },
              {
                type: "text",
                text: "请结合附图、规格文档和引用的启动函数，检查 [src/app.ts](src/app.ts) 的初始化流程并给出完整报告。",
              },
            ],
            remoteImages: [
              {
                source: "inline:parity-user-img-1",
                url: PARITY_MESSAGE_IMAGE_API_URL,
                mime: "image/png",
                name: "architecture-card.png",
              },
            ],
            fileAttachments: [
              {
                name: "design-spec.pdf",
                path: "docs/design-spec.pdf",
                kind: "file",
                size: 24576,
              },
            ],
            quotedReferences: [
              {
                id: "quote-static-1",
                kind: "file",
                path: "src/app.ts",
                lineStart: 12,
                lineEnd: 18,
                preview: "export function bootWorkspace(options: BootOptions): WorkspaceHandle",
                text: "export function bootWorkspace(options: BootOptions): WorkspaceHandle {\n  return createWorkspaceHandle(options);\n}",
                placement: "top",
              },
            ],
          },
          {
            id: "item-reason-1",
            type: "reasoning",
            status: "completed",
            summary: ["分析工作区启动顺序与严格 CSP 边界，确认无内联样式注入。"],
            content: [
              "1. 检查 `src/app.ts` 的模块装配顺序与状态恢复流程。",
              "2. 验证 `workspace-reader` 侧栏推栏宽度约束及会话切换缓存。",
              "3. 确认用户消息四层结构（图片、文件胶囊、静态引用条、正文）与正文局部引用一致。",
            ],
          },
          {
            id: "item-cmd-1",
            type: "commandExecution",
            status: "completed",
            command: "node scripts/check-harness-assets.mjs",
            cwd: WORKSPACE_ROOT_ALPHA,
            exitCode: 0,
            aggregatedOutput: "Checked 267 harness assets.\nCSP policy verified: style-src 'self'.\nAll checks passed (0 errors).",
          },
          {
            id: "item-diff-1",
            type: "fileChange",
            status: "completed",
            changes: [
              {
                path: "src/app.ts",
                kind: "update",
                diff: [
                  "@@ -10,5 +10,7 @@",
                  " export function bootWorkspace(options: BootOptions) {",
                  "-  return legacyBoot(options);",
                  "+  const handle = createWorkspaceHandle(options);",
                  "+  handle.syncAppearance();",
                  "+  return handle;",
                  " }",
                ].join("\n"),
              },
            ],
          },
          {
            id: "item-mcp-1",
            type: "mcpToolCall",
            status: "completed",
            server: "context7",
            tool: "query-docs",
            arguments: { libraryId: "/elves/workspace", topic: "startup-lifecycle" },
            result: {
              content: [{ type: "text", text: "Lifecycle order: restoreState -> applyAppearance -> connectEvents -> renderShell." }],
            },
          },
          {
            id: "msg-a-rich-1",
            type: "agentMessage",
            status: "completed",
            text: [
              "已完成对 `src/app.ts` 启动链路与严格安全策略的核对，核心结论如下：",
              "",
              "1. **初始化顺序稳定**：先恢复本地外观主题，再连接事件流并挂载主工作区。",
              "2. **文件引用可定位**：详见 [src/app.ts](src/app.ts) 与 [README.md](README.md)。",
              "3. **状态流转图示**：",
              "",
              "```mermaid",
              "flowchart LR",
              '  A["恢复主题"] --> B["建立事件流"]',
              '  B --> C["挂载工作区"]',
              "```",
              "",
              "```ts",
              "export function summarizeBoot(ready: boolean): string {",
              "  return ready ? 'workspace-ready' : 'workspace-pending';",
              "}",
              "```",
              "",
              "![架构核对快照](inline:parity-agent-img-1)",
              "",
              "这段说明文本用于验证划词选区浮动引用条与正文选区右键菜单行为。",
            ].join("\n"),
            remoteImages: [
              {
                source: "inline:parity-agent-img-1",
                url: PARITY_MESSAGE_IMAGE_PNG_DATA_URL,
                mime: "image/png",
                name: "boot-summary.png",
              },
            ],
          },
        ],
      },
      {
        id: "turn-rich-2",
        status: "completed",
        items: [
          {
            id: "msg-u-rich-2",
            type: "userMessage",
            text: "很好，请保留当前布局密度并补充多轮回归记录。",
          },
          {
            id: "msg-a-rich-2",
            type: "agentMessage",
            status: "completed",
            text: "已记录多轮验证基线。全部 4 层用户消息、折叠卡片与 Mermaid 流程图均保持与线上基线一致。",
          },
        ],
      },
    ],
    "th-stream-code": [
      {
        id: "turn-stream-1",
        status: "completed",
        items: [
          {
            id: "msg-u-stream-1",
            type: "userMessage",
            text: "请输出完整的 DeterministicStreamAssembler TypeScript 实现，用于测试流式长代码块渲染。",
          },
          {
            id: "msg-a-stream-1",
            type: "agentMessage",
            status: "completed",
            text: buildStreamingMarkdownByPhase("end"),
          },
        ],
      },
    ],
    "th-tools": [
      {
        id: "turn-tools-1",
        status: "completed",
        items: [
          {
            id: "msg-u-tools-1",
            type: "userMessage",
            text: "请依次执行资源校验、查询文档、修改配置文件，并复现一次工具失败回执。",
          },
          {
            id: "tool-cmd-ok",
            type: "commandExecution",
            status: "completed",
            command: "npm --prefix apps/elves-management run check:harness",
            cwd: WORKSPACE_ROOT_ALPHA,
            exitCode: 0,
            aggregatedOutput: "Harness asset manifest ok: 267 files verified.\nResource revision: 42.",
          },
          {
            id: "tool-mcp-ok",
            type: "mcpToolCall",
            status: "completed",
            server: "context7",
            tool: "resolve-library-id",
            arguments: { query: "marked dompurify sanitization" },
            result: {
              content: [{ type: "text", text: "Resolved library /markedjs/marked@18.1.1 with 142 matched snippets." }],
            },
          },
          {
            id: "tool-dynamic-fail",
            type: "dynamicToolCall",
            status: "failed",
            tool: "workspace_lint_check",
            success: false,
            arguments: { path: "src/app.ts", strict: true },
            error: "检测到 1 处未处理的 ESLint 规则冲突（no-unused-vars: legacyBoot）。",
            result: {
              isError: true,
              content: [{ type: "text", text: "Error: src/app.ts:14:7 - 'legacyBoot' is defined but never used." }],
            },
          },
          {
            id: "tool-filechange-ok",
            type: "fileChange",
            status: "completed",
            changes: [
              {
                path: "src/config.ts",
                kind: "update",
                diff: "@@ -1,3 +1,4 @@\n export const PARITY_MODE = true;\n+export const STRICT_CSP = true;\n export const MAX_RETRIES = 3;",
              },
            ],
          },
          {
            id: "tool-search-ok",
            type: "webSearch",
            status: "completed",
            action: { query: "Chromium CDP Page.captureScreenshot deterministic fonts" },
          },
          {
            id: "msg-a-tools-1",
            type: "agentMessage",
            status: "completed",
            text: "已完成全部 5 项工具调用（4 项成功、1 项失败），可点击各项折叠标题展开核对输出细节。",
          },
        ],
      },
    ],
    "th-approvals": [
      {
        id: "turn-apr-1",
        status: "inProgress",
        items: [
          {
            id: "msg-u-apr-1",
            type: "userMessage",
            text: "请先向我确认发布选项，并申请运行清理脚本权限。",
          },
          {
            id: "msg-a-apr-1",
            type: "agentMessage",
            status: "completed",
            text: "在继续执行前，需要你先完成以下三项配置确认并批准一条命令执行请求。",
          },
        ],
      },
    ],
    "th-queued": [
      {
        id: "turn-q-1",
        status: "inProgress",
        items: [
          {
            id: "msg-u-q-1",
            type: "userMessage",
            text: "请持续分析全部模块的依赖树并输出摘要。",
          },
          {
            id: "item-q-reason",
            type: "reasoning",
            status: "inProgress",
            summary: ["正在扫描模块依赖图与循环引用边界…"],
            content: ["已遍历 18 个核心模块，正在统计跨层引用。"],
          },
        ],
      },
    ],
    "th-empty": [],
    "th-error": [],
    "th-beta-1": [
      {
        id: "turn-beta-1",
        status: "completed",
        items: [
          { id: "msg-u-beta-1", type: "userMessage", text: "核对 Claude 本机实例的权限与安全策略。" },
          { id: "msg-a-beta-1", type: "agentMessage", status: "completed", text: "已完成核对，所有凭据均仅由原生 CLI 管理。" },
        ],
      },
    ],
  };
}

export const PARITY_QUESTION_REQUEST = Object.freeze({
  id: "req-qa-opt023",
  threadId: "th-approvals",
  method: "remote/requestUserInputAsync",
  params: {
    questions: [
      {
        id: "q-scope",
        header: "验证范围",
        question: "本次视觉对拍优先执行哪一组场景校验？",
        options: [
          { label: "全量 14 组场景", description: "覆盖工作区 13 组与代理管理器第 14 组全部细项" },
          { label: "仅已切流页面", description: "仅对比设置页、远程会话页与定时任务页" },
          { label: "仅引擎与阅读器", description: "仅对比 Markdown 代码块与右侧多标签 Diff" },
        ],
      },
      {
        id: "q-theme",
        header: "主题矩阵",
        question: "需要包含哪几套视觉主题组合？",
        options: [
          { label: "浅色 + 深色 + 自定义背景图", description: "严格按第 5.2 节要求，在第 1/8/12/13 组加拍背景图" },
          { label: "仅浅色与深色", description: "跳过自定义背景图主题" },
        ],
      },
      {
        id: "q-report",
        header: "产物输出",
        question: "差异像素检查完成后如何输出报告？",
        options: [
          { label: "按域输出 report.json 与差异图", description: "写入 temp/parity/<域>/ 并高亮差异像素" },
          { label: "仅输出汇总清单", description: "只保留计数摘要" },
        ],
      },
    ],
  },
});

export const PARITY_COMMAND_APPROVAL_REQUEST = Object.freeze({
  id: "req-cmd-approve-1",
  threadId: "th-approvals",
  method: "item/commandExecution/requestApproval",
  params: {
    command: "git status --short && node scripts/check-harness-assets.mjs",
    cwd: WORKSPACE_ROOT_ALPHA,
    reason: "需要校验工作区资源清单与静态文件完整性，不修改任何受跟踪源码。",
    availableDecisions: ["accept", "acceptForSession", "decline"],
  },
});

export const PARITY_QUEUED_MESSAGES = Object.freeze([
  {
    id: "q-msg-1",
    prompt: "第一步：汇总所有前端模块行数并按域归档。",
    text: "第一步：汇总所有前端模块行数并按域归档。",
    createdAtMs: FROZEN_NOW_MS - 30_000,
    submission: { status: "queued" },
  },
  {
    id: "q-msg-2",
    prompt: "第二步：补充自定义背景图在窄屏下的对比度核验。",
    text: "第二步：补充自定义背景图在窄屏下的对比度核验。",
    createdAtMs: FROZEN_NOW_MS - 15_000,
    submission: { status: "queued" },
  },
]);

export function buildSharedSettingsFixture() {
  return {
    ok: true,
    snapshot: {
      revision: 3,
      epoch: "parity-shared-epoch-1",
      instanceRevision: 2,
      stored: {
        conversationWidth: true,
        projectThreadLimit: true,
        sessionTypes: true,
        sessionInstances: true,
        sessionFilter: true,
        sidebar: true,
        newChat: true,
        notifications: true,
      },
      settings: {
        conversationWidth: 950,
        projectThreadLimit: 10,
        sessionTypes: {
          codex: true,
          claude: true,
          antigravity: true,
        },
        sessionInstances: {
          "codex:local": true,
          "claude:local": true,
          "antigravity:local": true,
        },
        sessionFilter: "all",
        sidebar: {
          mode: "project",
          chats: "updated_at",
          projects: "manual",
          pinned: "manual",
        },
        newChat: {},
        notifications: {
          enabled: true,
          approval: true,
          question: true,
          completed: true,
          failed: false,
        },
        sendShortcut: "enter",
        sessionSendMode: "queue",
        conversationNaming: {
          enabled: true,
          instanceId: "codex:local",
          model: "gpt-5.4-mini",
          systemPrompt: "请根据用户首条核心任务生成简洁中文标题，不超过 24 字。",
          maxTitleChars: 36,
          refreshEnabled: true,
        },
      },
    },
  };
}

export function buildInstanceSettingsRecord(instanceId = "codex:local", section = "general", { empty = false } = {}) {
  const inst = PARITY_INSTANCES.find(item => item.id === instanceId) || PARITY_INSTANCES[0];
  if (section === "hooks") {
    const hookRows = empty
      ? []
      : [
          {
            id: "hook-pre-tool",
            name: "PreToolUse · 路径范围保护",
            description: "阻止向工作区外部目录写入临时文件",
            enabled: true,
            canToggle: true,
          },
          {
            id: "hook-post-format",
            name: "PostToolUse · Biome 自动检查",
            description: "编辑脚本文件后输出格式化提示",
            enabled: false,
            canToggle: true,
          },
        ];
    return {
      ok: true,
      instanceId: inst.id,
      backend: inst.backend,
      section: "hooks",
      revision: "hooks-rev-1",
      preferenceRevision: "pref-rev-1",
      readOnly: false,
      path: inst.backend === "codex" ? "C:\\Users\\dev\\.codex\\hooks.json" : "C:\\Users\\dev\\.claude\\settings.json",
      inventory: {
        enabled: !empty,
        data: hookRows,
      },
      settings: {},
    };
  }
  return {
    ok: true,
    instanceId: inst.id,
    backend: inst.backend,
    section: "general",
    revision: "inst-rev-1",
    preferenceRevision: "pref-rev-1",
    readOnly: false,
    path: inst.backend === "codex" ? "C:\\Users\\dev\\.codex\\config.toml" : "C:\\Users\\dev\\.claude\\settings.json",
    runtime: {
      installed: true,
      version: inst.backend === "codex" ? "0.118.0" : inst.backend === "claude" ? "2.1.12" : "1.4.2",
      latestVersion: inst.backend === "codex" ? "0.118.0" : inst.backend === "claude" ? "2.1.12" : "1.4.2",
      hasUpdate: false,
      updating: false,
      updateStrategy: "two-step",
      path: inst.executable,
      installSource: "官方原生安装",
      lastCheckedAtMs: FROZEN_NOW_MS - 30 * 60_000,
    },
    connection: {
      mode: "account",
      authenticated: true,
      email: "parity-tester@elves.local",
      plan: inst.backend === "codex" ? "Pro" : inst.backend === "claude" ? "Max" : "Ultra",
      canConfigureApi: inst.backend !== "antigravity",
      canLogin: true,
      canLogout: inst.backend === "antigravity",
    },
    capabilities: {
      promptSuggestions: true,
      sideThreads: true,
      websocket: true,
    },
    websocket: { supported: true, enabled: true, state: "official", canToggle: false },
    models: SHORT_MODELS.map(item => ({ id: item.model, label: item.displayName, description: item.description })),
    settings: {
      hiddenModelIds: [],
      ultraReasoningEnabled: true,
      disableAutoUpdate: false,
      promptSuggestions: true,
      sideThreadsEnabled: true,
      persistentSideThreads: true,
      memoriesEnabled: true,
      todo: true,
      memories: true,
      memoriesAllowTools: true,
      multiAgent: true,
      goals: true,
      awaySummaryEnabled: true,
      promptSuggestionEnabled: true,
      compactionModel: "session",
      fastModeEnabled: false,
    },
    extraSettings: [],
  };
}

export function buildPermissionsRecord(instanceId = "codex:local") {
  const inst = PARITY_INSTANCES.find(item => item.id === instanceId) || PARITY_INSTANCES[0];
  return {
    ok: true,
    instanceId: inst.id,
    backend: inst.backend,
    revision: "perm-rev-1",
    readOnly: false,
    path: inst.backend === "codex" ? "C:\\Users\\dev\\.codex\\config.toml" : "C:\\Users\\dev\\.claude\\settings.json",
    supportedModes: inst.backend === "codex" ? ["auto", "guardian-approvals", "full-access"] : ["default", "acceptEdits", "plan", "auto"],
    settings: inst.backend === "codex" ? { approvalPolicy: "on-request", sandboxMode: "workspace-write" } : { permissionMode: "default" },
  };
}

export function buildInstructionsRecord(instanceId = "codex:local", { empty = false } = {}) {
  const inst = PARITY_INSTANCES.find(item => item.id === instanceId) || PARITY_INSTANCES[0];
  return {
    ok: true,
    instanceId: inst.id,
    backend: inst.backend,
    revision: "instr-rev-1",
    exists: !empty,
    path: inst.backend === "codex" ? "C:\\Users\\dev\\.codex\\AGENTS.md" : "C:\\Users\\dev\\.claude\\CLAUDE.md",
    content: empty
      ? ""
      : ["# 全局开发约束", "", "- 始终使用简体中文回复并附带可复现验证命令。", "- 禁止修改与当前任务无关的存量文件或放宽门禁配置。"].join("\n"),
  };
}

export function buildMcpSnapshot({ empty = false } = {}) {
  const instances = PARITY_INSTANCES.map(inst => ({
    id: inst.id,
    backend: inst.backend,
    name: inst.backend === "codex" ? "Codex" : inst.backend === "claude" ? "Claude" : "Antigravity",
    label: inst.label,
    isWsl: false,
    distribution: "",
    available: true,
    configPath: `C:\\Users\\dev\\.${inst.backend}\\mcp.json`,
    revision: `mcp-inst-rev-${inst.backend}`,
    hiddenInSidebar: false,
  }));
  const servers = empty
    ? []
    : [
        {
          id: "context7",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
          enabled: { "codex:local": true, "claude:local": true, "antigravity:local": false },
        },
        {
          id: "sequential-thinking",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
          enabled: { "codex:local": true, "claude:local": false, "antigravity:local": true },
        },
        {
          id: "elves-docs-http",
          transport: "http",
          url: "http://127.0.0.1:48080/mcp",
          enabled: { "codex:local": false, "claude:local": true, "antigravity:local": true },
        },
      ];
  return {
    ok: true,
    snapshotSeq: 1,
    registryRevision: "mcp-reg-rev-1",
    instanceRevisions: Object.fromEntries(instances.map(item => [item.id, item.revision])),
    instances,
    servers,
    discovered: empty ? [] : [{ id: "local-sqlite", sourceInstanceId: "codex:local", transport: "stdio" }],
  };
}

export function buildSkillsSnapshot({ empty = false } = {}) {
  const instances = PARITY_INSTANCES.map(inst => ({
    id: inst.id,
    backend: inst.backend,
    name: inst.backend === "codex" ? "Codex" : inst.backend === "claude" ? "Claude" : "Antigravity",
    label: inst.label,
    isWsl: false,
    distribution: "",
    available: true,
    readsAgentsSkills: inst.backend !== "claude",
    skillsDirPath: `C:\\Users\\dev\\.agents\\skills`,
    revision: `skills-inst-rev-${inst.backend}`,
    hiddenInSidebar: false,
  }));
  const skills = empty
    ? []
    : [
        {
          id: "root-cause-analysis",
          name: "根因分析工作流",
          description: "遇到缺陷或回归时先复现定位根因，再实施最小化修复。",
          fileCount: 3,
          totalBytes: 14820,
          enabled: { "codex:local": true, "claude:local": true, "antigravity:local": true },
        },
        {
          id: "figma-page-design-qa-fix",
          name: "设计稿视觉走查",
          description: "逐项比对页面与设计稿的尺寸、配色、层次与交互状态。",
          fileCount: 2,
          totalBytes: 9410,
          enabled: { "codex:local": true, "claude:local": false, "antigravity:local": true },
        },
      ];
  return {
    ok: true,
    snapshotSeq: 1,
    registryRevision: "skills-reg-rev-1",
    instanceRevisions: Object.fromEntries(instances.map(item => [item.id, item.revision])),
    instances,
    skills,
    discovered: [],
  };
}

export function buildWorkspaceFilesFixture() {
  return {
    "README.md": [
      "# Elves Alpha 工作区",
      "",
      "本文件用于验证右侧多标签文件预览、Markdown 文件渲染与手机端全屏文件导航。",
      "",
      "## 核心模块",
      "",
      "- `src/app.ts`：应用主入口与状态装配",
      "- `demo.html`：独立隔离源 HTML 沙箱预览样本",
      "- `docs/design-spec.pdf`：产品设计规范文档",
      "",
      "```ts",
      "export const WORKSPACE_NAME = 'Elves Alpha';",
      "```",
    ].join("\n"),
    "src/app.ts": [
      "export interface BootOptions {",
      "  readonly workspaceRoot: string;",
      "  readonly strictCsp: boolean;",
      "  readonly themeMode: 'light' | 'dark';",
      "}",
      "",
      "export function bootWorkspace(options: BootOptions): string {",
      "  const summary = `[Elves] Booting workspace at ${options.workspaceRoot} with strictCsp=${String(options.strictCsp)} and theme=${options.themeMode}`;",
      "  return summary;",
      "}",
    ].join("\n"),
    "demo.html": [
      "<!doctype html>",
      '<html lang="zh-CN">',
      '<head><meta charset="utf-8"><title>Elves HTML 预览样本</title></head>',
      '<body style="font-family:sans-serif;padding:24px;background:#f8fafc;color:#0f172a;">',
      "  <h1>Elves 隔离源 HTML 预览</h1>",
      "  <p>用于第 10 组右侧多标签页 HTML 预览对拍验证（离线确定性内容）。</p>",
      "</body>",
      "</html>",
    ].join("\n"),
  };
}

export const PARITY_WORKSPACE_DIFF_TEXT = [
  "diff --git a/src/app.ts b/src/app.ts",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,10 +1,12 @@",
  " export interface BootOptions {",
  "   readonly workspaceRoot: string;",
  "   readonly strictCsp: boolean;",
  "-  readonly themeMode: 'light' | 'dark';",
  "+  readonly themeMode: 'light' | 'dark' | 'custom-bg';",
  "+  readonly preserveScrollAnchor: boolean;",
  " }",
  " ",
  " export function bootWorkspace(options: BootOptions): string {",
  "-  const summary = `[Elves] Booting legacy workspace at ${options.workspaceRoot} without strict deterministic viewport synchronization`;",
  "+  const summary = `[Elves] Booting workspace at ${options.workspaceRoot} with strictCsp=${String(options.strictCsp)}, theme=${options.themeMode}, preserveScrollAnchor=${String(options.preserveScrollAnchor)} — verifying both horizontal scroll and automatic line wrap modes cleanly`;",
  "   return summary;",
  " }",
].join("\n");

export function buildRemoteAccessPreset(preset = "disabled") {
  const authorizedDevices = [
    {
      id: "dev-phone-1",
      name: "Pixel 9 Pro · 移动网页",
      createdAtMs: FROZEN_NOW_MS - 7 * 86400_000,
      lastSeenAtMs: FROZEN_NOW_MS - 15 * 60_000,
      expiresAtMs: FROZEN_NOW_MS + 30 * 86400_000,
    },
    {
      id: "dev-pad-2",
      name: "iPad Air · Safari PWA",
      createdAtMs: FROZEN_NOW_MS - 2 * 86400_000,
      lastSeenAtMs: FROZEN_NOW_MS - 3 * 3600_000,
      expiresAtMs: FROZEN_NOW_MS + 10 * 365 * 86400_000,
    },
  ];
  const baseCredentials = {
    status: "ok",
    accessKeyConfigured: true,
    hasAccessKey: true,
    key: PARITY_ACCESS_KEY,
    maskedKey: "Elves-***-2026!",
    loginLocked: preset === "error",
    ngrokTokenConfigured: preset === "enabled-zrok",
    ngrokToken: preset === "enabled-zrok" ? "2parityNgrokAuthTokenSample0000123456" : "",
    frpToken: "parity-frp-secret-token-2026",
  };
  const baseFrpConfig = {
    serverAddr: "frp.elves.example.com",
    serverPort: 7000,
    remotePort: 18443,
    publicOrigin: "https://remote.elves.example.com",
    httpsMode: "provider",
  };

  if (preset === "disabled") {
    return {
      credentials: baseCredentials,
      statusPayload: {
        status: "ok",
        running: false,
        serviceConnected: true,
        accessKeyConfigured: true,
        loginLocked: false,
        error: "",
        settings: {
          enabled: false,
          ngrokEnabled: false,
          bindHost: "127.0.0.1",
          port: 45222,
          zrokSetupValue: "",
          deviceSessionHours: 0,
          readOnly: false,
          allowApprovals: true,
        },
        primary: {
          provider: "frp",
          switching: false,
          frp: { state: "stopped", config: baseFrpConfig, configMatchesActive: true, error: "" },
        },
        zrok: { state: "stopped", installed: true, bound: false, running: false, fixedName: "", publicUrl: "" },
        ngrok: { configured: false, state: "stopped" },
        devices: [],
      },
    };
  }

  if (preset === "enabled-zrok") {
    return {
      credentials: baseCredentials,
      statusPayload: {
        status: "ok",
        running: true,
        serviceConnected: true,
        accessKeyConfigured: true,
        loginLocked: false,
        error: "",
        settings: {
          enabled: true,
          ngrokEnabled: true,
          bindHost: "127.0.0.1",
          port: 45222,
          zrokSetupValue: "zrok_parity_token_sample_2026",
          deviceSessionHours: 72,
          readOnly: false,
          allowApprovals: true,
        },
        primary: {
          provider: "zrok",
          switching: false,
          frp: { state: "stopped", config: baseFrpConfig, configMatchesActive: true, error: "" },
        },
        zrok: {
          state: "ready",
          installed: true,
          bound: true,
          running: true,
          fixedName: "elves-parity-demo",
          publicUrl: "https://elves-parity-demo.shares.zrok.io",
        },
        ngrok: { configured: true, state: "ready", publicUrl: "https://elves-parity.ngrok-free.app" },
        devices: authorizedDevices,
      },
    };
  }

  if (preset === "readonly") {
    return {
      credentials: baseCredentials,
      statusPayload: {
        status: "ok",
        running: true,
        serviceConnected: true,
        accessKeyConfigured: true,
        loginLocked: false,
        error: "",
        settings: {
          enabled: true,
          ngrokEnabled: false,
          bindHost: "127.0.0.1",
          port: 45222,
          zrokSetupValue: "",
          deviceSessionHours: 24,
          readOnly: true,
          allowApprovals: false,
        },
        primary: {
          provider: "frp",
          switching: false,
          frp: { state: "ready", config: baseFrpConfig, configMatchesActive: true, error: "" },
        },
        zrok: { state: "stopped", installed: true, bound: false, running: false, fixedName: "", publicUrl: "" },
        ngrok: { configured: false, state: "stopped" },
        devices: authorizedDevices,
      },
    };
  }

  if (preset === "error") {
    return {
      credentials: baseCredentials,
      statusPayload: {
        status: "ok",
        running: false,
        serviceConnected: true,
        accessKeyConfigured: true,
        loginLocked: true,
        error: "端口 45222 已被其他本地进程占用，请更换监听端口后重试。",
        settings: {
          enabled: true,
          ngrokEnabled: false,
          bindHost: "127.0.0.1",
          port: 45222,
          zrokSetupValue: "",
          deviceSessionHours: 0,
          readOnly: false,
          allowApprovals: true,
        },
        primary: {
          provider: "frp",
          switching: false,
          frp: {
            state: "error",
            config: baseFrpConfig,
            configMatchesActive: true,
            error: "连接 frp.elves.example.com:7000 超时（TLS 握手失败），请核对服务端地址与 Token。",
          },
        },
        zrok: { state: "error", installed: true, bound: true, running: false, fixedName: "elves-parity-demo", error: "zrok 公网节点鉴权失败。" },
        ngrok: { configured: false, state: "stopped" },
        devices: authorizedDevices,
      },
    };
  }

  // enabled-frp（默认开启态）
  return {
    credentials: baseCredentials,
    statusPayload: {
      status: "ok",
      running: true,
      serviceConnected: true,
      accessKeyConfigured: true,
      loginLocked: false,
      error: "",
      settings: {
        enabled: true,
        ngrokEnabled: false,
        bindHost: "127.0.0.1",
        port: 45222,
        zrokSetupValue: "",
        deviceSessionHours: 0,
        readOnly: false,
        allowApprovals: true,
      },
      primary: {
        provider: "frp",
        switching: false,
        frp: { state: "ready", config: baseFrpConfig, configMatchesActive: true, error: "" },
      },
      zrok: { state: "stopped", installed: true, bound: false, running: false, fixedName: "", publicUrl: "" },
      ngrok: { configured: false, state: "stopped" },
      devices: authorizedDevices,
    },
  };
}

export function buildScheduledTasksFixture() {
  return [
    {
      id: "sched-daily-1",
      name: "每日代码质量巡检",
      enabled: true,
      status: "active",
      backend: "codex",
      instanceId: "codex:local",
      model: "gpt-5.4",
      reasoningEffort: "medium",
      projectId: "proj-alpha",
      prompt: "检查仓库静态资源清单、架构棘轮基线与最近提交中的潜在回归，汇总为简明巡检结论。",
      schedule: { kind: "cron", cron: "0 9 * * *", timezone: "Asia/Shanghai" },
      nextRunAtMs: FROZEN_NOW_MS + 21 * 3600_000,
      lastRunAtMs: FROZEN_NOW_MS - 3 * 3600_000,
      lastRunStatus: "success",
      lastThreadId: "th-conv-rich",
      recentRuns: [
        { atMs: FROZEN_NOW_MS - 3 * 3600_000, source: "scheduled", status: "success", threadId: "th-conv-rich", error: null },
        { atMs: FROZEN_NOW_MS - 27 * 3600_000, source: "scheduled", status: "success", threadId: "th-tools", error: null },
        { atMs: FROZEN_NOW_MS - 51 * 3600_000, source: "manual", status: "failed", threadId: null, error: "上游响应超时（HTTP 504），未自动重试。" },
        { atMs: FROZEN_NOW_MS - 75 * 3600_000, source: "recovery", status: "success", threadId: "th-stream-code", error: null },
        { atMs: FROZEN_NOW_MS - 99 * 3600_000, source: "scheduled", status: "success", threadId: "th-conv-rich", error: null },
      ],
    },
    {
      id: "sched-running-2",
      name: "每 2 小时依赖安全扫描",
      enabled: true,
      status: "running",
      backend: "claude",
      instanceId: "claude:local",
      model: "claude-sonnet-4-5",
      reasoningEffort: "high",
      projectId: "proj-beta",
      prompt: "核对 lockfile 中直接依赖的精确版本号与许可协议变更。",
      schedule: { kind: "interval", intervalMinutes: 120, startAtMs: FROZEN_NOW_MS - 2 * 3600_000, timezone: "Asia/Shanghai" },
      nextRunAtMs: FROZEN_NOW_MS + 2 * 3600_000,
      lastRunAtMs: FROZEN_NOW_MS - 2 * 60_000,
      lastRunStatus: "success",
      lastThreadId: "th-beta-1",
      recentRuns: [{ atMs: FROZEN_NOW_MS - 2 * 60_000, source: "scheduled", status: "success", threadId: "th-beta-1", error: null }],
    },
    {
      id: "sched-error-3",
      name: "工作日构建产物核验",
      enabled: true,
      status: "error",
      backend: "codex",
      instanceId: "codex:local",
      model: "gpt-5.4-mini",
      reasoningEffort: "low",
      projectId: "proj-alpha",
      prompt: "核对预加载清单与内嵌静态资源哈希摘要是否完全一致。",
      schedule: { kind: "cron", cron: "30 9 * * 1-5", timezone: "Asia/Shanghai" },
      nextRunAtMs: FROZEN_NOW_MS + 21.5 * 3600_000,
      lastRunAtMs: FROZEN_NOW_MS - 2.5 * 3600_000,
      lastRunStatus: "failed",
      lastError: "目标实例返回连接被拒绝（rt=-101），请核对本机服务状态。",
      lastThreadId: null,
      recentRuns: [
        {
          atMs: FROZEN_NOW_MS - 2.5 * 3600_000,
          source: "scheduled",
          status: "failed",
          threadId: null,
          error: "目标实例返回连接被拒绝（rt=-101），请核对本机服务状态。",
        },
      ],
    },
    {
      id: "sched-paused-4",
      name: "每周一三五性能回归基线",
      enabled: false,
      status: "paused",
      backend: "antigravity",
      instanceId: "antigravity:local",
      model: "gemini-2.5-pro",
      reasoningEffort: "medium",
      projectId: "proj-alpha",
      prompt: "汇总近一周 400 行代码块与 200 行表格的帧间隔 P95 数据。",
      schedule: { kind: "cron", cron: "0 10 * * 1,3,5", timezone: "Asia/Shanghai" },
      nextRunAtMs: null,
      lastRunAtMs: FROZEN_NOW_MS - 5 * 86400_000,
      lastRunStatus: "success",
      lastThreadId: "th-stream-code",
      recentRuns: [],
    },
    {
      id: "sched-done-5",
      name: "一次性发版前检查清单",
      enabled: false,
      status: "completed",
      backend: "codex",
      instanceId: "codex:local",
      model: "gpt-5.4",
      reasoningEffort: "high",
      projectId: "proj-alpha",
      prompt: "验证版本号、签名配置与发布说明条目齐全。",
      schedule: { kind: "once", startAtMs: FROZEN_NOW_MS - 24 * 3600_000, timezone: "Asia/Shanghai" },
      nextRunAtMs: null,
      lastRunAtMs: FROZEN_NOW_MS - 24 * 3600_000,
      lastRunStatus: "success",
      lastThreadId: "th-conv-rich",
      recentRuns: [{ atMs: FROZEN_NOW_MS - 24 * 3600_000, source: "scheduled", status: "success", threadId: "th-conv-rich", error: null }],
    },
  ];
}

// 第 14 组「独立代理管理器」确定性只读数据（旧版 6072e9be6 与新版共用同一套 Tauri manager_command 夹具）。
export function buildProxyManagerFixture() {
  const settings = {
    harness: { desktopPort: 45223 },
    codexHomePath: "C:\\Users\\dev\\.codex",
    relayProfilesEnabled: true,
    localProxyStartupEnabled: true,
    lanProxyEnabled: false,
    remoteAccess: {
      enabled: false,
      ngrokEnabled: false,
      bindHost: "127.0.0.1",
      port: 45222,
      zrokSetupValue: "",
      deviceSessionHours: 0,
      readOnly: false,
      allowApprovals: true,
    },
    layeredCompactionEnabled: true,
    layeredCompactionRetainRecentRoundEnabled: true,
    layeredCompactionRetainTokens: 8000,
    layeredCompactionPromptOverride: "请压缩历史对话为结构化工作记忆，保留已确认约束、文件路径与未决问题。",
    layeredCompactionModelOverrideEnabled: true,
    layeredCompactionModelUsage: "cacheMiss",
    layeredCompactionModels: {
      gpt: "gpt-5.4-mini",
      claude: "claude-haiku-4-5",
      other: "gpt-5.4-mini",
    },
    layeredCompactionModel: "gpt-5.4-mini",
    relayProfiles: [
      {
        id: "relay-primary-1",
        name: "主力多协议网关（东京）",
        baseUrl: "https://gateway-tyo.elves.example.com/v1",
        apiKey: "sk-parity-primary-key-0001",
        userAgent: "Elves-Proxy/1.9",
        enabled: true,
        protocol: "openai_responses",
        detectedProtocols: [
          { protocol: "openai_responses", endpoint: "/v1/responses", supported: true, latencyMs: 142 },
          { protocol: "openai_chat_completions", endpoint: "/v1/chat/completions", supported: true, latencyMs: 158 },
          { protocol: "anthropic_messages", endpoint: "/v1/messages", supported: true, latencyMs: 166 },
        ],
        detectedAtMs: FROZEN_NOW_MS - 3600_000,
      },
      {
        id: "relay-backup-2",
        name: "备用直连渠道（新加坡）",
        baseUrl: "https://gateway-sin.elves.example.com/v1",
        apiKey: "sk-parity-backup-key-0002",
        userAgent: "",
        enabled: true,
        protocol: "anthropic_messages",
        detectedProtocols: [
          { protocol: "anthropic_messages", endpoint: "/v1/messages", supported: true, latencyMs: 195 },
          { protocol: "openai_chat_completions", endpoint: "/v1/chat/completions", supported: true, latencyMs: 210 },
        ],
        detectedAtMs: FROZEN_NOW_MS - 7200_000,
      },
      {
        id: "relay-disabled-3",
        name: "归档测试渠道（已停用）",
        baseUrl: "https://sandbox.elves.example.com/v1",
        apiKey: "sk-parity-sandbox-key-0003",
        userAgent: "",
        enabled: false,
        protocol: "openai_chat_completions",
        detectedProtocols: [],
        detectedAtMs: 0,
      },
    ],
    activeRelayId: "relay-primary-1",
    aggregateRelayProfiles: [
      {
        id: "agg-prod-1",
        name: "主备容灾聚合组",
        strategy: "priority_failover",
        members: [
          { relayId: "relay-primary-1", weight: 1, priority: 1 },
          { relayId: "relay-backup-2", weight: 1, priority: 2 },
        ],
      },
    ],
    activeAggregateRelayId: "",
    cliWrapperEnabled: false,
    cliWrapperBaseUrl: "",
    cliWrapperApiKey: "",
    cliWrapperApiKeyEnv: "",
  };

  const logEntries = [
    {
      id: "log-req-101",
      state: "completed",
      transport: "http",
      timestampMs: FROZEN_NOW_MS - 90_000,
      method: "POST",
      path: "/v1/responses",
      remoteAddr: "127.0.0.1:53214",
      model: "gpt-5.4",
      upstreamRequestModel: "gpt-5.4",
      upstreamResponseModel: "gpt-5.4-2026-03",
      reasoningTokens: 412,
      outputTokens: 688,
      reasoningEffort: "medium",
      relayId: "relay-primary-1",
      relayName: "主力多协议网关（东京）",
      inboundProtocol: "openai_responses",
      outboundProtocol: "openai_responses",
      passthrough: true,
      statusCode: 200,
      upstreamStatusCode: 200,
      outcome: "succeeded",
      firstTokenMs: 310,
      durationMs: 2420,
      stream: true,
      requestBytes: 12480,
      responseBytes: 4920,
      responseCapturedBytes: 4920,
      responseTruncated: false,
      requestBody: JSON.stringify({ model: "gpt-5.4", reasoning: { effort: "medium" }, input: [{ role: "user", content: "核对协议网关转换日志" }] }, null, 2),
      responseBody: JSON.stringify(
        {
          id: "resp_parity_101",
          status: "completed",
          usage: { input_tokens: 1840, output_tokens: 688, output_tokens_details: { reasoning_tokens: 412 }, input_tokens_details: { cached_tokens: 1024 } },
          output: [{ type: "message", content: [{ type: "output_text", text: "本地协议代理运行正常，转发耗时 2.42s。" }] }],
        },
        null,
        2,
      ),
    },
    {
      id: "log-req-102",
      state: "completed",
      transport: "http",
      timestampMs: FROZEN_NOW_MS - 310_000,
      method: "POST",
      path: "/v1/messages",
      remoteAddr: "127.0.0.1:53198",
      model: "claude-sonnet-4-5",
      upstreamRequestModel: "claude-sonnet-4-5",
      upstreamResponseModel: "claude-sonnet-4-5",
      outputTokens: 520,
      compactionRequested: true,
      layeredCompactionTriggered: true,
      layeredCompactionRetainTokens: 8000,
      layeredCompactionRetainedItems: 4,
      independentCompactionModel: "claude-haiku-4-5",
      independentCompactionUsage: "cacheMiss",
      relayId: "relay-backup-2",
      relayName: "备用直连渠道（新加坡）",
      inboundProtocol: "anthropic_messages",
      outboundProtocol: "anthropic_messages",
      passthrough: false,
      statusCode: 200,
      upstreamStatusCode: 200,
      outcome: "succeeded",
      firstTokenMs: 420,
      durationMs: 3150,
      stream: true,
      requestBytes: 48200,
      responseBytes: 3810,
      responseCapturedBytes: 3810,
      responseTruncated: false,
      requestBody: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 4096, messages: [{ role: "user", content: "执行分层上下文压缩检查" }] }, null, 2),
      responseBody: JSON.stringify(
        { id: "msg_parity_102", type: "message", usage: { input_tokens: 12400, output_tokens: 520, cache_read_input_tokens: 8200 } },
        null,
        2,
      ),
    },
    {
      id: "log-req-103",
      state: "completed",
      transport: "http",
      timestampMs: FROZEN_NOW_MS - 640_000,
      method: "POST",
      path: "/v1/chat/completions",
      remoteAddr: "127.0.0.1:53120",
      model: "gpt-5.4-mini",
      relayId: "relay-primary-1",
      relayName: "主力多协议网关（东京）",
      inboundProtocol: "openai_chat_completions",
      outboundProtocol: "openai_responses",
      statusCode: 502,
      upstreamStatusCode: 502,
      outcome: "failed",
      errorCode: "UPSTREAM_BAD_GATEWAY",
      error: "上游返回 HTTP 502 Bad Gateway",
      durationMs: 880,
      stream: false,
      requestBytes: 2140,
      responseBytes: 256,
      responseCapturedBytes: 256,
      responseTruncated: false,
      requestBody: JSON.stringify({ model: "gpt-5.4-mini", messages: [{ role: "user", content: "健康探测" }] }, null, 2),
      responseBody: JSON.stringify({ error: { code: "UPSTREAM_BAD_GATEWAY", message: "上游返回 HTTP 502 Bad Gateway" } }, null, 2),
    },
  ];

  return {
    revision: "mgr-rev-1",
    settingsResult: {
      status: "ok",
      message: "已读取配置。",
      revision: "mgr-rev-1",
      settings,
      settingsPath: "C:\\Users\\dev\\.elves\\settings.json",
      codexHome: "C:\\Users\\dev\\.codex",
      proxyPort: 45221,
      layeredCompactionDefaultPrompt: "请提炼上下文中的关键目标、代码变更、结论与待办项。",
    },
    providersResult: {
      status: "ok",
      message: "已读取可导入渠道。",
      dbPath: "C:\\Users\\dev\\.ccs\\providers.db",
      providers: [{ sourceId: "ccs-1", name: "CCS 导入样例渠道", baseUrl: "https://ccs.elves.example.com/v1", apiKey: "sk-ccs-sample-0001" }],
    },
    activeRelayModelsResult: {
      status: "ok",
      message: "已读取渠道模型列表。",
      activeRouteName: "主力多协议网关（东京）",
      models: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "claude-sonnet-4-5", "claude-haiku-4-5", "gemini-2.5-pro"],
    },
    proxyStatusResult: {
      status: "ok",
      message: "本地代理运行中。",
      enabled: true,
      startupEnabled: true,
      listening: true,
      host: "127.0.0.1",
      port: 45221,
      lanListening: false,
      lanAddresses: ["192.168.1.24"],
      activeTargetType: "single",
      activeRelayId: "relay-primary-1",
      activeRelayName: "主力多协议网关（东京）",
      aggregateRelayName: null,
      upstreamBaseUrl: "https://gateway-tyo.elves.example.com/v1",
      logPath: "C:\\Users\\dev\\.elves\\proxy-requests.jsonl",
      latestRequestAtMs: FROZEN_NOW_MS - 90_000,
      recentCount: logEntries.length,
      settingsError: null,
    },
    proxyLogsResult: {
      status: "ok",
      message: "已读取请求日志。",
      path: "C:\\Users\\dev\\.elves\\proxy-requests.jsonl",
      entries: logEntries.map(({ requestBody, responseBody, ...summary }) => summary),
      limit: 1000,
    },
    logDetailsById: Object.fromEntries(logEntries.map(entry => [entry.id, entry])),
  };
}
