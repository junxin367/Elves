use super::super::*;
use super::{targets_antigravity, targets_claude};
use crate::item_ref::PayloadMut;

struct CrossProjectTargetContext {
    target_project_id: Option<String>,
    target_roots_norm: HashSet<String>,
    wsl_distro: Option<String>,
}

struct CrossProjectCandidates {
    by_project: HashMap<String, Vec<String>>,
    attrs_by_key: HashMap<(String, String), (Option<bool>, bool)>,
}

/// 按规范物理路径去重并追加工作区文件提及 JSON 条目。
fn push_unique_workspace_mention(
    mentions: &mut Vec<Value>,
    seen_physical: &mut std::collections::HashSet<String>,
    rel_path: &str,
    full_str: &str,
    quote_workspace_file: bool,
) {
    if seen_physical.insert(quote_refs::normalize_mention_cmp_path(full_str, true)) {
        let name = std::path::Path::new(rel_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(rel_path)
            .to_owned();
        mentions.push(json!({
            "name": name,
            "path": full_str,
            "relativePath": rel_path,
            "quoteWorkspaceFile": quote_workspace_file
        }));
    }
}

impl HarnessController {
    /// 为 Codex `editMessage` 预取需要剥离的旧工作区整文件 mention 目标路径集合：
    /// 优先直接消费 `QuoteSummary.resolved_path` 单一真源，并对尚无 `resolved_path` 的老记录经 Git 工作区根与
    /// 文件本体 `canonicalize`（校验结果仍在 `canon_root` 内）补全，覆盖 Git 子目录、软链接文件与 WSL UNC。
    pub(crate) async fn prepare_edit_previous_quote_paths(
        &self,
        tid: &str,
        authorization: &HarnessAuthorization,
    ) -> Option<Value> {
        let quote_refs_lookup = self.engines.quote_refs().clone();
        let tid_owned = tid.to_owned();
        let (resolved_saved, legacy_rel_paths) = tokio::task::spawn_blocking(move || {
            quote_refs_lookup.workspace_file_targets_for_thread(&tid_owned)
        })
        .await
        .ok()?;
        if resolved_saved.is_empty() && legacy_rel_paths.is_empty() {
            return None;
        }
        let mut resolved_targets = resolved_saved;
        if !legacy_rel_paths.is_empty() {
            if let Ok(ctx_res) = self
                .call_codex_backend("workspaceContext", json!({"threadId": tid}), authorization)
                .await
                && let Ok(ctx) = native_result(ctx_res)
                && ctx["hostId"] == "local"
                && let Some(cwd_str) = ctx["cwd"].as_str().filter(|s| !s.is_empty())
            {
                let cwd = PathBuf::from(cwd_str);
                if cwd.is_absolute()
                    && let Ok(ws_root) = workspace::resolve_workspace_root(cwd, authorization).await
                {
                    let rels_for_fs = legacy_rel_paths.clone();
                    let extra = tokio::task::spawn_blocking(move || {
                        let mut paths = Vec::new();
                        workspace::expand_contained_relative_paths(
                            &ws_root,
                            &rels_for_fs,
                            &mut paths,
                        );
                        paths
                    })
                    .await
                    .unwrap_or_default();
                    resolved_targets.extend(extra);
                }
            }
            // 同时附带相对路径作为无 workspaceContext 时的兜底匹配。
            resolved_targets.extend(legacy_rel_paths);
        }
        (!resolved_targets.is_empty()).then(|| json!(resolved_targets))
    }

    /// 用户选择方案 A + OPT-011：合并工作区整文件引用（`assembled.workspace_file_paths`）与纯正文行内 `@path` 提及，
    /// 按来源项目分组解析跨项目 `@file` 与工作区引用的物理路径：
    /// - 客户端仅传受信任 `projectId` + 合法工作区相对路径，入口先经 `validate_workspace_relative_path` 统一规范化并按 `(src_pid, rel)` 合并属性；
    /// - 当已有会话（`threadId`）缺失 `projectId`/`instanceId`，或 `create` 缺失 `instanceId`（默认 WSL Claude）及 Git 子目录/多 root 场景，统一解析真实目标根集与 WSL 发行版；
    /// - 任何跨项目来源项目失效或文件越界均显式返回 `ApiError` 阻断，绝不静默回退为当前工作区相对路径。
    pub(crate) async fn resolve_cross_project_paths(
        &self,
        payload: &Value,
        parsed_quotes: &[quote_refs::QuotedReferenceInput],
        authorization: &HarnessAuthorization,
    ) -> Result<CrossProjectResolvedPaths, ApiError> {
        let mut out = CrossProjectResolvedPaths::default();
        // 先快速扫描是否存在任何携带项目来源标记的 quotes 或 fileMentions；无则免做额外上下文查询。
        let has_any_project_tagged = parsed_quotes.iter().any(|q| {
            q.source_project_id
                .as_deref()
                .is_some_and(|s| !s.is_empty())
        }) || payload["composerDraft"]["fileMentions"]
            .as_array()
            .is_some_and(|arr| {
                arr.iter()
                    .any(|item| item["projectId"].as_str().is_some_and(|s| !s.is_empty()))
            });
        if !has_any_project_tagged {
            return Ok(out);
        }

        let target_ctx = self
            .resolve_cross_project_target_context(payload, authorization)
            .await;
        out.target_project_id = target_ctx.target_project_id.clone();

        let candidates = collect_cross_project_candidates(
            payload,
            parsed_quotes,
            target_ctx.target_project_id.as_deref(),
        )?;
        if candidates.by_project.is_empty() {
            return Ok(out);
        }

        for (src_pid, expected_rels) in candidates.by_project {
            self.resolve_single_source_project(
                src_pid,
                expected_rels,
                &candidates.attrs_by_key,
                &target_ctx.target_roots_norm,
                target_ctx.wsl_distro.as_deref(),
                authorization,
                &mut out,
            )
            .await?;
        }

        Ok(out)
    }

    async fn resolve_cross_project_target_context(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> CrossProjectTargetContext {
        let mut target_project_id = payload["projectId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let mut target_roots_norm: HashSet<String> = HashSet::new();
        let mut wsl_distro = extract_wsl_distro_from_instance_id(payload["instanceId"].as_str());

        if let Some(tid) = payload["threadId"].as_str().filter(|s| !s.is_empty()) {
            if let Ok(ctx_res) = self
                .call_backend(
                    "workspaceContext",
                    json!({ "threadId": tid }),
                    authorization,
                )
                .await
                && let Ok(ctx) = native_result(ctx_res)
            {
                if target_project_id.is_none() {
                    target_project_id = ctx["projectId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                }
                if wsl_distro.is_none() {
                    wsl_distro = ctx["wslDistribution"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .or_else(|| {
                            extract_wsl_distro_from_instance_id(ctx["instanceId"].as_str())
                        });
                }
                if let Some(raw_cwd) = ctx["cwd"].as_str().filter(|s| !s.is_empty()) {
                    let effective_cwd = if cfg!(windows)
                        && let Some(distro) =
                            ctx["wslDistribution"].as_str().filter(|s| !s.is_empty())
                        && matches!(ctx["backend"].as_str(), Some("claude" | "antigravity"))
                    {
                        let linux = ctx["linuxCwd"].as_str().unwrap_or(raw_cwd);
                        preferences::wsl_path(distro, linux)
                            .map(|p| p.to_string_lossy().into_owned())
                            .unwrap_or_else(|_| raw_cwd.to_owned())
                    } else {
                        raw_cwd.to_owned()
                    };
                    target_roots_norm.insert(quote_refs::normalize_mention_cmp_path(
                        &effective_cwd,
                        false,
                    ));
                    let p = PathBuf::from(&effective_cwd);
                    if p.is_absolute()
                        && let Ok(ws_root) =
                            workspace::resolve_workspace_root(p, authorization).await
                    {
                        target_roots_norm.insert(quote_refs::normalize_mention_cmp_path(
                            &ws_root.to_string_lossy(),
                            false,
                        ));
                    }
                }
            }
        } else {
            // 新建会话（无 threadId）：省略 instanceId 但 backend 为 claude / antigravity 时回退各自默认实例的 WSL 配置；
            // 有 target_project_id 时拉取目标项目全部 roots 与 Git 工作区根，消除别名与多 root 误判跨项目。
            if wsl_distro.is_none() && payload["instanceId"].as_str().is_none_or(str::is_empty) {
                if payload["backend"] == "claude"
                    && let Ok(cfg) = self.claude_default_config().await
                    && !cfg.distribution.is_empty()
                {
                    wsl_distro = Some(cfg.distribution);
                } else if payload["backend"] == "antigravity"
                    && let Ok(cfg) = self.antigravity_default_config().await
                    && !cfg.distribution.is_empty()
                {
                    wsl_distro = Some(cfg.distribution);
                }
            }
            if let Some(tpid) = target_project_id.as_deref()
                && let Ok(ctx_res) = self
                    .call_codex_backend(
                        "workspaceContext",
                        json!({ "projectId": tpid }),
                        authorization,
                    )
                    .await
                && let Ok(ctx) = native_result(ctx_res)
            {
                let mut raw_roots: Vec<&str> = Vec::new();
                if let Some(c) = ctx["cwd"].as_str().filter(|s| !s.is_empty()) {
                    raw_roots.push(c);
                }
                if let Some(arr) = ctx["roots"].as_array() {
                    raw_roots.extend(
                        arr.iter()
                            .filter_map(Value::as_str)
                            .filter(|s| !s.is_empty()),
                    );
                }
                for r in raw_roots {
                    target_roots_norm.insert(quote_refs::normalize_mention_cmp_path(r, false));
                    let p = PathBuf::from(r);
                    if p.is_absolute()
                        && let Ok(ws_root) =
                            workspace::resolve_workspace_root(p, authorization).await
                    {
                        target_roots_norm.insert(quote_refs::normalize_mention_cmp_path(
                            &ws_root.to_string_lossy(),
                            false,
                        ));
                    }
                }
            }
        }

        CrossProjectTargetContext {
            target_project_id,
            target_roots_norm,
            wsl_distro,
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn resolve_single_source_project(
        &self,
        src_pid: String,
        expected_rels: Vec<String>,
        attrs_by_key: &HashMap<(String, String), (Option<bool>, bool)>,
        target_roots_norm: &HashSet<String>,
        wsl_distro: Option<&str>,
        authorization: &HarnessAuthorization,
        out: &mut CrossProjectResolvedPaths,
    ) -> Result<(), ApiError> {
        let ctx_res = self
            .call_codex_backend(
                "workspaceContext",
                json!({ "projectId": src_pid }),
                authorization,
            )
            .await
            .map_err(|_| {
                ApiError::new(400, "跨项目引用的来源项目不存在或不可访问，请移除后重试")
            })?;
        let ctx = native_result(ctx_res).map_err(|_| {
            ApiError::new(400, "跨项目引用的来源项目不存在或不可访问，请移除后重试")
        })?;
        if ctx["hostId"] != "local" {
            return Err(ApiError::new(400, "跨项目引用的来源项目不在本机，无法发送"));
        }
        let Some(cwd_str) = ctx["cwd"].as_str().filter(|s| !s.is_empty()) else {
            return Err(ApiError::new(400, "跨项目引用的来源项目缺少有效工作目录"));
        };
        let cwd = PathBuf::from(cwd_str);
        if !cwd.is_absolute() {
            return Err(ApiError::new(400, "跨项目引用的来源项目工作目录无效"));
        }
        let src_ws_root_norm = workspace::resolve_workspace_root(cwd.clone(), authorization)
            .await
            .ok()
            .map(|r| quote_refs::normalize_mention_cmp_path(&r.to_string_lossy(), false));
        // 若来源项目 cwd 或其 Git 工作区根命中当前目标工作区根集，视为同项目（兼容 Git 子目录会话与项目别名）。
        let is_same = target_roots_norm
            .contains(&quote_refs::normalize_mention_cmp_path(cwd_str, false))
            || src_ws_root_norm
                .as_deref()
                .is_some_and(|n| target_roots_norm.contains(n));
        if is_same {
            out.same_project_ids.insert(src_pid);
            return Ok(());
        }
        let batch_items: Vec<(String, Option<bool>)> = expected_rels
            .iter()
            .map(|rel| {
                let expected_is_dir = attrs_by_key
                    .get(&(src_pid.clone(), rel.clone()))
                    .and_then(|(dir, _)| *dir);
                (rel.clone(), expected_is_dir)
            })
            .collect();
        let resolved_targets =
            workspace::resolve_strict_workspace_targets_batch(cwd, batch_items, authorization)
                .await
                .map_err(|_| {
                    ApiError::new(400, "跨项目引用路径校验失败，请检查来源项目文件是否存在")
                })?;
        let resolved_map: HashMap<String, PathBuf> = resolved_targets.into_iter().collect();
        for rel in expected_rels {
            let Some(full_path) = resolved_map.get(&rel) else {
                return Err(ApiError::new(
                    400,
                    format!(
                        "跨项目引用路径「{rel}」不存在、已被移除或超出原项目安全范围，请移除后重试"
                    ),
                ));
            };
            let raw_full = full_path.to_string_lossy().into_owned();
            let display_full = format_cross_project_path_for_instance(&raw_full, wsl_distro);
            let from_quote = attrs_by_key
                .get(&(src_pid.clone(), rel.clone()))
                .map(|(_, q)| *q)
                .unwrap_or(false);
            out.raw_by_key
                .insert((src_pid.clone(), rel.clone()), (raw_full, from_quote));
            out.display_by_key
                .insert((src_pid.clone(), rel), display_full);
        }
        Ok(())
    }

    /// 用户选择方案 A + OPT-011 + 跨项目单草稿：合并工作区整文件引用（`assembled.workspace_file_paths`）与纯正文行内 `@path` 提及，
    /// 单次调用 `workspace::resolve_strict_workspace_targets_batch` 核验物理工作区边界（拒绝软链接逃逸、引擎目录与 `.git`）；
    /// 同项目走目标项目根目录，跨项目走来源受信任项目根目录（`cross_resolved`），按规范化物理路径去重写入 `_workspaceMentions`。
    /// 当 `preserve_inline_abs_mentions` 为 true（历史编辑 `editMessage`）时，对正文保留的跨项目绝对路径 `@path`
    /// 经已登记本地受信任项目边界核验后一并写回 `_workspaceMentions`，防止编辑消息时误剥离保留的原生 `Mention`。
    pub(crate) async fn resolve_codex_workspace_mentions(
        &self,
        payload: &mut Value,
        assembled: Option<&mut quote_refs::AssembledMessage>,
        cross_resolved: Option<&CrossProjectResolvedPaths>,
        preserve_inline_abs_mentions: bool,
        authorization: &HarnessAuthorization,
    ) {
        self.resolve_workspace_mentions_and_quote_paths(
            payload,
            assembled,
            cross_resolved,
            preserve_inline_abs_mentions,
            true,
            authorization,
        )
        .await;
    }

    async fn resolve_workspace_mentions_and_quote_paths(
        &self,
        payload: &mut Value,
        assembled: Option<&mut quote_refs::AssembledMessage>,
        cross_resolved: Option<&CrossProjectResolvedPaths>,
        preserve_inline_abs_mentions: bool,
        write_codex_mentions: bool,
        authorization: &HarnessAuthorization,
    ) {
        if payload["goalMode"] == true && cross_resolved.is_none_or(|c| c.raw_by_key.is_empty()) {
            if write_codex_mentions {
                quote_refs::set_codex_workspace_mentions(payload, Vec::new());
            }
            return;
        }
        let target_project_id = cross_resolved
            .and_then(|c| c.target_project_id.as_deref())
            .or_else(|| payload["projectId"].as_str().filter(|s| !s.is_empty()));
        let pure_prompt_text = assembled
            .as_deref()
            .map(|item| item.pure_prompt.as_str())
            .unwrap_or_else(|| payload["prompt"].as_str().unwrap_or(""));

        let mut mentions = Vec::new();
        let mut resolved_scoped: HashMap<(Option<String>, String), String> = HashMap::new();
        let mut seen_physical = std::collections::HashSet::new();

        // 1) 先写入已核验的跨项目物理路径（来自来源项目根目录），避免被当前目标项目错配或丢弃。
        if let Some(cross) = cross_resolved {
            for ((src_pid, rel_path), (full_str, from_quote)) in &cross.raw_by_key {
                if *from_quote {
                    resolved_scoped
                        .insert((Some(src_pid.clone()), rel_path.clone()), full_str.clone());
                }
                if write_codex_mentions {
                    push_unique_workspace_mention(
                        &mut mentions,
                        &mut seen_physical,
                        rel_path,
                        full_str,
                        *from_quote,
                    );
                }
            }
        }

        // 1.5) 历史编辑 `editMessage` 场景：用户保留了正文中原已改写好的跨项目绝对路径 `@E:/projA/...` 时，
        // 对照已登记本地受信任项目边界严格核验并补回 `_workspaceMentions`，既不放行非法路径又不误删保留提及。
        if write_codex_mentions && preserve_inline_abs_mentions {
            let inline_abs =
                quote_refs::extract_inline_absolute_workspace_mentions(pure_prompt_text);
            if !inline_abs.is_empty() {
                let registered_roots = self.registered_local_project_roots().await;
                for abs_path in inline_abs {
                    if let Some((_, rel_path, canonical_clean)) =
                        workspace::match_registered_project_absolute_target(
                            &registered_roots,
                            &abs_path,
                            None,
                            authorization,
                        )
                        .await
                    {
                        let full_str = canonical_clean.to_string_lossy().into_owned();
                        push_unique_workspace_mention(
                            &mut mentions,
                            &mut seen_physical,
                            &rel_path,
                            &full_str,
                            false,
                        );
                    }
                }
            }
        }

        // 2) 再收集归属当前目标项目/线程的候选：
        // 跨项目行内 `@rel` 已在 `rewrite_cross_project_mentions_in_prompt` 中精确替换为绝对路径，
        // 故 `extract_inline_workspace_mentions(pure_prompt_text)` 天然只提取同项目相对路径，支持同名同路径混用。
        let mut candidates: Vec<(String, String, Option<bool>, bool)> = Vec::new();
        let mut seen_rels = std::collections::HashSet::new();
        if let Some(assembled_ref) = assembled.as_deref() {
            for (name, rel_path, is_dir, src_pid) in &assembled_ref.workspace_file_paths {
                let is_cross = src_pid
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .is_some_and(|pid| {
                        target_project_id != Some(pid)
                            && !cross_resolved.is_some_and(|c| c.is_same_project(pid))
                    });
                if is_cross {
                    continue;
                }
                if seen_rels.insert(rel_path.clone()) {
                    candidates.push((name.clone(), rel_path.clone(), Some(*is_dir), true));
                }
            }
        }
        if write_codex_mentions {
            for rel_path in quote_refs::extract_inline_workspace_mentions(pure_prompt_text) {
                if seen_rels.insert(rel_path.clone()) {
                    let name = std::path::Path::new(&rel_path)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or(&rel_path)
                        .to_owned();
                    candidates.push((name, rel_path, None, false));
                }
            }
        }

        if !candidates.is_empty()
            && let Some(cwd) = self
                .target_cwd(payload, target_project_id, authorization)
                .await
        {
            let meta_by_rel: HashMap<String, (String, bool)> = candidates
                .iter()
                .map(|(name, rel, _, from_quote)| (rel.clone(), (name.clone(), *from_quote)))
                .collect();
            let batch_items: Vec<(String, Option<bool>)> = candidates
                .into_iter()
                .map(|(_, rel, expected_is_dir, _)| (rel, expected_is_dir))
                .collect();
            if let Ok(resolved_targets) =
                workspace::resolve_strict_workspace_targets_batch(cwd, batch_items, authorization)
                    .await
            {
                for (rel_path, full_path) in resolved_targets {
                    let Some((name, from_quote)) = meta_by_rel.get(&rel_path) else {
                        continue;
                    };
                    let full_str = full_path.to_string_lossy().into_owned();
                    if *from_quote {
                        resolved_scoped.insert((None, rel_path.clone()), full_str.clone());
                        if let Some(pid) = target_project_id {
                            resolved_scoped
                                .insert((Some(pid.to_owned()), rel_path.clone()), full_str.clone());
                        }
                    }
                    if write_codex_mentions
                        && seen_physical
                            .insert(quote_refs::normalize_mention_cmp_path(&full_str, true))
                    {
                        mentions.push(json!({
                            "name": name,
                            "path": full_str,
                            "relativePath": rel_path,
                            "quoteWorkspaceFile": *from_quote
                        }));
                    }
                }
            }
        }

        if let Some(assembled_mut) = assembled {
            assembled_mut.attach_resolved_workspace_paths_scoped(&resolved_scoped);
        }
        if write_codex_mentions {
            quote_refs::set_codex_workspace_mentions(payload, mentions);
        }
    }

    /// 将 `QuoteSummary.resolved_path` 同步写入序列化后的 `payload["quotes"]`（`QuotedReferenceInput` 不含 `resolved_path` 字段）。
    fn attach_resolved_paths_to_serialized_quotes(
        serialized_quotes: &mut Value,
        summaries: &[quote_refs::QuoteSummary],
    ) {
        let Some(items) = serialized_quotes.as_array_mut() else {
            return;
        };
        for (idx, item) in items.iter_mut().enumerate() {
            let Some(obj) = item.as_object_mut() else {
                continue;
            };
            let item_id = obj.get("id").and_then(Value::as_str);
            let summary = summaries
                .get(idx)
                .filter(|s| item_id.is_none_or(|id| s.id == id))
                .or_else(|| item_id.and_then(|id| summaries.iter().find(|s| s.id == id)));
            if let Some(full) = summary
                .and_then(|s| s.resolved_path.as_deref())
                .filter(|s| !s.is_empty())
            {
                obj.insert("resolvedPath".into(), json!(full));
            }
        }
    }

    /// 目标会话（新建时为目标项目）的工作目录，换算成本机能直接访问的路径；查不到时返回 `None`。
    async fn target_cwd(
        &self,
        payload: &Value,
        project_id: Option<&str>,
        authorization: &HarnessAuthorization,
    ) -> Option<PathBuf> {
        let identity = match payload["threadId"].as_str().filter(|s| !s.is_empty()) {
            Some(tid) => json!({"threadId": tid}),
            None => json!({"projectId": project_id?}),
        };
        let ctx = self
            .call_backend("workspaceContext", identity, authorization)
            .await
            .ok()?;
        let ctx = native_result(ctx).ok()?;
        let cwd_str = ctx["cwd"].as_str().filter(|s| !s.is_empty())?;
        if ctx["hostId"] != "local" {
            return None;
        }
        let cwd = if cfg!(windows)
            && let Some(distro) = ctx["wslDistribution"].as_str().filter(|s| !s.is_empty())
            && matches!(ctx["backend"].as_str(), Some("claude" | "antigravity"))
        {
            let linux = ctx["linuxCwd"].as_str().unwrap_or(cwd_str);
            preferences::wsl_path(distro, linux).unwrap_or_else(|_| PathBuf::from(cwd_str))
        } else {
            PathBuf::from(cwd_str)
        };
        cwd.is_absolute().then_some(cwd)
    }

    /// 发往 AGY、Claude 时，引用里哪些写法会被它当成用户写的；发往 Codex 返回 `None`，引用一字不变。
    pub(crate) async fn quote_guard(
        &self,
        payload: &Value,
        raw_prompt: &str,
        quotes: &[quote_refs::QuotedReferenceInput],
        authorization: &HarnessAuthorization,
    ) -> Option<quote_refs::QuoteGuard> {
        if targets_antigravity(payload) {
            let names = self.engines.antigravity().command_names().await;
            return Some(quote_refs::QuoteGuard::Antigravity(names));
        }
        if !targets_claude(payload) {
            return None;
        }
        let texts = quote_refs::mentions_sent_with_prompt(raw_prompt, quotes);
        let mentions = if texts.is_empty() {
            claude::QuotedMentions::default()
        } else {
            let project_id = payload["projectId"].as_str().filter(|s| !s.is_empty());
            let cwd = self.target_cwd(payload, project_id, authorization).await;
            tokio::task::spawn_blocking(move || {
                claude::QuotedMentions::find(&texts, cwd.as_deref())
            })
            .await
            .unwrap_or_default()
        };
        Some(quote_refs::QuoteGuard::Claude(mentions))
    }

    /// 校验、组装带引用的发送/编辑载荷，解析原位整文件与（Codex）行内 `@path` mention（含跨项目来源解析）并回填单源 `resolved_path`，随后序列化并暂存旁路索引。
    pub(crate) async fn prepare_quote_submission(
        &self,
        action: &str,
        payload: &mut Value,
        codex_request: bool,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Option<(String, Option<String>, quote_refs::MessageQuoteEntry)>> {
        if !matches!(action, "send" | "create" | "editMessage" | "editQueued")
            || !quote_refs::has_quotes(payload)
        {
            return Ok(None);
        }
        if payload["goalMode"] == true {
            return Err(ApiError::new(400, "目标模式暂不支持携带引用内容").into());
        }
        let mut parsed_quotes = quote_refs::parse_and_validate_quotes(&payload["quotes"])?;
        let cross =
            Box::pin(self.resolve_cross_project_paths(payload, &parsed_quotes, authorization))
                .await?;
        let raw_prompt = payload["prompt"].as_str().unwrap_or("").to_owned();
        let effective_prompt = if cross.display_by_key.is_empty() {
            raw_prompt
        } else {
            rewrite_cross_project_mentions_in_prompt(
                &raw_prompt,
                payload,
                &cross,
                &mut parsed_quotes,
            )?
        };
        let client_msg_id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let guard = self
            .quote_guard(payload, &effective_prompt, &parsed_quotes, authorization)
            .await;
        let mut assembled = quote_refs::assemble_message_with_cross_project_paths(
            &effective_prompt,
            parsed_quotes,
            client_msg_id.clone(),
            (!cross.display_by_key.is_empty()).then_some(&cross.display_by_key),
            guard.as_ref(),
        )?;
        let title_source =
            quote_refs::default_title_source(&assembled.pure_prompt, &assembled.quotes);
        let naming_source =
            quote_refs::naming_prompt_source(&assembled.pure_prompt, &assembled.quotes);
        Box::pin(self.resolve_workspace_mentions_and_quote_paths(
            payload,
            Some(&mut assembled),
            Some(&cross),
            action == "editMessage",
            codex_request,
            authorization,
        ))
        .await;
        let mut sanitized_quotes = quote_refs::sanitize_quotes_for_storage(&assembled.quotes);
        Self::attach_resolved_paths_to_serialized_quotes(
            &mut sanitized_quotes,
            &assembled.entry.quotes,
        );
        payload["prompt"] = json!(assembled.assembled_prompt);
        payload["quotes"] = sanitized_quotes;
        // 保留前端 composerDraft.text 与 inlineQuotes（含 `_offset`/`_order`）原文不覆写，
        // 仅将顶部块级引用写回 composerDraft.quotes，避免行内短引用误入顶部引用栏或破坏偏移还原。
        if let Some(draft) = payload
            .get_mut("composerDraft")
            .and_then(Value::as_object_mut)
        {
            let top_quotes = quote_refs::sanitize_top_quotes_for_draft(&assembled.quotes);
            if top_quotes.as_array().is_some_and(|list| !list.is_empty()) {
                draft.insert("quotes".into(), top_quotes);
            } else {
                draft.remove("quotes");
            }
        }
        {
            let mut payload_mut = PayloadMut::new(payload);
            payload_mut.set_quote_title_source(json!(title_source));
            payload_mut.set_quote_naming_source(json!(naming_source));
            if let Some(start) = assembled.prompt_start {
                payload_mut.set_quote_prompt_start(start);
            }
        }
        let target_tid = (action != "create")
            .then(|| {
                payload["threadId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .flatten();
        let pending_key =
            client_msg_id.unwrap_or_else(|| format!("{action}-quote-{}", uuid::Uuid::new_v4()));
        self.engines.quote_refs().stage_pending(
            &pending_key,
            target_tid.as_deref(),
            assembled.entry.clone(),
        );
        Ok(Some((pending_key, target_tid, assembled.entry)))
    }

    /// 分支到新聊天（`forkThread`）成功后浅拷贝截至分叉点的旁路引用索引，独立生命周期：
    /// 仅当父会话存在旁路引用时才执行分页采集；若分页失败或游标成环，保守回退 `None` 全量拷贝不误删。
    pub(crate) async fn copy_forked_thread_quotes(
        &self,
        source_id: &str,
        new_id: &str,
        fork_turn_id: Option<&str>,
        value: &Value,
        authorization: &HarnessAuthorization,
    ) {
        let source_has_quotes = {
            let quote_refs_check = self.engines.quote_refs().clone();
            let source_owned = source_id.to_owned();
            tokio::task::spawn_blocking(move || quote_refs_check.has_entries(&source_owned))
                .await
                .unwrap_or(false)
        };
        if !source_has_quotes {
            return;
        }
        let keep_hashes = if fork_turn_id.is_some() {
            let mut hashes = std::collections::HashSet::new();
            let collect_turns = |turns: &[Value], out: &mut std::collections::HashSet<String>| {
                for turn in turns {
                    for item in turn["items"].as_array().into_iter().flatten() {
                        if matches!(
                            item["type"].as_str(),
                            Some("userMessage" | "steeringUserMessage")
                        ) && let Some(h) = quote_refs::item_text_hash(item)
                        {
                            out.insert(h);
                        }
                    }
                }
            };
            if let Some(turns) = value["thread"]["turns"]
                .as_array()
                .or_else(|| value["turns"].as_array())
            {
                collect_turns(turns, &mut hashes);
                Some(hashes)
            } else {
                let mut cursor: Option<String> = None;
                let mut seen_cursors = std::collections::HashSet::new();
                let mut complete = false;
                for _ in 0..100 {
                    let mut req = json!({"threadId": new_id, "limit": 200});
                    if let Some(c) = cursor.as_deref() {
                        req["cursor"] = json!(c);
                    }
                    let Ok(hist_res) = self.call_backend("history", req, authorization).await
                    else {
                        complete = false;
                        break;
                    };
                    let Ok(hist) = native_result(hist_res) else {
                        complete = false;
                        break;
                    };
                    if hist["scope"] == "items" {
                        for item in hist["data"].as_array().into_iter().flatten() {
                            if matches!(
                                item["type"].as_str(),
                                Some("userMessage" | "steeringUserMessage")
                            ) && let Some(h) = quote_refs::item_text_hash(item)
                            {
                                hashes.insert(h);
                            }
                        }
                    } else if let Some(turns) = hist["data"].as_array() {
                        collect_turns(turns, &mut hashes);
                    }
                    let next = hist["nextCursor"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    match next {
                        None => {
                            complete = true;
                            break;
                        }
                        Some(next_cursor) if seen_cursors.insert(next_cursor.clone()) => {
                            cursor = Some(next_cursor);
                        }
                        Some(_) => {
                            // 遇到跨页重复游标成环说明历史页不完整，保守回退 None 避免误删未遍历轮次的引用索引。
                            complete = false;
                            break;
                        }
                    }
                }
                if complete { Some(hashes) } else { None }
            }
        } else {
            None
        };
        let quote_refs_fork = self.engines.quote_refs().clone();
        let source_owned = source_id.to_owned();
        let new_owned = new_id.to_owned();
        let _ = tokio::task::spawn_blocking(move || {
            quote_refs_fork.copy_thread_filtered(&source_owned, &new_owned, keep_hashes.as_ref());
        })
        .await;
    }
}

/// 汇总并去重跨项目引用与行内 `@file` 候选，冲突声明（同路径既按文件又按目录）直接返回 400。
fn collect_cross_project_candidates(
    payload: &Value,
    parsed_quotes: &[quote_refs::QuotedReferenceInput],
    target_project_id: Option<&str>,
) -> Result<CrossProjectCandidates, ApiError> {
    // 按 (source_project_id, normalized_rel) 聚合去重并合并属性：(expected_is_dir, from_quote)
    let mut by_project: HashMap<String, Vec<String>> = HashMap::new();
    let mut attrs_by_key: HashMap<(String, String), (Option<bool>, bool)> = HashMap::new();

    let mut record_candidate = |src_pid: &str,
                                raw_rel: &str,
                                expected_is_dir: Option<bool>,
                                from_quote: bool|
     -> Result<(), ApiError> {
        let Ok(norm_rel) =
            quote_refs::validate_workspace_relative_path(raw_rel.trim_end_matches(['/', '\\']))
        else {
            return Ok(());
        };
        let key = (src_pid.to_owned(), norm_rel.clone());
        match attrs_by_key.get_mut(&key) {
            Some((existing_dir, existing_quote)) => {
                *existing_quote |= from_quote;
                match (*existing_dir, expected_is_dir) {
                    (Some(a), Some(b)) if a != b => {
                        return Err(ApiError::new(
                            400,
                            format!(
                                "跨项目引用路径「{norm_rel}」同时按文件与目录声明，请检查后重试"
                            ),
                        ));
                    }
                    (None, Some(b)) => *existing_dir = Some(b),
                    _ => {}
                }
            }
            None => {
                attrs_by_key.insert(key, (expected_is_dir, from_quote));
                by_project
                    .entry(src_pid.to_owned())
                    .or_default()
                    .push(norm_rel);
            }
        }
        Ok(())
    };

    for q in parsed_quotes {
        let Some(src_pid) = q.source_project_id.as_deref().filter(|s| !s.is_empty()) else {
            continue;
        };
        if target_project_id == Some(src_pid) {
            continue;
        }
        let Some(rel) = q.path.as_deref().filter(|s| !s.is_empty()) else {
            continue;
        };
        // workspaceFile 省略可选 fileKind 时按 None 处理（不强锁为文件），仅显式声明 folder/file 时校验类型。
        let is_dir = if q.kind == "workspaceFile" {
            match q.file_kind.as_deref() {
                Some("folder") => Some(true),
                Some("file") => Some(false),
                _ => None,
            }
        } else {
            None
        };
        record_candidate(src_pid, rel, is_dir, q.kind == "workspaceFile")?;
    }

    if let Some(mentions) = payload["composerDraft"]["fileMentions"].as_array() {
        for item in mentions {
            let Some(src_pid) = item["projectId"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            if target_project_id == Some(src_pid) {
                continue;
            }
            let Some(rel) = item["path"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let expected_is_dir = item["isDir"].as_bool();
            record_candidate(src_pid, rel, expected_is_dir, false)?;
        }
    }

    Ok(CrossProjectCandidates {
        by_project,
        attrs_by_key,
    })
}

/// 跨项目 `@file` 与工作区引用的物理路径解析结果（按 `(source_project_id, rel_path)` 索引）。
#[derive(Default)]
pub(crate) struct CrossProjectResolvedPaths {
    /// `(source_project_id, rel_path) -> (raw_physical_path, from_workspace_file_quote)`
    raw_by_key: HashMap<(String, String), (String, bool)>,
    /// `(source_project_id, rel_path) -> formatted_display_path`（WSL 实例自动投影为 `/mnt/<drive>/...` 或同发行版 `/...`）
    display_by_key: HashMap<(String, String), String>,
    /// 经当前会话上下文补全后的目标项目 ID。
    target_project_id: Option<String>,
    /// 虽与 target_project_id 不同名但根目录与当前会话 cwd 完全一致的项目 ID（按同项目处理，不重写绝对路径）。
    same_project_ids: std::collections::HashSet<String>,
}

impl CrossProjectResolvedPaths {
    pub(crate) fn is_same_project(&self, pid: &str) -> bool {
        self.target_project_id.as_deref() == Some(pid) || self.same_project_ids.contains(pid)
    }
    pub(crate) fn has_display_paths(&self) -> bool {
        !self.display_by_key.is_empty()
    }
    pub(crate) fn display_map(&self) -> &HashMap<(String, String), String> {
        &self.display_by_key
    }
}

fn extract_wsl_distro_from_instance_id(instance_id: Option<&str>) -> Option<String> {
    let raw = instance_id?.trim();
    let idx = raw.find(":wsl:")?;
    let distro = raw[idx + 5..].trim();
    (!distro.is_empty()).then(|| distro.to_owned())
}

fn format_cross_project_path_for_instance(raw_full: &str, wsl_distro: Option<&str>) -> String {
    let (normalized, wsl_unc) = elves_core::strip_extended_and_parse_wsl_unc(raw_full);
    if let Some(target_distro) = wsl_distro {
        let bytes = normalized.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'/'
        {
            let drive = (bytes[0] as char).to_ascii_lowercase();
            return format!("/mnt/{drive}{}", &normalized[2..]);
        }
        // 同 WSL 发行版的项目路径还原为原生 Linux 绝对路径 `/...`，确保 WSL CLI 直接可读。
        if let Some((src_distro, tail)) = wsl_unc
            && src_distro.eq_ignore_ascii_case(target_distro)
            && !tail.is_empty()
        {
            return format!("/{tail}");
        }
    }
    normalized
}

fn format_at_token_for_resolved_path(path: &str, is_dir: bool) -> String {
    let mut display = path.to_owned();
    if is_dir && !display.ends_with('/') {
        display.push('/');
    }
    // 除无引号停止符外，若路径末尾会被 `strip_unquoted_mention_tail` 剥离（如不配对 `)`/`]`/`}` 或尾标点），
    // 同样强制走 `@"..."` 引号输出，保证前后端扫描与历史编辑提取 100% 无损一致。
    let needs_quote = display
        .chars()
        .any(quote_refs::is_inline_mention_unquoted_stop)
        || quote_refs::strip_unquoted_mention_tail(&display)
            != display.trim_end_matches(['/', '\\']);
    if needs_quote {
        let escaped = display.replace('\\', "\\\\").replace('"', "\\\"");
        format!("@\"{escaped}\"")
    } else {
        format!("@{display}")
    }
}

/// 将正文中跨项目 `@file` 的相对路径 token 替换为经服务端受信任项目根解析的真实绝对路径，
/// 并同步平移 `inline_quotes` 的 Unicode 码点 `prompt_range`（不修改 `composerDraft` 原文）。
/// 与 `inlineQuotes.promptRange` 并轨的单源精确区间实现：
/// - 前端 `serializeComposerPromptParts` 为每个 `fileMention` 产出精确 Unicode 码点区间 `promptRange: [s, e]`；
/// - 后端将其映射为字节区间，并与 `quote_refs::scan_inline_mention_spans` 产出的有效非代码块/非行内短引用跨度做 O(1) 严格核验；
/// - 任何跨项目条目若 `promptRange` 缺失、越界、重叠、与正文不一致或落入代码块/行内代码遮蔽区，显式返回 `ApiError(400)`，
///   杜绝静默跳过改写导致跨项目相对路径回退落入当前工作区。
pub(crate) fn rewrite_cross_project_mentions_in_prompt(
    raw_prompt: &str,
    payload: &Value,
    cross: &CrossProjectResolvedPaths,
    quotes: &mut [quote_refs::QuotedReferenceInput],
) -> Result<String, ApiError> {
    let Some(mentions) = payload["composerDraft"]["fileMentions"].as_array() else {
        return Ok(raw_prompt.to_owned());
    };
    if cross.display_by_key.is_empty() {
        return Ok(raw_prompt.to_owned());
    }

    // 与 quote_refs::normalize_for_hash 统一换行口径（\r\n / \r -> \n），确保 promptRange 精确对齐。
    let normalized_prompt = raw_prompt.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed_start = normalized_prompt.trim_start();
    let leading_ws_bytes = normalized_prompt.len() - trimmed_start.len();
    let leading_ws_chars = normalized_prompt[..leading_ws_bytes].chars().count();

    let mut char_to_byte: Vec<usize> = normalized_prompt.char_indices().map(|(b, _)| b).collect();
    char_to_byte.push(normalized_prompt.len());
    let max_char_idx = char_to_byte.len() - 1;
    let inline_quote_byte_ranges: Vec<(usize, usize)> = quotes
        .iter()
        .filter(|q| q.placement.as_deref() == Some("inline"))
        .filter_map(|q| {
            let [s, e] = q.prompt_range?;
            let bs = *char_to_byte.get((s + leading_ws_chars).min(max_char_idx))?;
            let be = *char_to_byte.get((e + leading_ws_chars).min(max_char_idx))?;
            (bs < be).then_some((bs, be))
        })
        .collect();

    // 扫描正文中所有非代码块、非行内短引用范围内的合法相对路径 `@token` 跨度，按 start_byte 建 O(1) 索引。
    let valid_spans_by_start: HashMap<usize, (usize, String)> =
        quote_refs::scan_inline_mention_spans(&normalized_prompt)
            .into_iter()
            .filter_map(|span| {
                if inline_quote_byte_ranges
                    .iter()
                    .any(|&(bs, be)| span.start_byte < be && span.end_byte > bs)
                {
                    return None;
                }
                let rel = quote_refs::validate_workspace_relative_path(
                    span.raw_path.trim_end_matches(['/', '\\']),
                )
                .ok()?;
                Some((span.start_byte, (span.end_byte, rel)))
            })
            .collect();

    let invalid_range_err = || {
        ApiError::new(
            400,
            "跨项目文件提及位置无效或位于代码块内，请重新选择后重试",
        )
    };

    let mut candidate_edits: Vec<(usize, usize, String)> = Vec::new();
    for item in mentions {
        let Some(pid) = item["projectId"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if cross.is_same_project(pid) {
            continue;
        }
        let Some(raw_rel) = item["path"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let Ok(rel) =
            quote_refs::validate_workspace_relative_path(raw_rel.trim_end_matches(['/', '\\']))
        else {
            continue;
        };
        let Some(resolved) = cross.display_by_key.get(&(pid.to_owned(), rel.clone())) else {
            continue;
        };
        let Some(pair) = item["promptRange"].as_array().filter(|p| p.len() == 2) else {
            return Err(invalid_range_err());
        };
        let (Some(s), Some(e)) = (pair[0].as_u64(), pair[1].as_u64()) else {
            return Err(invalid_range_err());
        };
        let (Some(abs_s), Some(abs_e)) = (
            (s as usize).checked_add(leading_ws_chars),
            (e as usize).checked_add(leading_ws_chars),
        ) else {
            return Err(invalid_range_err());
        };
        if abs_s >= abs_e || abs_e > max_char_idx {
            return Err(invalid_range_err());
        }
        let start_byte = char_to_byte[abs_s];
        let end_byte = char_to_byte[abs_e];
        // O(1) 严格核验：仅当该精确区间确实是有效非代码块/非行内短引用跨度且相对路径完全一致时才替换，否则显式报错阻断。
        let Some((span_end, span_rel)) = valid_spans_by_start.get(&start_byte) else {
            return Err(invalid_range_err());
        };
        if *span_end != end_byte || span_rel != &rel {
            return Err(invalid_range_err());
        }
        let is_dir = item["isDir"].as_bool().unwrap_or(false);
        let new_tok = format_at_token_for_resolved_path(resolved, is_dir);
        if &normalized_prompt[start_byte..end_byte] != new_tok {
            candidate_edits.push((start_byte, end_byte, new_tok));
        }
    }

    if candidate_edits.is_empty() {
        return Ok(raw_prompt.to_owned());
    }
    candidate_edits.sort_by_key(|(s, e, _)| (*s, *e));
    let mut edits: Vec<(usize, usize, String)> = Vec::with_capacity(candidate_edits.len());
    for (s, e, tok) in candidate_edits {
        if edits.last().is_some_and(|(_, prev_e, _)| s < *prev_e) {
            return Err(invalid_range_err());
        }
        edits.push((s, e, tok));
    }

    // 预计算每个替换区间相对 `trimmed_start`（即 `pure_prompt`）的 Unicode 码点起止与差值，用于同步平移 inline quotes 的 `prompt_range`。
    let mut char_shifts: Vec<(usize, usize, isize)> = Vec::with_capacity(edits.len());
    let mut out = String::with_capacity(normalized_prompt.len() + 64);
    let mut prev_byte = 0usize;
    for (start_byte, end_byte, new_tok) in &edits {
        out.push_str(&normalized_prompt[prev_byte..*start_byte]);
        let start_char_abs = normalized_prompt[..*start_byte].chars().count();
        let start_char_rel = start_char_abs.saturating_sub(leading_ws_chars);
        let old_chars = normalized_prompt[*start_byte..*end_byte].chars().count();
        let new_chars = new_tok.chars().count();
        char_shifts.push((
            start_char_rel,
            start_char_rel + old_chars,
            new_chars as isize - old_chars as isize,
        ));
        out.push_str(new_tok);
        prev_byte = *end_byte;
    }
    out.push_str(&normalized_prompt[prev_byte..]);

    for q in quotes.iter_mut() {
        if q.placement.as_deref() != Some("inline") {
            continue;
        }
        let Some([mut s, mut e]) = q.prompt_range else {
            continue;
        };
        let mut delta = 0isize;
        for &(edit_s, edit_e, edit_delta) in &char_shifts {
            if edit_e <= s {
                delta += edit_delta;
            } else if edit_s < e {
                break;
            }
        }
        s = (s as isize + delta).max(0) as usize;
        e = (e as isize + delta).max(s as isize) as usize;
        q.prompt_range = Some([s, e]);
    }
    Ok(out)
}
