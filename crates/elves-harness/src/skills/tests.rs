use std::collections::BTreeMap;

use serde_json::json;

use super::frontmatter::{parse_skill_frontmatter, split_skill_md, update_skill_md_fields};
use super::model::{
    NativeSkillEntry, NativeSkillsSnapshot, SkillBundle, SkillEntry, SkillRegistryDocument,
    SkillTarget, compute_bundle_hash, validate_bundle, validate_relative_file_path,
    validate_skill_id,
};
use super::reconcile::build_matrix_response;
use super::registry::{
    read_canonical_bundle, read_dir_bundle, remove_canonical_bundle, write_canonical_bundle,
};
use super::transport::{
    clear_claude_disabled_override_json, clear_codex_disabled_override_toml,
    parse_claude_skill_overrides, parse_codex_disabled_skill_paths, resolve_targets,
    scan_local_instance,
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
    let bundle = sample_bundle(
        "---\nname: Demo Skill\ndescription: Helps test\n---\n\nRun checks.\n",
        &[("scripts/check.py", b"print('ok')\n")],
    );
    validate_bundle(&bundle).unwrap();
    let hash1 = compute_bundle_hash(&bundle.files);

    write_canonical_bundle(dir.path(), "demo-skill", &bundle).unwrap();
    let loaded = read_canonical_bundle(dir.path(), "demo-skill").unwrap();
    assert_eq!(loaded, bundle);
    assert_eq!(compute_bundle_hash(&loaded.files), hash1);

    remove_canonical_bundle(dir.path(), "demo-skill").unwrap();
    assert!(read_canonical_bundle(dir.path(), "demo-skill").is_err());
}

#[test]
fn codex_and_claude_disabled_override_detection_and_clear() {
    let codex_toml = "# keep comment\r\nchecked_at = 2026-12-07T04:00:00Z\r\n[[skills.config]]\r\npath = \"\\\\\\\\?\\\\C:\\\\Users\\\\demo\\\\.codex\\\\skills\\\\my-skill\\\\SKILL.md\"\r\nenabled = false\r\n\r\n[[skills.config]]\r\npath = \"C:/Users/demo/.codex/skills/other/SKILL.md\"\r\nenabled = false\r\n";
    let (disabled, tag) = parse_codex_disabled_skill_paths(codex_toml);
    assert!(disabled.contains("c:/users/demo/.codex/skills/my-skill/skill.md"));
    assert!(!tag.is_empty());

    let cleared = clear_codex_disabled_override_toml(
        codex_toml,
        &["C:\\Users\\demo\\.codex\\skills\\my-skill\\SKILL.md".into()],
    )
    .unwrap()
    .expect("should clear matched override");
    assert!(cleared.contains("# keep comment"));
    assert!(cleared.contains("\r\n"));
    let (disabled_after, _) = parse_codex_disabled_skill_paths(&cleared);
    assert!(!disabled_after.contains("c:/users/demo/.codex/skills/my-skill/skill.md"));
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
fn local_scan_detects_skills_and_remote_view_redacts_paths_and_discovery() {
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
                },
            ),
            // 与仓库中已有受管项 "managed-only" 仅大小写不同，不应出现在可导入候选中。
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
                },
            ),
        ]),
    }];

    let desktop = build_matrix_response(&reg, "reg-1", &snapshots, true, false);
    assert_eq!(desktop["discovered"].as_array().unwrap().len(), 1);
    assert_eq!(desktop["discovered"][0]["id"], json!("local-helper"));
    assert!(desktop["instances"][0].get("skillsDirPath").is_some());

    let remote = build_matrix_response(&reg, "reg-1", &snapshots, false, false);
    assert!(remote["discovered"].as_array().unwrap().is_empty());
    assert!(remote["instances"][0].get("skillsDirPath").is_none());
    let serialized = serde_json::to_string(&remote).unwrap();
    assert!(!serialized.contains("local-helper"));
}

#[test]
fn resolve_targets_orders_groups_and_skips_unadapted_wsl_codex() {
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
    let targets = resolve_targets(&envs, None);
    let summary: Vec<(String, String, bool)> = targets
        .iter()
        .map(|t| (t.backend.clone(), t.distribution.clone(), t.is_wsl))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("codex".into(), "".into(), false),
            ("claude".into(), "".into(), false),
            ("antigravity".into(), "".into(), false),
            ("claude".into(), "Ubuntu".into(), true),
            ("antigravity".into(), "Ubuntu".into(), true),
        ]
    );
}
