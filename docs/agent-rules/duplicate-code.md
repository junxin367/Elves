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
| 当前 Unix 毫秒/秒级时间戳、SHA-256 十六进制、文件占用/锁定 IO 错误判定、文件修改时间读取、规范小写连字符 UUID 校验、命令行引号分词、JSON 非负安全整数校验、Windows 扩展路径前缀剥离、文件系统路径比较键归一化、字符串路径比较键归一化、符号链接与 Windows 重解析点元数据判定、非链接文件与目录元数据读取、JSON 字段 RFC3339 毫秒时间戳解析、定长 ASCII 十六进制串校验、有界 ASCII 令牌校验、单行无控制字符文本校验、保样式 JSON 序列化、JSON 文本分片拼接、超长行丢弃至换行、路径扩展前缀与 WSL UNC 解析 | `rust-lock-elves-core` | `crates/elves-core/src/lib.rs`：`now_ms`、`now_ms_i64`、`unix_now_seconds`、`sha256_hex`、`is_file_locked_error`、`file_modified_time`、`metadata_mtime_nanos`、`is_canonical_uuid`、`command_line_tokens`、`valid_safe_int`、`strip_verbatim_prefix`、`normalized_fs_path_key`、`normalize_path_key`、`is_link_metadata`、`read_non_link_metadata`、`rfc3339_field_ms`、`is_hex_len`、`is_ascii_token`、`is_single_line_text`、`format_json_preserving_style`、`join_json_text_parts`、`drain_until_newline`、`strip_extended_and_parse_wsl_unc`（附 `MAX_SAFE_INTEGER` 常量与 `NonLinkMetadataError`；同时锁定已删除旧名 `is_locked_io_error`、`modified_ns`、`truncate_to_utf8_byte_limit`（已改用标准库 `str::floor_char_boundary`）、`truncate_for_diagnostic_summary`、`parse_cmdline_tokens`、`valid_json_int`、`strip_verbatim`、`display_path`、`display_project_path`、`strip_extended_prefix_for_rm`、`norm_key`、`is_link`、`is_reparse_metadata`、`is_link_meta`、`is_symlink_or_reparse`、`regular_metadata`、`plain_metadata`、`entry_created_at_ms`、`entry_updated_ms`、`valid_hash`、`valid_owner_hash`、`validate_view_id`、`valid_env_value`、`valid_timing_token`、`valid_identifier`、`valid_instance_id_format`、`valid_shared_setting_id`、`is_valid_provider_id_for_discovery`、`json_output`、`parts_text` 防复活；`strip_windows_verbatim_prefix` 因 `antigravity/rewind_tui.rs` 与 `workspace.rs` 仍有不同语义的同名函数、`normalized_path_key` 因 `extension_store/transport.rs` 仍有不同语义的同名函数、`is_reparse_or_symlink` 与 `is_regular_non_link_file` 因仍作为接受 `&Path` 的业务组合函数保留、`link` 与 `time` 因名称过短易误伤其他模块方法名、`parse_ts` 原为局部闭包、`hex` 原为局部闭包且 `resource_cache.rs` 中仍有不同语义的 `fn hex`、`valid_native_id` 因表外 `antigravity/local_store.rs` 仍有不同语义的同名函数、`valid_id` 原为局部闭包、`join_text_parts` 因表外 `crates/elves-core/src/gateway/responses.rs` 仍有不同语义的同名函数均暂未纳入正则；两份 `build.rs` 在构建脚本阶段不能依赖 elves-core，保留各自的 `sha256_hex`） |
| Windows UTF-16 空终止编码、跨平台子进程树作业对象（`KILL_ON_JOB_CLOSE`）与创建时间核验进程终止 | `rust-lock-windows-integration` | `crates/elves-core/src/windows_integration.rs`：`wide_null`、`attach_process_job`、`terminate_process_verified`（附跨平台 `ProcessJob`、`TerminateVerifiedOptions`、`TerminateVerifiedOutcome`；已删除 `codex_service.rs::StdioProcessJob`、`quota_tui.rs`/`isolated_inference/mod.rs` 中的局部 `ProcessJob` 副本，以及 `frp_recovery.rs`/`codex_server.rs` 的 `terminate_same_process` 与 `claude_sdk/local_host.rs` 的 `terminate_process_verified` 副本；同时锁定已删除旧名 `terminate_same_process` 防复活；`service.rs` 存在表外服务托管 `struct ProcessJob(OwnedHandle)` 且 `attach`/`terminate` 词面过泛，按 `function_item` 锁定 `attach_process_job` 防复活） |
| Elves 原生外观 RGB 线性混色与状态色调色板 | `rust-lock-elves-appearance` | `apps/elves/src-tauri/src/appearance.rs`：`blend`、`status_palette`（附 `BarStatusTone`；同时锁定已删除旧名 `status_colors` 防复活） |
| Cargo 测试可执行文件识别、未配置测试跳过默认状态目录判定与工作区相对路径安全校验 | `rust-lock-paths` | `crates/elves-core/src/paths.rs`：`is_cargo_test_executable`、`skip_default_state_dir_for_unconfigured_test`、`safe_relative_path`（同时锁定已删除旧名 `skip_unconfigured_test_write` 防复活） |
| Codex CLI 版本解析比较链、候选统一排序、运行时目录扫描与修改时间降序路径比较 | `rust-lock-cli-wrapper` | `crates/elves-core/src/cli_wrapper.rs`：`parse_codex_cli_version`、`compare_codex_versions`、`compare_numeric_components`、`compare_prerelease`、`compare_version_identifiers`、`compare_codex_candidate_order`、`codex_runtime_candidates_from_bin`、`compare_paths_by_mtime_desc`（附 `CodexCliVersion`；同时锁定已删除旧名 `compare_candidates` 防复活） |
| 诊断日志失败事件 JSON 错误行构造 | `rust-lock-diagnostic-log` | `crates/elves-core/src/diagnostic_log.rs`：`diagnostic_error_line`（同时锁定已删除旧名 `rotation_failed_line` 防复活） |
| 空白折叠归一化文本（连续空白含换行/制表符/Unicode 空白折叠为单空格并去首尾空白）与空双向轮次窗口构造 | `rust-lock-session-store-turn-store` | `crates/elves-session-store/src/turn_store.rs`：`collapse_whitespace_text`、`empty_turn_window`（经 `crates/elves-session-store/src/lib.rs` 同名再导出；同时锁定已删除旧名 `empty_window` 防复活；因表外 `crates/elves-data/src/markdown.rs` 仍有同名 `collapse_whitespace` 暂不锁旧名） |
| Codex 绝对项目根路径规范化去重与项目三字段 ID 匹配 | `rust-lock-codex-projects` | `crates/elves-harness/src/codex/projects.rs`：`push_unique_absolute_root`、`matches_project_id` |
| HTTP 实体标识校验与 Skill 选择数组校验（支持严格键白名单模式与自定义单项错误文案） | `rust-lock-http-api-validation` | `crates/elves-harness/src/http_api/validation.rs`：`notification_thread_id`、`validate_skills_selection`（同时锁定已删除旧名 `valid_workspace_entity_id` 防复活） |
| 账号邮箱归一化、订阅类型安全校验、IANA 时区探测、观测账号档案构造、活跃账号停用、Codex 主目录复用与连接激活判定、账号档案写库判定与 API 模式同步 | `rust-lock-account-profile` | `crates/elves-harness/src/account_profile.rs`：`normalize_email`（同时锁定已删除旧名 `normalize_codex_email`）、`sanitize_subscription_type`、`valid_time_zone`、`time_zone_from_probe`、`build_observed`、`deactivate_active_accounts`、`matches_reusable_codex_home`、`connection_needs_account_activation`、`needs_active_profile_write`、`matches_snapshot`、`sync_api_mode`（附 `ApiModeSyncInput`；同时锁定已删除旧名 `sync_codex_api_mode`、`sync_claude_api_mode` 防复活） |
| Antigravity 问答条目题干提取、轮次流式文本/思考分片投影、终态工具原始输出文本匹配、未定态条目终态收尾、`available_commands_update` 单帧提取与 `session/prompt` 正常回执终止态/用量解析 | `rust-lock-antigravity-projection` | `crates/elves-harness/src/antigravity/projection.rs`：`append_projected_text_chunk`、`extract_available_commands_update`、`extract_question_titles`、`parse_prompt_ok_outcome`、`raw_output_matches_settled_text`、`settle_item_terminal_status`、`try_close_in_progress_text_item`（附 `PromptOkOutcome`；同时锁定已删除旧名 `extract_question_titles_from_answers` 防复活） |
| 跨实例扩展矩阵协调器辅助与会话级 Skills 子智能体短路分发 | `rust-lock-extension-store` | `crates/elves-harness/src/extension_store.rs`：`batch_failure_item`、`dedup_toggle_batch_targets`、`find_import_source_snapshot`、`resolve_session_skills`、`sorted_sidebar_key`、`summarize_toggle_batch_outcomes`、`with_snapshot_seq`（附 `ToggleBatchSummary`；同时锁定已删除旧名 `session_skills` 防复活） |
| MCP 与 Skills 共用 HTTP 端点调度、只读查询、错误响应与修订号校验 | `rust-lock-extension-store-http` | `crates/elves-harness/src/extension_store/http.rs`：`api_error_code`、`check_instance_revision_conflict`、`desktop_management_allowed`、`dispatch_extension_endpoint`、`enabled_sidebar_ids`、`extension_error_response`、`failed_instance_item`、`finalize_mutated_live_state`、`handle_extension_read`、`load_cached_with_sidebar`、`offline_skip_item`、`parse_expected_instance_revisions`、`require_registry_revision`（`handle_read` 为 `ExtensionReadHandler` trait 方法名暂不纳入正则） |
| MCP 与 Skills 共用实例目标发现、WSL 分组与安全子进程传输 | `rust-lock-extension-store-transport` | `crates/elves-harness/src/extension_store/transport.rs`：`assemble_ordered_snapshots`、`backend_rank`、`backend_short_name`、`build_wsl_batch_targets`、`claude_config_dir_override`、`collect_sorted_targets`、`format_wsl_nonzero_exit`、`map_permissions_save_error`、`normalize_slash_and_trim`、`normalize_wsl_error_status`、`parse_wsl_write_response`、`partition_local_and_wsl_targets`、`run_wsl_batch_read`、`run_wsl_guarded_json_write`、`spawn_wsl_python_script`、`strip_windows_prefix`、`use_wsl_subprocess`、`validate_wsl_env`（`normalized_path_key` 待与 `claude_local/mod.rs` 对齐边界差异后再合并锁定） |
| 三后端“存在可见排队”判定与优先事项持锁事务落盘 | `rust-lock-recent-priority` | `crates/elves-harness/src/recent_priority.rs`：`has_active_visible_queue`、`mutate_ids_and_persist` |
| 跨后端共用空队列快照、队列变更推送事件、锚点插入、草稿校验、图片附件与来源解析、排队消息视图、可见项重排、未确认消息判定、暂停冻结与重启恢复 | `rust-lock-queue-input` | `crates/elves-harness/src/queue_input.rs`：`build_queued_message_view`、`empty_queue_snapshot`、`freeze_pending_message`、`freeze_pending_messages_and_edits`、`has_unconfirmed_message_state`、`image_attachments`、`image_source`、`inline_image_source`、`insert_index_for_anchors`、`operation_fingerprint`、`publish_queue_changed`、`queue_changed_event`、`recover_queue_after_restart`、`reorder_visible_items`、`reposition_for_anchors`、`validate_draft`（附 `RESTART_PAUSED_REASON`、`QueueMessageMut`、`QueueMessageAccess`、`QueueEditAccess`、`QueuedMessageViewInput`；同时锁定已删除旧名 `apply_reorder_queued`、`delivery_pending`、`remote_queue_changed` 防复活；`has_unconfirmed_message` 因 `codex/store.rs` 存在语义不同的同名函数未纳入正则） |
| 删除回执与永久删除屏障校验（已完成永久删除判定、恢复、会话主/历史原生 ID 屏障核对、保护记录查询、环境配置解析校验、受保护回执键构造、有界原生索引读取、相对路径逐段非链接/重解析点校验拼接与会话可见性过滤） | `rust-lock-session-deletion` | `crates/elves-harness/src/session_deletion.rs`：`check_conversation_barriers`、`is_permanently_deleted_completed_receipt`、`recover_receipt`、`parse_deletion_config`、`receipt_key`、`read_bounded_index`、`has_native_record`、`join_non_link_components`、`is_visible_conversation`（同时锁定已删除旧名 `deletion_config`、`read_index` 防复活；旧名 `read` 词面过泛未纳入正则） |
| Claude 会话锁文件 JSON `pid` 字段与文件名主干回退解析 | `rust-lock-session-deletion-claude` | `crates/elves-harness/src/session_deletion/claude.rs`：`parse_session_lock_pid` |
| Antigravity 原生会话摘要多副本非忙碌与空闲状态判定 | `rust-lock-session-deletion-agy` | `crates/elves-harness/src/session_deletion/agy.rs`：`summary_copies_clean` |
| Claude SDK 后台 `local_bash` 终态记录匹配谓词与任务正数起始时间戳提取 | `rust-lock-claude-sdk-background` | `crates/elves-harness/src/claude_sdk/background.rs`：`is_matching_local_bash_record`、`positive_task_started_at_ms` |
| 会话存储元数据构建、对账、批量提交、镜像代次分配与持久化水位推进、写前补偿、同步只读连接访问、历史读源/参数/单轮与分页查询、单轮 items 响应、对账末轮结果提取与惰性导出 | `rust-lock-session-store-bridge` | `crates/elves-harness/src/session_store_bridge.rs`：`attach_controller_runtime`、`build_history_turn_items_response`、`build_loaded_memory_snapshot`、`build_pre_write_rollback_plans`、`build_session_store_meta`、`build_session_store_payload`、`claim_incremental_commit`、`claim_update_meta_commit`、`collect_existing_instance_configs`、`commit_batch_sync`、`commit_batch_sync_counted`、`conversation_meta_mirror_changed`、`count_active_turns`、`export_session_store_snapshot_with_legacy`、`for_each_backend_recovery_snapshot`、`is_blocked_by_deletion_barrier`、`is_exportable_session_id`、`last_turn_outcome_value`、`loaded_memory_snapshot_from_map`、`mark_content_persisted`、`next_mirror_generation_for`、`open_backend_startup_context`、`parse_history_turn_items_request`、`prepare_dirty_turn_delta`、`promote_reconcile_existing_meta`、`read_history_from_session_store`、`reconcile_backend_from_session_store`、`summarize_conversation_memory`、`with_reader_blocking`（附 `MirrorGenerationKind`、`HistoryStoreReadResult`；同时锁定已删除旧名 `claim_update_meta_commit_with_fallback`、`has_deletion_barrier`、`history_via_session_store`、`mark_fallback_content_persisted`、`next_mirror_generation`、`next_mirror_delete_generation`、`next_mirror_meta_generation` 防复活） |
| 实例目录、历史会话已知运行环境实例回填、运行环境配置校验、目标后端已就绪且已启用实例判定、侧栏按启用实例过滤与项目 ID 多键匹配 | `rust-lock-instances` | `crates/elves-harness/src/instances.rs`：`annotate_codex`、`append_known_backend_instances`、`filter_sidebar`、`find_sidebar_project_by_id`、`is_ready_enabled_backend_instance`、`retain_enabled_instance_rows`、`validate_instance_env_config` |
| Antigravity 与 Claude 写命令前导门控、锁序、外部占用探测与 `markRead`/`markUnread` 无锁快照幂等快路径 | `rust-lock-session-command-guard` | `crates/elves-harness/src/session_command_guard.rs`：`enter_command_gate`、`probe_external_occupancy_and_reload`、`reject_mismatched_payload_backend`、`try_metadata_read_fast_path` |
| 终端打开命令构造、释放校验与图标辅助 | `rust-lock-open-in` | `crates/elves-harness/src/open_in.rs`：`build_local_or_wsl_cli_launch`、`ensure_terminal_release_allowed`、`explorer_icon`、`format_cli_window_title`、`open_agy_onboarding`、`wsl_icon` |
| 本机/WSL 会话工作区上下文响应组装、工作区接口请求路径合法性校验（非空白、≤16 KiB 且不含 NUL）、相对路径防越界规范展开、`.git` 路径组件检测与预览租约设备归属摘要键 | `rust-lock-workspace` | `crates/elves-harness/src/workspace.rs`：`build_local_session_workspace_context`、`is_valid_requested_path`、`expand_contained_relative_paths`、`path_has_git_component`、`preview_owner_key`（同时锁定已删除旧名 `owner_key` 防复活；因旧名 `owner` 词面过短易误伤暂未纳入全仓禁用正则） |
| 缓存冷却剩余重试毫秒计算、额度观测 72 小时保留期（含 30 秒时钟误差容忍）判定与按代次/TTL 保护的进程内占用缓存写入 | `rust-lock-cache` | `crates/elves-harness/src/cache.rs`：`retry_after_ms`、`within_quota_retention`、`insert_epoch_ttl_cache`（同时锁定已删除旧名 `claude_retry_after_ms`、`quota_retry_after_ms`、`within_retention` 防复活） |
| CLI / ACP 严格三段 SemVer 版本号提取、非交互子进程限长读取及超时输出收集与本机 CLI 无窗口升级命令构造 | `rust-lock-instance-runtime` | `crates/elves-harness/src/instance_runtime.rs`：`parse_semver_display`、`read_limited_async`、`collect_child_output_with_timeout`、`build_local_cli_update_command`（附 `ChildOutputOutcome`、`ChildOutputError`；同时锁定已删除旧名 `parse_cli_semver` 防复活；旧名 `read_limited` 因表外 `apps/elves/src-tauri/src/resource_cache.rs` 仍有不同语义的同步文件读取函数暂未纳入正则） |
| 安装器关闭桌面客户端与独立代理管理器进程（按需优雅等待、隐藏窗口与强杀收口） | `rust-lock-service` | `crates/elves-harness/src/service.rs`：`terminate_installer_target` |
| HTTP 4xx/5xx 状态码 JSON 值与 API Error 前缀解析、等待态 `activeFlags` 判定、挂起等待请求方法摘要投影/脱敏与视图状态应用、内存轮次切片单轮项定位与只读子代理模型列表响应构造 | `rust-lock-service-history` | `crates/elves-harness/src/service_history.rs`：`parse_http_status_value`、`parse_api_error_http_status`、`status_has_waiting_active_flags`、`collect_waiting_request_method_summaries`、`apply_waiting_requests`、`resolve_turn_items_from_slice`、`build_subagent_models_response`（附 `TurnItemsMessages`；同时锁定已删除旧名 `waiting_on_user`、`apply_claude_waiting_requests` 防复活） |
| 按键分片异步互斥锁获取（`Mutex<HashMap<String, Arc<Mutex<()>>>>` 按键复用） | `rust-lock-keyed-locks` | `crates/elves-harness/src/keyed_locks.rs`：`keyed_lock`（同时锁定已删除旧名 `thread_lock`、`rename_lock` 防复活；`lock` 名称过短且 `antigravity/mod.rs` 等处存在表外同名方法，暂不纳入正则） |
| UTF-16LE 字节流解码（去可选 BOM、忽略奇数尾字节、保留末尾 `\0`）与 Rust 词法括号平衡边界扫描 | `rust-lock-wsl-python` | `crates/elves-harness/src/wsl_python.rs`：`decode_utf16le_bytes`、`scan_rust_balanced_end` |
| Mention 与工作区目录比对路径归一化（剥离扩展前缀、WSL UNC 规范化与可选 POSIX 小写化）、句首斜杠命令名提取、引用条目查表/投影 4 级查找、读锁三级匹配还原、待匹配引用查表谓词与跨项目工作区解析路径回填 | `rust-lock-quote-refs` | `crates/elves-harness/src/quote_refs.rs`：`normalize_mention_cmp_path`、`pending_entry_matches`、`leading_slash_command`、`find_matching_entry`、`CacheState::lookup_entry_for_attach`、`QuoteStore::resolve_cached_quote_match`、`AssembledMessage::attach_resolved_workspace_paths_scoped`（附 `PendingThreadMatch`；同时锁定已删除旧名 `normalize_project_cwd_cmp`、`is_goal_slash_prompt`、`is_leading_slash_skill_prompt`、`find_matching_collapsed_entry`、`attach_resolved_workspace_paths` 防复活） |
| 三后端共用排队编辑状态机、快照/只读视图、历史裁剪与取回草稿校验/暂存 | `rust-lock-queue-edit` | `crates/elves-harness/src/queue_edit.rs`：`begin_edit`、`commit_edit`、`cancel_edit`、`dismiss_edit`、`build_queued_edits_snapshot`、`build_queue_edit_state_view`、`compact_edits_map`、`validate_return_draft_preflight`、`validate_return_draft_commit`、`restage_return_draft`（附 `QueuedEditMessage`、`QueuedEditStore`、`MAX_COMPLETED_QUEUE_EDITS`；同时锁定已删除旧名 `compact_edits`、`apply_tracked_queued_edit`、`apply_legacy_or_begin_queued_edit`、`validate_return_draft_target` 防复活） |
| Codex 队列非直发项判定、过期门控清理、未确认编辑判定、可派发排队项判定与发送回执落库移除 | `rust-lock-codex-store` | `crates/elves-harness/src/codex/store.rs`：`queue_has_non_direct`、`has_queue`、`prune_stale_queue_gates`、`has_unconfirmed_edit`、`has_dispatchable_queued_message`、`record_sent_and_remove_queued`（另含既有唯一实现 `has_unconfirmed_message`，因表外 `antigravity/queue.rs` 仍有同名方法暂不纳入正则） |
| Antigravity 队列防重入校验入队、待发送冻结、就绪项索引查找与在途同文冲突判定 | `rust-lock-antigravity-queue` | `crates/elves-harness/src/antigravity/queue.rs`：`enqueue_checked_unpausing`、`freeze_pending_items`、`find_ready_index`、`has_conflicting_in_flight_prompt`（同时锁定已删除旧名 `enqueue_checked` 防复活） |
| Codex 直发 / 直发引导结果提交与队列消息派发 / 引导结果提交事务 | `rust-lock-codex-commands` | `crates/elves-harness/src/codex/commands.rs`：`apply_direct_dispatch_commit`、`commit_queued_dispatch_outcome` |
| Codex 临时侧边幂等回执解析与队列入队提交事务 | `rust-lock-codex-sides` | `crates/elves-harness/src/codex/sides.rs`：`resolve_side_idempotent_receipt`、`commit_side_queue_enqueue`（附 `SideQueueEnqueueOptions`） |
| Codex 队列并发编辑原件暂停（含可选排除与手动暂停升级） | `rust-lock-codex-queue-gate` | `crates/elves-harness/src/codex/queue_gate.rs`：`pause_editing_originals` |
| Codex 轮次发送证据检索、侧栏临时侧边收集、历史轮次并发补水归一化与分页游标解析判重 | `rust-lock-codex-reads` | `crates/elves-harness/src/codex/reads.rs`：`collect_ephemeral_sides_for_sidebar`、`find_turn_send_evidence`、`hydrate_history_turns`、`next_page_cursor`（同时锁定已删除旧名 `page_cursor` 防复活；`next_cursor` 因表外 `crates/elves-harness/src/codex/catalog.rs` 存在不同语义同名函数暂未纳入正则） |
| 跨后端派发明确未送达错误判定与写入前取消派发失败判定 | `rust-lock-service-transport` | `crates/elves-harness/src/service_transport.rs`：`is_confirmed_not_sent`、`is_unwritten_dispatch_failure`（同时锁定已删除旧名 `definite_failure` 防复活） |
| Codex 压缩入队上限校验与等待门控登记 | `rust-lock-codex-compaction` | `crates/elves-harness/src/codex/compaction.rs`：`enqueue_compaction_item` |
| Antigravity 运行中引导可写活跃运行时目标过滤 | `rust-lock-antigravity-steering` | `crates/elves-harness/src/antigravity/steering.rs`：`matches_writable_active_runtime` |
| Antigravity 会话活跃时退回队列消息、落盘、409 响应、引导降级排队响应、分叉失败收尾与实时轮次目标复核 | `rust-lock-antigravity-turn-dispatch` | `crates/elves-harness/src/antigravity/turn_dispatch.rs`：`defer_message_while_active`、`build_queued_steering_fallback_response`、`handle_session_fork_error`、`live_turn_goal` |
| Antigravity 本地转录回执核验与运行时存活校验 | `rust-lock-antigravity-input-receipt` | `crates/elves-harness/src/antigravity/input_receipt.rs`：`verify`、`verify_if_runtime_alive`（同时锁定已删除旧名 `verify_after_write` 防复活；`verify` 因表外 `crates/elves-harness/src/credentials.rs` 与 `crates/elves-harness/src/session_deletion/claude.rs` 仍有不同语义的同名函数暂未纳入正则） |
| Antigravity 原生转录基线来源单一真源计算、被动唤醒空闲尾游标落定重置与等待回执刷新判定 | `rust-lock-antigravity-conversation` | `crates/elves-harness/src/antigravity/conversation.rs`：`transcript_origin`、`settle_tail_cursor`、`needs_wait_receipt_refresh`（同时锁定已删除旧名 `transcript_origin_for_dispatch`、`transcript_origin_for_steering` 防复活） |
| Antigravity 未绑定子代理卡片判定与分阶段候选绑定 | `rust-lock-antigravity-subagents` | `crates/elves-harness/src/antigravity/subagents.rs`：`turns_have_unbound_subagent_cards`、`bind_matching_subagent_candidates`（同时锁定已删除旧名 `turns_have_completed_unbound_subagent_cards` 防复活） |
| Antigravity 锁内子代理卡片更新与非活跃门控落盘、ACP 单帧通知分发、被动唤醒进入活跃波、被动唤醒看门狗循环及移除挂起请求并重挂被动唤醒看门狗 | `rust-lock-antigravity-runtime-events` | `crates/elves-harness/src/antigravity/runtime_events.rs`：`apply_subagent_card_updates_and_persist`、`dispatch_runtime_update_frame`、`enter_passive_active_wave`、`remove_pending_request_and_rearm_passive_watchdog`、`run_passive_watchdog_loop` |
| 会话自动命名上下文、首轮文本提取、最新锚点候选筛选、分支标题去重编号、压缩条目 ID 提取与默认侧边标题判定 | `rust-lock-conversation-naming` | `crates/elves-harness/src/conversation_naming.rs`：`assemble_naming_context_from_turns`、`build_naming_context_value`、`checked_outcome`、`clip_anchor`、`compact_refresh_turns`、`compact_title_preview`、`compaction_item_id`、`diff_settled_and_compactions`、`extract_turn_compaction_id`、`first_side_user_message`、`first_turn_assistant_summary`、`first_user_message`、`first_user_text`、`is_default_side_title`、`item_confirmed_user_text`、`latest_anchor_candidate`、`recent_turns_refresh_context`、`refresh_context`、`side_title_from_message`、`split_refresh_turns`、`unique_fork_title`（同时锁定已删除旧名 `antigravity_fork_title`、`fork_title`、`first_user_message_raw` 防复活） |
| 供应商同步历史遗留用户事件会话 ID 收集与锁定 rollout 记录 | `rust-lock-provider-sync` | `crates/elves-data/src/provider_sync.rs`：`collect_legacy_user_event_thread_ids`、`record_locked_rollout` |
| rollout 用量行消费、会话用量行映射与 LRU 缓存写入 | `rust-lock-elves-data-storage` | `crates/elves-data/src/storage.rs`：`consume_rollout_usage_lines`、`insert_rollout_lru_cache`、`thread_usage_record_from_row`（同时锁定已删除旧名 `insert_rollout_usage_cache`、`insert_rollout_tail_usage_cache` 防复活） |
| Codex 轮次条目原生目标完成事件收集、单条完成记录匹配与完成记录去重判定 | `rust-lock-codex-goal-events` | `crates/elves-harness/src/codex/goal_events.rs`：`collect_native_goal_completions_from_items`、`has_goal_completion_record`、`matches_goal_completion_record` |
| Codex 存储轮次结构统一构造 | `rust-lock-codex-navigation` | `crates/elves-harness/src/codex/navigation.rs`：`build_codex_stored_turn` |
| 协议网关 Anthropic thinking/tool_use 块解码与类型判定 | `rust-lock-gateway-anthropic` | `crates/elves-core/src/gateway/anthropic.rs`：`decode_anthropic_thinking_block`、`decode_anthropic_tool_use_block`、`is_anthropic_tool_use_block` |
| 协议网关跨协议非空文本/工具结果拼接、图片 URL 提取、工具调用分片构造、已发出允许工具解析、Base64 Data URI 解析、跨协议图片 Data URI/URL 序列化、apply_patch 动作别名注册、补丁文件头解析、结构化输出格式编解码、OpenAI 文档文件块编码、缓存写入 5m/1h TTL 解析、OpenAI function 工具解码、OpenAI tool_choice 编码与流解码器幂等收尾守卫 | `rust-lock-gateway-ir` | `crates/elves-core/src/gateway/ir.rs`：`build_tool_call_part`、`extract_image_url_value`、`join_non_empty_text_parts`、`join_tool_result_text`、`resolve_emitted_allowed_tools`、`parse_base64_data_uri`、`ImageSource::to_data_uri_or_url`、`register_apply_patch_action_aliases`、`parse_apply_patch_file_header`、`decode_json_schema_response_format`、`decode_response_format`、`encode_response_format`、`encode_openai_file_block`、`decode_cache_creation_ttl_tokens`、`decode_openai_function_tool`、`encode_openai_tool_choice`、`finish_stream_tail`（同时锁定已删除旧名 `decode_chat_response_format`、`encode_chat_response_format`、`decode_responses_text_format`、`encode_responses_text_format`、`decode_anthropic_output_format`、`encode_chat_file_block`、`encode_responses_input_file`、`format_media_source_data_uri_or_url` 与 `to_data_uri_or_url` 防复活） |
| 协议网关 Chat 工具调用解码、流式工具事件发射与助手分片聚合 | `rust-lock-gateway-chat` | `crates/elves-core/src/gateway/chat.rs`：`decode_chat_tool_calls`、`emit_tool_call_start_and_args`、`encode_chat_assistant_parts` |
| 聚合中继活跃选择器解析与单中继回退状态机 | `rust-lock-relay-rotation` | `crates/elves-core/src/relay_rotation.rs`：`with_active_selector` |
| 协议网关 Gemini 未完结调用冲刷与 candidates.finishReason 判定 | `rust-lock-gateway-gemini` | `crates/elves-core/src/gateway/gemini.rs`：`flush_interrupted_pending_calls`、`payload_has_finish_reason` |
| 分层压缩输入/输出格式过滤、Responses SSE 基础响应构造与 CacheReuse 首次压缩尝试统一准备 | `rust-lock-layered-compaction` | `crates/elves-core/src/layered_compaction.rs`：`is_non_reasoning_input_item`、`is_non_text_output_format`、`build_responses_sse_base_response`、`prepare_cache_reuse_compaction_first_attempt`（同时锁定已删除旧名 `prepare_remote_compaction_v2_bridge_request`、`prepare_remote_compaction_v2_bridge_request_with_prompt`、`prepare_remote_compaction_v2_bridge_request_with_options`、`prepare_legacy_layered_compaction_request`、`prepare_legacy_layered_compaction_request_with_options` 防复活） |
| 协议网关缓冲错误结果日志记录与缓冲型上游 HTTP 响应体读取/空响应及 HTML 防护/解码收尾 | `rust-lock-gateway-dispatch` | `crates/elves-core/src/gateway/dispatch.rs`：`log_buffered_error_outcome`、`handle_buffered_http_response`（同时锁定已删除旧名 `handle_force_stream_collect_response`、`handle_non_streaming_http_response` 防复活） |
| 会话计费与 Antigravity 用量长上下文价格阈值后缀解析 | `rust-lock-session-metrics-cost` | `crates/elves-harness/src/session_metrics_cost.rs`：`resolve_long_context_threshold_suffix` |
| 协议网关上游 WebSocket 连接池过期淘汰 | `rust-lock-gateway-upstream-ws` | `crates/elves-core/src/gateway/upstream_ws.rs`：`prune_expired_locked` |
| 协议网关 beta 查询参数判定、assistant 角色消息判定、Anthropic 鉴权头设置、流式 SSE/IR 事件转发与 Chat Completions `choices[].finish_reason` 终态判定 | `rust-lock-gateway` | `crates/elves-core/src/gateway/mod.rs`：`path_has_beta_query`、`is_assistant_role_message`、`apply_anthropic_auth_headers`、`emit_sse_relay_chunk`、`forward_decoded_ir_events`、`choices_has_finish_reason` |
| 中继模型目录条目 slug 忽略大小写匹配、上下文窗口正整数回退解析、可用提示词模型查询与 auth tokens 按序提取 | `rust-lock-relay-config` | `crates/elves-core/src/relay_config.rs`：`model_entry_matches_slug`、`catalog_entry_context_window`、`usable_prompt_model`、`extract_from_auth_tokens`（同时锁定已删除旧名 `account_label_from_tokens`、`account_plan_from_tokens` 防复活） |
| 中继协议小驼峰协议键（`RelayProtocol` 及其 `as_str` 唯一实现，保留 `display_label` 独立可读标签） | `rust-lock-settings` | `crates/elves-core/src/settings.rs`：`RelayProtocol::as_str`（同时锁定已删除协议转换函数 `to_cache_protocol`、`to_log_protocol` 防复活；因 `as_str` 词面过泛未纳入正则） |
| Claude 本机图片分片判定、内容文本分片提取拼接、活跃原生命令判定与 duplex 写泵 | `rust-lock-claude-local` | `crates/elves-harness/src/claude_local/mod.rs`：`is_image_content_part`、`spawn_duplex_write_pump`、`content_text_parts`、`join_content_text_parts`、`is_active_native_command` |
| Claude 本机 compact 原生命令状态迁移 | `rust-lock-claude-local-reader` | `crates/elves-harness/src/claude_local/reader.rs`：`transition_compact_command_states` |
| Claude 本机会话压缩中断状态重置与原生命令完成态落定 | `rust-lock-claude-local-session` | `crates/elves-harness/src/claude_local/session.rs`：`mark_compaction_interrupted`、`complete_matching_native_commands`（同时锁定已删除旧名 `model_source_rank` 防复活；其唯一实现为既有的 `crates/elves-harness/src/compaction_facts.rs::rank`） |
| Claude 本机用户内容有效分片判定与原生 XML 命令行（setting/control）统一解析 | `rust-lock-claude-local-history` | `crates/elves-harness/src/claude_local/history.rs`：`is_meaningful_user_content_part`、`parse_native_xml_command`（同时锁定已删除旧名 `native_setting_command`、`native_control_command` 防复活） |
| Claude 原生中断响应 ID 提取、按原生用户 ID 索引轮次、合成已完成单条目轮次、base64 图片分片转 data URL、SDK `userUuids` 轮次身份匹配与原生权限设置合并写入 | `rust-lock-claude-projection` | `crates/elves-harness/src/claude/projection.rs`：`interruption_response_id`、`index_turns_by_native_user_id`、`push_synthetic_completed_turn`、`base64_image_part_to_data_url`、`turn_matches_sdk_user_uuids`、`merge_native_permission_settings` |
| Antigravity ACP WSL 子进程优雅关闭、退出超时清理、孤儿槽位收尾、强制等待回收、会话打开（load/resume）RPC 与服务端请求统一回包 | `rust-lock-antigravity-acp` | `crates/elves-harness/src/antigravity/acp.rs`：`close_wsl_child_process`、`cleanup_and_force_kill_child`、`force_kill_and_wait_child`、`cleanup_orphan_child_slot`、`session_open`、`AcpClient::respond`（附 `SessionOpenMethod`；同时锁定已删除旧名 `session_load`、`session_resume`、`respond_result`、`respond_error` 防复活；`respond` 仅在 `impl AcpClient` 作用域内锁定以避免误伤其他后端同名方法） |
| Antigravity ACP 会话守卫 Drop 后台 session/close 与按代次令牌解绑、已标记宿主异步关闭摘池与唤醒、按原生 ID 集筛选存活宿主 | `rust-lock-antigravity-acp-pool` | `crates/elves-harness/src/antigravity/acp_pool.rs`：`spawn_close_and_detach_session`、`spawn_close_marked_host`、`live_hosts_holding_any_native`（同时锁定已删除旧名 `spawn_close_marked_host_for_deletion` 防复活） |
| Antigravity WSL 命令输出系统/服务资源异常识别退避与异步子进程硬杀回收 | `rust-lock-antigravity-wsl-lifecycle` | `crates/elves-harness/src/antigravity/wsl_lifecycle.rs`：`classify_and_record_wsl_output`、`force_kill_child_and_job_async` |
| Claude SDK CLI 代际锁内比对与释放防 ABA 及权限模式生效状态应用 | `rust-lock-claude-sdk-peer` | `crates/elves-harness/src/claude_sdk/peer.rs`：`release_cli_for_generation`、`apply_permission_mode`（同时锁定已删除旧名 `drop_cli` 防复活） |
| 本地代理服务独占锁占用判定 | `rust-lock-local-proxy-service` | `crates/elves-core/src/local_proxy_service.rs`：`service_lock_is_held` |
| WSL 探测与生命周期指数退避时长计算（饱和左移封顶）、探测记录复用缓存条目构造、WSL 环境缓存匹配谓词及会话上下文已验 WSL 环境探测 | `rust-lock-preferences` | `crates/elves-harness/src/preferences.rs`：`wsl_exponential_backoff`、`reused_wsl_entry_from_record`、`environment_matches_wsl`、`probe_verified_wsl_environment`（同时锁定已删除旧名 `wsl_probe_backoff`、`delay_for_failures` 防复活） |
| Harness direct_map 单条/批量事务写入与读改写 | `rust-lock-harness-storage` | `crates/elves-harness/src/storage.rs`：`write_direct_map_tx` |
| Antigravity 本地转录单条纯文本用户轮次构造 | `rust-lock-antigravity-transcript-parser` | `crates/elves-harness/src/antigravity/local_store/transcript_parser.rs`：`push_single_user_turn` |
| 会话自动命名工作流待命名/刷新状态清理、阶段收敛与首次命名输入构造 | `rust-lock-conversation-naming-workflow` | `crates/elves-harness/src/conversation_naming/workflow.rs`：`build_initial_naming_input`、`clear_pending_naming_state` |
| MCP 与 Skills 设置页外壳 | `js-lock-extension-settings-shell` | `assets/harness/features/settings/extension-settings-shell.js`：`bumpHotCacheEpoch`、`clearHotCache`、`createExtensionHotCacheStore`、`currentScopeKey`、`ensureModuleCacheSubscription`、`formatSyncReportSuffix`、`isPauseWriteError`、`mountExtensionMatrixSettings`、`readHotCache`、`renderEnvGroupIcon`、`startOrJoinSharedRead`、`writeHotCache` |
| MCP 与 Skills 弹窗公共组件与字段工具 | `js-lock-extension-modals-common` | `assets/harness/features/settings/extension-modals-common.js`：`bindInputValue`、`clearFieldError`、`createDynamicError`、`createExtensionAsyncDetailModal`、`createExtensionFormModal`、`createExtensionImportModal`、`createFieldSlot`、`createImportSelectionCheckbox`、`createInstanceSourceChips`、`createReservedError`、`createTargetInstancesField`、`initialEnabledInstanceSet`、`normalizeReturnFocus`、`serializeDraftSignature`、`setDynamicError` |
| 动效判定与等待 | `js-lock-ui-motion` | `assets/harness/ui/motion.js`：`canAnimateMotion`、`computePanelExitDurationMs`、`nowMs`、`prefersReducedMotion`、`waitForMotionEnd`（同时锁定已删除旧名 `commandGroupReducedMotion`、`transitionNowMs` 防复活） |
| UI 组件 DOM 辅助、骨架块与骨架行构造、元素 CSS 像素值读取、原位子节点对账、行内文件提及名称渲染与长按指针手势 | `js-lock-ui-dom` | `assets/harness/ui/dom.js`：`bindLongPressPointerGesture`、`createSkeletonBox`、`createSkeletonLine`、`element`、`mergeClassList`、`normalizeSize`、`readCssPx`、`reconcileDomChildren`、`renderFileMentionNameElement`、`setAttr`（同时锁定已删除旧名 `createNode`、`makeSkelBox`、`makeSkelCtrl`、`makeSkelLine`、`makeSkeletonBox`、`makeTaskSkelBox`、`makeTaskSkelLine`、`readWorkspaceCssPx`、`reconcileListChildren`、`skelBox`、`skelLine` 防复活；旧名 `reconcileChildren` 因 `assets/harness/features/messages/item-presentation.js` 仍合法定义含 `.tool-output` 滚动位置保护的同名函数未纳入全仓禁用正则） |
| 弹出层坐标、键盘右键判定、方向键展开监听与菜单选项基础展示签名 | `js-lock-ui-popup` | `assets/harness/ui/popup.js`：`buildPopupChoiceBaseSignature`、`contextMenuPointerPosition`、`createPopupArrowOpenKeyHandler`、`hasFiniteContextPoint`、`isKeyboardContextMenuEvent`、`resolveContextMenuPopupOptions`（同时锁定已删除旧名 `isKeyboardContextMenu` 防复活） |
| 格式化、类型判断、HTML 实体转义、PNG 图标校验、邮箱脱敏、字符计数、Base64 编码、字节大小格式化、Unix 秒/毫秒时间戳归一化、定时时间解析与媒体时长格式化 | `js-lock-format` | `assets/harness/format.js`：`duration`、`escapeHtml`、`finiteTime`、`formatByteSize`、`formatMediaTime`、`isPlainObject`、`maskAccountEmail`、`nonempty`、`normalizeUnixTimestampMs`、`pad2`、`isValidNonNegativeNumber`、`nativePngIconData`、`countChar`、`encodeBase64Bytes`、`parseDateTimeLocalInputMs`、`resolveTomorrowLocalTimeMs`（同时锁定已删除旧名 `claudeUsageMaskAccount`、`claudeUsageNumber`、`composerMetricsNumber`、`escapeRichClipboardHtml`、`escapeRichHtml`、`nativeIconData`、`countCharInString`、`bytesToBase64`、`formatBytesCompact`、`formatSkillBytes`、`scheduledFormatBytes`、`goalTimestampMs`、`sidebarTimestamp`、`scheduleInputValueMs`、`scheduledFromLocalInput`、`videoTime`、`formatTime` 防复活；`base64` 词面过泛暂不纳入正则） |
| 移动端独立整页 `history.state` 归属路由清理与全屏可见性扫描 | `js-lock-ui-mobile-screen` | `assets/harness/ui/mobile-screen.js`：`clearOwnedMobileHistoryRoute`、`hasVisibleMobileFullScreen`（同时锁定已删除旧名 `clearCurrentFileRoute`、`clearCurrentToolRoute` 防复活） |
| 会话状态类型 | `js-lock-session-status` | `assets/harness/session-status.js`：`isActiveStatusType`、`statusTypeOf` |
| UTF-8 字节长度计算、工作区目标复制类右键菜单项构造与消息发送时间戳提取 | `js-lock-object-capabilities` | `assets/harness/core/object-capabilities.js`：`utf8ByteLength`、`buildCopyPathMenuItem`、`resolveMessageSentAtMs`（同时锁定已删除旧名 `nativeMessageSentAtMs` 防复活） |
| 后端标识归一化、会话未完成目标判定与提交前忙碌门禁 | `js-lock-action-guards` | `assets/harness/core/action-guards.js`：`normalizeBackend`、`hasThreadUnfinishedGoal`、`checkSubmissionBusyGuards`（同时锁定已删除旧名 `sessionHasUnfinishedGoal` 防复活） |
| 消息分片文本提取 | `js-lock-windowed-transcript` | `assets/harness/features/conversation/windowed-transcript.js`：`textFromParts` |
| 工作区相对路径单源规范化、可执行文件引用解析与双引号行内提及扫描 | `js-lock-file-reference` | `assets/harness/file-reference.js`：`normalizeWorkspaceRelativePath`、`resolveActionableFileReference`、`scanQuotedStringEnd`（同时锁定已删除旧名 `normalizeWorkspaceMentionRelativePath` 防复活） |
| 工作区相对路径提及归属匹配、引用胶囊栏签名元组投影与可选内联引用数组校验 | `js-lock-quotes-model` | `assets/harness/features/quotes/model.js`：`matchesWorkspaceRelativeMentionPath`、`quoteRenderSignatureTuple`、`validOptionalInlineQuotes`（同时锁定已删除旧名 `validInlineQuoteSelection` 防复活） |
| 文件提及选择数组校验、引号文件提及扫描与行内文件提及主扫描循环 | `js-lock-file-mentions` | `assets/harness/features/composer/file-mentions.js`：`validFileMentionSelection`、`scanQuotedFileMention`、`scanInlineFileMentions`（同时锁定已删除旧名 `validOptionalFileMentions` 防复活） |
| 排队快照版本号判定、面板队列快照应用与兜底重拉、触达版本递增与可见排队消息键提取 | `js-lock-session-model` | `assets/harness/features/conversation/session-model.js`：`applyPaneQueueSnapshotOrReload`、`isVersionedQueueSnapshot`、`bumpStateTouchedVersions`、`visibleQueueMessageKey`（同时锁定已删除旧名 `queueSnapshotIsVersioned`、`queueMessageIdentity` 防复活） |
| 排除指定故障源的通道测量快照、统一 AbortError 构造、1500ms 保护窗防抖联网通知、侧栏轮询视图暂停收口与上下文键序列化及 WS 只读 JSON RPC 回退编排 | `js-lock-channels` | `assets/harness/channels.js`：`abortError`、`measurementsExcludingOrigin`、`notifyStreamOnlineIfNotGuarded`、`pausePollingState`、`readJsonOverWsOrFallback`、`serializeViewContextKey`（同时锁定已删除旧名 `makeAbortError` 防复活；旧局部名 `pause` 词面过泛且表外媒体控制等处存在同名方法暂不纳入全仓禁用正则） |
| 队列面板输入框刷新、当前线程读取与窗格忙碌判定辅助 | `js-lock-queue-state` | `assets/harness/features/queue/state.js`：`refreshQueuePaneComposer`、`resolveQueuePaneThread`、`isQueuePaneBusy`（同时锁定已删除旧名 `refreshPane` 防复活） |
| 离线 4.5s 软重连宽限期入口 | `js-lock-page-lifecycle` | `assets/harness/features/session/page-lifecycle.js`：`beginOfflineConnectionGrace` |
| 只读快照在途写入叠加层按 opId 安全清理、实例独立串行 Promise 队列工厂与所有权事务删除 | `js-lock-recovery-store` | `assets/harness/recovery-store.js`：`clearPendingWriteIfCurrent`、`createSerialQueue`、`deleteOwnedReadCacheEntries` |
| 变更面板项目缓存与详情引用清理 | `js-lock-changes-store` | `assets/harness/session-tools/changes-store.js`：`clearChangesProjects` |
| 输入区目标前缀剥离偏移量条目批量前移 | `js-lock-composer-view-model` | `assets/harness/features/composer/composer-view-model.js`：`shiftOffsetItems` |
| 目标编辑弹窗输入框微任务聚焦与确认解除目标操作锁定 | `js-lock-goal-status` | `assets/harness/features/goal/status.js`：`focusGoalEditInput`、`confirmUnlockGoalEditPending` |
| HTTP 辅助并发槽位释放与队列唤醒 | `js-lock-request-scheduler` | `assets/harness/core/request-scheduler.js`：`releaseAuxSlot` |
| 行内标签指针 6px 位移防误触点击守卫、稳定消息布局执行器、可见区 Markdown 稳定布局刷新与待定文件引用批量定态 | `js-lock-messages-media` | `assets/harness/features/messages/media.js`：`applySettledPendingFileReferences`、`bindGuardedClick`、`refreshMarkdownWithStableLayout`、`runWithStableMessageLayout` |
| 附件缩略图与原图多候选线路回退恢复启动及图片 MIME 别名归一化 | `js-lock-attachments` | `assets/harness/attachments.js`：`startImageRecovery`、`canonicalImageMime`（同时锁定已删除旧名 `canonicalFallbackImageMime` 防复活） |
| 文件预览媒体播放启动与失败提示处理 | `js-lock-file-preview` | `assets/harness/file-preview.js`：`startMediaPlayback` |
| 思考条目流式文本提取与 EWMA 流式到达速率更新 | `js-lock-stream-pacer` | `assets/harness/features/conversation/stream-pacer.js`：`extractReasoningText`、`updateStreamArrivalEwma`（同时锁定已删除旧名 `reasoningTextForSeed` 防复活） |
| 输入草稿变更判定、行内条目排序键归一化、草稿变更提交、已提交草稿持久化清理与草稿持久化失败提示去重 | `js-lock-drafts` | `assets/harness/features/composer/drafts.js`：`hasDraftChanged`、`inlineItemOrderKey`、`commitDraftIfChanged`、`purgeSubmittedDraftPersistence`、`reportDraftStorageError`（同时锁定已删除旧名 `orderKey` 防复活） |
| 输入区展示名控制字符清理截断与内联原子排序比较器 | `js-lock-composer-rules` | `assets/harness/features/composer/composer-rules.js`：`sanitizeDisplayName`、`compareInlineAtoms`（同时锁定已删除旧名 `sanitizePastedDisplayName` 防复活） |
| 工具参数 80 码点空白折叠截断与路径末段文件名提取 | `js-lock-item-presentation` | `assets/harness/features/messages/item-presentation.js`：`clipToolParamText`、`clipToolFileName` |
| ProseMirror 技能降级纯文本与光标邻近原子删除命令 | `js-lock-prosemirror-prompt` | `assets/harness/features/composer/prosemirror-prompt.js`：`degradedSkillText`、`deleteAtomicNearCaret`（同时锁定已删除旧名 `deleteAtomicBeforeCaret`、`deleteAtomicAfterCaret` 防复活） |
| 终态轮次条目待生效引导标记清除与历史分页加载按钮状态同步 | `js-lock-history-state` | `assets/harness/features/conversation/history-state.js`：`clearPendingSteeringFlag`、`syncHistoryLoadButtons` |
| 6 条件连接代次与上下文一致性校验 | `js-lock-connection-state` | `assets/harness/features/session/connection-state.js`：`isCurrentConnectionContext` |
| 审批与问答视图刷新辅助 | `js-lock-approval-requests` | `assets/harness/features/approval-requests.js`：`refreshApprovalRequestView` |
| ProseMirror 历史作用域切换重置辅助 | `js-lock-prompt-edit-history` | `assets/harness/features/composer/prompt-edit-history.js`：`resetPromptHistoryForScope` |
| 模型目录条目结构校验与磁盘模型缓存软失效异步回填 | `js-lock-thread-cache` | `assets/harness/features/session/thread-cache.js`：`isValidModelCatalogEntry`、`backfillStaleDiskModelCache` |
| 发送面板在线判定、侧栏失败诊断上报与占用操作目标一致性校验 | `js-lock-session-send-controller` | `assets/harness/features/composer/session-send-controller.js`：`isSendPaneOnline`、`reportSendSidebarFailure`、`isSameSendOwnershipTarget`（`isPaneOnlineNow`、`isOnlineNow`、`sameTarget` 因表外模块存在同名定义暂不纳入全仓禁用正则） |
| 输入区触发菜单上下文组装与 Esc 抑制条目构造 | `js-lock-session-menu-controller` | `assets/harness/features/composer/session-menu-controller.js`：`buildLiveTriggerContext`、`buildEscapedMenuSuppressionEntry`（同时锁定已删除旧名 `readLiveSlashContext`、`readLiveAtContext`、`recordEscapedSlash`、`recordEscapedAt` 防复活） |
| 提示词优化项偏移量钳位与顺序保留克隆 | `js-lock-prompt-optimization-state` | `assets/harness/features/composer/prompt-optimization-state.js`：`clampPromptOptimizationOffsetItem` |
| 输入区业务只读判定（含/不含未加载固定会话） | `js-lock-session-composer` | `assets/harness/features/composer/session-composer.js`：`evaluateComposerBusinessReadOnly`（同时锁定已删除旧名 `isPromptReadOnly`、`isOptimizationReadOnly` 防复活） |
| 懒加载挂起态返回事件监听工厂 | `js-lock-lazy-page` | `assets/harness/core/lazy-page.js`：`createPendingBackListener`（同时锁定已删除旧名 `onPendingKeyDown`、`onPendingNativeBack` 防复活） |
| PC 右侧标签面板入场/退场过渡结束事件过滤与推栏动效编排 | `js-lock-reader-layout` | `assets/harness/session-tools/reader-layout.js`：`createReaderTransitionFilter`、`startReaderPushMotion` |
| PC 工作区标签页右键批量关闭目标选择 | `js-lock-reader-tabs` | `assets/harness/session-tools/reader-tabs.js`：`selectReaderBatchCloseTabs` |
| 工作区“打开方式”菜单项列表构造 | `js-lock-open-in` | `assets/harness/features/session/open-in.js`：`buildOpenInMenuChoices` |
| 自动跟底滚动容器与子滚动区位置恢复及可见性恢复状态同步 | `js-lock-scroll-follow` | `assets/harness/ui/scroll-follow.js`：`applyScrollFollowRestore`、`syncVisibleScrollRestore`（同时锁定已删除旧名 `applyRestore`、`applyTrackedRestore` 防复活） |
| 暂存视频资源及封面接口路径构造 | `js-lock-local-inputs` | `assets/harness/local-inputs.js`：`stagedVideoUrl`（同时锁定已删除旧名 `stagedVideoPosterUrl` 防复活） |
| 内置主题加载完成后对账与应用外观 | `js-lock-appearance-apply` | `assets/harness/features/appearance/apply.js`：`applyLoadedBuiltinThemes` |
| FRP 配置自动公网来源更新与剪贴板复制反馈辅助 | `js-lock-remote-access` | `assets/harness/features/remote-access.js`：`patchFrpConfigWithAutoOrigin`、`copyRemoteText`（同时锁定已删除旧名 `copyValue`、`copyPrimaryValue` 防复活） |
| 日历月份步进、跨年回绕与触发器方向键展开辅助 | `js-lock-ui-datetime` | `assets/harness/ui/datetime.js`：`stepCalendarMonth`、`createDateTimeArrowOpenKeyHandler` |
| 渲染消息条目与 `turnId:id` 数据键匹配 | `js-lock-media-state` | `assets/harness/features/messages/media-state.js`：`matchesRenderedMessageItem` |
| 侧栏优先事项悬停失活回调、侧栏下一页加载回调与优先级排序切换动作 | `js-lock-sidebar-list` | `assets/harness/features/sidebar/list.js`：`createPriorityHoverDeactivateHandler`、`loadNextSidebarPage`、`createPrioritySortSwitchAction` |
| Claude 实例 API 模型映射行 1m 后缀剥离与归一化、Codex 模型配置行字段归一化 | `js-lock-instance-api-settings` | `assets/harness/features/settings/instance-api-settings.js`：`serializeClaudeMappingRow`、`normalizeCodexModelRow` |
| 会话面板回底实时流委托、不支持降级返回与队列回执收口 | `js-lock-conversation-pane` | `assets/harness/features/conversation/conversation-pane.js`：`returnPaneToLiveTail`、`applyQueueReceiptSettlement`（因其他模块仍有同名方法，不锁 `returnToLiveTail`） |
| 滞后或无队列版本快照回写 liveStore 及同步面板状态时保留既有线程队列与版本 | `js-lock-conversation-live-store` | `assets/harness/features/conversation/live-store.js`：`preserveExistingThreadQueueState` |
| 用户消息导航高亮闪烁样式移除与定时器重置 | `js-lock-user-message-nav` | `assets/harness/features/conversation/user-message-nav.js`：`clearFlashHighlight` |
| 工作区文件列表结构校验、列表行右键/长按菜单手势绑定与语法高亮块注释扫描 | `js-lock-session-files` | `assets/harness/session-files.js`：`isValidWorkspaceFileList`、`bindWorkspaceContextMenuGesture`、`scanBlockCommentSegment`（`cancelPress` 因 `assets/harness/session-menu.js` 仍有不同语义的同名函数暂不纳入全仓禁用正则） |
| 审批面板提问提交按钮定位、步进提交与索引激活 | `js-lock-approval-deck-render` | `assets/harness/features/approval-deck-render.js`：`activateApprovalRequestIndex`、`commitApprovalQuestionStep`、`findQuestionSubmitButton`（同时锁定已删除旧名 `getCardSubmitButton` 防复活） |
| 定时任务加载失败状态渲染 | `js-lock-scheduled-tasks` | `assets/harness/features/scheduled-tasks.js`：`renderScheduledTasksLoadError` |
| 活跃面板实时流存储初始化确保 | `js-lock-live-ingest` | `assets/harness/features/conversation/live-ingest.js`：`ensureActivePaneLiveStore` |
| 设置页实例下拉选项构造 | `js-lock-permissions` | `assets/harness/permissions.js`：`buildSettingsInstanceOption` |
| 会话与侧栏筛选实例下拉选项及列表构造 | `js-lock-session-instances` | `assets/harness/features/session/instances.js`：`buildInstanceSelectOption`、`listSessionInstanceOptions`（同时锁定已删除旧名 `newChatBackendOptions`、`sessionFilterOptions` 防复活） |
| 审批与异步问答请求数组按半区分区替换及阻塞审批参数归一化 | `js-lock-approval-state` | `assets/harness/features/approval-state.js`：`replaceApprovalRequests`、`normalizeBlockingApprovalParams`（同时锁定已删除旧名 `replaceBlockingRequests`、`replaceAsyncQuestions` 防复活） |
| 模型目录 Ultra 思考深度选项过滤 | `js-lock-catalog-resource` | `assets/harness/features/composer/catalog-resource.js`：`filterModelUltraReasoningEfforts` |
| 文件右键菜单插入工作区行内文件提及、工作区文件菜单选项构造与桌面宽屏独立窗口可用性校验 | `js-lock-local-files` | `assets/harness/features/local-files.js`：`insertWorkspaceFileMentionFromMenu`、`buildWorkspaceFileMenuOptions`、`independentWindowAvailable`（同时锁定已删除旧名 `independentFileWindowSupported` 防复活） |
| 后台任务与子智能体类型枚举归一化 | `js-lock-background-tasks` | `assets/harness/background-tasks.js`：`normalizeBackgroundTaskKind`（同时锁定已删除旧名 `backgroundTaskKind`、`normalizeTaskKind` 防复活） |
| 侧栏已读抑制窗口延迟后台刷新与抑制令牌执行协调器 | `js-lock-sidebar-list-state` | `assets/harness/features/sidebar/list-state.js`：`createDeferredSidebarReload`、`runWithSidebarReadSuppression` |
| 发送操作失败回执收口与草稿恢复 | `js-lock-pending` | `assets/harness/features/conversation/pending.js`：`settleFailedPendingReceipt` |
| 人工确认解除压缩锁定 | `js-lock-compaction` | `assets/harness/features/conversation/compaction.js`：`manuallyUnlockCompaction` |
| 已初始化主会话面板正文重绘门控调度 | `js-lock-pane-registry` | `assets/harness/core/pane-registry.js`：`scheduleInitializedMainPaneMessages`（同时锁定已删除旧名 `scheduleMainPaneAfterPendingClear` 防复活） |
| 侧栏空搜索框外部目标自动收起判定与忽略区域校验 | `js-lock-sidebar-search-auto-close` | `assets/harness/features/sidebar/search-auto-close.js`：`closeSearchIfExternalTarget` |
| Skill 展示名统一格式化、唯一比较身份键与 Codex 发送载荷技能判定 | `js-lock-skill-path` | `assets/harness/skill-path.js`：`skillVisibleName`、`skillIdentity`、`isCodexPayloadSkill`（同时锁定已删除旧名 `pmSkillVisibleName`、`pmSkillIdentity` 防复活） |
| Select 触发器图标与文本内容渲染 | `js-lock-ui-select` | `assets/harness/ui/select.js`：`renderSelectIconLabel` |
| 目录缓存时效窗口判定（新鲜/可用统一有限正数时间戳校验） | `js-lock-skill-catalog` | `assets/harness/features/composer/skill-catalog.js`：`catalogWithinMaxAge`（同时锁定已删除旧名 `catalogFresh`、`catalogUsable` 防复活） |
| 工作区项目选择器选项列表构造（过滤合成/无效项、重名路径描述、`searchLabelOnly` 与顶部/底部无项目项及缺失项目兜底） | `js-lock-creation-state` | `assets/harness/features/composer/creation-state.js`：`buildWorkspaceProjectOptions`（同时锁定已删除旧名 `newChatProjectOptions`、`scheduledProjectOptions` 防复活） |
| Promise 与 AbortSignal 竞态等待及监听清理 | `js-lock-core-util` | `assets/harness/core/util.js`：`awaitWithAbort`（同时锁定已删除旧名 `raceOpenInSignal`、`raceWithAbortSignal` 防复活） |
| 会话前台读取请求上下文、连接代次与授权一致性校验 | `js-lock-session-reader` | `assets/harness/features/conversation/session-reader.js`：`isForegroundReadCurrent`（旧局部名 `isCurrent` / `stillValid` 因表外模块存在不同语义同名定义暂不纳入全仓禁用正则） |
| Antigravity 备选通道降级状态构造与 stderr 凭据脱敏边界扫描 | `rust-lock-antigravity-usage` | `crates/elves-harness/src/antigravity/usage.rs`：`record_secondary_channel_degraded`、`scan_redaction_bare_value_end`、`scan_spaced_secret_token_end` |
| Claude 用量账号标识哈希映射 | `rust-lock-claude-usage` | `crates/elves-harness/src/claude_usage.rs`：`account_scope_from_value` |
| 工作区文件图标类型推导 | `js-lock-ui-file-icons` | `assets/harness/ui/file-icons.js`：`workspaceFileIconKind`（同时锁定已删除旧名 `fileIconKind` 防复活） |
| 输入区底栏 Token 指标 DOM 渲染、数字滚动动画、缓存倒计时与点击详情弹窗同步 | `js-lock-composer-metrics` | `assets/harness/features/composer/metrics.js`：`renderMetricsIntoNode`（同时锁定已删除旧名 `renderMetrics` 防复活） |
| 主会话与侧边会话共用定时发送时间选择弹窗构造器 | `js-lock-scheduled-message` | `assets/harness/features/composer/scheduled-message.js`：`createScheduledMessageDialog`（同时锁定已删除旧名 `ensureDialog`、`ensureSessionScheduleDialog` 防复活） |
| 主工作区与独立文件预览窗共用图片灯箱预览器（加载态、15 秒超时守卫、错误缺省态、缩放与关闭清理） | `js-lock-workspace-preview` | `assets/harness/workspace-preview.js`：`openImagePreviewDialog`（同时锁定已删除旧名 `previewImage` 防复活） |
| Claude 会话模型、思考深度与权限模式回写 | `rust-lock-claude-commands` | `crates/elves-harness/src/claude/commands.rs`：`persist_conversation_model_settings` |
| Antigravity 被动转录同步 7 项基础防漂移守卫、跳过全量重读路径的尾读与回退水位清理、上下文窗口投影与 `thread/tokenUsage/updated` 条件广播、WSL 占用命中类型归一化与按实例串行化 WSL 占用探测（实时采样/显式豁免/严格命中模式） | `rust-lock-antigravity-occupancy-sync` | `crates/elves-harness/src/antigravity/occupancy_sync.rs`：`matches_passive_transcript_guard`、`refresh_tail_and_clear_rewind_without_full_read`、`publish_token_usage_if_display_changed`、`normalize_wsl_occupancy_kind`、`wsl_occupancy_detailed`（同时锁定已删除旧名 `wsl_occupancy_detailed_with_explicit_exempt`、`wsl_occupancy_detailed_with_explicit_exempt_mode` 防复活） |
| Windows 存活进程身份（创建时间与完整镜像路径）防 PID 复用校验、ToolHelp 子孙进程树枚举与同步子进程超时等待 | `rust-lock-elves-core-process` | `crates/elves-core/src/process.rs`：`process_identity`、`descendant_process_ids`、`wait_child_with_timeout`（附 `ChildWaitOutcome`） |
| Windows 终端登录/引导信号目录 6 小时过期清理、WSL 退出信号原子写入 trap 块生成、WSL 终端脚本参数校验构造与 JetBrains Toolbox 可执行文件探测 | `rust-lock-open-in-windows` | `crates/elves-harness/src/open_in/windows.rs`：`cleanup_stale_signal_files`、`push_wsl_exit_signal_trap_lines`、`build_wsl_terminal_script_args`、`find_jetbrains_toolbox_executable`（同时锁定已删除旧名 `cleanup_stale_login_signals`、`cleanup_stale_onboarding_signals` 防复活） |
| Windows 终端 cmd/POSIX 危险字符校验、盘符信号路径规范化与 WSL `/mnt` 映射、信号目录可写探针校验与本机/WSL 终端 `LaunchRequest` 组装 | `rust-lock-terminal-launch` | `crates/elves-harness/src/terminal_launch.rs`：`has_unsafe_cmd_chars`、`safe_windows_shell_signal_path`、`windows_path_to_wsl_mnt`、`pick_windows_signal_dir`、`build_windows_terminal_launch_request`（附 `WindowsTerminalTarget`；同时锁定已删除旧名 `safe_windows_signal_path`、`safe_windows_onboarding_path` 防复活） |
| PC 三列工作区左右推栏规划 | `js-lock-panel-push-motion` | `assets/harness/ui/panel-push-motion.js`：`planWorkspacePushTransition`（同时锁定已删除旧名 `planDesktopSidebarPush`、`planReaderPush` 防复活） |
| Antigravity 请求计时匹配结果写回 | `rust-lock-antigravity-request-timing` | `crates/elves-harness/src/antigravity/request_timing.rs`：`apply_gen_match` |
| 进行中轮次墙钟耗时计算与非轮次用量增量观测 | `rust-lock-session-metrics` | `crates/elves-harness/src/session_metrics.rs`：`live_in_progress_duration_ms`、`observe_non_round_usage`（同时锁定已删除旧名 `observe_standalone_compaction`、`observe_late_turn_usage` 防复活） |
| 公开价格表 models.dev 长上下文阶梯字段拼装 | `rust-lock-public-prices` | `crates/elves-harness/src/public_prices.rs`：`insert_models_dev_context_tiers` |
| 协议网关 Responses url_citation 注解解码 | `rust-lock-gateway-responses` | `crates/elves-core/src/gateway/responses.rs`：`decode_url_citation_annotation` |
| Windows 原生对话库文件句柄独占模式（share_mode(0)）占用探测（宽松/严格） | `rust-lock-antigravity-local-store-occupancy` | `crates/elves-harness/src/antigravity/local_store/occupancy.rs`：`probe_windows_db_handle_unlocked`（同时锁定已删除旧名 `probe_windows_db_handle_once_unlocked`、`probe_windows_db_handle_strict_unlocked` 防复活） |
| Antigravity 发现读取无命令兜底快照构造、会话单项原生能力更新广播、三项原生能力三步锁序记录与 `available_commands_update` 异步超时等待 | `rust-lock-antigravity-discovery-read` | `crates/elves-harness/src/antigravity/discovery_read.rs`：`fallback_cached_commands_for_instance`、`update_conversation_native_capability`、`record_native_capability_support`、`wait_for_available_commands`（附 `NativeCapabilityKind`；同时锁定已删除旧名 `record_fork_support`、`record_fork_history_support`、`record_side_support` 防复活） |
| 正在行内编辑的用户消息所在轮次识别谓词 | `js-lock-history-view` | `assets/harness/features/conversation/history-view.js`：`turnContainsEditingUserMessage` |
| 移动端收起高优先级浮层统一顺序（推进打开代次、销毁后台任务页并隐藏文件/变更整页） | `js-lock-session-tools` | `assets/harness/session-tools.js`：`dismissHighPriorityMobileOverlays` |
| 全局指针与焦点事件同步焦点面板并按顺序关闭外部浮层 | `js-lock-global-input` | `assets/harness/features/global-input.js`：`syncFocusedPaneAndDismissOutsideOverlays` |
| Antigravity 运行时启动、预热 ACP 客户端接管与 `available_commands_update` 非阻塞排空 | `rust-lock-antigravity-runtime-host` | `crates/elves-harness/src/antigravity/runtime_host.rs`：`start_runtime`、`drain_available_commands_updates`（同时锁定已删除旧名 `finish_start_runtime` 防复活） |
| Claude 空闲非本机只读辅助进程槽位超时回收与失活计数、兼容本机与 WSL 的无窗口 Claude CLI 命令构造及 `saved` 事务落盘/后置镜像提交/写失败回滚 | `rust-lock-claude` | `crates/elves-harness/src/claude.rs`：`reclaim_idle_native_reader_slots`、`cli_command`、`begin_saved_transaction`、`commit_transaction_write_result`、`commit_post_write_session_store_mirrors`、`handle_write_locked_failure`（同时锁定已删除旧名 `home_command`、`cwd_command` 防复活） |
| Codex 子进程与 proxy stderr 异步逐行截断诊断日志采集 | `rust-lock-codex-server` | `crates/elves-harness/src/codex_server.rs`：`spawn_stderr_diagnostic_logger` |
| 轮次列表按索引 COW 暂存、标脏与单轮可变引用核心逻辑 | `rust-lock-turn-list` | `crates/elves-harness/src/turn_list.rs`：`get_mut_by_index` |
| Codex 压缩转录事件按 `(turnId, item.id)` 原地替换追加、目标完成记录去重写入与会话核心活跃工作判定 | `rust-lock-codex-projection` | `crates/elves-harness/src/codex/projection.rs`：`upsert_compaction_transcript_event`、`try_append_goal_completion_record`、`has_active_work` |
| Codex 已加载线程列表行数组解析与跨页保序去重、方法不支持错误链判定 | `rust-lock-codex-runtime` | `crates/elves-harness/src/codex/runtime.rs`：`parse_loaded_thread_ids`、`is_method_not_supported_error`（同时锁定已删除旧名 `is_method_not_found` 防复活） |
| Antigravity 本地摘要库安全子文件探测与 SQLite WAL 旁路文件安全/活跃态校验 | `rust-lock-antigravity-local-store` | `crates/elves-harness/src/antigravity/local_store.rs`：`has_any_safe_descendant_file`、`inspect_summary_db_sidecars` |
| Antigravity 在线重绑原生 ID 同实例冲突校验 | `rust-lock-antigravity-admin` | `crates/elves-harness/src/antigravity/admin.rs`：`ensure_no_rebind_native_id_conflict` |
| Claude 运行中轮次进程代次校验与代次匹配会话持久写操作 | `rust-lock-claude-runtime` | `crates/elves-harness/src/claude/runtime.rs`：`is_in_progress_turn_for_generation`、`change_if_generation_matches` |
| Claude 规范小写 UUID 会话正文侧文件路径计算 | `rust-lock-claude-store` | `crates/elves-harness/src/claude_store.rs`：`turns_path`（复用 `elves_core::is_canonical_uuid`；同时锁定已删除旧名 `turns_sidecar_path` 防复活） |
| 办公文档预览段落/标题判定与块提取、Word/ODT 表格块解析、PPTX `sldId` 命名空间 `id` 属性提取与 ODS 行单元格压缩解析 | `rust-lock-document-preview` | `crates/elves-harness/src/document_preview.rs`：`is_heading_paragraph`、`parse_paragraph_block`、`parse_table_block`、`namespaced_id_attr`、`parse_ods_row_cells` |
| Antigravity 临时侧边删盘后状态落盘、正文清理与 `thread/deleted` 广播收尾 | `rust-lock-antigravity-sides` | `crates/elves-harness/src/antigravity/sides.rs`：`finalize_cleaned_ephemeral_side` |
| Elves 原生顶栏交互状态区按压捕获 | `rust-lock-elves-app-bar` | `apps/elves/src-tauri/src/app_bar.rs`：`try_begin_status_press` |
| Elves 原生自绘菜单调色板构造与圆角矩形绘制 | `rust-lock-elves-app-menu` | `apps/elves/src-tauri/src/app_menu.rs`：`MenuPalette::build`、`MenuPalette::from_titlebar`、`draw_round_rect`（附 `PaletteSpec`；同时锁定已删除旧名 `fill_round_rect`、`stroke_round_rect` 防复活；`build` 仅在 `impl MenuPalette` 内锁定以避免误伤表外测试中的 `fn build`） |
| Elves 桌面关于窗主题/显示状态同步与 AI 调试运行时回收 | `rust-lock-elves-desktop` | `apps/elves/src-tauri/src/desktop.rs`：`apply_about_window_state`、`about_window_theme_script`、`reset_ai_devtools_runtime`（同时锁定已删除旧名 `sync_about_theme`、`prepare_about_for_show` 防复活） |
| Elves 更新检查与下载 HTTPS 客户端构造 | `rust-lock-elves-updates` | `apps/elves/src-tauri/src/updates.rs`：`build_update_http_client`（同时锁定已删除旧名 `check_client`、`download_client` 防复活） |
| Elves 调试代理 HTTP 头逗号分隔令牌大小写不敏感匹配 | `rust-lock-elves-devtools-debug` | `apps/elves/src-tauri/src/devtools_debug.rs`：`header_contains_token` |
| Antigravity 常规托管轮次前缀、残留进行中被动条目、ask_question 条目与答复数组谓词及有效轮次起始秒提取 | `rust-lock-antigravity-turn-sync` | `crates/elves-harness/src/antigravity/turn_sync.rs`：`is_agy_conversation_turn`、`has_lingering_passive_items`、`is_agy_ask_question_item`、`has_question_answers_array`、`first_valid_turn_started_sec` |
| Skill 链接目标解析与安全目录递归遍历（指纹零正文读取与目录包读取统一） | `rust-lock-skills-registry` | `crates/elves-harness/src/skills/registry.rs`：`resolve_skill_link_target`、`walk_skill_dir_entries`（同时锁定已删除旧名 `walk_fingerprint_dir`、`walk_bundle_dir` 防复活） |
| Codex `[[skills.config]]` 表与内联表统一禁用/路径匹配 | `rust-lock-skills-transport` | `crates/elves-harness/src/skills/transport.rs`：`codex_config_entry_matches_disabled`、`codex_config_entry_matches_paths` |
| MCP 跨实例批量并发写入（按需单实例锁） | `rust-lock-mcp-transport` | `crates/elves-harness/src/mcp/transport.rs`：`write_instance_entries_batch`（旧名 `sync_upsert_instances`、`clean_delete_instances` 因表外 `crates/elves-harness/src/skills/manage.rs` 仍有不同语义的同名函数暂未纳入全仓禁用正则） |
| MCP 活态仓库与实例快照实时加载（可控缓存回写） | `rust-lock-mcp-mod` | `crates/elves-harness/src/mcp/mod.rs`：`load_live_state`（同时锁定已删除旧名 `load_live_state_for_write` 防复活；因表外 `crates/elves-harness/src/skills/mod.rs` 存在同名私有函数，规则作用域限定在 `crates/elves-harness/src/mcp/**/*.rs`） |
| Claude / Antigravity JSON MCP 配置无损写入 | `rust-lock-mcp-driver` | `crates/elves-harness/src/mcp/driver.rs`：`apply_json_mcp`（同时锁定已删除旧名 `apply_claude_json`、`apply_antigravity_json` 防复活） |
| MCP 目标实例写前统一预检（离线跳过/去重、修订号冲突与 WSL stdio 投影） | `rust-lock-mcp-reconcile` | `crates/elves-harness/src/mcp/reconcile.rs`：`preflight_mcp_target_snapshot` |
| 工作区根缓存读写淘汰、Git toplevel 路径解码与 `M` 条目内容变更 `git diff` 核对 | `rust-lock-workspace-git` | `crates/elves-harness/src/workspace/git.rs`：`cached_workspace_root_entry`、`insert_workspace_root_cache_entry`、`decode_git_toplevel_path`、`diff_modified_content`（附 `ModifiedContentDiff`） |
| 工作区 Mention 检索条目构造 | `rust-lock-workspace-mention-index` | `crates/elves-harness/src/workspace/mention_index.rs`：`build_mention_search_item` |
| 定时任务持锁替换落盘与运行成功/失败终态收尾 | `rust-lock-scheduled-tasks` | `crates/elves-harness/src/scheduled_tasks.rs`：`save_task_replacement_locked`、`finish_run`（附 `TaskRunOutcome`；同时锁定已删除旧名 `finish_success`、`finish_error_with_thread` 防复活） |
| 定时消息撤回与草稿快照前置校验、查找与设备附件隔离 | `rust-lock-scheduled-messages` | `crates/elves-harness/src/scheduled_messages.rs`：`find_withdrawable_message` |
| 远程设备内存有效性校验（按需核对密钥 ID 与令牌哈希） | `rust-lock-auth-runtime` | `crates/elves-harness/src/auth_runtime.rs`：`is_remote_device_valid`（同时锁定已删除旧名 `is_remote_device_active`、`is_remote_device_token_valid` 防复活） |
| AuthState 活跃远程设备判定（未过期且匹配当前访问密钥）与 ImageRegistry 插入前数量/内联字节上限淘汰 | `rust-lock-harness-lib` | `crates/elves-harness/src/lib.rs`：`is_active_remote_device`、`evict_for_insert` |
| 访问密钥快照同步加锁加载与远程访问凭据状态聚合 | `rust-lock-credentials` | `crates/elves-harness/src/credentials.rs`：`load_access_key_snapshot_sync`、`remote_access_credentials_status` |
| 缓存驱逐后已发布快照重建（清空残留局部 `view_pin` 强引用） | `rust-lock-turn-cache` | `crates/elves-harness/src/turn_cache.rs`：`refresh_published_after_evict` |
| 上游工作树远端存在性校验、请求载荷前后缀解析与源引用验证准备 | `rust-lock-upstream-worktree-git` | `crates/elves-core/src/upstream_worktree/git.rs`：`ensure_remote_exists`、`parse_payload_repo_target`、`parse_payload_source_options`、`resolve_verified_source_ref`（附 `VerifiedSourceRef`） |
| 上游工作树远端 SSH Git 与 Shell 命令统一执行 | `rust-lock-upstream-worktree-remote` | `crates/elves-core/src/upstream_worktree/remote.rs`：`run_remote_command`（附 `RemoteSshCommand`；同时锁定已删除旧名 `remote_git`、`remote_shell` 防复活） |
| Antigravity 命令派发失败 503 与 `outcome_unknown` ApiError 映射 | `rust-lock-antigravity-commands` | `crates/elves-harness/src/antigravity/commands.rs`：`map_dispatch_api_error` |
| Codex 请求计时客户端行一致性保留与冲突标记 | `rust-lock-codex-request-timing` | `crates/elves-harness/src/codex_request_timing.rs`：`retain_consistent_client_rows` |
| 历史目录迁移安全递归复制（统一/根目录白名单锁跳过策略）与无旧版源目录早退落标 | `rust-lock-legacy-migration` | `crates/elves-core/src/legacy_migration.rs`：`copy_migration_dir`、`finish_no_legacy_source`（附 `LockedSkipPolicy`；同时锁定已删除旧名 `copy_cli_dir`、`copy_generic_dir` 防复活） |
| 实例设置上下文压缩偏好保存（3 项分支校验与保存复用） | `rust-lock-instance-settings-compaction` | `crates/elves-harness/src/instance_settings/compaction_and_context.rs`：`try_save_compaction_preference` |
| 实例设置模型可见性装饰与偏好原子补丁保存 | `rust-lock-instance-settings-catalog-visibility` | `crates/elves-harness/src/instance_settings/catalog_visibility.rs`：`decorate_model_visibility`、`save_preferences_patch`（同时锁定已删除旧名 `decorate_codex_model_visibility`、`decorate_antigravity_model_visibility`、`save_instance_preferences_patch` 防复活） |
| 实例设置通用手动升级触发执行 | `rust-lock-instance-settings-dispatch` | `crates/elves-harness/src/instance_settings/settings_dispatch.rs`：`execute_general_manual_upgrade` |
| 实例设置选项整数安全区间校验（`integer` / `integerString` 共享） | `rust-lock-instance-settings-options` | `crates/elves-harness/src/instance_settings_options.rs`：`valid_integer_range` |
| 实例设置可写连接态 Claude API 渠道同步 | `rust-lock-instance-settings-api` | `crates/elves-harness/src/instance_settings_api.rs`：`sync_claude_api_connection_if_writable` |
| Antigravity 压缩后原模型与思考深度恢复（含 `thought_level` 支持判定与按需诊断日志） | `rust-lock-antigravity-compaction` | `crates/elves-harness/src/antigravity/compaction.rs`：`restore_compaction_model_options` |
| Antigravity 自动/手动更新收尾状态写入（退避累加/清零与阻塞标记复位） | `rust-lock-antigravity-agy-update` | `crates/elves-harness/src/antigravity/agy_update.rs`：`finish_update_state` |
| 同源设备列表按指定摘要字段常量时间匹配 | `rust-lock-http-api` | `crates/elves-harness/src/http_api.rs`：`find_device_index_by_hash` |
| 会话项与队列消息远程图片登记与内联路径改写 | `rust-lock-runtime-contexts` | `crates/elves-harness/src/runtime_contexts.rs`：`attach_images_with` |
| 跨项目工作区文件提及物理路径去重追加 | `rust-lock-controller-dispatch-cross-project` | `crates/elves-harness/src/controller_dispatch/cross_project.rs`：`push_unique_workspace_mention` |
| 附件流式上传单步 60 秒空闲超时等待与错误映射 | `rust-lock-input-files` | `crates/elves-harness/src/input_files.rs`：`await_upload_step`（同时锁定已删除旧名 `upload_chunk`、`next_upload_part` 防复活） |
| 暂存视频路由设备鉴权与阻塞文件加载 | `rust-lock-desktop-images` | `crates/elves-harness/src/desktop_images.rs`：`load_staged_video` |
| 按指定设置文件路径加载并解析 `CODEX_HOME` 目录（含 `default_codex_home_dir` 默认路径入口委托） | `rust-lock-codex-home` | `crates/elves-core/src/codex_home.rs`：`codex_home_dir_for_settings_path` |
| 实例模型目录新鲜数据持久化记录构造（非空 data 数组校验与版本/时间戳/stale 元数据封装） | `rust-lock-model-catalog-cache` | `crates/elves-harness/src/model_catalog_cache.rs`：`PersistedModelCatalog::from_fresh_models`（附 `PersistedCatalogExtras`；同时锁定已删除旧名 `encode_persisted_models`、`to_persisted` 防复活） |
| 共享设置中按实例 ID 前缀筛选显式启用的会话实例列表（字典序排序） | `rust-lock-shared-settings` | `crates/elves-harness/src/shared_settings.rs`：`SharedSettings::enabled_instance_ids_with_prefix`（同时锁定已删除旧名 `enabled_antigravity_instance_ids`、`enabled_claude_instance_ids` 防复活） |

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

每完成一组合并，**同一提交**内完成：

1. **按唯一实现文件建/改独立规则**：
   - 若该唯一实现文件已有对应规则（`scripts/dup-tools/ast-grep/rules/js-lock-<module>.yml` 或 `rust-lock-<module>.yml`），直接把新增函数名补进该规则的 `regex`（前端规则需同步更新 `js-function-definition` 与 `export_specifier` 两处 `regex`）；
   - 若是新的唯一实现文件，**必须新建独立的 `js-lock-<module>.yml` 或 `rust-lock-<module>.yml`**，其 `ignores` 只豁免这 1 个唯一实现文件（前端另豁免 `assets/harness/vendor/**` 与 `assets/harness/management/**`），严禁把多个唯一实现文件塞进同一条规则的 `ignores`（`scripts/dup-tools.test.mjs` 会强制拦截）；
2. 在 `scripts/dup-tools/ast-grep/rule-tests/` 新增或更新同名 `<rule-id>-test.yml`，同时包含 `valid` 与 `invalid` 用例（前端规则需含 `export { ... }` / `export { x as ... }` 重导出绕过 `invalid` 用例）；
3. 在本文件第 3 节追加或更新对应行；
4. 运行 `npm --prefix apps/elves-management run dup:lock`、`node --test scripts/dup-tools.test.mjs` 与 `node scripts/check-arch-ratchets.mjs`，结果写进汇报。

锁定规则命中时：改为直接从唯一实现文件导入或调用，禁止用 `export { ... }` 重导出壳绕过；需要不同行为就给唯一实现加参数。规则只增不减，删除规则或扩大 `ignores` 须用户同意。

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
