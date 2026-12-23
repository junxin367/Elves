use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use anyhow::Context;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::super::HarnessAuthorization;
use super::{CodexHarness, error, required};

mod sources;
pub(super) use sources::SourceCache;

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct SavedProject {
    name: String,
    #[serde(rename = "rootPaths")]
    roots: Vec<String>,
    #[serde(rename = "createdAt")]
    created_at: u64,
    #[serde(rename = "updatedAt")]
    updated_at: u64,
}

// 用户要求 App 添加的项目及置顶排序同样生效：只反序列化同一 Codex Home 的项目展示字段，
// 不连接 App、不读账号/队列/审批/内存快照，也不写回 App 文件；执行仍由独立 app-server 完成。
#[derive(Default, Deserialize)]
#[serde(default)]
struct SavedPreferences {
    #[serde(rename = "local-projects")]
    projects: BTreeMap<String, SavedProject>,
    #[serde(rename = "project-order")]
    order: Vec<String>,
    #[serde(rename = "pinned-project-ids")]
    pinned: Option<Vec<String>>,
    #[serde(rename = "app-server-project-id-by-legacy-project-id-by-host")]
    aliases_by_host: BTreeMap<String, BTreeMap<String, String>>,
}

#[derive(Clone, Default)]
pub(super) struct ProjectPreferences {
    saved: BTreeMap<String, SavedProject>,
    aliases: BTreeMap<String, String>,
    order: Vec<String>,
    pinned: Option<Vec<String>>,
}

impl ProjectPreferences {
    pub(super) fn load(home: &Path) -> anyhow::Result<Self> {
        let bytes = match std::fs::read(home.join(".codex-global-state.json")) {
            Ok(bytes) => bytes,
            Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self::default());
            }
            Err(failure) => return Err(failure).context("读取 Codex App 项目记录失败"),
        };
        let saved: SavedPreferences =
            serde_json::from_slice(&bytes).context("Codex App 项目记录格式无效")?;
        let aliases = saved
            .aliases_by_host
            .into_iter()
            .find(|(host, _)| {
                host.strip_prefix("local:")
                    .is_some_and(|path| same_path(path, &home.to_string_lossy()))
            })
            .map(|(_, aliases)| aliases)
            .unwrap_or_default();
        Ok(Self {
            saved: saved.projects,
            aliases,
            order: saved.order,
            pinned: saved.pinned,
        })
    }

    pub(super) fn merge(&self, native: Vec<Value>) -> Vec<Value> {
        let mut seen = BTreeSet::new();
        let mut projects: Vec<_> = native
            .into_iter()
            .filter_map(|mut project| {
                let id = project["id"].as_str()?.to_owned();
                if id.is_empty() || !seen.insert(id.clone()) {
                    return None;
                }
                let roots: Vec<_> = project["roots"]
                    .as_array()?
                    .iter()
                    .filter_map(|root| root["path"].as_str().map(str::to_owned))
                    .filter(|root| !root.is_empty())
                    .collect();
                project["serverProjectId"] = json!(id);
                initialize_project(&mut project, roots);
                Some(project)
            })
            .collect();
        for (desktop_id, saved) in &self.saved {
            let roots: Vec<_> = saved
                .roots
                .iter()
                .filter(|root| !root.is_empty())
                .cloned()
                .collect();
            if desktop_id.is_empty() || roots.is_empty() {
                continue;
            }
            let explicit = projects.iter().position(|project| {
                project["id"] == *desktop_id
                    || self
                        .aliases
                        .get(desktop_id)
                        .is_some_and(|id| project["id"] == *id)
            });
            // 迁移映射尚未落盘时，只在完整根目录集合唯一相同时去重；同名或仅共享一个根不能合并。
            let matching: Vec<_> = projects
                .iter()
                .enumerate()
                .filter(|(_, project)| {
                    project["serverProjectId"].is_string() && same_roots(&roots, &project["roots"])
                })
                .map(|(index, _)| index)
                .collect();
            let saved_matches = self
                .saved
                .values()
                .filter(|candidate| same_roots(&roots, &json!(candidate.roots)))
                .count();
            let index = explicit
                .or_else(|| (matching.len() == 1 && saved_matches == 1).then(|| matching[0]));
            if let Some(index) = index {
                let project = &mut projects[index];
                project["desktopProjectId"] = json!(desktop_id);
                if !saved.name.is_empty() {
                    project["name"] = json!(saved.name);
                }
            } else {
                // App 中已保存但尚未迁入引擎的项目也必须出现；不能用历史会话 cwd 合成项目。
                let mut project = json!({"id":desktop_id,"desktopProjectId":desktop_id,
                    "serverProjectId":null,"name":saved.name,"createdAt":saved.created_at,
                    "updatedAt":saved.updated_at});
                initialize_project(&mut project, roots);
                projects.push(project);
            }
        }
        projects
    }

    pub(super) fn revision(&self) -> Option<String> {
        self.pinned.as_ref().map(|pinned| {
            format!(
                "{:x}",
                Sha256::digest(serde_json::to_vec(&json!([pinned, self.order])).unwrap())
            )
        })
    }

    pub(super) fn pin_revision(&self, project: &Value) -> Option<String> {
        self.revision().filter(|_| self.follows_desktop(project))
    }

    fn follows_desktop(&self, project: &Value) -> bool {
        let ids = project_ids(project);
        project["desktopProjectId"].is_string()
            || self
                .order
                .iter()
                .chain(self.pinned.iter().flatten())
                .any(|id| ids.contains(&id.as_str()))
    }

    pub(super) fn apply_order(
        &self,
        projects: &mut [Value],
        pins: &BTreeSet<String>,
        overrides: &BTreeMap<String, bool>,
        revisions: &BTreeMap<String, String>,
    ) {
        let revision = self.revision();
        for project in projects.iter_mut() {
            let ids = project_ids(project);
            let desktop_pin = self
                .pinned
                .as_ref()
                .filter(|_| self.follows_desktop(project))
                .map(|pinned| pinned.iter().any(|id| ids.contains(&id.as_str())));
            let local = ids
                .iter()
                .find_map(|id| overrides.get(*id).map(|value| (*id, *value)));
            // App 后续置顶、取消或重排必须生效；远程显式覆盖只对操作时的 App 排序快照有效，
            // 没有快照的旧远程记录不能永久遮住 App 的置顶。远程独有项目继续沿用原偏好。
            let pinned = match (desktop_pin, local) {
                (Some(base), Some((id, value))) => {
                    if revisions.get(id) == revision.as_ref() {
                        value
                    } else {
                        base
                    }
                }
                (Some(base), None) => base,
                (None, Some((_, value))) => value,
                (None, None) => ids.iter().any(|id| pins.contains(*id)),
            };
            project["pinned"] = json!(pinned);
        }
        projects.sort_by_key(|project| {
            let pinned = project["pinned"] == true;
            let order = if pinned {
                self.pinned.as_deref().unwrap_or_default()
            } else {
                &self.order
            };
            let ids = project_ids(project);
            (
                !pinned,
                order
                    .iter()
                    .position(|id| ids.contains(&id.as_str()))
                    .unwrap_or(usize::MAX),
            )
        });
    }
}

fn initialize_project(project: &mut Value, roots: Vec<String>) {
    project["cwd"] = roots.first().map(|root| json!(root)).unwrap_or(Value::Null);
    project["roots"] = json!(roots);
    project["threads"] = json!([]);
    project["backend"] = json!("codex");
    project["instanceId"] = json!("codex:local");
}

const PROJECT_ID_KEYS: [&str; 3] = ["id", "serverProjectId", "desktopProjectId"];

fn project_ids(project: &Value) -> Vec<&str> {
    PROJECT_ID_KEYS
        .into_iter()
        .filter_map(|key| project[key].as_str())
        .collect()
}

/// 检查项目记录的 `id`、`serverProjectId` 或 `desktopProjectId` 是否命中指定项目 ID。
pub(super) fn matches_project_id(project: &Value, id: &str) -> bool {
    PROJECT_ID_KEYS
        .iter()
        .any(|key| project[*key].as_str() == Some(id))
}

fn same_roots(roots: &[String], other: &Value) -> bool {
    let roots: BTreeSet<_> = roots
        .iter()
        .map(|root| elves_core::normalize_path_key(root))
        .collect();
    !roots.is_empty() && roots == project_root_keys(other)
}

fn project_root_keys(roots: &Value) -> BTreeSet<String> {
    roots
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(elves_core::normalize_path_key)
        .collect()
}

/// 规范化并收集单个绝对项目根路径：裁剪首尾空白，忽略空串、含 NUL 字节或相对路径，
/// 按统一斜杠与 ASCII 小写键去重，首次命中时保留原始 `PathBuf`。
pub(super) fn push_unique_absolute_root(
    roots: &mut Vec<std::path::PathBuf>,
    seen: &mut std::collections::HashSet<String>,
    raw: &str,
) {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return;
    }
    let path = std::path::PathBuf::from(trimmed);
    if !path.is_absolute() {
        return;
    }
    let key = trimmed.replace('\\', "/").to_ascii_lowercase();
    if seen.insert(key) {
        roots.push(path);
    }
}

fn project_roots_key(project: &Value) -> String {
    let keys: Vec<_> = project_root_keys(&project["roots"]).into_iter().collect();
    if keys.is_empty() {
        String::new()
    } else {
        local_project_id(&keys)
    }
}

fn local_project_id(roots: &[String]) -> String {
    // 单目录沿用“添加文件夹”的 ID；多根项目按完整集合计算，不能只用首目录或名称去重。
    let mut keys = roots
        .iter()
        .map(|root| {
            if cfg!(windows) {
                root.to_lowercase()
            } else {
                root.clone()
            }
        })
        .collect::<Vec<_>>();
    keys.sort();
    format!(
        "elves-project-{:x}",
        Sha256::digest(keys.join("\0").as_bytes())
    )
}

impl CodexHarness {
    pub(crate) async fn add_local_folder(&self, path: &str) -> anyhow::Result<Value> {
        let selected = std::path::PathBuf::from(path);
        anyhow::ensure!(selected.is_absolute(), "请选择完整的文件夹路径");
        let cwd = tokio::task::spawn_blocking(move || -> anyhow::Result<String> {
            let canonical = std::fs::canonicalize(selected).context("无法读取所选文件夹")?;
            anyhow::ensure!(canonical.is_dir(), "请选择文件夹");
            let text = canonical.to_string_lossy().into_owned();
            Ok(if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{unc}")
            } else {
                text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
            })
        })
        .await??;
        let id = local_project_id(std::slice::from_ref(&cwd));
        let name = std::path::Path::new(&cwd)
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or(&cwd)
            .to_owned();
        let project = json!({"id":id,"harnessProjectId":id,"serverProjectId":null,
            "name":name,"cwd":cwd,"roots":[cwd],"threads":[],"backend":null,
            "instanceId":null,"createdAt":elves_core::now_ms(),"updatedAt":elves_core::now_ms()});
        let roots_key = project_roots_key(&project);
        let mut store = self.store.lock().await;
        // 只有用户通过本机“添加文件夹”明确选中同一目录才恢复，普通发现和侧栏刷新不得复活项目。
        if let Some(saved) = store.data.local_projects.get(&id)
            && !store.data.removed_projects.contains_key(&id)
            && !store
                .data
                .removed_projects
                .values()
                .any(|key| key == &roots_key)
        {
            return Ok(saved.clone());
        }
        store.commit(|data| {
            data.removed_projects
                .retain(|removed, key| removed != &id && key != &roots_key);
            Ok(data.local_projects.entry(id).or_insert(project).clone())
        })
    }

    pub(crate) async fn remove_project(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let id = required(payload, "projectId")?;
        if payload.as_object().is_none_or(|object| object.len() != 1) {
            return Err(error(400, "移除项目只接受项目 ID"));
        }
        // 已登记、Claude、AGY 及 App 独有项目直接核对本机元数据，不要求 Codex 正在运行。
        let project = match self.saved_workspace_context(id).await {
            Some(project) => project,
            None if id.starts_with("elves-project-") => return Err(error(404, "项目不存在")),
            None => self.workspace_context(payload).await?,
        };
        let roots_key = project_roots_key(&project);
        let mut store = self.store.lock().await;
        authorization.prepare_dispatch().await?.commit(|| {
            store.commit_if_changed(|data| {
                let changed = data.removed_projects.get(id) != Some(&roots_key);
                data.removed_projects.insert(id.to_owned(), roots_key);
                Ok(((), changed))
            })
        })?;
        Ok(json!({"ok":true,"projectId":id}))
    }

    pub(crate) fn apply_project_visibility(&self, sidebar: &mut Value) {
        let store = self.store_read();
        let removed = &store.0.removed_projects;
        if removed.is_empty() {
            return;
        }
        let Some(projects) = sidebar["projects"].as_array_mut() else {
            return;
        };
        // 先完成三个后端的会话归属，再裁剪项目列表。来源切换时只匹配完整且唯一的根集合；
        // 同一目录有多个原生 ID 时只认明确身份，不按名称或首目录匹配。
        let mut by_roots: BTreeMap<_, Vec<_>> = removed
            .values()
            .filter(|key| !key.is_empty())
            .map(|key| (key.as_str(), Vec::new()))
            .collect();
        let mut hidden: BTreeSet<_> = removed.keys().cloned().collect();
        for project in projects.iter() {
            let Some(id) = project["id"].as_str() else {
                continue;
            };
            for key in project_ids(project)
                .into_iter()
                .filter_map(|alias| removed.get(alias))
            {
                hidden.insert(id.to_owned());
                // 原项目仍存在但已更换目录时，不再按其旧路径隐藏另一个项目。
                by_roots.remove(key.as_str());
            }
        }
        if !by_roots.is_empty() {
            for project in projects.iter() {
                if let Some(id) = project["id"].as_str()
                    && let Some(ids) = by_roots.get_mut(project_roots_key(project).as_str())
                {
                    ids.push(id.to_owned());
                }
            }
        }
        for ids in by_roots.into_values() {
            if let [id] = ids.as_slice() {
                hidden.insert(id.clone());
            }
        }
        // 项目成员包括原生别名和已由引擎明确归属的旧会话。不能用 cwd 猜测无项目会话。
        let mut hidden_threads = BTreeSet::new();
        projects.retain(|project| {
            if project["id"].as_str().is_none_or(|id| !hidden.contains(id)) {
                return true;
            }
            hidden.extend(project_ids(project).into_iter().map(str::to_owned));
            hidden_threads.extend(
                project["threads"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|thread| thread["id"].as_str().map(str::to_owned)),
            );
            false
        });
        for field in ["recent", "pinnedThreads", "threads"] {
            if let Some(rows) = sidebar.get_mut(field).and_then(Value::as_array_mut) {
                rows.retain(|thread| {
                    let id = thread["id"].as_str().unwrap_or_default();
                    if thread["projectId"]
                        .as_str()
                        .is_some_and(|p| hidden.contains(p))
                    {
                        hidden_threads.insert(id.to_owned());
                        return false;
                    }
                    !hidden_threads.contains(id)
                });
            }
        }
        if let Some(sides) = sidebar
            .get_mut("unreadSideThreads")
            .and_then(Value::as_array_mut)
        {
            sides.retain(|s| {
                s["parentThreadId"]
                    .as_str()
                    .is_none_or(|id| !hidden_threads.contains(id))
            });
        }
        for field in ["recentPriorityIds", "recentPriorityClearableIds"] {
            if let Some(ids) = sidebar.get_mut(field).and_then(Value::as_array_mut) {
                ids.retain(|id| id.as_str().is_none_or(|id| !hidden_threads.contains(id)));
            }
        }
        sidebar["removedProjectIds"] = json!(hidden);
    }

    pub(crate) async fn local_project_context(&self, id: &str) -> Option<Value> {
        let saved = self.store_read().0.local_projects.get(id).cloned();
        let project = match saved {
            Some(project) => project,
            None if id.starts_with("elves-project-") => {
                self.discover_local_projects().await.remove(id)?
            }
            None => return None,
        };
        Some(
            json!({"ok":true,"hostId":"local","projectId":id,"harnessProjectId":id,
            "serverProjectId":null,"cwd":project["cwd"],"roots":project["roots"],"name":project["name"]}),
        )
    }

    pub(crate) async fn saved_workspace_context(&self, id: &str) -> Option<Value> {
        if let Some(context) = self.local_project_context(id).await {
            return Some(context);
        }
        // 跨来源去重后仍使用原 Codex App ID；未启动 Codex 时只按已保存的精确 ID 读取，不接收客户端路径。
        let preferences = self.project_preferences().await.ok()?;
        let project = preferences.saved.get(id)?;
        let cwd = project.roots.iter().find(|root| !root.is_empty())?;
        Some(
            json!({"ok": true, "hostId":"local", "projectId":id, "desktopProjectId":id,
            "serverProjectId":null, "cwd":cwd, "roots":project.roots, "name":project.name}),
        )
    }

    pub(crate) async fn merge_sidebar_projects(
        &self,
        projects: Vec<Value>,
        lightweight: bool,
    ) -> Vec<Value> {
        let mut projects = self.merge_local_projects(projects).await;
        if lightweight {
            return projects;
        }
        let mut imported = self.discover_local_projects().await;
        if imported.is_empty() {
            return projects;
        }
        // 已有 Codex、App 或手动项目保留其 ID、置顶和会话；只补充匹配的来源供实例筛选。
        let by_roots = imported
            .iter()
            .map(|(id, item)| (project_root_keys(&item["roots"]), id.clone()))
            .collect::<BTreeMap<_, _>>();
        for existing in &mut projects {
            if let Some(id) = by_roots.get(&project_root_keys(&existing["roots"]))
                && let Some(item) = imported.remove(id)
            {
                let mut merged_ids: Vec<String> = existing["projectInstanceIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                for candidate in item["projectInstanceIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    if !merged_ids
                        .iter()
                        .any(|existing_id| existing_id == candidate)
                    {
                        merged_ids.push(candidate.to_owned());
                    }
                }
                existing["projectInstanceIds"] = json!(merged_ids);
            }
        }
        let store = self.store_read();
        for (id, mut item) in imported {
            item["pinned"] = json!(store.0.project_pins.contains(&id));
            projects.push(item);
        }
        projects.sort_by_key(|project| project["pinned"] != true);
        projects
    }

    /// 返回当前已登记的全部本地项目工作目录根路径，供跨项目文件气泡在严格边界内只读校验。
    pub(crate) async fn registered_local_project_roots(&self) -> Vec<std::path::PathBuf> {
        self.registered_local_project_roots_with_sessions(std::iter::empty())
            .await
    }

    pub(crate) async fn registered_local_project_roots_with_sessions(
        &self,
        extra_session_roots: impl IntoIterator<Item = std::path::PathBuf>,
    ) -> Vec<std::path::PathBuf> {
        let mut roots = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let (removed_ids, removed_root_keys): (
            std::collections::HashSet<String>,
            std::collections::HashSet<String>,
        ) = {
            let store = self.store_read();
            let ids = store.0.removed_projects.keys().cloned().collect();
            let keys = store
                .0
                .removed_projects
                .values()
                .filter(|key| !key.is_empty())
                .cloned()
                .collect();
            for (id, project) in &store.0.local_projects {
                let rkey = project_roots_key(project);
                if store.0.removed_projects.contains_key(id)
                    || (!rkey.is_empty() && store.0.removed_projects.values().any(|k| k == &rkey))
                {
                    continue;
                }
                if let Some(cwd) = project["cwd"].as_str() {
                    push_unique_absolute_root(&mut roots, &mut seen, cwd);
                }
                if let Some(list) = project["roots"].as_array() {
                    for entry in list.iter().filter_map(Value::as_str) {
                        push_unique_absolute_root(&mut roots, &mut seen, entry);
                    }
                }
            }
            (ids, keys)
        };
        let is_single_root_removed = |raw: &str| -> bool {
            if removed_ids.is_empty() && removed_root_keys.is_empty() {
                return false;
            }
            let norm = elves_core::normalize_path_key(raw);
            if norm.is_empty() {
                return false;
            }
            let key = local_project_id(&[norm]);
            removed_ids.contains(&key) || removed_root_keys.contains(&key)
        };
        for (id, project) in self.discover_local_projects().await {
            let rkey = project_roots_key(&project);
            if removed_ids.contains(&id) || (!rkey.is_empty() && removed_root_keys.contains(&rkey))
            {
                continue;
            }
            if let Some(cwd) = project["cwd"].as_str()
                && !is_single_root_removed(cwd)
            {
                push_unique_absolute_root(&mut roots, &mut seen, cwd);
            }
            if let Some(list) = project["roots"].as_array() {
                for entry in list.iter().filter_map(Value::as_str) {
                    if !is_single_root_removed(entry) {
                        push_unique_absolute_root(&mut roots, &mut seen, entry);
                    }
                }
            }
        }
        if let Ok(prefs) = self.project_preferences().await {
            for (id, project) in &prefs.saved {
                if removed_ids.contains(id) {
                    continue;
                }
                for entry in &project.roots {
                    if !is_single_root_removed(entry) {
                        push_unique_absolute_root(&mut roots, &mut seen, entry);
                    }
                }
            }
        }
        // 顺带纳入内存 projection 中已缓存的原生 project/list 根目录与三端未删除/未关闭活跃会话目录（零 RPC、绝不触发外部进程冷启动）。
        {
            let projection = self.projection.read().await;
            for root in &projection.native_project_roots {
                if let Some(raw) = root.to_str()
                    && !is_single_root_removed(raw)
                {
                    push_unique_absolute_root(&mut roots, &mut seen, raw);
                }
            }
            for (id, thread) in &projection.threads {
                if projection.is_deleted(id) || projection.is_hidden(id) {
                    continue;
                }
                if let Some(cwd) = thread["cwd"].as_str()
                    && !is_single_root_removed(cwd)
                {
                    push_unique_absolute_root(&mut roots, &mut seen, cwd);
                }
            }
            for (id, side) in &projection.sides.threads {
                if side.closed || side.expired || projection.is_deleted(id) {
                    continue;
                }
                if let Some(cwd) = side.metadata["cwd"].as_str()
                    && !is_single_root_removed(cwd)
                {
                    push_unique_absolute_root(&mut roots, &mut seen, cwd);
                }
            }
        }
        for path in extra_session_roots {
            if let Some(raw) = path.to_str()
                && !is_single_root_removed(raw)
            {
                push_unique_absolute_root(&mut roots, &mut seen, raw);
            }
        }
        roots
    }

    pub(crate) async fn merge_local_projects(&self, mut projects: Vec<Value>) -> Vec<Value> {
        let store = self.store_read();
        for (id, local) in &store.0.local_projects {
            let roots: Vec<_> = local["roots"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            let exact = projects.iter().position(|project| project["id"] == *id);
            let matches: Vec<_> = projects
                .iter()
                .enumerate()
                .filter(|(_, project)| {
                    project["id"] == *id || same_roots(&roots, &project["roots"])
                })
                .map(|(index, _)| index)
                .collect();
            if let Some(index) = exact.or_else(|| (matches.len() == 1).then(|| matches[0])) {
                let project = &mut projects[index];
                project["id"] = json!(id);
                project["harnessProjectId"] = json!(id);
                if let Some(prev_inst) = project["instanceId"].as_str().filter(|s| !s.is_empty()) {
                    let prev_owned = prev_inst.to_owned();
                    let mut list: Vec<String> = project["projectInstanceIds"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect();
                    if !list.iter().any(|item| item == &prev_owned) {
                        list.push(prev_owned);
                    }
                    project["projectInstanceIds"] = json!(list);
                }
                project["backend"] = Value::Null;
                project["instanceId"] = Value::Null;
            } else {
                let mut entry = local.clone();
                entry["backend"] = Value::Null;
                entry["instanceId"] = Value::Null;
                projects.push(entry);
            }
        }
        for project in &mut projects {
            if let Some(id) = project["harnessProjectId"].as_str() {
                project["pinned"] = json!(store.0.project_pins.contains(id));
            }
        }
        projects.sort_by_key(|project| project["pinned"] != true);
        projects
    }

    pub(super) async fn project_preferences(&self) -> anyhow::Result<ProjectPreferences> {
        let home = self.project_homes().codex;
        let meta_home = home.clone();
        // 按 `.codex-global-state.json` 的 (mtime, len) 缓存解析结果，文件未改动时直接复用内存快照，避免每次 sidebar 读盘解析。
        let stamp = tokio::task::spawn_blocking(move || {
            let meta = std::fs::metadata(meta_home.join(".codex-global-state.json")).ok()?;
            Some((meta.modified().ok()?, meta.len()))
        })
        .await
        .ok()
        .flatten();
        if let Some((cached_home, cached_stamp, cached_prefs)) =
            self.project_preferences.lock().await.as_ref()
            && *cached_home == home
            && *cached_stamp == stamp
        {
            return Ok(cached_prefs.clone());
        }
        let read_home = home.clone();
        let preferences =
            tokio::task::spawn_blocking(move || ProjectPreferences::load(&read_home)).await??;
        *self.project_preferences.lock().await = Some((home, stamp, preferences.clone()));
        Ok(preferences)
    }

    pub(super) async fn sidebar_project_preferences(&self) -> (ProjectPreferences, Option<String>) {
        match self.project_preferences().await {
            Ok(preferences) => (preferences, None),
            Err(failure) => (
                self.project_preferences
                    .lock()
                    .await
                    .as_ref()
                    .filter(|(home, _, _)| *home == self.project_homes().codex)
                    .map(|(_, _, preferences)| preferences.clone())
                    .unwrap_or_default(),
                Some(format!(
                    "Codex App 项目和置顶排序同步失败，暂保留已有项目记录：{failure:#}"
                )),
            ),
        }
    }

    pub(super) async fn creation_project(
        &self,
        id: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<(String, String)> {
        self.runtime.invalidate_read("project/list").await;
        self.projection.write().await.native_project_roots.clear();
        let context = self.workspace_context(&json!({"projectId":id})).await?;
        let cwd = required(&context, "cwd")?.to_owned();
        if let Some(server_id) = context["serverProjectId"].as_str() {
            return Ok((cwd, server_id.to_owned()));
        }
        if context["harnessProjectId"].is_string() {
            // 添加文件夹只登记 Harness 项目；用户真正发送时才核对/登记原生项目，不能提前启动会话。
            let roots: Vec<_> = context["roots"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            let native = self.list_all("project/list", json!({"limit":100})).await?;
            let matches: Vec<_> = native
                .iter()
                .filter(|project| {
                    let roots_value = json!(
                        project["roots"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|root| root["path"].as_str())
                            .collect::<Vec<_>>()
                    );
                    same_roots(&roots, &roots_value)
                })
                .collect();
            anyhow::ensure!(
                matches.len() <= 1,
                "原生引擎存在多个相同目录的项目，请先整理项目后重试"
            );
            if let Some(project) = matches.first() {
                return Ok((cwd, required(project, "id")?.to_owned()));
            }
        }
        // 只有用户明确发送新会话才把 App 独有项目登记到独立引擎；列表和文件读取绝不写入。
        // project/import 的稳定幂等键避免并发新建生成重复项目，不借用 App 的连接或执行上下文。
        let roots: Vec<_> = context["roots"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|path| json!({"path":path}))
            .collect();
        let prefix = if context["harnessProjectId"].is_string() {
            "elves:harness-project"
        } else {
            "elves:app-project"
        };
        let imported = self.runtime.request("project/import", json!({
            "idempotencyKey":format!("{prefix}:{}",context["projectId"].as_str().unwrap_or(id)),
            "name":context["name"],"roots":roots
        }), Some(authorization)).await?;
        let server_id = imported["project"]["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| error(503, "原生项目登记未返回有效项目 ID"))?
            .to_owned();
        let expected_roots: Vec<_> = context["roots"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let actual_roots: Vec<_> = imported["project"]["roots"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|root| root["path"].as_str())
            .collect();
        if !same_roots(&expected_roots, &json!(actual_roots)) {
            return Err(error(
                409,
                "原生项目目录与当前 App 项目不一致，未创建会话，请刷新项目后重试",
            ));
        }
        self.runtime.invalidate_read("project/list").await;
        self.projection.write().await.native_project_roots.clear();
        Ok((cwd, server_id))
    }
}

pub(super) fn assigned_index(thread: &Value, projects: &[Value]) -> Option<usize> {
    // 项目显示可继承 App 记录，但会话明确的原生归属（包括 null）仍优先，不能擅自移动会话。
    if let Some(project) = thread.get("projectId") {
        return project.as_str().and_then(|id| {
            projects
                .iter()
                .position(|project| project_ids(project).contains(&id))
        });
    }
    // 兼容未提供 projectId 的旧引擎：仅唯一命中已有项目根目录时关联，不创建合成项目。
    let cwd = thread["cwd"].as_str()?;
    let mut matches = projects.iter().enumerate().filter(|(_, project)| {
        project["roots"].as_array().is_some_and(|roots| {
            roots
                .iter()
                .any(|root| root.as_str().is_some_and(|path| same_path(path, cwd)))
        })
    });
    let (index, _) = matches.next()?;
    matches.next().is_none().then_some(index)
}

fn same_path(left: &str, right: &str) -> bool {
    let left = left.trim_end_matches(['/', '\\']).replace('\\', "/");
    let right = right.trim_end_matches(['/', '\\']).replace('\\', "/");
    if cfg!(windows) {
        left.eq_ignore_ascii_case(&right)
    } else {
        left == right
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_catalog_unions_cli_and_app_projects_without_writing_to_their_sources() {
        let directory =
            tempfile::tempdir_in(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp")).unwrap();
        let home =
            elves_core::strip_verbatim_prefix(&directory.path().canonicalize().unwrap(), false);
        let service = CodexHarness::new(&home).unwrap();
        let one = home.join("group-one").join("demo");
        let two = home.join("group-two").join("demo");
        let three = home.join("app-only");
        let four = home.join("agy-only");
        for root in [&one, &two, &three, &four] {
            std::fs::create_dir_all(root).unwrap();
        }
        let claude = home.join(".claude.json");
        let config = json!({"projects":{
            one.to_string_lossy().replace('\\', "/"):{"hasTrustDialogAccepted":true},
            format!("{}/",one.display()):{"hasTrustDialogAccepted":true},
            two.to_string_lossy():{"hasTrustDialogAccepted":true},
            home.to_string_lossy():{"hasTrustDialogAccepted":true},
            "wsl:dev:~":{"hasTrustDialogAccepted":true}
        }});
        std::fs::write(&claude, config.to_string()).unwrap();
        let desktop = home
            .join("AppData/Local/Claude-3p/claude-code-sessions")
            .join("11111111-1111-4111-8111-111111111111")
            .join("22222222-2222-4222-8222-222222222222");
        std::fs::create_dir_all(&desktop).unwrap();
        let record = desktop.join("local_33333333-3333-4333-8333-333333333333.json");
        std::fs::write(
            &record,
            json!({"originCwd":three,"cwd":home,"isArchived":false}).to_string(),
        )
        .unwrap();
        let agy = home.join(".gemini/config/projects");
        std::fs::create_dir_all(&agy).unwrap();
        let resource = |root: &Path| {
            let uri = reqwest::Url::from_file_path(root).unwrap();
            let path = uri.path().replace(':', "%3A");
            json!({"gitFolder":{"folderUri":format!("file://{path}")}})
        };
        for (name, resources) in [
            ("shared", vec![resource(&one)]),
            ("multi", vec![resource(&one), resource(&two)]),
            ("other", vec![resource(&four)]),
        ] {
            std::fs::write(
                agy.join(format!("{name}.json")),
                json!({"name":name,"projectResources":{"resources":resources}}).to_string(),
            )
            .unwrap();
        }
        std::fs::write(agy.join("unreadable.json"), "{").unwrap();
        std::fs::write(
            home.join(".codex-global-state.json"),
            json!({"local-projects":{"saved":{"name":"Codex name","rootPaths":[one]}}}).to_string(),
        )
        .unwrap();
        let context = service.saved_workspace_context("saved").await.unwrap();
        assert_eq!(context["cwd"], json!(one));
        assert!(
            service
                .saved_workspace_context("not-a-project")
                .await
                .is_none()
        );
        let base = json!({"id":"codex-owned","desktopProjectId":"saved","name":"Codex name","roots":[one],"threads":[],"pinned":true});
        let projects = service.merge_sidebar_projects(vec![base], false).await;
        assert_eq!(projects.len(), 5, "{projects:?}");
        assert_eq!(projects[0]["id"], "codex-owned");
        assert_eq!(projects[0]["name"], "Codex name");
        assert_eq!(projects[0]["pinned"], true);
        assert_eq!(
            projects[0]["projectInstanceIds"].as_array().unwrap().len(),
            2
        );
        assert_eq!(
            projects
                .iter()
                .filter(|p| p["roots"].as_array().unwrap().len() == 2)
                .count(),
            1
        );
        for root in [&two, &three, &four] {
            let project = projects
                .iter()
                .find(|p| same_roots(&[root.to_string_lossy().into_owned()], &p["roots"]))
                .unwrap();
            let id = project["id"].as_str().unwrap();
            let context = service.local_project_context(id).await.unwrap();
            assert_eq!(context["projectId"], id);
            assert!(same_roots(
                &[root.to_string_lossy().into_owned()],
                &context["roots"]
            ));
        }
        assert!(
            service
                .merge_sidebar_projects(vec![], true)
                .await
                .is_empty()
        );
        assert_eq!(
            std::fs::read_to_string(&claude).unwrap(),
            config.to_string()
        );
        // 自动发现的 Claude、AGY 和 App 项目只从展示中移除；换来源、同名目录和多根项目分别验证。
        let (_auth_dir, auth) = crate::tests::service_dispatch_fixture().await;
        for root in [&two, &three, &four] {
            let project = projects.iter().find(|p| p["cwd"] == json!(root)).unwrap();
            service
                .remove_project(&json!({"projectId":project["id"]}), &auth)
                .await
                .unwrap();
        }
        let mut visible = json!({"projects":service.merge_sidebar_projects(vec![],false).await});
        service.apply_project_visibility(&mut visible);
        let remaining = visible["projects"].as_array().unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().any(|p| p["cwd"] == json!(one)));
        assert!(
            remaining
                .iter()
                .any(|p| p["roots"].as_array().unwrap().len() == 2)
        );
        let mut switched = json!({"projects":[{"id":"new-native","roots":[two]}]});
        service.apply_project_visibility(&mut switched);
        assert_eq!(switched["projects"], json!([]));
        let related = json!([
            {"id":"codex-1","projectId":"new-native"},
            {"id":"claude-1","projectId":"saved-app"},
            {"id":"antigravity-1","projectId":"new-native"}
        ]);
        let mut mixed = json!({
            "projects":[{"id":"new-native","desktopProjectId":"saved-app","roots":[two],"threads":related}],
            "recent":related,"pinnedThreads":related,
            "recentPriorityIds":["codex-1","antigravity-1","another"],
            "recentPriorityClearableIds":["claude-1","another"],
            "unreadSideThreads":[{"id":"side","parentThreadId":"codex-1"}]
        });
        service.apply_project_visibility(&mut mixed);
        for key in ["projects", "recent", "pinnedThreads", "unreadSideThreads"] {
            assert_eq!(mixed[key], json!([]), "{key}");
        }
        for key in ["recentPriorityIds", "recentPriorityClearableIds"] {
            assert_eq!(mixed[key], json!(["another"]), "{key}");
        }
        let mut ambiguous =
            json!({"projects":[{"id":"native-1","roots":[two]},{"id":"native-2","roots":[two]}]});
        service.apply_project_visibility(&mut ambiguous);
        assert_eq!(ambiguous["projects"].as_array().unwrap().len(), 2);
        assert_eq!(
            std::fs::read_to_string(&claude).unwrap(),
            config.to_string()
        );
        let manual = service
            .add_local_folder(two.to_str().unwrap())
            .await
            .unwrap();
        let merged = service.merge_sidebar_projects(vec![], false).await;
        let mut restored = json!({"projects":merged});
        service.apply_project_visibility(&mut restored);
        assert_eq!(
            restored["projects"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|p| p["id"] == manual["id"])
                .count(),
            1
        );
        assert_eq!(merged.iter().filter(|p| p["id"] == manual["id"]).count(), 1);
        let app_id = merged.iter().find(|p| p["name"] == "app-only").unwrap()["id"]
            .as_str()
            .unwrap();
        std::fs::write(
            record,
            json!({"originCwd":three,"isArchived":true}).to_string(),
        )
        .unwrap();
        assert!(service.local_project_context(app_id).await.is_none());
        let agy_id = merged.iter().find(|p| p["name"] == "other").unwrap()["id"]
            .as_str()
            .unwrap();
        std::fs::write(agy.join("other.json"), "{").unwrap();
        assert!(service.local_project_context(agy_id).await.is_none());
        std::fs::remove_file(claude).unwrap();
        assert!(
            service
                .local_project_context(manual["id"].as_str().unwrap())
                .await
                .is_some()
        );
    }

    #[tokio::test]
    async fn menu_folder_projects_persist_deduplicate_and_pin_without_native_engine() {
        let (directory, authorization) = crate::tests::service_dispatch_fixture().await;
        let folder = directory.path().join("菜单项目");
        std::fs::create_dir(&folder).unwrap();
        let harness = &authorization.controller.engines.codex();
        let project = harness
            .add_local_folder(folder.to_str().unwrap())
            .await
            .unwrap();
        let repeated = harness
            .add_local_folder(folder.join(".").to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(project["id"], repeated["id"]);
        let id = project["id"].as_str().unwrap();
        let context = harness.local_project_context(id).await.unwrap();
        assert_eq!(context["hostId"], "local");
        assert_eq!(context["cwd"], project["cwd"]);
        harness
            .call(
                "pinProject",
                json!({"projectId":id,"pinned":true}),
                Some(&authorization),
            )
            .await
            .unwrap();
        let projects = harness.merge_local_projects(vec![]).await;
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0]["pinned"], true);
        assert!(harness.loaded.lock().await.is_empty());
        assert!(harness.store.lock().await.data.queues.is_empty());
        let restored = CodexHarness::new(directory.path()).unwrap();
        assert_eq!(
            restored.local_project_context(id).await.unwrap()["cwd"],
            project["cwd"]
        );
        assert_eq!(restored.merge_local_projects(vec![]).await.len(), 1);
    }

    #[tokio::test]
    async fn remove_project_keeps_files_and_registration_until_explicit_readd() {
        let (directory, auth) = crate::tests::service_dispatch_fixture().await;
        let harness = auth.controller.engines.codex();
        let first = directory.path().join("one/demo");
        let second = directory.path().join("two/demo");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        let file = first.join("keep.txt");
        std::fs::write(&file, "项目文件").unwrap();
        let a = harness
            .add_local_folder(first.to_str().unwrap())
            .await
            .unwrap();
        let b = harness
            .add_local_folder(second.to_str().unwrap())
            .await
            .unwrap();
        let query = json!({"enabledInstanceIds":[]});
        let list = || {
            auth.controller
                .call_authorized("sidebar", query.clone(), &auth)
        };
        let id = a["id"].as_str().unwrap();
        assert!(
            list().await.unwrap()["projects"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["id"] == id)
        );
        for payload in [
            json!({}),
            json!({"projectId":"elves-project-missing"}),
            json!({"projectId":id,"path":second}),
        ] {
            assert!(
                auth.controller
                    .call_authorized("removeProject", payload, &auth)
                    .await
                    .is_err()
            );
        }
        for _ in 0..2 {
            let result = auth
                .controller
                .call_authorized("removeProject", json!({"projectId":id}), &auth)
                .await
                .unwrap();
            assert_eq!(result["projectId"], id);
            let current = list().await.unwrap();
            let rows = current["projects"].as_array().unwrap();
            assert!(!rows.iter().any(|p| p["id"] == id));
            assert!(rows.iter().any(|p| p["id"] == b["id"]));
        }
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "项目文件");
        assert!(harness.loaded.lock().await.is_empty());
        let restored = CodexHarness::new(directory.path()).unwrap();
        let mut sidebar = json!({"projects":restored.merge_local_projects(vec![]).await});
        restored.apply_project_visibility(&mut sidebar);
        assert_eq!(sidebar["projects"].as_array().unwrap().len(), 1);
        assert_eq!(sidebar["projects"][0]["id"], b["id"]);
        let added = restored
            .add_local_folder(first.join(".").to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(added["id"], id);
        let mut sidebar = json!({"projects":restored.merge_local_projects(vec![]).await});
        restored.apply_project_visibility(&mut sidebar);
        assert_eq!(sidebar["projects"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn menu_folder_projects_keep_native_aliases_without_inventing_app_identity() {
        let directory = tempfile::tempdir().unwrap();
        let harness = CodexHarness::new(directory.path()).unwrap();
        let local = harness
            .add_local_folder(directory.path().to_str().unwrap())
            .await
            .unwrap();
        let native = json!({"id":"native-project","serverProjectId":"native-project",
            "name":"已有项目","roots":local["roots"],"threads":[]});
        let projects = harness.merge_local_projects(vec![native]).await;
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0]["id"], local["id"]);
        assert!(projects[0]["desktopProjectId"].is_null());
        assert_eq!(
            assigned_index(&json!({"projectId":"native-project"}), &projects),
            Some(0)
        );
        assert_eq!(harness.merge_local_projects(projects).await.len(), 1);
        assert!(harness.add_local_folder("relative-folder").await.is_err());
    }

    #[tokio::test]
    async fn local_folder_and_merged_legacy_records_clear_instance_id_for_non_codex_sidebars() {
        let directory = tempfile::tempdir().unwrap();
        let folder = directory.path().join("no-codex-folder");
        std::fs::create_dir(&folder).unwrap();
        let harness = CodexHarness::new(directory.path()).unwrap();
        let added = harness
            .add_local_folder(folder.to_str().unwrap())
            .await
            .unwrap();
        assert!(added["instanceId"].is_null(), "{added}");
        assert!(added["backend"].is_null(), "{added}");

        let id = added["id"].as_str().unwrap().to_owned();
        let roots = added["roots"].clone();
        // 模拟旧版本已落盘的 codex:local 归属记录：经 merge_local_projects 后须清空 instanceId/backend。
        {
            let mut store = harness.store.lock().await;
            let legacy = store.data.local_projects.get_mut(&id).unwrap();
            legacy["backend"] = json!("codex");
            legacy["instanceId"] = json!("codex:local");
        }
        let standalone = harness.merge_local_projects(vec![]).await;
        assert_eq!(standalone.len(), 1);
        assert!(standalone[0]["instanceId"].is_null(), "{standalone:?}");
        assert!(standalone[0]["backend"].is_null(), "{standalone:?}");

        let merged_with_native = harness
            .merge_local_projects(vec![json!({
                "id": "native-legacy",
                "roots": roots,
                "backend": "codex",
                "instanceId": "codex:local",
                "threads": []
            })])
            .await;
        assert_eq!(merged_with_native.len(), 1);
        assert!(
            merged_with_native[0]["instanceId"].is_null(),
            "{merged_with_native:?}"
        );
        assert!(
            merged_with_native[0]["backend"].is_null(),
            "{merged_with_native:?}"
        );
        let inst_ids: Vec<&str> = merged_with_native[0]["projectInstanceIds"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(inst_ids.contains(&"codex:local"), "{merged_with_native:?}");
    }

    fn preferences(state: Value) -> ProjectPreferences {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join(".codex-global-state.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        ProjectPreferences::load(directory.path()).unwrap()
    }

    fn ids(projects: &[Value]) -> Vec<&str> {
        projects
            .iter()
            .map(|project| project["id"].as_str().unwrap())
            .collect()
    }

    #[test]
    fn app_projects_include_empty_saved_entries_without_merging_names_or_partial_roots() {
        let desktop = preferences(json!({
            "local-projects":{
                "app-a":{"name":"App 名称","rootPaths":["/repo/a"]},
                "app-only":{"name":"同名","rootPaths":["/repo/only","/shared"]},
                "app-other":{"name":"同名","rootPaths":["/repo/other","/shared"]},
                "invalid":{"name":"缺少目录","rootPaths":[]}
            },
            "pinned-project-ids":["app-only"],
            "project-order":["app-other","app-a"],
            "unrelated-account-state":{"mustNotReachProjects":"opaque"}
        }));
        let mut projects = desktop.merge(vec![
            json!({"id":"native-a","name":"原生名称","roots":[{"path":"/repo/a/"}]}),
            json!({"id":"native-extra","name":"同名","roots":[{"path":"/repo/extra"},{"path":"/shared"}]})
        ]);
        desktop.apply_order(
            &mut projects,
            &BTreeSet::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
        );
        assert_eq!(
            ids(&projects),
            ["app-only", "app-other", "native-a", "native-extra"]
        );
        assert_eq!(projects[0]["serverProjectId"], Value::Null);
        assert_eq!(projects[2]["desktopProjectId"], "app-a");
        assert_eq!(projects[2]["name"], "App 名称");
        assert!(
            projects
                .iter()
                .all(|project| project["instanceId"] == "codex:local"
                    && project["threads"] == json!([])
                    && project["synthetic"] != true)
        );
        assert!(!serde_json::to_string(&projects).unwrap().contains("opaque"));
    }

    #[test]
    fn app_project_aliases_are_scoped_to_the_configured_home() {
        let directory = tempfile::tempdir().unwrap();
        let state = json!({
            "local-projects":{"app":{"name":"App 项目","rootPaths":["/old"]}},
            "app-server-project-id-by-legacy-project-id-by-host":{
                format!("local:{}",directory.path().display()):{"app":"native"},
                "local:/another-home":{"app":"foreign"}
            }
        });
        std::fs::write(
            directory.path().join(".codex-global-state.json"),
            state.to_string(),
        )
        .unwrap();
        let desktop = ProjectPreferences::load(directory.path()).unwrap();
        let projects = desktop.merge(vec![
            json!({"id":"native","roots":[{"path":"/new"}]}),
            json!({"id":"foreign","roots":[{"path":"/foreign"}]}),
        ]);
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0]["desktopProjectId"], "app");
        assert!(projects[1]["desktopProjectId"].is_null());
        assert_eq!(
            projects[0]["cwd"], "/new",
            "已迁移项目的执行目录仍取原生引擎"
        );
        assert_eq!(
            assigned_index(&json!({"projectId":"app"}), &projects),
            Some(0)
        );
        assert_eq!(
            assigned_index(&json!({"projectId":null,"cwd":"/new"}), &projects),
            None
        );
    }

    #[test]
    fn ambiguous_equal_root_projects_keep_their_distinct_ids() {
        let desktop = preferences(json!({"local-projects":{
            "app-a":{"name":"甲","rootPaths":["/same"]},
            "app-b":{"name":"乙","rootPaths":["/same"]}
        }}));
        let projects = desktop.merge(vec![json!({"id":"native","roots":[{"path":"/same"}]})]);
        assert_eq!(ids(&projects), ["native", "app-a", "app-b"]);
        assert_eq!(assigned_index(&json!({"cwd":"/same"}), &projects), None);
    }

    #[test]
    fn app_pin_order_and_unpin_take_effect_despite_legacy_remote_overrides() {
        let mut desktop = preferences(json!({
            "local-projects":{
                "a":{"name":"甲","rootPaths":["/a"]},
                "b":{"name":"乙","rootPaths":["/b"]},
                "c":{"name":"丙","rootPaths":["/c"]}
            },
            "pinned-project-ids":["b","a"],"project-order":["c"]
        }));
        let pins = BTreeSet::from(["a".into(), "native".into()]);
        let overrides = BTreeMap::from([("b".into(), false)]);
        let mut projects = desktop.merge(vec![json!({"id":"native","roots":[{"path":"/native"}]})]);
        desktop.apply_order(&mut projects, &pins, &overrides, &BTreeMap::new());
        assert_eq!(ids(&projects), ["b", "a", "native", "c"]);
        let revisions = BTreeMap::from([("b".into(), desktop.revision().unwrap())]);
        desktop.apply_order(&mut projects, &pins, &overrides, &revisions);
        assert_eq!(
            projects
                .iter()
                .find(|project| project["id"] == "b")
                .unwrap()["pinned"],
            false
        );
        desktop.pinned = Some(vec!["a".into(), "b".into()]);
        desktop.apply_order(&mut projects, &pins, &overrides, &revisions);
        assert_eq!(&ids(&projects)[..2], ["a", "b"]);
        desktop.pinned = Some(vec![]);
        desktop.order = vec!["c".into(), "b".into(), "a".into()];
        desktop.apply_order(&mut projects, &pins, &overrides, &revisions);
        assert_eq!(ids(&projects), ["native", "c", "b", "a"]);
        assert!(
            projects[1..]
                .iter()
                .all(|project| project["pinned"] == false)
        );
    }

    #[tokio::test]
    async fn app_project_read_failures_preserve_the_last_successful_snapshot_and_report_reason() {
        let directory = tempfile::tempdir().unwrap();
        let service = CodexHarness::new(directory.path()).unwrap();
        let path = directory.path().join(".codex-global-state.json");
        std::fs::write(
            &path,
            json!({"local-projects":{
                "app":{"name":"保留项目","rootPaths":["/repo"]}
            }})
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            service
                .sidebar_project_preferences()
                .await
                .0
                .merge(vec![])
                .len(),
            1
        );
        std::fs::write(&path, "{broken").unwrap();
        let (cached, warning) = service.sidebar_project_preferences().await;
        assert_eq!(cached.merge(vec![])[0]["name"], "保留项目");
        assert!(warning.unwrap().contains("项目记录格式无效"));
        assert!(
            service.project_preferences().await.is_err(),
            "实际写入不能使用过期项目配置"
        );
    }

    #[tokio::test]
    #[ignore = "只读核对本机 App 项目与独立原生引擎，需显式运行"]
    async fn installed_engine_app_projects_read_only_smoke() {
        let directory = tempfile::Builder::new()
            .prefix("app-project-readonly-")
            .tempdir_in(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp"))
            .unwrap();
        let mut service = CodexHarness::new(directory.path()).unwrap();
        std::sync::Arc::get_mut(&mut service)
            .unwrap()
            .project_codex_home = crate::codex_home::default_codex_home_dir();
        let desktop = service.project_preferences().await.unwrap();
        let native = service
            .list_all("project/list", json!({"limit":100}))
            .await
            .unwrap();
        let expected = desktop.merge(native.clone());
        let sidebar = service.sidebar().await.unwrap();
        let projects = sidebar["projects"].as_array().unwrap();
        assert_eq!(projects.len(), expected.len());
        assert!(
            native
                .iter()
                .all(|native| projects.iter().any(|project| project["id"] == native["id"]))
        );
        for saved in desktop.saved.keys() {
            assert!(
                projects
                    .iter()
                    .any(|project| project_ids(project).contains(&saved.as_str()))
            );
        }
        let expected_pins = desktop.pinned.as_deref().unwrap_or_default();
        let actual_pins: Vec<_> = projects
            .iter()
            .filter(|project| project["pinned"] == true)
            .map(|project| {
                project["desktopProjectId"]
                    .as_str()
                    .unwrap_or(project["id"].as_str().unwrap())
            })
            .collect();
        assert_eq!(
            actual_pins,
            expected_pins.iter().map(String::as_str).collect::<Vec<_>>()
        );
        println!(
            "HARNESS_APP_PROJECTS {}",
            json!({"readOnly":true,"nativeProjects":native.len(),
            "appSavedProjects":desktop.saved.len(),"displayedProjects":projects.len(),
            "pinnedProjects":actual_pins.len(),
            "pinnedNames":projects.iter().filter(|project|project["pinned"]==true).map(|project|&project["name"]).collect::<Vec<_>>()})
        );
        service.release().await;
    }
}
