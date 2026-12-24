//! 内部 `_` 键族唯一常量真源（ARCH-001 前段 / ARCH-R05 阶段 B）。
//!
//! 约束：
//! - 每个内部键字面量在全仓仅在此模块定义一次，业务代码一律通过 [`crate::TurnRef`]、
//!   [`crate::TurnMut`]、[`crate::ItemRef`]、[`crate::ItemMut`] 类型化访问器或本模块常量访问；
//! - 严格冻结在 `scripts/arch-ratchets.json` 白名单内，严禁新增未登记的 `_` 键。

/// `_native*` 原生转录与映射键族。
pub const KEY_NATIVE_USER_ID: &str = "_nativeUserId";
pub const KEY_NATIVE_DONE: &str = "_nativeDone";
pub const KEY_NATIVE_PATH: &str = "_nativePath";
pub const KEY_NATIVE_REQUEST_TIMESTAMPS: &str = "_nativeRequestTimestamps";
pub const KEY_NATIVE_ENDED_WITHOUT_REPLY: &str = "_nativeEndedWithoutReply";
pub const KEY_NATIVE_EDITABLE: &str = "_nativeEditable";
pub const KEY_NATIVE_PREVIEW: &str = "_nativePreview";
pub const KEY_NATIVE_PREVIEW_BASIS: &str = "_nativePreviewBasis";
pub const KEY_NATIVE_TEXT: &str = "_nativeText";
pub const KEY_NATIVE_UUID: &str = "_nativeUuid";
pub const KEY_NATIVE_WITHDRAWN: &str = "_nativeWithdrawn";

/// `_metrics*` 用量与计费统计键族。
pub const KEY_METRICS_REQUESTS: &str = "_metricsRequests";
pub const KEY_METRICS_LLM_DURATION_MS: &str = "_metricsLlmDurationMs";
pub const KEY_METRICS_GENERATION_REQUESTS: &str = "_metricsGenerationRequests";
pub const KEY_METRICS_VERSION: &str = "_metricsVersion";
pub const KEY_METRICS_RETIRED: &str = "_metricsRetired";
pub const KEY_METRICS_FIRST_TOKEN_OBSERVED_AT_MS: &str = "_metricsFirstTokenObservedAtMs";
pub const KEY_METRICS_USER_HASH: &str = "_metricsUserHash";

/// `_acp*` Antigravity ACP 协议载荷键族。
pub const KEY_ACP_USAGE: &str = "_acpUsage";
pub const KEY_ACP_USAGE_OBSERVATIONS: &str = "_acpUsageObservations";
pub const KEY_ACP_KIND: &str = "_acpKind";
pub const KEY_ACP_RAW_INPUT: &str = "_acpRawInput";
pub const KEY_ACP_RAW_OUTPUT: &str = "_acpRawOutput";
pub const KEY_ACP_TITLE: &str = "_acpTitle";
pub const KEY_ACP_DIFF_FROM_CONTENT: &str = "_acpDiffFromContent";

/// `_agy*` Antigravity 托管运行态键族。
pub const KEY_AGY_SUBAGENT_NATIVE_ID: &str = "_agySubagentNativeId";
pub const KEY_AGY_INHERITED_HISTORY: &str = "_agyInheritedHistory";
pub const KEY_AGY_EXTERNAL_MEDIA_BLOCKS: &str = "_agyExternalMediaBlocks";
pub const KEY_AGY_EXTERNAL_MEDIA: &str = "_agyExternalMedia";
pub const KEY_AGY_FORK_MESSAGE_ID: &str = "_agyForkMessageId";
pub const KEY_AGY_NATIVE_WAITS: &str = "_agyNativeWaits";
pub const KEY_AGY_SPAWN_ACCEPTED: &str = "_agySpawnAccepted";
pub const KEY_AGY_SPAWN_COMPLETED_AT_MS: &str = "_agySpawnCompletedAtMs";
pub const KEY_AGY_CHECKPOINTS: &str = "_agyCheckpoints";
pub const KEY_AGY_REPLAYED_WITHOUT_TIMESTAMPS: &str = "_agyReplayedWithoutTimestamps";
pub const KEY_AGY_CONTENT_TRUNCATED: &str = "_agyContentTruncated";
pub const KEY_AGY_NO_MODEL_USAGE: &str = "_agyNoModelUsage";
pub const KEY_AGY_PROMPT_USAGE_RESPONSES: &str = "_agyPromptUsageResponses";
pub const KEY_AGY_TIMER_ACCEPTED: &str = "_agyTimerAccepted";
pub const KEY_AGY_USAGE_INCOMPLETE: &str = "_agyUsageIncomplete";

/// `_claude*` Claude 托管运行态键族。
pub const KEY_CLAUDE: &str = "_claude";
pub const KEY_CLAUDE_AGENT_ID: &str = "_claudeAgentId";
pub const KEY_CLAUDE_API_RETRY: &str = "_claudeApiRetry";
pub const KEY_CLAUDE_AUTO_TURN: &str = "_claudeAutoTurn";
pub const KEY_CLAUDE_MESSAGE: &str = "_claudeMessage";
pub const KEY_CLAUDE_PLAN_CALLS: &str = "_claudePlanCalls";
pub const KEY_CLAUDE_TASK_SEED: &str = "_claudeTaskSeed";
pub const KEY_CLAUDE_TASKS: &str = "_claudeTasks";

/// 代次、中断、侧边边界与引用控制键族。
pub const KEY_GENERATION: &str = "_generation";
pub const KEY_GENERATION_INDEX: &str = "_generationIndex";
pub const KEY_GENERATION_OBSERVED_AT_MS: &str = "_generationObservedAtMs";
pub const KEY_GENERATION_TIMING: &str = "_generationTiming";
pub const KEY_PENDING_PROMPTS: &str = "_pendingPrompts";
pub const KEY_PENDING_USER_ITEM: &str = "_pendingUserItem";
pub const KEY_STOP_REQUESTED: &str = "_stopRequested";
pub const KEY_SIDE_BOUNDARY_STEERING_ID: &str = "_sideBoundarySteeringId";
pub const KEY_SIDE_BOUNDARY_INJECTED: &str = "_sideBoundaryInjected";
pub const KEY_WORKSPACE_MENTIONS: &str = "_workspaceMentions";
pub const KEY_PROMPT_ERROR: &str = "_promptError";
pub const KEY_PROMPT_STOP: &str = "_promptStop";
pub const KEY_PROMPT_USAGE: &str = "_promptUsage";
pub const KEY_SDK_TASK_RESULT: &str = "_sdkTaskResult";
pub const KEY_SESSION_MISSING: &str = "_sessionMissing";
pub const KEY_REJECTED_INPUT_ID: &str = "_rejectedInputId";
pub const KEY_LATEST_TURN: &str = "_latestTurn";
pub const KEY_QUOTE_TITLE_SOURCE: &str = "_quoteTitleSource";
pub const KEY_QUOTE_NAMING_SOURCE: &str = "_quoteNamingSource";
pub const KEY_QUOTE_PROMPT_START: &str = "_quotePromptStart";
pub const KEY_PREVIOUS_QUOTE_WORKSPACE_PATHS: &str = "_previousQuoteWorkspacePaths";
pub const KEY_PROCESS: &str = "_process";
pub const KEY_PROCESS_ID: &str = "_processId";
pub const KEY_OFFSET: &str = "_offset";
pub const KEY_ORDER: &str = "_order";
pub const KEY_OUTPUT_TRUNCATED: &str = "_outputTruncated";
pub const KEY_SESSION_BILLING_PARTS: &str = "_sessionBillingParts";
pub const KEY_SESSION_BILLING_COMPLETE: &str = "_sessionBillingComplete";
pub const KEY_SESSION_FEE_BOOK: &str = "_sessionFeeBook";
pub const KEY_BILLING_PARTS: &str = "_billingParts";
pub const KEY_BILLING_COMPLETE: &str = "_billingComplete";
pub const KEY_NAMING_INPUT: &str = "_namingInput";
pub const KEY_NAMING_PROMPT: &str = "_namingPrompt";
pub const KEY_TURN_ID: &str = "_turnId";
pub const KEY_QUEUE_EDIT_FINGERPRINT: &str = "_queueEditFingerprint";
pub const KEY_QUEUE_RECOVERY_CHECK: &str = "_queueRecoveryCheck";
pub const KEY_UNAVAILABLE: &str = "_unavailable";
pub const KEY_AFTER: &str = "_after";
pub const KEY_AFTER_OFFSET: &str = "_afterOffset";
pub const KEY_ANCHOR_RESOLVED: &str = "_anchorResolved";
pub const KEY_ELVES_TASK_STARTED_AT_MS: &str = "_elvesTaskStartedAtMs";
pub const KEY_SERVER: &str = "_server";
pub const KEY_TARGET_DEVICE: &str = "_targetDevice";
