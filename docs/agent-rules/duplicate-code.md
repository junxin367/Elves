# 重复实现防控规则（ARCH-R32）

适用范围：新增、修改或评审 `crates/`、`apps/*/src-tauri/src`、`assets/harness`（不含 `vendor/`、`management/`）的生产代码；新增函数、组件、样式块或后端能力；登记、盘点、合并重复实现。纯文档、测试夹具不适用。

**唯一判定规则：同一职责在仓库里只有一份实现。** 第二份实现（含复制后改名、改参数名、小改几行）一律算重复。处理只有三种：复用已有实现；给已有实现加参数后复用；两份行为确实不同时，停下问用户（见第 7 节）。

## 1. 动手前（必做）

1. **先搜再写。** 新增函数、组件或一组 CSS 类之前，用 `rg` 在 `crates/`、`assets/harness` 搜职责关键词（业务词、字符串字面量、CSS 类名），并核对第 3 节归属表。命中同职责实现就复用。
2. **三后端能力先看另外两个后端。** 会话队列、会话存储、额度、删除、发现、命名、命令分发：在 Claude、Antigravity（AGY）、Codex 任一处新增或修改前，先查另外两处有没有同职责函数。有就抽到共享模块，后端只传差异参数；不得复制另一个后端的函数再改名。
3. **前端第二处相同结构就抽组件。** 同一组 DOM 结构或 class 组合出现第二次，抽成 `assets/harness/ui/` 下的组件或所属功能的共用函数；不得手写 `ui-button`、`ui-skel`、对话框骨架等已有组件的 class 串。
4. **通用小工具不另写。** `now_ms`、`sha256_hex`、`isPlainObject`、`pad2` 等见归属表，直接导入。

## 2. 工具分工

| 工具（固定版本） | 职责 | 性质 | 何时用 |
| --- | --- | --- | --- |
| jscpd 4.3.0 | 逐字复制与改名复制，四范围重复行数只降不升 | 硬门禁 | 每次提交前、CI：`node scripts/check-arch-ratchets.mjs` |
| ast-grep 0.51.4 | 锁定已合并的共用函数，禁止在原位置重新定义 | 硬门禁：命中数必须为 0，规则单测必须通过 | 同上；单独检查：`npm --prefix apps/elves-management run dup:lock` |
| slopo 0.9.1 | 发现“同职责各写一套”，含前端没抽成组件；盘点存量，审查新改动 | 报告，不做硬门禁（向量相似度会随语料波动） | 第 4 节 |
| code-maat 1.0.4 | 按共同修改比例排合并先后 | 排序参考 | 开始一批合并前 |

jscpd 查不到改名与重构后的重复，所以“jscpd 通过”不能证明没有重复；slopo 与 ast-grep 分别补发现和防回退。

## 3. 唯一实现归属表（已合并，由 ast-grep 一文件一规则锁定）

每个唯一实现文件在 `scripts/dup-tools/ast-grep/rules/` 下对应**单独一条规则**（前端 `js-lock-*.yml`、Rust `rust-lock-*.yml`），每条规则的 `ignores` 只豁免该规则对应的 1 个唯一实现文件（前端另豁免 `assets/harness/vendor/**` 与 `assets/harness/management/**`，Rust 仅 `rust-lock-elves-core` 另豁免 `**/build.rs`），彻底杜绝跨唯一实现文件互相免疫。前端规则同时拦截函数定义与 `export { ... }` / `export { x as ... }` 重导出绕过。重新定义或重导出下表函数，`ast-grep` 规则会让 `node scripts/check-arch-ratchets.mjs` 失败。

| 职责 | 锁定规则 ID | 唯一实现位置与锁定函数 |
| --- | --- | --- |
| 当前 Unix 毫秒/秒级时间戳、SHA-256 十六进制、文件占用/锁定 IO 错误判定、文件修改时间读取、规范小写连字符 UUID 校验、命令行引号分词、JSON 非负安全整数校验、Windows 扩展路径前缀剥离、文件系统路径比较键归一化、字符串路径比较键归一化、符号链接与 Windows 重解析点元数据判定、非链接文件与目录元数据读取、JSON 字段 RFC3339 毫秒时间戳解析、定长 ASCII 十六进制串校验、有界 ASCII 令牌校验、单行无控制字符文本校验、保样式 JSON 序列化、JSON 文本分片拼接、超长行丢弃至换行、路径扩展前缀与 WSL UNC 解析 | `rust-lock-elves-core` | `crates/elves-core/src/lib.rs`：`now_ms`、`now_ms_i64`、`unix_now_seconds`、`sha256_hex`、`is_file_locked_error`、`file_modified_time`、`metadata_mtime_nanos`、`is_canonical_uuid`、`command_line_tokens`、`valid_safe_int`、`strip_verbatim_prefix`、`normalized_fs_path_key`、`normalize_path_key`、`strip_extended_and_parse_wsl_unc`、`is_link_metadata`、`read_non_link_metadata`、`rfc3339_field_ms`、`is_hex_len`、`is_ascii_token`、`is_single_line_text`、`format_json_preserving_style`、`join_json_text_parts`、`drain_until_newline` |
| Windows UTF-16 空终止编码、跨平台子进程树作业对象（`KILL_ON_JOB_CLOSE`）与创建时间核验进程终止 | `rust-lock-windows-integration` | `crates/elves-core/src/windows_integration.rs`：`wide_null`、`terminate_process_verified` |
| Cargo 测试可执行文件识别、未配置测试跳过默认状态目录判定与工作区相对路径安全校验 | `rust-lock-paths` | `crates/elves-core/src/paths.rs`：`is_cargo_test_executable`、`skip_default_state_dir_for_unconfigured_test`、`safe_relative_path` |
| Codex CLI 版本解析比较链、候选统一排序、运行时目录扫描与修改时间降序路径比较 | `rust-lock-cli-wrapper` | `crates/elves-core/src/cli_wrapper.rs`：`parse_codex_cli_version`、`compare_codex_versions`、`compare_codex_candidate_order`、`codex_runtime_candidates_from_bin` |
| 空白折叠归一化文本（连续空白含换行/制表符/Unicode 空白折叠为单空格并去首尾空白）与空双向轮次窗口构造 | `rust-lock-session-store-turn-store` | `crates/elves-session-store/src/turn_store.rs`：`collapse_whitespace_text`、`empty_turn_window` |
| HTTP 实体标识校验与 Skill 选择数组校验（支持严格键白名单模式与自定义单项错误文案） | `rust-lock-http-api-validation` | `crates/elves-harness/src/http_api/validation.rs`：`notification_thread_id`、`validate_skills_selection` |
| 账号邮箱归一化、订阅类型安全校验、IANA 时区探测、观测账号档案构造、活跃账号停用、Codex 主目录复用与连接激活判定、账号档案写库判定与 API 模式同步 | `rust-lock-account-profile` | `crates/elves-harness/src/account_profile.rs`：`normalize_email`、`sanitize_subscription_type`、`valid_time_zone`、`time_zone_from_probe`、`build_observed`、`sync_api_mode` |
| 跨实例扩展矩阵协调器辅助与会话级 Skills 子智能体短路分发 | `rust-lock-extension-store` | `crates/elves-harness/src/extension_store.rs`：`batch_failure_item`、`dedup_toggle_batch_targets`、`find_import_source_snapshot`、`resolve_session_skills`、`sorted_sidebar_key`、`summarize_toggle_batch_outcomes`、`with_snapshot_seq` |
| MCP 与 Skills 共用 HTTP 端点调度、只读查询、错误响应与修订号校验 | `rust-lock-extension-store-http` | `crates/elves-harness/src/extension_store/http.rs`：`api_error_code`、`check_instance_revision_conflict`、`desktop_management_allowed`、`dispatch_extension_endpoint`、`enabled_sidebar_ids`、`extension_error_response`、`failed_instance_item`、`finalize_mutated_live_state`、`handle_extension_read`、`load_cached_with_sidebar`、`offline_skip_item`、`parse_expected_instance_revisions`、`require_registry_revision` |
| MCP 与 Skills 共用实例目标发现、WSL 分组与安全子进程传输 | `rust-lock-extension-store-transport` | `crates/elves-harness/src/extension_store/transport.rs`：`assemble_ordered_snapshots`、`backend_rank`、`backend_short_name`、`build_wsl_batch_targets`、`claude_config_dir_override`、`collect_sorted_targets`、`format_wsl_nonzero_exit`、`map_permissions_save_error`、`normalize_slash_and_trim`、`normalize_wsl_error_status`、`parse_wsl_write_response`、`partition_local_and_wsl_targets`、`run_wsl_batch_read`、`run_wsl_guarded_json_write`、`spawn_wsl_python_script`、`strip_windows_prefix`、`use_wsl_subprocess`、`validate_wsl_env` |
| 三后端“存在可见排队”判定与优先事项持锁事务落盘 | `rust-lock-recent-priority` | `crates/elves-harness/src/recent_priority.rs`：`has_active_visible_queue` |
| 跨后端共用空队列快照、队列变更推送事件、锚点插入、草稿校验、图片附件与来源解析、排队消息视图、可见项重排、未确认消息判定、暂停冻结与重启恢复 | `rust-lock-queue-input` | `crates/elves-harness/src/queue_input.rs`：`build_queued_message_view`、`empty_queue_snapshot`、`freeze_pending_message`、`freeze_pending_messages_and_edits`、`has_unconfirmed_message_state`、`image_source`、`inline_image_source`、`insert_index_for_anchors`、`operation_fingerprint`、`publish_queue_changed`、`queue_changed_event`、`recover_queue_after_restart`、`reorder_visible_items`、`reposition_for_anchors`、`validate_draft` |
| 删除回执与永久删除屏障校验（已完成永久删除判定、恢复、会话主/历史原生 ID 屏障核对、保护记录查询、环境配置解析校验、受保护回执键构造、有界原生索引读取、相对路径逐段非链接/重解析点校验拼接与会话可见性过滤） | `rust-lock-session-deletion` | `crates/elves-harness/src/session_deletion.rs`：`check_conversation_barriers`、`is_permanently_deleted_completed_receipt`、`recover_receipt`、`parse_deletion_config`、`receipt_key`、`read_bounded_index`、`join_non_link_components`、`is_visible_conversation` |
| 会话存储元数据构建、对账、批量提交、镜像代次分配与持久化水位推进、写前补偿、同步只读连接访问、历史读源/参数/单轮与分页查询、单轮 items 响应、对账末轮结果提取与惰性导出 | `rust-lock-session-store-bridge` | `crates/elves-harness/src/session_store_bridge.rs`：`attach_controller_runtime`、`build_history_turn_items_response`、`build_loaded_memory_snapshot`、`build_pre_write_rollback_plans`、`build_session_store_meta`、`build_session_store_payload`、`claim_incremental_commit`、`claim_update_meta_commit`、`claim_update_meta_commit_with_fallback`、`collect_existing_instance_configs`、`commit_batch_sync`、`commit_batch_sync_counted`、`conversation_meta_mirror_changed`、`count_active_turns`、`export_session_store_snapshot_with_legacy`、`for_each_backend_recovery_snapshot`、`is_blocked_by_deletion_barrier`、`is_exportable_session_id`、`last_turn_outcome_value`、`loaded_memory_snapshot_from_map`、`next_mirror_generation_for`、`open_backend_startup_context`、`parse_history_turn_items_request`、`prepare_dirty_turn_delta`、`promote_reconcile_existing_meta`、`read_history_from_session_store`、`reconcile_backend_from_session_store`、`summarize_conversation_memory` |
| 实例目录、历史会话已知运行环境实例回填、运行环境配置校验、目标后端已就绪且已启用实例判定、侧栏按启用实例过滤与项目 ID 多键匹配 | `rust-lock-instances` | `crates/elves-harness/src/instances.rs`：`annotate_codex`、`append_known_backend_instances`、`filter_sidebar`、`find_sidebar_project_by_id`、`is_ready_enabled_backend_instance`、`validate_instance_env_config` |
| Antigravity 与 Claude 写命令前导门控、锁序、外部占用探测与 `markRead`/`markUnread` 无锁快照幂等快路径 | `rust-lock-session-command-guard` | `crates/elves-harness/src/session_command_guard.rs`：`enter_command_gate`、`probe_external_occupancy_and_reload`、`reject_mismatched_payload_backend`、`try_metadata_read_fast_path` |
| 终端打开命令构造、释放校验与图标辅助 | `rust-lock-open-in` | `crates/elves-harness/src/open_in.rs`：`build_local_or_wsl_cli_launch`、`ensure_terminal_release_allowed`、`explorer_icon`、`format_cli_window_title`、`open_agy_onboarding`、`wsl_icon` |
| 本机/WSL 会话工作区上下文响应组装、工作区接口请求路径合法性校验（非空白、≤16 KiB 且不含 NUL）、相对路径防越界规范展开、`.git` 路径组件检测与预览租约设备归属摘要键 | `rust-lock-workspace` | `crates/elves-harness/src/workspace.rs`：`build_local_session_workspace_context`、`expand_contained_relative_paths`、`is_valid_requested_path`、`path_has_git_component`、`preview_owner_key` |
| 缓存冷却剩余重试毫秒计算、额度观测 72 小时保留期（含 30 秒时钟误差容忍）判定与按代次/TTL 保护的进程内占用缓存写入 | `rust-lock-cache` | `crates/elves-harness/src/cache.rs`：`retry_after_ms`、`within_quota_retention`、`insert_epoch_ttl_cache` |
| HTTP 4xx/5xx 状态码 JSON 值与 API Error 前缀解析、等待态 `activeFlags` 判定、挂起等待请求方法摘要投影/脱敏与视图状态应用、内存轮次切片单轮项定位与只读子代理模型列表响应构造 | `rust-lock-service-history` | `crates/elves-harness/src/service_history.rs`：`parse_http_status_value`、`parse_api_error_http_status`、`status_has_waiting_active_flags`、`resolve_turn_items_from_slice`、`build_subagent_models_response`、`apply_waiting_requests`、`collect_waiting_request_method_summaries` |
| 按键分片异步互斥锁获取（`Mutex<HashMap<String, Arc<Mutex<()>>>>` 按键复用） | `rust-lock-keyed-locks` | `crates/elves-harness/src/keyed_locks.rs`：`keyed_lock` |
| Mention 与工作区目录比对路径归一化（剥离扩展前缀、WSL UNC 规范化与可选 POSIX 小写化）、句首斜杠命令名提取、引用条目查表/投影 4 级查找、读锁三级匹配还原、待匹配引用查表谓词与跨项目工作区解析路径回填 | `rust-lock-quote-refs` | `crates/elves-harness/src/quote_refs.rs`：`normalize_mention_cmp_path`、`attach_resolved_workspace_paths_scoped` |
| 三后端共用排队编辑状态机、快照/只读视图、历史裁剪与取回草稿校验/暂存 | `rust-lock-queue-edit` | `crates/elves-harness/src/queue_edit.rs`：`begin_edit`、`commit_edit`、`cancel_edit`、`dismiss_edit`、`build_queued_edits_snapshot`、`build_queue_edit_state_view`、`compact_edits_map`、`validate_return_draft_preflight`、`validate_return_draft_commit`、`restage_return_draft` |
| 跨后端派发明确未送达错误判定与写入前取消派发失败判定 | `rust-lock-service-transport` | `crates/elves-harness/src/service_transport.rs`：`is_confirmed_not_sent`、`is_unwritten_dispatch_failure` |
| 会话自动命名上下文、首轮文本提取、最新锚点候选筛选、分支标题去重编号、压缩条目 ID 提取与默认侧边标题判定 | `rust-lock-conversation-naming` | `crates/elves-harness/src/conversation_naming.rs`：`assemble_naming_context_from_turns`、`build_naming_context_value`、`checked_outcome`、`clip_anchor`、`compact_refresh_turns`、`compact_title_preview`、`compaction_item_id`、`diff_settled_and_compactions`、`extract_turn_compaction_id`、`first_side_user_message`、`first_turn_assistant_summary`、`first_user_message`、`first_user_message_raw`、`first_user_text`、`is_default_side_title`、`item_confirmed_user_text`、`latest_anchor_candidate`、`recent_turns_refresh_context`、`refresh_context`、`side_title_from_message`、`split_refresh_turns`、`unique_fork_title` |
| 协议网关跨协议非空文本/工具结果拼接、图片 URL 提取、工具调用分片构造、已发出允许工具解析、Base64 Data URI 解析、跨协议图片 Data URI/URL 序列化、apply_patch 动作别名注册、补丁文件头解析、结构化输出格式编解码、OpenAI 文档文件块编码、缓存写入 5m/1h TTL 解析、OpenAI function 工具解码、OpenAI tool_choice 编码与流解码器幂等收尾守卫 | `rust-lock-gateway-ir` | `crates/elves-core/src/gateway/ir.rs`：`join_non_empty_text_parts`、`join_tool_result_text`、`extract_image_url_value`、`build_tool_call_part`、`resolve_emitted_allowed_tools`、`decode_json_schema_response_format`、`decode_response_format`、`encode_response_format`、`encode_openai_file_block`、`to_data_uri_or_url`、`decode_cache_creation_ttl_tokens`、`decode_openai_function_tool`、`encode_openai_tool_choice`、`finish_stream_tail` |
| 协议网关 Gemini 未完结调用冲刷与 candidates.finishReason 判定 | `rust-lock-gateway-gemini` | `crates/elves-core/src/gateway/gemini.rs`：`payload_has_finish_reason` |
| 协议网关 beta 查询参数判定、assistant 角色消息判定、Anthropic 鉴权头设置、流式 SSE/IR 事件转发与 Chat Completions `choices[].finish_reason` 终态判定 | `rust-lock-gateway` | `crates/elves-core/src/gateway/mod.rs`：`path_has_beta_query`、`is_assistant_role_message`、`apply_anthropic_auth_headers`、`choices_has_finish_reason` |
| MCP 与 Skills 设置页外壳 | `js-lock-extension-settings-shell` | `assets/harness/features/settings/extension-settings-shell.js`：`bumpHotCacheEpoch`、`clearHotCache`、`createExtensionHotCacheStore`、`currentScopeKey`、`ensureModuleCacheSubscription`、`formatSyncReportSuffix`、`isPauseWriteError`、`mountExtensionMatrixSettings`、`readHotCache`、`renderEnvGroupIcon`、`startOrJoinSharedRead`、`writeHotCache` |
| MCP 与 Skills 弹窗公共组件与字段工具 | `js-lock-extension-modals-common` | `assets/harness/features/settings/extension-modals-common.js`：`bindInputValue`、`clearFieldError`、`createDynamicError`、`createExtensionAsyncDetailModal`、`createExtensionFormModal`、`createExtensionImportModal`、`createFieldSlot`、`createImportSelectionCheckbox`、`createInstanceSourceChips`、`createReservedError`、`createTargetInstancesField`、`initialEnabledInstanceSet`、`normalizeReturnFocus`、`serializeDraftSignature`、`setDynamicError` |
| 动效判定与等待 | `js-lock-ui-motion` | `assets/harness/ui/motion.js`：`canAnimateMotion`、`computePanelExitDurationMs`、`nowMs`、`prefersReducedMotion`、`waitForMotionEnd` |
| UI 组件 DOM 辅助、骨架块与骨架行构造、元素 CSS 像素值读取、原位子节点对账、行内文件提及名称渲染与长按指针手势 | `js-lock-ui-dom` | `assets/harness/ui/dom.js`：`bindLongPressPointerGesture`、`createNode`、`createSkeletonBox`、`createSkeletonLine`、`element`、`mergeClassList`、`normalizeSize`、`readCssPx`、`reconcileDomChildren`、`renderFileMentionNameElement`、`setAttr` |
| 弹出层坐标、键盘右键判定、方向键展开监听与菜单选项基础展示签名 | `js-lock-ui-popup` | `assets/harness/ui/popup.js`：`contextMenuPointerPosition`、`createPopupArrowOpenKeyHandler`、`hasFiniteContextPoint`、`isKeyboardContextMenu`、`isKeyboardContextMenuEvent`、`resolveContextMenuPopupOptions` |
| 格式化、类型判断、HTML 实体转义、PNG 图标校验、邮箱脱敏、字符计数、Base64 编码、字节大小格式化、Unix 秒/毫秒时间戳归一化、定时时间解析与媒体时长格式化 | `js-lock-format` | `assets/harness/format.js`：`countChar`、`duration`、`encodeBase64Bytes`、`escapeHtml`、`finiteTime`、`formatByteSize`、`formatMediaTime`、`isPlainObject`、`isValidNonNegativeNumber`、`maskAccountEmail`、`nativePngIconData`、`nonempty`、`normalizeUnixTimestampMs`、`pad2`、`parseDateTimeLocalInputMs`、`resolveTomorrowLocalTimeMs` |
| 移动端独立整页 `history.state` 归属路由清理与全屏可见性扫描 | `js-lock-ui-mobile-screen` | `assets/harness/ui/mobile-screen.js`：`clearOwnedMobileHistoryRoute`、`hasVisibleMobileFullScreen` |
| 会话状态类型 | `js-lock-session-status` | `assets/harness/session-status.js`：`isActiveStatusType`、`statusTypeOf` |
| UTF-8 字节长度计算、工作区目标复制类右键菜单项构造与消息发送时间戳提取 | `js-lock-object-capabilities` | `assets/harness/core/object-capabilities.js`：`utf8ByteLength`、`resolveMessageSentAtMs` |
| 后端标识归一化、会话未完成目标判定与提交前忙碌门禁 | `js-lock-action-guards` | `assets/harness/core/action-guards.js`：`normalizeBackend` |
| 消息分片文本提取 | `js-lock-windowed-transcript` | `assets/harness/features/conversation/windowed-transcript.js`：`textFromParts` |
| 工作区相对路径单源规范化、可执行文件引用解析与双引号行内提及扫描 | `js-lock-file-reference` | `assets/harness/file-reference.js`：`normalizeWorkspaceRelativePath`、`resolveActionableFileReference`、`scanQuotedStringEnd` |
| 工作区相对路径提及归属匹配、引用胶囊栏签名元组投影与可选内联引用数组校验 | `js-lock-quotes-model` | `assets/harness/features/quotes/model.js`：`matchesWorkspaceRelativeMentionPath`、`quoteRenderSignatureTuple`、`validOptionalInlineQuotes` |
| 文件提及选择数组校验、引号文件提及扫描与行内文件提及主扫描循环 | `js-lock-file-mentions` | `assets/harness/features/composer/file-mentions.js`：`validFileMentionSelection` |
| 排队快照版本号判定、面板队列快照应用与兜底重拉、触达版本递增与可见排队消息键提取 | `js-lock-session-model` | `assets/harness/features/conversation/session-model.js`：`applyPaneQueueSnapshotOrReload`、`isVersionedQueueSnapshot`、`bumpStateTouchedVersions`、`visibleQueueMessageKey` |
| 排除指定故障源的通道测量快照、统一 AbortError 构造、1500ms 保护窗防抖联网通知、侧栏轮询视图暂停收口与上下文键序列化及 WS 只读 JSON RPC 回退编排 | `js-lock-channels` | `assets/harness/channels.js`：`abortError`、`measurementsExcludingOrigin`、`notifyStreamOnlineIfNotGuarded`、`pausePollingState`、`readJsonOverWsOrFallback`、`serializeViewContextKey` |
| 输入区展示名控制字符清理截断与内联原子排序比较器 | `js-lock-composer-rules` | `assets/harness/features/composer/composer-rules.js`：`sanitizeDisplayName`、`compareInlineAtoms` |
| 会话与侧栏筛选实例下拉选项及列表构造 | `js-lock-session-instances` | `assets/harness/features/session/instances.js`：`listSessionInstanceOptions` |
| 审批与异步问答请求数组按半区分区替换及阻塞审批参数归一化 | `js-lock-approval-state` | `assets/harness/features/approval-state.js`：`replaceApprovalRequests` |
| 模型目录 Ultra 思考深度选项过滤 | `js-lock-catalog-resource` | `assets/harness/features/composer/catalog-resource.js`：`filterModelUltraReasoningEfforts` |
| 侧栏已读抑制窗口延迟后台刷新与抑制令牌执行协调器 | `js-lock-sidebar-list-state` | `assets/harness/features/sidebar/list-state.js`：`runWithSidebarReadSuppression` |
| 已初始化主会话面板正文重绘门控调度 | `js-lock-pane-registry` | `assets/harness/core/pane-registry.js`：`scheduleInitializedMainPaneMessages` |
| Skill 展示名统一格式化、唯一比较身份键与 Codex 发送载荷技能判定 | `js-lock-skill-path` | `assets/harness/skill-path.js`：`isCodexPayloadSkill`、`skillIdentity`、`skillVisibleName` |
| Select 触发器图标与文本内容渲染 | `js-lock-ui-select` | `assets/harness/ui/select.js`：`renderSelectIconLabel` |
| 目录缓存时效窗口判定（新鲜/可用统一有限正数时间戳校验） | `js-lock-skill-catalog` | `assets/harness/features/composer/skill-catalog.js`：`catalogWithinMaxAge` |
| 工作区项目选择器选项列表构造（过滤合成/无效项、重名路径描述、`searchLabelOnly` 与顶部/底部无项目项及缺失项目兜底） | `js-lock-creation-state` | `assets/harness/features/composer/creation-state.js`：`buildWorkspaceProjectOptions` |
| Promise 与 AbortSignal 竞态等待及监听清理 | `js-lock-core-util` | `assets/harness/core/util.js`：`awaitWithAbort` |
| Windows 存活进程身份（创建时间与完整镜像路径）防 PID 复用校验、ToolHelp 子孙进程树枚举与同步子进程超时等待 | `rust-lock-elves-core-process` | `crates/elves-core/src/process.rs`：`process_identity`、`descendant_process_ids`、`wait_child_with_timeout` |
| Windows 终端登录/引导信号目录 6 小时过期清理、WSL 退出信号原子写入 trap 块生成、WSL 终端脚本参数校验构造与 JetBrains Toolbox 可执行文件探测 | `rust-lock-open-in-windows` | `crates/elves-harness/src/open_in/windows.rs`：`cleanup_stale_signal_files`、`push_wsl_exit_signal_trap_lines`、`build_wsl_terminal_script_args` |
| Windows 终端 cmd/POSIX 危险字符校验、盘符信号路径规范化与 WSL `/mnt` 映射、信号目录可写探针校验与本机/WSL 终端 `LaunchRequest` 组装 | `rust-lock-terminal-launch` | `crates/elves-harness/src/terminal_launch.rs`：`has_unsafe_cmd_chars`、`safe_windows_shell_signal_path`、`windows_path_to_wsl_mnt`、`pick_windows_signal_dir`、`build_windows_terminal_launch_request` |
| PC 三列工作区左右推栏规划 | `js-lock-panel-push-motion` | `assets/harness/ui/panel-push-motion.js`：`planWorkspacePushTransition` |
| Claude 空闲非本机只读辅助进程槽位超时回收与失活计数、兼容本机与 WSL 的无窗口 Claude CLI 命令构造及 `saved` 事务落盘/后置镜像提交/写失败回滚 | `rust-lock-claude` | `crates/elves-harness/src/claude.rs`：`cli_command` |
| MCP 跨实例批量并发写入（按需单实例锁） | `rust-lock-mcp-transport` | `crates/elves-harness/src/mcp/transport.rs`：`write_instance_entries_batch` |
| MCP 活态仓库与实例快照实时加载（可控缓存回写） | `rust-lock-mcp-mod` | `crates/elves-harness/src/mcp/mod.rs`：`load_live_state` |
| MCP 目标实例写前统一预检（离线跳过/去重、修订号冲突与 WSL stdio 投影） | `rust-lock-mcp-reconcile` | `crates/elves-harness/src/mcp/reconcile.rs`：`preflight_mcp_target_snapshot` |
| 远程设备内存有效性校验（按需核对密钥 ID 与令牌哈希） | `rust-lock-auth-runtime` | `crates/elves-harness/src/auth_runtime.rs`：`is_remote_device_valid` |
| 访问密钥快照同步加锁加载与远程访问凭据状态聚合 | `rust-lock-credentials` | `crates/elves-harness/src/credentials.rs`：`load_access_key_snapshot_sync`、`remote_access_credentials_status` |
| 缓存驱逐后已发布快照重建（清空残留局部 `view_pin` 强引用） | `rust-lock-turn-cache` | `crates/elves-harness/src/turn_cache.rs`：`refresh_published_after_evict` |
| 上游工作树远端存在性校验、请求载荷前后缀解析与源引用验证准备 | `rust-lock-upstream-worktree-git` | `crates/elves-core/src/upstream_worktree/git.rs`：`ensure_remote_exists`、`resolve_verified_source_ref` |
| 实例设置上下文压缩偏好保存（3 项分支校验与保存复用） | `rust-lock-instance-settings-compaction` | `crates/elves-harness/src/instance_settings/compaction_and_context.rs`：`try_save_compaction_preference` |
| 实例设置模型可见性装饰与偏好原子补丁保存 | `rust-lock-instance-settings-catalog-visibility` | `crates/elves-harness/src/instance_settings/catalog_visibility.rs`：`decorate_model_visibility`、`save_preferences_patch` |
| 实例模型目录新鲜数据持久化记录构造（非空 data 数组校验与版本/时间戳/stale 元数据封装） | `rust-lock-model-catalog-cache` | `crates/elves-harness/src/model_catalog_cache.rs`：`from_fresh_models` |
| 共享设置中按实例 ID 前缀筛选显式启用的会话实例列表（字典序排序） | `rust-lock-shared-settings` | `crates/elves-harness/src/shared_settings.rs`：`enabled_instance_ids_with_prefix` |

未用函数名锁定、但同样先复用的共享模块：`crates/elves-harness/src/turn_list.rs`（除 `get_mut_by_index` 外其余 `TurnList<P>` 轮次 COW/LRU 容器与 `SqliteTurnLoader` 方法仍复用此模块）。存量重复由首次全量盘点登记，不在本文件维护。

## 4. 日常命令与时机

先运行 `node scripts/dup-tools.mjs status` 确认工具已装；缺失时运行 `node scripts/dup-tools.mjs install`（下载约 240 MB，Python 依赖按哈希锁安装；全部校验固定的 SHA-256，落在已被忽略的 `.dev-tools/`，共约 630 MB，其中 `uv-cache` 约 335 MB 可删除）。前提：Windows 宿主机的 Node、`uv` 或 Python 3.12～3.14、Java 8 以上（code-maat）、git。

| 场景 | 命令 | 说明 |
| --- | --- | --- |
| 提交前 | `node scripts/check-arch-ratchets.mjs` | 含 jscpd 四范围与 ast-grep 锁定规则 |
| 只查锁定规则 | `npm --prefix apps/elves-management run dup:lock` | 秒级 |
| 新增了函数或组件，要确认没有同职责实现 | `node scripts/dup-tools.mjs slopo agent-review --config-version=1` | 自动启动本机向量服务；只对改动单元算向量；可加 `--base=<提交>` |
| 排合并先后 | `node scripts/dup-tools.mjs cochange --cross-backend` | 约 10 秒；输出 `temp/dup-tools/`，用完删除 |
| 首次全量盘点 | 只有用户在当前对话明确要求才运行，三步都经同一入口：`node scripts/dup-tools.mjs slopo index`（建库约 30 秒）、`… slopo embed`、`… slopo analyze` | 约 2.4 万个单元，每秒 3～4 个，约 1.5～2 小时，默认 8 线程低优先级，期间会拖慢同机其他测试；可用 `--threads N` 调整，中断后重跑 `embed` 从断点继续 |
| 分簇判定 | `node scripts/dup-tools.mjs slopo agent-analyze --config-version=1`（加 `--single --cluster=<哈希>` 看单个簇） | 需先完成全量向量 |

- 索引库不存在（报 `No data in database`）或未向量化单元超过 1000（首次全量盘点完成前）时，`agent-review`、`agent-analyze` 都会拒绝运行：告知用户需要先做首次全量盘点，不要改用人工逐个比对。
- 工作区混有其他会话未提交的改动时，`agent-review` 会把它们也当作“本次改动”；报告里出现不是自己写的文件时，在汇报里标明。
- 本机向量服务由 `slopo` 命令自动启停；`--keep-server` 会让服务继续占用 CPU，用完必须 `node scripts/dup-tools.mjs server stop`。
- 工具目录可用环境变量 `ELVES_DEV_TOOLS_DIR` 指向其他位置（只共享二进制，索引库仍在仓库根的 `.dev-tools/slopo/`）。

## 5. 处理发现的重复

对 slopo 报告里的每个簇只看报告给出的行范围，按下表处理；拿不准就保留，不登记忽略。

| 判定 | 动作 |
| --- | --- |
| 真重复，且在本次需求范围内 | 合并成一份，同一提交新增锁定规则（第 6 节） |
| 真重复，但超出本次需求 | 不顺手重构；在汇报里列出位置，由用户决定是否登记台账与排期 |
| 两份行为不同 | 停下问用户，附逐条差异（见第 7 节） |
| 明显不是重复：碰巧相似、一两行的小片段、测试夹具、各自独立的数据结构 | 把簇哈希与一句理由追加到 `scripts/dup-tools/slopo.ignore.txt`，格式 `哈希 # 理由` |

## 6. 新增锁定规则（一文件一规则）

**加锁边界**：只为**跨模块/跨后端被多处复用的公开唯一实现**添加锁定规则；单文件内部私有辅助函数、仅单点调用的专有函数及已删除的历史旧名不再加锁（避免规则膨胀及常见短词误伤，普通复制粘贴由 `jscpd` 门禁兜底）。

每完成一组跨模块共享实现的合并，**同一提交**内完成：

1. **按唯一实现文件建/改独立规则**：
   - 若该唯一实现文件已有对应规则（`scripts/dup-tools/ast-grep/rules/js-lock-<module>.yml` 或 `rust-lock-<module>.yml`），直接把新增函数名补进该规则的 `regex`（前端规则需同步更新 `js-function-definition` 与 `export_specifier` 两处 `regex`）；
   - 若是新的唯一实现文件，**必须新建独立的 `js-lock-<module>.yml` 或 `rust-lock-<module>.yml`**，其 `ignores` 只豁免这 1 个唯一实现文件（前端另豁免 `assets/harness/vendor/**` 与 `assets/harness/management/**`），严禁把多个唯一实现文件塞进同一条规则的 `ignores`（`scripts/dup-tools.test.mjs` 会强制拦截）；
2. 在 `scripts/dup-tools/ast-grep/rule-tests/` 新增或更新同名 `<rule-id>-test.yml`，同时包含 `valid` 与 `invalid` 用例（前端规则需含 `export { ... }` / `export { x as ... }` 重导出绕过 `invalid` 用例）；
3. 在本文件第 3 节追加或更新对应行；
4. 运行 `npm --prefix apps/elves-management run dup:lock`、`node --test scripts/dup-tools.test.mjs` 与 `node scripts/check-arch-ratchets.mjs`，结果写进汇报。

锁定规则命中时：改为直接从唯一实现文件导入或调用，禁止用 `export { ... }` 重导出壳绕过；需要不同行为就给唯一实现加参数。删除已有规则或扩大 `ignores` 须用户同意。

## 7. 停下询问用户

| 情况 | 动作 |
| --- | --- |
| 两份实现行为不同（一份修了缺陷另一份没修，文案、校验、错误码不同） | 附差异表，等用户决定以哪份为准；不得静默选一份 |
| 需要首次全量盘点或长时间占满 CPU | 说明耗时与影响，等用户明确要求 |
| 要调整 slopo 阈值、`source_dir_exclude`、`ignores`，或批量写入忽略清单 | 说明依据，等用户同意 |
| 要改用外部向量接口（Jina、Voyage 等） | 不做：代码会发给第三方，未经用户明确同意不得发送；`dup-tools.test.mjs` 会校验配置只指向 `127.0.0.1` |
| 要升级固定版本（`scripts/dup-tools.mjs` 的 `PINNED`、`slopo-requirements.txt`、ast-grep、jscpd） | 先说明来源摘要与改动，再同步更新本文件与单测 |

## 8. 已知局限

- slopo 不支持 `.mjs`，`scripts/` 不在盘点范围；`apps/elves-management/src` 的 TS/TSX 暂未纳入；Rust 文件里内联的 `#[cfg(test)]` 模块无法按语法排除，分析时逐簇判断。
- 默认阈值（相似度 0.93、重排 0.95）在 2026-12-13 对 25 组已确认重复命中 20 组；漏掉 `pause`（0.896）、`has_active_queue`（0.925）等较小或改动较多的函数。小函数仍靠第 1 节的搜索与阅读发现。
- 首次全量实测（2026-12-14，`248b42bd9`，20 核 / 64 GB，默认 8 线程低优先级，约 2.4 万代码单元）：全量 `embed` 约 `1.5h`（`llama-server` 峰值私有内存约 `0.6 GB`，`.dev-tools/slopo/slopo.db` 约 `123 MB`）；全量 `analyze` 约 `5s`（峰值私有内存约 `1 GB`），日常与收尾复扫随时可跑。
- slopo 是 AGPL-3.0 开发工具：只在本机运行，不随产品分发，不把它的代码复制进仓库；仓库只放配置、哈希锁和粘合脚本 `scripts/dup-tools.mjs`（唯一自写部分：下载校验、向量服务启停、共同修改筛选，不含任何相似度算法）。

## 9. 汇报格式

涉及新增函数、组件或合并重复实现的任务，汇报里加这一段：

```text
重复检查：
- 搜索：<关键词与命中的已有实现 | 无同职责实现>
- 复用或抽取：<复用的共享函数 | 新增的共享模块与位置 | 无>
- 锁定规则：<新增的规则与用例 | 本次无需新增>
- 命令：node scripts/check-arch-ratchets.mjs → <结果>；slopo agent-review → <结果 | 未运行（原因）>
```
