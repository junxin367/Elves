# 上游 CLI 黄金协议夹具契约规范（`GoldenWireFixtures` CDC · 阶段 U0）

本目录定义多实例统一会话领域内核（Unified Session Kernel）对上游异构 CLI 原始协议帧与原生转录样本的**消费者驱动契约（Consumer-Driven Contracts, CDC）**黄金夹具规范。

## 1. 架构定位与分阶段演进

- **`阶段 U0`（本目录纯类型契约骨架）**：确立三类真实实例（`codex`、`claude`、`antigravity`）及第 4 虚拟实例（`dummy`）经防腐层（ACL `Normalizer`）解析后的规范化输出契约（Canonical Data Model, CDM），由 `scripts/kernel-contract-check.mjs` 离线校验 6 条核心代数不变量与三态退出码（`0` 通过 / `1` 违规 / `2` `unmeasured` 空夹具未测到）。
- **`阶段 U3`（流与条目黄金夹具填充）**：在 `crates/elves-harness/tests/fixtures/golden_wire/{codex,claude,antigravity}/` 落盘首批流式事件、轮次生命周期（含 `UnverifiableAfterHostLost`）、`>4KB` 紧凑截断与父链分叉脱敏样本，验证 `ItemNormalizer::parse` 100% 解析为 `CanonicalTurnItem` 与 `SessionStreamEvent`。
- **`阶段 U5`（挂起交互、错误归位与四端等价套件全覆盖）**：补齐代次隔离审批请求、结构化提问、配额/网络终态错误帧（`UI-051`）黄金夹具，并配合 `DummyProvider` 跑通 25+ 剧本深度结构同构断言。

## 2. 黄金夹具 JSON 信封格式（`.golden.json`）

每份黄金夹具文件使用 UTF-8 LF 编码与 `.golden.json` 后缀，顶层结构包含上游原始帧（供 `elves-harness` ACL 解析单测消费）与预期规范化快照（供 `scripts/kernel-contract-check.mjs --fixtures <dir>` 校验）：

```json
{
  "fixtureId": "codex-steer-u0008-commit-01",
  "provider": "codex",
  "cliVersion": "sanitized-baseline",
  "scenario": "active-turn-steer-with-control-char-sanitization",
  "rawFrames": [],
  "expectedCanonical": {
    "inputs": [
      {
        "clientMessageId": "msg-001",
        "state": {
          "state": "committed",
          "turnId": "turn-001",
          "nativeItemId": "item-user-001",
          "committedAtMs": 1700000001000
        }
      }
    ],
    "turns": [
      {
        "turnId": "turn-001",
        "origin": "chatSent",
        "lifecycle": {
          "status": "completed",
          "startedAtMs": 1700000000000,
          "completedAtMs": 1700000002000,
          "outcome": "normal",
          "autoContinuation": false
        },
        "items": [
          {
            "kind": "userMessage",
            "id": "item-user-001",
            "ast": {
              "nodes": [{ "type": "text", "text": "check kernel invariants" }]
            }
          }
        ]
      }
    ],
    "pagination": {
      "mode": "fullHistoryLoaded"
    },
    "streamEvents": [
      {
        "threadId": "thread-001",
        "streamSeq": 1,
        "emittedAtMs": 1700000001500,
        "event": {
          "type": "turnPlanUpdated",
          "turnId": "turn-001",
          "scope": "turn",
          "entries": [{ "content": "Verify CDM", "status": "completed" }]
        }
      }
    ],
    "pendingInteractions": [],
    "stopRequests": [],
    "capabilities": {
      "session": {
        "send": { "state": "available" },
        "steer": { "state": "available" },
        "compact": {
          "availability": { "state": "available" },
          "supportsRunningQueue": true
        },
        "fork": {
          "availability": { "state": "available" },
          "supportsHistoryTurnFork": true
        },
        "sideThread": {
          "ephemeral": { "state": "available" },
          "persistent": { "state": "available" }
        },
        "turnRetry": { "state": "available" },
        "messageEdit": {
          "availability": { "state": "available" },
          "preservedAttachmentKinds": ["image"]
        },
        "backgroundTaskControl": {
          "stopSingle": { "state": "available" },
          "stopAll": {
            "state": "unsupportedByProtocol",
            "reason": "仅支持单任务停止"
          }
        },
        "goal": {
          "availability": { "state": "available" },
          "supportsAttachments": true,
          "supportsPauseResume": true,
          "supportsEditDelete": true,
          "lifecycleScope": "turn"
        },
        "permissions": {
          "schema": "approvalAndSandbox",
          "options": ["on-request", "never"],
          "applyTiming": "immediate"
        },
        "planScope": "turn",
        "skillSyntax": "dollarToken"
      },
      "catalog": {
        "catalogScopeKey": "codex:local",
        "fastMode": { "state": "available" },
        "supportedReasoningEfforts": ["low", "medium", "high"],
        "promptOptimization": {
          "availability": { "state": "available" },
          "supportedEfforts": ["low", "medium", "high"]
        },
        "skills": []
      },
      "openIn": { "targets": [] },
      "sidebarRow": {
        "priorityClearable": true,
        "priorityClearState": { "state": "available" },
        "keepOriginalPriorityTier": true
      }
    }
  }
}
```

## 3. 六条强制 CDM 不变量与隐私脱敏红线

1. **`CDM-01` 输入账本互斥终态**：`InputRecordState::Committed` 物理严禁携带 `pendingSteering`、`nativeMatched`、`settled` 等正交待生效布尔字段；`expectedCanonical` 须至少包含一个非空主干契约字段。
2. **`CDM-02` 轮次生命周期诚实终态与零内部键外泄**：公开载荷除第三方保留 `_meta`（及不透明工具载荷子树）外严禁泄漏任何 `_` 前缀内部键；`unverifiableAfterHostLost` 严禁携带伪造的 `interruptedAtMs`，正常中断必带 `interruptedAtMs >= startedAtMs`；轮次终态错误唯一挂载于 `lifecycle.status === "failed"`。
3. **`CDM-03` 超长 ID 防截断碰撞**：条目与轮次 ID UTF-8 字节长度必须 `<= 256`（超长原生 ID 统一按 `前段安全截断 + "#" + sha256(full_id)[..24]` 压缩）。
4. **`CDM-04` `Commit-before-Publish` 单调流序号与非空分页游标**：`SessionStreamEvent.streamSeq` 必须 `> 0` 且严格单调递增；`turnPlanUpdated` 必须显式携带 `scope: "turn" | "session"`；`pagination.mode` 须落在四态白名单且严禁旧 `hasOlder`/`hasNewer` 键，`pagedWithOlder` / `detachedWindow` 游标非空。
5. **`CDM-05` 进程代次隔离与零审批映射键外泄**：所有挂起交互必须绑定 `HostRequestIdentity { hostGeneration >= 1, nativeRequestId, incarnation }`，公开帧严禁出现 `allowedDecisions` 或内部审批映射键；停止请求必带正整数 `requestedAtMs`。
6. **`CDM-06` 三维四态能力与技能零伪路径泄漏**：`capabilities.session` 完整包含全部 12 维四态能力协商字段，严禁旧布尔能力；`sidebarRow` 满足 `priorityClearable === (priorityClearState.state === "available")`；`CanonicalSkillDescriptor` 严禁残留 `claude-skill:` 伪路径前缀。
7. **PII 零容忍红线**：所有提交入库的夹具严禁包含真实本机用户名路径（统一替换为 `/workspace/demo-project` 或 `C:\\workspace\\demo-project`）、真实邮箱、OAuth Token、API Key、Cookie 或私有仓库标识。
