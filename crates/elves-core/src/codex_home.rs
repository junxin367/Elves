use std::ffi::OsString;
use std::path::PathBuf;

pub fn projectless_workspace_root(codex_home: &std::path::Path) -> anyhow::Result<PathBuf> {
    let config_path = codex_home.join("config.toml");
    let config = match std::fs::read_to_string(&config_path) {
        Ok(contents) => contents.parse::<toml::Value>()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            toml::Value::Table(Default::default())
        }
        Err(error) => return Err(error.into()),
    };
    if let Some(value) = config
        .get("desktop")
        .and_then(|desktop| desktop.get("projectlessWorkspaceRoot"))
    {
        let path = value
            .as_str()
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or_else(|| anyhow::anyhow!("desktop.projectlessWorkspaceRoot 必须是绝对目录"))?;
        return Ok(path);
    }
    // 与 Codex 的默认规则一致，不使用可能重定向到 OneDrive 的系统文档目录。
    directories::BaseDirs::new()
        .map(|dirs| dirs.home_dir().join("Documents").join("Codex"))
        .ok_or_else(|| anyhow::anyhow!("无法读取用户主目录"))
}

pub fn default_codex_home_dir() -> PathBuf {
    resolve_codex_home_dir_from_store(
        &crate::settings::SettingsStore::default(),
        std::env::var_os("CODEX_HOME"),
    )
}

/// 从指定路径的设置文件加载并解析 `CODEX_HOME`（读盘失败回退默认设置，再依次回退环境变量与 `~/.codex`）。
pub fn codex_home_dir_for_settings_path(path: PathBuf) -> PathBuf {
    resolve_codex_home_dir_from_store(
        &crate::settings::SettingsStore::new(path),
        std::env::var_os("CODEX_HOME"),
    )
}

pub fn resolve_codex_home_dir_from_store(
    store: &crate::settings::SettingsStore,
    env_codex_home: Option<OsString>,
) -> PathBuf {
    let saved = store
        .load()
        .ok()
        .and_then(|settings| configured_codex_home_dir(&settings));
    resolve_codex_home_dir(saved, env_codex_home, default_user_codex_home_dir())
}

pub fn codex_home_dir_for_settings(settings: &crate::settings::BackendSettings) -> PathBuf {
    resolve_codex_home_dir_for_settings(settings, std::env::var_os("CODEX_HOME"))
}

pub fn resolve_codex_home_dir_for_settings(
    settings: &crate::settings::BackendSettings,
    env_codex_home: Option<OsString>,
) -> PathBuf {
    resolve_codex_home_dir(
        configured_codex_home_dir(settings),
        env_codex_home,
        default_user_codex_home_dir(),
    )
}

pub fn resolve_codex_home_dir(
    saved_home: Option<PathBuf>,
    env_codex_home: Option<OsString>,
    fallback_home: PathBuf,
) -> PathBuf {
    saved_home
        .or_else(|| codex_home_env_dir_from(env_codex_home))
        .unwrap_or(fallback_home)
}

pub fn configured_codex_home_dir(settings: &crate::settings::BackendSettings) -> Option<PathBuf> {
    let path = crate::settings::normalize_codex_home_path(&settings.codex_home_path);
    if path.is_empty() {
        None
    } else {
        Some(expand_user_home_path(&path))
    }
}

fn codex_home_env_dir_from(value: Option<OsString>) -> Option<PathBuf> {
    value.map(PathBuf::from).filter(codex_home_env_dir_is_valid)
}

fn codex_home_env_dir_is_valid(path: &PathBuf) -> bool {
    !path.as_os_str().is_empty() && !path.to_string_lossy().trim().is_empty() && path.is_dir()
}

fn default_user_codex_home_dir() -> PathBuf {
    directories::BaseDirs::new()
        .map(|dirs| dirs.home_dir().join(".codex"))
        .unwrap_or_else(|| PathBuf::from(".codex"))
}

fn expand_user_home_path(path: &str) -> PathBuf {
    if path == "~" {
        if let Some(home) = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()) {
            return home;
        }
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()) {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_codex_home_dir_uses_existing_codex_home_env_dir() {
        let temp = tempfile::tempdir().unwrap();
        let store = crate::settings::SettingsStore::new(temp.path().join("missing-settings.json"));
        let codex_home = temp.path().join("custom-codex-home");
        std::fs::create_dir_all(&codex_home).unwrap();

        let env_value = Some(codex_home.as_os_str().to_owned());
        assert_eq!(
            resolve_codex_home_dir_from_store(&store, env_value.clone()),
            codex_home
        );
        assert_eq!(
            resolve_codex_home_dir_for_settings(
                &crate::settings::BackendSettings::default(),
                env_value
            ),
            codex_home
        );
    }

    #[test]
    fn default_codex_home_dir_ignores_empty_or_missing_codex_home_env() {
        let temp = tempfile::tempdir().unwrap();
        let store = crate::settings::SettingsStore::new(temp.path().join("missing-settings.json"));
        let missing = temp.path().join("missing-codex-home");
        let expected = default_user_codex_home_dir();

        assert_eq!(
            resolve_codex_home_dir_from_store(&store, Some(OsString::from("   "))),
            expected
        );
        assert_eq!(
            resolve_codex_home_dir_from_store(&store, Some(missing.as_os_str().to_owned())),
            expected
        );
        assert_eq!(
            resolve_codex_home_dir_for_settings(
                &crate::settings::BackendSettings::default(),
                Some(missing.as_os_str().to_owned()),
            ),
            expected
        );
    }

    #[test]
    fn default_codex_home_dir_uses_saved_codex_home_path_before_env() {
        let temp = tempfile::tempdir().unwrap();
        let settings_path = temp.path().join("settings.json");
        let saved_home = temp.path().join("saved-codex-home");
        let env_home = temp.path().join("env-codex-home");
        std::fs::create_dir_all(&env_home).unwrap();

        let settings = crate::settings::BackendSettings {
            codex_home_path: format!(" \"{}\" ", saved_home.to_string_lossy()),
            ..crate::settings::BackendSettings::default()
        };
        let store = crate::settings::SettingsStore::new(settings_path);
        store.save(&settings).unwrap();

        let env_value = Some(env_home.as_os_str().to_owned());
        assert_eq!(
            resolve_codex_home_dir_from_store(&store, env_value.clone()),
            saved_home
        );
        assert_eq!(
            resolve_codex_home_dir_for_settings(&settings, env_value),
            saved_home
        );
    }
}
