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
    CanonicalScanHint, clear_antigravity_skill_excluded_json, clear_claude_disabled_override_json,
    clear_codex_disabled_override_toml, codex_entry_enabled, parse_antigravity_skill_excludes,
    parse_claude_skill_overrides, parse_codex_skill_config_rules, resolve_targets,
    scan_local_instance, scan_local_instance_with_hint, set_antigravity_skill_excluded_json,
    set_codex_disabled_overrides_toml,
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

    let updated =
        update_skill_md_fields(Some(orig), "new-skill", r"path: C:\new\test #1", "New body");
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
        reads_agents_skills: false,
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

    let old_only = sample_bundle(
        "---\nname: Old Only\ndescription: From legacy\n---\n\nOld\n",
        &[],
    );
    let old_dup = sample_bundle(
        "---\nname: Old Dup\ndescription: Stale\n---\n\nStale\n",
        &[],
    );
    let fresh_dup = sample_bundle(
        "---\nname: Fresh Dup\ndescription: Newer\n---\n\nFresh\n",
        &[],
    );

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
fn codex_claude_and_antigravity_disabled_overrides_roundtrip() {
    let codex_toml = "# keep comment\r\nchecked_at = 2026-12-07T04:00:00Z\r\n[[skills.config]]\r\npath = \"\\\\\\\\?\\\\C:\\\\Users\\\\demo\\\\.codex\\\\skills\\\\my-skill\\\\SKILL.md\"\r\nenabled = false\r\n\r\n[[skills.config]]\r\npath = \"C:/Users/demo/.codex/skills/other/SKILL.md\"\r\nenabled = false\r\n\r\n[[skills.config]]\r\nname = \"named-skill\"\r\nenabled = false\r\n\r\n[[skills.config]]\r\nname = \"named-skill\"\r\nenabled = true\r\n";
    let (rules, tag) = parse_codex_skill_config_rules(codex_toml);
    assert!(!tag.is_empty());
    assert!(!codex_entry_enabled(
        &rules,
        &[r"C:\Users\demo\.codex\skills\my-skill\SKILL.md".into()],
        &["my-skill"],
    ));
    // 最后一条匹配项生效：named-skill 先 false 后 true，应判为启用。
    assert!(codex_entry_enabled(
        &rules,
        &[r"C:\Users\demo\.agents\skills\named-skill\SKILL.md".into()],
        &["named-skill"],
    ));

    // 停用时追加 ~/.agents/skills/<id>/SKILL.md 的 enabled = false，保持幂等且保留原注释与 CRLF
    let with_agents_disable = set_codex_disabled_overrides_toml(
        codex_toml,
        &[r"C:\Users\demo\.agents\skills\my-skill\SKILL.md".into()],
        &["my-skill"],
    )
    .unwrap()
    .expect("should append disabled entry");
    assert!(with_agents_disable.contains("# keep comment"));
    assert!(with_agents_disable.contains("\r\n"));
    assert!(
        set_codex_disabled_overrides_toml(
            &with_agents_disable,
            &[r"C:\Users\demo\.agents\skills\my-skill\SKILL.md".into()],
            &["my-skill"],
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
        &["my-skill"],
    )
    .unwrap()
    .expect("should clear both codex and agents disabled overrides");
    let (rules_after, _) = parse_codex_skill_config_rules(&cleared);
    assert!(codex_entry_enabled(
        &rules_after,
        &[r"C:\Users\demo\.codex\skills\my-skill\SKILL.md".into()],
        &["my-skill"],
    ));
    assert!(codex_entry_enabled(
        &rules_after,
        &[r"C:\Users\demo\.agents\skills\my-skill\SKILL.md".into()],
        &["my-skill"],
    ));
    assert!(!codex_entry_enabled(
        &rules_after,
        &[r"C:\Users\demo\.codex\skills\other\SKILL.md".into()],
        &["other"],
    ));

    let claude_json =
        "{\n  \"theme\": \"dark\",\n  \"skillOverrides\": {\n    \"demo\": \"off\"\n  }\n}\n";
    let (overrides, claude_tag) = parse_claude_skill_overrides(claude_json);
    assert_eq!(overrides.get("demo").map(String::as_str), Some("off"));
    assert!(!claude_tag.is_empty());
    let cleared_claude = clear_claude_disabled_override_json(claude_json, &["demo"])
        .unwrap()
        .expect("should clear claude override");
    let doc: serde_json::Value = serde_json::from_str(&cleared_claude).unwrap();
    assert!(
        doc.get("skillOverrides").is_none(),
        "清空后应移除空的 skillOverrides 键"
    );
    assert_eq!(doc["theme"], json!("dark"));

    // Antigravity skills.json 顶层 exclude 读写：保留原有 entries / CRLF / BOM，空数组自动删除 exclude 键
    let agy_orig = "\u{feff}{\r\n  \"entries\": [\r\n    {\r\n      \"path\": \"~/.codex/skills\"\r\n    }\r\n  ]\r\n}\r\n";
    let agy_excluded = set_antigravity_skill_excluded_json(agy_orig, "browser-use")
        .unwrap()
        .expect("should add exclude");
    assert!(agy_excluded.starts_with('\u{feff}'));
    assert!(agy_excluded.contains("\r\n"));
    let (excludes, agy_tag) = parse_antigravity_skill_excludes(&agy_excluded);
    assert!(excludes.contains("browser-use"));
    assert!(!agy_tag.is_empty());
    assert!(
        set_antigravity_skill_excluded_json(&agy_excluded, "browser-use")
            .unwrap()
            .is_none(),
        "重复排除同一 Skill 应幂等返回 None"
    );
    let agy_cleared = clear_antigravity_skill_excluded_json(&agy_excluded, "browser-use")
        .unwrap()
        .expect("should remove exclude");
    let agy_doc: serde_json::Value =
        serde_json::from_str(agy_cleared.trim_start_matches('\u{feff}')).unwrap();
    assert!(agy_doc.get("exclude").is_none());
    assert_eq!(agy_doc["entries"][0]["path"], json!("~/.codex/skills"));
    assert!(set_antigravity_skill_excluded_json("{bad json", "demo").is_err());
    assert!(clear_antigravity_skill_excluded_json("{bad json", "demo").is_err());

    // Codex 若先禁用 SKILL.md、后启用目录路径（或外部链接真实路径），关闭时必须识别仍为启用并追加禁用项。
    let dir_override_toml = "[[skills.config]]\npath = \"C:/Users/demo/.agents/skills/my-skill/SKILL.md\"\nenabled = false\n\n[[skills.config]]\npath = \"C:/Users/demo/.agents/skills/my-skill\"\nenabled = true\n";
    let dir_re_disabled = set_codex_disabled_overrides_toml(
        dir_override_toml,
        &[r"C:\Users\demo\.agents\skills\my-skill\SKILL.md".into()],
        &["my-skill"],
    )
    .unwrap()
    .expect("should override trailing dir enabled=true rule");
    let (dir_rules, _) = parse_codex_skill_config_rules(&dir_re_disabled);
    assert!(!codex_entry_enabled(
        &dir_rules,
        &[
            r"C:\Users\demo\.agents\skills\my-skill\SKILL.md".into(),
            r"C:\Users\demo\.agents\skills\my-skill".into(),
        ],
        &["my-skill"],
    ));
    assert!(
        set_codex_disabled_overrides_toml(
            &dir_re_disabled,
            &[r"C:\Users\demo\.agents\skills\my-skill\SKILL.md".into()],
            &["my-skill"],
        )
        .unwrap()
        .is_none(),
        "尾部已禁用时再次调用应保持幂等"
    );

    // 真实外部 Junction 路径：先禁用链接路径、后启用真实目标路径时，也能正确检测并禁用。
    let ext_dir = tempfile::tempdir().unwrap();
    let agents_ext = ext_dir.path().join(".agents").join("skills");
    let real_ext = ext_dir.path().join("ext-real-skill");
    let ext_bundle = sample_bundle("---\nname: ext-skill\ndescription: Ext\n---\n\nBody\n", &[]);
    super::registry::write_dir_bundle_atomic(ext_dir.path(), "ext-real-skill", &ext_bundle)
        .unwrap();
    std::fs::create_dir_all(&agents_ext).unwrap();
    let link_ext = agents_ext.join("ext-skill");
    create_dir_link(&real_ext, &link_ext).unwrap();
    let real_canon = std::fs::canonicalize(&real_ext).unwrap();
    let link_md = super::link::strip_windows_prefix(&link_ext.join("SKILL.md").to_string_lossy());
    let real_md = super::link::strip_windows_prefix(&real_canon.join("SKILL.md").to_string_lossy());
    let ext_toml = format!(
        "[[skills.config]]\npath = '{}'\nenabled = false\n\n[[skills.config]]\npath = '{}'\nenabled = true\n",
        link_md, real_md
    );
    let ext_disabled =
        set_codex_disabled_overrides_toml(&ext_toml, &[link_md.clone()], &["ext-skill"])
            .unwrap()
            .expect("should detect trailing real-target enabled=true rule on external link");
    let (ext_rules, _) = parse_codex_skill_config_rules(&ext_disabled);
    assert!(!codex_entry_enabled(
        &ext_rules,
        &[link_md, real_md],
        &["ext-skill"]
    ));
}

#[test]
fn direct_agents_scan_matches_hint_and_reflects_codex_and_antigravity_disables() {
    let dir = tempfile::tempdir().unwrap();
    let agents_skills = dir.path().join(".agents").join("skills");
    let codex_root = dir.path().join(".codex");
    let codex_skills = codex_root.join("skills");
    let codex_cfg = codex_root.join("config.toml");
    let gemini_cfg = dir.path().join(".gemini").join("config");
    let agy_skills = gemini_cfg.join("skills");
    let agy_manifest = gemini_cfg.join("skills.json");

    let alpha = sample_bundle(
        "---\nname: alpha\ndescription: Alpha\n---\n\nAlpha body\n",
        &[],
    );
    let beta = sample_bundle(
        "---\nname: beta\ndescription: Beta\n---\n\nBeta body\n",
        &[],
    );
    let legacy_only = sample_bundle(
        "---\nname: legacy-only\ndescription: Legacy\n---\n\nLegacy\n",
        &[],
    );
    write_canonical_bundle(&agents_skills, "alpha", &alpha).unwrap();
    write_canonical_bundle(&agents_skills, "beta", &beta).unwrap();
    super::registry::write_dir_bundle_atomic(&codex_skills, "legacy-only", &legacy_only).unwrap();

    // 仅禁用 ~/.agents/skills/beta/SKILL.md，Codex 应将 alpha 识别为开启（即使 ~/.codex/skills 中无 alpha）、beta 识别为关闭。
    std::fs::create_dir_all(&codex_root).unwrap();
    let beta_md = agents_skills.join("beta").join("SKILL.md");
    std::fs::write(
        &codex_cfg,
        format!(
            "[[skills.config]]\npath = '{}'\nenabled = false\n",
            super::link::strip_windows_prefix(&beta_md.to_string_lossy())
        ),
    )
    .unwrap();

    // Antigravity 在 skills.json 顶层 exclude 排除 alpha，保留 beta 开启。
    std::fs::create_dir_all(&gemini_cfg).unwrap();
    std::fs::write(&agy_manifest, r#"{"exclude":["alpha"]}"#).unwrap();

    let (doc, _, resolved_paths) =
        super::registry::scan_canonical_store_with_paths(&agents_skills).unwrap();
    let hint = CanonicalScanHint {
        canonical_root: agents_skills.clone(),
        doc,
        resolved_paths,
    };

    let codex_target = SkillTarget {
        id: "codex:local".into(),
        name: "Codex".into(),
        backend: "codex".into(),
        label: "Codex".into(),
        environment_id: "local".into(),
        distribution: String::new(),
        user: String::new(),
        is_wsl: false,
        hidden_in_sidebar: false,
        skills_dir_display: agents_skills.to_string_lossy().into_owned(),
        local_skills_dir: codex_skills,
        config_file_path: Some(codex_cfg),
        claude_config_dir_override: None,
        reads_agents_skills: true,
        canonical_agents_skills_dir: Some(agents_skills.clone()),
    };
    let (rev_no_hint, entries_no_hint) = scan_local_instance(&codex_target).unwrap();
    let (rev_with_hint, entries_with_hint) =
        scan_local_instance_with_hint(&codex_target, Some(&hint)).unwrap();
    assert_eq!(
        rev_no_hint, rev_with_hint,
        "直读扫描有无 hint 的 CAS 修订号必须逐字节一致"
    );
    assert_eq!(entries_no_hint, entries_with_hint);
    assert!(entries_with_hint["alpha"].enabled);
    assert!(!entries_with_hint["alpha"].has_local_copy);
    assert!(!entries_with_hint["beta"].enabled);
    assert!(entries_with_hint["legacy-only"].enabled);
    assert!(entries_with_hint["legacy-only"].has_local_copy);

    let agy_target = SkillTarget {
        id: "antigravity:local".into(),
        name: "Antigravity".into(),
        backend: "antigravity".into(),
        label: "Antigravity".into(),
        environment_id: "local".into(),
        distribution: String::new(),
        user: String::new(),
        is_wsl: false,
        hidden_in_sidebar: false,
        skills_dir_display: agents_skills.to_string_lossy().into_owned(),
        local_skills_dir: agy_skills,
        config_file_path: Some(agy_manifest),
        claude_config_dir_override: None,
        reads_agents_skills: true,
        canonical_agents_skills_dir: Some(agents_skills),
    };
    let (agy_rev_no_hint, agy_entries_no_hint) = scan_local_instance(&agy_target).unwrap();
    let (agy_rev_with_hint, agy_entries_with_hint) =
        scan_local_instance_with_hint(&agy_target, Some(&hint)).unwrap();
    assert_eq!(agy_rev_no_hint, agy_rev_with_hint);
    assert_eq!(agy_entries_no_hint, agy_entries_with_hint);
    assert!(!agy_entries_with_hint["alpha"].enabled);
    assert!(agy_entries_with_hint["beta"].enabled);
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
fn local_scan_detects_skills_reads_agents_antigravity_and_remote_redacts() {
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
        reads_agents_skills: true,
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
        reads_agents_skills: true,
        entries: BTreeMap::from([
            (
                "managed-only".into(),
                NativeSkillEntry {
                    enabled: false,
                    name: "Managed Only".into(),
                    description: "Visible remotely".into(),
                    content_hash: compute_bundle_hash(&bundle.files),
                    file_count: 1,
                    total_bytes: 42,
                    override_disabled: true,
                    is_link: false,
                    link_target: None,
                    points_to_canonical: true,
                    has_local_copy: false,
                },
            ),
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
                    has_local_copy: true,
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
                    has_local_copy: true,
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
    assert_eq!(
        desktop["canonicalDirPath"],
        json!("C:/Users/junes/.agents/skills")
    );
    assert_eq!(desktop["instances"][0]["readsAgentsSkills"], json!(true));
    assert!(
        desktop["instances"][0]
            .get("autoLoadsAgentsSkills")
            .is_none()
    );
    assert_eq!(desktop["instances"][0]["enabledCount"], json!(0));
    assert_eq!(
        desktop["skills"][0]["enabled"]["antigravity:local"],
        json!(false)
    );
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
fn resolve_targets_orders_groups_sets_reads_agents_flag_and_skips_wsl_codex() {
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
                t.reads_agents_skills,
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            ("codex".into(), "".into(), false, true),
            ("claude".into(), "".into(), false, false),
            ("antigravity".into(), "".into(), false, true),
            ("claude".into(), "Ubuntu".into(), true, false),
            ("antigravity".into(), "Ubuntu".into(), true, false),
        ]
    );
}

#[test]
fn codex_coexisting_canonical_junction_and_drifted_copy_reconcile_correctly() {
    let dir = tempfile::tempdir().unwrap();
    let agents_skills = dir.path().join(".agents").join("skills");
    let codex_root = dir.path().join(".codex");
    let codex_skills = codex_root.join("skills");
    let codex_cfg = codex_root.join("config.toml");

    let canonical_a = sample_bundle("---\nname: Skill A\ndescription: Canon A\n---\n\nA\n", &[]);
    let canonical_b = sample_bundle("---\nname: Skill B\ndescription: Canon B\n---\n\nB\n", &[]);
    let drifted_b = sample_bundle(
        "---\nname: Skill B\ndescription: Local B\n---\n\nB local\n",
        &[],
    );
    write_canonical_bundle(&agents_skills, "skill-a", &canonical_a).unwrap();
    write_canonical_bundle(&agents_skills, "skill-b", &canonical_b).unwrap();

    // skill-a 在 ~/.codex/skills 中存在指向 ~/.agents/skills/skill-a 的冗余联接；
    // skill-b 在 ~/.codex/skills 中存在内容已漂移的普通本地副本。
    ensure_instance_link(&codex_skills, "skill-a", &agents_skills.join("skill-a")).unwrap();
    super::registry::write_dir_bundle_atomic(&codex_skills, "skill-b", &drifted_b).unwrap();

    // 仅禁用 ~/.agents/skills/skill-b/SKILL.md，但本地副本未禁用：Codex 仍可从本地副本加载，因此有效状态为 true。
    std::fs::create_dir_all(&codex_root).unwrap();
    let b_canon_md = super::link::strip_windows_prefix(
        &agents_skills
            .join("skill-b")
            .join("SKILL.md")
            .to_string_lossy(),
    );
    std::fs::write(
        &codex_cfg,
        format!("[[skills.config]]\npath = '{b_canon_md}'\nenabled = false\n"),
    )
    .unwrap();

    let (doc, rev, resolved_paths) =
        super::registry::scan_canonical_store_with_paths(&agents_skills).unwrap();
    let hint = CanonicalScanHint {
        canonical_root: agents_skills.clone(),
        doc: doc.clone(),
        resolved_paths,
    };
    let codex_target = SkillTarget {
        id: "codex:local".into(),
        name: "Codex".into(),
        backend: "codex".into(),
        label: "Codex".into(),
        environment_id: "local".into(),
        distribution: String::new(),
        user: String::new(),
        is_wsl: false,
        hidden_in_sidebar: false,
        skills_dir_display: agents_skills.to_string_lossy().into_owned(),
        local_skills_dir: codex_skills,
        config_file_path: Some(codex_cfg),
        claude_config_dir_override: None,
        reads_agents_skills: true,
        canonical_agents_skills_dir: Some(agents_skills.clone()),
    };

    let (snap_rev, entries) = scan_local_instance_with_hint(&codex_target, Some(&hint)).unwrap();
    assert!(entries["skill-a"].enabled);
    assert!(entries["skill-a"].is_link);
    assert!(entries["skill-a"].points_to_canonical);
    assert!(!entries["skill-a"].has_local_copy);

    assert!(entries["skill-b"].enabled);
    assert!(!entries["skill-b"].points_to_canonical);
    assert!(entries["skill-b"].has_local_copy);
    assert_eq!(
        entries["skill-b"].content_hash,
        compute_bundle_hash(&drifted_b.files)
    );

    let matrix = build_matrix_response(
        &doc,
        &rev,
        "C:/Users/demo/.agents/skills",
        &[NativeSkillsSnapshot {
            target: codex_target,
            available: true,
            error: None,
            revision: snap_rev,
            reads_agents_skills: true,
            entries,
        }],
        true,
        false,
    );
    let skill_b_row = matrix["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "skill-b")
        .unwrap();
    assert_eq!(skill_b_row["driftedInstances"], json!(["codex:local"]));
    assert_eq!(matrix["discovered"].as_array().unwrap().len(), 1);
    assert_eq!(matrix["discovered"][0]["id"], json!("skill-b"));
    assert_eq!(matrix["discovered"][0]["conflict"], json!(true));
}

#[test]
fn skills_config_inline_table_and_malformed_exclude_handling() {
    let inline_toml = "[skills]\nconfig = [{ path = \"C:/Users/demo/.agents/skills/a/SKILL.md\", enabled = true }]\n";
    let disabled = set_codex_disabled_overrides_toml(
        inline_toml,
        &[r"C:\Users\demo\.agents\skills\a\SKILL.md".into()],
        &["a"],
    )
    .unwrap()
    .expect("should replace inline table entry with disabled");
    let (rules, _) = parse_codex_skill_config_rules(&disabled);
    assert!(!codex_entry_enabled(
        &rules,
        &[r"C:\Users\demo\.agents\skills\a\SKILL.md".into()],
        &["a"],
    ));

    let bad_exclude = r#"{"inherits":"base","exclude":"not-an-array"}"#;
    let (parsed, tag) = parse_antigravity_skill_excludes(bad_exclude);
    assert!(parsed.is_empty());
    assert!(tag.is_empty());
    assert!(set_antigravity_skill_excluded_json(bad_exclude, "demo").is_err());
    assert!(
        clear_antigravity_skill_excluded_json(bad_exclude, "demo")
            .unwrap()
            .is_none()
    );
}
