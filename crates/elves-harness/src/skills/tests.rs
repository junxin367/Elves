use std::collections::BTreeMap;

use serde_json::json;

use super::frontmatter::{parse_skill_frontmatter, split_skill_md, update_skill_md_fields};
use super::link::{
    create_dir_link, ensure_instance_link, is_link_or_reparse, link_points_to,
    remove_instance_entry, remove_link_only, windows_path_to_wsl,
};
use super::model::{
    NativeSkillEntry, NativeSkillsSnapshot, SkillBundle, SkillEntry, SkillRegistryDocument,
    SkillTarget, compute_bundle_hash, validate_bundle, validate_relative_file_path,
    validate_skill_id,
};
use super::reconcile::build_matrix_response;
use super::registry::{
    migrate_legacy_store_if_needed, read_canonical_bundle, read_dir_bundle,
    remove_canonical_bundle, scan_canonical_store, write_canonical_bundle,
};
use super::transport::{
    clear_claude_disabled_override_json, clear_codex_disabled_override_toml,
    parse_claude_skill_overrides, parse_codex_disabled_skill_paths, resolve_targets,
    scan_local_instance, set_codex_disabled_override_toml,
};
use crate::preferences::Environment;

fn sample_bundle(md: &str, extra: &[(&str, &[u8])]) -> SkillBundle {
    let mut files = BTreeMap::new();
    files.insert("SKILL.md".into(), md.as_bytes().to_vec());
    for (k, v) in extra {
        files.insert((*k).to_owned(), (*v).to_vec());
    }
    SkillBundle { files }
}

#[test]
fn frontmatter_roundtrip_preserves_unknown_keys_and_crlf() {
    let orig = "\u{feff}---\r\nname: old-skill\r\ndescription: \"old: desc\"\r\nauthor: junes\r\nallowed-tools:\r\n  - Bash\r\n---\r\n\r\n# Heading\r\nBody text\r\n";
    let (name, desc, body) = split_skill_md(orig);
    assert_eq!(name, "old-skill");
    assert_eq!(desc, "old: desc");
    assert!(body.contains("# Heading"));

    let updated = update_skill_md_fields(
        Some(orig),
        "new-skill",
        r"path: C:\new\test #1",
        "New body",
    );
    assert!(updated.contains("\r\n"));
    assert!(updated.contains("author: junes"));
    assert!(updated.contains("allowed-tools:"));
    assert!(updated.contains("  - Bash"));
    let (name2, desc2, body2) = split_skill_md(&updated);
    assert_eq!(name2, "new-skill");
    assert_eq!(desc2, r"path: C:\new\test #1");
    assert_eq!(body2.trim(), "New body");
}

#[test]
fn bundle_validation_and_canonical_directory_atomic_sync() {
    assert!(validate_skill_id("my-skill_1.0").is_ok());
    assert!(validate_skill_id(".hidden").is_err());
    assert!(validate_skill_id("..").is_err());
    assert!(validate_skill_id("bad/name").is_err());
    assert!(validate_skill_id("CON").is_err());
    assert!(validate_relative_file_path("scripts/run.sh").is_ok());
    assert!(validate_relative_file_path("../escape.txt").is_err());
    assert!(validate_relative_file_path(".git/config").is_err());

    let dir = tempfile::tempdir().unwrap();
    let canonical_root = dir.path().join(".agents").join("skills");
    let bundle = sample_bundle(
        "---\nname: Demo Skill\ndescription: Helps test\n---\n\nRun checks.\n",
        &[("scripts/check.py", b"print('ok')\n")],
    );
    validate_bundle(&bundle).unwrap();
    let hash1 = compute_bundle_hash(&bundle.files);

    write_canonical_bundle(&canonical_root, "demo-skill", &bundle).unwrap();
    let (doc, rev) = scan_canonical_store(&canonical_root).unwrap();
    assert!(!rev.is_empty());
    assert_eq!(doc.skills.len(), 1);
    assert_eq!(doc.skills["demo-skill"].content_hash, hash1);
    assert!(!doc.skills["demo-skill"].is_external_link);

    let loaded = read_canonical_bundle(&canonical_root, "demo-skill").unwrap();
    assert_eq!(loaded, bundle);
    assert_eq!(compute_bundle_hash(&loaded.files), hash1);

    remove_canonical_bundle(&canonical_root, "demo-skill").unwrap();
    assert!(read_canonical_bundle(&canonical_root, "demo-skill").is_err());
}

#[test]
fn junction_link_lifecycle_and_external_link_deletion_protection() {
    let dir = tempfile::tempdir().unwrap();
    let agents_skills = dir.path().join(".agents").join("skills");
    let claude_skills = dir.path().join(".claude").join("skills");
    let external_src = dir.path().join("external-ego-skills");

    let bundle = sample_bundle(
        "---\nname: Shared Skill\ndescription: Single source\n---\n\nRun once.\n",
        &[("scripts/helper.txt", b"hello")],
    );
    write_canonical_bundle(&agents_skills, "shared-skill", &bundle).unwrap();

    // 1. 建立实例链接（Windows 上为 NTFS Directory Junction，Unix 为 symlink）
    let canonical_skill = agents_skills.join("shared-skill");
    ensure_instance_link(&claude_skills, "shared-skill", &canonical_skill).unwrap();
    let linked = claude_skills.join("shared-skill");
    assert!(is_link_or_reparse(&linked));
    assert!(link_points_to(&linked, &canonical_skill));

    // 2. 扫描实例目录应识别该链接指向源目录，且读取内容与源目录完全一致
    let target = SkillTarget {
        id: "claude:local".into(),
        name: "Claude".into(),
        backend: "claude".into(),
        label: "Claude".into(),
        environment_id: "local".into(),
        distribution: String::new(),
        user: String::new(),
        is_wsl: false,
        hidden_in_sidebar: false,
        skills_dir_display: claude_skills.to_string_lossy().into_owned(),
        local_skills_dir: claude_skills.clone(),
        config_file_path: None,
        claude_config_dir_override: None,
        auto_loads_agents_skills: false,
        canonical_agents_skills_dir: Some(agents_skills.clone()),
    };
    let (_, entries) = scan_local_instance(&target).unwrap();
    let entry = &entries["shared-skill"];
    assert!(entry.enabled);
    assert!(entry.is_link);
    assert!(entry.points_to_canonical);
    assert_eq!(entry.content_hash, compute_bundle_hash(&bundle.files));

    // 3. 移除实例链接时绝不破坏 ~/.agents/skills 源目录
    remove_instance_entry(&claude_skills, "shared-skill").unwrap();
    assert!(!linked.exists());
    assert!(canonical_skill.join("SKILL.md").is_file());

    // 4. 外部链接型 Skill（如 ~/.agents/skills/ego-browser -> 外部目录）被识别且删除只移除链接本身
    let ext_bundle = sample_bundle("---\nname: Ego\ndescription: Ext\n---\n\nBody\n", &[]);
    super::registry::write_dir_bundle_atomic(dir.path(), "external-ego-skills", &ext_bundle)
        .unwrap();
    create_dir_link(&external_src, &agents_skills.join("ego-browser")).unwrap();

    let (doc, _) = scan_canonical_store(&agents_skills).unwrap();
    assert!(doc.skills["ego-browser"].is_external_link);
    remove_canonical_bundle(&agents_skills, "ego-browser").unwrap();
    assert!(!agents_skills.join("ego-browser").exists());
    assert!(
        external_src.join("SKILL.md").is_file(),
        "删除外部链接型 Skill 绝不能删除外部目标目录的数据"
    );

    // 5. remove_link_only 拒绝删除普通目录
    assert!(remove_link_only(&canonical_skill).is_err());
}

#[test]
fn legacy_store_migrates_without_overwriting_agents_skills() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("state");
    let legacy_skills = state_dir.join("skills");
    let agents_skills = dir.path().join(".agents").join("skills");

    let old_only = sample_bundle("---\nname: Old Only\ndescription: From legacy\n---\n\nOld\n", &[]);
    let old_dup = sample_bundle("---\nname: Old Dup\ndescription: Stale\n---\n\nStale\n", &[]);
    let fresh_dup = sample_bundle("---\nname: Fresh Dup\ndescription: Newer\n---\n\nFresh\n", &[]);

    super::registry::write_dir_bundle_atomic(&legacy_skills, "old-only", &old_only).unwrap();
    super::registry::write_dir_bundle_atomic(&legacy_skills, "shared", &old_dup).unwrap();
    write_canonical_bundle(&agents_skills, "shared", &fresh_dup).unwrap();

    migrate_legacy_store_if_needed(&state_dir, &agents_skills);

    assert_eq!(
        read_canonical_bundle(&agents_skills, "old-only").unwrap(),
        old_only
    );
    assert_eq!(
        read_canonical_bundle(&agents_skills, "shared").unwrap(),
        fresh_dup,
        "迁入时绝不能覆盖 ~/.agents/skills 已有的同名 Skill"
    );
    assert!(!legacy_skills.exists());
}

#[test]
fn codex_and_claude_disabled_override_set_detect_and_clear() {
    let codex_toml = "# keep comment\r\nchecked_at = 2026-12-07T04:00:00Z\r\n[[skills.config]]\r\npath = \"\\\\\\\\?\\\\C:\\\\Users\\\\demo\\\\.codex\\\\skills\\\\my-skill\\\\SKILL.md\"\r\nenabled = false\r\n\r\n[[skills.config]]\r\npath = \"C:/Users/demo/.codex/skills/other/SKILL.md\"\r\nenabled = false\r\n";
    let (disabled, tag) = parse_codex_disabled_skill_paths(codex_toml);
    assert!(disabled.contains("c:/users/demo/.codex/skills/my-skill/skill.md"));
    assert!(!tag.is_empty());

    // 停用时追加 ~/.agents/skills/<id>/SKILL.md 的 enabled = false，保持幂等且保留原注释与 CRLF
    let with_agents_disable = set_codex_disabled_override_toml(
        codex_toml,
        r"C:\Users\demo\.agents\skills\my-skill\SKILL.md",
    )
    .unwrap()
    .expect("should append disabled entry");
    assert!(with_agents_disable.contains("# keep comment"));
    assert!(with_agents_disable.contains("\r\n"));
    assert!(
        set_codex_disabled_override_toml(
            &with_agents_disable,
            r"C:\Users\demo\.agents\skills\my-skill\SKILL.md",
        )
        .unwrap()
        .is_none(),
        "重复写入相同禁用路径应幂等返回 None"
    );

    let cleared = clear_codex_disabled_override_toml(
        &with_agents_disable,
        &[
            r"C:\Users\demo\.codex\skills\my-skill\SKILL.md".into(),
            r"C:\Users\demo\.agents\skills\my-skill\SKILL.md".into(),
        ],
    )
    .unwrap()
    .expect("should clear both codex and agents disabled overrides");
    let (disabled_after, _) = parse_codex_disabled_skill_paths(&cleared);
    assert!(!disabled_after.contains("c:/users/demo/.codex/skills/my-skill/skill.md"));
    assert!(!disabled_after.contains("c:/users/demo/.agents/skills/my-skill/skill.md"));
    assert!(disabled_after.contains("c:/users/demo/.codex/skills/other/skill.md"));

    let claude_json = "{\n  \"theme\": \"dark\",\n  \"skillOverrides\": {\n    \"demo\": \"off\"\n  }\n}\n";
    let (overrides, claude_tag) = parse_claude_skill_overrides(claude_json);
    assert_eq!(overrides.get("demo").map(String::as_str), Some("off"));
    assert!(!claude_tag.is_empty());
    let cleared_claude = clear_claude_disabled_override_json(claude_json, &["demo"])
        .unwrap()
        .expect("should clear claude override");
    let doc: serde_json::Value = serde_json::from_str(&cleared_claude).unwrap();
    assert!(doc.get("skillOverrides").is_none(), "清空后应移除空的 skillOverrides 键");
    assert_eq!(doc["theme"], json!("dark"));
}

#[test]
fn windows_path_to_wsl_converts_drive_and_verbatim_prefix() {
    assert_eq!(
        windows_path_to_wsl(std::path::Path::new(r"C:\Users\junes\.agents\skills\demo")),
        Some("/mnt/c/Users/junes/.agents/skills/demo".into())
    );
    assert_eq!(
        windows_path_to_wsl(std::path::Path::new(r"\\?\D:\Work\.agents\skills")),
        Some("/mnt/d/Work/.agents/skills".into())
    );
}

#[test]
fn local_scan_detects_skills_auto_loads_antigravity_and_remote_redacts() {
    let dir = tempfile::tempdir().unwrap();
    let skills_dir = dir.path().join("skills");
    let bundle = sample_bundle(
        "---\nname: Local Helper\ndescription: Scans safely\n---\n\nDetails\n",
        &[("references/doc.md", b"# ref\n")],
    );
    super::registry::write_dir_bundle_atomic(&skills_dir, "local-helper", &bundle).unwrap();
    let target = SkillTarget {
        id: "antigravity:local".into(),
        name: "Antigravity".into(),
        backend: "antigravity".into(),
        label: "Antigravity".into(),
        environment_id: "local".into(),
        distribution: String::new(),
        user: String::new(),
        is_wsl: false,
        hidden_in_sidebar: false,
        skills_dir_display: skills_dir.to_string_lossy().into_owned(),
        local_skills_dir: skills_dir.clone(),
        config_file_path: None,
        claude_config_dir_override: None,
        auto_loads_agents_skills: true,
        canonical_agents_skills_dir: Some(dir.path().join(".agents").join("skills")),
    };
    let (rev, entries) = scan_local_instance(&target).unwrap();
    assert!(!rev.is_empty());
    assert_eq!(entries.len(), 1);
    assert_eq!(entries["local-helper"].name, "Local Helper");
    assert_eq!(entries["local-helper"].file_count, 2);

    let (parsed_name, parsed_desc) = parse_skill_frontmatter(&bundle.skill_md_text().unwrap());
    assert_eq!(parsed_name, "Local Helper");
    assert_eq!(parsed_desc, "Scans safely");
    assert!(read_dir_bundle(&skills_dir.join("local-helper")).is_ok());

    let mut reg = SkillRegistryDocument::default();
    reg.skills.insert(
        "managed-only".into(),
        SkillEntry {
            id: "managed-only".into(),
            name: "Managed Only".into(),
            description: "Visible remotely".into(),
            content_hash: compute_bundle_hash(&bundle.files),
            file_count: 1,
            total_bytes: 42,
            updated_at: 1000,
            is_external_link: false,
        },
    );
    let snapshots = vec![NativeSkillsSnapshot {
        target,
        available: true,
        error: None,
        revision: rev,
        entries: BTreeMap::from([
            (
                "local-helper".into(),
                NativeSkillEntry {
                    enabled: true,
                    name: "Local Helper".into(),
                    description: "Unmanaged".into(),
                    content_hash: compute_bundle_hash(&bundle.files),
                    file_count: 2,
                    total_bytes: 100,
                    override_disabled: false,
                    is_link: false,
                    link_target: None,
                    points_to_canonical: false,
                },
            ),
            // 与源目录已有条目 "managed-only" 仅大小写不同，不应出现在可导入候选中。
            (
                "Managed-Only".into(),
                NativeSkillEntry {
                    enabled: true,
                    name: "Managed Variant".into(),
                    description: "Case variant".into(),
                    content_hash: "f".repeat(64),
                    file_count: 1,
                    total_bytes: 20,
                    override_disabled: false,
                    is_link: false,
                    link_target: None,
                    points_to_canonical: false,
                },
            ),
        ]),
    }];

    let desktop = build_matrix_response(
        &reg,
        "reg-1",
        "C:/Users/junes/.agents/skills",
        &snapshots,
        true,
        false,
    );
    assert_eq!(desktop["canonicalDirPath"], json!("C:/Users/junes/.agents/skills"));
    assert_eq!(desktop["instances"][0]["autoLoadsAgentsSkills"], json!(true));
    assert_eq!(desktop["instances"][0]["enabledCount"], json!(1));
    assert_eq!(desktop["skills"][0]["enabled"]["antigravity:local"], json!(true));
    assert_eq!(desktop["discovered"].as_array().unwrap().len(), 1);
    assert_eq!(desktop["discovered"][0]["id"], json!("local-helper"));
    assert!(desktop["instances"][0].get("skillsDirPath").is_some());

    let remote = build_matrix_response(
        &reg,
        "reg-1",
        "C:/Users/junes/.agents/skills",
        &snapshots,
        false,
        false,
    );
    assert!(remote.get("canonicalDirPath").is_none());
    assert!(remote["discovered"].as_array().unwrap().is_empty());
    assert!(remote["instances"][0].get("skillsDirPath").is_none());
    let serialized = serde_json::to_string(&remote).unwrap();
    assert!(!serialized.contains("local-helper"));
    assert!(!serialized.contains("C:/Users/junes"));
}

#[test]
fn resolve_targets_orders_groups_sets_auto_load_flag_and_skips_wsl_codex() {
    let local_home = if cfg!(windows) {
        "C:/Users/junes"
    } else {
        "/home/local-junes"
    };
    let mut local_exes = BTreeMap::new();
    local_exes.insert("codex".into(), format!("{local_home}/bin/codex"));
    local_exes.insert("claude".into(), format!("{local_home}/bin/claude"));
    local_exes.insert("antigravity".into(), format!("{local_home}/bin/agy"));

    let mut wsl_exes = BTreeMap::new();
    wsl_exes.insert("codex".into(), "/usr/bin/codex".into());
    wsl_exes.insert("claude".into(), "/usr/bin/claude".into());
    wsl_exes.insert("antigravity".into(), "/usr/bin/agy".into());

    let envs = vec![
        Environment {
            id: "wsl:Ubuntu".into(),
            label: "WSL · Ubuntu".into(),
            distribution: "Ubuntu".into(),
            user: "junes".into(),
            home: "/home/junes".into(),
            claude_executable: "/usr/bin/claude".into(),
            executables: wsl_exes,
            configured: true,
            error: None,
            codex_home: "/home/junes/.codex".into(),
            claude_home: "/home/junes/.claude".into(),
        },
        Environment {
            id: "local".into(),
            label: "本机".into(),
            distribution: String::new(),
            user: String::new(),
            home: local_home.into(),
            claude_executable: format!("{local_home}/bin/claude"),
            executables: local_exes,
            configured: false,
            error: None,
            codex_home: format!("{local_home}/.codex"),
            claude_home: format!("{local_home}/.claude"),
        },
    ];
    let canonical = std::path::PathBuf::from(format!("{local_home}/.agents/skills"));
    let targets = resolve_targets(&envs, None, Some(&canonical));
    let summary: Vec<(String, String, bool, bool)> = targets
        .iter()
        .map(|t| {
            (
                t.backend.clone(),
                t.distribution.clone(),
                t.is_wsl,
                t.auto_loads_agents_skills,
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            ("codex".into(), "".into(), false, false),
            ("claude".into(), "".into(), false, false),
            ("antigravity".into(), "".into(), false, true),
            ("claude".into(), "Ubuntu".into(), true, false),
            ("antigravity".into(), "Ubuntu".into(), true, false),
        ]
    );
}
