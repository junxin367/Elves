//! 本机项目来源。只读取项目定义，不解析会话正文、不启动 CLI、不写回第三方状态。
use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use serde::Deserialize;
use serde_json::{Value, json};

use super::{CodexHarness, local_project_id};
use crate::claude::local::trust;

#[derive(Clone)]
struct Definition {
    backend: &'static str,
    name: String,
    roots: Vec<String>,
}

type SourceReader = fn(&mut dyn Read) -> serde_json::Result<Vec<Definition>>;
type CachedFile = (SystemTime, u64, Vec<Definition>);

#[derive(Default)]
pub(in crate::codex) struct SourceCache {
    files: BTreeMap<PathBuf, CachedFile>,
}

#[derive(Deserialize)]
struct ClaudeConfig {
    projects: BTreeMap<String, ClaudeProject>,
}

#[derive(Deserialize)]
struct ClaudeProject {
    #[serde(rename = "hasTrustDialogAccepted", default)]
    trusted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopProject {
    origin_cwd: String,
    #[serde(default)]
    is_archived: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgyProject {
    #[serde(default)]
    name: String,
    project_resources: AgyResources,
}

#[derive(Deserialize)]
struct AgyResources {
    #[serde(default)]
    resources: Vec<Value>,
}

fn claude_project(root: String) -> Definition {
    Definition {
        backend: "claude",
        name: String::new(),
        roots: vec![root],
    }
}

fn read_config(input: &mut dyn Read) -> serde_json::Result<Vec<Definition>> {
    let config: ClaudeConfig = serde_json::from_reader(input)?;
    Ok(config
        .projects
        .into_iter()
        .filter(|(_, item)| item.trusted)
        .map(|(root, _)| claude_project(root))
        .collect())
}

fn read_desktop(input: &mut dyn Read) -> serde_json::Result<Vec<Definition>> {
    // Claude Code 桌面版以 originCwd 保存原项目，cwd 可能是临时 worktree，绝不以它补项目。
    let item: DesktopProject = serde_json::from_reader(input)?;
    Ok((!item.is_archived)
        .then(|| claude_project(item.origin_cwd))
        .into_iter()
        .collect())
}

fn read_agy(input: &mut dyn Read) -> serde_json::Result<Vec<Definition>> {
    let project: AgyProject = serde_json::from_reader(input)?;
    let mut roots = Vec::new();
    for resource in project.project_resources.resources {
        let Some(uri) = ["gitFolder", "localFolder", "folder"]
            .iter()
            .find_map(|kind| resource[*kind]["folderUri"].as_str())
        else {
            continue;
        };
        if !uri.starts_with("file:///") && !uri.starts_with("file://localhost/") {
            return Ok(Vec::new());
        }
        roots.push(crate::antigravity::projection::normalize_acp_cwd(
            uri, false,
        ));
    }
    Ok(vec![Definition {
        backend: "antigravity",
        name: project.name,
        roots,
    }])
}

fn valid_directory(path: &Path) -> bool {
    path.is_absolute()
        && !path.to_string_lossy().replace('\\', "/").starts_with("//")
        && !path.components().any(|part| part == Component::ParentDir)
        && path
            .ancestors()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .all(|dir| {
                elves_core::read_non_link_metadata(dir, true).is_ok_and(|meta| meta.is_dir())
            })
}

fn child_paths(root: &Path) -> Vec<PathBuf> {
    if !valid_directory(root) {
        return Vec::new();
    }
    std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .collect()
}

fn profile_dirs(root: &Path) -> impl Iterator<Item = PathBuf> {
    child_paths(root).into_iter().filter(|path| {
        path.file_name()
            .and_then(|s| s.to_str())
            .is_some_and(elves_core::is_canonical_uuid)
    })
}

impl SourceCache {
    fn read_file(&mut self, path: PathBuf, parse: SourceReader, cached: Option<CachedFile>) {
        let Ok(meta) = elves_core::read_non_link_metadata(&path, true) else {
            return;
        };
        if !meta.is_file() || meta.len() > trust::MAX_CONFIG_BYTES {
            return;
        }
        let Ok(modified) = meta.modified() else {
            return;
        };
        if let Some(entry) = cached
            && entry.0 == modified
            && entry.1 == meta.len()
        {
            self.files.insert(path, entry);
            return;
        }
        let Ok(file) = std::fs::File::open(&path) else {
            return;
        };
        let mut input = BufReader::new(file.take(trust::MAX_CONFIG_BYTES + 1));
        if let Ok(items) = parse(&mut input) {
            self.files.insert(path, (modified, meta.len(), items));
        }
    }

    fn scan(
        &mut self,
        home: &Path,
        claude: Option<PathBuf>,
        app_dirs: &[PathBuf],
    ) -> BTreeMap<String, Value> {
        // 每次按文件元数据核对；删除、损坏或替换成链接的记录不得继续授权访问旧目录。
        let mut files: Vec<(PathBuf, SourceReader)> = Vec::new();
        if let Some(path) = claude.filter(|p| p.parent().is_some_and(valid_directory)) {
            files.push((path, read_config));
        }
        for path in child_paths(&home.join(".gemini/config/projects")) {
            if path.extension().is_some_and(|ext| ext == "json") {
                files.push((path, read_agy));
            }
        }
        for app in app_dirs {
            for org in profile_dirs(&app.join("claude-code-sessions")) {
                for profile in profile_dirs(&org) {
                    for path in child_paths(&profile) {
                        if path
                            .file_stem()
                            .and_then(|v| v.to_str())
                            .and_then(|s| s.strip_prefix("local_"))
                            .is_some_and(elves_core::is_canonical_uuid)
                            && path.extension().is_some_and(|ext| ext == "json")
                        {
                            files.push((path, read_desktop));
                        }
                    }
                }
            }
        }
        let mut previous = std::mem::take(&mut self.files);
        for (path, parse) in files {
            let cached = previous.remove(&path);
            self.read_file(path, parse, cached);
        }
        let mut projects = BTreeMap::new();
        let mut resolved = BTreeMap::new();
        for (_, _, items) in self.files.values() {
            for item in items {
                let mut seen = BTreeSet::new();
                let Some(roots) = item
                    .roots
                    .iter()
                    .map(|raw| {
                        resolved
                            .entry(raw)
                            .or_insert_with(|| project_root(home, Path::new(raw)))
                            .clone()
                    })
                    .collect::<Option<Vec<_>>>()
                else {
                    continue;
                };
                let roots = roots
                    .into_iter()
                    .filter(|root| seen.insert(elves_core::normalize_path_key(root)))
                    .collect::<Vec<_>>();
                let Some(cwd) = roots.first() else { continue };
                let id = local_project_id(&roots);
                let instance = format!("{}:local", item.backend);
                let project = projects.entry(id.clone()).or_insert_with(|| {
                    let name = if item.name.trim().is_empty() {
                        Path::new(cwd).file_name().and_then(|s| s.to_str()).unwrap_or(cwd)
                    } else { item.name.trim() };
                    json!({"id":id,"harnessProjectId":id,"serverProjectId":null,"name":name,"roots":roots,"cwd":cwd,
                        "backend":item.backend,"instanceId":instance,"projectInstanceIds":[],"threads":[]})
                });
                if let Some(sources) = project["projectInstanceIds"].as_array_mut()
                    && !sources.iter().any(|v| *v == instance)
                {
                    sources.push(json!(instance));
                }
            }
        }
        projects
    }
}

fn project_root(home: &Path, path: &Path) -> Option<String> {
    if !valid_directory(path) {
        return None;
    }
    let root = elves_core::strip_verbatim_prefix(&std::fs::canonicalize(path).ok()?, false);
    // 工具可能在用户主目录启动，不把主目录、它的祖先或整个盘符自动开放为工作区。
    if root.parent().is_none()
        || home.ancestors().any(|p| {
            elves_core::normalized_fs_path_key(p) == elves_core::normalized_fs_path_key(&root)
        })
    {
        return None;
    }
    Some(root.to_str()?.to_owned())
}

pub(super) struct ProjectHomes {
    pub(super) codex: PathBuf,
    home: PathBuf,
    config: Option<PathBuf>,
    app_data: Vec<PathBuf>,
}

impl CodexHarness {
    pub(super) fn project_homes(&self) -> ProjectHomes {
        #[cfg(test)]
        {
            let home = &self.project_codex_home;
            ProjectHomes {
                codex: home.clone(),
                home: home.clone(),
                config: Some(home.join(".claude.json")),
                app_data: vec![home.join("AppData/Local"), home.join("AppData/Roaming")],
            }
        }
        #[cfg(not(test))]
        {
            let dirs = directories::BaseDirs::new();
            ProjectHomes {
                codex: crate::codex_home::default_codex_home_dir(),
                home: dirs
                    .as_ref()
                    .map(|d| d.home_dir().to_owned())
                    .unwrap_or_default(),
                config: trust::default_config_path().ok(),
                app_data: dirs
                    .into_iter()
                    .flat_map(|d| [d.data_local_dir().to_owned(), d.data_dir().to_owned()])
                    .collect(),
            }
        }
    }

    pub(super) async fn discover_local_projects(&self) -> BTreeMap<String, Value> {
        let ProjectHomes {
            home,
            config,
            app_data,
            ..
        } = self.project_homes();
        let app_dirs = app_data
            .iter()
            .flat_map(|base| ["Claude", "Claude-3p"].map(|name| base.join(name)))
            .collect::<Vec<_>>();
        let mut guard = self.discovered_projects.lock().await;
        let mut cache = std::mem::take(&mut *guard);
        let Ok((next, projects)) = tokio::task::spawn_blocking(move || {
            let projects = cache.scan(&home, config, &app_dirs);
            (cache, projects)
        })
        .await
        else {
            return BTreeMap::new();
        };
        *guard = next;
        projects
    }
}
