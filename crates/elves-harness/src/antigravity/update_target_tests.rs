use super::*;

fn instance(backend: &str, distribution: &str, ready: bool) -> super::super::instances::Instance {
    let user = if distribution.is_empty() {
        ""
    } else {
        "tester"
    };
    super::super::instances::Instance {
        id: super::super::instances::id(backend, distribution, user),
        backend: backend.into(),
        label: String::new(),
        environment_id: String::new(),
        distribution: distribution.into(),
        user: user.into(),
        executable: "/usr/bin/agy".into(),
        installed: true,
        ready,
        status: String::new(),
        legacy_default: false,
        connection_modes: Vec::new(),
        connection_mode: None,
    }
}

#[test]
fn only_enabled_ready_antigravity_instances_are_updated() {
    let enabled_local = instance("antigravity", "", true);
    let enabled_wsl = instance("antigravity", "enabled-distro", true);
    let disabled = instance("antigravity", "disabled-distro", true);
    let not_ready = instance("antigravity", "broken-distro", false);
    let claude = instance("claude", "", true);
    let enabled_ids = vec![
        enabled_local.id.clone(),
        enabled_wsl.id.clone(),
        not_ready.id.clone(),
        claude.id.clone(),
    ];
    let targets = update_targets(
        &[
            enabled_local.clone(),
            enabled_wsl.clone(),
            disabled,
            not_ready,
            claude,
        ],
        &enabled_ids,
        &HashSet::new(),
    );
    assert_eq!(
        targets
            .iter()
            .map(|config| config.distribution.as_str())
            .collect::<Vec<_>>(),
        vec!["", "enabled-distro"],
        "默认关闭（未启用）、尚未就绪和其他后端的实例都不能被更新"
    );
    let suppressed = HashSet::from([enabled_wsl.id.clone()]);
    let after_disable = update_targets(&[enabled_local, enabled_wsl], &enabled_ids, &suppressed);
    assert_eq!(
        after_disable
            .iter()
            .map(|config| config.distribution.as_str())
            .collect::<Vec<_>>(),
        vec![""],
        "用户在设置中禁用自动升级的 Antigravity 实例必须被后台更新调度跳过"
    );
    assert!(update_targets(&[instance("antigravity", "", true)], &[], &HashSet::new()).is_empty());
}
