#!/usr/bin/env node
// 离线统计与分析 Elves 诊断日志（~/.elves/elves.log）中不同实例的会话发送分阶段耗时。
// 用法示例：
//   node scripts/analyze-send-timing.mjs
//   node scripts/analyze-send-timing.mjs --backend antigravity --since 24h --top 15
//   node scripts/analyze-send-timing.mjs --file path/to/elves.log --include-history --json

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const STAGE_LABELS = {
  // 前端阶段
  "client.precheckMs": "前端发送前校验与新会话目录准备",
  "client.projectTrustMs": "前端 Claude 目录信任检查/确认",
  "client.receiptPersistMs": "前端本地回执落盘(IndexedDB)",
  "client.requestMs": "前端 HTTP /api/action 往返",
  "client.postSyncMs": "前端回执后刷新会话正文",
  "client.renderMs": "对应消息或队列实际 DOM 渲染",
  "client.queueRenderMs": "引导条目移除时的队列 DOM 渲染",
  // 后端公共框架阶段
  "backend.httpValidateMs": "后端 HTTP 鉴权与入参校验",
  "backend.authCheckMs": "后端设备授权与删除回执核对",
  "backend.receiptReserveMs": "后端回执占位与查重",
  "backend.receiptFlushMs": "后端待处理回执刷盘",
  "backend.permissionLookupMs": "后端会话权限查询与校验",
  "backend.attachmentsStageMs": "后端图片/文件附件暂存与路径映射",
  "backend.resolveProjectMs": "后端新建会话解析项目目录",
  "backend.backendTotalMs": "后端实例适配器总耗时(含下方细分)",
  "backend.postAcceptMs": "后端受理后置处理(命名/权限/置顶)",
  "backend.receiptFinalizeMs": "后端回执终态写盘",
  // Codex 细分
  "backend.codexDefaultsMs": "Codex 新建默认值解析",
  "backend.codexProjectResolveMs": "Codex 新建项目核对/建目录",
  "backend.codexAutoCompactMs": "Codex 自动压缩阈值计算",
  "backend.codexThreadStartMs": "Codex RPC thread/start",
  "backend.codexRememberSettingsMs": "Codex 保存会话初始设置",
  "backend.codexReadIdentityMs": "Codex 入口 RPC thread/read",
  "backend.codexCheckRunningMs": "Codex 执行状态与压缩核对",
  "backend.codexStoreCommitMs": "Codex 发送意图落盘",
  "backend.codexRecheckThreadMs": "Codex 派发前二次 thread/read 复核",
  "backend.codexEnsureLoadedMs": "Codex 会话加载/恢复总耗时",
  "backend.codexResumeConfigMs": "Codex resume 前配置读取",
  "backend.codexThreadResumeMs": "Codex RPC thread/resume",
  "backend.codexTurnStartMs": "Codex RPC turn/start",
  "backend.codexPostStartMs": "Codex 派发后状态回写",
  // Claude 细分
  "backend.claudeLockWaitMs": "Claude 等待会话写锁",
  "backend.claudeExternalHolderCheckMs": "Claude 外部进程占用核对",
  "backend.claudeValidatePermMs": "Claude 校验权限模式",
  "backend.claudeProjectTrustMs": "Claude 服务端目录信任核对",
  "backend.claudeLinuxCwdMs": "Claude 转换 WSL 路径",
  "backend.claudeSpawnMs": "Claude 启动/接回 WSL 宿主总耗时",
  "backend.claudeSpawnCatalogMs": "Claude spawn 目录与能力获取",
  "backend.claudeSpawnScriptsMs": "Claude spawn 宿主脚本安装/路径换算",
  "backend.claudeSpawnHolderCheckMs": "Claude spawn 外部占用复核",
  "backend.claudeSpawnLaunchIoMs": "Claude spawn 启动 WSL IO 与握手",
  "backend.claudeSharedSyncMs": "Claude 控制请求 shared_sync",
  "backend.claudeQueuePersistMs": "Claude 待发队列持久化",
  "backend.claudeAdmissionMs": "Claude 派发准入标记",
  "backend.claudeApplyPermissionsMs": "Claude 下发权限模式",
  "backend.claudeApplyModelMs": "Claude 下发模型/思考深度",
  "backend.claudePersistConversationMs": "Claude 会话元数据落盘",
  "backend.claudeSharedSendMs": "Claude 控制请求 shared_send",
  "backend.claudeWriteInputMs": "Claude 直发写入 stdin",
  "backend.claudeFinalizeQueueMs": "Claude 派发后清理队列并落盘",
  // Antigravity 细分
  "backend.agyLockWaitMs": "AGY 等待会话写锁",
  "backend.agyExternalOccupiedCheckMs": "AGY 外部应用占用检查",
  "backend.agyLinuxCwdMs": "AGY 转换 WSL 路径",
  "backend.agyEnsureRuntimeMs": "AGY 确保/冷启动 ACP 运行时总耗时",
  "backend.agyRuntimeReuseCloseMs": "AGY 切换无限制模式关闭旧 ACP",
  "backend.agyResolveEnvMs": "AGY 解析数据目录/额度身份/压缩配置",
  "backend.agyAcpSpawnMs": "AGY 启动 agy acp 进程",
  "backend.agyAcpInitializeMs": "AGY ACP initialize 握手",
  "backend.agyAcpAuthenticateMs": "AGY ACP authenticate 鉴权",
  "backend.agyAcpSessionNewMs": "AGY ACP session/new",
  "backend.agyAcpSessionResumeMs": "AGY ACP session/resume",
  "backend.agyAcpSessionLoadMs": "AGY ACP session/load(回退)",
  "backend.agyQuotaRememberMs": "AGY 记录额度登录状态",
  "backend.agyApplyOptionsMs": "AGY 同步模型/深度/权限总耗时",
  "backend.agySetModelMs": "AGY ACP 设置 model",
  "backend.agySetEffortMs": "AGY ACP 设置 thought_level",
  "backend.agySetModeMs": "AGY ACP 设置 permission mode",
  "backend.agyPersistCreateMs": "AGY 新建会话写盘",
  "backend.agyPersistOptionsMs": "AGY 发送前配置写盘(第1次)",
  "backend.agyPersistQueueMs": "AGY 入队写盘",
  "backend.agyBuildBlocksMs": "AGY 构造 prompt 块与图片编码",
  "backend.agyReceiptBaselineMs": "AGY 读取本地转录基线",
  "backend.agyPersistTurnMs": "AGY 轮次与正文写盘(第2次)",
  "backend.agyPromptWriteMs": "AGY session/prompt 写入 stdin",
  "backend.agyWaitConfirmationMs": "AGY 等待送达确认(转录/首事件/完成)",
  "backend.agyTranscriptWaitMs": "AGY 转录观察(含轮询间隔，与确认等待重叠)",
  "backend.agyTranscriptReadMs": "AGY 转录元数据/读取/校验累计耗时",
  "backend.agyConfirmationLockWaitMs": "AGY 取得接收证据后等待保存锁",
  "backend.agyConfirmationPersistMs": "AGY 已接收输入与队列确认写盘",
};

export function defaultLogPath() {
  const stateDir = process.env.ELVES_STATE_DIR ? resolve(process.env.ELVES_STATE_DIR) : join(homedir(), ".elves");
  return join(stateDir, "elves.log");
}

export function parseDurationMs(spec) {
  if (!spec) return null;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(String(spec).trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
  return Math.round(value * scale);
}

function summarize(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pick = ratio => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio))];
  return {
    count: sorted.length,
    min: sorted[0],
    p50: pick(0.5),
    p90: pick(0.9),
    mean: Math.round(sum / sorted.length),
    max: sorted.at(-1),
  };
}

export function analyzeSendTimingLines(lines, options = {}) {
  const identityFields = [
    "action",
    "backend",
    "instanceId",
    "threadId",
    "turnId",
    "nativeSessionId",
    "messageId",
    "clientUserMessageId",
    "model",
    "reasoningEffort",
    "permissionMode",
  ];
  const now = options.nowMs ?? Date.now();
  const sinceMs = options.sinceMs ?? null;
  const cutoff = sinceMs != null ? now - sinceMs : null;
  const records = new Map();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!["send_timing.backend", "send_timing.client", "send_timing.first_output", "send_timing.checkpoint"].includes(parsed?.event)) {
      continue;
    }
    const ts = Number(parsed.timestamp_ms) || 0;
    if (cutoff != null && ts > 0 && ts < cutoff) continue;
    const detail = parsed.detail || {};
    const requestId = detail.requestId;
    if (typeof requestId !== "string" || !requestId) continue;

    let entry = records.get(requestId);
    if (!entry) {
      entry = {
        requestId,
        timestampMs: ts,
        action: detail.action || "",
        backend: detail.backend || "",
        instanceId: detail.instanceId || "",
        threadId: detail.threadId || "",
        turnId: detail.turnId || "",
        model: detail.model || "",
        reasoningEffort: detail.reasoningEffort || "",
        permissionMode: detail.permissionMode || "",
        backendRecord: null,
        clientRecord: null,
        firstOutputRecord: null,
        checkpoints: [],
      };
      records.set(requestId, entry);
    }
    if (ts > 0 && (!entry.timestampMs || ts < entry.timestampMs)) entry.timestampMs = ts;
    for (const field of identityFields) {
      if (!entry[field] && typeof detail[field] === "string" && detail[field]) entry[field] = detail[field];
    }
    if (parsed.event === "send_timing.backend") entry.backendRecord = detail;
    else if (parsed.event === "send_timing.client") {
      // 用户要求可还原点击到队列消失/正文渲染：分次上报可能乱序，后到的 started/receipt 不能抹掉已采集字段。
      const previous = entry.clientRecord;
      entry.clientRecord = { ...previous, ...detail, stages: { ...previous?.stages, ...detail.stages } };
      if (
        previous?.outcome &&
        ["unknown", "pending"].includes(detail.outcome) &&
        ["completed", "queued", "failed", "aborted"].includes(previous.outcome)
      )
        entry.clientRecord.outcome = previous.outcome;
    } else if (parsed.event === "send_timing.first_output") entry.firstOutputRecord = detail;
    else entry.checkpoints.push(detail);
  }

  // 检查点只写身份增量；先按同一 requestId 汇集完整记录，再按阶段耗时恢复变化顺序。
  // 后到的早期检查点仍能补齐身份，不能把后续 turnId / 原生会话的变化丢掉。
  for (const entry of records.values()) {
    const identity = Object.fromEntries(
      identityFields.filter(field => typeof entry[field] === "string" && entry[field]).map(field => [field, entry[field]]),
    );
    entry.checkpoints.sort((a, b) => a.sinceRequestStartMs - b.sinceRequestStartMs);
    entry.checkpoints = entry.checkpoints.map(checkpoint => {
      for (const field of identityFields) if (typeof checkpoint[field] === "string") identity[field] = checkpoint[field];
      return { ...identity, ...checkpoint };
    });
    Object.assign(entry, identity);
  }

  const matched = [...records.values()].filter(entry => {
    if (options.backend && entry.backend !== options.backend) return false;
    if (options.instance && entry.instanceId !== options.instance) return false;
    if (options.action && entry.action !== options.action) return false;
    return true;
  });

  const groups = new Map();
  const stageBucketsByBackend = new Map();

  for (const entry of matched) {
    const cold = entry.backendRecord?.coldStart === true ? "cold" : entry.backendRecord?.coldStart === false ? "warm" : "unknown";
    const groupKey = [entry.backend || "unknown", entry.instanceId || "-", entry.action || "-", cold].join(" | ");
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        key: groupKey,
        backend: entry.backend || "unknown",
        instanceId: entry.instanceId || "-",
        action: entry.action || "-",
        coldStart: cold,
        count: 0,
        clientAccepted: [],
        clientVisible: [],
        clientRendered: [],
        clientQueueRemoved: [],
        backendTotal: [],
        firstOutputSinceDispatch: [],
        firstOutputSinceStart: [],
        confirmBy: {},
        outcomes: {},
      });
    }
    const group = groups.get(groupKey);
    group.count += 1;
    const outcome = entry.backendRecord?.outcome || entry.clientRecord?.outcome || "unknown";
    group.outcomes[outcome] = (group.outcomes[outcome] || 0) + 1;
    if (entry.backendRecord?.confirmBy) {
      const key = entry.backendRecord.confirmBy;
      group.confirmBy[key] = (group.confirmBy[key] || 0) + 1;
    }
    if (Number.isFinite(entry.clientRecord?.totalToAcceptedMs)) group.clientAccepted.push(entry.clientRecord.totalToAcceptedMs);
    if (Number.isFinite(entry.clientRecord?.totalToVisibleMs)) group.clientVisible.push(entry.clientRecord.totalToVisibleMs);
    if (Number.isFinite(entry.clientRecord?.totalToRenderedMs)) group.clientRendered.push(entry.clientRecord.totalToRenderedMs);
    if (Number.isFinite(entry.clientRecord?.totalToQueueRemovedMs)) group.clientQueueRemoved.push(entry.clientRecord.totalToQueueRemovedMs);
    if (Number.isFinite(entry.backendRecord?.totalMs)) group.backendTotal.push(entry.backendRecord.totalMs);
    if (Number.isFinite(entry.firstOutputRecord?.sinceDispatchMs)) {
      group.firstOutputSinceDispatch.push(entry.firstOutputRecord.sinceDispatchMs);
    }
    if (Number.isFinite(entry.firstOutputRecord?.sinceRequestStartMs)) {
      group.firstOutputSinceStart.push(entry.firstOutputRecord.sinceRequestStartMs);
    }

    const backendName = entry.backend || "unknown";
    if (!stageBucketsByBackend.has(backendName)) {
      stageBucketsByBackend.set(backendName, { backendTotals: [], clientTotals: [], stages: new Map() });
    }
    const bucket = stageBucketsByBackend.get(backendName);
    if (Number.isFinite(entry.backendRecord?.totalMs)) bucket.backendTotals.push(entry.backendRecord.totalMs);
    if (Number.isFinite(entry.clientRecord?.totalToVisibleMs)) bucket.clientTotals.push(entry.clientRecord.totalToVisibleMs);
    for (const [stage, value] of Object.entries(entry.clientRecord?.stages || {})) {
      if (!Number.isFinite(value)) continue;
      const key = `client.${stage}`;
      if (!bucket.stages.has(key)) bucket.stages.set(key, []);
      bucket.stages.get(key).push(value);
    }
    for (const [stage, value] of Object.entries(entry.backendRecord?.stages || {})) {
      if (!Number.isFinite(value)) continue;
      const key = `backend.${stage}`;
      if (!bucket.stages.has(key)) bucket.stages.set(key, []);
      bucket.stages.get(key).push(value);
    }
  }

  const groupSummaries = [...groups.values()]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(group => ({
      backend: group.backend,
      instanceId: group.instanceId,
      action: group.action,
      coldStart: group.coldStart,
      count: group.count,
      outcomes: group.outcomes,
      confirmBy: group.confirmBy,
      clientAcceptedMs: summarize(group.clientAccepted),
      clientVisibleMs: summarize(group.clientVisible),
      clientRenderedMs: summarize(group.clientRendered),
      clientQueueRemovedMs: summarize(group.clientQueueRemoved),
      backendTotalMs: summarize(group.backendTotal),
      firstOutputSinceDispatchMs: summarize(group.firstOutputSinceDispatch),
      firstOutputSinceStartMs: summarize(group.firstOutputSinceStart),
    }));

  const stageBreakdowns = {};
  for (const [backendName, bucket] of [...stageBucketsByBackend.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const backendMean = summarize(bucket.backendTotals)?.mean || 0;
    const clientMean = summarize(bucket.clientTotals)?.mean || 0;
    stageBreakdowns[backendName] = [...bucket.stages.entries()]
      .map(([name, values]) => {
        const stats = summarize(values);
        const denom = name.startsWith("client.") ? clientMean : backendMean;
        const sharePct = denom > 0 ? Number(((stats.mean / denom) * 100).toFixed(1)) : null;
        return { stage: name, label: STAGE_LABELS[name] || name, sharePct, ...stats };
      })
      .sort((a, b) => b.mean - a.mean);
  }

  const topLimit = Number.isInteger(options.top) && options.top > 0 ? options.top : 10;
  const slowest = [...matched]
    .sort((a, b) => {
      const av = a.backendRecord?.totalMs ?? a.clientRecord?.totalToVisibleMs ?? 0;
      const bv = b.backendRecord?.totalMs ?? b.clientRecord?.totalToVisibleMs ?? 0;
      return bv - av;
    })
    .slice(0, topLimit)
    .map(entry => {
      const stages = Object.entries(entry.backendRecord?.stages || {})
        .filter(([k, v]) => k !== "backendTotalMs" && Number.isFinite(v) && v > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6);
      return {
        timestamp: entry.timestampMs ? new Date(entry.timestampMs).toISOString() : "-",
        requestId: entry.requestId,
        backend: entry.backend,
        instanceId: entry.instanceId,
        action: entry.action,
        threadId: entry.threadId || null,
        turnId: entry.turnId || null,
        nativeSessionId: entry.nativeSessionId || null,
        messageId: entry.messageId || null,
        clientUserMessageId: entry.clientUserMessageId || null,
        coldStart: entry.backendRecord?.coldStart ?? null,
        confirmBy: entry.backendRecord?.confirmBy || null,
        model: entry.model || null,
        clientAcceptedMs: entry.clientRecord?.totalToAcceptedMs ?? null,
        clientVisibleMs: entry.clientRecord?.totalToVisibleMs ?? null,
        clientRenderedMs: entry.clientRecord?.totalToRenderedMs ?? null,
        clientQueueRemovedMs: entry.clientRecord?.totalToQueueRemovedMs ?? null,
        backendTotalMs: entry.backendRecord?.totalMs ?? null,
        firstOutputMs: entry.firstOutputRecord?.sinceRequestStartMs ?? null,
        topBackendStages: Object.fromEntries(stages),
        checkpoints: entry.checkpoints.sort((a, b) => a.sinceRequestStartMs - b.sinceRequestStartMs),
      };
    });

  return { totalSamples: matched.length, groups: groupSummaries, stageBreakdowns, slowest };
}

function fmtStat(stat) {
  if (!stat) return "-";
  return `p50=${stat.p50}ms p90=${stat.p90}ms avg=${stat.mean}ms max=${stat.max}ms`;
}

function printReport(report, files) {
  console.log(`已分析日志：${files.join(", ")}`);
  console.log(`匹配发送样本总数：${report.totalSamples}`);
  if (report.totalSamples === 0) {
    console.log("暂无 send_timing.* 记录；请重启包含本统计日志的 Elves/Harness 后发起几次发送再运行分析。");
    return;
  }

  console.log("\n=== 1. 各实例发送耗时横向对比 ===");
  for (const g of report.groups) {
    console.log(`\n[${g.backend}] ${g.instanceId} | action=${g.action} | coldStart=${g.coldStart} | n=${g.count}`);
    console.log(`  后端受理总耗时 : ${fmtStat(g.backendTotalMs)}`);
    console.log(`  前端点击→回执  : ${fmtStat(g.clientAcceptedMs)}`);
    console.log(`  点击→队列移除  : ${fmtStat(g.clientQueueRemovedMs)}`);
    console.log(`  点击→DOM渲染   : ${fmtStat(g.clientRenderedMs)}`);
    console.log(`  点击→绘制机会  : ${fmtStat(g.clientVisibleMs)}`);
    console.log(`  请求→首输出    : ${fmtStat(g.firstOutputSinceStartMs)}`);
    console.log(`  派发→首输出    : ${fmtStat(g.firstOutputSinceDispatchMs)}`);
    if (Object.keys(g.confirmBy).length) {
      console.log(`  确认来源分布   : ${JSON.stringify(g.confirmBy)}`);
    }
  }

  console.log("\n=== 2. 按后端分阶段耗时拆解（按均值降序） ===");
  for (const [backend, rows] of Object.entries(report.stageBreakdowns)) {
    console.log(`\n--- ${backend} ---`);
    for (const row of rows) {
      const share = row.sharePct != null ? ` (${row.sharePct}%)` : "";
      console.log(
        `  ${row.stage.padEnd(36)} avg=${String(row.mean).padStart(5)}ms  p90=${String(row.p90).padStart(5)}ms  max=${String(row.max).padStart(5)}ms  n=${String(row.count).padStart(3)}${share}  # ${row.label}`,
      );
    }
  }

  console.log(`\n=== 3. 最慢发送明细（Top ${report.slowest.length}） ===`);
  for (const item of report.slowest) {
    const stagesText = Object.entries(item.topBackendStages)
      .map(([k, v]) => `${k}=${v}ms`)
      .join(", ");
    console.log(
      `  ${item.timestamp} [${item.backend}/${item.instanceId}] ${item.action} cold=${item.coldStart} ` +
        `backend=${item.backendTotalMs ?? "-"}ms client=${item.clientVisibleMs ?? "-"}ms firstOut=${item.firstOutputMs ?? "-"}ms` +
        `${item.confirmBy ? ` confirm=${item.confirmBy}` : ""}${item.model ? ` model=${item.model}` : ""}`,
    );
    if (stagesText) console.log(`    Top 阶段: ${stagesText}`);
    for (const checkpoint of item.checkpoints)
      console.log(
        `    +${checkpoint.sinceRequestStartMs}ms ${checkpoint.phase}` +
          `${checkpoint.reason ? ` reason=${checkpoint.reason}` : ""}` +
          `${checkpoint.confirmBy ? ` confirm=${checkpoint.confirmBy}` : ""}` +
          `${Number.isFinite(checkpoint.sinceDispatchMs) ? ` sinceDispatch=${checkpoint.sinceDispatchMs}ms` : ""}`,
      );
  }
}

function parseArgs(argv) {
  const options = { file: null, includeHistory: false, backend: null, instance: null, action: null, sinceMs: null, top: 10, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--file") options.file = argv[++i];
    else if (arg === "--include-history") options.includeHistory = true;
    else if (arg === "--backend") options.backend = argv[++i];
    else if (arg === "--instance") options.instance = argv[++i];
    else if (arg === "--action") options.action = argv[++i];
    else if (arg === "--since") options.sinceMs = parseDurationMs(argv[++i]);
    else if (arg === "--top") options.top = Number(argv[++i]) || 10;
    else if (arg === "--json") options.json = true;
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const basePath = options.file ? resolve(options.file) : defaultLogPath();
  const candidates = options.includeHistory ? [`${basePath}.2`, `${basePath}.1`, basePath] : [basePath];
  const files = candidates.filter(p => existsSync(p));
  if (!files.length) {
    console.error(`未找到诊断日志文件：${basePath}`);
    process.exitCode = 1;
    return;
  }
  const lines = [];
  for (const file of files) {
    const content = await readFile(file, "utf8");
    lines.push(...content.split(/\r?\n/));
  }
  const report = analyzeSendTimingLines(lines, options);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report, files);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
